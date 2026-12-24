// Waits until Kafka answers and every platform topic exists (an init container in
// Kubernetes, after the setup job creates them; plan 15).
import { DevTopicConfig } from "@majid/contracts";
import { createKafka } from "../index.ts";

const deadline = Date.now() + Number(process.env.WAIT_TIMEOUT_MS ?? 600_000);
const wanted = Object.keys(DevTopicConfig);
const admin = createKafka("majid-wait", { retry: { retries: 0 } }).admin();
let last = "";
for (;;) {
  try {
    await admin.connect();
    const have = new Set(await admin.listTopics());
    const missing = wanted.filter((t) => !have.has(t));
    if (missing.length === 0) break;
    last = `waiting for topics: ${missing.join(", ")}`;
  } catch (e) {
    last = `waiting for Kafka: ${(e as Error).message}`;
  }
  if (Date.now() > deadline) {
    console.error(last);
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 2000));
}
await admin.disconnect();
console.log(`kafka ready: ${wanted.length} topics`);
