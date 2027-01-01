# Tracing with traceroot

Assertloom can send one [traceroot](https://traceroot.ai) trace per `generate` run. Tracing is opt-in and metadata only. It is off unless you pass `--trace` (or set `ASSERTLOOM_TRACE=1`) and set `TRACEROOT_API_KEY`.

```bash
TRACEROOT_API_KEY=... assertloom generate src/cart.ts --trace
```

For a self-hosted instance, use the host flag or set `TRACEROOT_HOST_URL`.

```bash
TRACEROOT_API_KEY=... assertloom generate src/cart.ts --trace --trace-host http://localhost:8000
```

## What is in a trace

Each run gets a trace with spans for the command, analysis, test generation, model calls (`llm.generate` and `llm.repair`), Jest runs, repair attempts and output writes.

The trace includes the provider, model, file extension and a hash of the file basename. It records counts of exported functions, mocked and real dependencies, generated cases, test results and failure categories. Repair spans include the attempt number and before/after counts. The trace also records the stop reason, durations and token usage. Assertloom omits the estimated cost when the model has no known price.

The CLI prints the trace ID at the end of the run. When it writes a JSON report with `--report`, the ID appears under `tracing.traceId`.

### Redacted example

In this fictional run, the model returned a valid response and all three tests passed. These are selected metadata fields grouped by span name. The surrounding JSON is for illustration.

```json
{
  "llm.generate": {
    "model": "claude-sonnet-4-6",
    "tokens.input": 1000,
    "tokens.output": 200,
    "tokens.total": 1200,
    "cost.usd.estimated": 0.006,
    "response.valid": true
  },
  "assertloom.run_tests.initial": {
    "status": "passed",
    "tests.total": 3,
    "tests.passed": 3,
    "tests.failed": 0,
    "tests.skipped": 0
  }
}
```

The cost estimate covers this one model call. A repair call would have its own usage on a separate `llm.repair` span.

## What tracing excludes

Tracing does not change the request to your chosen model provider. Assertloom disables automatic model instrumentation and span input/output capture. It exports only its own spans for the current run. Trace payloads exclude source code, prompts, generated tests, failure messages, stack traces, file paths and function names. The traceroot API key authenticates the request to the configured host.

Assertloom replaces the SDK's Git repository, commit and source location with placeholders. Model and environment labels must be short identifiers. Path-like labels (including `org/model`) and recognized credentials appear as `redacted`. Use non-sensitive labels. The export filter also drops exception text, status descriptions and other free-form text attributes.

## Environment variables

| Variable | Meaning |
| --- | --- |
| `TRACEROOT_API_KEY` | Required when `--trace` is passed. Without it, Assertloom warns once and continues without tracing. |
| `TRACEROOT_HOST_URL` | traceroot host. Default `https://app.traceroot.ai`. Use your self-hosted origin to keep traces local. |
| `TRACEROOT_ENABLED=false` | Kill switch. `--trace` becomes a no-op with a warning. |
| `TRACEROOT_ENVIRONMENT` | Optional environment tag, for example `local`, `ci`, or `benchmark`. |
| `ASSERTLOOM_TRACE=1` | Alternative to `--trace`, useful in CI. |

## Failure behavior

Tracing is best effort. A missing key, an unreachable host or an SDK error leaves the command result unchanged. Assertloom shuts down the exporter before exiting. A printed trace ID identifies the run even if the host could not receive the trace.
