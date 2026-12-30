import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker/index.js";

const SHARED = "SHARED-KEY-123";
const limiter = (ok = true) => ({ calls: [], async limit(o) { this.calls.push(o); return { success: ok }; } });

let upstream; // recorded upstream calls
let upstreamReply;
const realFetch = globalThis.fetch;

function env(over = {}) {
  return {
    SIWAR_KEY: SHARED,
    ASSETS: { fetch: async () => new Response("<html>page</html>", { headers: { "content-type": "text/html" } }) },
    SIWAR_KEY_2: SHARED + "-2",
    SIWAR_KEY_3: SHARED + "-3",
    OPEN_LIMITER: limiter(),
    ...over,
  };
}
// Carries the caller's own key; anonymous() is the same request without one.
const req = (path, init = {}) =>
  new Request("https://x.workers.dev" + path, { ...init, headers: { "cf-connecting-ip": "1.2.3.4", apikey: "MINE", ...(init.headers || {}) } });
const anonymous = (path) => new Request("https://x.workers.dev" + path, { headers: { "cf-connecting-ip": "1.2.3.4" } });

beforeEach(() => {
  upstream = [];
  upstreamReply = () => new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
  globalThis.fetch = async (url, init) => {
    upstream.push({ url: String(url), init });
    return upstreamReply();
  };
});
test.after(() => { globalThis.fetch = realFetch; });

const PUB = "/api/v1/external/public/lexicons";

// ---- open access
test("fetch_AnonymousPagesAndSpec_Returns200", async () => {
  for (const p of ["/", "/demo", "/api/spec"]) {
    const r = await worker.fetch(anonymous(p), env());
    assert.equal(r.status, 200, p);
  }
});

// ---- method + allowlist
test("proxy_NonGet_Returns405", async () => {
  for (const m of ["POST", "PUT", "DELETE", "PATCH"]) {
    const r = await worker.fetch(req(PUB, { method: m }), env());
    assert.equal(r.status, 405, m);
  }
  assert.equal(upstream.length, 0);
});
test("proxy_AllowedPublicAndPrivate_Forwarded", async () => {
  for (const p of [PUB, "/api/v1/external/private/search?query=a&lexiconIds=1"]) {
    const r = await worker.fetch(req(p), env());
    assert.equal(r.status, 200, p);
  }
  assert.equal(upstream.length, 2);
  assert.ok(upstream.every((u) => u.url.startsWith("https://siwar.ksaa.gov.sa/api/v1/external/")));
});
test("proxy_PathsOutsideAllowlist_Return404NeverFetched", async () => {
  const bad = [
    "/api/other",
    "/api/",
    "/api",
    "/api/v1/external/",
    "/api/v1/external/admin/x",
    "/api/v1/external/public/../../admin",
    "/api/v1/external/public/%2e%2e/admin",
    "/api/v1/external/public/%2E%2E/admin",
    "/api/v1/external/public//lexicons",
    "/api/v1/external/public/a%2fb",
    "/api/v1/external/public/a%5cb",
    "/api/v1/external/public/a%5Cb",
    "/api/v1/internal/public/lexicons",
    "/api/https://evil.com/x",
  ];
  for (const p of bad) {
    const r = await worker.fetch(req(p), env());
    assert.equal(r.status, 404, p);
  }
  assert.equal(upstream.length, 0);
});
// WHATWG URL rewrites a raw backslash to "/" before the Worker sees it, so it can only land inside the allowlist.
test("proxy_RawBackslash_NormalisedByUrlParserStaysInsideAllowlist", async () => {
  await worker.fetch(req("/api/v1/external/public/a\\b"), env());
  assert.equal(upstream[0].url, "https://siwar.ksaa.gov.sa/api/v1/external/public/a/b");
});
test("proxy_QueryDotsAreFine_NotTreatedAsTraversal", async () => {
  const r = await worker.fetch(req(PUB + "?query=a..b"), env());
  assert.equal(r.status, 200);
});
test("proxy_Spec_FetchesFixedUpstreamWithoutKeyOrLimit", async () => {
  const e = env();
  const r = await worker.fetch(req("/api/spec"), e);
  assert.equal(r.status, 200);
  assert.equal(upstream[0].url, "https://siwar.ksaa.gov.sa/api-external-json");
  assert.equal(upstream[0].init.headers.apikey, undefined);
  assert.equal(e.OPEN_LIMITER.calls[0].key, "1.2.3.4");
});

// ---- key handling: callers bring their own, the Worker adds none even if secrets are still set
test("proxy_NoUserKey_Returns401AndNeverCallsSiwar", async () => {
  for (const p of [PUB, "/api/v1/external/private/search?query=a"]) {
    const r = await worker.fetch(anonymous(p), env());
    assert.equal(r.status, 401, p);
    assert.match((await r.json()).error, /siwar\.ksaa\.gov\.sa\/developers/);
  }
  assert.equal(upstream.length, 0);
});
test("proxy_UserKey_ForwardedAndRateLimited", async () => {
  const e = env();
  await worker.fetch(req(PUB), e);
  assert.equal(upstream[0].init.headers.apikey, "MINE");
  assert.equal(e.OPEN_LIMITER.calls[0].key, "1.2.3.4");
});
test("proxy_UserKeyRefused_PassedThroughWithoutRetry", async () => {
  upstreamReply = () => new Response("limit", { status: 401 });
  const r = await worker.fetch(req(PUB), env());
  assert.equal(r.status, 401);
  assert.equal(await r.text(), "limit");
  assert.equal(upstream.length, 1);
});
for (const [name, request] of [["OwnKey", () => req(PUB)], ["Spec", () => anonymous("/api/spec")]]) {
  test(`proxy_${name}OverOpenLimit_Returns429`, async () => {
    const r = await worker.fetch(request(), env({ OPEN_LIMITER: limiter(false) }));
    assert.equal(r.status, 429);
    assert.ok(r.headers.get("retry-after"));
    assert.equal(upstream.length, 0);
  });
}

// ---- header stripping
test("proxy_AuthAndCookiesNotForwarded", async () => {
  await worker.fetch(req(PUB, { headers: { authorization: "Basic dTpw", cookie: "a=b", "x-forwarded-for": "9.9.9.9" } }), env());
  const h = Object.fromEntries(Object.entries(upstream[0].init.headers).map(([k, v]) => [k.toLowerCase(), v]));
  assert.equal(h.authorization, undefined);
  assert.equal(h.cookie, undefined);
  assert.equal(h["x-forwarded-for"], undefined);
  assert.equal(upstream[0].init.method, "GET");
});
test("proxy_UpstreamSetCookieNotForwarded", async () => {
  upstreamReply = () => new Response("{}", { headers: { "set-cookie": "s=1", "content-type": "application/json" } });
  const r = await worker.fetch(req(PUB), env());
  assert.equal(r.headers.get("set-cookie"), null);
  assert.equal(r.headers.get("cache-control"), "no-store");
});

// ---- encoding
test("proxy_ArabicQuery_RoundTripsPercentEncoded", async () => {
  await worker.fetch(req("/api/v1/external/public/root?query=" + encodeURIComponent("محرك")), env());
  assert.equal(upstream[0].url, "https://siwar.ksaa.gov.sa/api/v1/external/public/root?query=%D9%85%D8%AD%D8%B1%D9%83");
});
test("proxy_RawArabicInUrl_StillEncodedUpstream", async () => {
  await worker.fetch(req("/api/v1/external/public/root?query=محرك"), env());
  assert.equal(upstream[0].url, "https://siwar.ksaa.gov.sa/api/v1/external/public/root?query=%D9%85%D8%AD%D8%B1%D9%83");
});

// ---- upstream errors
test("proxy_UpstreamErrorStatuses_PassedThroughWithRawBody", async () => {
  for (const s of [401, 403, 429, 500, 503]) {
    upstreamReply = () => new Response('{"msg":"raw' + s + '"}', { status: s, headers: { "content-type": "application/json" } });
    const r = await worker.fetch(req(PUB), env());
    assert.equal(r.status, s);
    assert.equal(await r.text(), '{"msg":"raw' + s + '"}');
  }
});
test("proxy_UpstreamTimeout_Returns504", async () => {
  globalThis.fetch = async (u, init) => {
    upstream.push({ url: String(u), init });
    throw new DOMException("t", "TimeoutError");
  };
  const r = await worker.fetch(req(PUB), env());
  assert.equal(r.status, 504);
  assert.match(await r.text(), /timed out after 30s/);
});
test("proxy_UpstreamCall_HasAbortSignal", async () => {
  await worker.fetch(req(PUB), env());
  assert.ok(upstream[0].init.signal instanceof AbortSignal);
});
test("proxy_UpstreamCall_DoesNotFollowRedirectsSoKeyStaysOnSiwar", async () => {
  await worker.fetch(req(PUB), env());
  assert.equal(upstream[0].init.redirect, "manual");
});
test("proxy_UpstreamNetworkError_Returns502", async () => {
  globalThis.fetch = async () => { throw new TypeError("net"); };
  const r = await worker.fetch(req(PUB), env());
  assert.equal(r.status, 502);
});

// ---- truncation
test("proxy_BodyOver1MB_TruncatedAndFlagged", async () => {
  const big = "a".repeat(1024 * 1024 + 500);
  upstreamReply = () => new Response(big, { headers: { "content-type": "application/json" } });
  const r = await worker.fetch(req(PUB), env());
  assert.equal(r.headers.get("x-truncated"), "1");
  assert.equal((await r.arrayBuffer()).byteLength, 1024 * 1024);
});
test("proxy_BodyUnder1MB_NotFlagged", async () => {
  const r = await worker.fetch(req(PUB), env());
  assert.equal(r.headers.get("x-truncated"), null);
  assert.equal(await r.text(), '{"ok":true}');
});
test("proxy_FullHeader_LiftsTruncation", async () => {
  const big = "a".repeat(1024 * 1024 + 500);
  upstreamReply = () => new Response(big);
  const r = await worker.fetch(req(PUB, { headers: { "x-full": "1" } }), env());
  assert.equal(r.headers.get("x-truncated"), null);
  assert.equal((await r.arrayBuffer()).byteLength, big.length);
});

// ---- canonical host redirect (old workers.dev URL -> custom domain)
const CANON = "siwar-explorer.itqan.dev";
const at = (host, path = "/", init = {}) => new Request("https://" + host + path, init);

test("redirect_WorkersDevHost_301ToCanonical", async () => {
  const r = await worker.fetch(at("siwar-explorer.an-alshayea.workers.dev", "/demo?x=1#3"), env({ CANONICAL_HOST: CANON }));
  assert.equal(r.status, 301);
  assert.equal(r.headers.get("location"), "https://" + CANON + "/demo?x=1");
  assert.equal(upstream.length, 0);
});
test("redirect_ApiPathOnWorkersDev_KeepsPathAndQuery", async () => {
  const r = await worker.fetch(at("a.b.workers.dev", PUB + "?q=%D9%83"), env({ CANONICAL_HOST: CANON }));
  assert.equal(r.headers.get("location"), "https://" + CANON + PUB + "?q=%D9%83");
  assert.equal(upstream.length, 0);
});
test("redirect_CanonicalHost_Served", async () => {
  const r = await worker.fetch(at(CANON), env({ CANONICAL_HOST: CANON }));
  assert.equal(r.status, 200);
});
test("redirect_NotConfigured_NoRedirect", async () => {
  const r = await worker.fetch(at("a.b.workers.dev"), env());
  assert.equal(r.status, 200);
});
test("redirect_NonWorkersDevHosts_NoRedirect", async () => {
  for (const h of ["localhost:8787", "notworkers.dev", "a.workers.dev.evil.com"]) {
    const r = await worker.fetch(at(h), env({ CANONICAL_HOST: CANON }));
    assert.equal(r.status, 200, h);
  }
});
test("redirect_DoubleSlashPath_StaysOnCanonicalHost", async () => {
  const r = await worker.fetch(at("a.b.workers.dev", "//evil.com/x"), env({ CANONICAL_HOST: CANON }));
  assert.equal(new URL(r.headers.get("location")).host, CANON);
});
