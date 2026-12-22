import { DEFAULT_H3_RESOLUTION } from "@majid/contracts";

export interface WriterConfig {
  groupId: string;
  h3Resolution: number;
  partitionsConsumedConcurrently: number;
  fromBeginning: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WriterConfig {
  const h3Resolution = Number(env.H3_RESOLUTION ?? DEFAULT_H3_RESOLUTION);
  if (!Number.isInteger(h3Resolution) || h3Resolution < 0 || h3Resolution > 15) {
    throw new Error(`H3_RESOLUTION must be an integer from 0 to 15, got ${env.H3_RESOLUTION}`);
  }
  return {
    groupId: env.WRITER_GROUP_ID ?? "telemetry-writer",
    h3Resolution,
    partitionsConsumedConcurrently: Number(env.WRITER_CONCURRENCY ?? 3),
    fromBeginning: (env.WRITER_FROM_BEGINNING ?? "true") === "true",
  };
}
