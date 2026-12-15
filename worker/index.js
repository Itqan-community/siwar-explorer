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

async function sha256(s) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
}

// Hash both sides so length never leaks, then compare without early exit.
async function passwordMatches(given, expected) {
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function basicPassword(header) {
  const m = /^Basic (\S+)$/.exec(header || "");
  if (!m) return null;
  let decoded;
  try {
    decoded = new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
  const i = decoded.indexOf(":");
  return i < 0 ? null : decoded.slice(i + 1);
}

const challenge = () =>
  new Response("Unauthorized", {
    status: 401,
    headers: { "www-authenticate": 'Basic realm="Siwar Explorer", charset="UTF-8"', "cache-control": "no-store" },
  });

async function gate(request, env, ip) {
  if (!env.GATE_PASSWORD) return json(500, "Gate not configured");
  const given = basicPassword(request.headers.get("authorization"));
  if (given !== null && (await passwordMatches(given, env.GATE_PASSWORD))) return null;
  // The limiter is only a speed bump: it is charged on misses and not consulted on hits,
  // so a long random GATE_PASSWORD is what actually stops guessing.
  const { success } = await env.GATE_LIMITER.limit({ key: ip });
  if (!success) return json(429, "Too many failed attempts", { "retry-after": "60" });
  return challenge();
}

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

async function proxy(request, env, url, ip) {
  const isSpec = url.pathname === "/api/spec";
  const rawPath = request.url.replace(/^[a-z]+:\/\/[^/]+/i, "").split(/[?#]/)[0];
  if (!isSpec && (UNSAFE_PATH.test(rawPath) || !API_PATH.test(url.pathname))) return json(404, "Not found");

  const headers = { accept: "application/json" };
  if (!isSpec) {
    const own = request.headers.get("apikey");
    if (own) {
      headers.apikey = own;
    } else {
      if (!env.SIWAR_KEY) return json(500, "Shared key not configured");
      const { success } = await env.SHARED_LIMITER.limit({ key: ip });
      if (!success) return json(429, "Rate limited", { "retry-after": "60" });
      headers.apikey = env.SIWAR_KEY;
    }
  }

  // URL re-serialises the query, percent-encoding any raw Arabic as UTF-8.
  const target = isSpec ? SPEC_URL : UPSTREAM + url.pathname + url.search;
  let res;
  try {
    res = await fetch(target, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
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
    const denied = await gate(request, env, ip);
    if (denied) return denied;

    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      if (request.method !== "GET") return json(405, "Method not allowed", { allow: "GET" });
      return proxy(request, env, url, ip);
    }
    return env.ASSETS.fetch(request);
  },
};
