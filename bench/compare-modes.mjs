import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";

const selection = process.argv[2] ?? "gpt-5.4-mini";
const models = ["gpt-5.4-mini", "gpt-6-luna"];
assert(selection === "--all" || models.includes(selection), "Expected gpt-5.4-mini, gpt-6-luna or --all");
const root = new URL("./results/", import.meta.url);
const folder = model => model === "gpt-6-luna" ? "gpt-6-luna/" : "";

function read(model, mode) {
  const url = new URL(folder(model) + mode + "/latest.json", root);
  const data = JSON.parse(readFileSync(url, "utf8"));
  assert.equal(data.meta.Model, model + " (openai)");
  assert.equal(data.meta.Mode, mode);
  assert(data.results.length > 0, "Empty benchmark");
  for (const r of data.results) {
    assert(!r.error && r.initial && r.final && !r.initial.infra && !r.final.infra,
      mode + " run incomplete for " + r.package + ". Resolve the error before comparing modes.");
  }
  return data;
}

const selected = selection === "--all" ? models : [selection];
const runs = selected.flatMap(model => ["fast", "quality"].map(mode => read(model, mode)));
const reference = runs[0];
const targets = data => data.results.map(r => [r.package, r.file]);
for (const data of runs.slice(1)) {
  for (const key of ["Assertloom", "Node", "OS", "Prices", "Spending limit"]) {
    assert.equal(data.meta[key], reference.meta[key], "Mismatched " + key);
  }
  assert.deepEqual(targets(data), targets(reference), "Different benchmark targets");
}

const sum = (data, field) => data.results.reduce((total, r) => total + r[field], 0);
const rate = (passed, total) => total ? passed + "/" + total + " (" + (100 * passed / total).toFixed(1) + "%)" : "—";
function coverage(data, stage, metric) {
  const values = data.results.map(r => r[stage].coverage?.[metric]);
  return values.every(Number.isFinite)
    ? (values.reduce((a, b) => a + b, 0) / values.length).toFixed(1) + "%" : "—";
}
function summary(data) {
  const { generation, execution, final, runtime, cost } = data.totals;
  return {
    "Valid tests": rate(generation.acceptedCases, generation.generatedCases),
    "Functions tested": rate(sum(data, "testedFunctions"), sum(data, "exportedFunctions")),
    "First-run pass rate": rate(execution.firstRunPassed, execution.firstRunTotal),
    "Files passing before repair": rate(data.results.filter(r => r.initial.status === "passed" && !r.initial.skipped).length, data.results.length),
    "First-run line coverage": coverage(data, "initial", "lines"),
    "First-run branch coverage": coverage(data, "initial", "branches"),
    "Repair rounds": sum(data, "repairAttempts"),
    "Passing after repair": rate(final.passed, final.total),
    "Skipped": data.results.reduce((n, r) => n + r.final.skipped, 0),
    "Removed": generation.acceptedCases - final.total,
    "Final line coverage": coverage(data, "final", "lines"),
    "Final branch coverage": coverage(data, "final", "branches"),
    "Total runtime": runtime.totalSeconds + " s",
    "Median per file": runtime.medianSecondsPerFile + " s",
    "Estimated cost": data.results.every(r => Number.isFinite(r.costUsd)) ? "$" + cost.totalUsd.toFixed(4) : "—",
    "Input / output tokens": cost.tokens.input + " / " + cost.tokens.output,
  };
}

const summaries = runs.map(summary);
const row = cells => "| " + cells.join(" | ") + " |";
const header = label => [
  row([label, ...runs.map(d => d.meta.Model.split(" ")[0] + " " + d.meta.Mode)]),
  row(["---", ...runs.map(() => "---:")]),
];
const { meta } = reference;
const lines = [
  "# Assertloom generation modes",
  "",
  "Each run used " + meta.OS + ", Node " + meta.Node + ", with a limit of " + meta["Spending limit"] + ".",
  "",
  ...header("Metric"),
  ...Object.keys(summaries[0]).map(key => row([key, ...summaries.map(s => s[key])])),
  "",
  "## First-run pass rate and branch coverage by package",
  "",
  ...header("Package"),
  ...reference.results.map((r, i) => row([r.package, ...runs.map(data => {
    const run = data.results[i].initial;
    const pass = rate(run.passed, run.passed + run.failed + run.skipped);
    const branches = run.coverage?.branches;
    return pass + " / " + (Number.isFinite(branches) ? branches + "%" : "—");
  })])),
  "",
  "Coverage averages weight each file equally. Pass rates count individual tests. " +
  "The benchmark explicitly enables automatic repair after the first run. The CLI leaves failures active by default.",
  "",
  "These are single runs. Model output, API latency and download times vary. Passing tests alone do not establish defect detection.",
  "",
];
const report = lines.join("\n");
const output = selection === "--all" ? "all-modes.md" : folder(selection) + "modes.md";
writeFileSync(new URL(output, root), report);
console.log(report);
