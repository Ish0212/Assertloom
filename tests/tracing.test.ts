import { afterEach, describe, expect, it, vi } from "vitest";
import {
  initTracing,
  isTracingEnabled,
  llmMetadata,
  redactTraceAttributes,
  repairAttemptMetadata,
  resetTracingForTests,
  rootMetadata,
  runMetadata,
  shutdownTracing,
  traceSpan,
  updateLlmSpan,
} from "../src/tracing/index.js";

function fakeSdk(overrides: Record<string, unknown> = {}) {
  const calls: Array<{ options: Record<string, unknown> }> = [];
  const updates: unknown[] = [];
  const sdk = {
    TraceRoot: {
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
  resetTracingForTests();
  vi.restoreAllMocks();
});

describe("tracing", () => {
  it("stays off without --trace and never loads the SDK", async () => {
    const loadSdk = vi.fn(async () => fakeSdk().sdk);
    await expect(initTracing({ env: {}, loadSdk })).resolves.toBe(false);
    expect(loadSdk).not.toHaveBeenCalled();
    await expect(traceSpan("x", "tool", {}, async () => 42)).resolves.toBe(42);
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
        initialize: vi.fn(),
        shutdown: vi.fn(async () => {
          throw new Error("shutdown boom");
        }),
      },
    });
    resetTracingForTests();
    await initTracing({ enabled: true, env: { TRACEROOT_API_KEY: "key" }, loadSdk: async () => sdk });
    await expect(traceSpan("x", "tool", {}, async () => "ran")).resolves.toBe("ran");
    await expect(shutdownTracing()).resolves.toBeUndefined();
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

  it("redacts secrets, home paths, and captured input/output keys", () => {
    const redacted = redactTraceAttributes({
      "input.value": "source code",
      "output.value": "generated tests",
      note: "Bearer abcdefghijklmnopqrstuvwxyz in /home/ishan/project/file.ts",
      nested: { key: "sk-proj-abcdefghijklmnopqrstuvwxyz" },
      count: 3,
    });
    expect(redacted).not.toHaveProperty("input.value");
    expect(redacted).not.toHaveProperty("output.value");
    expect(JSON.stringify(redacted)).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(JSON.stringify(redacted)).not.toContain("/home/ishan");
    expect(redacted.count).toBe(3);
  });
});
