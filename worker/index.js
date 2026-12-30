const UPSTREAM = "https://siwar.ksaa.gov.sa";
const SPEC_URL = UPSTREAM + "/api-external-json";
const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 30_000;
const API_PATH = /^\/api\/v1\/external\/(public|private)\/[\w\-\/%]+$/;
// Anything that could escape the allowlist once decoded or normalised.
const UNSAFE_PATH = /(\.\.|%2e|%2f|%5c|\\|\/\/)/i;

const json = (status, error, extra = {}) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });

async function readCapped(res, full) {
  if (full || !res.body) return { body: res.body, truncated: false };
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > MAX_BYTES) {
      chunks.push(value.slice(0, MAX_BYTES - size));
      size = MAX_BYTES;
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    size += value.length;
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return { body: out, truncated };
}

// A shared key that Siwar refuses (quota spent, rate limited, revoked) rests for a while and the next one is used.
const COOLDOWN_MS = 10 * 60_000;
const KEY_REFUSED = new Set([401, 429]); // not 403: private/* answers that to any public-tier key
// ponytail: per-isolate memory, so each new isolate spends one call finding a dead key. Use KV if that matters.
const restingUntil = new Map(); // secret name -> timestamp

// Healthy keys first in configured order, then the ones that have rested longest.
function sharedKeys(env) {
  const now = Date.now();
  const rest = (name) => (restingUntil.get(name) > now ? restingUntil.get(name) : 0);
  return ["SIWAR_KEY", "SIWAR_KEY_2", "SIWAR_KEY_3"].filter((name) => env[name]).sort((a, b) => rest(a) - rest(b));
}

async function proxy(request, env, url, ip) {
  const isSpec = url.pathname === "/api/spec";
  const rawPath = request.url.replace(/^[a-z]+:\/\/[^/]+/i, "").split(/[?#]/)[0];
  if (!isSpec && (UNSAFE_PATH.test(rawPath) || !API_PATH.test(url.pathname))) return json(404, "Not found");

  const headers = { accept: "application/json" };
  const own = isSpec ? null : request.headers.get("apikey");
  const shared = !isSpec && !own;
  const keys = shared ? sharedKeys(env) : [];
  if (shared && !keys.length) return json(500, "Shared key not configured");
  // Spec and own-key calls don't spend the shared key, but still must not turn the Worker into an unmetered relay.
  const { success } = await (shared ? env.SHARED_LIMITER : env.OPEN_LIMITER).limit({ key: ip });
  if (!success) return json(429, "Rate limited", { "retry-after": "60" });
  if (own) headers.apikey = own;

  // URL re-serialises the query, percent-encoding any raw Arabic as UTF-8.
  const target = isSpec ? SPEC_URL : UPSTREAM + url.pathname + url.search;
  let res;
  const send = () => fetch(target, { method: "GET", headers: { ...headers }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
  try {
    if (!shared) res = await send();
    for (const [i, name] of keys.entries()) {
      headers.apikey = env[name];
      res = await send();
      if (!KEY_REFUSED.has(res.status)) {
        restingUntil.delete(name);
        break;
      }
      restingUntil.set(name, Date.now() + COOLDOWN_MS);
      if (i < keys.length - 1) await res.body?.cancel();
    }
  } catch (e) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") return json(504, "Siwar is unavailable (timed out after 30s)");
    return json(502, "Siwar is unavailable");
  }

  const { body, truncated } = await readCapped(res, request.headers.get("x-full") === "1");
  const out = {
    "content-type": res.headers.get("content-type") || "application/octet-stream",
    "cache-control": "no-store",
  };
  if (truncated) out["x-truncated"] = "1";
  return new Response(body, { status: res.status, headers: out });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Old *.workers.dev bookmarks go to the custom domain. Target comes from config only, never from the request.
    if (env.CANONICAL_HOST && url.hostname.endsWith(".workers.dev") && url.host !== env.CANONICAL_HOST) {
      return Response.redirect(`https://${env.CANONICAL_HOST}${url.pathname}${url.search}`, 301);
    }

    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      if (request.method !== "GET") return json(405, "Method not allowed", { allow: "GET" });
      return proxy(request, env, url, ip);
    }
    return env.ASSETS.fetch(request);
  },
};
