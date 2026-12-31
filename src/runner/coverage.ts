import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CoverageMetrics } from "./types.js";

interface Metric {
  total: number;
  pct: number | string;
}

type CoverageSummary = Record<string, Record<"lines" | "statements" | "functions" | "branches", Metric>>;

function percent(metric: Metric | undefined): number | null {
  if (!metric || metric.total === 0 || typeof metric.pct !== "number") return null;
  return metric.pct;
}

/** Resolves symlinks and Windows short names (`/var` → `/private/var`, `RUNNER~1` → `runneradmin`). */
export function realPath(file: string): string {
  try {
    return realpathSync.native(path.resolve(file));
  } catch {
    return path.resolve(file);
  }
}

function samePath(a: string, b: string): boolean {
  const normalize = (p: string) => (process.platform === "win32" ? realPath(p).toLowerCase() : realPath(p));
  return normalize(a) === normalize(b);
}

/** Reads coverage for one source file from Jest's `coverage-summary.json`. */
export async function readCoverage(summaryPath: string, sourcePath: string): Promise<CoverageMetrics | undefined> {
  let summary: CoverageSummary;
  try {
    summary = JSON.parse(await readFile(summaryPath, "utf8")) as CoverageSummary;
  } catch {
    return undefined;
  }

  const key = Object.keys(summary).find((file) => file !== "total" && samePath(file, sourcePath));
  if (!key) return undefined;

  const entry = summary[key];
  return {
    lines: percent(entry.lines),
    statements: percent(entry.statements),
    functions: percent(entry.functions),
    branches: percent(entry.branches),
  };
}

interface Span { start: { line: number } }
interface Detail {
  statementMap: Record<string, Span>;
  branchMap: Record<string, { locations: Span[] }>;
  s: Record<string, number>;
  b: Record<string, number[]>;
}

export async function readGaps(file: string, sourcePath: string) {
  try {
    const data: Record<string, Detail> = JSON.parse(await readFile(file, "utf8"));
    const entry = Object.entries(data).find(([key]) => samePath(key, sourcePath))?.[1];
    if (!entry) return;
    const lines = (values: number[]) => [...new Set(values.filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
    return {
      statements: lines(Object.entries(entry.s).flatMap(([id, n]) => n ? [] : [entry.statementMap[id]?.start.line])),
      branches: lines(Object.entries(entry.b).flatMap(([id, hits]) =>
        hits.flatMap((n, i) => n ? [] : [entry.branchMap[id]?.locations[i]?.start.line]))),
    };
  } catch {
    return undefined; // Coverage is optional when a project customizes Jest.
  }
}
