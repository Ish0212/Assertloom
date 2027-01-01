import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Option, type Command } from "commander";
import { createProvider, generationMode, PROVIDERS } from "../../ai/index.js";
import { Budget, estimateCost, formatUsd } from "../../ai/pricing.js";
import type { TokenUsage } from "../../ai/provider.js";
import { UserError } from "../../errors.js";
import { generateTests, testPathFor, TestFileExistsError, writeTestFile, type GenerationResult } from "../../generator/index.js";
import { improveMutations } from "../../generator/mutations.js";
import { improveCoverage } from "../../generator/strengthen.js";
import { REPAIR_WARNING, reviewFailures } from "../../repair/review.js";
import { MAX_REPAIR_ATTEMPTS, repairTests, summarize, type RepairResult, type StopReason } from "../../repair/index.js";
import { runJest, type RunResult } from "../../runner/index.js";
import { formatCoverage, printRunResult } from "../report.js";
import { validateSourceFile } from "../validateFile.js";
import {
  currentTraceId,
  initTracing,
  rootMetadata,
  runMetadata,
  shutdownTracing,
  traceSpan,
  type TraceMetadata,
  updateSpanMetadata,
} from "../../tracing/index.js";

interface GenerateOptions {
  provider: string;
  model?: string;
  fast?: boolean;
  quality?: boolean;
  baseUrl?: string;
  out?: string;
  dryRun?: boolean;
  force?: boolean;
  run: boolean;
  repair: boolean;
  maxAttempts: string;
  report?: string;
  mock: string[];
  keepReal: string[];
  allowNetwork?: boolean;
  maxCost: string;
  incremental?: boolean;
  existing?: boolean;
  mutate?: boolean;
  maxMutants: string;
  improveCoverage?: boolean;
  trace?: boolean;
  traceHost?: string;
}

export const DEFAULT_MAX_COST_USD = 1;

function tokens(usage: TokenUsage, model: string): string {
  const cost = estimateCost(model, usage);
  return `${usage.inputTokens.toLocaleString()} in / ${usage.outputTokens.toLocaleString()} out${cost === undefined ? "" : `, ≈${formatUsd(cost)}`}`;
}

const collect = (value: string, previous: string[]) => [...previous, value];

function printMocks(result: GenerationResult): void {
  const { mocked, real, globals } = result.mocks;
  const names = [...mocked.map((m) => m.source), ...globals.map((g) => `global ${g}`)];
  if (names.length) console.log(`✓ Mocked ${names.length} ${names.length === 1 ? "dependency" : "dependencies"}: ${names.join(", ")}`);
  for (const m of mocked) console.log(`  - ${m.source}: ${m.reason}${m.virtual ? " (virtual mock)" : ""}`);
  if (real.length) console.log(`  Kept real: ${real.map((r) => `${r.source} (${r.reason})`).join(", ")}`);
}

function relative(file: string): string {
  return path.relative(process.cwd(), file) || file;
}

/** Prints what changes in an existing test file before it is overwritten. Previews are scratch files. */
function showDiff(file: string): ((diff: string[]) => void) | undefined {
  if (file.includes(".test.preview.")) return undefined;
  return (diff) => {
    console.log(`\nOverwriting ${relative(file)}. Changes:`);
    for (const line of diff) console.log(`  ${line}`);
  };
}

const STOP_MESSAGES: Record<StopReason, string> = {
  "all-passing": "all tests pass",
  "max-attempts": "reached the repair limit",
  regressed: "a repair broke passing tests and was reverted",
  "no-valid-repairs": "the model proposed no usable repairs",
  unrepairable: "the remaining failures cannot be fixed by editing tests",
  budget: "another repair round could exceed the spending limit",
};

function printRepair(repair: RepairResult, model: string): void {
  for (const attempt of repair.attempts) {
    const counts = (["fix", "skip", "remove"] as const)
      .map((action) => [action, attempt.changes.filter((c) => c.action === action).length] as const)
      .filter(([, n]) => n > 0)
      .map(([action, n]) => `${n} ${action === "fix" ? "fixed" : action === "skip" ? "flagged as source bugs" : "removed"}`);
    const after = attempt.after ? ` → ${attempt.after.passed} passed, ${attempt.after.failed} failed` : "";
    console.log(`${attempt.regressed ? "!" : "✓"} Repair attempt ${attempt.attempt}: ${counts.join(", ") || "no changes"}${after}`);
    for (const change of attempt.changes) console.log(`  - ${change.action} ${change.functionName} › "${change.name}": ${change.reason}`);
    for (const invalid of attempt.invalid) console.log(`  ! ignored repair for ${invalid.functionName} › "${invalid.name}": ${invalid.reason}`);
    if (attempt.regressed) console.log("  ! This attempt broke passing tests; it was reverted.");
  }
  for (const change of repair.gaveUp) console.log(`  - skipped ${change.functionName} › "${change.name}": ${change.reason}`);

  const { final } = repair;
  const total = final.passed + final.failed + final.skipped;
  const skipped = final.skipped ? `, ${final.skipped} skipped` : "";
  console.log(`✓ Final result: ${final.passed}/${total} passing${skipped} (${STOP_MESSAGES[repair.stopReason]})`);
  if (final.coverage) console.log(`✓ Coverage: ${formatCoverage(final.coverage)}`);
  console.log(`  Repair tokens: ${tokens(repair.usage, model)}`);
  if (!repair.sourceUnchanged) console.error("✗ A test run modified the source file. Assertloom restored the original contents.");
}

function buildReport(file: string, generation: GenerationResult, run: RunResult, repair: RepairResult | undefined, budget: Budget, traceId?: string) {
  return {
    file,
    model: generation.model,
    generationMode: generation.generationMode,
    mocks: { mocked: generation.mocks.mocked, real: generation.mocks.real, globals: generation.mocks.globals },
    generated: generation.suites.reduce((n, s) => n + s.cases.length, 0),
    rejected: generation.rejected,
    syntaxRetry: generation.syntaxRetry,
    initial: repair?.initial ?? summarize(run),
    attempts: repair?.attempts ?? [],
    gaveUp: repair?.gaveUp ?? [],
    final: summarize(run),
    stopReason: repair?.stopReason ?? (run.status === "passed" ? "all-passing" : "not-repaired"),
    sourceUnchanged: repair?.sourceUnchanged ?? !run.sourceRestored,
    usage: {
      generation: generation.usage,
      repair: repair?.usage ?? { inputTokens: 0, outputTokens: 0 },
    },
    costUsd: budget.spentUsd ?? null,
    tracing: { enabled: !!traceId, traceId: traceId ?? null },
  };
}

export function registerGenerateCommand(program: Command): void {
  program
    .command("generate")
    .description("Generate and run Jest tests, leaving failures active for human review")
    .argument("<file>", "path to a JavaScript or TypeScript source file")
    .addOption(new Option("--provider <name>", "LLM provider").choices(PROVIDERS).default("openai"))
    .addOption(new Option("--fast", "disable extra generation reasoning on gpt-5.4-mini or gpt-6-luna").conflicts("quality"))
    .addOption(new Option("--quality", "use adaptive generation reasoning on gpt-6-luna (default) or gpt-5.4-mini").conflicts("fast"))
    .option("--model <model>", "model name (default: $ASSERTLOOM_MODEL or the provider default)")
    .option("--base-url <url>", "server URL for --provider openai-compatible (default: $ASSERTLOOM_BASE_URL)")
    .option("--out <path>", "where to write the tests (default: <file>.test.preview.<ext>, promoted to <file>.test.<ext> when all pass)")
    .option("--dry-run", "print the generated tests instead of writing or running them")
    .option("--incremental", "reuse validated suites for unchanged functions from the local cache")
    .option("--existing", "consider sibling test titles and skip duplicate bodies")
    .option("--mutate", "measure mutation score and target surviving mutations")
    .option("--max-mutants <n>", "maximum mutations per pass (1-25)", "5")
    .option("--improve-coverage", "try one extra generation pass for uncovered lines and branches")
    .option("--no-run", "write the preview file without running it")
    .option("--no-repair", "do not try to repair failing tests")
    .option("--max-attempts <n>", "opt into 1-3 automatic repair rounds (0 keeps failures for review)", "0")
    .option("--report <file>", "write before/after results of every run and repair round as JSON")
    .option("--mock <module>", "mock this import even if Assertloom would keep it real (repeatable)", collect, [])
    .option("--keep-real <module>", "do not mock this import (repeatable)", collect, [])
    .option("--allow-network", "let generated tests open network connections (blocked by default)")
    .option("--max-cost <usd>", "stop before model calls could push spending past this many US dollars", String(DEFAULT_MAX_COST_USD))
    .option("--force", "overwrite an existing test file that Assertloom did not generate")
    .option("--trace", "send a metadata-only trace to traceroot (requires TRACEROOT_API_KEY; no code or prompts are sent)")
    .option("--trace-host <url>", "traceroot host URL for --trace (default: $TRACEROOT_HOST_URL or https://app.traceroot.ai)")
    .action(async (file: string, options: GenerateOptions) => {
      const tracing = await initTracing({ enabled: options.trace, hostUrl: options.traceHost });
      if (tracing) console.log("Tracing to traceroot (metadata only)");
      let traceId: string | undefined;
      try {
        await traceSpan("assertloom.generate", "agent", { command: "generate" }, async () => {
          traceId = currentTraceId();
          // The SDK replaces span metadata on each update. Publish one snapshot after all writes.
          const metadata = tracing ? { command: "generate", outcome: "error" } : undefined;
          try {
            const outcome = await runGenerate(file, options, { traceId, metadata, version: program.version() ?? "unknown" });
            if (metadata) metadata.outcome = outcome;
          } finally {
            if (metadata) updateSpanMetadata(metadata);
          }
        }, ["assertloom", "test-generation"]);
      } finally {
        await shutdownTracing();
        if (tracing && traceId) console.log(`  Trace ID: ${traceId}`);
      }
    });
}

async function runGenerate(
  file: string,
  options: GenerateOptions,
  { traceId, metadata, version }: { traceId?: string; metadata?: TraceMetadata; version: string },
) {
  const maxMutants = Number(options.maxMutants);
  if (!Number.isInteger(maxMutants) || maxMutants < 1 || maxMutants > 25) throw new UserError("--max-mutants must be an integer from 1 to 25.");
  if (options.mutate && (!options.run || options.dryRun)) throw new UserError("--mutate requires a test run.");
  if (options.improveCoverage && (!options.run || options.dryRun)) throw new UserError("--improve-coverage requires a test run.");
  const maxAttempts = Number(options.maxAttempts);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 0 || maxAttempts > MAX_REPAIR_ATTEMPTS) {
    throw new UserError(`--max-attempts must be a whole number from 0 to ${MAX_REPAIR_ATTEMPTS}.`);
  }
  const maxCost = Number(options.maxCost);
  if (!Number.isFinite(maxCost) || maxCost <= 0) throw new UserError("--max-cost must be a positive number of US dollars.");
  const source = await validateSourceFile(file);
  const provider = createProvider(options.provider, {
    mode: generationMode(options), model: options.model, baseUrl: options.baseUrl,
  });
  if (metadata) Object.assign(metadata, rootMetadata({
    version,
    provider: provider.name,
    model: provider.model,
    file: source.inputPath,
    language: source.language,
    dryRun: !!options.dryRun,
    run: options.run,
    repair: options.repair && maxAttempts > 0,
    maxAttempts,
    maxCostUsd: maxCost,
    allowNetwork: !!options.allowNetwork,
  }));
  const budget = new Budget(provider.model, maxCost);
  const testPath = options.out ? path.resolve(options.out) : undefined;
  const allowNetwork = !!options.allowNetwork;

  console.log(`Generating tests for ${source.inputPath} with ${provider.name} (${provider.model})...`);
  const existing = options.existing || options.incremental;
  const result = await generateTests({
    source, provider, testPath, mock: options.mock, keepReal: options.keepReal, budget,
    incremental: options.incremental, existing, endpoint: options.baseUrl ?? process.env.ASSERTLOOM_BASE_URL,
  });
  if (result.reused) console.log("Reused " + result.reused.length + " cached suites");
  if (result.existingCount) console.log("Considered " + result.existingCount + " existing test titles");

  const exported = result.analysis.functions.filter((f) => f.exported).length;
  const caseCount = result.suites.reduce((n, s) => n + s.cases.length, 0);
  if (metadata) metadata["tests.generated"] = caseCount;
  const byCategory = (category: string) =>
    result.suites.reduce((n, s) => n + s.cases.filter((c) => c.category === category).length, 0);

  console.log(`✓ Analyzed ${exported} exported functions and methods (${result.suites.length} tested)`);
  printMocks(result);
  if (result.redactions) console.log(`✓ Redacted ${result.redactions} likely secrets before sending`);
  console.log(
    `✓ Generated ${caseCount} test cases (${byCategory("normal")} normal, ${byCategory("edge")} edge, ${byCategory("error")} error)`,
  );
  if (result.syntaxRetry) {
    const { recovered, requested, status } = result.syntaxRetry;
    console.log("  Syntax retry: " + recovered + "/" + requested + " recovered (" + status + ")");
  }
  for (const r of result.rejected) console.log(`  ! rejected ${r.functionName} › "${r.name}": ${r.reason}`);
  console.log(`  Tokens: ${tokens(result.usage, result.model)} (${result.model})`);

  if (options.dryRun) {
    console.log(`\n${result.content}`);
    return "dry-run";
  }

  await traceSpan("assertloom.write_output", "tool", { "output.promoted": false, force: !!options.force }, () =>
    writeTestFile(result.testPath, result.content, options.force, showDiff(result.testPath)),
  );
  if (!options.run) {
    console.log(`\nTests saved to ${relative(result.testPath)} (not run)`);
    return "not-run";
  }

  let run = await traceSpan("assertloom.run_tests.initial", "tool", { runner: "jest" }, async () => {
    const initial = await runJest({ testPath: result.testPath, sourcePath: source.absolutePath, allowNetwork });
    if (metadata) updateSpanMetadata(runMetadata(initial));
    return initial;
  });
  printRunResult(run);
  let content = result.content;
  let repair: RepairResult | undefined;

  const firstRun = run;
  if (firstRun.status === "failed") {
    console.warn("Human review required. " + REPAIR_WARNING);
    for (const item of reviewFailures(firstRun)) console.warn("  " + item.suite + " / " + item.name + ": " + item.check);
  }
  if (run.status === "failed" && options.repair && maxAttempts > 0) {
    repair = await repairTests({
      provider,
      analysis: result.analysis,
      promptSource: result.promptSource,
      sourcePath: source.absolutePath,
      testPath: result.testPath,
      extension: source.extension,
      preamble: result.preamble,
      mockSummary: result.mocks.summary,
      suites: result.suites,
      initialRun: run,
      maxAttempts,
      allowNetwork,
      budget,
    });
    printRepair(repair, result.model);
    run = repair.run;
    content = repair.content;
  }

  const ctx = { source, provider, budget, existing, generation: result, mock: options.mock, keepReal: options.keepReal, allowNetwork };
  const state = { run, content, suites: repair?.suites ?? result.suites, sourceUnchanged: repair?.sourceUnchanged ?? !run.sourceRestored };
  const report = buildReport(source.inputPath, result, run, repair, budget, traceId);
  const coveragePass = options.improveCoverage ? await improveCoverage(ctx, state) : undefined;
  if (coveragePass) console.log("Coverage pass: " + coveragePass.reason + " (" + coveragePass.added + " added)");
  const mutation = options.mutate ? await improveMutations(ctx, state, maxMutants) : undefined;
  if (mutation) {
    const { before, after, pass } = mutation;
    const percent = (n: number | null) => n === null ? "n/a" : n + "%";
    console.log("Mutation score: " + percent(before.percent) + " -> " + percent(after.percent) +
      " (" + after.killed + " killed, " + after.survived + " survived, " + after.inconclusive + " inconclusive)");
    if (pass) console.log("Mutation pass: " + pass.reason + " (" + pass.added + " added)");
  }
  run = state.run;
  content = state.content;
  if (coveragePass?.added && run.coverage) console.log("Coverage: " + formatCoverage(run.coverage));
  if (options.report) {
    await writeFile(options.report, JSON.stringify({
      ...report, reviewRequired: firstRun.failed > 0, review: reviewFailures(firstRun, run),
      reused: result.reused, existingCount: result.existingCount, coveragePass, mutation, final: summarize(run), sourceUnchanged: state.sourceUnchanged,
      costUsd: budget.spentUsd ?? null, totalUsage: budget.usage,
    }, null, 2));
    console.log(`  Report written to ${relative(path.resolve(options.report))}`);
  }

  if (metadata) {
    metadata["tests.passed.final"] = run.passed;
    metadata["repair.attempts"] = repair?.attempts.length ?? 0;
    metadata["repair.stopReason"] = repair?.stopReason ?? (run.status === "passed" ? "all-passing" : "not-repaired");
    metadata["tokens.input"] = budget.usage.inputTokens;
    metadata["tokens.output"] = budget.usage.outputTokens;
    const cost = budget.spentUsd;
    if (cost !== undefined) metadata["cost.usd.estimated"] = cost;
  }
  if (run.status !== "passed") {
    console.log(`\nTests kept in ${relative(result.testPath)} for review.`);
    process.exitCode = 1;
    return run.status === "error" ? "error" : "partial";
  }

  if (result.saveCache && firstRun.failed === 0 && state.sourceUnchanged && run.passed > 0) {
    await result.saveCache(state.suites);
  }

  if (testPath) {
    console.log(`\nTests saved to ${relative(result.testPath)}`);
    return "success";
  }

  const finalPath = testPathFor(source.absolutePath);
  try {
    await traceSpan("assertloom.write_output", "tool", { "output.promoted": true, force: !!options.force }, () =>
      writeTestFile(finalPath, content, options.force, showDiff(finalPath)),
    );
    await rm(result.testPath);
    console.log(`\nTests saved to ${relative(finalPath)}`);
  } catch (error) {
    if (!(error instanceof TestFileExistsError)) throw error;
    console.log(`\n${relative(finalPath)} already exists and was not generated by Assertloom.`);
    console.log(`Passing tests kept in ${relative(result.testPath)}; rerun with --force to replace the existing file.`);
  }
  return "success";
}
