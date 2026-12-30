/**
 * An in-memory schema registry behind `fetch`, for tests: enough of the REST API
 * for registering, looking up and copying schemas. `down` makes every call fail
 * as an unreachable registry would.
 */
import { SchemaRegistryClient } from "bayt-al-hikma/schema-registry";

interface Version {
  id: number;
  version: number;
  schema: string;
  schemaType: string;
}

export function fakeRegistry(url = "http://registry") {
  const subjects = new Map<string, Version[]>();
  const config = new Map<string, string>();
  const state = { down: false, nextId: 1 };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  const impl = (async (input: string, init: RequestInit) => {
    if (state.down) throw new TypeError("fetch failed");
    const path = decodeURIComponent(new URL(input).pathname);
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
    let m: RegExpMatchArray | null;
    if (path === "/subjects") return json(200, [...subjects.keys()]);
    if ((m = path.match(/^\/subjects\/([^/]+)$/)) && method === "POST") {
      const v = (subjects.get(m[1]!) ?? []).find((x) => x.schema === body.schema);
      return v ? json(200, { subject: m[1], ...v }) : json(404, { error_code: 40403 });
    }
    if ((m = path.match(/^\/subjects\/([^/]+)\/versions$/))) {
      const vs = subjects.get(m[1]!) ?? [];
      if (method === "GET") return vs.length ? json(200, vs.map((v) => v.version)) : json(404, { error_code: 40401 });
      const same = vs.find((v) => v.schema === body.schema);
      if (same && body.id === undefined) return json(200, { id: same.id });
      const id = (body.id as number | undefined) ?? state.nextId;
      state.nextId = Math.max(state.nextId, id + 1);
      vs.push({ id, version: (body.version as number | undefined) ?? vs.length + 1, schema: body.schema as string, schemaType: (body.schemaType as string) ?? "AVRO" });
      subjects.set(m[1]!, vs);
      return json(200, { id });
    }
    if ((m = path.match(/^\/subjects\/([^/]+)\/versions\/(\d+|latest)$/))) {
      const vs = subjects.get(m[1]!) ?? [];
      const v = m[2] === "latest" ? vs.at(-1) : vs.find((x) => x.version === Number(m![2]));
      return v ? json(200, { subject: m[1], ...v }) : json(404, { error_code: 40402 });
    }
    if ((m = path.match(/^\/config\/([^/]+)$/))) {
      if (method === "PUT") {
        config.set(m[1]!, body.compatibility as string);
        return json(200, body);
      }
      const level = config.get(m[1]!);
      return level ? json(200, { compatibilityLevel: level }) : json(404, { error_code: 40408 });
    }
    return json(404, { message: `no route ${method} ${path}` });
  }) as unknown as typeof fetch;
  return { client: new SchemaRegistryClient({ url, fetch: impl }), subjects, config, state };
}
