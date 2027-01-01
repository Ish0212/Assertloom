import { readFile } from "node:fs/promises";
import path from "node:path";
import { GENERATION_SYSTEM_PROMPT, buildGenerationPrompt } from "../ai/prompts.js";
import { formatUsd, promptTokens, type Budget } from "../ai/pricing.js";
import { requestStructured, type LLMProvider, type TokenUsage } from "../ai/provider.js";
import { redactSecrets } from "../ai/redact.js";
import { analyzeSource, parseSource } from "../analyzer/index.js";
import { UserError } from "../errors.js";
import type { FileAnalysis, SourceFile } from "../types/index.js";
import {
  analysisMetadata,
  generationMetadata,
  isTracingEnabled,
  traceModelCall,
  traceSpan,
  updateSpanMetadata,
} from "../tracing/index.js";
import { branchHints } from "./branchHints.js";
import { validateWithRetry, type SyntaxRetry } from "./syntaxRetry.js";
import { existingTests, openCache } from "./incremental.js";
import { planImports } from "./importPlan.js";
import { planMocks, type MockPlan } from "./mocks.js";
import { GenerationSchema } from "./schema.js";
import { previewPathFor, renderTestFile } from "./testWriter.js";
import { validateGeneration, type RejectedCase, type ValidatedSuite } from "./validate.js";

export class GenerationError extends UserError {}

/** The next model call could exceed the spending limit, so it was not made. */
export class BudgetExceededError extends GenerationError {}

// Bump when the acceptance policy changes. Earlier caches may contain auto-repaired assertions.
const CACHE_VERSION = "0.10.0";
const MAX_SOURCE_CHARS = 60_000;
const MAX_OUTPUT_TOKENS = 32_000;

export interface GenerationResult {
  analysis: FileAnalysis;
  testPath: string;
  content: string;
  /** Mocks, imports, and setup that precede the describe blocks. */
  preamble: string[];
  mocks: MockPlan;
  suites: ValidatedSuite[];
  /** The source as sent to the model, with secrets redacted. */
  promptSource: string;
  rejected: RejectedCase[];
  model: string;
  generationMode?: LLMProvider["generationMode"];
  usage: TokenUsage;
  redactions: number;
  syntaxRetry?: SyntaxRetry;
  reused?: string[];
  existingCount?: number;
  saveCache?: (suites: ValidatedSuite[]) => Promise<void>;
}

interface GenerationOptions {
  source: SourceFile;
  provider: LLMProvider;
  testPath?: string;
  /** Modules to mock even if Assertloom would keep them real. */
  mock?: string[];
  /** Modules to keep real even if Assertloom would mock them. */
  keepReal?: string[];
  budget?: Budget;
  guidance?: string;
  incremental?: boolean;
  existing?: boolean;
  cacheDir?: string;
  endpoint?: string;
}

async function prepareGeneration(options: GenerationOptions, testPath: string) {
  const { source } = options;
  const code = await readFile(source.absolutePath, "utf8");
  const ast = parseSource(code, source.extension);
  const analysis = analyzeSource(code, source, ast);
  const targets = analysis.functions.filter((fn) => fn.exported);

  if (targets.length === 0) throw new GenerationError(`No exported functions or class methods in ${analysis.file}.`);
  if (code.length > MAX_SOURCE_CHARS) {
    throw new GenerationError(`${analysis.file} is ${code.length} characters; the limit for sending to a model is ${MAX_SOURCE_CHARS}.`);
  }

  const plan = planImports(analysis, targets, source.absolutePath, testPath);
  const mocks = await planMocks({
    ast,
    analysis,
    sourcePath: source.absolutePath,
    testPath,
    extension: source.extension,
    reserved: plan.bindings.map((b) => b.binding),
    mock: options.mock,
    keepReal: options.keepReal,
  });
  const redacted = redactSecrets(code);
  const existing = options.existing ? await existingTests(source) : undefined;
  const cache = options.incremental && !options.guidance ? await openCache(source, code, plan.bindings, [
    CACHE_VERSION, GENERATION_SYSTEM_PROMPT, options.provider.name, options.provider.model, options.endpoint, options.provider.generationMode,
    testPath, mocks.summary, mocks.setup, options.mock, options.keepReal, existing?.titles,
  ], options.cacheDir) : undefined;
  // Validate cached bodies once against all targets. Regenerate the entire binding on any rejection.
  const cached = new Map<string, ValidatedSuite>();
  if (cache?.hits.length) {
    const checked = validateGeneration({ suites: cache.hits }, plan.bindings, source.extension);
    const invalid = new Set(checked.rejected.map(r => r.functionName));
    for (const suite of checked.suites) {
      const name = suite.binding.binding;
      if (!invalid.has(name) && !suite.cases.some(c => existing?.duplicate(c.body))) cached.set(name, suite);
    }
  }
  const missing = plan.bindings.filter(b => !cached.has(b.binding));
  if (isTracingEnabled()) updateSpanMetadata(analysisMetadata({ analysis, mocks, redactions: redacted.redactions }));
  if (!missing.length) return { analysis, plan, mocks, redacted, prompt: "", existing, cache, cached, missing };

  const basePrompt = buildGenerationPrompt({
    analysis,
    code: redacted.code,
    bindings: missing,
    testFileName: path.basename(testPath),
    mockSummary: mocks.summary,
  });

  // Never reintroduce hidden source fragments via AST offsets after redaction.
  const branches = redacted.redactions ? "" : branchHints(ast, code, missing, mocks.constructors);
  const delegation = mocks.real.some(m => m.source.startsWith("."))
    ? "Local dependency implementations are unavailable. Do not guess their defaults, coercion or validation. " +
      "Test argument shifting by comparing the short and explicit calls with equivalent arguments. " +
      "Use a separate simple baseline case with an exact answer. For overloads check non-null and equality of the two calls, without assuming a particular hidden default. " +
      "Do not repeat an uncertain expected value across cases or instantiate unlisted classes."
    : "";
  const breadth = missing.length > 1
    ? "Return a suite for every listed target (" + missing.length + "). " +
      (missing.length <= 32 ? "Include all of these in order: " + missing.map(b => b.binding).join(", ") + ". " : "") +
      "Cover each with concise independent cases. For complex flows exercise early guards, then use real " +
      "helper logic with mocked dependencies for success or fallback. Do not spend the whole response on the first targets."
    : "";
  const prompt = [basePrompt, branches, delegation, breadth, existing?.hint, options.guidance].filter(Boolean).join("\n");
  return { analysis, plan, mocks, redacted, prompt, existing, cache, cached, missing };
}

export async function generateTests(options: GenerationOptions): Promise<GenerationResult> {
  if (!isTracingEnabled()) return generateTestsInner(options);
  return traceSpan("assertloom.generate_tests", "agent", {}, async () => {
    const result = await generateTestsInner(options);
    updateSpanMetadata(generationMetadata(result));
    return result;
  });
}

async function generateTestsInner(options: GenerationOptions): Promise<GenerationResult> {
  const { source, provider, budget } = options;
  const testPath = options.testPath ?? previewPathFor(source.absolutePath);
  const { analysis, plan, mocks, redacted, prompt, existing, cache, cached, missing } = await traceSpan("assertloom.analyze", "tool", {}, () =>
    prepareGeneration(options, testPath),
  );
  if (missing.length && budget && !budget.allows({ inputTokens: promptTokens(GENERATION_SYSTEM_PROMPT, prompt), outputTokens: MAX_OUTPUT_TOKENS })) {
    throw new BudgetExceededError(
      budget.priced
        ? `Generating tests for ${analysis.file} could exceed the spending limit of ${formatUsd(budget.maxUsd)}; raise it with --max-cost.`
        : `Generating tests for ${analysis.file} could exceed the spending limit of ${budget.describeLimit()}.`,
    );
  }

  const response = missing.length ? await traceModelCall(provider, "generate", () =>
    requestStructured(provider, budget, {
      system: GENERATION_SYSTEM_PROMPT,
      prompt,
      schema: GenerationSchema,
      schemaName: "assertloom_tests",
      targetCount: missing.length,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
    }),
  ) : { data: { suites: [] }, usage: { inputTokens: 0, outputTokens: 0 }, model: provider.model };

  const fresh = response.data.suites.filter(s => !cached.has(s.functionName));
  const usage = { ...response.usage };
  const { suites: generated, rejected, syntaxRetry } = await validateWithRetry(
    { suites: fresh }, plan.bindings, source, provider, usage, budget, !options.guidance,
  );
  if (existing) {
    for (const suite of generated) {
      suite.cases = suite.cases.filter(c => {
        if (!existing.duplicate(c.body)) return true;
        rejected.push({ functionName: suite.binding.binding, name: c.name, reason: "duplicates an existing test body" });
        return false;
      });
    }
    for (let i = generated.length - 1; i >= 0; i--) if (!generated[i].cases.length) generated.splice(i, 1);
  }
  let suites = generated;
  if (cached.size) {
    const byName = new Map(cached);
    for (const suite of generated) byName.set(suite.binding.binding, suite);
    suites = plan.bindings.flatMap(b => byName.get(b.binding) ?? []);
  }
  if (suites.length === 0) {
    throw new GenerationError(`The model returned no usable test cases (${rejected.length} rejected).`);
  }

  const preamble = [...mocks.imports, ...plan.statements];
  if (mocks.setup.length) preamble.push("", mocks.setup.join("\n\n"));

  const content = renderTestFile({ sourceFile: analysis.file, preamble, suites, extension: source.extension });

  return {
    analysis,
    testPath,
    content,
    preamble,
    mocks,
    suites,
    promptSource: redacted.code,
    rejected,
    model: response.model,
    generationMode: provider.generationMode,
    usage,
    syntaxRetry,
    redactions: redacted.redactions,
    reused: cache ? [...cached.keys()] : undefined,
    existingCount: existing?.titles.length,
    saveCache: cache?.save,
  };
}
