import { createHash } from "node:crypto";
import path from "node:path";
import { estimateCost } from "../ai/pricing.js";
import type { TokenUsage } from "../ai/provider.js";
import { redactSecrets } from "../ai/redact.js";
import type { GenerationResult } from "../generator/testGenerator.js";
import { classifyTestFailure } from "../repair/classifyFailure.js";
import type { RepairAttempt } from "../repair/repairLoop.js";
import type { RunResult } from "../runner/types.js";

type MetadataValue = string | number | boolean | string[] | Record<string, number>;
export type TraceMetadata = Record<string, MetadataValue>;

function defined(metadata: Record<string, MetadataValue | undefined>): TraceMetadata {
  return Object.fromEntries(Object.entries(metadata).filter((entry): entry is [string, MetadataValue] => entry[1] !== undefined));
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

export function analysisMetadata(result: Pick<GenerationResult, "analysis" | "mocks" | "redactions">): TraceMetadata {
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
  });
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
  });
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
  });
}

// The SDK exempts model and environment attributes from the export redactor.
// Only send short identifiers, since compatible providers may return local paths.
export function traceLabel(value: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value) && !redactSecrets(value).redactions
    ? value
    : "redacted";
}

/** The SDK also passes exception events and status descriptions through this hook.
 * Only our serialized metadata and numeric metrics should reach the exporter. */
export function redactTraceAttributes(attributes: Record<string, unknown>): Record<string, string | number | boolean> {
  const safe: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (key === "traceroot.span.metadata" && typeof value === "string") {
      safe[key] = redactSecrets(value).code;
    } else if (typeof value === "number" || typeof value === "boolean") {
      safe[key] = value;
    }
  }
  return safe;
}
