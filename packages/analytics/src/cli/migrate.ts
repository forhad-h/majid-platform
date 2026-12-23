import { clickHouseFromEnv } from "../client.ts";
import { migrateClickHouse } from "../migrate.ts";

const files = await migrateClickHouse(clickHouseFromEnv());
console.log(`clickhouse: applied ${files.join(", ")}`);
