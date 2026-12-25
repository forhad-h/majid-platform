export interface SimConfig {
  mqttUrl: string;
  /** The simulator's service login (a publisher for every vehicle's topic). */
  username: string;
  password: string;
  size: number;
  center: { lat: number; lon: number };
  blocks: number;
  blockM: number;
  intervalMs: number;
  qos: 0 | 1;
  prefix: string;
  seed: number;
  /** Stop after this many seconds (0 runs until stopped). */
  durationS: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SimConfig {
  const num = (name: string, fallback: number, ok: (n: number) => boolean) => {
    const v = Number(env[name] ?? fallback);
    if (!Number.isFinite(v) || !ok(v)) throw new Error(`${name} is out of range: ${env[name]}`);
    return v;
  };
  // Zurich by default: inside the map's starting view, next to the replayed aircraft.
  const [lat, lon] = (env.FLEET_CENTER ?? "47.3769,8.5417").split(",").map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat!) > 85 || Math.abs(lon!) > 180) {
    throw new Error(`FLEET_CENTER must be "lat,lon", got ${env.FLEET_CENTER}`);
  }
  const qos = num("FLEET_QOS", 1, (n) => n === 0 || n === 1) as 0 | 1;
  return {
    mqttUrl: env.MQTT_URL ?? "mqtt://localhost:1883",
    username: env.MQTT_USERNAME ?? "majid-fleet-sim",
    password: env.MQTT_PASSWORD ?? "majid-sim-dev",
    size: num("FLEET_SIZE", 1000, (n) => Number.isInteger(n) && n >= 1 && n <= 100_000),
    center: { lat: lat!, lon: lon! },
    blocks: num("FLEET_BLOCKS", 40, (n) => Number.isInteger(n) && n >= 1),
    blockM: num("FLEET_BLOCK_M", 200, (n) => n > 0),
    intervalMs: num("FLEET_INTERVAL_MS", 1000, (n) => n >= 50),
    qos,
    prefix: env.FLEET_PREFIX ?? "van",
    seed: num("FLEET_SEED", 1, Number.isInteger),
    durationS: num("FLEET_DURATION_S", 0, (n) => n >= 0),
  };
}
