/**
 * An in-memory schema registry behind `fetch`, for tests: enough of the REST API
 * for registering, looking up, copying and settling schemas, behaving as
 * Redpanda's does where that matters: one id per schema across subjects, an
 * explicit id the registry already holds is refused, an explicit version alone
 * keeps the schema's id, deletes are soft then permanent, and an id no version
 * refers to any more is gone. `down` makes every call fail as an unreachable
 * registry would.
 */
import { SchemaRegistryClient } from "bayt-al-hikma/schema-registry";

interface Version {
  id: number;
  version: number;
  schema: string;
  schemaType: string;
  deleted?: boolean;
}

export function fakeRegistry(url = "http://registry") {
  const subjects = new Map<string, Version[]>();
  const config = new Map<string, string>();
  const state = { down: false, nextId: 1 };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const live = () => [...subjects.values()].flat().filter((v) => !v.deleted);
  const versionsOf = (subject: string) => (subjects.get(subject) ?? []).filter((v) => !v.deleted);
  const impl = (async (input: string, init: RequestInit) => {
    if (state.down) throw new TypeError("fetch failed");
    const u = new URL(input);
    const path = decodeURIComponent(u.pathname);
    const permanent = u.searchParams.get("permanent") === "true";
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    let m: RegExpMatchArray | null;
    if (path === "/subjects") return json(200, [...subjects.keys()].filter((s) => versionsOf(s).length > 0));
    if ((m = path.match(/^\/schemas\/ids\/(\d+)$/))) {
      const v = live().find((x) => x.id === Number(m![1]));
      return v ? json(200, { schema: v.schema, schemaType: v.schemaType }) : json(404, { error_code: 40403 });
    }
    if ((m = path.match(/^\/subjects\/([^/]+)$/)) && method === "POST") {
      const v = versionsOf(m[1]!).find((x) => x.schema === body.schema);
      return v ? json(200, { subject: m[1], ...v }) : json(404, { error_code: 40403 });
    }
    if ((m = path.match(/^\/subjects\/([^/]+)$/)) && method === "DELETE") {
      const all = subjects.get(m[1]!) ?? [];
      if (permanent) subjects.delete(m[1]!);
      else all.forEach((v) => (v.deleted = true));
      return json(200, all.map((v) => v.version));
    }
    if ((m = path.match(/^\/subjects\/([^/]+)\/versions$/))) {
      const all = subjects.get(m[1]!) ?? [];
      const vs = all.filter((v) => !v.deleted);
      if (method === "GET") return vs.length ? json(200, vs.map((v) => v.version)) : json(404, { error_code: 40401 });
      const same = vs.find((v) => v.schema === body.schema);
      if (same && (body.id === undefined || body.id === same.id)) return json(200, { id: same.id });
      let id: number;
      if (body.id !== undefined) {
        if (live().some((v) => v.id === body.id))
          return json(422, { error_code: 42207, message: `Overwrite new schema with id ${body.id} is not permitted.` });
        id = body.id as number;
      } else id = live().find((v) => v.schema === body.schema)?.id ?? state.nextId;
      state.nextId = Math.max(state.nextId, id + 1);
      const version = (body.version as number | undefined) ?? Math.max(0, ...vs.map((v) => v.version)) + 1;
      all.push({ id, version, schema: body.schema as string, schemaType: (body.schemaType as string) ?? "AVRO" });
      subjects.set(m[1]!, all);
      return json(200, { id });
    }
    if ((m = path.match(/^\/subjects\/([^/]+)\/versions\/(\d+|latest)$/))) {
      const all = subjects.get(m[1]!) ?? [];
      if (method === "DELETE") {
        const v = all.find((x) => x.version === Number(m![2]));
        // A soft delete needs a live version; a permanent one, a soft-deleted one.
        if (!v || (permanent ? !v.deleted : v.deleted)) return json(404, { error_code: 40402 });
        if (permanent) all.splice(all.indexOf(v), 1);
        else v.deleted = true;
        return json(200, v.version);
      }
      const vs = all.filter((v) => !v.deleted);
      const v = m[2] === "latest" ? vs.at(-1) : vs.find((x) => x.version === Number(m![2]));
      return v ? json(200, { subject: m[1], ...v }) : json(404, { error_code: 40402 });
    }
    if ((m = path.match(/^\/config\/([^/]+)$/))) {
      if (method === "PUT") {
        config.set(m[1]!, body.compatibility as string);
        return json(200, body);
      }
      if (method === "DELETE") return config.delete(m[1]!) ? json(200, {}) : json(404, { error_code: 40408 });
      const level = config.get(m[1]!);
      return level ? json(200, { compatibilityLevel: level }) : json(404, { error_code: 40408 });
    }
    return json(404, { message: `no route ${method} ${path}` });
  }) as unknown as typeof fetch;
  /** A subject's live versions as [version, id], in version order. */
  const history = (subject: string) =>
    versionsOf(subject)
      .sort((a, b) => a.version - b.version)
      .map((v) => [v.version, v.id]);
  return { client: new SchemaRegistryClient({ url, fetch: impl }), subjects, config, state, history };
}
