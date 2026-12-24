import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { initTracing, shutdownTracing, traceSpan, updateLlmSpan } from "../src/tracing/index.js";

it("keeps exception details and local model paths out of the real SDK export", async () => {
  const batches: Buffer[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      batches.push(req.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body);
      res.writeHead(200, { "Content-Type": "application/x-protobuf" }).end();
    });
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  try {
    // Ignore the developer's tracing headers, sampling and compression settings.
    for (const key of Object.keys(process.env)) {
      if (/^(OTEL_|TRACEROOT_)/i.test(key)) vi.stubEnv(key, undefined);
    }
    const { port } = receiver.address() as AddressInfo;
    const hostUrl = `http://127.0.0.1:${port}`;
    expect(await initTracing({ enabled: true, apiKey: "test-key", hostUrl })).toBe(true);

    const model = "/srv/private/local-model.gguf";
    const error = new Error("Sensitive provider response for src/private/cart.ts");
    error.stack = "at privateFunction (/srv/project/app.ts:42:5)";
    await expect(
      traceSpan("assertloom.export-test", "llm", { model }, () => {
        updateLlmSpan(model, { inputTokens: 12, outputTokens: 3 });
        throw error;
      }),
    ).rejects.toBe(error);
  } finally {
    await shutdownTracing();
    receiver.close();
    vi.unstubAllEnvs();
  }

  // OTLP protobuf contains UTF-8 strings verbatim. Check the wire data after SDK processing.
  const payload = Buffer.concat(batches);
  expect(payload.includes("assertloom.export-test")).toBe(true);
  expect(payload.includes("redacted/redacted")).toBe(true);
  for (const detail of ["exception.stacktrace", "exception.message", "Sensitive provider response", "cart.ts", "privateFunction", "local-model.gguf", "captureSourceLocation"]) {
    expect(payload.includes(detail), `exported ${detail}`).toBe(false);
  }
}, 30_000);
