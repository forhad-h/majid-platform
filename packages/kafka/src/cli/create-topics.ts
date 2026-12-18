import { createKafka, ensureTopics } from "../index.ts";

const created = await ensureTopics(createKafka("majid-topics"));
console.log(created.length ? `created topics: ${created.join(", ")}` : "all topics already exist");
