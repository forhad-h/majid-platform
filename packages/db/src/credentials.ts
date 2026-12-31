/**
 * Database credentials that change under a running service (ADR 0014, update of
 * 2026-12-31). With Vault's database secrets engine, each pod gets its own short-
 * lived database user; the Vault Agent beside it renews the lease and, before the
 * user expires, fetches a new one and rewrites the env file the container sourced
 * at start (MAJID_SECRETS_FILE). The process can't change its connection string in
 * place, so it watches that file and, once DATABASE_URL there differs from the one
 * it started with, shuts down the way SIGTERM does (Kafka offsets are committed
 * only after writes, so nothing is lost) and Kubernetes starts the container again
 * with the new user. The old user is revoked when its lease ends, after that.
 */
import { readFileSync } from "node:fs";

/** DATABASE_URL as an env file of `export NAME="value"` lines sets it (undefined when it doesn't). */
export function databaseUrlInEnvFile(text: string): string | undefined {
  let found: string | undefined;
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?DATABASE_URL=(?:"([^"]*)"|'([^']*)'|(\S*))\s*$/);
    if (m) found = m[1] ?? m[2] ?? m[3] ?? "";
  }
  return found;
}

let watching: NodeJS.Timeout | undefined;

/**
 * Starts the watch once per process when MAJID_SECRETS_FILE is set (the chart sets
 * it with Vault). `onChange` defaults to sending this process SIGTERM, which every
 * service handles with a clean shutdown. Returns whether it started.
 */
export function watchDatabaseCredentials(
  opts: {
    file?: string;
    current?: string;
    everyMs?: number;
    onChange?: () => void;
    read?: (file: string) => string;
  } = {},
): boolean {
  const file = opts.file ?? process.env.MAJID_SECRETS_FILE;
  const current = opts.current ?? process.env.DATABASE_URL;
  if (!file || !current || watching) return false;
  const read = opts.read ?? ((f: string) => readFileSync(f, "utf8"));
  const onChange = opts.onChange ?? (() => process.kill(process.pid, "SIGTERM"));
  watching = setInterval(() => {
    let next: string | undefined;
    try {
      next = databaseUrlInEnvFile(read(file));
    } catch {
      return; // being rewritten, or gone for a moment: look again next time
    }
    if (next === undefined || next === current) return;
    clearInterval(watching);
    process.stderr.write(
      `${JSON.stringify({ level: 30, time: Date.now(), msg: "database credentials changed (new user from Vault); restarting to use them", file })}\n`,
    );
    onChange();
  }, opts.everyMs ?? Number(process.env.MAJID_SECRETS_CHECK_MS ?? 15_000));
  watching.unref();
  return true;
}

/** For tests: stop the watch so another can start. */
export function stopWatchingDatabaseCredentials(): void {
  clearInterval(watching);
  watching = undefined;
}
