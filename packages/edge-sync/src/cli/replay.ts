import { parseArgs } from "node:util";
import { createPool } from "@majid/db";
import { PgEdgeSync } from "../index.ts";
import { formatReport, replayAsset, replayDemo } from "../replay.ts";

// npm run edge-replay                 two divergent edges, merged in both orders
// npm run edge-replay -- --asset KEY  every sync stored for an asset, in every order
const { values } = parseArgs({ options: { asset: { type: "string" } } });

if (!values.asset) {
  const r = replayDemo();
  console.log(formatReport(r));
  process.exit(r.converged ? 0 : 1);
}

const pool = createPool();
try {
  const r = await replayAsset(new PgEdgeSync(pool), values.asset);
  if (!r) {
    console.error(`no synced state for ${values.asset}`);
    process.exitCode = 2;
  } else {
    console.log(formatReport(r));
    process.exitCode = r.converged && r.matchesStored ? 0 : 1;
  }
} finally {
  await pool.end();
}
