import { describe, expect, it } from "vitest";
import { alertLine, ringFromClicks, type Alert } from "./geofences.ts";

describe("geofence drawing", () => {
  it("needs three distinct points and closes the ring", () => {
    expect(ringFromClicks([])).toBeNull();
    expect(ringFromClicks([[8, 47], [8.1, 47]])).toBeNull();
    expect(ringFromClicks([[8, 47], [8, 47], [8.1, 47]])).toBeNull(); // a double click adds the same point twice
    expect(ringFromClicks([[8, 47], [8.1, 47], [8.1, 47.1234567]])).toEqual([[8, 47], [8.1, 47], [8.1, 47.123457], [8, 47]]);
  });

  it("describes an alert with its age", () => {
    const a = { message: "SWR123 entered Zurich", event_ts: "2026-12-23T10:00:00Z" } as Alert;
    expect(alertLine(a, Date.parse("2026-12-23T10:00:42Z"))).toBe("SWR123 entered Zurich · 42 s ago");
    expect(alertLine(a, Date.parse("2026-12-23T10:05:00Z"))).toBe("SWR123 entered Zurich · 5 min ago");
  });
});
