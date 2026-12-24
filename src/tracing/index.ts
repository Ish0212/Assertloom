import { randomUUID } from "node:crypto";
import { estimateCost } from "../ai/pricing.js";
import type { TokenUsage } from "../ai/provider.js";
import { redactTraceAttributes, type TraceMetadata } from "./schema.js";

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
  TraceRoot: {
    initialize(options: Record<string, unknown>): void;
    shutdown(): Promise<void>;
  };
  observe(
    options: {
      name: string;
      type: SpanType;
      metadata?: TraceMetadata;
      tags?: string[];
      captureInput: false;
      captureOutput: false;
      sessionId?: string;
    },
    fn: () => Promise<unknown>,
  ): Promise<unknown>;
  updateCurrentSpan(attrs: {
    metadata?: TraceMetadata;
    model?: string;
    usage?: { input: number; output: number; total: number };
    cost?: number;
  }): void;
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
let enabled = false;
let sessionId: string | undefined;
let warned = false;

function warnOnce(options: TracingOptions, message: string): void {
  if (warned) return;
  warned = true;
  (options.warn ?? ((text: string) => console.error(text)))(message);
}

export function isTracingEnabled(): boolean {
  return enabled;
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
  const apiKey = options.apiKey ?? env.TRACEROOT_API_KEY;
  if (!apiKey) {
    warnOnce(options, "! Tracing requested but TRACEROOT_API_KEY is not set; continuing without tracing.");
    return false;
  }
  try {
    sdk = options.loadSdk
      ? await options.loadSdk()
      : ((await import("@traceroot-ai/traceroot")) as unknown as TraceRootSdk);
    sessionId = randomUUID();
    sdk.TraceRoot.initialize({
      apiKey,
      baseUrl: options.hostUrl ?? env.TRACEROOT_HOST_URL,
      environment: options.environment ?? env.TRACEROOT_ENVIRONMENT,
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
      globalAttributes: {
        "traceroot.git.repo": "redacted/redacted",
        "traceroot.git.ref": "redacted",
      },
      redact: redactTraceAttributes,
    });
    enabled = true;
    return true;
  } catch {
    sdk = undefined;
    enabled = false;
    warnOnce(options, "! Tracing could not start; continuing without tracing.");
    return false;
  }
}

export async function shutdownTracing(): Promise<void> {
  const active = sdk;
  sdk = undefined;
  enabled = false;
  sessionId = undefined;
  if (!active) return;
  try {
    await active.TraceRoot.shutdown();
  } catch {
    // Fail open: observability must never change the command result.
  }
}

/** Runs fn inside a metadata-only span. Capture is always disabled. */
export async function traceSpan<T>(
  name: string,
  type: SpanType,
  metadata: TraceMetadata,
  fn: () => Promise<T> | T,
  tags?: string[],
): Promise<T> {
  if (!enabled || !sdk) return fn();
  let started = false;
  try {
    return (await sdk.observe(
      { name, type, metadata, tags, captureInput: false, captureOutput: false, sessionId },
      async () => {
        started = true;
        return fn();
      },
    )) as T;
  } catch (error) {
    if (started) throw error;
    return fn();
  }
}

export function updateSpanMetadata(metadata: TraceMetadata): void {
  if (!enabled || !sdk) return;
  try {
    sdk.updateCurrentSpan({ metadata });
  } catch {
    // Fail open.
  }
}

export function updateLlmSpan(model: string, usage: TokenUsage): void {
  if (!enabled || !sdk) return;
  try {
    sdk.updateCurrentSpan({
      model,
      usage: { input: usage.inputTokens, output: usage.outputTokens, total: usage.inputTokens + usage.outputTokens },
      cost: estimateCost(model, usage),
    });
  } catch {
    // Fail open.
  }
}

/** Test-only reset for module state between mocked SDK cases. */
export function resetTracingForTests(): void {
  sdk = undefined;
  enabled = false;
  sessionId = undefined;
  warned = false;
}
