import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Budget } from "../ai/pricing.js";
import type { LLMProvider, TokenUsage } from "../ai/provider.js";
import type { SourceFile } from "../types/index.js";
import { runJest, type RunResult } from "../runner/index.js";
import { BudgetExceededError, GenerationError, generateTests, type GenerationResult } from "./testGenerator.js";
import { renderTestFile } from "./testWriter.js";
import { MAX_CASES_PER_FUNCTION, type ValidatedSuite } from "./validate.js";

export interface SuiteState {
  run: RunResult;
  suites: ValidatedSuite[];
  content: string;
  sourceUnchanged: boolean;
}

export interface Improvement {
  reason: string;
  added: number;
  usage?: TokenUsage;
}

export interface Context {
  source: SourceFile;
  provider: LLMProvider;
  budget: Budget;
  generation: GenerationResult;
  mock?: string[];
  keepReal?: string[];
  allowNetwork: boolean;
  existing?: boolean;
}

export function improvesCoverage(before: RunResult, after: RunResult) {
  const metrics = ["lines", "branches", "functions", "statements"] as const;
  const deltas = metrics.map(k => {
    const value = before.coverage?.[k];
    return value == null ? 0 : (after.coverage?.[k] ?? -1) - value;
  });
  return deltas.every(d => d >= 0) && deltas.some(d => d > 0);
}

export async function strengthen(ctx: Context, state: SuiteState, guidance: string,
  accept: (candidate: SuiteState) => Promise<boolean>, runner = runJest): Promise<Improvement> {
  const { generation, source } = ctx;
  const report: Improvement = { added: 0, reason: "no new cases" };
  if (!guidance || state.run.status !== "passed") return { ...report, reason: "no eligible targets" };
  let extra: GenerationResult;
  try {
    extra = await generateTests({
      ...ctx, testPath: generation.testPath,
      guidance: "Supplemental pass. Only return new cases for the following gaps. " + guidance,
    });
  } catch (error) {
    if (error instanceof GenerationError) return { ...report, reason: error instanceof BudgetExceededError ? "budget" : "no usable cases" };
    throw error;
  }
  report.usage = extra.usage;
  if (extra.promptSource !== generation.promptSource || extra.preamble.join("\n") !== generation.preamble.join("\n")) {
    return { ...report, reason: "source or imports changed" };
  }
  const suites = state.suites.map(s => ({ ...s, cases: [...s.cases] }));
  let added = 0;
  for (const suite of extra.suites) {
    let target = suites.find(s => s.binding.binding === suite.binding.binding);
    if (!target) {
      target = { binding: suite.binding, cases: [] };
      suites.push(target);
    }
    for (const c of suite.cases) {
      if (target.cases.length >= MAX_CASES_PER_FUNCTION) break;
      if (target.cases.some(old => old.body === c.body || old.name === c.name)) continue;
      target.cases.push(c);
      added++;
    }
  }
  if (!added) return report;
  const content = renderTestFile({ sourceFile: generation.analysis.file, extension: source.extension, preamble: generation.preamble, suites });
  const testPath = path.join(path.dirname(generation.testPath), "assertloom-" + randomUUID() + ".test.preview" + source.extension);
  await writeFile(testPath, content, { flag: "wx" });
  try {
    const run = await runner({ sourcePath: source.absolutePath, testPath, allowNetwork: ctx.allowNetwork });
    if (run.sourceRestored) state.sourceUnchanged = false;
    const complete = suites.every(s => s.cases.every(c => run.tests.some(t =>
      t.suite === s.binding.binding && t.name === c.name && t.status === (c.skipReason ? "skipped" : "passed"))));
    if (run.status !== "passed" || !complete || run.sourceRestored) return { ...report, reason: "candidate failed validation" };
    const candidate = { ...state, content, suites, run };
    if (!await accept(candidate)) return { ...report, reason: "no improvement" };
    await writeFile(generation.testPath, content);
    Object.assign(state, candidate);
    return { ...report, reason: "accepted", added };
  } finally {
    await rm(testPath, { force: true });
  }
}

export function improveCoverage(ctx: Context, state: SuiteState, runner = runJest) {
  const gaps = state.run.gaps;
  const guidance = gaps && (gaps.statements.length || gaps.branches.length)
    ? "Uncovered statement lines: " + gaps.statements.slice(0, 60).join(", ") +
      ". Untaken branch lines: " + gaps.branches.slice(0, 60).join(", ") + ". Use 1-based source lines."
    : "";
  return strengthen(ctx, state, guidance, async candidate => improvesCoverage(state.run, candidate.run), runner);
}
