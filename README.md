# Assertloom

[![npm](https://img.shields.io/npm/v/assertloom)](https://www.npmjs.com/package/assertloom)
[![CI](https://github.com/Ish0212/Assertloom/actions/workflows/ci.yml/badge.svg)](https://github.com/Ish0212/Assertloom/actions/workflows/ci.yml)
[![npm provenance](https://img.shields.io/badge/npm-provenance-blue)](https://www.npmjs.com/package/assertloom#provenance)
[![Node](https://img.shields.io/node/v/assertloom)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

**Generate, run, and repair Jest tests for JavaScript and TypeScript.** Assertloom can also find missed branches, check whether your tests catch small changes to the code, and reuse passing tests when you edit a file.

## Quick start

Use Node.js 22 or newer. Set `OPENAI_API_KEY` in your environment to use the default GPT-6 Luna model in quality mode. Assertloom includes Jest.

```bash
npx assertloom@latest generate src/utils.ts
```

Assertloom mocks I/O dependencies and blocks network connections by default. If a generated test fails, Assertloom leaves it active in the preview and asks you to review it.

> **Automatic repair can lock in buggy behavior.** A failing test shows that the implementation and the expectation disagree. Check the intended behavior before changing either one. [How to review failures](#repairing-failing-tests).

## Branch selection and syntax recovery

When a CommonJS target checks `instanceof` against a real local constructor, Assertloom can import the constructor for test inputs. The branch checklist includes catch outcomes and distinguishes synchronous throws from async rejections.

Generated mocks start each test with missing files. Mocked `existsSync` returns false, synchronous reads and access checks throw `ENOENT`, and their promise counterparts reject. Configure successful paths explicitly. For sources using global `process.env`, each test starts with a fresh environment containing `NODE_ENV=test`. This happens after imports and does not change values captured during module initialization.

Assertloom extracts a short checklist from conditionals, switch cases and short-circuit expressions to help the model exercise alternate paths. It groups switch labels that share an outcome and highlights branches in directly called helpers. It flags source-only names, signed rounding, regular expression checks and URI transformations so the model can choose inputs and check expected values. The checklist is omitted when the source required secret redaction. These are generation hints. Use `--improve-coverage` for a separate pass based on measured Jest coverage.

If a proposed test cannot be parsed, initial generation can make one extra model request under the same budget. It sends up to 24 malformed bodies with their parser diagnostics for correction. Valid tests keep their place, and all replacements must pass the same validation. Assertloom compares the syntax trees after removing type annotations and TypeScript casts. If it cannot verify that the executable code is unchanged, the case stays rejected for review. Failed calls count toward the budget when usage is available. If a failed call reports no usage, Assertloom reserves the full estimated request amount and allows subsequent requests only within the remaining budget. Look for `syntaxRetry` in the JSON report. This step runs before Jest, including during dry runs. It never sends failed Jest assertions for automatic repair. Use `--max-attempts` to opt into runtime repair separately.

## Generation options

| Goal | Add this flag to `generate` |
| --- | --- |
| Generate more tests for missed lines and branches | `--improve-coverage` |
| Check whether tests catch changes like `>=` becoming `>` | `--mutate` |
| Reuse passing cases for unchanged functions | `--incremental` |
| Consider handwritten tests and filter duplicate bodies | `--existing` |

```bash
npx assertloom@latest generate src/utils.ts --incremental --improve-coverage --mutate --max-mutants 3 --report results.json
```

The extra passes share the command's model budget. Mutation testing runs Jest several times. [See the benchmark](#benchmark) or [use Assertloom in pull requests](#github-action).

![Terminal recording: npx assertloom generate src/rates.js mocks fetch, generates 8 tests, runs them with the network blocked, and saves them with 100% coverage](https://raw.githubusercontent.com/Ish0212/Assertloom/main/docs/demo.svg)

<sub>A real session on [`examples/sample-project`](examples/sample-project/README.md), recorded with `scripts/record-demo.mjs` (pauses for the model shortened to 2 seconds). The raw recording is in `docs/demo.cast` and plays with `asciinema play docs/demo.cast`.</sub>

## Incremental generation and existing tests

```bash
npx assertloom generate src/utils.ts --incremental --report results.json
```

After upgrading from 0.6.0, the first incremental run regenerates tests because older caches may contain automatically repaired expectations. The first successful run without initial failures caches active test cases in `~/.cache/assertloom`. Later runs validate cached cases, request missing targets, and rerun the combined suite. A complete hit skips the initial generation call. Repairs and optional strengthening passes may still use the model. Provider configuration is still required. Use `--existing` alone to consider handwritten tests without caching.

- The cache contains generated test code in plain text. Keep it private. Delete the cache directory to clear it. Dry runs and unexecuted previews do not populate it.
- Changes to independent top-level function bodies invalidate those functions and directly referenced callers transitively. Shared code or signature changes can invalidate the whole file. Classes and unrecognized forms use conservative whole-file keys. This is static analysis of one file. Imported modules and dynamic calls are not tracked across files.
- Both flags check `utils.test.ts`, `utils.spec.ts`, and `__tests__/utils.test.ts` using the source extension. They include up to 80 redacted test titles in the prompt and exclude exact duplicate callback bodies locally. Discovery covers direct `it` and `test` calls with literal titles. It does not detect all equivalent tests.
- A handwritten destination stays intact by default. Use `--out src/utils.additional.test.ts` to save additional cases separately. Avoid `--force` when keeping existing work.

The optional generation passes can be combined. For example, `npx assertloom generate src/utils.ts --incremental --improve-coverage --mutate --max-mutants 3 --report results.json` runs the coverage pass before mutation testing. These flags apply to `generate`. The CI command keeps its existing behavior.

## Coverage-guided generation

Run `npx assertloom generate src/utils.ts --improve-coverage --report results.json` to request one extra batch for missed statement and branch lines after a passing Jest run. It shares the original spending limit. Assertloom keeps the batch only if tests pass and coverage improves without losing ground on another metric. Cases must reference their target function or owning class. These checks cannot prove an assertion captures intended behavior.

## Mutation testing

Run `npx assertloom generate src/utils.ts --mutate --max-mutants 5 --report results.json`. After a passing run, Assertloom runs a control copy, then changes one comparison, arithmetic or logical operator per temporary copy. The default limit is five operators in source order (maximum 25). Renamed modules can behave differently. A failed control, timeout or infrastructure error is inconclusive and excluded from the score, which is the percentage of conclusive mutations caught by a failing test.

Survivors trigger at most one additional model call under the same budget. The new tests must pass on the original and catch more mutations without losing previous kills. Temporary files live next to the source and tests during evaluation. This can run Jest many times. Use trusted projects and review survivors for equivalent behavior.

## Install

For a project-local install with the default provider, use Node.js 22 or newer and an [OpenAI API key](https://platform.openai.com/api-keys).

```bash
npm install --save-dev assertloom
export OPENAI_API_KEY=sk-...          # PowerShell: $env:OPENAI_API_KEY = "sk-..."

npx assertloom generate src/utils.ts
```

You can also run it without installing: `npx assertloom@latest generate src/utils.ts`. Your project doesn't need Jest; Assertloom brings its own and uses your Jest and config if you have them.

To see it work on a prepared project first, follow [`examples/sample-project`](examples/sample-project/README.md). It walks through pure logic, an HTTP client with `fetch`, and file system code.

## Run from source

```bash
git clone https://github.com/Ish0212/Assertloom.git
cd Assertloom
npm install

npm run dev -- analyze examples/math.ts
```

Example output:

```
✓ Parsed examples/math.ts (TypeScript, ESM)
✓ Found 2 exported functions
✓ Found 0 dependencies (0 external, 0 local, 0 built-in)

  add(a: number, b: number): number
  divide(a: number, b: number): number  [throws]
```

Add `--json` for the full analysis object. Each function includes its export names, kind (declaration, arrow, or expression), async/generator flags, parameters (name, type, optional, rest, default value), return type, type parameters, whether it throws directly, and the imported modules it uses.

## What the analyzer understands

- ESM and CommonJS: `export function`, `export const fn = () => {}`, `export { a as b }`, `export default`, `module.exports = { ... }`, `module.exports = fn`, `exports.x = fn`, and an object declared first and exported later (`const api = { parse }; module.exports = api`, `exports.parse = api.parse`)
- TypeScript: parameter and return types, generics, overloads (only the implementation is kept), `declare` (skipped), and `satisfies`/`as` wrappers
- Imports: `import`, type-only imports (excluded from runtime dependencies), re-exports, `require()`, and dynamic `import()`, each classified as local, external package, or Node built-in
- Per-function dependencies, including top-level values built from imports (for example `const prisma = new PrismaClient()`), while ignoring parameters that shadow an import
- How each imported value is used: called, constructed with `new`, used with `instanceof`, which members are accessed, and whether a call's result is kept (and whether that happens when the module loads). Mocks are built from this.
- Uses of the global `fetch` (unless the code declares its own `fetch`)

UMD wrappers (`(function (root, factory) { ... })(this, function () { ... })`) are recognized: whatever the factory returns is treated as the module's exports. Classes and object methods outside `module.exports` are not analyzed yet.

## Generating tests

By default `generate` uses OpenAI and needs an API key in the `OPENAI_API_KEY` environment variable. Anthropic and local or OpenAI-compatible models are supported too; see below.

```powershell
# PowerShell (current session)
$env:OPENAI_API_KEY = "sk-..."
```

```bash
# bash/zsh
export OPENAI_API_KEY=sk-...
```

```bash
npx assertloom generate examples/strings.ts
npx assertloom generate examples/math.ts --dry-run        # print instead of writing
npx assertloom generate examples/math.ts --model gpt-5.4  # pick a model
```

From a source checkout, use `npm run dev -- generate ...` instead of `npx assertloom generate ...`.

### Choosing a generation mode

Choose one mode for `generate` or `ci` with OpenAI `gpt-6-luna` (default model) or `gpt-5.4-mini`.

| Flag | Generation behavior |
| --- | --- |
| `--fast` | Disables extra reasoning to prioritize latency and cost. |
| `--quality` (default) | Uses medium reasoning for up to four targets and low effort for larger batches to leave room for test bodies. This can increase latency and billed output tokens. |

```bash
npx assertloom generate examples/math.ts --fast --dry-run
npx assertloom generate examples/math.ts --quality
npx assertloom generate examples/math.ts --model gpt-5.4-mini --quality
npx assertloom ci --files examples/math.ts --fast
```

The `--fast` flag changes reasoning effort and leaves the API service tier unchanged. Both modes keep the same validation, spending limits, five-minute generation timeout and human review defaults. Automatic repair remains opt-in. Repair and syntax correction calls use provider defaults. Incremental caches are separate for each mode.

For other models or providers, omit both flags. Override the model with `--model` or `ASSERTLOOM_MODEL`.

### Providers

Other providers are selected with `--provider`:

| Provider | Key | Default model | Notes |
| --- | --- | --- | --- |
| `openai` (default) | `OPENAI_API_KEY` | `gpt-6-luna` | |
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-haiku-5-5` | Uses structured JSON output |
| `openai-compatible` | `ASSERTLOOM_API_KEY` (optional) | none; `--model` is required | Any server with the OpenAI Chat Completions API and JSON-schema output: Ollama, LM Studio, vLLM, OpenRouter. Set the URL with `--base-url` or `ASSERTLOOM_BASE_URL`. |

```bash
npx assertloom generate src/price.ts --provider anthropic --model claude-sonnet-5-5
npx assertloom generate src/price.ts --provider openai-compatible --base-url http://localhost:11434/v1 --model qwen3-coder
```

The spending limit uses published prices for OpenAI and Anthropic models. For models without a known price (local or OpenAI-compatible ones), `--max-cost` can't be applied, so each run is capped at 500,000 tokens instead.

`examples/strings.test.ts`, `examples/math.test.ts`, and `examples/users.test.ts` are unedited output from `gpt-5.4-mini`. For `strings.ts`, 24 of 26 generated tests passed on the first run, and one repair round fixed the other 2, ending at 26/26 passing with 100% coverage. `users.ts` depends on two external packages (`axios` and `pg`); see [Mocking dependencies](#mocking-dependencies).

How it works:

1. The analyzer finds the exported functions and every dependency they use.
2. Assertloom decides which dependencies to mock and writes the mocks itself (see below).
3. The model receives the source file, the function signatures, the exact names to call them by, and a description of the mocks. It returns structured test cases (name, category, body) validated with Zod, not a whole file.
4. Each case is checked before it is kept: it must parse, use an `expect(...)` matcher, and must not use `import`, `require`, `jest.mock`, `jest.requireActual` and similar module-loading calls, `process` methods that affect the test run (`exit`, `chdir`, ...), `module.exports`, or its own `describe`/`it`. It also must not stub or spy on the functions under test: calls inside the source file bypass spies, so only dependencies can be controlled. Assertloom rejects obvious tautologies and adds `expect.hasAssertions()` so Jest fails a case that executes no assertions. Rejected cases are listed with the reason.
5. Assertloom writes the mocks, imports, and `describe`/`it` blocks itself, parses the finished file, and saves it as `<name>.test.preview.<ext>` next to the source. Jest's default pattern ignores that name, because the tests have not been run yet.
6. Assertloom runs the preview with Jest. If every test passes, it is saved as `<name>.test.<ext>` and the preview is deleted. If any fail, Assertloom keeps the preview for review by default. Use `--no-run` to skip running and repairing.

If the destination test file already exists, Assertloom prints a unified diff of the changes before overwriting it. Files it did not generate are never overwritten without `--force`.

Each command prints its token usage and estimated cost (`Tokens: 2,431 in / 1,020 out, ≈$0.0064`), and `--report` includes the cost. Before every model call, Assertloom checks the worst case (the full prompt plus the maximum output) against `--max-cost` (default $1) and stops instead of going over. Models without a known price are capped at 500,000 tokens.

## Mocking dependencies

Assertloom writes every `jest.mock()` call itself, based on how the source uses each import. The model never writes mocks; it only sets return values inside each test (`mockResolvedValue`, `mockRejectedValue`, and so on). Mocked modules are never loaded, so tests don't touch real databases, APIs, or files, and the packages don't even need to be installed.

`examples/users.ts` loads users from Postgres through `pg` and falls back to an HTTP API through `axios`:

```
✓ Analyzed 3 exported functions (3 tested)
✓ Mocked 2 dependencies: axios, pg
  - axios: external package, not installed (virtual mock)
  - pg: external package, not installed (virtual mock)
✓ Generated 9 test cases (5 normal, 2 edge, 2 error)
✓ Ran Jest: 9 passed, 0 failed (bundled Jest, Assertloom default config, network blocked, 2.9s)
✓ Coverage: 100% lines, 100% branches, 100% functions
```

The generated file starts with mocks shaped like the code that uses them:

```ts
jest.mock("axios", () => ({ __esModule: true, default: { get: jest.fn(), isAxiosError: jest.fn() } }), { virtual: true });
jest.mock("pg", () => {
  const instance1 = { query: jest.fn() };
  return { __esModule: true, Pool: function () { return instance1; } };
}, { virtual: true });

import axios from "axios";
import { Pool } from "pg";
import { getUser, importUser, countUsersByDomain } from "./users";

const pool = new Pool();

beforeEach(() => {
  jest.resetAllMocks();
});
```

What gets mocked:

| Dependency | Default |
| --- | --- |
| External packages | Mocked, except utility libraries without I/O (`zod`, `lodash`, `date-fns`, and similar), which stay real |
| Node built-ins | `fs`, `child_process`, `http`, and other built-ins with side effects are mocked; `path`, `url`, `util`, and similar stay real |
| Local modules | Assertloom reads them (without running them). A module is mocked if it, or anything it imports, does I/O; otherwise the real code runs |
| Global `fetch` | Replaced with a `jest.fn()` for the test file and restored afterwards |

Override the defaults with `--mock <module>` and `--keep-real <module>` (both repeatable), using the specifier as written in the source or the package name.

How mocks are shaped:

- Functions become `jest.fn()`; objects with methods become objects of `jest.fn()`s; default, named, namespace, and CommonJS imports each get the matching module shape.
- Classes, and objects created when the module loads (`const pool = new Pool()`, `const api = axios.create()`), return one shared mock object. The test file defines a matching variable (`const pool = new Pool()`), so tests configure the same object the source uses.
- Every mock is reset before each test, so each test sets up exactly what it needs, including rejection paths (`mockRejectedValue`) for error handling.
- Packages that are not installed get `{ virtual: true }` mocks, and local paths are rewritten relative to the test file.
- Pure built-ins the source imports (such as `path`) are imported into the test too, so expected values like file paths are built the same way and pass on every operating system.

`fixtures/mocking/` covers the main dependency types, each run through real Jest by Assertloom's test suite:

| Fixture | Dependency | Module system |
| --- | --- | --- |
| `examples/users.ts` | `axios` + `pg` pool created at load | TypeScript ESM |
| `weather.ts` | global `fetch` | TypeScript ESM |
| `orders.cjs` | local `./db.cjs` wrapping `pg` (mocked); `./money.cjs` (kept real) | CommonJS |
| `settings.mjs` | `node:fs/promises` (mocked); `node:path` (kept real) | `.mjs` |
| `esm-project/git.js` | `node:child_process` | `.js` in a `"type": "module"` package |

All five also passed against `gpt-5.4-mini` with 100% line coverage.

Current limitations:

- Modules loaded with dynamic `import()` are not mocked.
- Projects whose Jest config runs native ESM (`transform: {}` with `--experimental-vm-modules`) don't apply `jest.mock()`; the bundled config is not affected.
- Generated TypeScript tests run correctly, but may not pass `tsc` type checking when the model calls mock methods without `jest.mocked(...)`.

## Repairing failing tests

### Is the test wrong or is the code wrong?

Check a requirement, a trusted example, or a previously approved test. Reproduce the failure with the smallest input you can. For example, suppose an account must belong to someone aged 18 or older.

- If the implementation rejects someone aged exactly 18, a test expecting acceptance points to a boundary bug. Keep the assertion and fix the code.
- If the generated test expects rejection at 18, correct the test. Also check its fixtures, mocks, and missing `await` calls.
- If the rule is unclear, ask the owner of the requirement. Leave the failure visible until someone confirms the intended result.

By default, `generate` exits unsuccessfully and leaves the original failure active in the preview. It makes no repair request. Use `--report result.json` for the affected test names, failure categories, and review guidance. CI lists the same cases in its summary. Set `--fail-on tests` to make unresolved failures block CI. The default `errors` policy only blocks processing errors.

### Optional automatic repair

Set `--max-attempts 1` to `3` on `generate` or `ci` to opt in. An automatic repair can change the expected result, skip a test, or remove it. Compare the changes to the requirement even if every test now passes. The review list preserves the original failures and their final status. The replay and benchmark below used automatic repair.

![Terminal replay: generate runs Jest (24 passed, 2 failed), one repair round fixes both, then 26 passed at 100% line coverage](https://raw.githubusercontent.com/Ish0212/Assertloom/main/docs/demo-repair.gif)

Asciinema-style replay of the documented `examples/strings.ts` run below (24/26 on the first run, one repair round, 26/26, 100% lines); raw cast in `docs/demo-repair.cast`, generated by `scripts/make-repair-gif.py`.

With automatic repair enabled, `generate` sends the model the failing test bodies, a trimmed failure message for each, and the source file marked read-only. It then reruns Jest. For each failing test, the model chooses one of three actions:

- **fix**: replace the test body, for example to correct a wrong expected value or a missing `await`. The new body goes through the same checks as a generated one.
- **skip**: the test looks right and the source looks wrong. The test is kept as `it.skip` with a comment explaining the suspected bug, so a real bug is not hidden by changing the assertion.
- **remove**: the test cannot be made reliable.

Failures are classified before anything is sent. Assertion, runtime, and timeout failures can be repaired, including tests that configured a mock wrongly or not at all. Failures caused by a real network connection (a dependency that was not mocked, for example after `--keep-real`) are set aside, and failures that stop the whole file from running (missing modules, syntax or config problems) end the loop, because editing test bodies cannot fix them.

Limits:

- At most 3 rounds (`--max-attempts 0` to `3`; `--no-repair` turns repair off). The loop also stops when everything passes, when the model proposes no usable fix, or before a round that could exceed `--max-cost`.
- If a previously passing test fails, is skipped, or disappears from the results, Assertloom reverts the round and stops.
- Tests still failing at the end are kept as `it.skip` with the reason, so the file runs cleanly and the problems stay visible.
- Repair only writes the generated test file. Every Jest run snapshots the source file first and restores it afterwards if a test changed it. The generation and CI reports set `sourceUnchanged` to `false` if any run restored the file.

Use `--report <file>` to save JSON with the results of the first run, every repair round (requested changes, rejected proposals, before/after counts, token usage), and the final run.

`fixtures/repair/` holds a documented set of intentionally failing tests (wrong values, an invalid method call, a missing `await`, a real bug in the source, and a `fetch` mock the test never configured), with the repairs a model would propose. Assertloom's test suite runs that scenario through real Jest.

## Tracing with traceroot

`generate --trace` sends one metadata-only [traceroot](https://traceroot.ai) trace per run. It records counts, outcomes, token usage and estimated cost when available for generation, model calls, Jest runs and repairs. Tracing is off by default. If `TRACEROOT_API_KEY` is missing or tracing cannot start, generation continues.

Traces exclude source code, prompts, generated tests, failure messages, stack traces, file paths and Git repository details. See [the tracing guide](docs/tracing.md) for privacy defaults and self-hosting.

## Running tests

`run` executes any test file and reports results and coverage for its source file, which is inferred from the name (`math.test.preview.ts` → `math.ts`) or passed with `--source`.

```bash
npx assertloom run fixtures/runner/failing.test.preview.ts --source fixtures/runner/calc.ts
```

```
! Ran Jest: 1 passed, 3 failed (bundled Jest, Assertloom default config, network blocked, 9.3s)
  ✗ add › has a wrong expectation  [assertion]
      Error: expect(received).toBe(expected) // Object.is equality
      Expected: 5
      Received: 4
  ✗ divide › calls a method that does not exist  [error]
      TypeError: result.toFixedd is not a function
  ✗ sign › waits forever  [timeout]
      Error: thrown: "Exceeded timeout of 5000 ms for a test.
✓ Coverage: 71.4% lines, 66.7% branches, 66.7% functions
```

Add `--json` for the full result and `--timeout <seconds>` to change the 120-second limit.

How the runner works:

- **Jest setup.** Assertloom finds the project root (the nearest `package.json`, without leaving the git repository). If the project has its own Jest config (`jest.config.js/.cjs/.mjs/.json/.ts/.mts/.cts` or a `"jest"` key in `package.json`), Assertloom uses the project's Jest with that config and overrides only test selection and coverage settings. TypeScript configs are loaded with Node's built-in type stripping (Node.js 22.18 or newer; older versions fall back to the default config). Otherwise it uses its bundled Jest with Babel for TypeScript and JSX, so projects without Jest work too. Multi-project configs fall back to the default config for now.
- **Module systems.** The bundled config compiles ESM to CommonJS for Jest, so `.mjs` files, `.js` files in `"type": "module"` packages, `.cjs`, and TypeScript all run without `--experimental-vm-modules`, and `jest.mock()` works the same way in all of them.
- **Isolation.** Jest runs in a child process, one file at a time (`--runInBand`), with a hard timeout and a 5-second per-test timeout. Environment variables that look like credentials (`*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, and similar) are removed before the tests run.
- **Network.** Network access is blocked by default. A preloaded guard (`--require`, inherited by any Node subprocess the tests start) fails every outgoing TCP connection and DNS lookup with `Assertloom blocked a network connection`, which covers `net`, `http`, `https`, `tls`, and `fetch`. Tests can still start local servers, but cannot connect to them. Pass `--allow-network` to `run` or `generate` to turn the guard off. The guard stops accidental connections from well-behaved code; it is not a sandbox against hostile code (which could, for example, spawn a non-Node process).
- **Results.** Each test is reported as passed, failed, or skipped. Failures are labeled `assertion` (an `expect` did not match), `error` (an exception), or `timeout`. Problems that stop the whole file from running are reported separately as infrastructure failures: `module-not-found`, `transform` (syntax or module-format problems), `suite-error`, `crash`, or `timeout`.
- **Coverage.** Measured with V8 for the source file only, as line, statement, function, and branch percentages.

## GitHub Action

Assertloom also runs as a GitHub Action on pull requests. It generates and runs tests for the changed JavaScript and TypeScript files under one shared spending limit, writes a job summary, and uploads the generated tests and a JSON report as an artifact. It never commits, pushes, or comments.

```yaml
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@v5
        with:
          node-version: 22
      - run: npm ci
      - uses: Ish0212/Assertloom@v0.10.1
        with:
          api-key: ${{ secrets.OPENAI_API_KEY }}
          max-cost: "0.50"
```

See [docs/github-action.md](docs/github-action.md) for the complete workflow (including the fork guard), inputs and outputs, budget and failure behavior, and the trust model. A copyable workflow is in [`examples/github-action/assertloom.yml`](examples/github-action/assertloom.yml). The same pipeline runs locally with `assertloom ci --base origin/main`.

## Benchmark

Across [four v0.9.0 runs](bench/history/0.9.0-four-runs.md) on the original nine packages, **95.5% of generated tests passed on the first run** (424/444). With optional repair, **98.4% passed** (437/444). The seven skipped cases all came from `dotenv` and count toward the denominator. First-run pass rates ranged from 92.7% to 98.3%. Passing Jest does not establish that an assertion checks the intended behavior.

In one [v0.10.0 development run](bench/history/0.10.0-development.md), the same nine packages reached 97.2% on the first run and 95.5% initial branch coverage. Across all 25 packages, 245/259 tests passed immediately and 256/259 passed after optional repair. Three cases were skipped for review. The report lists a later dotenv-only check separately.

In the earlier single-run [v0.9.0 mode comparison](bench/history/0.9.0-modes.md), GPT-6 Luna quality passed 100 of 107 tests on the first run and averaged 92.6% branch coverage before repair. The estimated cost across nine packages was $0.0170. GPT-5.4 mini quality passed 89 of 92 tests on the first run and averaged 90.4% branch coverage at $0.3588. Each configuration ran once.

Run the comparison from a source checkout with `OPENAI_API_KEY` set and `ASSERTLOOM_MODEL` unset. These commands make paid API calls. Each mode writes a separate report under `bench/results/gpt-6-luna/` for Luna and `bench/results/` for mini.

```bash
npm run bench -- --fast
npm run bench -- --quality
node bench/compare-modes.mjs

npm run bench -- --model gpt-5.4-mini --fast
npm run bench -- --model gpt-5.4-mini --quality
node bench/compare-modes.mjs gpt-5.4-mini
node bench/compare-modes.mjs --all
```

`npm run bench` downloads one file from each of 25 independent open-source packages, pinned to exact versions (`bench/targets.ts`), and runs the full pipeline on each: generate, run, and repair. It records generation, execution, and repair success rates, runtime, model cost, and coverage. Results are written to `bench/results/latest.json` and `latest.md`, and the final test files to `bench/results/tests/`. It needs `OPENAI_API_KEY`; use `npm run bench -- --baseline` for the original nine packages (written under `bench/results/baseline/`), `--only ms,cookie` for a subset and `--model` to compare models.

### Historical v0.8.0 results

In the v0.8.0 run, 68 of 78 accepted tests passed immediately. The benchmark explicitly enables automatic repair and all ten remaining cases passed after repair. Mean branch coverage rose from 80.5% to 84.9% versus v0.7.0, while the first-run pass rate fell from 93.9% to 87.2%. [Compare both runs](bench/history/0.7.0-to-0.8.0.md).

Results from 2027-01-01 with `gpt-5.4-mini`, Node 24.11.1 on Windows, $0.50 limit per file.

| Target | Functions tested | Valid cases | First run | Final | Repair rounds | Lines | Branches | Time | Cost | Mocked |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `ms@2.1.3` index.js | 1/1 | 7/7 | 6/7 | 7/7 passing | 1 | 91.97% | 54.54% | 22.1s | $0.0062 | – |
| `bytes@3.1.2` index.js | 3/3 | 14/14 | 12/14 | 14/14 passing | 2 | 98.23% | 93.47% | 34.2s | $0.01 | – |
| `escape-html@1.0.3` index.js | 1/1 | 5/5 | 5/5 | 5/5 passing | 0 | 100% | 100% | 12.1s | $0.0023 | – |
| `content-type@1.0.5` index.js | 2/2 | 11/11 | 10/11 | 11/11 passing | 1 | 98.22% | 95% | 23.8s | $0.0094 | – |
| `cookie@0.7.2` index.js | 2/2 | 11/11 | 11/11 | 11/11 passing | 0 | 95.82% | 88% | 13.6s | $0.0078 | – |
| `camelcase@8.0.0` index.js | 1/1 | 6/6 | 5/6 | 6/6 passing | 1 | 98.18% | 95.83% | 12.1s | $0.0059 | – |
| `slugify@1.6.6` slugify.js | 1/1 | 6/6 | 4/6 | 6/6 passing | 1 | 85.5% | 87.5% | 16.7s | $0.0094 | – |
| `semver@7.6.3` functions/inc.js | 1/1 | 5/6 | 4/5 | 5/5 passing | 1 | 100% | 75% | 18.7s | $0.0040 | – |
| `dotenv@16.4.7` lib/main.js | 3/7 | 13/27 | 11/13 | 13/13 passing | 1 | 35.73% | 75% | 29.2s | $0.02 | fs, os, crypto |

| Metric | Result |
| --- | --- |
| Test generation (files with valid tests) | 9/9 (100%) |
| Test generation (cases passing validation) | 78/93 (83.9%) |
| Execution (files whose tests ran) | 9/9 (100%) |
| Execution (tests passing on first run) | 68/78 (87.2%) |
| Repair (initially failing tests fixed) | 10/10 (100%) |
| Repair (flagged as source bugs / set aside) | 0 / 0 |
| Final (tests passing) | 78/78 (100%) |
| Files with every test passing (none skipped) | 9/9 |
| Line coverage, before → after (mean) | 0% → 89.3% |
| Branch coverage after (mean) | 84.9% |
| Runtime (total / median per file) | 182.4s / 18.7s |
| Model cost (total / mean per file) | $0.08 / $0.0086 |
| Tokens (in / out) | 47,331 / 9,296 |

How to read it:

- "Coverage before" is 0% because published npm packages don't include their tests. The comparison is with having no tests, not with each project's own suite.
- Model output varies between runs. In six full runs during development, the final pass rate ranged from 82.7% to 100%, and mean line coverage from 88.6% to 95%. Rerun the benchmark rather than relying on one number.
- Each target is one file, and none is large (the biggest is `dotenv/lib/main.js`, 360 lines). Nine files are enough to find failure patterns, not to estimate a precise success rate.

### Where v0.8.0 missed behavior

- **Same-file calls.** The model attempted to spy on functions under test in 14 `dotenv` cases. Validation rejected these because spies cannot intercept internal calls. Only three of seven functions had tests, with 35.73% line coverage.
- **Branch coverage.** The weakest result was `ms` at 54.54%. Coverage of typical inputs does not guarantee that every unit alias or fallback path was exercised.
- **Syntax recovery.** No syntax errors occurred in this sample, so the one-time retry had no effect on these numbers. The validator also rejected one `require()` call in `semver`. Forbidden operations are never retried.

## Build and link locally

```bash
npm run build
npm link
assertloom --help
```

## Commands

| Command | Description |
| --- | --- |
| `assertloom analyze <file> [--json]` | Statically analyze functions, parameters, imports, and dependencies |
| `assertloom generate <file> [--provider] [--model] [--base-url] [--out] [--dry-run] [--no-run] [--no-repair] [--max-attempts] [--report] [--mock] [--keep-real] [--allow-network] [--max-cost] [--force] [--trace] [--trace-host]` | Generate Jest tests for exported functions with dependencies mocked, run them, and flag failures for review |
| `assertloom run <testFile> [--source] [--timeout] [--allow-network] [--json]` | Run a test file with Jest and report results and coverage |
| `assertloom ci [--base] [--head] [--files] [--include] [--exclude] [--max-files] [--max-cost] [--max-tokens] [--max-attempts] [--timeout] [--out] [--fail-on] [--dry-run]` | Generate and run tests for changed files under one shared budget; write `report.json`, `summary.md`, and test previews (used by the [GitHub Action](docs/github-action.md)) |
| `assertloom help [command]` | Show help |

Supported extensions: `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`. Missing files, directories, unsupported extensions, existing `*.test.*`/`*.spec.*` files, and files over 1 MB are rejected with exit code 1.

## Troubleshooting

Common first-run CLI errors and how to resolve them.

### Missing provider API key

```text
✗ OPENAI_API_KEY is not set. Create a key at https://platform.openai.com/api-keys and set it as an environment variable.
```

With `--provider anthropic`:

```text
✗ ANTHROPIC_API_KEY is not set. Create a key at https://platform.claude.com/settings/keys and set it as an environment variable.
```

**Why:** The selected provider requires an API key in your environment before `generate` or `ci` can make requests.

**Fix:** Set the matching environment variable for your current shell session (do not commit real keys to your repository):

- OpenAI (default): `export OPENAI_API_KEY="<your-key>"` (PowerShell: `$env:OPENAI_API_KEY = "<your-key>"`)
- Anthropic (`--provider anthropic`): `export ANTHROPIC_API_KEY="<your-key>"` (PowerShell: `$env:ANTHROPIC_API_KEY = "<your-key>"`)
- OpenAI-compatible (`--provider openai-compatible`): `ASSERTLOOM_API_KEY` is optional, so missing-key errors do not apply, but `--model` (or `ASSERTLOOM_MODEL`) and `--base-url` (or `ASSERTLOOM_BASE_URL`) are required. See [Providers](#providers).
- In GitHub Actions, pass the key from a repository secret using the `api-key` input.

### Spending limit (`--max-cost`) exceeded

```text
✗ Generating tests for <file> could exceed the spending limit of $<limit>; raise it with --max-cost.
```

For models without a known price:

```text
✗ Generating tests for <file> could exceed the spending limit of 500,000 tokens (no known price for <model>).
```

**Why:** Before each model call, Assertloom checks the worst-case request (full prompt plus maximum output tokens, 32,000 in `generate`) against the command's spending limit and stops instead of exceeding it. The default limit is `$1.00`.

**Fix:** Keep a finite limit in place and either raise `--max-cost <usd>` slightly (for example, `--max-cost 2`), choose a lower-cost model, or split large source files. For unpriced models in `assertloom ci`, set a bounded token cap with `--max-tokens <n>`.

### Existing test file without `--force`

When writing to `--out <path>` or a preview file that already exists and does not start with `// Generated by Assertloom.`:

```text
✗ <path> already exists and was not generated by Assertloom. Use --force to overwrite it.
```

When promoting a passing preview to the default `<name>.test.<ext>` file and that destination already exists:

```text
<path> already exists and was not generated by Assertloom.
Passing tests kept in <preview-path>; rerun with --force to replace the existing file.
```

**Why:** Assertloom protects handwritten test files from being overwritten accidentally. Files that start with `// Generated by Assertloom.` can be updated after Assertloom prints a diff.

**Fix:** To preserve existing tests, write generated tests to a separate path with `--out <path>` (for example, `--out src/utils.additional.test.ts`), or review the passing file already saved at `<preview-path>`. Only pass `--force` when you intentionally want to replace the existing file.

### Unsupported file extension

```text
✗ Unsupported file type "<ext>" for <file>. Supported extensions: .ts, .tsx, .mts, .cts, .js, .jsx, .mjs, .cjs
```

Files without an extension show `"(none)"` in place of `"<ext>"`.

**Why:** Assertloom's static analyzer only parses JavaScript and TypeScript source files.

**Fix:** Point Assertloom at a file with one of the supported extensions: `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`.

## Development

```bash
npm test          # Vitest
npm run typecheck
npm run build     # outputs to dist/
npm run bench     # live benchmark (needs OPENAI_API_KEY)
```

CI (`.github/workflows/ci.yml`) runs the type check, tests, build, and a CLI smoke test on Linux, Windows, and macOS with Node 22 and 24. It also installs the packed tarball into an empty project and runs it.

## Project layout

```
src/
  cli/         Commander entry point, commands, input validation
  analyzer/    Babel AST analysis: parser, functions, dependencies, import usage
  ai/          LLM provider interface, OpenAI provider, prompts, secret redaction
  generator/   Import and mock planning, response schema, case validation, test file writing
  runner/      Jest setup detection, isolated Jest runs, result parsing, coverage
  repair/      Failure classification and the repair loop
  tracing/     Opt-in metadata-only traceroot tracing
  ci/          Changed-file selection, the multi-file run with a shared budget, and reports for `assertloom ci`
  types/       Shared types
action.yml     The GitHub Action
bench/         Benchmark targets, runner, and published results
docs/          GitHub Action guide and terminal demo recording
examples/      Sample source files and sample-project/
scripts/       Demo recorder
fixtures/      Inputs for Assertloom's own tests
tests/         Assertloom's own tests (Vitest)
```

## Security principles

Assertloom treats target repositories and generated tests as untrusted:

- Analysis is static. Target code is never executed during analysis, including the local modules Assertloom reads to decide what to mock.
- Generated tests run against mocks of packages, databases, the file system, subprocesses, and `fetch`, so they do not reach real services by default.
- Generated tests run in a separate process with a hard timeout, without credential-like environment variables, and with network connections blocked unless you pass `--allow-network`.
- Only the target file is sent to the AI provider. `.env` files and other files are never sent, likely secrets (API keys, tokens, private keys, credentials in URLs, quoted `password`/`secret`/`token` values) are redacted first, and OpenAI requests are made with `store: false`.
- A diff is shown before any existing test file is overwritten, and files that Assertloom did not generate are never overwritten without `--force`.
- The repair loop only edits generated tests, never production source code.
- Retries (at most 3 repair rounds), model spending (`--max-cost`, default $1), and execution time (120 seconds per Jest run, 5 seconds per test) have hard limits.

Generated tests run as normal Node code on your machine; the network guard and timeouts are safeguards, not a sandbox. Only run Assertloom against code you trust, or run it inside a container or VM.

## Roadmap

All eight milestones are done: CLI foundation, AST analyzer, AI test generation, execution engine, self-repair, dependency mocking, evaluation and hardening, and the open-source release. [ROADMAP.md](ROADMAP.md) lists what comes next, starting with the weak spots the benchmark found. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Contributing

Bug reports, benchmark results on other projects, and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and guidelines, and [SECURITY.md](SECURITY.md) for reporting vulnerabilities privately.



New to the project? Start with a [good first issue](https://github.com/Ish0212/Assertloom/labels/good%20first%20issue).
Releases are published to npm by the [release workflow](.github/workflows/release.yml) when a `v*` tag is pushed, with [npm provenance](https://docs.npmjs.com/generating-provenance-statements) linking each version to the commit and workflow run that built it. If npm stages a version for review (it does for a package's first release), a maintainer approves it with 2FA in the package's Staged Packages tab on npmjs.com or with `npm stage approve <stage-id>` before it becomes installable.

## License

[MIT](LICENSE)
