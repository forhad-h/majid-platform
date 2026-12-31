import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { exitOnConsumerCrash, type Consumer } from "./index.ts";

function fakeConsumer() {
  const e = new EventEmitter();
  const consumer = { events: { CRASH: "consumer.crash" }, on: (ev: string, fn: (x: unknown) => void) => e.on(ev, fn) } as unknown as Consumer;
  return { consumer, crash: (restart: boolean) => e.emit("consumer.crash", { payload: { error: new Error("boom"), restart } }) };
}

describe("exitOnConsumerCrash", () => {
  it("exits when kafkajs won't restart the consumer, and leaves a restart to kafkajs", () => {
    const { consumer, crash } = fakeConsumer();
    const exits: number[] = [];
    const lines: object[] = [];
    exitOnConsumerCrash(consumer, "writer", { error: (o) => lines.push(o) }, (c) => exits.push(c));
    crash(true);
    expect(exits).toEqual([]);
    crash(false);
    expect(exits).toEqual([1]);
    expect(lines[0]).toEqual({ service: "writer", err: "boom" });
  });
});
