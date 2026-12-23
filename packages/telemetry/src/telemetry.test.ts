import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { getTracer, instrumentFastify, startServiceTelemetry, traceHeaders, type RunningTelemetry } from "./index.ts";

const spans = new InMemorySpanExporter();
let telemetry: RunningTelemetry;

beforeAll(() => {
  telemetry = startServiceTelemetry("majid-test", { OTEL_TRACES_EXPORTER: "none" }, { spanExporter: spans });
});
afterAll(async () => telemetry.shutdown());

describe("instrumentFastify", () => {
  it("continues the caller's trace and makes the request span active in handlers", async () => {
    const app = Fastify();
    instrumentFastify(app, "test");
    let headersInHandler: Record<string, string> = {};
    app.get("/v1/things/:id", async () => {
      await new Promise((r) => setTimeout(r, 1));
      getTracer("test").startSpan("inner").end();
      headersInHandler = traceHeaders();
      return { ok: true };
    });
    app.get("/healthz", async () => ({ ok: true }));
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const r = await app.inject({ url: "/v1/things/7", headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` } });
    expect(r.statusCode).toBe(200);
    await app.inject({ url: "/healthz" });

    const done = spans.getFinishedSpans();
    const server = done.find((s) => s.name === "GET /v1/things/:id")!;
    const inner = done.find((s) => s.name === "inner")!;
    expect(server.spanContext().traceId).toBe(traceId);
    expect(server.parentSpanContext?.spanId).toBe("00f067aa0ba902b7");
    expect(server.attributes["http.response.status_code"]).toBe(200);
    expect(inner.parentSpanContext?.spanId).toBe(server.spanContext().spanId);
    expect(headersInHandler.traceparent).toContain(traceId);
    expect(done.some((s) => s.name.includes("healthz"))).toBe(false);
    await app.close();
  });

  it("gives no trace headers outside a span", () => {
    expect(traceHeaders()).toEqual({});
  });
});
