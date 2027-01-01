import { mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { validateSourceFile } from "../src/cli/validateFile.js";
import { GENERATION_SYSTEM_PROMPT } from "../src/ai/prompts.js";
import { openCache } from "../src/generator/incremental.js";
import { generateTests } from "../src/generator/index.js";
import { FakeProvider } from "./helpers/fakeProvider.js";

let dir: string, file: string, cacheDir: string;
const code = "export function first() {return 1;}\nexport const second = () => 2;\nexport function third() {return first();}";
const suite = (functionName: string, expected: number) => ({ functionName, cases: [{
  name: "returns " + expected, category: "normal", body: "expect(" + functionName + "()).toBe(" + expected + ");",
}] });
const provider = () => new FakeProvider({ suites: [suite("first", 1), suite("second", 2), suite("third", 1)] });
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "assertloom-cache-"));
  file = path.join(dir, "numbers.ts");
  cacheDir = path.join(dir, "cache");
  await writeFile(file, code);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function populate() {
  const options = { source: await validateSourceFile(file), incremental: true, cacheDir };
  const result = await generateTests({ ...options, provider: provider() });
  await result.saveCache!(result.suites);
  return options;
}

it("ignores valid 0.6.0 cache entries created before human review became the default", async () => {
  const source = await validateSourceFile(file);
  const fake = provider();
  const seed = await generateTests({ source, provider: provider() });
  const settings = [
    "0.6.0", GENERATION_SYSTEM_PROMPT, fake.name, fake.model, undefined,
    seed.testPath, seed.mocks.summary, seed.mocks.setup, undefined, undefined, undefined,
  ];
  const legacy = () => openCache(source, code, seed.suites.map(s => s.binding), settings, cacheDir);
  await (await legacy()).save(seed.suites);
  expect((await legacy()).hits).toHaveLength(3);

  const current = await generateTests({ source, provider: fake, incremental: true, cacheDir });
  expect(current.reused).toEqual([]);
  expect(fake.requests).toHaveLength(1);
  await current.saveCache!(current.suites);
  expect(await readdir(cacheDir)).toHaveLength(2);
});

it("reuses validated suites without a model call and invalidates transitive callers", async () => {
  const options = await populate();
  const fake = provider();
  const hit = await generateTests({ ...options, provider: fake });
  expect(hit.reused).toHaveLength(3);
  expect(hit.usage.inputTokens).toBe(0);
  expect(fake.requests).toHaveLength(0);
  await writeFile(file, code.replace("return 1", "return 3"));
  const fresh = new FakeProvider({ suites: [suite("first", 3), suite("third", 3)] });
  const partial = await generateTests({ ...options, provider: fresh });
  expect(partial.reused).toEqual(["second"]);
  expect(fresh.requests[0].prompt).toContain("every listed target (2)");
  expect(fresh.requests[0].targetCount).toBe(2);
  expect(fresh.requests[0].prompt).not.toContain("- `second`:");
  expect(partial.content).toContain("expect(second()).toBe(2)");
  expect(partial.content).toContain("expect(first()).toBe(3)");
});

it("regenerates a whole cached suite if one body is invalid and preserves target order", async () => {
  const options = await populate();
  const [name] = await readdir(cacheDir);
  const entry = path.join(cacheDir, name);
  const record = JSON.parse(await readFile(entry, "utf8"));
  record.suites[1].cases.push({ name: "bad", category: "normal", body: "process.exit(1); expect(second()).toBe(2);" });
  await writeFile(entry, JSON.stringify(record));
  const fake = new FakeProvider({ suites: [suite("first", 999), suite("second", 2)] });
  const result = await generateTests({ ...options, provider: fake });
  expect(result.reused).toEqual(["first", "third"]);
  expect(result.suites.map(s => s.binding.binding)).toEqual(["first", "second", "third"]);
  expect(result.content).not.toContain("process.exit");
  expect(result.content).not.toContain("999");
  expect(fake.requests).toHaveLength(1);
});

it("keeps cached fast and quality suites separate", async () => {
  const source = await validateSourceFile(file);
  const generate = (generationMode: "fast" | "quality") => generateTests({
    source, incremental: true, cacheDir, provider: Object.assign(provider(), { generationMode }),
  });
  const fast = await generate("fast");
  await fast.saveCache!(fast.suites);
  const quality = await generate("quality");
  expect(quality.reused).toEqual([]);
  await quality.saveCache!(quality.suites);
  expect((await generate("fast")).reused).toHaveLength(3);
  expect((await generate("quality")).reused).toHaveLength(3);
});

it("invalidates shared code, model settings and corrupt cache files", async () => {
  const options = await populate();
  const fake = provider();
  const [name] = await readdir(cacheDir);
  expect((await generateTests({ ...options, provider: fake, endpoint: "another" })).reused).toEqual([]);
  await writeFile(file, "const shared = 4;\n" + code);
  expect((await generateTests({ ...options, provider: fake })).reused).toEqual([]);
  await writeFile(file, code);
  await writeFile(path.join(cacheDir, name), "{");
  expect((await generateTests({ ...options, provider: fake })).reused).toEqual([]);
  expect(fake.requests).toHaveLength(3);
});

it("uses titles, removes exact duplicate cases and keeps handwritten bodies private", async () => {
  const spec = path.join(dir, "numbers.spec.ts");
  const original = 'it("covers first", () => { expect(first()).toBe(1); }); // private-marker';
  await writeFile(spec, original);
  const fake = provider();
  const result = await generateTests({ source: await validateSourceFile(file), provider: fake, existing: true });
  expect(fake.requests[0].prompt).toContain("covers first");
  expect(fake.requests[0].prompt).not.toContain("private-marker");
  expect(result.suites).toHaveLength(2);
  expect(result.rejected[0].reason).toContain("duplicates");
  expect(await readFile(spec, "utf8")).toBe(original);
});
