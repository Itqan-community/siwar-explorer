// Compares Siwar's fuzzy `public/root` endpoint with Quran morphology roots
// (gold-roots.json) using both the historical "most frequent root" baseline
// and the deterministic re-ranking in rerank-roots.mjs.
//
// Both methods evaluate the exact same API response in memory. Live responses,
// lemmas and candidate sets are never written to disk or reused across runs.
//
// Usage:
//   SIWAR_KEY=<your key> node benchmark/run.mjs
//   SIWAR_BASE_URL=https://siwar-explorer.itqan.dev node benchmark/run.mjs
// The direct key and proxy modes are mutually exclusive. A key is never sent
// to a custom base URL.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rankRoots, pickTopRoot } from "./rerank-roots.mjs";

export const DEFAULT_BASE_URL = "https://siwar.ksaa.gov.sa";
export const ROOT_PATH = "/api/v1/external/public/root";
export const DEFAULT_PACING_MS = 1200;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_MS = 1000;
export const DEFAULT_MAX_RETRY_WAIT_MS = 30_000;

// Historical evaluation folding: compare roots on a folded form so hamza/alef
// spellings and spacing do not affect the root identity check.
export function foldRoot(value) {
  return (value || "")
    .replace(/\s+/g, "")
    .replace(/[\u0623\u0625\u0622\u0621]/g, "\u0627")
    .replace(/\u0624/g, "\u0648")
    .replace(/\u0626/g, "\u064A")
    .replace(/\u0649/g, "\u064A");
}

// Historical baseline: the most frequent folded root among returned candidates.
// Stable sort preserves first appearance order for equal counts.
export function baselineRanking(candidates) {
  const count = new Map();
  const first = new Map();
  const shown = new Map();
  if (!Array.isArray(candidates)) return [];
  for (let i = 0; i < candidates.length; i++) {
    const h = candidates[i];
    if (!h || typeof h.root !== "string" || !h.root.trim()) continue;
    const key = foldRoot(h.root);
    if (!key) continue;
    if (!count.has(key)) {
      first.set(key, i);
      shown.set(key, h.root);
    }
    count.set(key, (count.get(key) || 0) + 1);
  }
  return [...count]
    .map(([key, n]) => ({ key, root: shown.get(key), count: n, firstIndex: first.get(key) }))
    .sort((a, b) => b.count - a.count || a.firstIndex - b.firstIndex)
    .map((x, i) => ({ ...x, rank: i + 1 }));
}

export function baselineTopRoot(candidates) {
  return baselineRanking(candidates)[0]?.root || "";
}

export class AuthError extends Error {
  constructor(status) {
    super(`Siwar authentication failed (HTTP ${status})`);
    this.name = "AuthError";
    this.status = status;
  }
}

function parseRetryAfter(value, now) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(value);
  if (!Number.isNaN(at)) return Math.max(0, at - now());
  return null;
}

export function sanitizeEndpointUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(value);
    return `${u.protocol}//${u.host}`;
  } catch {
    return "invalid-url";
  }
}

const HTTP_ERROR_CODES = new Set(["http_error", "server_error", "rate_limited", "request_timeout"]);

// Classify a row by response outcome without treating technical failures as
// missing candidates. Candidate presence is only evaluated for outcome "ok".
// A 2xx status with a body-transfer error is a network failure, not HTTP.
export function classifyRowStatus(row) {
  if (!row || row.outcome !== "ok") {
    if (row?.outcome === "malformed") return "malformed";
    const status = row?.status || 0;
    const non2xx = status > 0 && (status < 200 || status >= 300);
    if (non2xx || HTTP_ERROR_CODES.has(row?.error)) return "http_failure";
    return "network_failure";
  }
  if (row.empty || (row.hitCount || 0) === 0) return "empty";
  if (row.isRooted === false) return "responded";
  return row.inAny ? "present" : "missing";
}

export function rowStatusLabel(row) {
  const status = classifyRowStatus(row);
  if (row && row.outcome !== "ok" && row.retriesExhausted) return `${status} (retries exhausted)`;
  return status;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function endpointHostname(endpoint) {
  try {
    return endpoint ? new URL(endpoint).hostname : "";
  } catch {
    return "";
  }
}

// Transport statement derived from the actual execution mode. Never includes
// credentials, full endpoint URLs or query parameters. A loopback endpoint is
// a local proxy, not proof of mock data; only explicit --simulated runs are mocked.
export function transportLimitation({ mode, endpoint, fullResponse = false } = {}) {
  if (mode === "mocked") {
    return "This report was produced from simulated responses returned by an explicit mock data source. No live API measurements were performed.";
  }
  if (mode === "offline") {
    return "This report was produced from offline fixtures. No live API measurements were performed.";
  }
  if (mode === "direct") {
    return "Live requests in this run went directly to the official Siwar API using the personal API key and pacing. No proxy was used and no `x-full` header was sent.";
  }
  if (mode === "proxy") {
    const header = fullResponse ? " and `x-full: 1`" : "";
    if (endpoint === "https://siwar-explorer.itqan.dev") {
      return `Live requests in this run went through the public project proxy with pacing${header}. Direct \`SIWAR_KEY\` access is covered by mocked tests only.`;
    }
    if (LOCAL_HOSTS.has(endpointHostname(endpoint))) {
      return `Requests in this run went through a local development proxy endpoint with pacing${header}. Upstream provenance is not verified.`;
    }
    return `Requests in this run went through a custom key-injecting proxy endpoint with pacing${header}. Upstream provenance is not verified.`;
  }
  return "Transport mode was not recorded in this report.";
}

function validateCandidates(body) {
  if (!Array.isArray(body)) return "response is not an array";
  for (const [i, item] of body.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return `item ${i} is not an object`;
    for (const field of ["root", "lemma", "lexiconName"]) {
      if (typeof item[field] !== "string") return `item ${i} has no string field "${field}"`;
    }
  }
  return null;
}

// Resolve endpoint and credentials before reading the dataset or requesting.
export function resolveClientConfig(env = process.env) {
  const key = env.SIWAR_KEY || null;
  const baseOverride = env.SIWAR_BASE_URL || null;
  if (key && baseOverride) {
    throw new Error("Conflicting configuration: set either SIWAR_KEY or SIWAR_BASE_URL, not both.");
  }
  if (!key && !baseOverride) {
    throw new Error("Set SIWAR_KEY for direct Siwar access or SIWAR_BASE_URL for a key-injecting proxy.");
  }
  return key
    ? { mode: "direct", baseUrl: DEFAULT_BASE_URL, apiKey: key }
    : { mode: "proxy", baseUrl: baseOverride, apiKey: null };
}

// Bounded-retry client. Fetch, sleep and clock are injectable for tests.
// Direct mode sends the key only to the default Siwar origin and does not
// follow redirects. Proxy mode never receives a key.
export function createClient({
  mode = null,
  baseUrl = null,
  apiKey = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  maxRetryWaitMs = DEFAULT_MAX_RETRY_WAIT_MS,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  fullResponse,
} = {}) {
  const effectiveMode = mode ?? (apiKey ? "direct" : "proxy");
  if (effectiveMode !== "direct" && effectiveMode !== "proxy") {
    throw new Error("Invalid client mode: use direct or proxy.");
  }
  const candidateBase = String(baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  if (effectiveMode === "direct") {
    if (!apiKey) throw new Error("Direct mode requires an API key.");
    if (candidateBase !== DEFAULT_BASE_URL) {
      throw new Error("Direct mode cannot use a custom base URL; use proxy mode without SIWAR_KEY.");
    }
  } else if (apiKey) {
    throw new Error("Proxy mode must not receive an API key.");
  }
  const sendFullHeader = fullResponse ?? effectiveMode === "proxy";
  const followRedirects = effectiveMode !== "direct";

  async function requestRoots(query) {
    const url = `${candidateBase}${ROOT_PATH}?query=${encodeURIComponent(query)}`;
    const headers = { accept: "application/json" };
    if (effectiveMode === "direct") headers.apikey = apiKey;
    if (sendFullHeader) headers["x-full"] = "1";
    const backoff = (attempt) => Math.min(maxRetryWaitMs, retryBaseMs * 2 ** attempt);
    let attempts = 0;
    let lastError = "request failed";
    let lastStatus = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts += 1;
      let res;
      try {
        res = await fetchImpl(url, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(timeoutMs),
          redirect: followRedirects ? "follow" : "manual",
        });
      } catch (err) {
        const timeout = err?.name === "TimeoutError" || err?.name === "AbortError";
        lastError = timeout ? "timeout" : "network_error";
        lastStatus = 0;
        if (attempt < maxRetries) {
          await sleep(backoff(attempt));
          continue;
        }
        return { outcome: "api_error", status: 0, error: lastError, attempts, retriesExhausted: attempt > 0 };
      }

      const status = res.status;
      lastStatus = status;
      if (status === 401 || status === 403) {
        const err = new AuthError(status);
        err.attempts = attempts;
        throw err;
      }
      if (status === 429 || status === 408 || status >= 500) {
        lastError = status === 429 ? "rate_limited" : status === 408 ? "request_timeout" : "server_error";
        if (attempt < maxRetries) {
          const retryAfter = parseRetryAfter(res.headers.get("retry-after"), now);
          const wait = retryAfter === null ? backoff(attempt) : retryAfter;
          await sleep(Math.min(maxRetryWaitMs, Math.max(0, wait)));
          continue;
        }
        return { outcome: "api_error", status, error: lastError, attempts, retriesExhausted: attempt > 0 };
      }
      if (status < 200 || status >= 300) {
        return { outcome: "api_error", status, error: "http_error", attempts, retriesExhausted: false };
      }

      let body;
      try {
        body = await res.json();
      } catch (err) {
        const syntax = err instanceof SyntaxError || err?.name === "SyntaxError";
        if (syntax) return { outcome: "malformed", status, error: "invalid_json", attempts, retriesExhausted: false };
        const timeout = err?.name === "TimeoutError" || err?.name === "AbortError";
        lastError = timeout ? "timeout" : "network_error";
        if (attempt < maxRetries) {
          await sleep(backoff(attempt));
          continue;
        }
        return { outcome: "api_error", status, error: lastError, attempts, retriesExhausted: attempt > 0 };
      }

      const invalid = validateCandidates(body);
      if (invalid) return { outcome: "malformed", status, error: invalid, attempts, retriesExhausted: false };
      return { outcome: "ok", status, hits: body, attempts, retriesExhausted: false };
    }
    return { outcome: "api_error", status: lastStatus, error: lastError, attempts, retriesExhausted: false };
  }

  return { mode: effectiveMode, endpoint: sanitizeEndpointUrl(candidateBase), fullResponse: sendFullHeader, requestRoots };
}

function pct(n, d) {
  return d ? `${((100 * n) / d).toFixed(1)}%` : "n/a";
}

// Pure metric calculation from in-memory rows. Exported for tests.
// Each row: { text, root, isRooted, outcome, hitCount, empty,
//             baselineExact, newExact, inAny, baselineTop, newTop,
//             baselineRank, newRank, newTopTie, selectedRoot }
export function computeMetrics(
  rows,
  { totalReferenceEntries = rows.length, httpAttempts = 0, retryAttempts = 0, uniqueQueryWords } = {},
) {
  const rooted = rows.filter((r) => r.isRooted);
  const noRoot = rows.filter((r) => !r.isRooted);
  const valid = (r) => r.outcome === "ok";
  const evaluatedRooted = rooted.filter(valid);
  const baselineCorrect = rooted.filter((r) => r.baselineExact).length;
  const newCorrect = rooted.filter((r) => r.newExact).length;
  const inAny = evaluatedRooted.filter((r) => r.inAny).length;
  const conditionalNew = evaluatedRooted.filter((r) => r.inAny && r.newExact).length;
  const conditionalBaseline = evaluatedRooted.filter((r) => r.inAny && r.baselineExact).length;
  const corrected = rooted.filter((r) => !r.baselineExact && r.newExact).length;
  const regressed = rooted.filter((r) => r.baselineExact && !r.newExact).length;
  const unchangedCorrect = rooted.filter((r) => r.baselineExact && r.newExact).length;
  const unchangedIncorrect = rooted.filter((r) => !r.baselineExact && !r.newExact).length;
  const empty = evaluatedRooted.filter((r) => r.empty).length;
  const missing = evaluatedRooted.filter((r) => !r.empty && !r.inAny).length;
  const technicalFailures = rooted.filter((r) => !valid(r)).length;
  const apiFailures = rooted.filter((r) => r.outcome === "api_error").length;
  const malformed = rooted.filter((r) => r.outcome === "malformed").length;
  const httpFailures = rooted.filter((r) => !valid(r) && classifyRowStatus(r) === "http_failure").length;
  const networkFailures = rooted.filter((r) => !valid(r) && classifyRowStatus(r) === "network_failure").length;
  const exhaustedRetries = rooted.filter((r) => !valid(r) && r.retriesExhausted).length;
  const ambiguous = rooted.filter((r) => valid(r) && !r.empty && r.newTopTie).length;
  const top3Baseline = rooted.filter((r) => Number.isFinite(r.baselineRank) && r.baselineRank <= 3).length;
  const top3New = rooted.filter((r) => Number.isFinite(r.newRank) && r.newRank <= 3).length;
  const mrrBaseline = rooted.length
    ? rooted.reduce((s, r) => s + (Number.isFinite(r.baselineRank) ? 1 / r.baselineRank : 0), 0) / rooted.length
    : 0;
  const mrrNew = rooted.length
    ? rooted.reduce((s, r) => s + (Number.isFinite(r.newRank) ? 1 / r.newRank : 0), 0) / rooted.length
    : 0;
  const abaa = foldRoot("\u0621 \u0628 \u0621");
  const abaaIncorrectBaselineAll = rows.filter(
    (r) => foldRoot(r.baselineTop) === abaa && !(r.isRooted && r.baselineExact),
  ).length;
  const abaaIncorrectNewAll = rows.filter(
    (r) => foldRoot(r.newTop) === abaa && !(r.isRooted && r.newExact),
  ).length;
  const abaaIncorrectBaselineRooted = rooted.filter(
    (r) => foldRoot(r.baselineTop) === abaa && !r.baselineExact,
  ).length;
  const abaaIncorrectNewRooted = rooted.filter(
    (r) => foldRoot(r.newTop) === abaa && !r.newExact,
  ).length;
  const noRootWithCandidates = noRoot.filter((r) => valid(r) && r.hitCount > 0).length;
  const noRootWithSelected = noRoot.filter((r) => valid(r) && r.hitCount > 0 && r.selectedRoot).length;

  return {
    total_reference_entries: totalReferenceEntries,
    distinct_pairs: rows.length,
    comparable_rooted_entries: rooted.length,
    no_root_entries: noRoot.length,
    unique_query_words: uniqueQueryWords ?? new Set(rows.map((r) => r.text)).size,
    http_attempts: httpAttempts,
    retry_attempts: retryAttempts,
    api_coverage: pct(rows.filter((r) => valid(r)).length, rows.length),
    baseline_correct: baselineCorrect,
    baseline_top1_accuracy: pct(baselineCorrect, rooted.length),
    new_correct: newCorrect,
    new_top1_accuracy: pct(newCorrect, rooted.length),
    absolute_improvement_pp: rooted.length
      ? ((100 * (newCorrect - baselineCorrect)) / rooted.length).toFixed(1)
      : "n/a",
    evaluated_rooted_entries: evaluatedRooted.length,
    successful_missing_rooted: missing,
    correct_root_present: inAny,
    correct_root_present_rate: pct(inAny, evaluatedRooted.length),
    conditional_new_accuracy: pct(conditionalNew, inAny),
    conditional_baseline_accuracy: pct(conditionalBaseline, inAny),
    corrected,
    regressed,
    unchanged_correct: unchangedCorrect,
    unchanged_incorrect: unchangedIncorrect,
    empty_responses: empty,
    technical_failures: technicalFailures,
    api_failures: apiFailures,
    http_failures: httpFailures,
    network_failures: networkFailures,
    exhausted_retries: exhaustedRetries,
    malformed_responses: malformed,
    ambiguous_results: ambiguous,
    abaa_incorrect_baseline_all: abaaIncorrectBaselineAll,
    abaa_incorrect_new_all: abaaIncorrectNewAll,
    abaa_incorrect_baseline_rooted: abaaIncorrectBaselineRooted,
    abaa_incorrect_new_rooted: abaaIncorrectNewRooted,
    baseline_top3_accuracy: pct(top3Baseline, rooted.length),
    new_top3_accuracy: pct(top3New, rooted.length),
    baseline_mrr: mrrBaseline.toFixed(4),
    new_mrr: mrrNew.toFixed(4),
    no_root_total: noRoot.length,
    no_root_with_candidates: noRootWithCandidates,
    no_root_with_selected_root: noRootWithSelected,
    baseline_rate_num: baselineCorrect,
    new_rate_num: newCorrect,
    rooted_denominator: rooted.length,
  };
}

async function main() {
  const num = (name, fallback) => {
    const v = process.env[name];
    if (v === undefined || v === "") return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
    return n;
  };
  const config = resolveClientConfig(process.env);
  // Explicit opt-in for local tests that return simulated responses.
  const simulated = process.argv.slice(2).includes("--simulated");
  if (simulated && config.mode !== "proxy") {
    throw new Error("--simulated requires proxy mode with an explicit SIWAR_BASE_URL.");
  }
  const client = createClient({
    mode: config.mode,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    timeoutMs: num("SIWAR_TIMEOUT_MS", DEFAULT_TIMEOUT_MS),
    maxRetries: num("SIWAR_MAX_RETRIES", DEFAULT_MAX_RETRIES),
    retryBaseMs: num("SIWAR_RETRY_BASE_MS", DEFAULT_RETRY_BASE_MS),
    maxRetryWaitMs: num("SIWAR_MAX_RETRY_WAIT_MS", DEFAULT_MAX_RETRY_WAIT_MS),
  });
  const pacingMs = num("SIWAR_PACING_MS", DEFAULT_PACING_MS);
  const goldPath = process.env.GOLD_ROOTS_PATH || fileURLToPath(new URL("./gold-roots.json", import.meta.url));
  const gold = JSON.parse(readFileSync(goldPath, "utf8"));
  const distinct = [...new Map(gold.words.map((w) => [w.text + "|" + (w.root || ""), w])).values()];
  const uniqueWords = [...new Set(distinct.map((w) => w.text))];

  let httpAttempts = 0;
  let retryAttempts = 0;
  const byWord = new Map();
  for (let i = 0; i < uniqueWords.length; i++) {
    const word = uniqueWords[i];
    if (i > 0 && pacingMs > 0) await new Promise((resolve) => setTimeout(resolve, pacingMs));
    const res = await client.requestRoots(word);
    httpAttempts += res.attempts || 0;
    retryAttempts += Math.max(0, (res.attempts || 0) - 1);
    byWord.set(word, res);
  }

  const rows = [];
  for (const w of distinct) {
    const res = byWord.get(w.text);
    const isRooted = !!w.root;
    const goldKey = foldRoot(w.root || "");
    const outcome = res?.outcome || "api_error";
    const base = {
      ...w,
      isRooted,
      outcome,
      hitCount: 0,
      empty: false,
      error: res?.error || "",
      status: res?.status ?? 0,
      attempts: res?.attempts || 0,
      retriesExhausted: !!res?.retriesExhausted,
    };
    if (outcome !== "ok") {
      rows.push({
        ...base,
        baselineExact: false,
        newExact: false,
        inAny: false,
        baselineTop: "",
        newTop: "",
        baselineRank: Infinity,
        newRank: Infinity,
        newTopTie: false,
        selectedRoot: "",
      });
      continue;
    }
    const hits = res.hits;
    const baseline = baselineRanking(hits);
    const ranked = rankRoots(hits, w.text);
    const baselineKeyList = baseline.map((x) => x.key);
    const newFoldedKeyList = ranked.map((x) => foldRoot(x.root));
    const baselineRank = goldKey ? baselineKeyList.indexOf(goldKey) + 1 : 0;
    const newRank = goldKey ? newFoldedKeyList.indexOf(goldKey) + 1 : 0;
    const baselineTop = baseline[0]?.root || "";
    const newTop = ranked[0]?.root || "";
    rows.push({
      ...base,
      hitCount: hits.length,
      empty: hits.length === 0,
      baselineExact: !!goldKey && baseline[0]?.key === goldKey,
      newExact: !!goldKey && foldRoot(newTop) === goldKey,
      inAny: !!goldKey && baselineKeyList.includes(goldKey),
      baselineTop,
      newTop,
      baselineRank: baselineRank > 0 ? baselineRank : Infinity,
      newRank: newRank > 0 ? newRank : Infinity,
      newTopTie: ranked.length >= 2 && ranked[0].score === ranked[1].score,
      selectedRoot: pickTopRoot(hits, w.text),
    });
  }

  const m = computeMetrics(rows, {
    totalReferenceEntries: gold.words.length,
    httpAttempts,
    retryAttempts,
    uniqueQueryWords: uniqueWords.length,
  });
  const correctedRows = rows.filter((r) => r.isRooted && !r.baselineExact && r.newExact);
  const regressedRows = rows.filter((r) => r.isRooted && r.baselineExact && !r.newExact);
  const remainingRows = rows.filter((r) => r.isRooted && !r.newExact);
  const remainingEvaluated = remainingRows.filter((r) => r.outcome === "ok");
  const remainingMissing = remainingEvaluated.filter((r) => !r.empty && !r.inAny);
  const remainingEmpty = remainingEvaluated.filter((r) => r.empty);
  const remainingRanking = remainingEvaluated.filter((r) => r.inAny);
  const remainingFailures = remainingRows.filter((r) => r.outcome !== "ok");
  const isPublicProxy = client.mode === "proxy" && client.endpoint === "https://siwar-explorer.itqan.dev";
  const isLocalProxy = client.mode === "proxy" && LOCAL_HOSTS.has(endpointHostname(client.endpoint));
  const runType = simulated
    ? "simulated-data run through an explicit mock endpoint, processed in memory."
    : client.mode === "direct"
      ? "live API run against the official Siwar API (direct key mode), processed in memory."
      : isPublicProxy
        ? "live API run through the public project proxy, processed in memory."
        : isLocalProxy
          ? "proxy run through a local development proxy endpoint, processed in memory."
          : "proxy run through a custom key-injecting proxy endpoint, processed in memory.";
  const transportNote = transportLimitation({
    mode: simulated ? "mocked" : client.mode,
    endpoint: client.endpoint,
    fullResponse: client.fullResponse,
  });
  const runDate = new Date().toISOString();
  const nodeVersion = process.version;

  const md = `# Siwar \`root\` vs Quran morphology roots

Gold roots: ${gold.source}. Verses: ${gold.verses.join(", ")}. ${distinct.length} distinct (word, root) pairs, queried with diacritics removed. Roots are compared after folding hamza/alef forms and removing spaces.

**Run type:** ${runType}

- **Run date (UTC):** ${runDate}
- **Node.js:** ${nodeVersion}
- **Endpoint:** \`${client.endpoint || "unknown"}\`

**Data policy:** ${simulated ? "simulated" : "live"} responses are not saved and no response cache is used. This report contains only aggregate metrics, reference words and roots from \`gold-roots.json\`, and the top-ranked root label selected for each word. Returned lemmas, full candidate lists, raw response bodies and individual candidate details are not written.

## Objective

Issue #28: test a generalizable re-ranking rule for Siwar's fuzzy \`root\` endpoint, to reduce false-positive roots such as \`ء ب ء\`, and measure before/after top-1 accuracy on the same reference sample and candidate responses.

## Reference data

Reference: \`benchmark/gold-roots.json\` (word-level roots from ${gold.source}). Verses: ${gold.verses.join(", ")}. ${gold.words.length} reference entries reduce to ${distinct.length} distinct (word, root) pairs; ${m.comparable_rooted_entries} have a reference root and ${m.no_root_entries} have no applicable root (particles, pronouns). Queries are sent with diacritics removed. The reference file is unchanged by this experiment.

## Method

### Baseline

Most frequent root among the returned candidates, counted after folding hamza/alef forms and removing spaces. Equal counts keep the first appearance order. This is the historical rule from the earlier report, not a documented Siwar ordering.

### Re-ranking

Only the query word and the returned candidate objects \`{ root, lemma, lexiconName }\` are used. The function never receives the gold root, verse id, row id, or any lookup table. There is no word-specific rule and \`ء ب ء\` is not blacklisted. For each candidate, the score is the sum of:

- **Lemma compatibility:** exact match after normalization and shadda preservation: +100 for 4+ letters, +60 for 3 letters; skeleton match (shadda ignored): +80 for 4+ letters, +45 for 3 letters, +25 for shorter; single-word containment with at least 3 letters on the shorter side: +55; otherwise 25 * ordered LCS ratio. A candidate with a valid root but a blank or whitespace-only lemma stays eligible and gets no lemma bonus. Missing or non-string lemma fields are rejected as malformed.
- **Root coverage:** +60 * (matched radicals / root length). Strong radicals must appear in order in the query. An absent weak radical (ا/و/ي) gets half credit; final alef maqsura (ى) folds to ي before the weak-letter check. Adjacent repeated radicals (gemination) may share one surface letter. All hamza variants (ء أ إ آ) are treated as strong radicals, not weak alef forms. Tatweel and zero-width presentation characters are removed before counting radicals.
- **Multi-word lemma penalty:** -80 when a single-token query has a multi-word lemma (compounds and phrases are penalized, not removed).
- **Single-word lemma bonus:** +5 for a non-empty single-token lemma.
- **Shadda mismatch penalty:** -20 when the lemma has shadda and the query does not.
- **Evidence:** +1.5 * min(distinct lexicons, 3) + 0.5 * min(raw candidate count, 5), capped at 7 so frequency cannot override linguistic compatibility.

Candidates are grouped by folded root; a group takes its best candidate score plus the group evidence. Ties are resolved deterministically by score, count, distinct lexicon count, folded root key, then original root string. The ranking normalizer applies NFC, removes tatweel/zero-width marks and diacritics, and folds hamza/alef forms; a shadda-preserving variant checks gemination. The evaluation fold keeps the historical hamza/alef folding and space removal; the two normalizations are intentionally separate.

## Summary

| Measure | Baseline (most frequent root) | Re-ranked |
|---|---:|---:|
| Total reference entries | ${m.total_reference_entries} | ${m.total_reference_entries} |
| Distinct (word, root) pairs | ${m.distinct_pairs} | ${m.distinct_pairs} |
| Rooted comparable entries | ${m.comparable_rooted_entries} | ${m.comparable_rooted_entries} |
| Evaluated rooted entries (successful responses) | ${m.evaluated_rooted_entries} | ${m.evaluated_rooted_entries} |
| Entries with no applicable root | ${m.no_root_entries} | ${m.no_root_entries} |
| Unique query words | ${m.unique_query_words} | ${m.unique_query_words} |
| Actual HTTP attempts (including retries) | ${m.http_attempts} | ${m.http_attempts} |
| Retry attempts | ${m.retry_attempts} | ${m.retry_attempts} |
| Top-1 accuracy on rooted entries | ${m.baseline_correct}/${m.rooted_denominator} (${m.baseline_top1_accuracy}) | ${m.new_correct}/${m.rooted_denominator} (${m.new_top1_accuracy}) |
| Absolute improvement | - | ${m.absolute_improvement_pp} percentage points |
| Correct root present among evaluated responses | ${m.correct_root_present}/${m.evaluated_rooted_entries} (${m.correct_root_present_rate}) | same candidates |
| Conditional top-1 when correct root is present | ${m.conditional_baseline_accuracy} | ${m.conditional_new_accuracy} |
| Top-3 accuracy | ${m.baseline_top3_accuracy} | ${m.new_top3_accuracy} |
| Mean Reciprocal Rank (MRR) | ${m.baseline_mrr} | ${m.new_mrr} |
| Successful empty responses | ${m.empty_responses} | ${m.empty_responses} |
| Technical failures (not evaluated) | ${m.technical_failures} | ${m.technical_failures} |
| — API failures | ${m.api_failures} | ${m.api_failures} |
| — HTTP failures | ${m.http_failures} | ${m.http_failures} |
| — Network failures | ${m.network_failures} | ${m.network_failures} |
| — Malformed responses | ${m.malformed_responses} | ${m.malformed_responses} |
| — Exhausted retries (subset of failures) | ${m.exhausted_retries} | ${m.exhausted_retries} |
| Ambiguous top score (tie at rank 1) | - | ${m.ambiguous_results} |
| \`ء ب ء\` as an incorrect winner (all ${m.distinct_pairs} pairs) | ${m.abaa_incorrect_baseline_all} | ${m.abaa_incorrect_new_all} |
| \`ء ب ء\` as an incorrect winner (rooted entries only) | ${m.abaa_incorrect_baseline_rooted} | ${m.abaa_incorrect_new_rooted} |

### Prediction changes (rooted entries)

| Outcome | Count |
|---|---:|
| Corrected (baseline wrong, re-ranked right) | ${m.corrected} |
| Regressed (baseline right, re-ranked wrong) | ${m.regressed} |
| Unchanged correct | ${m.unchanged_correct} |
| Unchanged incorrect | ${m.unchanged_incorrect} |

### Words without an applicable reference root

Of ${m.no_root_total} pairs without a reference root, ${m.no_root_with_candidates} received non-empty API candidates and the re-ranker selected a root for ${m.no_root_with_selected_root}. The re-ranker does not abstain: it always selects a root when candidates exist. These pairs are excluded from the rooted accuracy denominators and are not used to claim reduced false positives.

### Denominators

- Top-1 accuracy, Top-3 and MRR use all rooted comparable entries (${m.rooted_denominator}) as denominator. Technical failures stay in this denominator as not correct and are never excluded to inflate accuracy. The unchanged-incorrect count includes unevaluated technical failures so the prediction-change counts sum to the rooted denominator.
- Candidate presence and conditional accuracy are evaluated only on successful responses (${m.evaluated_rooted_entries}); technical failures are never treated as evidence that the correct root was absent. Conditional accuracy uses successful responses where the folded correct root appears in the candidates (${m.correct_root_present}).
- Successful empty responses and technical failures are subsets of rooted entries. HTTP failures, network failures and malformed responses are subsets of technical failures; exhausted retries are a subset of technical failures.
- Ambiguous results are rooted non-empty entries where the top two re-ranked roots have the same score.
- The \`ء ب ء\` all-pairs count follows the historical report: any pair whose winner is \`ء ب ء\` and is not a correct rooted prediction, including no-root pairs.
- Zero-denominator rates are reported as n/a.

## Corrected predictions

${correctedRows.length ? "| Word | Gold root | Baseline top root | Re-ranked top root |\n|---|---|---|---|\n" + correctedRows.map((r) => `| ${r.text} | ${r.root} | ${r.baselineTop || "-"} | ${r.newTop || "-"} |`).join("\n") : "None."}

## Regressions

${regressedRows.length ? "| Word | Gold root | Baseline top root | Re-ranked top root |\n|---|---|---|---|\n" + regressedRows.map((r) => `| ${r.text} | ${r.root} | ${r.baselineTop || "-"} | ${r.newTop || "-"} |`).join("\n") : "None."}

## Remaining incorrect predictions

Of the ${remainingRows.length} rooted entries where the re-ranked top root is still incorrect, ${remainingMissing.length} received a successful non-empty response that did not contain the correct root, ${remainingEmpty.length} received a successful empty response, ${remainingRanking.length} contain the correct root but another candidate scored higher, and ${remainingFailures.length} could not be evaluated because of technical failures (${m.http_failures} HTTP failures, ${m.network_failures} network failures, ${m.malformed_responses} malformed responses; ${m.exhausted_retries} exhausted their retries).

| Word | Gold root | Re-ranked top root | Status | Correct root in candidates | Hits |
|---|---|---|---|---|---:|
${remainingRows.map((r) => {
  const evaluated = r.outcome === "ok";
  const present = evaluated ? (r.inAny ? "yes" : "no") : "not evaluated";
  return `| ${r.text} | ${r.root} | ${r.newTop || "-"} | ${rowStatusLabel(r)} | ${present} | ${r.hitCount} |`;
}).join("\n")}

## Per word

| Word | Gold root | Baseline top root | Re-ranked top root | Hits | Baseline correct | Re-ranked correct | Correct root in candidates | Status |
|---|---|---|---:|---|---|---|---|---|
${rows.map((r) => {
  const evaluated = r.outcome === "ok";
  const correctCell = (value) => (r.isRooted ? (evaluated ? (value ? "yes" : "no") : "n/a") : "n/a");
  const candidateCell = r.isRooted ? (evaluated ? (r.inAny ? "yes" : "no") : "n/a") : "n/a";
  return `| ${r.text} | ${r.root || "-"} | ${r.baselineTop || "-"} | ${r.newTop || "-"} | ${r.hitCount} | ${correctCell(r.baselineExact)} | ${correctCell(r.newExact)} | ${candidateCell} | ${rowStatusLabel(r)} |`;
}).join("\n")}

## Reproduction

- Automated tests (mocked/local only, no live network): \`npm test\`
- Direct official API (key never printed or sent to a proxy): \`SIWAR_KEY=<your key> node benchmark/run.mjs\`
- Public project proxy (no key in the shell): \`SIWAR_BASE_URL=https://siwar-explorer.itqan.dev node benchmark/run.mjs\`

## Limitations

- No independent held-out reference sample was available or evaluated. The result is a development-set measurement, not independent validation.
- A re-ranking algorithm cannot recover a missing candidate. ${remainingMissing.length} remaining rooted entries received a successful non-empty response that did not contain the correct root in the API candidates.
- ${remainingEmpty.length} remaining rooted entries received a successful empty response with no candidates.
- ${remainingRanking.length} remaining rooted entries contain the correct root but another candidate scored higher. These are ranking ties or near-ties where the unvocalized surface form cannot distinguish an absent weak radical (ا/و/ي) or its order; the lemma and capped evidence signals then select another candidate.
- ${remainingFailures.length} remaining rooted entries could not be evaluated because of technical failures (${m.http_failures} HTTP failures, ${m.network_failures} network failures, ${m.malformed_responses} malformed responses; ${m.exhausted_retries} exhausted their retries). They are kept in the accuracy denominator.
- The gold sample is ${m.comparable_rooted_entries} rooted entries from three verse groups. It is not the full Quran, and the reported rate is not a Quran-wide accuracy claim.
- The rules were developed on this small benchmark. No word-specific rules or root lookup table were added, but there is no independent held-out dataset, so the result is a development-set measurement.
- Ranking weights were chosen by hand as linguistic heuristics on this development set; they were not frozen or validated on an independent sample.
- Two-letter unvocalized forms and homographs can leave legitimate ties. Ties are resolved deterministically by score, frequency, lexicon count, folded root key, then original root string.
- The re-ranker does not abstain when no candidate is correct. It selects the best available candidate whenever candidates exist.
- ${transportNote}
`;
  const outPath = process.env.ROOT_REPORT_PATH || fileURLToPath(new URL("./REPORT.md", import.meta.url));
  writeFileSync(outPath, md);
  console.log(md.split("### Prediction changes")[0]);
  console.log(`Wrote ${outPath}`);
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  main().catch((err) => {
    console.error(err?.message || "Benchmark failed");
    process.exitCode = 1;
  });
}
