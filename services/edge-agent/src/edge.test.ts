import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair, importSigningKey, importVerifyKey, verifyPositionEvent } from "bayt-al-hikma/signing";
import type { TelemetryEvent } from "@majid/contracts";
import { EdgeAgent } from "./agent.ts";
import { FixBuffer } from "./buffer.ts";
import { Uploader, type SendBatch } from "./uploader.ts";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "edge-"));
  dirs.push(d);
  return join(d, "buffer.sqlite");
};
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const id = { deviceId: "van-0001", source: "fleet-http", externalId: "van-0001", assetType: "vehicle" as const };
const T0 = Date.parse("2026-12-23T10:00:00Z");

async function agentWith(path = tmp(), now = () => T0) {
  const pair = await generateSigningKeyPair();
  const buffer = new FixBuffer(path, 72 * 3600_000, now);
  const agent = new EdgeAgent(id, await importSigningKey(pair.privateKey), buffer);
  return { agent, buffer, pair, path };
}

describe("FixBuffer", () => {
  it("keeps fixes in order across a restart until they are acknowledged", async () => {
    const { agent, buffer, path } = await agentWith();
    for (let i = 0; i < 5; i++) await agent.record(T0 + i * 1000);
    buffer.close();
    const reopened = new FixBuffer(path);
    expect(reopened.oldest(10).map((f) => f.event.event_id)).toEqual(["van-0001:1", "van-0001:2", "van-0001:3", "van-0001:4", "van-0001:5"]);
    reopened.ack(3);
    expect(reopened.oldest(10).map((f) => f.seq)).toEqual([4, 5]);
    expect(reopened.nextSeq()).toBe(6);
    reopened.close();
  });

  it("drops fixes older than the retention", async () => {
    let now = T0;
    const { agent, buffer } = await agentWith(tmp(), () => now);
    await agent.record(T0);
    await agent.record(T0 + 3600_000);
    now = T0 + 72 * 3600_000 + 1;
    expect(buffer.prune()).toBe(1);
    expect(buffer.pending()).toBe(1);
    expect(buffer.dropped).toBe(1);
  });
});

describe("EdgeAgent", () => {
  it("signs every fix with the device key under its registered identity", async () => {
    const { agent, pair } = await agentWith();
    const key = await importVerifyKey(pair.publicKey);
    const fixes: TelemetryEvent[] = [];
    for (let i = 0; i < 3; i++) fixes.push(await agent.record(T0 + i * 1000));
    for (const f of fixes) {
      expect(f).toMatchObject({ source: "fleet-http", external_id: "van-0001", asset_type: "vehicle" });
      expect(await verifyPositionEvent(f, key)).toBe(true);
    }
    expect(fixes.map((f) => f.ts)).toEqual(["2026-12-23T10:00:00.000Z", "2026-12-23T10:00:01.000Z", "2026-12-23T10:00:02.000Z"]);
  });
});

describe("Uploader", () => {
  it("keeps the backlog while offline and uploads it in order, in batches, on reconnect", async () => {
    const { agent, buffer } = await agentWith();
    let online = false;
    const got: { key: string; ids: string[] }[] = [];
    const send: SendBatch = async (events, key) => {
      if (!online) throw new Error("ENETUNREACH");
      got.push({ key, ids: (events as TelemetryEvent[]).map((e) => e.event_id) });
      return { status: 202 };
    };
    const up = new Uploader(buffer, send, "van-0001", 4);
    for (let i = 0; i < 10; i++) {
      await agent.record(T0 + i * 1000);
      expect(await up.flush()).toBe(false);
    }
    expect(buffer.pending()).toBe(10);
    online = true;
    expect(await up.flush()).toBe(true);
    expect(got.map((g) => g.key)).toEqual(["van-0001:1-4", "van-0001:5-8", "van-0001:9-10"]);
    expect(got.flatMap((g) => g.ids)).toEqual(Array.from({ length: 10 }, (_, i) => `van-0001:${i + 1}`));
    expect(buffer.pending()).toBe(0);
    expect(up.stats).toMatchObject({ batches: 3, sent: 10, failures: 10 });
  });

  it("retries a busy gateway and drops a batch it refuses for good", async () => {
    const { agent, buffer } = await agentWith();
    for (let i = 0; i < 4; i++) await agent.record(T0 + i * 1000);
    const send = vi
      .fn<SendBatch>()
      .mockResolvedValueOnce({ status: 429 })
      .mockResolvedValueOnce({ status: 422, body: { error: "invalid_signature" } })
      .mockResolvedValue({ status: 202 });
    const up = new Uploader(buffer, send, "van-0001", 2);
    expect(await up.flush()).toBe(false);
    expect(buffer.pending()).toBe(4);
    expect(await up.flush()).toBe(true);
    expect(up.stats).toMatchObject({ rejected: 2, sent: 2 });
    expect(send.mock.calls.map((c) => c[1])).toEqual(["van-0001:1-2", "van-0001:1-2", "van-0001:3-4"]);
  });
});
