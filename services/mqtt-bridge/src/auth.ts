/**
 * Broker sign-in for the fleet (EMQX's HTTP authentication and authorization).
 *
 * - Vehicles connect on the mTLS listener (8883) with a certificate from the device
 *   CA. EMQX makes the certificate's common name the MQTT username and asks here:
 *   the device must be registered and active (the same registry the HTTP gateway
 *   uses), and it may publish only to `fleet/<its external id>/telemetry`.
 * - Platform services (the bridge, the simulator) connect on the internal listener
 *   (1883) with a username and password from MQTT_SERVICE_USERS. The bridge is a
 *   superuser (it subscribes to every vehicle); the simulator may publish to any
 *   vehicle's topic, so a dev fleet needs no certificates.
 * - Anything else is refused: no anonymous clients, no subscriptions for vehicles.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import { certFingerprint, normalizeFingerprint, type DeviceRegistry } from "@majid/devices";
import { vehicleIdFromTopic } from "./payload.ts";

export type ServiceRole = "superuser" | "publisher";

export interface ServiceUser {
  username: string;
  password: string;
  role: ServiceRole;
}

/** `name:password:role,...` with role superuser or publisher. */
export function parseServiceUsers(spec: string): ServiceUser[] {
  return spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item) => {
      const [username, password, role] = item.split(":");
      if (!username || !password || (role !== "superuser" && role !== "publisher")) {
        throw new Error(`MQTT_SERVICE_USERS entries are name:password:superuser|publisher, got ${JSON.stringify(item.replace(/:[^:]*:/, ":***:"))}`);
      }
      return { username, password, role };
    });
}

export interface AuthnRequest {
  username?: string;
  password?: string;
  /** The client certificate's common name; empty on the internal listener. */
  cn?: string;
  clientid?: string;
  /** The client certificate as base64 DER (EMQX's `${cert_pem}`), for a pinned device. */
  cert_pem?: string;
}

export interface AuthzRequest {
  username?: string;
  topic?: string;
  action?: string;
}

export interface AuthnResult {
  result: "allow" | "deny";
  is_superuser: boolean;
}

export interface AuthDecisionLog {
  info(o: object, m?: string): void;
  warn(o: object, m?: string): void;
}

const digest = (s: string) => createHash("sha256").update(s).digest();
const sameSecret = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

export class MqttAuth {
  readonly stats = { allowed: 0, denied: 0, published: 0, refusedTopics: 0 };
  private readonly users: Map<string, ServiceUser>;

  constructor(
    private readonly devices: DeviceRegistry,
    users: readonly ServiceUser[],
    private readonly log?: AuthDecisionLog,
  ) {
    this.users = new Map(users.map((u) => [u.username, u]));
  }

  async authenticate(r: AuthnRequest): Promise<AuthnResult> {
    const deny = (why: string): AuthnResult => {
      this.stats.denied += 1;
      this.log?.warn({ username: r.username, cn: r.cn || undefined, clientid: r.clientid, why }, "mqtt sign-in refused");
      return { result: "deny", is_superuser: false };
    };
    const username = r.username ?? "";
    const cn = r.cn ?? "";
    if (cn) {
      // The mTLS listener: the certificate names the device.
      if (username !== cn) return deny("username is not the certificate's name");
      const device = await this.devices.get(cn);
      if (!device) return deny("unknown device");
      if (device.status !== "active") return deny(`device ${device.status}`);
      if (device.cert_fingerprint) {
        // Pinned: only this exact certificate, not any other the CA signed with the name.
        if (!r.cert_pem) return deny("device is pinned, and the broker sent no certificate to compare");
        let fp: string;
        try {
          fp = certFingerprint(r.cert_pem);
        } catch {
          return deny("could not read the client certificate");
        }
        if (normalizeFingerprint(fp) !== normalizeFingerprint(device.cert_fingerprint)) return deny("certificate does not match the device's pinned fingerprint");
      }
      this.stats.allowed += 1;
      return { result: "allow", is_superuser: false };
    }
    const user = this.users.get(username);
    if (!user || !sameSecret(r.password ?? "", user.password)) return deny("no certificate and no valid service login");
    this.stats.allowed += 1;
    return { result: "allow", is_superuser: user.role === "superuser" };
  }

  async authorize(r: AuthzRequest): Promise<"allow" | "deny"> {
    const username = r.username ?? "";
    const topic = r.topic ?? "";
    const user = this.users.get(username);
    const vehicle = vehicleIdFromTopic(topic);
    let ok = false;
    if (user) {
      ok = user.role === "superuser" || (r.action === "publish" && vehicle !== null);
    } else if (r.action === "publish" && vehicle !== null) {
      const device = await this.devices.get(username);
      ok = device !== null && device.status === "active" && device.external_id === vehicle;
    }
    if (ok) this.stats.published += 1;
    else {
      this.stats.refusedTopics += 1;
      this.log?.warn({ username, topic: topic.slice(0, 200), action: r.action }, "mqtt topic refused");
    }
    return ok ? "allow" : "deny";
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 16_384) throw new Error("body too large");
  }
  const v = body ? (JSON.parse(body) as unknown) : {};
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/**
 * `POST /mqtt/authn` and `POST /mqtt/authz` for EMQX's HTTP backends, and
 * `GET /healthz`. Answers 200 with `{"result": ...}`; a broken request is a deny.
 */
export function startAuthServer(auth: MqttAuth, port: number, host = "0.0.0.0"): Promise<Server> {
  const server = createServer((req, res) => {
    const send = (code: number, body: object) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/healthz") return send(200, { status: "ok" });
    if (req.method !== "POST" || (req.url !== "/mqtt/authn" && req.url !== "/mqtt/authz")) return send(404, { error: "not_found" });
    readJson(req)
      .then(async (b) => {
        if (req.url === "/mqtt/authn") {
          send(
            200,
            await auth.authenticate({ username: str(b.username), password: str(b.password), cn: str(b.cn), clientid: str(b.clientid), cert_pem: str(b.cert_pem) }),
          );
        } else {
          send(200, { result: await auth.authorize({ username: str(b.username), topic: str(b.topic), action: str(b.action) }) });
        }
      })
      .catch(() => send(200, { result: "deny", is_superuser: false }));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
