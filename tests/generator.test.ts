import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { zodTextFormat } from "openai/helpers/zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildGenerationPrompt, GENERATION_SYSTEM_PROMPT } from "../src/ai/prompts.js";
import { redactSecrets } from "../src/ai/redact.js";
import { analyzeFile, analyzeSource, parseSource } from "../src/analyzer/index.js";
import { validateSourceFile } from "../src/cli/validateFile.js";
import { generateTests, GenerationError, TestFileExistsError, unifiedDiff, writeTestFile } from "../src/generator/index.js";
import type { FileAnalysis } from "../src/types/index.js";
import { importSpecifier, planImports } from "../src/generator/importPlan.js";
import { GenerationSchema, type Generation } from "../src/generator/schema.js";
import { GENERATED_HEADER, previewPathFor, renderTestFile } from "../src/generator/testWriter.js";
import { checkBody, MAX_CASES_PER_FUNCTION, validateGeneration } from "../src/generator/validate.js";
import { runJest } from "../src/runner/index.js";
import { FakeProvider } from "./helpers/fakeProvider.js";

const root = path.resolve(import.meta.dirname, "..");

async function load(file: string) {
  const source = await validateSourceFile(file, root);
  return { source, analysis: await analyzeFile(source) };
}

async function planFor(file: string) {
  const { source, analysis } = await load(file);
  return planImports(analysis, exported(analysis), source.absolutePath, previewPathFor(source.absolutePath));
}

function exported(analysis: FileAnalysis) {
  return analysis.functions.filter((fn) => fn.exported);
}

const mathGeneration: Generation = {
  suites: [
    {
      functionName: "add",
      cases: [
        { name: "adds two positive numbers", category: "normal", body: "expect(add(2, 3)).toBe(5);" },
        { name: "handles negative numbers", category: "edge", body: "expect(add(-2, -3)).toBe(-5);" },
      ],
    },
    {
      functionName: "divide",
      cases: [
        { name: "divides evenly", category: "normal", body: "expect(divide(10, 2)).toBe(5);" },
        { name: "throws when dividing by zero", category: "error", body: 'expect(() => divide(1, 0)).toThrow("Cannot divide by zero");' },
        { name: "missing expect", category: "edge", body: "divide(1, 1);" },
      ],
    },
    {
      functionName: "multiply",
      cases: [{ name: "not in the file", category: "normal", body: "expect(multiply(2, 3)).toBe(6);" }],
    },
  ],
};

describe("planImports", () => {
  it("imports named ESM exports without the .ts extension", async () => {
    expect((await planFor("examples/math.ts")).statements).toEqual(['import { add, divide } from "./math";']);
  });

  it("uses export aliases and names anonymous default exports after the file", async () => {
    const exportsPlan = await planFor("fixtures/analyzer/exports.ts");
    expect(exportsPlan.statements).toEqual(['import { normalize, toSlug, parse, double } from "./exports";']);
    expect(exportsPlan.bindings.find((b) => b.fn.name === "slugify")?.binding).toBe("toSlug");

    const basicPlan = await planFor("fixtures/analyzer/basic.ts");
    expect(basicPlan.bindings.find((b) => b.exportName === "default")?.binding).toBe("basic");
    expect(basicPlan.statements[0]).toMatch(/^import basic, \{ add, divide, .* \} from "\.\/basic";$/);
  });

  it("uses require() for CommonJS and keeps .cjs extensions", async () => {
    expect((await planFor("fixtures/analyzer/commonjs.js")).statements).toEqual(['const { readJson, writeJson, format } = require("./commonjs");']);
    expect((await planFor("fixtures/analyzer/exports-object.cjs")).statements).toEqual([
      'const { pick, isEmpty, retry } = require("./exports-object.cjs");',
    ]);
    expect((await planFor("fixtures/analyzer/default-export.cjs")).statements).toEqual([
      'const fetchAll = require("./default-export.cjs");',
    ]);
  });

  it("imports each class once and binds methods as Class.method", async () => {
    const plan = await planFor("fixtures/analyzer/classes.ts");

    expect(plan.statements).toEqual(['import Registry, { total, Counter, Box } from "./classes";']);
    expect(plan.bindings.map((b) => [b.binding, b.exportName, b.classBinding ?? null])).toEqual([
      ["total", "total", null],
      ["Counter", "Counter", "Counter"],
      ["Counter.increment", "Counter", "Counter"],
      ["Counter.decrement", "Counter", "Counter"],
      ["Counter.reset", "Counter", "Counter"],
      ["Counter.incrementLater", "Counter", "Counter"],
      ["Counter.divide", "Counter", "Counter"],
      ["Counter.from", "Counter", "Counter"],
      ["Box", "Box", "Box"],
      ["Box.get", "Box", "Box"],
      ["Box.set", "Box", "Box"],
      ["Registry.register", "default", "Registry"],
      ["Registry.lookup", "default", "Registry"],
    ]);
  });

  it("uses require() for CommonJS classes", async () => {
    expect((await planFor("fixtures/analyzer/classes.cjs")).statements).toEqual([
      'const { Stack, Queue, Helper } = require("./classes.cjs");',
    ]);
  });

  it("renames exports that are reserved words or not identifiers", () => {
    const plan = (code: string, extension: ".js" | ".cjs", file: string) => {
      const analysis = analyzeSource(code, { inputPath: file, extension, language: "javascript" });
      const result = planImports(analysis, exported(analysis), path.join(root, file), path.join(root, `x.test${extension}`));
      for (const statement of result.statements) parseSource(statement, extension);
      return result.statements;
    };

    expect(plan("exports.delete = function (id) { return id; };", ".cjs", "m.cjs")).toEqual(['const { delete: _delete } = require("./m.cjs");']);
    expect(plan("module.exports = { 'get-user': function (id) { return id; } };", ".cjs", "m.cjs")).toEqual([
      'const { "get-user": getUser } = require("./m.cjs");',
    ]);
    expect(plan("function del(id) { return id; }\nexport { del as delete };", ".js", "m.js")).toEqual(['import { delete as _delete } from "./m";']);
    expect(plan("export default function (x) { return x; }", ".js", "new.js")).toEqual(['import _new from "./new";']);
  });

  it("builds relative specifiers across directories", () => {
    expect(importSpecifier(path.join(root, "tests", "math.test.ts"), path.join(root, "examples", "math.ts"))).toBe("../examples/math");
  });
});

describe("checkBody", () => {
  it("rejects stubbing or spying on functions under test", () => {
    const targets = new Set(["parse", "config"]);
    expect(checkBody("parse.mockReturnValue({}); expect(config()).toEqual({});", ".js", targets)).toEqual({
      error: "calls mockReturnValue() on `parse`, a real function under test (only dependencies are mocked)",
    });
    expect(checkBody("jest.mocked(parse).mockReturnValue({} as any); expect(config()).toEqual({});", ".ts", targets)).toMatchObject({
      error: expect.stringContaining("`parse`, a real function under test"),
    });
    expect(checkBody("const api = { parse }; jest.spyOn(api, 'parse'); expect(config()).toEqual({});", ".js", targets)).toMatchObject({
      error: expect.stringContaining("spies on `parse`"),
    });
    expect(checkBody("fs.readFileSync.mockReturnValue('A=1'); expect(config()).toEqual({ A: '1' });", ".js", targets)).toEqual({ async: false });
  });

  it("accepts a body with expect() and detects await", () => {
    expect(checkBody("expect(add(1, 2)).toBe(3);", ".ts")).toEqual({ async: false });
    expect(checkBody("await expect(load()).rejects.toThrow();", ".ts")).toEqual({ async: true });
    expect(checkBody("const xs = [1].map(async (x) => await x);\nexpect(xs).toHaveLength(1);", ".ts")).toEqual({ async: false });
  });

  it.each([
    "expect(add(1, 2));",
    "expect.hasAssertions();",
    "expect(true).toBe(true);",
    "const x = add(1, 2); expect(x).toEqual(x);",
    "if (false) expect(add(1, 2)).toBe(3);",
    "const expect = () => ({ toBe() {} }); expect(add(1, 2)).toBe(3);",
  ])("rejects ineffective assertions: %s", (body) => {
    expect(checkBody(body, ".ts")).toHaveProperty("error");
  });

  it("rejects replacing shared process methods while preserving reads and local variables", () => {
    for (const write of ["process.cwd = jest.fn()", "delete process['cwd']", "process.pid++", "process.env = {}"]) {
      expect(checkBody(write + "; expect(1).toBe(1);", ".js")).toMatchObject({ error: expect.stringContaining("modifies process.") });
    }
    expect(checkBody("const process = {}; process.cwd = 2; expect(process.cwd).toBe(2);", ".js")).toEqual({ async: false });
  });

  it("allows TypeScript syntax in TS files", () => {
    expect(checkBody("expect(() => add('1' as any, 2)).not.toThrow();", ".ts")).toEqual({ async: false });
    expect(checkBody("expect(resolve(process.cwd())).toBe(process.cwd());", ".js")).toEqual({ async: false });
    expect(checkBody("const result = load({ exports: 1 });\nexpect(result.exports).toBe(1);", ".js")).toEqual({ async: false });
    expect(checkBody("process.env.TZ = 'UTC'; expect(process.platform).toBeDefined();", ".js")).toEqual({ async: false });
    expect(checkBody("global.fetch = jest.fn(); expect(fetchRate()).toBeDefined();", ".js")).toEqual({ async: false });
  });

  it.each([
    ["add(1, 2);", "does not call expect()"],
    ["const fs = require('fs'); expect(fs).toBeDefined();", 'uses require("fs")'],
    ["jest.mock('./db'); expect(1).toBe(1);", "calls jest.mock()"],
    ["const real = jest.requireActual('pg'); expect(real).toBeDefined();", "calls jest.requireActual()"],
    ["const m = await import('./x'); expect(m).toBeDefined();", "uses import()"],
    ["process.exit(1); expect(1).toBe(1);", "calls process.exit()"],
    ["process.chdir('/'); expect(1).toBe(1);", "calls process.chdir()"],
    ["jest.spyOn(module.exports, 'parse'); expect(1).toBe(1);", "uses module.exports, which is the test file's own module"],
    ["exports.x = 1; expect(1).toBe(1);", "uses exports, which is the test file's own module"],
    ["it('nested', () => { expect(1).toBe(1); });", "wraps the body in it()"],
    ["globalThis.process.exit(1); expect(1).toBe(1);", "uses globalThis.process"],
    ["process?.exit(1); expect(1).toBe(1);", "calls process.exit()"],
    ["process.exit.call(process, 1); expect(1).toBe(1);", "uses process.exit"],
    ["const p = process; p.exit(1); expect(1).toBe(1);", "uses process directly"],
    ["require?.('child_process'); expect(1).toBe(1);", 'uses require("child_process")'],
    ["require.call(null, 'fs'); expect(1).toBe(1);", "uses require"],
    ["(0, require)('fs'); expect(1).toBe(1);", "uses require"],
    ["jest['requireActual']('fs'); expect(1).toBe(1);", "calls jest.requireActual()"],
    ["jest?.mock('fs'); expect(1).toBe(1);", "calls jest.mock()"],
    ["const j = jest; j.mock('fs'); expect(1).toBe(1);", "uses jest directly"],
    ["new Function('return process')(); expect(1).toBe(1);", "uses Function"],
    ["expect(1).toBe(1); } {", "has unbalanced braces"],
  ])("rejects %s", (body, reason) => {
    expect(checkBody(body, ".ts")).toEqual({ error: reason });
  });

  it("rejects syntax errors", () => {
    expect(checkBody("expect(add(1, 2).toBe(3);", ".ts")).toMatchObject({ error: expect.stringMatching(/^syntax error/) });
  });
});

describe("validateGeneration", () => {
  it("keeps valid cases and explains every rejection", async () => {
    const plan = await planFor("examples/math.ts");
    const { suites, rejected } = validateGeneration(mathGeneration, plan.bindings, ".ts");

    expect(suites.map((s) => [s.binding.binding, s.cases.length])).toEqual([
      ["add", 2],
      ["divide", 2],
    ]);
    expect(rejected).toEqual([
      { functionName: "divide", name: "missing expect", reason: "does not call expect()" },
      { functionName: "multiply", name: "not in the file", reason: "not a target function" },
    ]);
  });

  it("rejects mocking the class under test", async () => {
    const plan = await planFor("fixtures/analyzer/classes.ts");
    const { suites, rejected } = validateGeneration(
      {
        suites: [
          {
            functionName: "Counter.increment",
            cases: [
              { name: "mocks the class", category: "normal", body: "Counter.mockReturnValue({}); expect(1).toBe(1);" },
              { name: "uses a real instance", category: "normal", body: "const c = new Counter(); expect(c.increment(1)).toBe(1);" },
            ],
          },
        ],
      },
      plan.bindings,
      ".ts",
    );

    expect(suites).toHaveLength(1);
    expect(suites[0].cases).toHaveLength(1);
    expect(rejected).toEqual([
      {
        functionName: "Counter.increment",
        name: "mocks the class",
        reason: "calls mockReturnValue() on `Counter`, a real function under test (only dependencies are mocked)",
      },
    ]);
  });

  it("deduplicates names and caps cases per function", async () => {
    const plan = await planFor("examples/math.ts");
    const cases = Array.from({ length: MAX_CASES_PER_FUNCTION + 2 }, () => ({
      name: "adds",
      category: "normal" as const,
      body: "expect(add(1, 1)).toBe(2);",
    }));
    const { suites, rejected } = validateGeneration({ suites: [{ functionName: "add", cases }] }, plan.bindings, ".ts");

    expect(suites[0].cases).toHaveLength(MAX_CASES_PER_FUNCTION);
    expect(suites[0].cases.slice(0, 3).map((c) => c.name)).toEqual(["adds", "adds (2)", "adds (3)"]);
    expect(rejected).toHaveLength(2);
  });
});

describe("prompts", () => {
  it("lists bindings with signatures and includes the source", async () => {
    const { source, analysis } = await load("fixtures/analyzer/exports.ts");
    const plan = planImports(analysis, exported(analysis), source.absolutePath, previewPathFor(source.absolutePath));
    const prompt = buildGenerationPrompt({ analysis, code: "SOURCE_MARKER", bindings: plan.bindings, testFileName: "exports.test.preview.ts" });

    expect(prompt).toContain("- `toSlug`: `toSlug(text: string): string` (declared as `slugify` in the source; defined at line 7)");
    expect(prompt).toContain("```typescript\nSOURCE_MARKER\n```");
    expect(GENERATION_SYSTEM_PROMPT).toContain("Do not write import or require statements");
  });

  it("tells the model how to construct classes and call methods", async () => {
    const { source, analysis } = await load("fixtures/analyzer/classes.ts");
    const plan = planImports(analysis, exported(analysis), source.absolutePath, previewPathFor(source.absolutePath));
    const prompt = buildGenerationPrompt({ analysis, code: "SOURCE_MARKER", bindings: plan.bindings, testFileName: "classes.test.preview.ts" });

    expect(prompt).toContain("- `Counter`: `Counter(initial = 0)` (constructor of class `Counter`; defined at line 4)");
    expect(prompt).toContain(
      "- `Counter.increment`: `Counter.increment(by = 1): number` (instance method of class `Counter`; construct an instance with `new Counter(initial = 0)`, then call the method on the instance; defined at line 8)",
    );
    expect(prompt).toContain(
      "- `Counter.from`: `Counter.from(start: number): Counter` (static method of class `Counter`; call it as `Counter.from(...)`; defined at line 31)",
    );
    expect(GENERATION_SYSTEM_PROMPT).toContain("create an instance with `new Class(...)`");
  });

  it("produces a schema OpenAI structured outputs accepts", () => {
    const format = zodTextFormat(GenerationSchema, "assertloom_tests");

    expect(format).toMatchObject({ type: "json_schema", name: "assertloom_tests", strict: true });
  });
});

describe("redactSecrets", () => {
  it("replaces credentials but leaves ordinary code alone", () => {
    const code = [
      'const apiKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456";',
      'const password = "hunter2hunter2";',
      'const url = "postgres://admin:s3cret@db.example.com/app";',
      'const aws = "AKIAABCDEFGHIJKLMNOP";',
      'const greeting = "hello world, not a secret";',
      "const tokenCount = 5;",
    ].join("\n");
    const { code: redacted, redactions } = redactSecrets(code);

    expect(redactions).toBe(4);
    expect(redacted).not.toMatch(/sk-proj|hunter2|s3cret|AKIA/);
    expect(redacted).toContain("hello world, not a secret");
    expect(redacted).toContain("const tokenCount = 5;");
  });

  it("catches Stripe keys, Bearer tokens, quoted keys and comparisons", () => {
    const code = [
      `new Stripe("${["sk", "live", "51HabcdefghijklmnopqrstUV"].join("_")}");`,
      '{ "api_key": "abcd1234efgh5678" }',
      'headers: { Authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig" }',
      'if (password === "hunter2hunter2") {}',
      "const secret = \"it's a long secret\";",
    ].join("\n");
    const { code: redacted, redactions } = redactSecrets(code);

    expect(redactions).toBe(5);
    expect(redacted).not.toMatch(/sk_live|abcd1234|eyJ|hunter2|long secret/);
  });
});

describe("generateTests", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "assertloom-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("generates a syntactically valid Jest file from model output", async () => {
    const provider = new FakeProvider(mathGeneration);
    const source = await validateSourceFile("examples/math.ts", root);
    const result = await generateTests({ source, provider });

    expect(result.testPath).toBe(path.join(root, "examples", "math.test.preview.ts"));
    expect(result.content).toBe(`${GENERATED_HEADER} Source: examples/math.ts. Review before committing.
import { add, divide } from "./math";

describe("add", () => {
  it("adds two positive numbers", () => {
    expect.hasAssertions();
    expect(add(2, 3)).toBe(5);
  });

  it("handles negative numbers", () => {
    expect.hasAssertions();
    expect(add(-2, -3)).toBe(-5);
  });
});

describe("divide", () => {
  it("divides evenly", () => {
    expect.hasAssertions();
    expect(divide(10, 2)).toBe(5);
  });

  it("throws when dividing by zero", () => {
    expect.hasAssertions();
    expect(() => divide(1, 0)).toThrow("Cannot divide by zero");
  });
});
`);
    expect(() => parseSource(result.content, ".ts")).not.toThrow();
    expect(result.rejected).toHaveLength(2);
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 50 });
  });

  it("sends redacted source and the target bindings to the provider", async () => {
    const file = path.join(dir, "config.ts");
    await writeFile(file, 'const secret = "super-secret-value";\nexport function getName(): string {\n  return "app";\n}\n');
    const provider = new FakeProvider({
      suites: [{ functionName: "getName", cases: [{ name: "returns app", category: "normal", body: 'expect(getName()).toBe("app");' }] }],
    });

    const result = await generateTests({ source: await validateSourceFile(file), provider });
    const prompt = provider.requests[0].prompt;

    expect(result.redactions).toBe(1);
    expect(prompt).not.toContain("super-secret-value");
    expect(prompt).toContain("`getName`: `getName(): string`");
    expect(provider.requests[0].system).toBe(GENERATION_SYSTEM_PROMPT);
  });

  it("generates a Jest file for class methods from model output", async () => {
    const file = path.join(dir, "counter.ts");
    await writeFile(
      file,
      [
        "export class Counter {",
        "  private count: number;",
        "  constructor(initial = 0) { this.count = initial; }",
        "  increment(by = 1): number { this.count += by; return this.count; }",
        "  reset(): void { this.count = 0; }",
        "}",
        "",
      ].join("\n"),
    );
    const provider = new FakeProvider({
      suites: [
        {
          functionName: "Counter",
          cases: [{ name: "starts at the given value", category: "normal", body: "expect(new Counter(3).increment(0)).toBe(3);" }],
        },
        {
          functionName: "Counter.increment",
          cases: [{ name: "adds the given amount", category: "normal", body: "const c = new Counter();\nexpect(c.increment(2)).toBe(2);" }],
        },
        {
          functionName: "Counter.reset",
          cases: [
            { name: "resets to zero", category: "normal", body: "const c = new Counter(5);\nc.reset();\nexpect(c.increment(0)).toBe(0);" },
          ],
        },
      ],
    });

    const result = await generateTests({ source: await validateSourceFile(file), provider });

    expect(result.suites).toHaveLength(3);
    expect(provider.requests[0].prompt).toContain("construct an instance with `new Counter(initial = 0)`");
    expect(result.content).toBe(`${GENERATED_HEADER} Source: ${result.analysis.file}. Review before committing.
import { Counter } from "./counter";

describe("Counter", () => {
  it("starts at the given value", () => {
    expect.hasAssertions();
    expect(new Counter(3).increment(0)).toBe(3);
  });
});

describe("Counter.increment", () => {
  it("adds the given amount", () => {
    expect.hasAssertions();
    const c = new Counter();
    expect(c.increment(2)).toBe(2);
  });
});

describe("Counter.reset", () => {
  it("resets to zero", () => {
    expect.hasAssertions();
    const c = new Counter(5);
    c.reset();
    expect(c.increment(0)).toBe(0);
  });
});
`);
    expect(() => parseSource(result.content, ".ts")).not.toThrow();
  });

  it("fails in Jest when a conditional assertion never executes", async () => {
    const sourcePath = path.join(dir, "flag.js");
    await writeFile(sourcePath, "export function flag() { return false; }");
    const provider = new FakeProvider({ suites: [{ functionName: "flag", cases: [
      { name: "conditional", category: "normal", body: "if (flag()) expect(flag()).toBe(true);" },
    ] }] });
    const result = await generateTests({ source: await validateSourceFile(sourcePath), provider });
    await writeTestFile(result.testPath, result.content);
    const run = await runJest({ testPath: result.testPath, sourcePath });
    expect(run.failed).toBe(1);
    expect(run.tests[0].failure?.message).toContain("hasAssertions");
  }, 30_000);

  it("wraps async bodies in async callbacks", async () => {
    const file = path.join(dir, "wait.ts");
    await writeFile(file, "export async function wait(): Promise<number> {\n  return 1;\n}\n");
    const provider = new FakeProvider({
      suites: [{ functionName: "wait", cases: [{ name: "resolves to 1", category: "normal", body: "await expect(wait()).resolves.toBe(1);" }] }],
    });

    const result = await generateTests({ source: await validateSourceFile(file), provider });

    expect(result.content).toContain('it("resolves to 1", async () => {');
  });

  it("fails clearly when the file exports no functions", async () => {
    const file = path.join(dir, "constants.ts");
    await writeFile(file, "export const LIMIT = 10;\n");
    const provider = new FakeProvider({ suites: [] });

    await expect(generateTests({ source: await validateSourceFile(file), provider })).rejects.toThrow(GenerationError);
    expect(provider.requests).toHaveLength(0);
  });

  it("fails when every case is rejected", async () => {
    const provider = new FakeProvider({ suites: [{ functionName: "add", cases: [{ name: "bad", category: "normal", body: "add(1, 2);" }] }] });
    const source = await validateSourceFile("examples/math.ts", root);

    await expect(generateTests({ source, provider })).rejects.toThrow(/no usable test cases \(1 rejected\)/);
  });
});

describe("writeTestFile", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "assertloom-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("overwrites its own files but not hand-written ones", async () => {
    const generated = path.join(dir, "a.test.preview.ts");
    const handWritten = path.join(dir, "b.test.preview.ts");
    await writeFile(generated, `${GENERATED_HEADER} old\n`);
    await writeFile(handWritten, "// my tests\n");

    expect(await writeTestFile(generated, "new")).toEqual({ overwritten: true });
    await expect(writeTestFile(handWritten, "new")).rejects.toBeInstanceOf(TestFileExistsError);
    expect(await readFile(handWritten, "utf8")).toBe("// my tests\n");

    await writeTestFile(handWritten, "forced", true);
    expect(await readFile(handWritten, "utf8")).toBe("forced");
  });

  it("reports a diff before overwriting changed content", async () => {
    const file = path.join(dir, "a.test.ts");
    const diffs: string[][] = [];
    await writeTestFile(file, `${GENERATED_HEADER}\nkeep\nold\n`);
    await writeTestFile(file, `${GENERATED_HEADER}\nkeep\nnew\n`, false, (d) => diffs.push(d));
    await writeTestFile(file, `${GENERATED_HEADER}\nkeep\nnew\n`, false, (d) => diffs.push(d));

    expect(diffs).toEqual([["@@ -1,4 +1,4 @@", ` ${GENERATED_HEADER}`, " keep", "-old", "+new", " "]]);
  });
});

describe("renderTestFile", () => {
  it("does not indent lines inside multi-line template literals", async () => {
    const plan = await planFor("examples/math.ts");
    const body = "const s = `a\nb\n\n  c`;\nexpect(s).toBe('a\\nb\\n\\n  c');";
    const content = renderTestFile({
      sourceFile: "math.ts",
      preamble: plan.statements,
      suites: [{ binding: plan.bindings[0], cases: [{ name: "keeps text", category: "normal", body, async: false }] }],
      extension: ".ts",
    });

    expect(content).toContain("    const s = `a\nb\n\n  c`;\n    expect(s)");
  });
});

describe("unifiedDiff", () => {
  it("shows changed lines with context and hunk headers", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
    const after = ["a", "B", "c", "d", "e", "f", "g", "h", "i", "j", "k"].join("\n");

    expect(unifiedDiff(before, after, { context: 1 })).toEqual(["@@ -1,3 +1,3 @@", " a", "-b", "+B", " c", "@@ -10,1 +10,2 @@", " j", "+k"]);
    expect(unifiedDiff("same", "same")).toEqual([]);
  });
});
