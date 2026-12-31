import { describe, expect, it } from "vitest";
import { coveringFor } from "bayt-al-hikma/geofence";
import type { GeoJsonPolygon } from "bayt-al-hikma/geo";
import type { TelemetryEvent } from "@majid/contracts";
import { loadConfig } from "./config.ts";
import { RuleEngine, type GeofenceSet } from "./rules.ts";

// A square around Zurich airport, and a smaller one inside it.
const square = (lon: number, lat: number, d: number): GeoJsonPolygon => ({
  type: "Polygon",
  coordinates: [[[lon - d, lat - d], [lon + d, lat - d], [lon + d, lat + d], [lon - d, lat + d], [lon - d, lat - d]]],
});
const airport = square(8.55, 47.46, 0.05);
const apron = square(8.55, 47.46, 0.01);
const set = (rules: Record<string, { enter: boolean; exit: boolean }> = {}): GeofenceSet => ({
  geofences: [
    { id: "airport", polygon: airport, covering: coveringFor(airport) },
    { id: "apron", polygon: apron, covering: coveringFor(apron) },
  ],
  names: new Map([["airport", "Zurich Airport"], ["apron", "Apron"]]),
  rules: new Map(Object.entries(rules)),
});

let t = Date.parse("2026-12-23T10:00:00Z");
const fix = (lat: number, lon: number, o: Partial<TelemetryEvent> = {}): TelemetryEvent => ({
  schema_version: 1,
  event_id: String(t),
  source: "opensky",
  external_id: "4b1815",
  asset_type: "aircraft",
  callsign: "SWR123",
  ts: new Date((t += 5000)).toISOString(),
  lat,
  lon,
  ...o,
});

describe("RuleEngine", () => {
  it("alerts on entering and leaving each geofence, not on the first fix", () => {
    const engine = new RuleEngine(set(), null);
    expect(engine.evaluate(fix(47.3, 8.55))).toEqual([]); // first fix, outside
    expect(engine.evaluate(fix(47.44, 8.55)).map((a) => [a.kind, a.geofence_id, a.message])).toEqual([
      ["geofence_enter", "airport", "SWR123 entered Zurich Airport"],
    ]);
    expect(engine.evaluate(fix(47.46, 8.55)).map((a) => [a.kind, a.geofence_id])).toEqual([["geofence_enter", "apron"]]);
    expect(engine.evaluate(fix(47.461, 8.551))).toEqual([]); // still inside both
    const out = engine.evaluate(fix(47.6, 8.55));
    expect(out.map((a) => [a.kind, a.geofence_id]).sort()).toEqual([["geofence_exit", "airport"], ["geofence_exit", "apron"]]);
    expect(out[0]).toMatchObject({ asset_key: "opensky:4b1815", severity: "info", lat: 47.6, lon: 8.55 });
  });

  it("raises nothing for an asset already inside when first seen", () => {
    const engine = new RuleEngine(set(), null);
    expect(engine.evaluate(fix(47.46, 8.55, { external_id: "inside" }))).toEqual([]);
    expect(engine.evaluate(fix(47.461, 8.55, { external_id: "inside" }))).toEqual([]);
  });

  it("follows each geofence's rules", () => {
    const engine = new RuleEngine(set({ airport: { enter: false, exit: true } }), null);
    engine.evaluate(fix(47.3, 8.55, { external_id: "r" }));
    expect(engine.evaluate(fix(47.44, 8.55, { external_id: "r" }))).toEqual([]);
    expect(engine.evaluate(fix(47.3, 8.55, { external_id: "r" })).map((a) => a.kind)).toEqual(["geofence_exit"]);
  });

  it("ignores fixes older than the last one", () => {
    const engine = new RuleEngine(set(), null);
    const late = fix(47.46, 8.55, { external_id: "o" });
    engine.evaluate(fix(47.3, 8.55, { external_id: "o" }));
    expect(engine.evaluate(late)).toEqual([]);
  });

  it("drops a removed geofence without an exit alert, and picks up a new one", () => {
    const engine = new RuleEngine(set(), null);
    engine.evaluate(fix(47.3, 8.55, { external_id: "g" }));
    engine.evaluate(fix(47.46, 8.55, { external_id: "g" }));
    const zone = square(9, 47.46, 0.05);
    engine.setGeofences({ geofences: [{ id: "zone", polygon: zone, covering: coveringFor(zone) }], names: new Map(), rules: new Map() });
    expect(engine.evaluate(fix(47.3, 8.55, { external_id: "g" }))).toEqual([]);
    expect(engine.evaluate(fix(47.46, 9, { external_id: "g" })).map((a) => a.geofence_id)).toEqual(["zone"]);
  });

  it("alerts once on a sudden stop", () => {
    const engine = new RuleEngine(set(), { fromMps: 10, toMps: 1, withinS: 10 });
    const van = (speed: number) => fix(47.3, 8.4, { external_id: "van-1", asset_type: "vehicle", callsign: null, speed_mps: speed });
    expect(engine.evaluate(van(14))).toEqual([]);
    expect(engine.evaluate(van(12))).toEqual([]);
    const stop = engine.evaluate(van(0.5));
    expect(stop.map((a) => [a.kind, a.severity, a.geofence_id])).toEqual([["sudden_stop", "critical", null]]);
    expect(stop[0]!.message).toBe("opensky:van-1 stopped suddenly (43 to 2 km/h in 5 s)");
    expect(engine.evaluate(van(0))).toEqual([]); // still stopped
    expect(engine.evaluate(van(8))).toEqual([]);
  });

  it("doesn't call a gradual stop sudden", () => {
    const engine = new RuleEngine(set(), { fromMps: 10, toMps: 1, withinS: 10 });
    const v = (speed: number) => fix(47.3, 8.4, { external_id: "slow", speed_mps: speed });
    for (const s of [12, 9, 6, 4, 2, 0.5]) expect(engine.evaluate(v(s))).toEqual([]);
  });

  it("reads its settings", () => {
    expect(loadConfig({}).suddenStop).toEqual({ fromMps: 10, toMps: 1, withinS: 10 });
    expect(loadConfig({ ALERT_SUDDEN_STOP: "false" }).suddenStop).toBeNull();
    expect(() => loadConfig({ ALERT_GEOFENCE_RELOAD_MS: "-1" })).toThrow();
  });
});

describe("RuleEngine state across a restart", () => {
  it("carries on from saved state: an exit after the restart still alerts, and a stop after speed", () => {
    const before = new RuleEngine(set(), { fromMps: 10, toMps: 1, withinS: 30 });
    before.evaluate(fix(47.3, 8.55, { speed_mps: 50 }));
    before.evaluate(fix(47.46, 8.55, { speed_mps: 40 })); // inside both
    const saved = before.snapshot(["opensky:4b1815", "nobody:x"]);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.inside.sort()).toEqual(["airport", "apron"]);

    const fresh = new RuleEngine(set(), { fromMps: 10, toMps: 1, withinS: 30 });
    fresh.restore(JSON.parse(JSON.stringify(saved)));
    const out = fresh.evaluate(fix(47.6, 8.55, { speed_mps: 0 }));
    expect(out.map((a) => a.kind).sort()).toEqual(["geofence_exit", "geofence_exit", "sudden_stop"]);

    // Without the saved state the same fix only sets state.
    expect(new RuleEngine(set(), { fromMps: 10, toMps: 1, withinS: 30 }).evaluate(fix(47.6, 8.55, { speed_mps: 0 }))).toEqual([]);
  });

  it("rewinds a batch that could not be finished, so evaluating it again raises its alerts again", () => {
    const engine = new RuleEngine(set(), null);
    engine.evaluate(fix(47.3, 8.55)); // outside
    const keys = ["opensky:4b1815", "opensky:new"];
    const before = engine.snapshot(keys);
    const enter = fix(47.44, 8.55);
    const newcomer = fix(47.44, 8.55, { external_id: "new" });
    expect(engine.evaluate(enter).map((a) => a.kind)).toEqual(["geofence_enter"]);
    engine.evaluate(newcomer);
    // Storing the alert failed: without the rewind the retry would raise nothing.
    engine.rewind(keys, before);
    expect(engine.evaluate(enter).map((a) => a.alert_id)).toEqual([`geofence_enter:opensky:4b1815:airport:${Date.parse(enter.ts)}`]);
    expect(engine.evaluate(newcomer)).toEqual([]); // forgotten, so a first fix again
    expect(engine.trackedAssets).toBe(2);
  });

  it("keeps newer state it already holds and drops geofences that are gone", () => {
    const engine = new RuleEngine(set(), null);
    engine.evaluate(fix(47.3, 8.55));
    const held = engine.snapshot(["opensky:4b1815"])[0]!;
    engine.restore([{ ...held, ts_ms: held.ts_ms - 60_000, inside: ["airport"] }]);
    expect(engine.snapshot(["opensky:4b1815"])[0]!.inside).toEqual([]);

    const other = new RuleEngine({ ...set(), geofences: set().geofences.filter((g) => g.id === "airport") }, null);
    other.restore([{ ...held, inside: ["airport", "apron"] }]);
    expect(other.snapshot(["opensky:4b1815"])[0]!.inside).toEqual(["airport"]);
  });

  it("alerts on a geofence across the antimeridian, entered from either side", () => {
    // 179°E to 179°W, written the short way round.
    const dateLine: GeoJsonPolygon = { type: "Polygon", coordinates: [[[179, -1], [-179, -1], [-179, 1], [179, 1], [179, -1]]] };
    const engine = new RuleEngine(
      { geofences: [{ id: "dl", polygon: dateLine, covering: coveringFor(dateLine) }], names: new Map([["dl", "Date line"]]), rules: new Map() },
      null,
    );
    const ship = (lon: number) => fix(0, lon, { source: "ais", external_id: "ship-1", callsign: "MV ONE", asset_type: "vessel" });
    expect(engine.evaluate(ship(-178))).toEqual([]); // outside, west of 179°W
    expect(engine.evaluate(ship(-179.5)).map((a) => [a.kind, a.geofence_id])).toEqual([["geofence_enter", "dl"]]);
    expect(engine.evaluate(ship(179.5))).toEqual([]); // still inside, across 180°
    expect(engine.evaluate(ship(178)).map((a) => [a.kind, a.geofence_id])).toEqual([["geofence_exit", "dl"]]);
  });
});
