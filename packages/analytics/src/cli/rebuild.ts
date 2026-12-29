/**
 * npm run analytics:rebuild -- --from 2026-12-01 [--to 2026-12-29] [--source fleet-mqtt]
 * Recomputes the ClickHouse daily and hourly rollups from the raw fixes, each fix
 * once. `--to` is exclusive and defaults to today, so only closed days are rebuilt.
 */
import { parseArgs } from "node:util";
import { clickHouseFromEnv } from "../client.ts";
import { rebuildRollups } from "../rebuild.ts";

const { values } = parseArgs({ options: { from: { type: "string" }, to: { type: "string" }, source: { type: "string" } } });
if (!values.from) {
  console.error("usage: npm run analytics:rebuild -- --from YYYY-MM-DD [--to YYYY-MM-DD] [--source NAME]");
  process.exit(2);
}
const r = await rebuildRollups(clickHouseFromEnv(), { from: values.from, to: values.to, source: values.source });
console.log(`rollups rebuilt for ${r.from} .. ${r.to} (exclusive)${values.source ? ` for ${values.source}` : ""}: ${r.fixes} fixes`);
