import { randomUUID } from "node:crypto";
import type { ObserveOptions, TraceRoot, updateCurrentSpan } from "@traceroot-ai/traceroot";
import { estimateCost } from "../ai/pricing.js";
import type { LLMProvider, StructuredResponse, TokenUsage } from "../ai/provider.js";
import { llmMetadata, redactTraceAttributes, traceLabel, type TraceMetadata } from "./schema.js";

export type { TraceMetadata } from "./schema.js";
export {
  analysisMetadata,
  generationMetadata,
  llmMetadata,
  redactTraceAttributes,
  repairAttemptMetadata,
  rootMetadata,
  runMetadata,
} from "./schema.js";

export type SpanType = "span" | "agent" | "tool" | "llm";

interface TraceRootSdk {
  TraceRoot: Pick<typeof TraceRoot, "initialize" | "shutdown" | "isInitialized" | "isTracingActive">;
  observe(options: ObserveOptions, fn: () => Promise<void>): Promise<void>;
  updateCurrentSpan: typeof updateCurrentSpan;
  getCurrentTraceId(): string | undefined;
}

export interface TracingOptions {
  enabled?: boolean;
  hostUrl?: string;
  apiKey?: string;
  environment?: string;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
  /** Test seam. Production loads the SDK dynamically only when tracing is enabled. */
  loadSdk?: () => Promise<TraceRootSdk>;
}

let sdk: TraceRootSdk | undefined;
let sessionId: string | undefined;
let warned = false;

// The SDK adds these after the global attributes and exempts them from redaction.
const HIDDEN_SOURCE = {
  "traceroot.git.source_file": "redacted",
  "traceroot.git.source_function": "redacted",
  "traceroot.git.source_line": 0,
};

function warnOnce(options: TracingOptions, message: string): void {
  if (warned) return;
  warned = true;
  (options.warn ?? ((text: string) => console.error(text)))(message);
}

export function isTracingEnabled(): boolean {
  return sdk !== undefined;
}

export function currentTraceId(): string | undefined {
  try {
    return sdk?.getCurrentTraceId();
  } catch {
    return undefined;
  }
}

/**
 * Opt-in, fail-open tracing. Returns true only when spans will be exported.
 * Missing keys, a disabled environment, or SDK failures never fail a run.
 */
export async function initTracing(options: TracingOptions = {}): Promise<boolean> {
  const env = options.env ?? process.env;
  const requested = options.enabled ?? env.ASSERTLOOM_TRACE === "1";
  if (!requested) return false;
  if (env.TRACEROOT_ENABLED === "false") {
    warnOnce(options, "! Tracing requested but TRACEROOT_ENABLED=false; continuing without tracing.");
    return false;
  }
  const apiKey = (options.apiKey ?? env.TRACEROOT_API_KEY)?.trim();
  if (!apiKey) {
    warnOnce(options, "! Tracing requested but TRACEROOT_API_KEY is not set; continuing without tracing.");
    return false;
  }
  try {
    const candidate: TraceRootSdk = options.loadSdk ? await options.loadSdk() : await import("@traceroot-ai/traceroot");
    // Never send spans through a previously configured exporter with different privacy settings.
    if (candidate.TraceRoot.isInitialized()) {
      warnOnce(options, "! traceroot was already initialized; continuing without tracing.");
      return false;
    }
    const environment = options.environment ?? env.TRACEROOT_ENVIRONMENT;
    const runId = randomUUID();
    candidate.TraceRoot.initialize({
      apiKey,
      baseUrl: options.hostUrl ?? env.TRACEROOT_HOST_URL,
      environment: environment === undefined ? undefined : traceLabel(environment),
      // Manual provider-boundary spans cover every provider. Auto-instrumentation
      // would double-count OpenAI and could capture prompts.
      instrumentModules: {},
      // A CLI must flush before exit; batching can lose spans on process.exit paths.
      disableBatch: true,
      // The SDK auto-detects the git repo/ref of the directory Assertloom runs in.
      // That is the user's project, so override it with placeholders. Assertloom
      // never sends the target repo, ref, paths, source, prompts, or test bodies.
      gitRepo: "redacted/redacted",
      gitRef: "redacted",
      // The SDK installs a global provider. Only export this run's sanitized spans.
      exportSpan: ({ attributes }) =>
        attributes["session.id"] === runId &&
        Object.entries(HIDDEN_SOURCE).every(([key, value]) => attributes[key] === value),
      redact: redactTraceAttributes,
    });
    if (!candidate.TraceRoot.isTracingActive()) {
      warnOnce(options, "! traceroot could not register its exporter; continuing without tracing.");
      return false;
    }
    sessionId = runId;
    sdk = candidate;
    return true;
  } catch {
    warnOnce(options, "! Tracing could not start; continuing without tracing.");
    return false;
  }
}

export async function shutdownTracing(): Promise<void> {
  const active = sdk;
  sdk = undefined;
  sessionId = undefined;
  warned = false;
  if (!active) return;
  try {
    await active.TraceRoot.shutdown();
  } catch {
    // Fail open: observability must never change the command result.
  }
}

function safeMetadata(metadata: TraceMetadata): TraceMetadata {
  return typeof metadata.model === "string" ? { ...metadata, model: traceLabel(metadata.model) } : metadata;
}

/** Run the operation exactly once, even if the SDK fails before or after invoking it. */
export async function traceSpan<T>(
  name: string,
  type: SpanType,
  metadata: TraceMetadata,
  fn: () => Promise<T> | T,
  tags?: string[],
): Promise<T> {
  const active = sdk;
  if (!active) return fn();
  let work: Promise<T> | undefined;
  const run = () => (work ??= Promise.resolve().then(fn));
  try {
    await active.observe(
      { name, type, metadata: safeMetadata(metadata), tags, captureInput: false, captureOutput: false, sessionId },
      async () => {
        active.updateCurrentSpan({ attributes: HIDDEN_SOURCE });
        try {
          await run();
        } catch {
          // Mark the span failed without handing the SDK a provider's error or stack.
          throw new Error("Operation failed");
        }
      },
    );
  } catch {
    // Only the original operation determines the command's result.
  }
  return run();
}

export function updateSpanMetadata(metadata: TraceMetadata): void {
  if (!sdk) return;
  try {
    sdk.updateCurrentSpan({ metadata: safeMetadata(metadata) });
  } catch {
    // Fail open.
  }
}

export function updateLlmSpan(model: string, usage: TokenUsage): void {
  if (!sdk) return;
  try {
    sdk.updateCurrentSpan({
      model: traceLabel(model),
      usage: { input: usage.inputTokens, output: usage.outputTokens, total: usage.inputTokens + usage.outputTokens },
      cost: estimateCost(model, usage),
    });
  } catch {
    // Fail open.
  }
}

/** Trace the provider boundary without passing the request or response to the SDK. */
export function traceModelCall<T>(
  provider: LLMProvider,
  operation: "generate" | "repair",
  call: () => Promise<StructuredResponse<T>>,
  attempt?: number,
): Promise<StructuredResponse<T>> {
  if (!sdk) return call();
  const metadata = { provider: provider.name, model: provider.model, operation };
  return traceSpan(`llm.${operation}`, "llm", attempt === undefined ? metadata : { ...metadata, attempt }, async () => {
    const result = await call();
    updateLlmSpan(result.model, result.usage);
    updateSpanMetadata(llmMetadata({ ...metadata, model: result.model, attempt, usage: result.usage, valid: true }));
    return result;
  });
}
