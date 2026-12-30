import { describe, expect, it, vi } from "vitest";
import type { TelemetryEvent } from "@majid/contracts";
import type { Device } from "@majid/devices";
import { generateSigningKeyPair, importSigningKey, signPositionEvent } from "bayt-al-hikma/signing";
import { MqttBridge } from "./bridge.ts";
import { fleetMessageToEvent } from "./payload.ts";
import { FixVerifier } from "./verify.ts";

const pair = await generateSigningKeyPair();
const signingKey = await importSigningKey(pair.privateKey);
const device = (o: Partial<Device> = {}): Device => ({
  device_id: "van-7",
  source: "fleet-mqtt",
  external_id: "van-7",
  asset_type: "vehicle",
  status: "active",
  cert_fingerprint: null,
  rate_limit_rps: null,
  public_key: pair.publicKey,
  ...o,
});
const fix = (payload: object, vehicle = "van-7"): TelemetryEvent => {
  const r = fleetMessageToEvent(`fleet/${vehicle}/telemetry`, Buffer.from(JSON.stringify(payload)), { source: "fleet-mqtt", receivedAt: new Date("2026-12-30T05:00:00Z") });
  if (!r.ok) throw new Error(r.error);
  return r.event;
};
const registry = (d: Device | null) => ({ forAsset: vi.fn(async () => d) });

describe("FixVerifier", () => {
  it("passes a fix signed as the bridge forms the event, and refuses a changed or unsigned one", async () => {
    const v = new FixVerifier(registry(device()));
    const unsigned = fix({ lat: 47.38, lon: 8.53, ts: "2026-12-30T05:00:01Z" });
    const signed = await signPositionEvent(unsigned, signingKey);
    // The device sends its fix with the signature; the bridge rebuilds the same event.
    const { lat, lon, ts, signature } = signed;
    expect(await v.check(fix({ lat, lon, ts, signature }))).toBeNull();
    expect(await v.check(fix({ lat: 47.39, lon, ts, signature }))).toMatch(/does not verify/);
    expect(await v.check(unsigned)).toMatch(/no signature/);
    expect(v.stats).toMatchObject({ checked: 3, signed: 1, refused: 2 });
  });

  it("refuses a revoked device's fixes and lets unregistered vehicles through", async () => {
    expect(await new FixVerifier(registry(device({ status: "revoked", public_key: null }))).check(fix({ lat: 1, lon: 1 }))).toBe("device van-7 is revoked");
    expect(await new FixVerifier(registry(device({ public_key: null }))).check(fix({ lat: 1, lon: 1 }))).toBeNull();
    expect(await new FixVerifier(registry(null)).check(fix({ lat: 1, lon: 1 }))).toBeNull();
  });

  it("waits out a registry outage, then refuses the fix to the dead-letter topic", async () => {
    const forAsset = vi.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValueOnce(null);
    const sleep = vi.fn(async () => {});
    expect(await new FixVerifier({ forAsset }, { sleep }).check(fix({ lat: 1, lon: 1 }))).toBeNull();
    expect(sleep).toHaveBeenCalledTimes(1);
    const down = new FixVerifier({ forAsset: vi.fn().mockRejectedValue(new Error("db down")) }, { sleep, maxWaitMs: 0 });
    expect(await down.check(fix({ lat: 1, lon: 1 }))).toMatch(/registry unavailable/);
  });
});

describe("MqttBridge with checks", () => {
  it("keeps the order as received and sends refused fixes to the dead-letter topic", async () => {
    const sendBatch = vi.fn(async (_b: unknown) => []);
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const verify = vi.fn(async (e: TelemetryEvent) => {
      if (e.external_id === "slow") await slow;
      return e.external_id === "bad" ? "signature: does not verify" : null;
    });
    const bridge = new MqttBridge({ producer: { sendBatch }, verify, maxBatch: 10, flushMs: 1 });
    const acks: string[] = [];
    for (const id of ["slow", "bad", "ok"]) bridge.handle(`fleet/${id}/telemetry`, Buffer.from(JSON.stringify({ lat: 1, lon: 1 })), () => acks.push(id));
    await new Promise((r) => setTimeout(r, 20));
    expect(sendBatch).not.toHaveBeenCalled(); // the first fix is still being checked
    release();
    await bridge.flush();
    await new Promise((r) => setTimeout(r, 10));
    const { topicMessages } = sendBatch.mock.calls[0]![0] as unknown as { topicMessages: { topic: string; messages: { key: string; headers?: Record<string, string> }[] }[] };
    expect(topicMessages.map((t) => [t.topic, t.messages.length])).toEqual([["telemetry.raw", 2], ["telemetry.dlq", 1]]);
    expect(topicMessages[1]!.messages[0]!.headers!["x-error"]).toBe("signature: does not verify");
    expect(acks).toEqual(["slow", "bad", "ok"]);
  });
});
