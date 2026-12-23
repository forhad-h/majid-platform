import { parseArgs } from "node:util";
import { createKafka } from "@majid/kafka";
import { readDlq, replayDlq } from "../dlq.ts";

const usage = `usage: npm run dlq -- <list|replay> [--error TEXT] [--since ISO] [--limit N] [--yes]
  list     show DLQ messages (offset, error, where they came from, a value preview)
  replay   send the matching messages back to telemetry.raw (asks unless --yes)`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    error: { type: "string" },
    since: { type: "string" },
    limit: { type: "string" },
    yes: { type: "boolean", default: false },
  },
});
const command = positionals[0];
if (command !== "list" && command !== "replay") {
  console.error(usage);
  process.exit(2);
}

const kafka = createKafka("majid-dlq");
const entries = await readDlq(kafka, {
  errorContains: values.error,
  since: values.since ? new Date(values.since) : undefined,
  limit: values.limit ? Number(values.limit) : undefined,
});

if (command === "list") {
  for (const e of entries) {
    const preview = e.value ? e.value.toString("utf8").replace(/[^\x20-\x7e]/g, ".").slice(0, 120) : "(null)";
    console.log(
      `${e.partition}:${e.offset}  ${e.replayed ? "[replayed] " : ""}${e.error || "(no error header)"}\n` +
        `    from ${e.sourceTopic ?? "?"}@${e.sourceOffset ?? "?"}  key=${e.key ?? ""}  ${preview}`,
    );
  }
  console.log(`${entries.length} message(s)`);
} else {
  if (!values.yes) {
    console.log(`${entries.length} message(s) match. Run again with --yes to send them back to telemetry.raw.`);
  } else {
    console.log(`replayed ${await replayDlq(kafka, entries)} message(s) to telemetry.raw`);
  }
}
