# Tracing with traceroot

Assertloom can send one [traceroot](https://traceroot.ai) trace per `generate` run. Tracing is opt-in and metadata only. It is off unless you pass `--trace` (or set `ASSERTLOOM_TRACE=1`) and set `TRACEROOT_API_KEY`.

```bash
TRACEROOT_API_KEY=... assertloom generate src/cart.ts --trace
```

For a self-hosted traceroot instance:

```bash
TRACEROOT_API_KEY=... TRACEROOT_HOST_URL=http://localhost:8000 assertloom generate src/cart.ts --trace
# or
assertloom generate src/cart.ts --trace --trace-host http://localhost:8000
```

## What is in a trace

One trace per run, with spans for the whole command, analysis, test generation, each model call (`llm.generate`, `llm.repair`), the initial Jest run, each repair attempt and its Jest run, and writing output.

Metadata is counts and outcomes: provider, model, file extension and a hash of the file basename, exported function count, mocked and kept-real dependency counts, generated case counts by category, pass/fail/skip counts, failure category counts, repair attempt number, before/after counts, stop reason, token usage, Assertloom's estimated cost, and durations.

The trace ID is printed at the end of the run and included in `--report` JSON under `tracing.traceId`.

## What never leaves the machine

No source code, prompts, generated test code, failure message bodies, stack traces, file paths, function names, API keys, or secrets are sent. Every span is created with input and output capture disabled, model auto-instrumentation is disabled (Assertloom records manual provider-boundary spans instead, so OpenAI, Anthropic, and OpenAI-compatible providers are covered the same way), and a redaction hook scrubs secret-like values and home-directory paths from span attributes as a second layer.

The traceroot SDK normally auto-detects the git repository and commit of the directory it runs in. For Assertloom that directory is your project, so Assertloom overrides git repo and ref with `redacted/redacted` and `redacted` placeholders. Your target repository and commit are not sent.

## Environment variables

| Variable | Meaning |
| --- | --- |
| `TRACEROOT_API_KEY` | Required when `--trace` is passed. Without it, Assertloom warns once and continues without tracing. |
| `TRACEROOT_HOST_URL` | traceroot host. Default `https://app.traceroot.ai`. Use your self-hosted origin to keep traces local. |
| `TRACEROOT_ENABLED=false` | Kill switch. `--trace` becomes a no-op with a warning. |
| `TRACEROOT_ENVIRONMENT` | Optional environment tag, for example `local`, `ci`, or `benchmark`. |
| `ASSERTLOOM_TRACE=1` | Alternative to `--trace`, useful in CI. |

## Failure behavior

Tracing fails open. A missing key, an unreachable host, or an SDK error never fails generation, repair, or the exit code. Assertloom flushes and shuts tracing down in a `finally` block so CLI exit paths do not drop spans.
