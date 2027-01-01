import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as ai from "../src/ai/index.js";
import { createProgram } from "../src/cli/program.js";
import { FakeProvider } from "./helpers/fakeProvider.js";

it("leaves a boundary failure active and requests human review without a repair call", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "assertloom-review-"));
  const file = path.join(dir, "age.ts");
  const report = path.join(dir, "report.json");
  const previous = process.exitCode;
  try {
    await writeFile(file, "export function adult(age: number) { return age > 18; }");
    const fake = new FakeProvider({ suites: [{ functionName: "adult", cases: [
      { name: "accepts 18", category: "edge", body: "expect(adult(18)).toBe(true);" },
    ] }] });
    vi.spyOn(ai, "createProvider").mockReturnValue(fake);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await createProgram().parseAsync(["generate", file, "--report", report], { from: "user" });
    expect(fake.requests).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("lock in buggy behavior"));
    expect(process.exitCode).toBe(1);
    const preview = await readFile(path.join(dir, "age.test.preview.ts"), "utf8");
    expect(preview).toContain("expect(adult(18)).toBe(true)");
    expect(preview).not.toContain("it.skip");
    expect(await readdir(dir)).not.toContain("age.test.ts");
    expect(JSON.parse(await readFile(report, "utf8"))).toMatchObject({
      reviewRequired: true, attempts: [], final: { failed: 1 },
      review: [{ name: "accepts 18", category: "assertion", finalStatus: "failed" }],
    });
  } finally {
    process.exitCode = previous;
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
}, 120000);
