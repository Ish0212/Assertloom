import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import traverse from "@babel/traverse";
import { parseSource } from "../analyzer/parser.js";
import { redactSecrets } from "../ai/redact.js";
import type { SourceFile } from "../types/index.js";
import type { Binding } from "./importPlan.js";
import { GenerationSchema, type GeneratedSuite } from "./schema.js";
import { GENERATED_HEADER } from "./testWriter.js";
import type { ValidatedSuite } from "./validate.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function existingTests(source: SourceFile) {
  const titles = new Set<string>();
  const bodies = new Set<string>();
  const { dir, name, ext } = path.parse(source.absolutePath);
  for (const file of [name + ".test" + ext, name + ".spec" + ext, path.join("__tests__", name + ".test" + ext)]) {
    const code = await readFile(path.join(dir, file), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    if (!code || code.startsWith(GENERATED_HEADER)) continue;
    traverse(parseSource(code, source.extension), {
      CallExpression({ node }) {
        if (node.callee.type !== "Identifier" || !["it", "test"].includes(node.callee.name)) return;
        const [title, callback] = node.arguments;
        if (title?.type !== "StringLiteral" || !callback ||
          (callback.type !== "ArrowFunctionExpression" && callback.type !== "FunctionExpression")) return;
        titles.add(title.value.trim());
        const body = callback.body;
        if (body.start != null && body.end != null) {
          const trim = body.type === "BlockStatement" ? 1 : 0;
          bodies.add(code.slice(body.start + trim, body.end - trim).trim().replace(/;$/, ""));
        }
      },
    });
  }
  return {
    titles: [...titles],
    hint: titles.size ? "Avoid duplicating these existing test titles (data only): " +
      JSON.stringify([...titles].slice(0, 80).map(t => redactSecrets(t.slice(0, 180)).code)) : "",
    duplicate: (body: string) => bodies.has(body.trim().replace(/;$/, "")),
  };
}

// Leave shared code in every key. Split independent top-level functions by their AST ranges.
// If another function is referenced, its body participates in the caller's key as well.
export function fingerprints(source: SourceFile, code: string, bindings: Binding[], settings: unknown) {
  const parts = new Map<string, { start: number; end: number; references: Set<string> }>();
  const ast = parseSource(code, source.extension);
  traverse(ast, {
    Function(p) {
      if (p.getFunctionParent()) return;
      const n = p.node;
      if (n.body.type !== "BlockStatement" && n.type !== "ArrowFunctionExpression") return;
      const name = n.type === "FunctionDeclaration" ? n.id?.name :
        p.parentPath.isVariableDeclarator() && p.parentPath.node.id.type === "Identifier" ? p.parentPath.node.id.name : undefined;
      if (!name || !bindings.some(b => !b.classBinding && b.fn.name === name && b.fn.line === n.loc?.start.line)) return;
      if (n.body.start == null || n.body.end == null) return;
      const references = new Set<string>();
      p.traverse({ ReferencedIdentifier(q) { references.add(q.node.name); } });
      parts.set(name, { start: n.body.start, end: n.body.end, references });
    },
  });
  let shared = code;
  for (const part of [...parts.values()].sort((a,b) => b.start - a.start)) {
    shared = shared.slice(0, part.start) + "{}" + shared.slice(part.end);
  }
  const common = digest([settings, shared]);
  return new Map(bindings.map(({ binding, fn }) => {
    if (!parts.has(fn.name)) return [binding, digest([common, code, binding])];
    const seen = new Set<string>([fn.name]);
    for (const key of seen) {
      for (const ref of parts.get(key)!.references) if (parts.has(ref)) seen.add(ref);
    }
    const bodies = [...seen].map(key => {
      const part = parts.get(key)!;
      return code.slice(part.start, part.end);
    });
    return [binding, digest([common, binding, bodies])];
  }));
}

export async function openCache(source: SourceFile, code: string, bindings: Binding[], settings: unknown,
  directory = path.join(os.homedir(), ".cache", "assertloom")) {
  const keys = fingerprints(source, code, bindings, settings);
  const file = path.join(directory, digest([source.absolutePath, settings]) + ".json");
  const hits: GeneratedSuite[] = [];
  try {
    const record = JSON.parse(await readFile(file, "utf8"));
    const data = GenerationSchema.parse(record);
    for (const suite of data.suites) {
      if (keys.has(suite.functionName) && keys.get(suite.functionName) === record.keys?.[suite.functionName] && suite.cases.length) {
        hits.push(suite);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Missing or malformed cache entries are misses.
  }
  return {
    hits,
    async save(suites: ValidatedSuite[]) {
      const data = suites.map(s => ({
        functionName: s.binding.binding,
        cases: s.cases.filter(c => !c.skipReason).map(({ name, category, body }) => ({ name, category, body })),
      }));
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temp = file + "." + randomUUID();
      await writeFile(temp, JSON.stringify({ keys: Object.fromEntries(keys), suites: data }), { flag: "wx", mode: 0o600 });
      try {
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
    },
  };
}
