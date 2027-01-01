import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const tsxCli = path.join(root, "node_modules", "tsx", "dist", "cli.mjs");

function runCli(...args: string[]) {
  const { OPENAI_API_KEY: _key, ...env } = process.env;
  const result = spawnSync(process.execPath, [tsxCli, "src/cli/index.ts", ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, ASSERTLOOM_TRACE: "0" },
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("assertloom CLI", () => {
  it("lists analyze and generate in help", () => {
    const { code, stdout } = runCli("--help");

    expect(code).toBe(0);
    expect(stdout).toContain("analyze");
    expect(stdout).toContain("generate");
  });

  it("shows opt-in tracing in generate help", () => {
    const { code, stdout } = runCli("generate", "--help");

    expect(code).toBe(0);
    expect(stdout).toContain("--trace");
    expect(stdout).toContain("--fast");
    expect(stdout).toContain("--quality");
    expect(stdout).toContain("metadata-only");
  });

  it.each([["generate", "examples/math.ts"], ["ci", "--dry-run"]])("rejects conflicting modes for %s", (command, arg) => {
    const result = runCli(command, arg, "--fast", "--quality");
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("--fast");
    expect(result.stderr).toContain("--quality");
  }, 30000);

  it("passes the mode and model to the provider before making an API call", () => {
    const result = runCli("generate", "examples/math.ts", "--quality", "--model", "unsupported");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("gpt-6-luna");
  }, 30000);

  it("analyzes the math example", () => {
    const { code, stdout } = runCli("analyze", "examples/math.ts");

    expect(code).toBe(0);
    expect(stdout).toContain("Found 2 exported functions");
    expect(stdout).toContain("divide(a: number, b: number): number  [throws]");
  });

  it("prints JSON with --json", () => {
    const { code, stdout } = runCli("analyze", "examples/math.ts", "--json");

    expect(code).toBe(0);
    const analysis = JSON.parse(stdout);
    expect(analysis).toMatchObject({ file: "examples/math.ts", language: "typescript", moduleSystem: "esm" });
    expect(analysis.functions.map((f: { name: string }) => f.name)).toEqual(["add", "divide"]);
  });

  it("reports syntax errors without a stack trace", () => {
    const { code, stderr } = runCli("analyze", "fixtures/analyzer/invalid.ts");

    expect(code).toBe(1);
    expect(stderr).toMatch(/^✗ Syntax error at line 1, column \d+/);
    expect(stderr).not.toContain("    at ");
  });

  it("exits non-zero for a missing file", () => {
    const { code, stderr } = runCli("analyze", "examples/missing.ts");

    expect(code).toBe(1);
    expect(stderr).toContain("File not found");
  });

  it("exits non-zero for an unsupported extension", () => {
    const { code, stderr } = runCli("generate", "fixtures/unsupported.py");

    expect(code).toBe(1);
    expect(stderr).toContain("Unsupported file type");
  });

  it("explains how to set an API key when generating without one", () => {
    const { code, stderr } = runCli("generate", "examples/math.ts");

    expect(code).toBe(1);
    expect(stderr).toMatch(/^✗ OPENAI_API_KEY is not set/);
  });

  it("rejects unknown providers", () => {
    const { code, stderr } = runCli("generate", "examples/math.ts", "--provider", "nope");

    expect(code).toBe(1);
    expect(stderr).toContain("Allowed choices are openai");
  });

  it("rejects a repair budget above the hard limit", () => {
    const { code, stderr } = runCli("generate", "examples/math.ts", "--max-attempts", "5");

    expect(code).toBe(1);
    expect(stderr).toMatch(/^✗ --max-attempts must be a whole number from 0 to 3/);
  });
}, 30_000);
