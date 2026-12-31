import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { Budget } from "../src/ai/pricing.js";
import { validateSourceFile } from "../src/cli/validateFile.js";
import { generateTests } from "../src/generator/index.js";
import { improveMutations, mutations, score } from "../src/generator/mutations.js";
import { improveCoverage, improvesCoverage } from "../src/generator/strengthen.js";
import { runJest } from "../src/runner/index.js";
import { FakeProvider } from "./helpers/fakeProvider.js";

let dir: string;
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

const batch = (name: string, body: string) => ({ suites: [{ functionName: "adult", cases: [{ name, body, category: "edge" }] }] });
async function setup(boundary = false) {
  dir = await mkdtemp(path.join(os.tmpdir(), "assertloom-quality-"));
  const sourcePath = path.join(dir, "age.ts");
  await writeFile(sourcePath, "export function adult(n: number) {\n  if (n >= 18) return true;\n  return false;\n}\n");
  const source = await validateSourceFile(sourcePath);
  const provider = new FakeProvider(req => req.prompt.includes("Supplemental pass")
    ? boundary ? batch("boundary", "expect(adult(18)).toBe(true);") : batch("minor", "expect(adult(17)).toBe(false);")
    : batch("adult", "expect(adult(19)).toBe(true);"));
  const budget = new Budget(provider.model, 1);
  const generation = await generateTests({ source, provider, budget });
  await writeFile(generation.testPath, generation.content);
  return { provider, budget, source, generation, allowNetwork: false };
}

it("uses real Jest gaps and keeps a passing improvement", async () => {
  const ctx = await setup();
  const { testPath, suites, content } = ctx.generation;
  const run = await runJest({ testPath, sourcePath: ctx.source.absolutePath });
  expect(run.gaps?.statements).toContain(3);
  const state = { run, suites, content, sourceUnchanged: true };
  expect(await improveCoverage(ctx, state)).toMatchObject({ added: 1 });
  expect(ctx.provider.requests[1].prompt).toContain("Uncovered statement lines: 3");
  expect(state.run.coverage?.lines).toBe(100);
  expect(await readFile(testPath, "utf8")).toContain("adult(17)");
  expect(await readdir(dir)).toHaveLength(2);
}, 60000);

it("rejects an unrelated target even when an assertion exists", async () => {
  const ctx = await setup();
  const provider = new FakeProvider(batch("wrong", "expect(Math.max(1,2)).toBe(2);"));
  await expect(generateTests({ source: ctx.source, provider })).rejects.toThrow("no usable");
});

it("does not trade branch coverage for line coverage", () => {
  const run = (lines: number, branches: number) => ({ coverage: { lines, branches } } as Awaited<ReturnType<typeof runJest>>);
  expect(improvesCoverage(run(75, 80), run(100, 70))).toBe(false);
  expect(improvesCoverage(run(75, 80), run(75, 80))).toBe(false);
});

it("mutates operators rather than comments or strings and caps the sample", () => {
  const code = 'const test = (x: number) => x /* >= */ >= 2 && ">=" !== "a";';
  const sample = mutations(code, ".ts", 1);
  expect(sample).toEqual([{ line: 1, offset: code.indexOf(">= 2"), original: ">=", replacement: ">" }]);
  expect(score([{ ...sample[0], outcome: "inconclusive" }]).percent).toBeNull();
});

it("detects a surviving boundary and verifies the new case against real Jest mutants", async () => {
  const ctx = await setup(true);
  const { testPath, suites, content } = ctx.generation;
  const sourcePath = ctx.source.absolutePath;
  const original = await readFile(sourcePath);
  const run = await runJest({ testPath, sourcePath });
  const state = { run, suites, content, sourceUnchanged: true };
  const result = await improveMutations(ctx, state, 1);
  expect(result).toMatchObject({ before: { percent: 0 }, after: { percent: 100 }, pass: { added: 1 } });
  expect(await readFile(sourcePath)).toEqual(original);
  expect(await readdir(dir)).toHaveLength(2);
}, 180000);
