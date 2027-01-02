# Changelog

All notable changes to Assertloom are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## 0.10.1 - 2027-01-02

### Added

- Add a troubleshooting section to `README.md` covering missing provider API keys, `--max-cost` budget limits, existing test files without `--force`, and unsupported file extensions. [#14](https://github.com/Ish0212/Assertloom/pull/14)

### Fixed

- Track default and named CommonJS class exports without reporting writes to a detached `exports` object. [#16](https://github.com/Ish0212/Assertloom/pull/16)

## 0.10.0 - 2027-01-01

- Reset mocked filesystem reads and access checks to missing-file behavior and isolate environment variables per test.
- Guide generation through catch outcomes, object guards and local constructor branches.
- Expand the benchmark to 25 pinned packages. Use `--baseline` for the original nine and compare against [four v0.9.0 runs](bench/history/0.9.0-four-runs.md).

## 0.9.0 - Unreleased

### Added

- Choose `--fast` or `--quality` for generation and CI. Separate incremental caches by mode.
- Compare both modes across GPT-6 Luna and GPT-5.4 mini with the [nine-package benchmark](bench/history/0.9.0-modes.md).
- Show a redacted example of model usage and test outcomes in the [tracing guide](docs/tracing.md).
- Demonstrate stateful class tests in the sample project.

### Changed

- Use GPT-6 Luna in quality mode by default. Explicit model and provider choices still take precedence.
- Guide generation with branch conditions, switch aliases, guard behavior and available bindings. Validate cached test bodies once.
- Retry up to 24 syntax-invalid cases in one budgeted request before Jest runs. Revalidate corrections and report retry counts.
- Run Jest by test path and reject generated tests that overwrite shared process methods. Human review remains the default for failures.

## 0.7.0 - 2026-12-31

### Changed

- Generated failures stay active for human review by default in the CLI and GitHub Action. To restore the previous automatic repair behavior, pass `--max-attempts 3` or set the action input `max-attempts: "3"`.
- Incremental generation ignores caches from 0.6.0 because they may contain automatically repaired expectations. The first run after upgrading regenerates those suites.
- Review guidance and initial failures remain visible in reports after optional repairs. Generation skips cache writes for suites with initial failures.
- Refresh the package listing and document how to distinguish incorrect test expectations from implementation defects.

## 0.6.0 - 2026-12-31

### Added

- Use `generate --incremental` to reuse passing cases for unchanged functions. Cached cases are validated and rerun. Use `--existing` to consider handwritten test titles and filter duplicate bodies without caching.
- Use `--improve-coverage` to target missed statements and branches. Keep the new cases only when coverage improves and the suite passes.
- Use `--mutate` and `--max-mutants` to measure how many operator changes the tests catch and generate cases for surviving mutations. Temporary copies keep the original source in place.
- Include supplemental pass results, cache reuse and total token usage in JSON reports. All model calls share the command budget.

### Fixed

- Require target references and matcher calls in generated and repaired tests. Reject obvious tautologies and fail tests that execute no assertions.
- Revert repairs when a previously passing case fails, is skipped, or disappears from the results.
- Preserve source restoration flags from the first run through the final report and keep edits made between test runs.
- Exclude rejected and reverted proposals from CI removal and suspected bug counts.

## 0.3.0 - 2026-12-31

### Added

- Class support for test generation.
- [Opt-in tracing with traceroot](docs/tracing.md) for `assertloom generate --trace` or `ASSERTLOOM_TRACE=1`. Traces record counts, outcomes, tokens and estimated cost when available. Tracing failures leave the command result unchanged. Set `--trace-host` or `TRACEROOT_HOST_URL` to use a self-hosted instance.

### Changed

- CI budget raised to $0.20.

## 0.2.0 - 2026-11-01

### Added

- `--provider anthropic` (Claude models, `ANTHROPIC_API_KEY`) and `--provider openai-compatible` with `--base-url` for Ollama, LM Studio, vLLM, OpenRouter, and other servers with the OpenAI Chat Completions API. Claude prices are included in the spending limit.
- UMD modules: exports returned by a UMD factory are analyzed and tested. `slugify` in the benchmark now gets tests.
- The benchmark takes `--provider` and `--base-url`.
- GitHub Action (`action.yml`, `uses: Ish0212/Assertloom@v0.2.0`): generates, runs, and repairs tests for the JavaScript and TypeScript files a pull request changes, writes a job summary, and uploads the generated test previews, `report.json`, and `summary.md` as an artifact. It never commits, pushes, or comments. It installs an exact Assertloom version (`--ignore-scripts`), passes every input through environment variables rather than shell interpolation, and warns when the checkout kept a GitHub token. Guide: [docs/github-action.md](docs/github-action.md); copyable workflow with a fork guard: `examples/github-action/assertloom.yml`.
- `assertloom ci`: the command the action runs, also usable locally or in other CI systems. It selects added, modified, and renamed files from `git diff base...head` (deleted, unsupported, excluded, generated, and symlinked files are reported as skipped), or takes `--files` for manual runs. One spending limit (`--max-cost`, or `--max-tokens` for models without a known price) is shared by every file and repair round. It stops starting files when the limit or `--max-files` is reached, continues after per-file failures, writes partial results after every file, and applies an explicit `--fail-on never|errors|tests` policy. Credentials are redacted from everything it writes. `--dry-run` shows the selection without a model or key.
- `Budget` takes an optional token limit, and `generateTests` throws `BudgetExceededError` (a `GenerationError`) when the next call could exceed the limit.
- CI workflow `action-check.yml` runs the action from the repository against a fixture pull request in dry-run mode on every change, and against a real model only when started by hand.

### Changed

- Releases are published from GitHub Actions with npm provenance, using npm trusted publishing (OIDC) once it is configured for the package and an `NPM_TOKEN` secret until then.
- The release workflow checks that the version `action.yml` installs matches the tag.
- Benchmark rerun with the 0.1.0 review fixes and UMD support: 73/73 kept tests pass and mean line coverage is 88.6% across 9 files.

## 0.1.0 - 2026-10-31

First public release.

### Added

- `assertloom analyze`: static analysis of functions, parameters, types, imports, and per-function dependencies for ESM, CommonJS, TypeScript, and JSX.
- `assertloom generate`: Jest tests for every exported function, generated with OpenAI structured outputs (default model `gpt-5.4-mini`), validated case by case, and written to a preview file until they pass.
- Dependency mocking: `jest.mock()` factories shaped from static usage for packages, Node built-ins with side effects, impure local modules, and global `fetch`, with `--mock` and `--keep-real` overrides.
- Self-repair: up to three rounds that fix, skip (suspected source bug), or remove failing tests. Regressions are reverted, unchanged or invalid proposals are rejected, and leftover failures are kept as `it.skip` with the reason.
- `assertloom run`: runs any test file with the project's Jest or the bundled Jest, and reports results and V8 coverage.
- Safeguards: network access blocked in test runs (`--allow-network` to opt in), credential-like environment variables removed, secrets redacted before sending, spending limit (`--max-cost`, default $1), time limits, a diff before overwriting existing tests, and source files restored if a test modifies them.
- Cost tracking in output and `--report` JSON.
- Benchmark harness (`npm run bench`) over nine pinned open-source packages, with published results.
- Sample project in `examples/sample-project`.

### Fixed

- Jest runs on files outside any npm project. Jest 30 also resolves a config from its working directory and failed when none existed.
- Coverage is found when the source path goes through a symlink or a Windows short name (macOS temp directories, CI runners).
- Only the generated test file runs: other test files with the same name, project `roots`, and `testPathIgnorePatterns` no longer change which tests run.
- Timers or sockets left open by the code under test no longer turn a finished run into a timeout (`--forceExit`).
- Every Jest run, not just repair rounds, restores the source file if a test changed it.
- Test-body validation catches indirect access to `require`, `process`, `eval`, and forbidden `jest` methods, optional calls, and bodies that escape their test function.
- Exports named with reserved words or non-identifier keys get safe import names.
- Secret redaction covers Stripe keys, Bearer tokens, quoted keys, and comparisons.
- The network guard also blocks `dns.Resolver` queries and reverse lookups.
- Re-exports are followed when deciding whether a local module needs mocking; multi-line template literals in test bodies keep their exact text.
