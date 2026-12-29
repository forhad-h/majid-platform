import { describe, expect, it } from "vitest";
import { editFrom } from "./assetState.ts";

describe("editFrom", () => {
  const current = { status: "en_route", driver: "D-104", cargo: [], notes: [] };
  it("sends only what changed", () => {
    expect(editFrom(current, { status: "en_route", driver: "D-104", note: "" })).toEqual({});
    expect(editFrom(current, { status: "loading", driver: " D-104 ", note: " dock 4 " })).toEqual({ status: "loading", add_note: "dock 4" });
  });
  it("clears the driver with an empty field, and sets fields on a new asset", () => {
    expect(editFrom(current, { status: "en_route", driver: "", note: "" })).toEqual({ driver: null });
    expect(editFrom(null, { status: "available", driver: "D-7", note: "" })).toEqual({ status: "available", driver: "D-7" });
  });
});
