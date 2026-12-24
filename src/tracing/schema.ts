import { createHash } from "node:crypto";
import path from "node:path";
import { estimateCost } from "../ai/pricing.js";
import type { TokenUsage } from "../ai/provider.js";
import { redactSecrets } from "../ai/redact.js";
import type { GenerationResult } from "../generator/testGenerator.js";
import { classifyTestFailure } from "../repair/classifyFailure.js";
import type { RepairAttempt } from "../repair/repairLoop.js";
import type { RunResult } from "../runner/types.js";

export type TraceMetadata = Record<string, string | number | boolean | string[] | Record<string, number>>;

function defined(metadata: TraceMetadata): TraceMetadata {
  return Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined));
}

export function rootMetadata(options: {
  version: string;
  provider: string;
  model: string;
  file: string;
  language: string;
  dryRun: boolean;
  run: boolean;
  repair: boolean;
  maxAttempts: number;
  maxCostUsd: number;
  allowNetwork: boolean;
}): TraceMetadata {
  return defined({
    "assertloom.version": options.version,
    command: "generate",
    provider: options.provider,
    model: options.model,
    "target.file.ext": path.extname(options.file).replace(/^\./, ""),
    "target.file.basenameHash": createHash("sha256").update(path.basename(options.file)).digest("hex").slice(0, 12),
    "target.language": options.language,
    "options.dryRun": options.dryRun,
    "options.run": options.run,
    "options.repair": options.repair,
    "options.maxAttempts": options.maxAttempts,
    "options.maxCostUsd": options.maxCostUsd,
    "options.allowNetwork": options.allowNetwork,
    runner: "jest",
  });
}

export function analysisMetadata(result: GenerationResult): TraceMetadata {
  return {
    "functions.total": result.analysis.functions.length,
    "functions.exported": result.analysis.functions.filter((fn) => fn.exported).length,
    "imports.total": result.analysis.imports.length,
    "dependencies.mocked": result.mocks.mocked.length + result.mocks.globals.length,
    "dependencies.keptReal": result.mocks.real.length,
    "redactions.count": result.redactions,
  };
}

export function generationMetadata(result: GenerationResult): TraceMetadata {
  const cases = result.suites.flatMap((suite) => suite.cases);
  const byCategory: Record<string, number> = {};
  for (const testCase of cases) byCategory[testCase.category] = (byCategory[testCase.category] ?? 0) + 1;
  return {
    "targets.count": result.analysis.functions.filter((fn) => fn.exported).length,
    "suites.count": result.suites.length,
    "cases.count": cases.length,
    "cases.byCategory": byCategory,
    "validation.invalid": result.rejected.length,
  };
}

export function llmMetadata(options: {
  provider: string;
  model: string;
  operation: "generate" | "repair";
  attempt?: number;
  usage: TokenUsage;
  valid: boolean;
}): TraceMetadata {
  const cost = estimateCost(options.model, options.usage);
  return defined({
    provider: options.provider,
    model: options.model,
    operation: options.operation,
    attempt: options.attempt,
    "tokens.input": options.usage.inputTokens,
    "tokens.output": options.usage.outputTokens,
    "tokens.total": options.usage.inputTokens + options.usage.outputTokens,
    "cost.usd.estimated": cost,
    "cost.source": cost === undefined ? undefined : "assertloom-pricing",
    "response.valid": options.valid,
  } as TraceMetadata);
}

export function runMetadata(run: RunResult, attempt?: number): TraceMetadata {
  const categories: Record<string, number> = {};
  for (const test of run.tests) {
    if (test.status !== "failed") continue;
    const category = classifyTestFailure(test).category;
    categories[category] = (categories[category] ?? 0) + 1;
  }
  return defined({
    runner: "jest",
    attempt,
    status: run.status,
    "tests.total": run.total,
    "tests.passed": run.passed,
    "tests.failed": run.failed,
    "tests.skipped": run.skipped,
    durationMs: run.durationMs,
    timeout: run.infra?.kind === "timeout",
    "coverage.line": run.coverage?.lines ?? undefined,
    "coverage.branch": run.coverage?.branches ?? undefined,
    "failure.categories": categories,
    "infra.kind": run.infra?.kind,
  } as TraceMetadata);
}

export function repairAttemptMetadata(attempt: RepairAttempt): TraceMetadata {
  return defined({
    attempt: attempt.attempt,
    "targets.count": attempt.requested,
    "proposals.count": attempt.changes.length,
    "proposals.invalid": attempt.invalid.length,
    "tests.passed.before": attempt.before.passed,
    "tests.failed.before": attempt.before.failed,
    "tests.passed.after": attempt.after?.passed,
    "tests.failed.after": attempt.after?.failed,
    regressed: attempt.regressed,
    "tokens.input": attempt.usage.inputTokens,
    "tokens.output": attempt.usage.outputTokens,
  } as TraceMetadata);
}

const HOME_PATH = /(?:\/home\/[^/\s"']+|\/Users\/[^/\s"']+|[A-Za-z]:\\Users\\[^\\\s"']+)/g;

/** Second privacy layer for span attributes. Metadata is already counts and enums by design. */
export function redactTraceAttributes(attributes: Record<string, unknown>): Record<string, unknown> {
  const redactValue = (value: unknown): unknown => {
    if (typeof value === "string") return redactSecrets(value).code.replace(HOME_PATH, "<home>");
    if (Array.isArray(value)) return value.map(redactValue);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactValue(entry)]));
    }
    return value;
  };
  return Object.fromEntries(
    Object.entries(attributes)
      .filter(([key]) => !/^(input|output|prompt)(\.|$)/i.test(key))
      .map(([key, value]) => [key, redactValue(value)]),
  );
}
