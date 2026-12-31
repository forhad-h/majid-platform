import { afterEach, describe, expect, it } from "vitest";
import { databaseUrlInEnvFile, stopWatchingDatabaseCredentials, watchDatabaseCredentials } from "./credentials.ts";

afterEach(() => stopWatchingDatabaseCredentials());

describe("database credentials from Vault", () => {
  it("reads DATABASE_URL from the agent's env file", () => {
    const file = 'export CLICKHOUSE_PASSWORD="x"\nexport DATABASE_URL="postgres://v-kube-majid-abc:pw@db:5432/majid"\n';
    expect(databaseUrlInEnvFile(file)).toBe("postgres://v-kube-majid-abc:pw@db:5432/majid");
    expect(databaseUrlInEnvFile("DATABASE_URL=postgres://a@b/c\n")).toBe("postgres://a@b/c");
    expect(databaseUrlInEnvFile("export OTHER=1\n")).toBeUndefined();
  });

  it("restarts once the file holds another user, and not before", async () => {
    let content = 'export DATABASE_URL="postgres://u1:p1@db/majid"\n';
    let changed = 0;
    expect(watchDatabaseCredentials({ file: "/env", current: "postgres://u1:p1@db/majid", everyMs: 10, read: () => content, onChange: () => changed++ })).toBe(true);
    // Only one watch per process.
    expect(watchDatabaseCredentials({ file: "/env", current: "x", everyMs: 10, read: () => content, onChange: () => changed++ })).toBe(false);
    await new Promise((r) => setTimeout(r, 40));
    expect(changed).toBe(0);
    content = 'export DATABASE_URL="postgres://u2:p2@db/majid"\n';
    await new Promise((r) => setTimeout(r, 40));
    expect(changed).toBe(1);
    await new Promise((r) => setTimeout(r, 40));
    expect(changed).toBe(1);
  });

  it("does nothing without the file setting, and survives a file being rewritten", async () => {
    expect(watchDatabaseCredentials({ current: "postgres://x" , file: undefined })).toBe(process.env.MAJID_SECRETS_FILE ? true : false);
    stopWatchingDatabaseCredentials();
    let calls = 0;
    watchDatabaseCredentials({ file: "/env", current: "a", everyMs: 10, read: () => { calls++; throw new Error("ENOENT"); }, onChange: () => { throw new Error("should not restart"); } });
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBeGreaterThan(1);
  });
});
