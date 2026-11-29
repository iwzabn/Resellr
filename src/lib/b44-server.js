// Server-side client (replaces the Base44 SDK's createClientFromRequest). Only referenced from
// server-only code. Acts as the visitor when their Authorization header is present; `asServiceRole`
// uses the Supabase service-role key (SUPABASE_SERVICE_ROLE_KEY) and bypasses access rules. Without
// that key, service-role calls degrade to anonymous (public) reads.
import { API_URL, SUPABASE_ANON_KEY } from "@/lib/supabase";
import { entityClient } from "@/api/base44Client";

const apiUrl = () => (process.env.SUPABASE_URL ? `${process.env.SUPABASE_URL}/functions/v1/api` : API_URL);

const caller = (headers) => async (op, entity, args = {}) => {
  const response = await fetch(apiUrl(), {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY, ...headers },
    body: JSON.stringify({ op, entity, args }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body.error || `Request failed (${response.status})`), { status: response.status });
  return body;
};

// Service-role reads are public aggregates (feeds, counts, trends) fetched many times per page.
// Identical calls are coalesced and kept for a few seconds; any write through this server clears them.
const TTL_MS = 20_000;
const MAX_ENTRIES = 500;
const cache = new Map();
const withCache = (call) => (op, entity, args = {}) => {
  if (op !== "list" && op !== "filter" && op !== "count" && op !== "get" && op !== "aggregate") {
    cache.clear();
    return call(op, entity, args);
  }
  const key = JSON.stringify([op, entity, args]);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.promise;
  if (cache.size >= MAX_ENTRIES) cache.clear();
  const promise = call(op, entity, args);
  cache.set(key, { at: Date.now(), promise });
  promise.catch(() => cache.delete(key));
  return promise;
};

// AI: replaces Base44's Core.InvokeLLM. Any OpenAI-compatible chat API: set OPENAI_API_KEY (and optionally
// OPENAI_BASE_URL, OPENAI_MODEL). Returns the parsed JSON object when a response schema is given, else text.
// Without a key it throws, and each caller already falls back to its rules-based answer.
async function invokeLLM({ prompt, response_json_schema }) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("AI is not configured (OPENAI_API_KEY is missing).");
  const base = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  // OPENAI_MODEL may list several models, comma separated: the next is tried if one is unavailable
  // (free models on aggregators come and go).
  const models = (process.env.OPENAI_MODEL || "gpt-4o-mini").split(",").map((m) => m.trim()).filter(Boolean);

  const run = async (model) => {
  const ask = async (responseFormat, content) => {
    const response = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [{ role: "user", content }],
        ...(responseFormat ? { response_format: responseFormat } : {}),
      }),
      signal: AbortSignal.timeout(45_000),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(body?.error?.message || `AI request failed (${response.status})`), { status: response.status });
    return body.choices?.[0]?.message?.content ?? "";
  };

  if (!response_json_schema) return ask(null, prompt);

  const withSchema = (extra = "") =>
    `${prompt}${extra}\n\nRespond with a single JSON object matching this JSON schema, and nothing else:\n${JSON.stringify(response_json_schema)}`;
  const attempts = [
    () => ask({ type: "json_schema", json_schema: { name: "result", schema: response_json_schema } }, prompt),
    // Some compatible providers only support plain JSON mode, or no response format at all.
    () => ask({ type: "json_object" }, withSchema()),
    () => ask(null, withSchema()),
  ];
  let lastError;
  for (const attempt of attempts) {
    try {
      const text = await attempt();
      const parsed = parseJson(text);
      if (parsed !== undefined) return parsed;
      lastError = new Error("AI returned a response that was not valid JSON.");
    } catch (error) {
      lastError = error;
      // Auth, credit and rate-limit failures will not improve with a different format.
      if ([401, 402, 403].includes(error?.status)) throw error;
    }
  }
  throw lastError;
  };

  let failure;
  for (const model of models) {
    try {
      return await run(model);
    } catch (error) {
      failure = error;
      console.error(`[ai] ${model} failed:`, error?.message || error);
      // A bad key or an empty account fails the same way on every model.
      if ([401, 402].includes(error?.status)) break;
    }
  }
  throw failure;
}

// Accepts plain JSON, JSON inside a code fence, or JSON surrounded by prose.
function parseJson(text) {
  const trimmed = String(text || "").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

const integrations = { Core: { InvokeLLM: invokeLLM } };

export function createClientFromRequest(request) {
  const authorization = request.headers.get("authorization");
  const userHeaders = { Authorization: authorization || `Bearer ${SUPABASE_ANON_KEY}` };
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  // The visitor's session rides along so records the server creates for them are theirs.
  const serviceHeaders = serviceKey
    ? { Authorization: authorization || `Bearer ${SUPABASE_ANON_KEY}`, "x-internal-secret": serviceKey }
    : { Authorization: `Bearer ${SUPABASE_ANON_KEY}` };
  const asUser = caller(userHeaders);
  const asService = withCache(caller(serviceHeaders));
  return {
    entities: entityClient(asUser),
    integrations,
    auth: { me: () => asUser("me") },
    asServiceRole: { entities: entityClient(asService), integrations },
  };
}
