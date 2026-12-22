/**
 * A simulated delivery fleet on a street grid. Each vehicle drives along the
 * edges of a grid of blocks (rotated, so streets don't all run north-south),
 * mostly straight on, sometimes turning at a junction, never past the edge of
 * the town, with its own cruising speed and a slowdown before each junction.
 * Deterministic for a given seed, so tests and demos repeat.
 */

export interface FleetOptions {
  size: number;
  center: { lat: number; lon: number };
  /** Blocks per side of the grid (default 40). */
  blocks?: number;
  /** Length of one block in metres (default 200). */
  blockM?: number;
  /** Grid rotation, degrees clockwise from north (default 17). */
  rotationDeg?: number;
  /** Vehicle id prefix (default `van`); ids look like `van-0001`. */
  prefix?: string;
  seed?: number;
}

export interface VehicleFix {
  id: string;
  ts: string;
  lat: number;
  lon: number;
  speed_mps: number;
  heading_deg: number;
  battery_pct: number;
}

interface Node {
  i: number;
  j: number;
}

interface Vehicle {
  id: string;
  from: Node;
  to: Node;
  /** Metres travelled along the current edge. */
  along: number;
  cruiseMps: number;
  speedMps: number;
  battery: number;
}

const DIRS: readonly Node[] = [
  { i: 0, j: 1 },
  { i: 1, j: 0 },
  { i: 0, j: -1 },
  { i: -1, j: 0 },
];

const EARTH_M_PER_DEG = 111_320;

/** mulberry32: small, fast, seedable. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const same = (a: Node, b: Node) => a.i === b.i && a.j === b.j;
const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;

export class Fleet {
  readonly vehicles: Vehicle[] = [];
  private readonly blocks: number;
  private readonly blockM: number;
  private readonly rot: number;
  private readonly random: () => number;

  constructor(private readonly opts: FleetOptions) {
    if (!Number.isInteger(opts.size) || opts.size < 1) throw new Error("fleet size must be a positive integer");
    this.blocks = opts.blocks ?? 40;
    this.blockM = opts.blockM ?? 200;
    if (!Number.isInteger(this.blocks) || this.blocks < 1) throw new Error("blocks must be a positive integer");
    if (!(this.blockM > 0)) throw new Error("block length must be positive");
    this.rot = ((opts.rotationDeg ?? 17) * Math.PI) / 180;
    this.random = rng(opts.seed ?? 1);
    const prefix = opts.prefix ?? "van";
    const width = Math.max(4, String(opts.size).length);
    for (let n = 1; n <= opts.size; n++) {
      const from = { i: this.randInt(this.blocks + 1), j: this.randInt(this.blocks + 1) };
      const cruiseMps = 7 + this.random() * 9; // about 25 to 58 km/h
      this.vehicles.push({
        id: `${prefix}-${String(n).padStart(width, "0")}`,
        from,
        to: this.nextNode(from, null),
        along: this.random() * this.blockM,
        cruiseMps,
        speedMps: cruiseMps,
        battery: 60 + this.random() * 40,
      });
    }
  }

  private randInt(n: number): number {
    return Math.floor(this.random() * n);
  }

  private inside(n: Node): boolean {
    return n.i >= 0 && n.j >= 0 && n.i <= this.blocks && n.j <= this.blocks;
  }

  /** The next junction: straight on 60%, otherwise a turn; a U-turn only at a dead end. */
  private nextNode(at: Node, cameFrom: Node | null): Node {
    const options = DIRS.map((d) => ({ i: at.i + d.i, j: at.j + d.j })).filter((n) => this.inside(n));
    const forward = cameFrom ? options.filter((n) => !same(n, cameFrom)) : options;
    if (forward.length === 0) return cameFrom!;
    if (!cameFrom) return forward[this.randInt(forward.length)]!;
    const straight = { i: 2 * at.i - cameFrom.i, j: 2 * at.j - cameFrom.j };
    const s = forward.find((n) => same(n, straight));
    const turns = forward.filter((n) => !same(n, straight));
    if (s && (turns.length === 0 || this.random() < 0.6)) return s;
    return turns[this.randInt(turns.length)]!;
  }

  /** Moves every vehicle forward by `dtSeconds`. */
  step(dtSeconds: number): void {
    for (const v of this.vehicles) {
      // Slow towards a junction, speed back up after it.
      const target = this.blockM - v.along < 30 ? v.cruiseMps * 0.45 : v.cruiseMps;
      v.speedMps = Math.max(1, v.speedMps + Math.max(-3, Math.min(2, target - v.speedMps)) * Math.min(1, dtSeconds));
      let remaining = dtSeconds;
      while (remaining > 0) {
        const left = this.blockM - v.along;
        const travel = v.speedMps * remaining;
        if (travel < left) {
          v.along += travel;
          break;
        }
        remaining -= left / v.speedMps;
        const at = v.to;
        v.to = this.nextNode(at, v.from);
        v.from = at;
        v.along = 0;
      }
      v.battery = Math.max(5, v.battery - 0.0005 * dtSeconds);
    }
  }

  /** Every vehicle's current fix, stamped `now`. */
  fixes(now: Date): VehicleFix[] {
    const { lat: lat0, lon: lon0 } = this.opts.center;
    const mPerDegLon = EARTH_M_PER_DEG * Math.cos((lat0 * Math.PI) / 180);
    const ts = now.toISOString();
    const cos = Math.cos(this.rot);
    const sin = Math.sin(this.rot);
    return this.vehicles.map((v) => {
      const f = v.along / this.blockM;
      // Grid metres east and north of the centre, then rotated clockwise.
      const gx = (v.from.i + (v.to.i - v.from.i) * f - this.blocks / 2) * this.blockM;
      const gy = (v.from.j + (v.to.j - v.from.j) * f - this.blocks / 2) * this.blockM;
      const x = gx * cos + gy * sin;
      const y = -gx * sin + gy * cos;
      const gridHeading = Math.atan2(v.to.i - v.from.i, v.to.j - v.from.j);
      const heading = ((((gridHeading + this.rot) * 180) / Math.PI) % 360 + 360) % 360;
      return {
        id: v.id,
        ts,
        lat: round(lat0 + y / EARTH_M_PER_DEG, 6),
        lon: round(lon0 + x / mPerDegLon, 6),
        speed_mps: round(v.speedMps, 2),
        heading_deg: round(heading, 1) % 360,
        battery_pct: round(v.battery, 1),
      };
    });
  }
}

/** The MQTT topic and JSON payload for one fix, as a vehicle would publish it. */
export function fixMessage(fix: VehicleFix): { topic: string; payload: string } {
  const { id, ...body } = fix;
  return { topic: `fleet/${id}/telemetry`, payload: JSON.stringify(body) };
}
