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

it("does not cache a passing repair that changed the expected boundary result", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "assertloom-repaired-cache-"));
  const file = path.join(dir, "age.ts");
  const report = path.join(dir, "report.json");
  const previous = process.exitCode;
  try {
    const home = path.join(dir, "home");
    vi.spyOn(os, "homedir").mockReturnValue(home);
    await writeFile(file, "export function adult(age: number) { return age > 18; }");
    const fake = new FakeProvider(req => req.schemaName === "assertloom_repairs"
      ? { repairs: [{ functionName: "adult", name: "accepts 18", action: "fix",
          body: "expect(adult(18)).toBe(false);", reason: "Matches the current implementation." }] }
      : { suites: [{ functionName: "adult", cases: [
          { name: "accepts 18", category: "edge", body: "expect(adult(18)).toBe(true);" },
        ] }] });
    vi.spyOn(ai, "createProvider").mockReturnValue(fake);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const args = ["generate", file, "--incremental", "--report", report];
    await createProgram().parseAsync([...args, "--max-attempts", "1"], { from: "user" });
    expect(JSON.parse(await readFile(report, "utf8"))).toMatchObject({
      initial: { failed: 1 }, final: { passed: 1 }, reviewRequired: true,
      review: [{ name: "accepts 18", category: "assertion", finalStatus: "passed" }],
    });
    await expect(readdir(path.join(home, ".cache", "assertloom"))).rejects.toMatchObject({ code: "ENOENT" });

    // A new invocation must ask for fresh cases instead of reusing the repaired expectation.
    await createProgram().parseAsync([...args, "--dry-run"], { from: "user" });
    expect(fake.requests.map(r => r.schemaName)).toEqual(["assertloom_tests", "assertloom_repairs", "assertloom_tests"]);
  } finally {
    process.exitCode = previous;
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
}, 120000);
