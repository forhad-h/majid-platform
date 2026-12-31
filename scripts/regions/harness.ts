/**
 * Runs the three local regions (plan 16) for the failover demo and the chaos suite
 * (plan 17): prepares each region's database, topics and schema, registers a
 * device everywhere, starts and stops each region's gateway and writer as host
 * processes, stops and starts its broker, and watches what lands where.
 *
 * The brokers come from infra/compose/docker-compose.regions.yml (`make regions-up`).
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { decodeTelemetryMessage } from "@majid/contracts";
import { createPool, migrate, type Pool } from "@majid/db";
import {
  createKafka,
  ensureTopics,
  registerTelemetrySchema,
  schemaRegistryFromEnv,
  schemaRegistriesFromEnv,
  telemetryTopics,
  topicLayout,
  type Consumer,
} from "@majid/kafka";
import { importSigningKey } from "bayt-al-hikma/signing";
import { sourceRegionOf } from "bayt-al-hikma/failover";
import { PgDeviceRegistry, type Device } from "@majid/devices";
import { PgGeofenceStore } from "@majid/geofences";
import { PgEdgeSync, type AssetStateDoc, type StateEdit } from "@majid/edge-sync";
import { EdgeAgent } from "../../services/edge-agent/src/agent.ts";
import { FixBuffer } from "../../services/edge-agent/src/buffer.ts";
import { failoverSender, gatewayPool } from "../../services/edge-agent/src/transport.ts";
import { Uploader, type SendBatch } from "../../services/edge-agent/src/uploader.ts";
import { PG_PORT, PORTS, REGIONS, regionEnv, type Region } from "./topology.ts";

const ROOT = resolve(import.meta.dirname, "../..");
export const COMPOSE_FILE = join(ROOT, "infra/compose/docker-compose.regions.yml");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type Service = "gateway" | "writer" | "relay" | "mirror";
const ENTRY: Record<Service, string> = {
  gateway: "services/ingest-gateway/src/main.ts",
  writer: "services/telemetry-writer/src/main.ts",
  // The outbox relay publishes this region's vehicle state changes; the state
  // mirror merges the other regions' copies (plan 16, vehicle state).
  relay: "services/outbox-relay/src/main.ts",
  mirror: "services/state-mirror/src/main.ts",
};
const SERVICES = Object.keys(ENTRY) as Service[];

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
  private readonly stopping = new Set<string>();
  /** Regions killed on purpose: their MirrorMaker 2 is not restarted while down. */
  private readonly down = new Set<Region>();
  private supervisor: ReturnType<typeof setInterval> | undefined;
  /** Services that exited on their own and were started again, as Kubernetes would. */
  readonly restarts: { service: string; at: number; code: number | null }[] = [];
  private readonly pools = new Map<Region, Pool>();

  constructor(
    readonly workDir: string,
    private readonly log: (msg: string) => void = (m) => console.log(m),
  ) {
    this.pki = join(workDir, "pki");
    this.logs = join(workDir, "logs");
    mkdirSync(this.logs, { recursive: true });
    // If the script dies, take the services with it, so none is left holding a port.
    process.once("exit", () => {
      for (const [key, child] of this.procs) {
        this.stopping.add(key);
        child.kill("SIGKILL");
      }
    });
  }

  /** Each region's database (migrated), topics (with the other regions' copies) and schema. */
  async prepare(): Promise<void> {
    if (!existsSync(join(this.pki, "device-ca.crt"))) execFileSync("bash", ["scripts/dev-pki.sh", "init", this.pki], { cwd: ROOT, stdio: "ignore" });
    // A certificate (never registered) to ask the gateways' /readyz with.
    if (!existsSync(join(this.pki, "devices", "readiness-probe.crt")))
      execFileSync("bash", ["scripts/dev-pki.sh", "device", "readiness-probe", this.pki], { cwd: ROOT, stdio: "ignore" });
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
      // Region a first: b and c register at a's registry (the first in the order) and copy its ids.
      await registerTelemetrySchema(schemaRegistryFromEnv(env), schemaRegistriesFromEnv(env));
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
          STATE_MIRROR_GROUP_ID: `majid-state-mirror-${region}`,
          SCHEMA_COPY_INTERVAL_MS: "2000",
          OUTBOX_TRANSACTIONAL_ID: `majid-outbox-relay-${region}`,
          LOG_LEVEL: "warn",
          KAFKA_LOG_LEVEL: process.env.KAFKA_LOG_LEVEL ?? "warn",
          TELEMETRY_ENCODING: "protobuf",
        }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.pipe(out);
    child.stderr!.pipe(out);
    child.once("exit", (code) => {
      this.procs.delete(key);
      if (this.stopping.delete(key)) return;
      // Exited on its own (a crash): restart it, as Kubernetes would.
      this.restarts.push({ service: key, at: Date.now(), code });
      this.log(`${key} exited (${code}), restarting it`);
      setTimeout(() => this.start(region, service), 1000);
    });
    this.procs.set(key, child);
  }

  /** Stops a service; SIGKILL by default, as a crash or a lost machine would. */
  async stop(region: Region, service: Service, signal: NodeJS.Signals = "SIGKILL"): Promise<void> {
    const child = this.procs.get(`${region}-${service}`);
    if (!child) return;
    this.stopping.add(`${region}-${service}`);
    const gone = new Promise((r) => child.once("exit", r));
    child.kill(signal);
    await gone;
  }

  async startRegion(region: Region): Promise<void> {
    this.start(region, "writer");
    this.start(region, "relay");
    this.start(region, "mirror");
    this.start(region, "gateway");
    await this.waitGatewayReady(region);
  }

  /** Restarts one service (as a new pod would start), e.g. to start a gateway while another region is down. */
  async restart(region: Region, service: Service): Promise<void> {
    await this.stop(region, service);
    this.start(region, service);
  }

  /** The id each region's registry gives a subject's latest version (null where it has none or can't be reached). */
  async schemaIds(subject: string): Promise<Record<Region, number | null>> {
    const out = {} as Record<Region, number | null>;
    for (const r of REGIONS) out[r] = await schemaRegistryFromEnv(regionEnv(r)).getVersion(subject).then((v) => v.id, () => null);
    return out;
  }

  /** Answers /readyz 200 (its broker answers too). Uses the device CA's client certificate. */
  async waitGatewayReady(region: Region, device?: DeviceFiles, timeoutMs = 60_000): Promise<void> {
    const tls = device?.tls ?? this.probeTls();
    await waitFor(`gateway ${region} ready`, () => httpsStatus(`https://localhost:${PORTS[region].gateway}/readyz`, tls).then((s) => s === 200), timeoutMs, 300);
  }

  private probeTls(): DeviceFiles["tls"] {
    const dir = join(this.pki, "devices");
    return { ca: readFileSync(join(this.pki, "device-ca.crt")), cert: readFileSync(join(dir, "readiness-probe.crt")), key: readFileSync(join(dir, "readiness-probe.key")) };
  }

  /**
   * Restarts a MirrorMaker 2 whose health check fails (no copy into its region
   * moving), as Kubernetes does with its liveness probe in the chart.
   */
  superviseMirrors(everyMs = 5_000): void {
    if (this.supervisor) return;
    let busy = false;
    this.supervisor = setInterval(() => {
      if (busy) return;
      busy = true;
      try {
        for (const r of REGIONS) {
          if (this.down.has(r) || containerHealth(`mm2-${r}`) !== "unhealthy") continue;
          this.restarts.push({ service: `${r}-mirrormaker`, at: Date.now(), code: null });
          this.log(`${r}-mirrormaker unhealthy (no copy moving), restarting it`);
          compose("restart", `mm2-${r}`);
        }
      } catch {
        // a container that is not there right now
      } finally {
        busy = false;
      }
    }, everyMs);
    this.supervisor.unref();
  }

  /** A whole region goes away at once: its broker and MirrorMaker 2 are killed, its services SIGKILLed. */
  async killRegion(region: Region): Promise<void> {
    this.down.add(region);
    compose("kill", `redpanda-${region}`, `mm2-${region}`);
    await Promise.all(SERVICES.map((svc) => this.stop(region, svc)));
  }

  /** Brings a killed region back: broker and MirrorMaker 2, then its services. */
  async restoreRegion(region: Region): Promise<void> {
    compose("start", `redpanda-${region}`);
    await waitFor(`broker ${region} healthy`, () => containerHealthy(`redpanda-${region}`), 90_000, 500);
    compose("start", `mm2-${region}`);
    this.down.delete(region);
    await this.startRegion(region);
  }

  /** Freezes a region's broker: connections hang instead of failing, like a partition between it and its clients. */
  pauseBroker(region: Region): void {
    compose("pause", `redpanda-${region}`);
  }

  unpauseBroker(region: Region): void {
    compose("unpause", `redpanda-${region}`);
  }

  /** Cuts a region off from the others (its broker and MirrorMaker 2 leave `wan`); its clients still reach it. */
  partition(region: Region): void {
    for (const svc of [`redpanda-${region}`, `mm2-${region}`]) execFileSync("docker", ["network", "disconnect", WAN, containerId(svc)], { stdio: "pipe" });
  }

  heal(region: Region): void {
    for (const svc of [`redpanda-${region}`, `mm2-${region}`]) execFileSync("docker", ["network", "connect", "--alias", svc, WAN, containerId(svc)], { stdio: "pipe" });
  }

  /** When each stored fix of one source was taken (epoch ms), to name the missing ones. */
  async storedTimes(region: Region, source: string): Promise<Set<number>> {
    const r = await this.db(region).query<{ ms: string }>("SELECT floor(extract(epoch FROM ts) * 1000) AS ms FROM telemetry WHERE source = $1", [source]);
    return new Set(r.rows.map((x) => Number(x.ms)));
  }

  /** Edits an asset's vehicle state in one region, as a dispatcher's console there would. */
  async editState(region: Region, assetKey: string, edit: StateEdit): Promise<void> {
    await new PgEdgeSync(this.db(region), { region }).edit(assetKey, `regions-demo-${region}`, edit, { actor: `regions-demo@${region}` });
  }

  /** An asset's vehicle state as one region holds it, or null. */
  async vehicleState(region: Region, assetKey: string): Promise<AssetStateDoc | null> {
    return (await new PgEdgeSync(this.db(region)).state(assetKey))?.state ?? null;
  }

  /**
   * Runs a geofence or device change as a service of `region` would make it: the
   * region's name goes into the change's version (read from MAJID_REGION).
   */
  private async inRegion<T>(region: Region, fn: () => Promise<T>): Promise<T> {
    const before = process.env.MAJID_REGION;
    process.env.MAJID_REGION = region;
    try {
      return await fn();
    } finally {
      if (before === undefined) delete process.env.MAJID_REGION;
      else process.env.MAJID_REGION = before;
    }
  }

  /** Draws a geofence in one region, as a dispatcher there would; returns its id. */
  async createGeofence(region: Region, name: string, lon: number, lat: number): Promise<string> {
    const d = 0.01;
    const polygon = { type: "Polygon" as const, coordinates: [[[lon, lat], [lon + d, lat], [lon + d, lat + d], [lon, lat + d], [lon, lat]]] as [number, number][][] };
    return (await this.inRegion(region, () => new PgGeofenceStore(this.db(region)).create({ name, polygon }, { actor: `regions-demo@${region}` }))).id;
  }

  async renameGeofence(region: Region, id: string, name: string): Promise<void> {
    await this.inRegion(region, () => new PgGeofenceStore(this.db(region)).update(id, { name }, { actor: `regions-demo@${region}` }));
  }

  async geofenceName(region: Region, id: string): Promise<string | null> {
    return (await new PgGeofenceStore(this.db(region)).get(id))?.name ?? null;
  }

  /** Registers a device in one region only; the others get it from that region. */
  async registerIn(region: Region, deviceId: string, source: string): Promise<void> {
    await this.inRegion(region, () =>
      new PgDeviceRegistry(this.db(region), 0).upsert({ device_id: deviceId, source, external_id: deviceId, asset_type: "vehicle", cert_fingerprint: null, rate_limit_rps: null }),
    );
  }

  async setDeviceStatus(region: Region, deviceId: string, status: Device["status"]): Promise<void> {
    await this.inRegion(region, () => new PgDeviceRegistry(this.db(region), 0).setStatus(deviceId, status));
  }

  async deviceStatus(region: Region, deviceId: string): Promise<Device["status"] | null> {
    return (await new PgDeviceRegistry(this.db(region), 0).get(deviceId))?.status ?? null;
  }

  /** Fixes stored in a region's database for one source. */
  async stored(region: Region, source: string): Promise<number> {
    const r = await this.db(region).query<{ n: string }>("SELECT count(*) AS n FROM telemetry WHERE source = $1", [source]);
    return Number(r.rows[0]!.n);
  }

  async shutdown(): Promise<void> {
    if (this.supervisor) clearInterval(this.supervisor);
    await Promise.all([...this.procs.keys()].map((k) => this.stop(k.slice(0, 1) as Region, k.slice(2) as Service, "SIGTERM")));
    await Promise.all([...this.pools.values()].map((p) => p.end().catch(() => {})));
  }
}

const WAN = "majid-regions_wan";

export function containerId(service: string): string {
  const id = execFileSync("docker", ["compose", "-f", COMPOSE_FILE, "ps", "-q", service], { encoding: "utf8" }).trim();
  if (!id) throw new Error(`${service} is not running`);
  return id;
}

export function containerHealth(service: string): string {
  const id = execFileSync("docker", ["compose", "-f", COMPOSE_FILE, "ps", "-q", service], { encoding: "utf8" }).trim();
  if (!id) return "missing";
  return execFileSync("docker", ["inspect", "-f", "{{.State.Health.Status}}", id], { encoding: "utf8" }).trim();
}

export function containerHealthy(service: string): boolean {
  return containerHealth(service) === "healthy";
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

export interface Ack {
  region: string;
  at: number;
}

/**
 * One edge agent as services/edge-agent runs it, recording a signed fix every
 * `recordMs` and uploading every `uploadMs` to its regions in the order given.
 * Remembers which region accepted each batch and when.
 */
export class AgentDriver {
  readonly acks: Ack[] = [];
  /** Event id to the acceptance that took it. */
  readonly accepted = new Map<string, Ack>();
  /** A fix's time (epoch ms) to the acceptance that took it. */
  readonly acceptedByTime = new Map<number, Ack>();
  readonly agent: EdgeAgent;
  readonly buffer: FixBuffer;
  readonly regions;
  private readonly uploader: Uploader;
  private running = false;
  private loops: Promise<void>[] = [];

  constructor(
    stack: RegionStack,
    readonly device: DeviceFiles,
    order: readonly Region[],
    opts: { recordMs?: number; uploadMs?: number; onSwitch?: (msg: string) => void } = {},
  ) {
    this.recordMs = opts.recordMs ?? 200;
    this.uploadMs = opts.uploadMs ?? 250;
    const path = join(stack.workDir, `${device.deviceId}.sqlite`);
    rmSync(path, { force: true });
    this.buffer = new FixBuffer(path);
    this.agent = new EdgeAgent({ deviceId: device.deviceId, source: device.source, externalId: device.deviceId, assetType: "vehicle" }, device.signingKey, this.buffer);
    this.regions = gatewayPool({
      urls: stack.gatewayUrls(order),
      tls: device.tls,
      intervalMs: 1000,
      onSwitch: (e) => opts.onSwitch?.(`${device.deviceId}: ${e.reason} ${e.from?.name} -> ${e.to.name} (${e.detail})`),
    });
    const inner = failoverSender(this.regions, device.tls);
    const send: SendBatch = async (events, key) => {
      const r = await inner(events, key);
      if (r.status >= 200 && r.status < 300) {
        const ack = { region: r.region!, at: Date.now() };
        this.acks.push(ack);
        for (const e of events as { event_id: string; ts: string }[]) {
          this.accepted.set(e.event_id, ack);
          this.acceptedByTime.set(Date.parse(e.ts), ack);
        }
      }
      return r;
    };
    this.uploader = new Uploader(this.buffer, send, device.deviceId, 200);
  }

  private readonly recordMs: number;
  private readonly uploadMs: number;

  start(): this {
    this.running = true;
    this.regions.start();
    this.loops = [
      (async () => {
        while (this.running) {
          await this.agent.record(Date.now());
          await sleep(this.recordMs);
        }
      })(),
      (async () => {
        while (this.running) {
          await this.uploader.flush().catch(() => false);
          await sleep(this.uploadMs);
        }
      })(),
    ];
    return this;
  }

  /** The first acceptance after `since`, in a region other than `not` (or any region). */
  firstAck(since: number, filter: (a: Ack) => boolean = () => true): Ack | undefined {
    return this.acks.find((a) => a.at > since && filter(a));
  }

  /** Stops recording, uploads what is left (up to `drainMs`), then stops. */
  async stop(drainMs = 60_000): Promise<void> {
    this.running = false;
    await this.loops[0];
    const deadline = Date.now() + drainMs;
    while (this.buffer.pending() > 0 && Date.now() < deadline) {
      await this.uploader.flush().catch(() => false);
      if (this.buffer.pending() > 0) await sleep(this.uploadMs);
    }
    await this.loops[1];
    this.regions.stop();
  }

  close(): void {
    this.buffer.close();
  }
}

/** Waits until every region stores `expected` fixes of `source`; returns the counts and how long it took. */
export async function converge(stack: RegionStack, source: string, expected: number, timeoutMs = 120_000): Promise<{ stored: Record<string, number>; ms: number; ok: boolean }> {
  const t = Date.now();
  const stored: Record<string, number> = {};
  const ok = await waitFor(
    `every region stores ${expected} fixes of ${source}`,
    async () => {
      for (const r of REGIONS) stored[r] = await stack.stored(r, source);
      return REGIONS.every((r) => stored[r] === expected);
    },
    timeoutMs,
    500,
  ).then(
    () => true,
    () => false,
  );
  for (const r of REGIONS) stored[r] = await stack.stored(r, source);
  return { stored, ms: Date.now() - t, ok };
}

export interface MissingFix {
  /** When the fix was taken. */
  ts: string;
  /** The region whose gateway accepted it, and when (ms after `since`). */
  acceptedBy: string | null;
  acceptedAfterMs: number | null;
}

/**
 * The fixes an agent had accepted that a region doesn't store, with who accepted
 * each and when: a missing fix accepted by a region just before it was killed
 * points at that region's broker; one accepted elsewhere points at the copy.
 */
export async function missingFixes(stack: RegionStack, driver: AgentDriver, since: number): Promise<Record<string, MissingFix[]>> {
  const out: Record<string, MissingFix[]> = {};
  for (const r of REGIONS) {
    const stored = await stack.storedTimes(r, driver.device.source);
    const missing: MissingFix[] = [];
    for (const [ms, ack] of driver.acceptedByTime) {
      if (!stored.has(ms)) missing.push({ ts: new Date(ms).toISOString(), acceptedBy: ack.region, acceptedAfterMs: ack.at - since });
    }
    if (missing.length > 0) out[r] = missing.sort((a, b) => a.ts.localeCompare(b.ts));
  }
  return out;
}
