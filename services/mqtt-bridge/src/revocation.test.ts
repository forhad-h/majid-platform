import { describe, expect, it, vi } from "vitest";
import { EmqxAdmin, RevocationWatch, type BrokerAdmin } from "./revocation.ts";

const at = (s: number) => new Date(Date.parse("2026-12-29T10:00:00Z") + s * 1000);

describe("RevocationWatch", () => {
  it("disconnects each newly revoked device once, and moves on from what it handled", async () => {
    let rows = [
      { device_id: "van-1", status: "revoked", updated_at: at(1) },
      { device_id: "van-2", status: "revoked", updated_at: at(2) },
    ];
    const devices = { notActiveSince: vi.fn(async (since: Date) => rows.filter((r) => r.updated_at > since)) };
    const connected = new Map([["van-1", ["van-1-a", "van-1-b"]]]);
    const broker: BrokerAdmin = {
      clientsOf: vi.fn(async (u: string) => connected.get(u) ?? []),
      kick: vi.fn(async (c: string) => {
        for (const [u, cs] of connected) connected.set(u, cs.filter((x) => x !== c));
        return true;
      }),
    };
    const watch = new RevocationWatch({ devices, broker, now: () => at(0).getTime(), lookBackMs: 0 });
    await watch.check();
    expect(broker.kick).toHaveBeenCalledTimes(2);
    expect(watch.stats).toMatchObject({ checks: 1, disconnected: 2, errors: 0 });
    await watch.check();
    expect(devices.notActiveSince).toHaveBeenLastCalledWith(at(2), 1000);
    expect(broker.clientsOf).toHaveBeenCalledTimes(2);
    rows = [...rows, { device_id: "van-3", status: "revoked", updated_at: at(3) }];
    await watch.check();
    expect(broker.clientsOf).toHaveBeenLastCalledWith("van-3");
  });

  it("counts a failed pass and tries the same devices again", async () => {
    const devices = { notActiveSince: vi.fn(async () => [{ device_id: "van-1", status: "revoked", updated_at: at(1) }]) };
    const broker: BrokerAdmin = { clientsOf: vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue([]), kick: vi.fn() };
    const watch = new RevocationWatch({ devices, broker, now: () => at(0).getTime(), lookBackMs: 0 });
    await watch.check();
    expect(watch.stats.errors).toBe(1);
    await watch.check();
    expect(devices.notActiveSince).toHaveBeenLastCalledWith(at(0), 1000);
  });
});

describe("EmqxAdmin", () => {
  it("finds a username's clients and closes them with the API key", async () => {
    const calls: [string, string, string][] = [];
    const fetchImpl = vi.fn(async (url: URL, init: RequestInit) => {
      calls.push([init.method!, url.pathname + url.search, (init.headers as Record<string, string>).authorization!]);
      if (init.method === "GET") {
        return new Response(JSON.stringify({ data: [{ clientid: "c1", username: "van 1" }, { clientid: "c2", username: "van 10" }] }));
      }
      return new Response(null, { status: url.pathname.endsWith("gone") ? 404 : 204 });
    });
    const admin = new EmqxAdmin("http://emqx:18083", "k", "s", fetchImpl as unknown as typeof fetch);
    expect(await admin.clientsOf("van 1")).toEqual(["c1"]);
    expect(await admin.kick("c1")).toBe(true);
    expect(await admin.kick("gone")).toBe(false);
    expect(calls[0]).toEqual(["GET", "/api/v5/clients?username=van%201&limit=100", `Basic ${Buffer.from("k:s").toString("base64")}`]);
    expect(calls[1]![0]).toBe("DELETE");
  });
});
