import { describe, expect, it, vi } from "vitest";
import { decodeTelemetryMessage, telemetryEncoder, Topics } from "@majid/contracts";
import { MqttBridge } from "./bridge.ts";
import { fleetMessageToEvent, vehicleIdFromTopic } from "./payload.ts";

const at = new Date("2026-12-22T12:00:00.000Z");
const fix = (o: Record<string, unknown> = {}) =>
  Buffer.from(JSON.stringify({ ts: "2026-12-22T11:59:59.000Z", lat: 47.37, lon: 8.54, speed_mps: 12, heading_deg: 90, ...o }));

describe("fleet MQTT payloads", () => {
  it("reads the vehicle id from the topic", () => {
    expect(vehicleIdFromTopic("fleet/van-0001/telemetry")).toBe("van-0001");
    expect(vehicleIdFromTopic("fleet/van-0001/status")).toBeNull();
    expect(vehicleIdFromTopic("fleet//telemetry")).toBeNull();
    expect(vehicleIdFromTopic("fleet/a/b/telemetry")).toBeNull();
    expect(vehicleIdFromTopic("fleet/-bad/telemetry")).toBeNull();
  });

  it("builds a vehicle telemetry event from the topic and the fix", () => {
    const r = fleetMessageToEvent("fleet/van-7/telemetry", fix(), { source: "fleet-mqtt", receivedAt: at });
    expect(r).toEqual({
      ok: true,
      event: {
        schema_version: 1,
        event_id: `fleet-mqtt:van-7:${Date.parse("2026-12-22T11:59:59.000Z")}`,
        source: "fleet-mqtt",
        external_id: "van-7",
        asset_type: "vehicle",
        ts: "2026-12-22T11:59:59.000Z",
        lat: 47.37,
        lon: 8.54,
        speed_mps: 12,
        heading_deg: 90,
      },
    });
  });

  it("stamps a fix without a clock with the time it arrived", () => {
    const r = fleetMessageToEvent("fleet/van-7/telemetry", Buffer.from('{"lat":1,"lon":2}'), { source: "s", receivedAt: at });
    expect(r.ok && r.event.ts).toBe(at.toISOString());
  });

  it.each([
    ["a bad topic", "fleet/x/status", fix(), "topic"],
    ["bad JSON", "fleet/x/telemetry", Buffer.from("{nope"), "invalid JSON"],
    ["a JSON array", "fleet/x/telemetry", Buffer.from("[]"), "object"],
    ["an out-of-range latitude", "fleet/x/telemetry", fix({ lat: 95 }), "lat"],
    ["a device naming another vehicle", "fleet/x/telemetry", fix({ external_id: "y" }), "external_id: unknown field"],
    ["a device setting the source", "fleet/x/telemetry", fix({ source: "opensky" }), "source: unknown field"],
  ])("rejects %s", (_n, topic, payload, reason) => {
    const r = fleetMessageToEvent(topic, payload, { source: "fleet-mqtt", receivedAt: at });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(reason);
  });
});

describe("MqttBridge", () => {
  it("batches fixes to telemetry.raw and acknowledges them after Kafka has them", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sendBatch = vi.fn(async () => {
      await gate;
      return [];
    });
    const bridge = new MqttBridge({ producer: { sendBatch }, encode: telemetryEncoder("protobuf", 5), maxBatch: 3, flushMs: 1000 });
    const acks = [vi.fn(), vi.fn(), vi.fn()];
    for (const [n, ack] of acks.entries()) bridge.handle(`fleet/van-${n}/telemetry`, fix(), ack);
    // Three messages fill the batch: the send starts, but nothing is acknowledged yet.
    await vi.waitFor(() => expect(sendBatch).toHaveBeenCalledTimes(1));
    for (const ack of acks) expect(ack).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => acks.forEach((ack) => expect(ack).toHaveBeenCalledTimes(1)));

    const arg = (sendBatch.mock.calls[0] as unknown as [{ topicMessages: { topic: string; messages: { key: string; value: Buffer }[] }[] }])[0];
    expect(arg.topicMessages).toHaveLength(1);
    expect(arg.topicMessages[0]!.topic).toBe(Topics.TelemetryRaw);
    expect(arg.topicMessages[0]!.messages.map((m) => m.key)).toEqual(["fleet-mqtt:van-0", "fleet-mqtt:van-1", "fleet-mqtt:van-2"]);
    const decoded = decodeTelemetryMessage(arg.topicMessages[0]!.messages[0]!.value);
    expect(decoded.ok && decoded.event.external_id).toBe("van-0");
    expect(bridge.stats).toMatchObject({ received: 3, produced: 3, deadLettered: 0 });
  });

  it("flushes a partial batch on its timer and sends bad messages to the DLQ", async () => {
    const sendBatch = vi.fn(async () => []);
    const bridge = new MqttBridge({ producer: { sendBatch }, flushMs: 5 });
    const ack = vi.fn();
    const badAck = vi.fn();
    bridge.handle("fleet/van-1/telemetry", fix(), ack);
    bridge.handle("fleet/van-1/telemetry", Buffer.from("{bad"), badAck);
    await vi.waitFor(() => expect(badAck).toHaveBeenCalled());
    expect(ack).toHaveBeenCalled();
    const arg = (sendBatch.mock.calls[0] as unknown as [{ topicMessages: { topic: string; messages: { headers?: Record<string, string> }[] }[] }])[0];
    const dlq = arg.topicMessages.find((t) => t.topic === Topics.TelemetryDlq)!;
    expect(dlq.messages[0]!.headers!["x-error"]).toContain("invalid JSON");
    expect(bridge.stats).toMatchObject({ produced: 1, deadLettered: 1 });
    await bridge.stop();
  });

  it("keeps a batch unacknowledged and retries it when Kafka fails", async () => {
    const sendBatch = vi.fn().mockRejectedValueOnce(new Error("broker down")).mockResolvedValue([]);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const bridge = new MqttBridge({ producer: { sendBatch }, flushMs: 1, retryMs: 300, log });
    const ack = vi.fn();
    bridge.handle("fleet/van-1/telemetry", fix(), ack);
    await vi.waitFor(() => expect(sendBatch).toHaveBeenCalledTimes(1));
    expect(ack).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(ack).toHaveBeenCalledTimes(1));
    expect(sendBatch).toHaveBeenCalledTimes(2);
    expect(bridge.stats.failedFlushes).toBe(1);
    expect(log.error).toHaveBeenCalled();
  });
});
