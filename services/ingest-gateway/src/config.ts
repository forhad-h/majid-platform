export interface GatewayConfig {
  port: number;
  /** A plain HTTP port serving only /healthz and /readyz (for Route 53's health checks), or null. */
  healthPort: number | null;
  idempotency: "redis" | "memory";
  idempotencyTtlSeconds: number;
  /** Requests per second per client; 0 turns limits off (the default without mTLS). */
  rateLimitRps: number;
  /**
   * Files for mTLS; null serves plain HTTP (dev and load tests). They are read
   * again every `reloadSeconds` and a changed, usable set serves the next
   * connections (certificate rotation without a restart).
   */
  tls: { certFile: string; keyFile: string; caFile: string; reloadSeconds: number } | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const idempotency = (env.GATEWAY_IDEMPOTENCY ?? "redis") as GatewayConfig["idempotency"];
  if (idempotency !== "redis" && idempotency !== "memory") throw new Error(`GATEWAY_IDEMPOTENCY must be redis or memory, got ${idempotency}`);
  const tlsMode = env.GATEWAY_TLS ?? "off";
  if (tlsMode !== "off" && tlsMode !== "mtls") throw new Error(`GATEWAY_TLS must be off or mtls, got ${tlsMode}`);
  const dir = env.GATEWAY_TLS_DIR ?? ".tmp/pki";
  // Per device with mTLS; without it every client shares one address in dev and load tests.
  const rateLimitRps = Number(env.GATEWAY_RATE_LIMIT_RPS ?? (tlsMode === "mtls" ? 50 : 0));
  if (!Number.isInteger(rateLimitRps) || rateLimitRps < 0) throw new Error(`GATEWAY_RATE_LIMIT_RPS must be a whole number, got ${env.GATEWAY_RATE_LIMIT_RPS}`);
  const port = Number(env.GATEWAY_PORT ?? 8080);
  const healthPort = env.GATEWAY_HEALTH_PORT ? Number(env.GATEWAY_HEALTH_PORT) : null;
  const reloadSeconds = Number(env.GATEWAY_TLS_RELOAD_SECONDS ?? 10);
  if (!Number.isInteger(reloadSeconds) || reloadSeconds < 1)
    throw new Error(`GATEWAY_TLS_RELOAD_SECONDS must be a whole number of seconds, 1 or more, got ${env.GATEWAY_TLS_RELOAD_SECONDS}`);
  if (healthPort !== null && (!Number.isInteger(healthPort) || healthPort <= 0 || healthPort > 65535 || healthPort === port))
    throw new Error(`GATEWAY_HEALTH_PORT must be a port other than GATEWAY_PORT, got ${env.GATEWAY_HEALTH_PORT}`);
  return {
    port,
    healthPort,
    idempotency,
    idempotencyTtlSeconds: Number(env.GATEWAY_IDEMPOTENCY_TTL_SECONDS ?? 86_400),
    rateLimitRps,
    tls:
      tlsMode === "mtls"
        ? {
            certFile: env.GATEWAY_TLS_CERT ?? `${dir}/gateway.crt`,
            keyFile: env.GATEWAY_TLS_KEY ?? `${dir}/gateway.key`,
            caFile: env.GATEWAY_TLS_CA ?? `${dir}/device-ca.crt`,
            reloadSeconds,
          }
        : null,
  };
}
