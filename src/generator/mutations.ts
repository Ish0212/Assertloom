import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import traverse from "@babel/traverse";
import { parse } from "@babel/parser";
import { pluginsFor } from "../analyzer/parser.js";
import { runJest, type RunResult } from "../runner/index.js";
import type { SupportedExtension } from "../types/index.js";
import { importSpecifier } from "./importPlan.js";
import { strengthen, type Context, type SuiteState } from "./strengthen.js";
import { renderTestFile } from "./testWriter.js";

const replacements = new Map(Object.entries({
  ">=": ">", ">": ">=", "<": "<=", "<=": "<", "===": "!==", "!==": "===",
  "==": "!=", "!=": "==", "+": "-", "-": "+", "&&": "||", "||": "&&",
}));
interface Mutation { offset: number; line: number; original: string; replacement: string }
export function mutations(code: string, extension: SupportedExtension, limit: number) {
  const ast = parse(code, { sourceType: "unambiguous", plugins: pluginsFor(extension), tokens: true });
  const result: Mutation[] = [];
  const tokens = ast.tokens ?? [];
  traverse(ast, {
    "BinaryExpression|LogicalExpression"(p) {
      const n = p.node;
      if (n.type !== "BinaryExpression" && n.type !== "LogicalExpression") return;
      const replacement = replacements.get(n.operator);
      if (!replacement || n.left.end == null || n.right.start == null) return;
      const token = tokens.find(t => t.start >= n.left.end! && t.end <= n.right.start! && code.slice(t.start, t.end) === n.operator);
      if (token) result.push({ offset: token.start, line: token.loc.start.line, original: n.operator, replacement });
    },
  });
  return result.sort((a,b) => a.offset - b.offset).slice(0, limit);
}

type Outcome = "killed" | "survived" | "inconclusive";
type Finding = Mutation & { outcome: Outcome };
export function score(findings: Finding[]) {
  const killed = findings.filter(f => f.outcome === "killed").length;
  const survived = findings.filter(f => f.outcome === "survived").length;
  return { findings, killed, survived, inconclusive: findings.length - killed - survived,
    percent: killed + survived ? Math.round(1000 * killed / (killed + survived)) / 10 : null };
}

function classify(control: RunResult, run: RunResult): Outcome {
  if (run.infra || run.sourceRestored || run.status === "error" || !run.passed && !run.failed) return "inconclusive";
  for (const t of control.tests.filter(t => t.status === "passed")) {
    const test = run.tests.find(r => r.suite === t.suite && r.name === t.name);
    if (!test || test.status === "skipped" || test.failure?.kind === "timeout") return "inconclusive";
  }
  return run.failed ? "killed" : "survived";
}

async function evaluate(ctx: Context, state: SuiteState, code: string, changes: Mutation[], runner: typeof runJest) {
  const { source, generation } = ctx;
  const stem = "assertloom-" + randomUUID();
  const sourcePath = path.join(path.dirname(source.absolutePath), stem + source.extension);
  const testPath = path.join(path.dirname(generation.testPath), stem + ".test.preview" + source.extension);
  const original = JSON.stringify(importSpecifier(generation.testPath, source.absolutePath));
  const redirect = JSON.stringify(importSpecifier(testPath, sourcePath));
  const preamble = generation.preamble.map(line => line.replace(original, () => redirect));
  if (!preamble.some(line => line.includes(redirect))) throw new Error("Could not redirect the source import.");
  const content = renderTestFile({ sourceFile: generation.analysis.file, preamble, extension: source.extension, suites: state.suites });
  const run = () => runner({ testPath, sourcePath, timeoutMs: 30000, allowNetwork: ctx.allowNetwork });
  const findings: Finding[] = [];
  await writeFile(sourcePath, code, { flag: "wx" });
  try {
    await writeFile(testPath, content, { flag: "wx" });
    try {
      const control = await run();
      if (classify(state.run, control) !== "survived" || control.passed !== state.run.passed) {
        return score(changes.map(m => ({ ...m, outcome: "inconclusive" })));
      }
      for (const m of changes) {
        await writeFile(sourcePath, code.slice(0, m.offset) + m.replacement + code.slice(m.offset + m.original.length));
        findings.push({ ...m, outcome: classify(control, await run()) });
      }
      return score(findings);
    } finally {
      await rm(testPath, { force: true });
    }
  } finally {
    await rm(sourcePath, { force: true });
  }
}

export async function improveMutations(ctx: Context, state: SuiteState, limit: number, runner = runJest) {
  if (state.run.status !== "passed" || !state.run.passed) return;
  const code = await readFile(ctx.source.absolutePath, "utf8");
  const changes = mutations(code, ctx.source.extension, limit);
  const before = changes.length ? await evaluate(ctx, state, code, changes, runner) : score([]);
  let after = before;
  const survivors = before.findings.filter(m => m.outcome === "survived");
  if (!survivors.length) return { before, after };
  const guidance = "Find inputs that distinguish the original behavior from these surviving mutations. Assert the original behavior. " +
    survivors.map(m => "Line " + m.line + ": " + m.original + " changed to " + m.replacement).join("; ");
  const pass = await strengthen(ctx, state, guidance, async candidate => {
    const result = await evaluate(ctx, candidate, code, changes, runner);
    if (result.killed <= before.killed || before.findings.some((m, i) =>
      (m.outcome === "killed" && result.findings[i].outcome !== "killed") ||
      (m.outcome !== "inconclusive" && result.findings[i].outcome === "inconclusive"))) return false;
    after = result;
    return true;
  }, runner);
  return { before, after, pass };
}
