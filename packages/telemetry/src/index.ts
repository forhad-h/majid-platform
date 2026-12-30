/**
 * Ibn Majid's telemetry, on the shared pieces: settings, spans and lazy metrics
 * from `bayt-al-hikma/telemetry`, the SDK from `bayt-al-hikma/telemetry-node`,
 * and the shared Collector + OpenObserve stack (`make obs-up`). Services export
 * OTLP only when OTEL_EXPORTER_OTLP_ENDPOINT (or OTEL_TRACES_EXPORTER) is set;
 * otherwise every call here is a no-op.
 */
import { SpanKind, SpanStatusCode, context, trace, type Context, type Span } from "@opentelemetry/api";
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest, FastifyServerOptions } from "fastify";
import { extractTraceContext, getTracer, injectTraceContext, lazyHistogram, telemetrySettingsFromEnv } from "bayt-al-hikma/telemetry";
import { OtlpLogStream, startTelemetry, type RunningTelemetry, type StartTelemetryOptions } from "bayt-al-hikma/telemetry-node";
import { pino, type Logger } from "pino";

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

const shipping = new Set<OtlpLogStream>();

/**
 * A service's logger: pino JSON on stdout as before, and with an OTLP endpoint
 * (`OTEL_EXPORTER_OTLP_ENDPOINT`) the same lines to the Collector as OTLP logs
 * (bayt-al-hikma's OtlpLogStream), as `majid-<name>`, so alerts can watch them.
 * Each line carries the active span's trace and span ids.
 */
export function serviceLogger(name: string, env: NodeJS.ProcessEnv = process.env): Logger {
  const level = env.LOG_LEVEL ?? "info";
  const mixin = () => {
    const sc = trace.getActiveSpan()?.spanContext();
    return sc && sc.traceId !== "00000000000000000000000000000000" ? { trace_id: sc.traceId, span_id: sc.spanId } : {};
  };
  const settings = telemetrySettingsFromEnv(env, { serviceName: `majid-${name}`, namespace: NAMESPACE, environment: env.NODE_ENV ?? "development" });
  if (settings.exporter !== "otlp") return pino({ name, level, mixin });
  const otlp = new OtlpLogStream(settings);
  shipping.add(otlp);
  return pino({ name, level, mixin }, pino.multistream([{ stream: process.stdout, level: level as pino.Level }, { stream: otlp, level: level as pino.Level }]));
}

/** Fastify's logger options for a level config or a logger from `serviceLogger`. */
export function fastifyLogging(logger: FastifyServerOptions["logger"] | FastifyBaseLogger | undefined): Pick<FastifyServerOptions, "logger" | "loggerInstance"> {
  if (logger && typeof logger === "object" && typeof (logger as FastifyBaseLogger).child === "function") return { loggerInstance: logger as FastifyBaseLogger };
  return { logger: (logger as FastifyServerOptions["logger"]) ?? false };
}

/** Sends the log lines still waiting for the Collector; call before exiting. */
export async function flushLogs(): Promise<void> {
  await Promise.allSettled([...shipping].map((s) => s.flush()));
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
