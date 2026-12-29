import { describe, expect, it } from "vitest";
import { runtimeValue } from "./config.ts";

describe("runtimeValue", () => {
  it("takes a set value and ignores empty or missing ones", () => {
    expect(runtimeValue({ oidcIssuer: " https://sso.example/realms/majid " }, "oidcIssuer")).toBe("https://sso.example/realms/majid");
    expect(runtimeValue({ oidcIssuer: "" }, "oidcIssuer")).toBeUndefined();
    expect(runtimeValue({}, "oidcClientId")).toBeUndefined();
    expect(runtimeValue(undefined, "oidcIssuer")).toBeUndefined();
  });
});
