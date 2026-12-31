import { describe, expect, it } from "vitest";
import type { GeoJsonPolygon } from "bayt-al-hikma/geo";
import { geofenceFields, withGeofenceFields, type Geofence } from "./store.ts";

const g: Pick<Geofence, "name" | "description" | "polygon" | "active" | "rules"> = {
  name: "Depot",
  description: null,
  polygon: { type: "Polygon", coordinates: [[[8, 47], [8.1, 47], [8.1, 47.1], [8, 47]]] } as GeoJsonPolygon,
  active: true,
  rules: { enter: true, exit: true },
};

describe("geofence fields", () => {
  it("flattens each alert rule into a field of its own", () => {
    expect(Object.keys(geofenceFields(g)).sort()).toEqual(["active", "description", "name", "polygon", "rules.enter", "rules.exit"]);
  });

  it("lays some fields over a geofence, rules included, and ignores unknown ones", () => {
    const next = withGeofenceFields(g, { name: "Depot (north)", "rules.exit": false, created_at: "x" });
    expect(next).toEqual({ ...g, name: "Depot (north)", rules: { enter: true, exit: false } });
    expect(withGeofenceFields(g, geofenceFields(g))).toEqual(g);
  });
});
