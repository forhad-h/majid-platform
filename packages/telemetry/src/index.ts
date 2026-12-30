/**
 * Ibn Majid's telemetry, on the shared pieces: settings, spans and lazy metrics
 * from `bayt-al-hikma/telemetry`, the SDK from `bayt-al-hikma/telemetry-node`,
 * and the shared Collector + OpenObserve stack (`make obs-up`). Services export
 * OTLP only when OTEL_EXPORTER_OTLP_ENDPOINT (or OTEL_TRACES_EXPORTER) is set;
 * otherwise every call here is a no-op.
 */
import { SpanKind, SpanStatusCode, context, trace, type Context, type Span } from "@opentelemetry/api";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { extractTraceContext, getTracer, injectTraceContext, lazyHistogram, telemetrySettingsFromEnv } from "bayt-al-hikma/telemetry";
import { startTelemetry, type RunningTelemetry, type StartTelemetryOptions } from "bayt-al-hikma/telemetry-node";

export { extractTraceContext, getTracer, injectTraceContext, lazyCounter, lazyHistogram, withSpan } from "bayt-al-hikma/telemetry";
export type { RunningTelemetry } from "bayt-al-hikma/telemetry-node";
export { SpanKind, SpanStatusCode, context, trace } from "@opentelemetry/api";

export const NAMESPACE = "majid";

/** Starts the SDK for one service. Call first thing in `main`; shut it down on exit. */
export function startServiceTelemetry(
  serviceName: string,
  env: NodeJS.ProcessEnv = process.env,
  options: StartTelemetryOptions = {},
): RunningTelemetry {
  return startTelemetry(
    telemetrySettingsFromEnv(env, { serviceName, namespace: NAMESPACE, environment: env.NODE_ENV ?? "development" }),
    options,
  );
}

/** W3C trace headers for the active span (empty without one), for Kafka messages. */
export function traceHeaders(ctx: Context = context.active()): Record<string, string> {
  const h: Record<string, string> = {};
  injectTraceContext(h, ctx);
  return h;
}

const requestDuration = lazyHistogram("@majid/telemetry", "http.server.request.duration", {
  description: "HTTP request duration",
  unit: "s",
});

const SPAN = Symbol("majidSpan");
type Traced = FastifyRequest & { [SPAN]?: { span: Span; start: number } };

/**
 * A server span per request (continuing an incoming `traceparent`), active for the
 * whole request so spans and Kafka headers made in handlers join it, and the
 * `http.server.request.duration` histogram. Health checks are left out.
 */
export function instrumentFastify(app: FastifyInstance, tracerName: string): void {
  const tracer = getTracer(tracerName);
  app.addHook("onRequest", (req, _reply, done) => {
    if (req.url.startsWith("/healthz") || req.url.startsWith("/readyz")) return done();
    const parent = extractTraceContext(req.headers as Record<string, string | undefined>, context.active());
    const route = req.routeOptions.url ?? "unmatched";
    const span = tracer.startSpan(
      `${req.method} ${route}`,
      { kind: SpanKind.SERVER, attributes: { "http.request.method": req.method, "http.route": route, "url.path": req.url.split("?")[0] } },
      parent,
    );
    (req as Traced)[SPAN] = { span, start: performance.now() };
    // Run the rest of the request inside the span's context.
    context.with(trace.setSpan(parent, span), done);
  });
  app.addHook("onResponse", (req, reply, done) => {
    const t = (req as Traced)[SPAN];
    if (t) {
      const status = reply.statusCode;
      t.span.setAttribute("http.response.status_code", status);
      if (status >= 500) t.span.setStatus({ code: SpanStatusCode.ERROR });
      t.span.end();
      requestDuration.record((performance.now() - t.start) / 1000, {
        "http.request.method": req.method,
        "http.route": req.routeOptions.url ?? "unmatched",
        "http.response.status_code": status,
      });
    }
    done();
  });
}
