/**
 * Runs the three local regions (plan 16) for the failover demo and the chaos suite
 * (plan 17): prepares each region's database, topics and schema, registers a
 * device everywhere, starts and stops each region's gateway and writer as host
 * processes, stops and starts its broker, and watches what lands where.
 *
 * The brokers come from infra/compose/docker-compose.regions.yml (`make regions-up`).
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { decodeTelemetryMessage } from "@majid/contracts";
import { createPool, migrate, type Pool } from "@majid/db";
import { createKafka, ensureTopics, registerTelemetrySchema, schemaRegistryFromEnv, telemetryTopics, topicLayout, type Consumer } from "@majid/kafka";
import { importSigningKey } from "bayt-al-hikma/signing";
import { sourceRegionOf } from "bayt-al-hikma/failover";
import { PgDeviceRegistry } from "../../services/ingest-gateway/src/devices.ts";
import { PG_PORT, PORTS, REGIONS, regionEnv, type Region } from "./topology.ts";

const ROOT = resolve(import.meta.dirname, "../..");
export const COMPOSE_FILE = join(ROOT, "infra/compose/docker-compose.regions.yml");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Service = "gateway" | "writer";
const ENTRY: Record<Service, string> = {
  gateway: "services/ingest-gateway/src/main.ts",
  writer: "services/telemetry-writer/src/main.ts",
};

export interface DeviceFiles {
  deviceId: string;
  source: string;
  tls: { ca: Buffer; cert: Buffer; key: Buffer };
  signingKey: Awaited<ReturnType<typeof importSigningKey>>;
}

export function compose(...args: string[]): void {
  execFileSync("docker", ["compose", "-f", COMPOSE_FILE, ...args], { stdio: "pipe" });
}

/** Waits for `check` to return true, polling every `everyMs`, or throws after `timeoutMs`. */
export async function waitFor(what: string, check: () => Promise<boolean> | boolean, timeoutMs = 60_000, everyMs = 250): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await check()) return;
    } catch {
      // not yet
    }
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(everyMs);
  }
}

export class RegionStack {
  readonly pki: string;
  private readonly logs: string;
  private readonly procs = new Map<string, ChildProcess>();
  private readonly pools = new Map<Region, Pool>();

  constructor(
    readonly workDir: string,
    private readonly log: (msg: string) => void = (m) => console.log(m),
  ) {
    this.pki = join(workDir, "pki");
    this.logs = join(workDir, "logs");
    mkdirSync(this.logs, { recursive: true });
  }

  /** Each region's database (migrated), topics (with the other regions' copies) and schema. */
  async prepare(): Promise<void> {
    if (!existsSync(join(this.pki, "device-ca.crt"))) execFileSync("bash", ["scripts/dev-pki.sh", "init", this.pki], { cwd: ROOT, stdio: "ignore" });
    const admin = createPool(`postgres://majid:majid@localhost:${PG_PORT}/majid`, 1);
    try {
      for (const r of REGIONS) {
        const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [`majid_${r}`]);
        if (exists.rowCount === 0) await admin.query(`CREATE DATABASE majid_${r}`);
      }
    } finally {
      await admin.end();
    }
    for (const r of REGIONS) {
      const env = regionEnv(r);
      await migrate(this.db(r));
      const kafka = createKafka(`regions-setup-${r}`, { brokers: [env.KAFKA_BROKERS!] });
      await ensureTopics(kafka, topicLayout(env));
      await registerTelemetrySchema(schemaRegistryFromEnv(env));
      this.log(`region ${r}: database, topics (${telemetryTopics(env).join(", ")}) and schema ready`);
    }
  }

  db(region: Region): Pool {
    let p = this.pools.get(region);
    if (!p) {
      p = createPool(regionEnv(region).DATABASE_URL, 3);
      p.on("error", () => {});
      this.pools.set(region, p);
    }
    return p;
  }

  /** Makes a device certificate and signing key, and registers the device in every region. */
  async device(deviceId: string, source: string): Promise<DeviceFiles> {
    if (!existsSync(join(this.pki, "devices", `${deviceId}.crt`))) execFileSync("bash", ["scripts/dev-pki.sh", "device", deviceId, this.pki], { cwd: ROOT, stdio: "ignore" });
    const publicKey = readFileSync(join(this.pki, "devices", `${deviceId}.ed25519.pub`), "utf8");
    for (const r of REGIONS) {
      await new PgDeviceRegistry(this.db(r), 0, Date.now, "regions-harness").upsert({
        device_id: deviceId,
        source,
        external_id: deviceId,
        asset_type: "vehicle",
        cert_fingerprint: null,
        rate_limit_rps: null,
        public_key: publicKey,
      });
    }
    return {
      deviceId,
      source,
      tls: {
        ca: readFileSync(join(this.pki, "device-ca.crt")),
        cert: readFileSync(join(this.pki, "devices", `${deviceId}.crt`)),
        key: readFileSync(join(this.pki, "devices", `${deviceId}.key`)),
      },
      signingKey: await importSigningKey(readFileSync(join(this.pki, "devices", `${deviceId}.ed25519`), "utf8")),
    };
  }

  gatewayUrl(region: Region): string {
    return `https://localhost:${PORTS[region].gateway}/v1/telemetry`;
  }

  /** `a=https://...,b=...,c=...`: region a preferred. */
  gatewayUrls(order: readonly Region[] = REGIONS): string {
    return order.map((r) => `${r}=${this.gatewayUrl(r)}`).join(",");
  }

  start(region: Region, service: Service): void {
    const key = `${region}-${service}`;
    if (this.procs.has(key)) return;
    const out = createWriteStream(join(this.logs, `${key}.log`), { flags: "a" });
    const child = spawn(process.execPath, ["--import", "tsx", ENTRY[service]], {
      cwd: ROOT,
      env: {
        ...process.env,
        ...regionEnv(region, {
          GATEWAY_PORT: String(PORTS[region].gateway),
          GATEWAY_TLS: "mtls",
          GATEWAY_TLS_DIR: this.pki,
          GATEWAY_PROBE_MS: "1000",
          WRITER_GROUP_ID: `majid-writer-${region}`,
          LOG_LEVEL: "warn",
          TELEMETRY_ENCODING: "protobuf",
        }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.pipe(out);
    child.stderr!.pipe(out);
    child.once("exit", () => this.procs.delete(key));
    this.procs.set(key, child);
  }

  /** Stops a service; SIGKILL by default, as a crash or a lost machine would. */
  async stop(region: Region, service: Service, signal: NodeJS.Signals = "SIGKILL"): Promise<void> {
    const child = this.procs.get(`${region}-${service}`);
    if (!child) return;
    const gone = new Promise((r) => child.once("exit", r));
    child.kill(signal);
    await gone;
  }

  async startRegion(region: Region): Promise<void> {
    this.start(region, "writer");
    this.start(region, "gateway");
    await this.waitGatewayReady(region);
  }

  /** Answers /readyz 200 (its broker answers too). Uses the device CA's client certificate. */
  async waitGatewayReady(region: Region, device?: DeviceFiles, timeoutMs = 60_000): Promise<void> {
    const tls = device?.tls ?? this.anyDeviceTls();
    await waitFor(`gateway ${region} ready`, () => httpsStatus(`https://localhost:${PORTS[region].gateway}/readyz`, tls).then((s) => s === 200), timeoutMs, 300);
  }

  private anyDeviceTls(): DeviceFiles["tls"] {
    const dir = join(this.pki, "devices");
    const crt = execFileSync("ls", [dir], { encoding: "utf8" })
      .split("\n")
      .find((f) => f.endsWith(".crt"));
    if (!crt) throw new Error("register a device first");
    const id = crt.slice(0, -4);
    return { ca: readFileSync(join(this.pki, "device-ca.crt")), cert: readFileSync(join(dir, `${id}.crt`)), key: readFileSync(join(dir, `${id}.key`)) };
  }

  /** A whole region goes away at once: its broker and MirrorMaker 2 are killed, its services SIGKILLed. */
  async killRegion(region: Region): Promise<void> {
    compose("kill", `redpanda-${region}`, `mm2-${region}`);
    await Promise.all([this.stop(region, "gateway"), this.stop(region, "writer")]);
  }

  /** Brings a killed region back: broker and MirrorMaker 2, then its services. */
  async restoreRegion(region: Region): Promise<void> {
    compose("start", `redpanda-${region}`);
    await waitFor(`broker ${region} healthy`, () => containerHealthy(`redpanda-${region}`), 90_000, 500);
    compose("start", `mm2-${region}`);
    await this.startRegion(region);
  }

  /** Fixes stored in a region's database for one source. */
  async stored(region: Region, source: string): Promise<number> {
    const r = await this.db(region).query<{ n: string }>("SELECT count(*) AS n FROM telemetry WHERE source = $1", [source]);
    return Number(r.rows[0]!.n);
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.procs.keys()].map((k) => this.stop(k.slice(0, 1) as Region, k.slice(2) as Service, "SIGTERM")));
    await Promise.all([...this.pools.values()].map((p) => p.end().catch(() => {})));
  }
}

export function containerHealthy(service: string): boolean {
  const id = execFileSync("docker", ["compose", "-f", COMPOSE_FILE, "ps", "-q", service], { encoding: "utf8" }).trim();
  if (!id) return false;
  return execFileSync("docker", ["inspect", "-f", "{{.State.Health.Status}}", id], { encoding: "utf8" }).trim() === "healthy";
}

async function httpsStatus(url: string, tls: DeviceFiles["tls"]): Promise<number> {
  const { request } = await import("node:https");
  return new Promise((resolve, reject) => {
    const req = request(url, { ...tls, method: "GET", timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

/** When an event was first seen on a topic of a region, and how old the record was by then. */
export interface Sighting {
  region: Region;
  /** The region whose gateway published it. */
  from: string;
  seenAt: number;
  /** The record's timestamp: when the publishing gateway produced it. */
  producedAt: number;
}

/**
 * Watches every telemetry topic (local and copies) in some regions and remembers
 * when each event of one source first showed up there.
 */
export class Observer {
  readonly seen = new Map<string, Sighting[]>();
  private readonly consumers: Consumer[] = [];

  constructor(
    private readonly regions: readonly Region[],
    private readonly source: string,
  ) {}

  async start(): Promise<void> {
    const run = Date.now().toString(36);
    for (const region of this.regions) {
      const env = regionEnv(region);
      const kafka = createKafka(`regions-observer-${region}`, { brokers: [env.KAFKA_BROKERS!], retry: { retries: 20, initialRetryTime: 300 } });
      const consumer = kafka.consumer({ groupId: `regions-observer-${region}-${run}`, allowAutoTopicCreation: false });
      await consumer.connect();
      await consumer.subscribe({ topics: telemetryTopics(env), fromBeginning: false });
      const joined = new Promise<void>((r) => consumer.on(consumer.events.GROUP_JOIN, () => r()));
      await consumer.run({
        eachMessage: async ({ topic, message }) => {
          const d = decodeTelemetryMessage(message.value);
          if (!d.ok || d.event.source !== this.source) return;
          const list = this.seen.get(d.event.event_id) ?? [];
          if (list.some((s) => s.region === region)) return;
          list.push({ region, from: sourceRegionOf(topic, "telemetry.raw", region), seenAt: Date.now(), producedAt: Number(message.timestamp) });
          this.seen.set(d.event.event_id, list);
        },
      });
      await joined;
      this.consumers.push(consumer);
    }
  }

  /** Events from one publishing region that `region` has seen by `at`. */
  seenIn(region: Region, at = Date.now()): Set<string> {
    const ids = new Set<string>();
    for (const [id, list] of this.seen) if (list.some((s) => s.region === region && s.seenAt <= at)) ids.add(id);
    return ids;
  }

  /** Copy delay (seen in another region minus produced) for records from another region. */
  copyLagsMs(): number[] {
    const lags: number[] = [];
    for (const list of this.seen.values()) for (const s of list) if (s.from !== s.region) lags.push(s.seenAt - s.producedAt);
    return lags.sort((x, y) => x - y);
  }

  async stop(): Promise<void> {
    await Promise.all(this.consumers.map((c) => c.disconnect().catch(() => {})));
  }
}

export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}
