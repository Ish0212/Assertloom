import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAICompatibleProvider } from "../src/ai/openaiCompatible.js";
import { createProgram } from "../src/cli/program.js";
import {
  initTracing,
  isTracingEnabled,
  llmMetadata,
  redactTraceAttributes,
  repairAttemptMetadata,
  rootMetadata,
  runMetadata,
  shutdownTracing,
  traceSpan,
  updateLlmSpan,
  updateSpanMetadata,
} from "../src/tracing/index.js";

function fakeSdk(overrides: Record<string, unknown> = {}) {
  const calls: Array<{ options: Record<string, unknown> }> = [];
  const updates: unknown[] = [];
  const sdk = {
    TraceRoot: {
      isInitialized: () => false,
      isTracingActive: () => true,
      initialize: vi.fn(),
      shutdown: vi.fn(async () => {}),
    },
    observe: vi.fn(async (options: Record<string, unknown>, fn: () => Promise<unknown>) => {
      calls.push({ options });
      return fn();
    }),
    updateCurrentSpan: vi.fn((attrs: unknown) => updates.push(attrs)),
    getCurrentTraceId: vi.fn(() => "trace-123"),
    ...overrides,
  };
  return { sdk, calls, updates };
}

afterEach(async () => {
  await shutdownTracing();
  vi.doUnmock("@traceroot-ai/traceroot");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("tracing", () => {
  it("stays off without --trace and never loads the SDK", async () => {
    const loadSdk = vi.fn(async () => fakeSdk().sdk);
    await expect(initTracing({ env: {}, loadSdk })).resolves.toBe(false);
    expect(loadSdk).not.toHaveBeenCalled();
    await expect(traceSpan("x", "tool", {}, async () => 42)).resolves.toBe(42);
  });

  it("preserves root metadata alongside the result of a traced dry run", async () => {
    const { sdk, updates } = fakeSdk();
    vi.doMock("@traceroot-ai/traceroot", () => sdk);
    vi.stubEnv("TRACEROOT_API_KEY", "test-key");
    vi.stubEnv("TRACEROOT_ENABLED", "true");
    vi.stubEnv("ASSERTLOOM_API_KEY", "test-key");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(OpenAICompatibleProvider.prototype, "generateStructured").mockResolvedValue({
      data: { suites: [{ functionName: "add", cases: [{ name: "adds", category: "normal", body: "expect(add(1, 2)).toBe(3);" }] }] },
      model: "local-model",
      usage: { inputTokens: 3, outputTokens: 2 },
    });

    await createProgram().parseAsync([
      "generate", "examples/math.ts", "--trace", "--dry-run",
      "--provider", "openai-compatible", "--model", "local-model", "--base-url", "http://127.0.0.1:1",
    ], { from: "user" });

    expect(updates.at(-1)).toMatchObject({
      metadata: {
        command: "generate",
        provider: "openai-compatible",
        model: "local-model",
        "options.dryRun": true,
        "target.file.basenameHash": expect.stringMatching(/^[a-f0-9]{12}$/),
        "tests.generated": 1,
        outcome: "dry-run",
      },
    });
    expect(JSON.stringify(updates)).not.toContain("cost.usd.estimated");
  });

  it("warns and continues when --trace has no API key", async () => {
    const warn = vi.fn();
    const loadSdk = vi.fn(async () => fakeSdk().sdk);
    await expect(initTracing({ enabled: true, env: {}, warn, loadSdk })).resolves.toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect(loadSdk).not.toHaveBeenCalled();
  });

  it("respects TRACEROOT_ENABLED=false", async () => {
    const warn = vi.fn();
    await expect(
      initTracing({ enabled: true, env: { TRACEROOT_API_KEY: "key", TRACEROOT_ENABLED: "false" }, warn }),
    ).resolves.toBe(false);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("initializes metadata-only, disables auto-instrumentation, and overrides git context", async () => {
    const { sdk, calls } = fakeSdk();
    await expect(
      initTracing({ enabled: true, env: { TRACEROOT_API_KEY: "key" }, loadSdk: async () => sdk }),
    ).resolves.toBe(true);
    expect(isTracingEnabled()).toBe(true);
    expect(sdk.TraceRoot.initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "key",
        instrumentModules: {},
        disableBatch: true,
        gitRepo: "redacted/redacted",
        gitRef: "redacted",
      }),
    );
    await traceSpan("assertloom.generate", "agent", { command: "generate" }, async () => "ok");
    expect(calls[0].options).toMatchObject({ captureInput: false, captureOutput: false });
    await shutdownTracing();
    expect(sdk.TraceRoot.shutdown).toHaveBeenCalledOnce();
    expect(isTracingEnabled()).toBe(false);
  });

  it("fails open when the SDK throws on init, span, or shutdown", async () => {
    const warn = vi.fn();
    await expect(
      initTracing({
        enabled: true,
        env: { TRACEROOT_API_KEY: "key" },
        warn,
        loadSdk: async () => {
          throw new Error("boom");
        },
      }),
    ).resolves.toBe(false);

    const { sdk } = fakeSdk({
      observe: vi.fn(async () => {
        throw new Error("span boom");
      }),
      TraceRoot: {
        isInitialized: () => false,
        isTracingActive: () => true,
        initialize: vi.fn(),
        shutdown: vi.fn(async () => {
          throw new Error("shutdown boom");
        }),
      },
    });
    await shutdownTracing();
    await initTracing({ enabled: true, env: { TRACEROOT_API_KEY: "key" }, loadSdk: async () => sdk });
    await expect(traceSpan("x", "tool", {}, async () => "ran")).resolves.toBe("ran");
    await expect(shutdownTracing()).resolves.toBeUndefined();
  });

  it("preserves the original result or error when the SDK also fails after the work", async () => {
    const { sdk } = fakeSdk({
      observe: async (_options: unknown, fn: () => Promise<void>) => {
        await fn().catch(() => {});
        throw new Error("span finalization failed");
      },
    });
    await initTracing({ enabled: true, apiKey: "key", loadSdk: async () => sdk });
    const success = vi.fn(() => 42);
    const error = new Error("original failure");
    const failure = vi.fn(() => { throw error; });
    await expect(traceSpan("generate", "agent", {}, success)).resolves.toBe(42);
    await expect(traceSpan("generate", "agent", {}, failure)).rejects.toBe(error);
    expect(success).toHaveBeenCalledOnce();
    expect(failure).toHaveBeenCalledOnce();
  });

  it("does not use or shut down an existing traceroot configuration", async () => {
    const { sdk } = fakeSdk();
    sdk.TraceRoot.isInitialized = () => true;
    const warn = vi.fn();
    expect(await initTracing({ enabled: true, apiKey: "key", loadSdk: async () => sdk, warn })).toBe(false);
    await shutdownTracing();
    expect(sdk.TraceRoot.initialize).not.toHaveBeenCalled();
    expect(sdk.TraceRoot.shutdown).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("does not swallow errors from the wrapped work", async () => {
    const { sdk } = fakeSdk();
    await initTracing({ enabled: true, env: { TRACEROOT_API_KEY: "key" }, loadSdk: async () => sdk });
    await expect(
      traceSpan("x", "tool", {}, async () => {
        throw new Error("real failure");
      }),
    ).rejects.toThrow("real failure");
  });

  it.each(["/srv/private/model.gguf", "C:\\private\\model.gguf", "sk-proj-abcdefghijklmnopqrstuvwxyz"])(
    "filters sensitive model labels before passing them to the SDK (%s)",
    async (model) => {
      const { sdk, calls, updates } = fakeSdk();
      await initTracing({ env: { ASSERTLOOM_TRACE: "1" }, apiKey: "key", loadSdk: async () => sdk });
      await traceSpan("llm.generate", "llm", { model }, () => {
        updateLlmSpan(model, { inputTokens: 10, outputTokens: 20 });
        updateSpanMetadata({ model });
      });
      expect(calls[0].options.metadata).toEqual({ model: "redacted" });
      expect(updates).toContainEqual(expect.objectContaining({ model: "redacted" }));
      expect(updates).toContainEqual({ metadata: { model: "redacted" } });
    },
  );

  it("sends LLM usage and Assertloom cost", async () => {
    const { sdk, updates } = fakeSdk();
    await initTracing({ enabled: true, env: { TRACEROOT_API_KEY: "key" }, loadSdk: async () => sdk });
    updateLlmSpan("gpt-4o-mini", { inputTokens: 1_000_000, outputTokens: 1_000_000 });
    expect(updates[0]).toMatchObject({
      model: "gpt-4o-mini",
      usage: { input: 1_000_000, output: 1_000_000, total: 2_000_000 },
      cost: 0.75,
    });
  });
});

describe("trace metadata schema", () => {
  it("root metadata has extension and basename hash, never a path", () => {
    const metadata = rootMetadata({
      version: "0.2.0",
      provider: "openai",
      model: "gpt-5.4-mini",
      file: "src/private/cart.ts",
      language: "typescript",
      dryRun: false,
      run: true,
      repair: true,
      maxAttempts: 3,
      maxCostUsd: 1,
      allowNetwork: false,
    });
    expect(metadata["target.file.ext"]).toBe("ts");
    expect(JSON.stringify(metadata)).not.toContain("cart");
    expect(JSON.stringify(metadata)).not.toContain("private");
  });

  it("llm, run, and repair metadata are counts and outcomes only", () => {
    expect(
      llmMetadata({
        provider: "openai",
        model: "gpt-4o-mini",
        operation: "repair",
        attempt: 2,
        usage: { inputTokens: 10, outputTokens: 5 },
        valid: true,
      }),
    ).toMatchObject({ operation: "repair", attempt: 2, "tokens.total": 15, "cost.source": "assertloom-pricing" });

    const run = runMetadata({
      status: "failed",
      tests: [
        { suite: "s", name: "a", status: "failed", failure: { kind: "assertion", message: "secret detail" } },
        { suite: "s", name: "b", status: "passed" },
      ],
      passed: 1,
      failed: 1,
      skipped: 0,
      total: 2,
      durationMs: 12,
      setup: "bundled",
    });
    expect(run).toMatchObject({ "tests.passed": 1, "failure.categories": { assertion: 1 } });
    expect(JSON.stringify(run)).not.toContain("secret detail");

    expect(
      repairAttemptMetadata({
        attempt: 1,
        before: { status: "failed", passed: 1, failed: 2, skipped: 0 },
        after: { status: "passed", passed: 3, failed: 0, skipped: 0 },
        requested: 2,
        changes: [],
        invalid: [],
        regressed: false,
        usage: { inputTokens: 3, outputTokens: 4 },
      }),
    ).toMatchObject({ attempt: 1, "tests.passed.before": 1, "tests.passed.after": 3, regressed: false });
  });

  it("keeps span metadata but drops exception details, status text and captured content", () => {
    const redacted = redactTraceAttributes({
      "traceroot.span.metadata": '{"provider":"openai","tests.failed":1}',
      "exception.message": "File not found: src/private/cart.ts",
      "exception.stacktrace": "at provider.generate (/srv/model.ts:45:1)",
      "otel.status_description": "sensitive provider response",
      "traceroot.llm.prompt": "user prompt",
      "input.value": "source code",
      "output.value": "generated tests",
      note: "Bearer abcdefghijklmnopqrstuvwxyz in /home/ishan/project/file.ts",
      nested: { key: "sk-proj-abcdefghijklmnopqrstuvwxyz" },
      count: 3,
    });
    expect(redacted).toEqual({
      "traceroot.span.metadata": '{"provider":"openai","tests.failed":1}',
      count: 3,
    });
  });
});
