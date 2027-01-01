import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OpenAIProvider } from "../src/ai/openai.js";
import { Budget } from "../src/ai/pricing.js";
import { ProviderError } from "../src/ai/provider.js";
import { validateSourceFile } from "../src/cli/validateFile.js";
import { generateTests } from "../src/generator/index.js";
import { runJest } from "../src/runner/index.js";
import { FakeProvider } from "./helpers/fakeProvider.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "assertloom-syntax-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function fixture(code = "export function f(x) { return x; }") {
  const file = path.join(dir, "input.js");
  await writeFile(file, code);
  return validateSourceFile(file);
}

const batch = (...bodies: string[]) => ({ suites: [{ functionName: "f",
  cases: bodies.map((body, i) => ({ name: "case " + i, body, category: "edge" })),
}] });
const good = "expect(f(1)).toBe(1);";
const broken = "expect(f(2 as any)).toBe(2);";
const fixed = "expect(f(2)).toBe(2);";

it("retries only parser failures once, rechecks corrections and accounts for both calls", async () => {
  const provider = new FakeProvider(req => req.schemaName === "assertloom_tests"
    ? batch(good, broken, "expect(f(3)).toBe(;", "expect(true).toBe(true);")
    : { fixes: [{ id: 0, body: fixed }, { id: 1, body: "process.exit(0); " + good },
      { id: 0, body: good }, { id: 77, body: good }] });
  const budget = new Budget(provider.model, 1);
  const result = await generateTests({ source: await fixture(), provider, budget });
  expect(provider.requests).toHaveLength(2);
  expect(provider.requests[1].prompt).toContain("syntax error");
  expect(provider.requests[1].prompt).not.toContain(good);
  expect(provider.requests[1].prompt).not.toContain("expect(true)");
  expect(result.syntaxRetry).toEqual({ status: "completed", requested: 2, recovered: 1 });
  expect(result.suites[0].cases.map(c => c.body)).toEqual([good, fixed]);
  expect(result.rejected).toHaveLength(2);
  expect(result.usage).toEqual({ inputTokens: 200, outputTokens: 100 });
  expect(budget.usage).toEqual(result.usage);
});

it("can recover a completely invalid batch without a Jest repair", async () => {
  const provider = new FakeProvider(req => req.schemaName === "assertloom_tests" ? batch(broken) : { fixes: [{ id: 0, body: fixed }] });
  const result = await generateTests({ source: await fixture(), provider });
  expect(result.suites[0].cases[0].body).toBe(fixed);
  expect(result.rejected).toHaveLength(0);
});

it("keeps valid tests if the optional call fails", async () => {
  const provider = new FakeProvider(req => {
    if (req.schemaName !== "assertloom_tests") throw new ProviderError("unavailable");
    return batch(good, broken);
  });
  const result = await generateTests({ source: await fixture(), provider });
  expect(result.syntaxRetry?.status).toBe("provider-error");
  expect(result.suites[0].cases.map(c => c.body)).toEqual([good]);
});

it("checks the shared budget before retrying", async () => {
  const provider = new FakeProvider(batch(good, broken));
  const budget = new Budget(provider.model, 1);
  const allows = budget.allows.bind(budget);
  budget.allows = usage => !budget.usage.inputTokens && allows(usage);
  const result = await generateTests({ source: await fixture(), provider, budget });
  expect(provider.requests).toHaveLength(1);
  expect(result.syntaxRetry?.status).toBe("budget");
});

it("does not leak source secrets through the branch checklist", async () => {
  const source = await fixture('export function f(x) { if (x === "sk-1234567890123456789012345") return 1; return x; }');
  const provider = new FakeProvider(batch(good));
  await generateTests({ source, provider });
  expect(provider.requests[0].prompt).not.toContain("sk-1234567890123456789012345");
});

it("adds process isolation guidance only to relevant sources", async () => {
  const provider = new FakeProvider(batch(good));
  await generateTests({ source: await fixture(), provider });
  await generateTests({ source: await fixture("export function f(x) { return process.cwd() || x; }"), provider });
  expect(provider.requests[0].prompt).not.toContain("Never replace process.cwd");
  expect(provider.requests[1].prompt).toContain("Never replace process.cwd");
});

it("distinguishes guards from helper paths and groups switch aliases", async () => {
  const source = await fixture([
    "const normalize = x => x < 0 ? -x : x;",
    "export function f(x) {",
    "  if (x === '') { throw new Error('empty'); }",
    "  return convert(normalize(x));",
    "}",
    "function convert(x) {",
    "  switch (x) { case 1: case 2: return 1; case 3: return 3; default: return 0; }",
    "}",
    "function unrelated(x) { if (x > 50) return 1; }",
  ].join("\n"));
  const provider = new FakeProvider(batch(good));
  await generateTests({ source, provider });
  const { prompt } = provider.requests[0];
  expect(prompt).toContain("L3 x === '' [true throws]");
  expect(prompt).toContain("L1 x < 0");
  expect(prompt).toContain("L7 2 [case] also test aliases: 1");
  expect(prompt).toContain("L7 3 [case]");
  expect(prompt).not.toContain("L7 1 [case]");
  expect(prompt).not.toContain("L9 x > 50");
});

it("keeps switch aliases local to their arm, including across a default arm", async () => {
  const source = await fixture([
    "export function f(x) {",
    "  switch (x) {",
    "    case 'first': case 'a': return 1;",
    "    case 'other': default: return 0;",
    "    case 'next': case 'b': return 2;",
    "  }",
    "}",
  ].join("\n"));
  const provider = new FakeProvider(batch(good));
  await generateTests({ source, provider });
  const hints = provider.requests[0].prompt.split("\n").filter(line => line.includes("[case]"));
  expect(hints).toEqual([
    "L3 'a' [case] also test aliases: \"first\"",
    "L5 'b' [case] also test aliases: \"next\"",
  ]);
});

it("suggests equivalent calls for real local dependencies without sending their code", async () => {
  await writeFile(path.join(dir, "helper.js"), "export const helper = x => x + 123456;");
  const source = await fixture("import { helper } from './helper.js'; export function f(x) { return helper(x); }");
  const provider = new FakeProvider(batch(good));
  await generateTests({ source, provider });
  expect(provider.requests[0].prompt).toContain("equivalent arguments");
  expect(provider.requests[0].prompt).not.toContain("123456");
  await generateTests({ source, provider, mock: ["./helper.js"] });
  expect(provider.requests[1].prompt).not.toContain("equivalent arguments");
});

it("distinguishes private instanceof constructors from built-in types", async () => {
  const source = await fixture([
    "class Hidden {}",
    "export function f(x) { return x instanceof Hidden || x instanceof Date; }",
  ].join("\n"));
  const provider = new FakeProvider(batch(good));
  await generateTests({ source, provider });
  expect(provider.requests[0].prompt).toContain("Unavailable constructors: Hidden.");
});

it("names unavailable CommonJS export objects without excluding real test bindings", async () => {
  const provider = new FakeProvider(batch(good));
  const source = await fixture([
    "function f(x) { return x; }",
    "const api = { f };",
    "module.exports = api;",
  ].join("\n"));
  await generateTests({ source, provider });
  expect(provider.requests[0].prompt).toContain("api is a source-only name");
  const single = await fixture("function f(x) { return x; }\nmodule.exports = f;");
  await generateTests({ source: single, provider });
  expect(provider.requests[1].prompt).not.toContain("f is a source-only name");
});

it("explains signed rounding and regex checks without evaluating the source", async () => {
  const source = await fixture([
    "const pattern = /^[a-z]+$/;",
    "export function f(x) { return pattern.test(x) ? Math.round(-1.5) : 0; }",
  ].join("\n"));
  const provider = new FakeProvider(batch(good));
  await generateTests({ source, provider });
  expect(provider.requests[0].prompt).toContain("Math.round(-1.5) is -1");
  expect(provider.requests[0].prompt).toContain("may still match");
  const shadow = await fixture("export function f(Math, obj) { return obj.test() ? Math.round(1) : 0; }");
  await generateTests({ source: shadow, provider });
  expect(provider.requests[1].prompt).not.toContain("Math.round(-1.5)");
  expect(provider.requests[1].prompt).not.toContain("may still match");
});

it("does not suggest private branches when a parameter shadows the helper", async () => {
  const source = await fixture([
    "function convert(x) { if (x === 42) return 1; }",
    "export function f(x, convert = y => y) { return convert(x); }",
  ].join("\n"));
  const provider = new FakeProvider(batch(good));
  await generateTests({ source, provider });
  expect(provider.requests[0].prompt).not.toContain("L1 x === 42");
});

it("keeps helper decisions inside the shared hint budget and redaction boundary", async () => {
  const functions = Array.from({ length: 31 }, (_, i) =>
    "export function " + (i ? "f" + i : "f") + "(x) { if (x < " + i + ") return 0; return helper(x); }"
  );
  const code = functions.join("\n") + "\nfunction helper(x) { if (x > 90) return 2; if (x > 80) return 1; return x; }";
  const provider = new FakeProvider(batch(good));
  await generateTests({ source: await fixture(code), provider });
  const prompt = provider.requests[0].prompt;
  expect(prompt.match(/^L\d+ x .+$/gm)).toHaveLength(32);
  expect(prompt).toContain("L32 x > 90");
  expect(prompt).not.toContain("L32 x > 80");

  const secret = "sk-1234567890123456789012345";
  await generateTests({ source: await fixture(code.replace("x > 90", "x === '" + secret + "'")), provider });
  expect(provider.requests[1].prompt).not.toContain(secret);
  expect(provider.requests[1].prompt).not.toContain("L32 ");
});

it("shares the 32 branch hints across targets before adding extra hints", async () => {
  const source = await fixture(Array.from({ length: 20 }, (_, i) =>
    "export function " + (i === 0 ? "f" : "f" + i) +
    "(x) { if (x === " + i + ") return 1; if (x < 0) return 0; return x; }"
  ).join("\n"));
  const provider = new FakeProvider(batch(good));
  await generateTests({ source, provider });
  const hints = provider.requests[0].prompt.match(/^L\d+ x .+$/gm) ?? [];
  expect(hints).toHaveLength(32);
  expect(hints.slice(0, 20)).toEqual(Array.from({ length: 20 }, (_, i) => "L" + (i + 1) + " x === " + i));
  expect(hints[31]).toBe("L12 x < 0");
});

it("identifies branch options and distinguishes encoded input from validation of raw input", async () => {
  const source = await fixture([
    "export function f(x, options = {}) {",
    "  const encode = options.encode || encodeURIComponent;",
    "  const value = encode(x);",
    "  if (value.includes('\\n')) throw new Error('invalid value');",
    "  return options.lower ? value.toLowerCase() : value;",
    "}",
  ].join("\n"));
  const provider = new FakeProvider(batch(
    "expect(f('a\\n')).toBe('a%0A');",
    "expect(() => f('a\\n', { encode: x => x })).toThrow('invalid value');",
    "expect(f('A', { lower: true })).toBe('a');",
  ));
  const generated = await generateTests({ source, provider });
  expect(provider.requests[0].prompt).toContain("L5 options.lower");
  expect(provider.requests[0].prompt).toContain("L2 options.encode");
  expect(provider.requests[0].prompt).toContain("newline to %0A");
  await writeFile(generated.testPath, generated.content);
  const run = await runJest({ sourcePath: source.absolutePath, testPath: generated.testPath });
  expect(run).toMatchObject({ status: "passed", passed: 3 });
}, 90000);

it.each([
  "expect(f(1)).toBe(false);",
  "expect(f(-1)).toBe(true);",
  "expect(f(-1)).not.toBe(false);",
  "expect(f(1)).toBe(true);",
])("leaves semantic changes rejected for review: %s", async body => {
  const provider = new FakeProvider(req => req.schemaName === "assertloom_tests"
    ? batch(good, "expect(f(-1 as any)).toBe(false);")
    : { fixes: [{ id: 0, body }] });
  const result = await generateTests({ source: await fixture(), provider });
  expect(result.syntaxRetry?.recovered).toBe(0);
  expect(result.suites[0].cases.map(c => c.body)).toEqual([good]);
  expect(result.rejected[0].reason).toContain("review manually");
});

it("counts truncated OpenAI retry usage once in both the report and shared budget", async () => {
  const response = (status: string, text: string, input_tokens: number, output_tokens: number) =>
    new Response(JSON.stringify({
      object: "response", status, model: "gpt-6-luna", usage: { input_tokens, output_tokens },
      output: [{ type: "message", content: [{ type: "output_text", text }] }],
    }), { headers: { "Content-Type": "application/json" } });
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(response("completed", JSON.stringify(batch(good, broken)), 100, 50))
    .mockResolvedValueOnce(response("incomplete", '{"fixes":[', 101, 1000)));
  try {
    const provider = new OpenAIProvider("gpt-6-luna", "test-key");
    const budget = new Budget(provider.model, 1);
    const result = await generateTests({ source: await fixture(), provider, budget });
    expect(result.syntaxRetry?.status).toBe("provider-error");
    expect(result.usage).toEqual({ inputTokens: 201, outputTokens: 1050 });
    expect(budget.usage).toEqual(result.usage);
    expect(budget.allows({ inputTokens: 0, outputTokens: 1999000 })).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("reserves the approved request amount if a failed request has no usage data", async () => {
  const provider = new FakeProvider(() => { throw new ProviderError("timeout"); });
  const budget = new Budget(provider.model, 1);
  await expect(generateTests({ source: await fixture(), provider, budget })).rejects.toThrow("timeout");
  expect(budget.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  expect(budget.allows({ inputTokens: 1, outputTokens: 1 })).toBe(true);
  expect(budget.allows({ inputTokens: 1, outputTokens: budget.maxTokens - 1 })).toBe(false);
});
