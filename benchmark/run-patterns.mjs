// Compares Siwar's `public/pattern` endpoint with Quranic word patterns.
// The full reference snapshot is generated locally into benchmark/.local/ (gitignored)
// by benchmark/build-gold-patterns.mjs.
// Live Siwar responses are processed in memory only. Returned patterns, lemmas,
// and candidate sets are never written to disk or reused across runs.
// Usage: SIWAR_KEY=... node benchmark/run-patterns.mjs   (writes a diagnostics-only summary and PATTERNS-REPORT.md)
// Without SIWAR_KEY, set SIWAR_BASE_URL to a Siwar proxy that injects the key, for example
// SIWAR_BASE_URL=https://siwar-explorer.itqan.dev node benchmark/run-patterns.mjs
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_BASE_URL = "https://siwar.ksaa.gov.sa";
export const PATTERN_PATH = "/api/v1/external/public/pattern";
export const DEFAULT_PACING_MS = 1200;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_MS = 1000;
export const DEFAULT_MAX_RETRY_WAIT_MS = 30_000;

const SHORT_VOWEL_OR_TANWIN = /[\u064B-\u0650]/;
const COMBINING_MARK = /\p{M}/u;

// Conservative comparison normalization. It keeps short vowels and shadda because
// they distinguish patterns (فَعَل, فَعِل, فَعْل, فَعَّل are not the same pattern).
// It only folded presentation variants: tatweel, zero-width marks, alef/hamza
// variants, alef maqsura, whitespace, and final short vowels/tanwin. Shadda,
// sukun, dagger alef and other significant marks are preserved.
export function normalizePattern(value) {
  if (typeof value !== "string") return "";
  let s = value.normalize("NFC").trim();
  if (!s) return "";
  s = s.replace(/\u0640/g, "");
  s = s.replace(/[\u200B-\u200D\uFEFF]/g, "");
  s = s.replace(/[أإآٱ]/g, "ا");
  s = s.replace(/ؤ/g, "و").replace(/ئ/g, "ي").replace(/ء/g, "ا");
  s = s.replace(/ى/g, "ي");
  s = s.replace(/\s+/g, " ");
  // Remove short vowels/tanwin only from the final combining-mark cluster.
  // NFC can order a vowel before shadda, so inspect the whole final cluster.
  const chars = [...s];
  let end = chars.length;
  while (end > 0 && COMBINING_MARK.test(chars[end - 1])) end--;
  const finalCluster = chars.slice(end).filter((ch) => !SHORT_VOWEL_OR_TANWIN.test(ch));
  s = chars.slice(0, end).join("") + finalCluster.join("");
  return s.trim();
}

// Diagnostic only: drop all vocalization and expand shadda to two letters.
// A skeleton match on a mismatch means the two sides agree when vocalization
// is ignored, so it is a representation difference, not a different pattern.
export function patternSkeleton(value) {
  if (typeof value !== "string") return "";
  const source = value.normalize("NFC").trim();
  if (!source) return "";
  let out = "";
  for (const ch of source) {
    if (ch === "\u0651") {
      if (out) out += out[out.length - 1];
      continue;
    }
    if (ch === "\u0640" || /[\u064B-\u065F\u0670\u06D6-\u06ED\u200B-\u200D\uFEFF]/.test(ch)) continue;
    let c = ch;
    if (/[أإآٱء]/.test(c)) c = "ا";
    else if (c === "ؤ") c = "و";
    else if (c === "ئ" || c === "ى") c = "ي";
    if (/\s/.test(c)) {
      if (!out.endsWith(" ")) out += " ";
      continue;
    }
    out += c;
  }
  return out.trim();
}

export class AuthError extends Error {
  constructor(status) {
    super(`Siwar authentication failed (HTTP ${status})`);
    this.name = "AuthError";
    this.status = status;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseRetryAfter(value, now) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(value);
  if (!Number.isNaN(at)) return Math.max(0, at - now());
  return null;
}

// Report only the endpoint origin. This removes credentials, paths, query strings,
// and fragments that could contain sensitive values.
export function sanitizeEndpointUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(value);
    return `${u.protocol}//${u.host}`;
  } catch {
    return "invalid-url";
  }
}

function validateResponse(body) {
  if (!Array.isArray(body)) return "response is not an array";
  for (const [i, item] of body.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return `item ${i} is not an object`;
    for (const field of ["pattern", "lemma", "lexiconName"]) {
      if (typeof item[field] !== "string") return `item ${i} has no string field "${field}"`;
    }
  }
  return null;
}

// Resolve benchmark credentials and endpoint before any dataset read or request.
// Direct key access and proxy mode are mutually exclusive.
export function resolveClientConfig(env = process.env) {
  const key = env.SIWAR_KEY || null;
  const baseOverride = env.SIWAR_BASE_URL || null;
  if (key && baseOverride) {
    throw new Error("Conflicting configuration: set either SIWAR_KEY for direct Siwar access or SIWAR_BASE_URL for proxy mode, not both.");
  }
  if (!key && !baseOverride) {
    throw new Error("Set SIWAR_KEY to call Siwar directly, or set SIWAR_BASE_URL to a key-injecting proxy.");
  }
  return key
    ? { mode: "direct", baseUrl: DEFAULT_BASE_URL, apiKey: key }
    : { mode: "proxy", baseUrl: baseOverride, apiKey: null };
}

// Build a bounded-retry client for one endpoint. Fetch, sleep and clock are injectable for tests.
// Direct mode sends the API key only to the default Siwar origin and does not follow redirects.
// Proxy mode never receives an API key and instead relies on the proxy to inject it.
export function createClient({
  mode = null,
  baseUrl = null,
  apiKey = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  maxRetryWaitMs = DEFAULT_MAX_RETRY_WAIT_MS,
  sleep = defaultSleep,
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
    throw new Error("Proxy mode must not receive an API key; use direct mode without SIWAR_BASE_URL.");
  }
  const base = candidateBase;
  const followRedirects = effectiveMode !== "direct";
  const sendFullHeader = fullResponse ?? (effectiveMode === "proxy");

  async function requestPatterns(query) {
    const url = `${base}${PATTERN_PATH}?query=${encodeURIComponent(query)}`;
    const headers = { accept: "application/json" };
    if (effectiveMode === "direct") headers.apikey = apiKey;
    // The project proxy caps bodies at 1 MB and documents x-full: 1 to lift the cap.
    // A direct Siwar call needs no such header.
    if (sendFullHeader) headers["x-full"] = "1";
    let lastError = "request failed";
    let lastStatus = 0;
    let attempts = 0;
    const backoff = (attempt) => Math.min(maxRetryWaitMs, retryBaseMs * 2 ** attempt);

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts++;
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
        return { outcome: "api_error", status: 0, error: lastError, attempts };
      }

      const status = res.status;
      lastStatus = status;
      if (status === 401 || status === 403) {
        const err = new AuthError(status);
        err.attempts = attempts;
        throw err;
      }
      if (status === 429 || status >= 500) {
        lastError = status === 429 ? "rate_limited" : "server_error";
        if (attempt < maxRetries) {
          const retryAfter = parseRetryAfter(res.headers.get("retry-after"), now);
          const wait = retryAfter === null ? backoff(attempt) : retryAfter;
          await sleep(Math.min(maxRetryWaitMs, Math.max(0, wait)));
          continue;
        }
        return { outcome: "api_error", status, error: lastError, attempts };
      }
      if (status < 200 || status >= 300) return { outcome: "api_error", status, error: "http_error", attempts };

      let body;
      try {
        body = await res.json();
      } catch (err) {
        const syntax = err instanceof SyntaxError || err?.name === "SyntaxError";
        if (syntax) return { outcome: "malformed", status, error: "invalid_json", attempts };
        const timeout = err?.name === "TimeoutError" || err?.name === "AbortError";
        lastError = timeout ? "timeout" : "network_error";
        lastStatus = status;
        if (attempt < maxRetries) {
          await sleep(backoff(attempt));
          continue;
        }
        return { outcome: "api_error", status, error: lastError, attempts };
      }
      const problem = validateResponse(body);
      if (problem) return { outcome: "malformed", status, error: problem, attempts };
      return { outcome: "ok", status, items: body, attempts };
    }
    return { outcome: "api_error", status: lastStatus, error: lastError, attempts };
  }

  return { requestPatterns };
}

// Offline fixture client. A fixture is { responses: { [query]: { status, body, headers? } } }.
export function createFixtureClient(fixture, { defaultStatus = 404 } = {}) {
  const responses = fixture?.responses || {};
  return {
    async requestPatterns(query) {
      const entry = responses[query];
      if (!entry) return { outcome: "api_error", status: defaultStatus, error: "http_error", attempts: 0 };
      const status = entry.status ?? 200;
      if (status === 401 || status === 403) {
        const err = new AuthError(status);
        err.attempts = 0;
        throw err;
      }
      if (status < 200 || status >= 300) return { outcome: "api_error", status, error: "fixture_error", attempts: 0 };
      if (entry.body === undefined) return { outcome: "malformed", status, error: "invalid_json", attempts: 0 };
      const problem = validateResponse(entry.body);
      if (problem) return { outcome: "malformed", status, error: problem, attempts: 0 };
      return { outcome: "ok", status, items: entry.body, attempts: 0 };
    },
  };
}

function summarizeItems(items) {
  const rawPatterns = items.map((item) => item.pattern);
  const nonBlank = rawPatterns.map((p) => p.trim()).filter((p) => p.length > 0);
  const returnedPatterns = [...new Set(nonBlank)];
  const normalizedToRaw = new Map();
  for (const p of nonBlank) {
    const n = normalizePattern(p);
    if (n && !normalizedToRaw.has(n)) normalizedToRaw.set(n, p);
  }
  const distinctPatterns = [...normalizedToRaw.values()];
  const lexicons = [...new Set(items.map((item) => item.lexiconName))];
  return {
    raw_result_count: items.length,
    returned_patterns: returnedPatterns,
    normalized_patterns: returnedPatterns.map(normalizePattern),
    distinct_patterns: distinctPatterns,
    distinct_pattern_count: distinctPatterns.length,
    blank_pattern_count: rawPatterns.length - nonBlank.length,
    duplicate_count: nonBlank.length - distinctPatterns.length,
    ambiguous: distinctPatterns.length > 1,
    lexicon_count: lexicons.length,
  };
}

const rate = (n, d) => (d ? Math.round((10000 * n) / d) / 100 : null);

// Keep only allowed diagnostics in durable output. Returned patterns, lemmas,
// candidate sets, and reference pattern values are intentionally omitted.
function sanitizeRow(row) {
  const out = {
    id: row.id,
    ayah: row.ayah,
    surah: row.surah,
    ayah_number: row.ayah_number,
    word_position: row.word_position,
    word: row.word,
    grammatical_class: row.grammatical_class ?? null,
    reference_derivation: row.reference_derivation ?? null,
    reference_pattern_count: row.reference_pattern_count ?? 0,
    outcome: row.outcome,
    exact_match: row.exact_match ?? null,
    normalized_match: row.normalized_match ?? null,
    skeleton_match: row.skeleton_match ?? null,
  };
  if (row.excluded_reason) out.excluded_reason = row.excluded_reason;
  if (row.siwar) {
    out.siwar = {
      status: row.siwar.status ?? 0,
      error: row.siwar.error ?? null,
      raw_result_count: row.siwar.raw_result_count ?? 0,
      distinct_pattern_count: row.siwar.distinct_pattern_count ?? 0,
      blank_pattern_count: row.siwar.blank_pattern_count ?? 0,
      duplicate_count: row.siwar.duplicate_count ?? 0,
      ambiguous: Boolean(row.siwar.ambiguous),
      lexicon_count: row.siwar.lexicon_count ?? 0,
    };
  }
  return out;
}

function evaluateEntry(base, refs, response) {
  const errorSiwar = {
    status: response.status ?? 0,
    error: response.error ?? "api_error",
    raw_result_count: 0,
    distinct_pattern_count: 0,
    blank_pattern_count: 0,
    duplicate_count: 0,
    ambiguous: false,
    lexicon_count: 0,
  };
  if (response.outcome !== "ok") {
    return {
      ...base,
      outcome: response.outcome === "malformed" ? "malformed" : "api_failure",
      exact_match: null,
      normalized_match: null,
      skeleton_match: null,
      siwar: errorSiwar,
    };
  }

  const s = summarizeItems(response.items);
  const refTrimmed = refs.map((p) => p.trim());
  const refNormalized = refs.map(normalizePattern).filter(Boolean);
  const siwarTrimmed = s.returned_patterns;
  const siwarNormalized = s.normalized_patterns.filter(Boolean);
  const exactHit = refTrimmed.find((r) => siwarTrimmed.includes(r)) ?? null;
  const normalizedHit = refNormalized.find((r) => siwarNormalized.includes(r)) ?? null;
  const exactMatch = exactHit !== null;
  const normalizedMatch = exactMatch || normalizedHit !== null;

  let outcome;
  if (s.distinct_pattern_count === 0) outcome = "empty";
  else if (exactMatch) outcome = "matched_exact";
  else if (normalizedMatch) outcome = "matched_normalized";
  else outcome = "mismatch";

  let skeletonMatch = null;
  if (outcome === "mismatch") {
    const refSkeletons = refs.map(patternSkeleton);
    skeletonMatch = siwarTrimmed.some((p) => refSkeletons.includes(patternSkeleton(p)));
  }

  return {
    ...base,
    outcome,
    exact_match: outcome === "empty" ? false : exactMatch,
    normalized_match: outcome === "empty" ? false : normalizedMatch,
    skeleton_match: skeletonMatch,
    siwar: {
      status: response.status,
      raw_result_count: s.raw_result_count,
      distinct_pattern_count: s.distinct_pattern_count,
      blank_pattern_count: s.blank_pattern_count,
      duplicate_count: s.duplicate_count,
      ambiguous: s.ambiguous,
      lexicon_count: s.lexicon_count,
    },
  };
}

// Runs the comparison over every reference entry. Identical query words are
// grouped before execution, evaluated together in memory, and then discarded.
// No response object is retained or written to durable output.
export async function runBenchmark({
  dataset,
  client,
  pacingMs = 0,
  sleep = defaultSleep,
  maxRepresentative = 12,
  mode = "api",
  environment = {},
} = {}) {
  if (!dataset || !Array.isArray(dataset.entries)) throw new Error("Invalid reference dataset: entries[] missing");
  if (!client || typeof client.requestPatterns !== "function") throw new Error("A pattern client is required");

  const rows = new Array(dataset.entries.length);
  const groups = new Map();
  let networkCalls = 0;
  let retries = 0;
  let requestedQueries = 0;

  dataset.entries.forEach((entry, index) => {
    const refs = Array.isArray(entry.reference_patterns)
      ? entry.reference_patterns.filter((p) => typeof p === "string" && p.trim().length > 0)
      : [];
    const base = {
      id: entry.id,
      ayah: entry.ayah,
      surah: entry.surah,
      ayah_number: entry.ayah_number,
      word_position: entry.word_position,
      word: entry.word,
      grammatical_class: entry.grammatical_class ?? null,
      reference_derivation: entry.reference_derivation ?? null,
      reference_pattern_count: refs.length,
    };

    if (!refs.length) {
      rows[index] = sanitizeRow({
        ...base,
        outcome: "excluded",
        excluded_reason: "no_reference_pattern",
        exact_match: null,
        normalized_match: null,
        skeleton_match: null,
        siwar: null,
      });
      return;
    }

    const query = String(entry.word ?? "").trim();
    if (!groups.has(query)) groups.set(query, []);
    groups.get(query).push({ index, base, refs });
  });

  for (const [query, group] of groups) {
    if (requestedQueries > 0 && pacingMs > 0) await sleep(pacingMs);
    const response = await client.requestPatterns(query);
    requestedQueries++;
    const attempts = Number.isInteger(response?.attempts) && response.attempts >= 0 ? response.attempts : 1;
    networkCalls += attempts;
    retries += Math.max(0, attempts - 1);
    for (const { index, base, refs } of group) {
      rows[index] = sanitizeRow(evaluateEntry(base, refs, response));
    }
    // response goes out of scope here; it is not cached for other queries.
  }

  const metrics = computeMetrics(rows);
  const mismatchesRows = rows
    .filter((r) => (r.reference_pattern_count ?? 0) > 0 && r.outcome === "mismatch")
    .slice(0, maxRepresentative);

  return {
    meta: {
      title: dataset.meta?.title ?? "Quran word patterns benchmark",
      reference_source: dataset.meta?.reference_source ?? null,
      source_kind: dataset.meta?.source_kind ?? "unknown",
      official_reference: dataset.meta?.official_reference === true,
      source_url: dataset.meta?.source_url ?? null,
      source_docs: dataset.meta?.source_docs ?? null,
      license: dataset.meta?.license ?? null,
      license_url: dataset.meta?.license_url ?? null,
      attribution: dataset.meta?.attribution ?? null,
      retrieved: dataset.meta?.retrieved ?? null,
      verses: dataset.meta?.verses ?? [],
      expected_verse_word_counts: dataset.meta?.expected_verse_word_counts ?? {},
      expected_verse_word_count_sources: dataset.meta?.expected_verse_word_count_sources ?? {},
      maqam_commit: dataset.meta?.maqam_commit ?? null,
      word_text_source: dataset.meta?.word_text_source ?? null,
      derivation_rules: dataset.meta?.derivation_rules ?? {},
      dataset_notes: dataset.meta?.notes ?? [],
      alignment: dataset.meta?.alignment ?? null,
      mode,
      environment: {
        ...environment,
        endpoint: sanitizeEndpointUrl(environment.endpoint),
        node: process.version,
      },
      network_requests: networkCalls,
      retries,
      unique_query_words: requestedQueries,
      response_retention: "none: live responses processed in memory only",
    },
    metrics,
    representative_mismatches: mismatchesRows.map((r) => r.id),
    rows,
  };
}

// Recompute every metric from rows. Exported so saved results can be audited without network calls.
export function computeMetrics(rows) {
  const refCount = (r) =>
    Number.isInteger(r.reference_pattern_count)
      ? r.reference_pattern_count
      : Array.isArray(r.reference_patterns)
        ? r.reference_patterns.length
        : 0;
  const comparable = rows.filter((r) => refCount(r) > 0);
  const excluded = rows.filter((r) => r.outcome === "excluded");
  const evaluated = comparable.filter((r) => r.outcome !== "api_failure" && r.outcome !== "malformed");
  const nonEmpty = evaluated.filter((r) => (r.siwar?.distinct_pattern_count ?? 0) > 0);
  const countOutcome = (list, o) => list.filter((r) => r.outcome === o).length;

  const exactMatches = comparable.filter((r) => r.exact_match === true).length;
  const normalizedMatches = comparable.filter((r) => r.normalized_match === true).length;
  const mismatches = countOutcome(comparable, "mismatch");
  const emptyResponses = countOutcome(comparable, "empty");
  const apiFailures = countOutcome(comparable, "api_failure");
  const malformedResponses = countOutcome(comparable, "malformed");
  const ambiguousResults = evaluated.filter((r) => r.siwar?.ambiguous).length;
  const sameSkeletonMismatches = comparable.filter((r) => r.outcome === "mismatch" && r.skeleton_match === true).length;
  const differentSkeletonMismatches = mismatches - sameSkeletonMismatches;
  const excludedByClass = {};
  for (const r of excluded) excludedByClass[r.grammatical_class || "unknown"] = (excludedByClass[r.grammatical_class || "unknown"] || 0) + 1;

  const single = evaluated.filter((r) => r.siwar?.distinct_pattern_count === 1);
  const multi = evaluated.filter((r) => (r.siwar?.distinct_pattern_count ?? 0) > 1);
  const zero = evaluated.filter((r) => (r.siwar?.distinct_pattern_count ?? 0) === 0);
  const singleMatches = single.filter((r) => r.normalized_match === true).length;
  const multiMatches = multi.filter((r) => r.normalized_match === true).length;

  const summarize = (list) => {
    const singleList = list.filter((r) => r.siwar?.distinct_pattern_count === 1);
    const multiList = list.filter((r) => (r.siwar?.distinct_pattern_count ?? 0) > 1);
    const singleHits = singleList.filter((r) => r.normalized_match === true).length;
    const multiHits = multiList.filter((r) => r.normalized_match === true).length;
    return {
      entries: list.length,
      exact_matches: list.filter((r) => r.exact_match === true).length,
      exact_agreement_rate: rate(list.filter((r) => r.exact_match === true).length, list.length),
      normalized_matches: list.filter((r) => r.normalized_match === true).length,
      normalized_agreement_rate: rate(list.filter((r) => r.normalized_match === true).length, list.length),
      mismatches: countOutcome(list, "mismatch"),
      mismatch_rate: rate(countOutcome(list, "mismatch"), list.length),
      empty_responses: countOutcome(list, "empty"),
      empty_response_rate: rate(countOutcome(list, "empty"), list.length),
      api_failures: countOutcome(list, "api_failure"),
      malformed_responses: countOutcome(list, "malformed"),
      single_candidate_entries: singleList.length,
      single_candidate_normalized_matches: singleHits,
      single_candidate_agreement_rate: rate(singleHits, singleList.length),
      multi_candidate_entries: multiList.length,
      multi_candidate_normalized_matches: multiHits,
      multi_candidate_agreement_rate: rate(multiHits, multiList.length),
      zero_candidate_entries: countOutcome(list, "empty"),
    };
  };

  const byClass = {};
  for (const cls of [...new Set(comparable.map((r) => r.grammatical_class || "unknown"))]) {
    byClass[cls] = summarize(comparable.filter((r) => (r.grammatical_class || "unknown") === cls));
  }
  const byDerivation = {};
  for (const d of [...new Set(comparable.map((r) => r.reference_derivation || "unknown"))]) {
    byDerivation[d] = summarize(comparable.filter((r) => (r.reference_derivation || "unknown") === d));
  }

  return {
    population: {
      total_reference_entries: rows.length,
      comparable_entries: comparable.length,
      excluded_entries: excluded.length,
      excluded_by_class: excludedByClass,
      evaluated_entries: evaluated.length,
      single_candidate_entries: single.length,
      multi_candidate_entries: multi.length,
      empty_responses: emptyResponses,
      technical_failures: apiFailures + malformedResponses,
      ambiguous_reference_entries: comparable.filter((r) => refCount(r) > 1).length,
    },
    api: {
      api_success: evaluated.length,
      evaluated_entries: evaluated.length,
      technical_failures: apiFailures + malformedResponses,
      api_coverage_rate: rate(evaluated.length, comparable.length),
      nonempty_results: nonEmpty.length,
      empty_responses: emptyResponses,
      empty_response_rate: rate(emptyResponses, comparable.length),
      api_failures: apiFailures,
      malformed_responses: malformedResponses,
      api_failure_rate: rate(apiFailures + malformedResponses, comparable.length),
      ambiguous_results: ambiguousResults,
      ambiguous_result_rate: rate(ambiguousResults, comparable.length),
      ambiguous_result_rate_among_nonempty: rate(ambiguousResults, nonEmpty.length),
    },
    agreement: {
      exact_matches: exactMatches,
      exact_agreement_rate: rate(exactMatches, comparable.length),
      normalized_matches: normalizedMatches,
      normalized_agreement_rate: rate(normalizedMatches, comparable.length),
      matched_exact: exactMatches,
      matched_normalized_only: normalizedMatches - exactMatches,
      mismatch_count: mismatches,
      mismatch_rate: rate(mismatches, comparable.length),
      same_skeleton_mismatches: sameSkeletonMismatches,
      different_skeleton_mismatches: differentSkeletonMismatches,
      single_candidate_entries: single.length,
      single_candidate_exact_matches: single.filter((r) => r.exact_match === true).length,
      single_candidate_normalized_matches: singleMatches,
      single_candidate_agreement_rate: rate(singleMatches, single.length),
      multi_candidate_entries: multi.length,
      multi_candidate_exact_matches: multi.filter((r) => r.exact_match === true).length,
      multi_candidate_normalized_matches: multiMatches,
      multi_candidate_agreement_rate: rate(multiMatches, multi.length),
      zero_candidate_entries: zero.length,
      matches_from_multi_candidate: multiMatches,
      share_of_matches_from_multi_candidate: rate(multiMatches, normalizedMatches),
    },
    breakdown: { by_class: byClass, by_reference_derivation: byDerivation },
    denominators:
      "Headline agreement, mismatch, empty-response, and technical-failure rates use comparable_entries as denominator. Evaluated entries = single + multi + empty. Comparable entries = evaluated + technical failures. Comparable entries = matched + mismatched + empty + technical failures. Single-candidate agreement uses single_candidate_entries (successfully evaluated entries with exactly one distinct non-blank returned pattern); multi-candidate agreement uses multi_candidate_entries (two or more). Zero-denominator rates are null (n/a).",
  };
}

const pct = (v) => (v === null || v === undefined ? "n/a" : `${v}%`);

// Deterministic Markdown report from the results object. No timestamps or random values.
export function renderReport(results) {
  const { meta, metrics, rows } = results;
  const p = metrics.population;
  const a = metrics.api;
  const g = metrics.agreement;
  const mismatchRows = rows.filter((r) => r.outcome === "mismatch").slice(0, 12);
  const live = String(meta.mode).startsWith("live");
  const modeLabel = live ? `Live API run (${meta.mode})` : `Offline fixture/mock run (${meta.mode}) - NOT live API measurements`;
  const authMode = meta.environment.auth_mode ?? "unknown";
  const endpoint = sanitizeEndpointUrl(meta.environment.endpoint) ?? "unknown";
  const sourceKind = meta.source_kind ?? (meta.official_reference === true ? "official" : "unknown");
  const officialReference = meta.official_reference === true || sourceKind === "official";
  const sourceUrl = officialReference
    ? meta.source_url || "unknown"
    : sanitizeEndpointUrl(meta.source_url) ?? "unknown";
  const expectedCounts = meta.expected_verse_word_counts ?? {};
  const expectedSources = meta.expected_verse_word_count_sources ?? {};
  const expectedVerses = [...new Set([...Object.keys(expectedCounts), ...Object.keys(expectedSources)])];
  const expectedSummary = expectedVerses.length
    ? expectedVerses
        .map((verse) => `${verse}=${expectedCounts[verse] ?? "unknown"} (${expectedSources[verse] ?? "unknown"})`)
        .join(", ")
    : "unknown";

  const lines = [];
  lines.push("# Siwar `public/pattern` vs Quranic word patterns");
  lines.push("");
  lines.push(`**Run type:** ${modeLabel}`);
  lines.push("");
  lines.push("## 1. Objective");
  lines.push("");
  lines.push("Measure how often the Siwar API endpoint `GET /api/v1/external/public/pattern` returns a morphological pattern (وزن صرفي) that agrees with an independent Quranic morphology reference for the same word. The benchmark separates exact agreement, normalized agreement, empty answers, technical failures, and genuine pattern disagreements.");
  lines.push("");
  lines.push("## 2. Reference source and licence");
  lines.push("");
  lines.push(`- **Reference source kind:** ${sourceKind}${officialReference ? " (official)" : " (not official Qurani.ai API)"}`);
  lines.push(`- **Reference:** ${meta.reference_source || "unknown"}`);
  lines.push(`- **Endpoint / location scheme:** \`${sourceUrl}\``);
  lines.push(`- **Documentation:** ${meta.source_docs || (officialReference ? "unknown" : "not applicable")}`);
  if (officialReference) {
    lines.push(`- **Licence:** ${meta.license || "unknown"} (${meta.license_url || "no link"})`);
    lines.push("- **Official NCL text:** https://github.com/misraj-ai/quranhub/blob/main/LICENSE");
  } else {
    lines.push(`- **Licence:** ${meta.license || "unknown (not verified for this source)"} (${meta.license_url || "no link"})`);
  }
  lines.push(`- **Attribution:** ${meta.attribution || (officialReference ? "unknown" : "not verified")}`);
  lines.push(`- **Word spelling and location alignment:** ${meta.word_text_source || "unknown"}`);
  if (meta.maqam_commit) lines.push(`- **MAQAM commit:** ${meta.maqam_commit}`);
  lines.push(`- **Snapshot date:** ${meta.retrieved || "unknown"}`);
  lines.push("");
  if (officialReference) {
    lines.push("The reference is a small, traceable excerpt of Qurani.ai word-level morphology annotations. Qurani.ai is published under the Misraj Non-Commercial License (NCL); the repository MIT licence does not replace that data licence. Qurani.ai exposes an explicit `وزن الكلمة` tag for many nominals and a `فN` verb-form tag for verbs. Verb patterns are derived from the verb-form tag using the rules in `benchmark/.local/gold-patterns.json`; nominal patterns are taken verbatim from the `وزن الكلمة` tag. No reference annotation was edited or invented.");
    lines.push("");
    lines.push("The full reference snapshot is **not committed**. The official terms do not clearly grant redistribution rights for API annotations or responses, so `benchmark/build-gold-patterns.mjs` regenerates the reference locally into `benchmark/.local/` (gitignored). This report lists mismatch locations only. Pattern values are omitted; the normal CLI does not print or persist individual returned patterns and writes only aggregate metrics and non-reconstructable diagnostics.");
  } else {
    lines.push("This report used a non-official reference source. Its annotations are not attributed to the official Qurani.ai / Misraj AI API, and their licence or redistribution terms were not verified. Do not cite this run as official Qurani.ai data.");
    lines.push("");
    lines.push("The full reference snapshot is **not committed**. The operator regenerates the reference locally with `benchmark/build-gold-patterns.mjs`, and this report lists mismatch locations only. Pattern values are omitted; the normal CLI does not print or persist individual returned patterns and writes only aggregate metrics and non-reconstructable diagnostics.");
  }
  lines.push("");
  lines.push("## 3. Dataset composition");
  lines.push("");
  lines.push(`- Verses: ${meta.verses.length ? meta.verses.join(", ") : "unknown"}`);
  lines.push(`- Expected word counts per verse: ${expectedSummary}`);
  lines.push(`- Total reference entries: ${p.total_reference_entries}`);
  lines.push(`- Entries with a comparable reference pattern: ${p.comparable_entries}`);
  lines.push(`- Excluded entries (no applicable pattern): ${p.excluded_entries} (${Object.entries(p.excluded_by_class).map(([k, v]) => `${k}: ${v}`).join(", ") || "none"})`);
  lines.push(`- Successfully evaluated entries: ${p.evaluated_entries}`);
  lines.push(`- Single-candidate responses: ${p.single_candidate_entries}`);
  lines.push(`- Multi-candidate responses: ${p.multi_candidate_entries}`);
  lines.push(`- Empty responses: ${p.empty_responses}`);
  lines.push(`- Technical failures: ${p.technical_failures}`);
  lines.push(`- Comparable entries with ambiguous reference (more than one pattern): ${p.ambiguous_reference_entries}`);
  lines.push(`- HTTP retries: ${meta.retries ?? "n/a"}`);
  lines.push(`- Unique query words sent to Siwar: ${meta.unique_query_words ?? "n/a"}; HTTP attempts counted (all fetches including retries and failures): ${meta.network_requests ?? "n/a"}. Identical query words are grouped in memory and processed once; response values are not cached or persisted.`);
  if (meta.alignment) {
    const al = meta.alignment;
    lines.push(`- Alignment verification: ${al.checked} checked; missing locations: ${al.missing_locations}; duplicate locations: ${al.duplicate_locations}; misaligned locations: ${al.misaligned_locations}; documented orthographic exceptions: ${al.orthographic_exceptions.length}; segmentation exceptions: ${(al.segmentation_exceptions || []).length}`);
  }
  lines.push("");
  lines.push("## 4. Methodology");
  lines.push("");
  lines.push(`- Endpoint: \`${endpoint}/api/v1/external/public/pattern?query=<word>\`.`);
  lines.push("- Authentication: " + (authMode === "api_key_header" ? "`apikey` header supplied from `SIWAR_KEY` in direct mode only; the key is never written to results or logs." : "no API key in the benchmark; requests go through the key-injecting Siwar proxy named above."));
  lines.push("- Credential safety: direct key mode and proxy mode are separate. Setting both `SIWAR_KEY` and `SIWAR_BASE_URL`, or sending an API key to a custom base URL, is rejected before any request. Direct mode does not follow redirects.");
  if (meta.alignment?.orthographic_exceptions?.length) {
    lines.push(`- Accepted orthographic alignment exceptions: ${meta.alignment.orthographic_exceptions.map((e) => `${e.id} (${e.word_uthmani || e.word}): ${String(e.reason).replace(/[.;]+$/, "")}`).join("; ")}.`);
  }
  if (meta.alignment?.segmentation_exceptions?.length) {
    lines.push(`- Exceptional segmentation: ${meta.alignment.segmentation_exceptions.map((e) => `${e.id}: ${String(e.reason).replace(/[.;]+$/, "")}`).join("; ")}.`);
  }
  if (meta.alignment) {
    lines.push("- MAQAM query words and reference-source Uthmani words are checked at every location. Missing, duplicate or misaligned locations stop the local build. Only documented Uthmani/imla'i orthographic differences are accepted; they are recorded in local metadata.");
  }
  lines.push("- The query word is the unvocalized imla'i word from the reference token. Entries without a comparable reference pattern are not queried.");
  lines.push("- Attached prefixes, suffixes, and the definite article are kept as written in the query word; the Uthmani source word is preserved separately in the local `gold-patterns.json`. Uthmani spelling is not sent to Siwar.");
  lines.push("- Every response is an array of `{ pattern, lemma, lexiconName }` objects as defined by Siwar's OpenAPI spec. Whitespace-only patterns are counted as blank and ignored for matching; duplicates are collapsed for comparison but counted.");
  lines.push("- Request pacing, timeout, retry count, retry backoff, and maximum Retry-After wait are configurable. 429 and 5xx responses and network/timeout errors, including errors while reading a response body, are retried with a bound; genuine JSON syntax errors are classified as malformed and are not retried. 401/403 stop the run. 4xx responses other than 401/403 are recorded as API failures and are not retried.");
  lines.push("- Proxy runs send `x-full: 1` to lift the project proxy's 1 MB response cap (documented in README.md); without it a large response is truncated and JSON parsing fails.");
  lines.push("- Live responses are processed in memory only. Returned patterns, lemmas, and candidate sets are never written to local JSON or reused across runs. The results JSON stores only aggregate metrics, reference locations, and non-reconstructable diagnostics.");
  lines.push("- HTTP request counts count every actual fetch attempt, including retries and failed attempts. `unique_query_words` counts distinct grouped query words and is separate from the HTTP attempt count.");
  lines.push("- A matched entry counts as agreement if the reference pattern equals at least one returned pattern. Multiple returned patterns from different lexicons/lemmas are evaluated in memory; ambiguity is reported, not hidden, and response values are not persisted.");
  lines.push("- Denominators: " + results.metrics.denominators);
  lines.push("");
  lines.push("## 5. Normalization and matching rules");
  lines.push("");
  lines.push("- **Exact agreement:** trimmed raw strings are equal, including all diacritics.");
  lines.push("- **Normalized agreement (conservative):** Unicode NFC; trim; remove tatweel and zero-width marks; fold `أ إ آ ٱ ء` to `ا`, `ؤ` to `و`, `ئ` to `ي`, `ى` to `ي`; collapse repeated spaces; remove final short vowel/tanwin marks from the final combining-mark cluster. **Shadda, sukun, dagger alef and other significant marks are preserved**, including when NFC reorders marks around shadda. Short vowels inside the pattern are preserved because `فَعَل`, `فَعِل`, `فَعْل` and `فَعَّل` are different patterns. Diacritics are not stripped wholesale.");
  lines.push("- **Skeleton diagnostic:** for mismatches only, a skeleton comparison drops all vocalization and expands shadda. It is descriptive only: a skeleton match can mean unvocalized output or a different vocalized pattern with the same consonants (for example فَعْل vs فِعْل). It never changes the agreement count.");
  lines.push("- Weak, hamzated, and geminated roots are compared as written. Alef/hamza folding only handles presentation variants; shadda is preserved so gemination (`فَعَّلَ`) is not collapsed into `فَعَلَ`.");
  lines.push("- **Multiple patterns:** agreement requires a match against at least one returned pattern. Multiple reference patterns are all kept; no single reference pattern is selected to improve agreement.");
  lines.push("- **No top-1 accuracy** is reported because Siwar does not document an ordering that identifies one preferred pattern.");
  lines.push("");
  lines.push("## 6. Execution environment and reproduction commands");
  lines.push("");
  if (live && meta.environment.started_at) lines.push(`- Run started (UTC): ${meta.environment.started_at}`);
  lines.push(`- Node.js: ${meta.environment.node || "unknown"}`);
  lines.push(`- Endpoint base: \`${endpoint}\``);
  lines.push("- Generate the local reference snapshot (not committed; needs network):");
  lines.push("");
  lines.push("```bash");
  lines.push("node benchmark/build-gold-patterns.mjs");
  lines.push("```");
  lines.push("");
  lines.push("- Reproduce directly with a Siwar key:");
  lines.push("");
  lines.push("```bash");
  lines.push("SIWAR_KEY=<your key> node benchmark/run-patterns.mjs");
  lines.push("```");
  lines.push("");
  lines.push("- Reproduce through the project's public Siwar proxy (no key in the shell):");
  lines.push("");
  lines.push("```bash");
  lines.push("env -u SIWAR_KEY SIWAR_BASE_URL=https://siwar-explorer.itqan.dev node benchmark/run-patterns.mjs");
  lines.push("```");
  lines.push("");
  lines.push("- Outputs: `benchmark/.local/pattern-results.json` (gitignored; aggregate metrics and non-reconstructable diagnostics only, with no returned patterns, lemmas, or candidate sets) and `benchmark/PATTERNS-REPORT.md`.");
  lines.push("- The CLI preserves the previous report if there are technical failures, no comparable entries or no HTTP attempts.");
  lines.push("- Optional environment variables: `SIWAR_PACING_MS` (default 1200), `SIWAR_TIMEOUT_MS` (30000), `SIWAR_MAX_RETRIES` (2), `SIWAR_RETRY_BASE_MS` (1000), `SIWAR_MAX_RETRY_WAIT_MS` (30000), `GOLD_PATTERNS` (local reference path), `PATTERN_RESULTS` (local results path).");
  lines.push("- Automated tests use mocked/fixture responses and need no key: `npm test`.");
  lines.push("");
  lines.push("## 7. Actual benchmark results");
  lines.push("");
  lines.push("| Measure | Count | Rate (denominator = comparable entries) |");
  lines.push("|---|---:|---:|");
  lines.push(`| Comparable reference entries | ${p.comparable_entries} | ${pct(rate(p.comparable_entries, p.comparable_entries))} |`);
  lines.push(`| Successfully evaluated entries (valid array, including empty) | ${p.evaluated_entries} | ${pct(a.api_coverage_rate)} |`);
  lines.push(`| Single-candidate responses | ${p.single_candidate_entries} | out of ${p.comparable_entries} comparable entries |`);
  lines.push(`| Multi-candidate responses | ${p.multi_candidate_entries} | out of ${p.comparable_entries} comparable entries |`);
  lines.push(`| Empty responses (population) | ${p.empty_responses} | out of ${p.comparable_entries} comparable entries |`);
  lines.push(`| Technical failures (population) | ${p.technical_failures} | out of ${p.comparable_entries} comparable entries |`);
  lines.push(`| Exact agreement | ${g.exact_matches} | ${pct(g.exact_agreement_rate)} |`);
  lines.push(`| Normalized agreement (at least one returned pattern) | ${g.normalized_matches} | ${pct(g.normalized_agreement_rate)} |`);
  lines.push(`| — matched exactly | ${g.matched_exact} | ${pct(rate(g.matched_exact, p.comparable_entries))} |`);
  lines.push(`| — matched after normalization only | ${g.matched_normalized_only} | ${pct(rate(g.matched_normalized_only, p.comparable_entries))} |`);
  lines.push(`| Mismatch (non-empty response, no match) | ${g.mismatch_count} | ${pct(g.mismatch_rate)} |`);
  lines.push(`| Empty response | ${a.empty_responses} | ${pct(a.empty_response_rate)} |`);
  lines.push(`| Ambiguous result (more than one distinct pattern) | ${a.ambiguous_results} | ${pct(a.ambiguous_result_rate)} |`);
  lines.push(`| Ambiguous among non-empty responses (denominator = ${a.nonempty_results ?? "n/a"}) | ${a.ambiguous_results} | ${pct(a.ambiguous_result_rate_among_nonempty ?? null)} |`);
  lines.push(`| Unambiguous response (exactly one distinct pattern) | ${g.single_candidate_entries} | out of ${p.comparable_entries} comparable entries |`);
  lines.push(`| — unambiguous agreement (denominator = ${g.single_candidate_entries}) | ${g.single_candidate_normalized_matches} | ${pct(g.single_candidate_agreement_rate)} |`);
  lines.push(`| Ambiguous response (two or more distinct patterns) | ${g.multi_candidate_entries} | out of ${p.comparable_entries} comparable entries |`);
  lines.push(`| — ambiguous any-match agreement (denominator = ${g.multi_candidate_entries}) | ${g.multi_candidate_normalized_matches} | ${pct(g.multi_candidate_agreement_rate)} |`);
  lines.push(`| Empty response (zero usable patterns) | ${g.zero_candidate_entries} | out of ${p.comparable_entries} comparable entries |`);
  lines.push(`| API failure (network/429/5xx/4xx after retries) | ${a.api_failures} | ${pct(rate(a.api_failures, p.comparable_entries))} |`);
  lines.push(`| Malformed response | ${a.malformed_responses} | ${pct(rate(a.malformed_responses, p.comparable_entries))} |`);
  lines.push(`| Technical failure (API + malformed) | ${p.technical_failures} | ${pct(a.api_failure_rate)} |`);
  lines.push(`| Excluded reference entries (no applicable pattern) | ${p.excluded_entries} | out of ${p.total_reference_entries} total entries |`);
  lines.push("");
  lines.push(`Mismatch diagnostics: same consonantal skeleton but different vocalization/presentation = ${g.same_skeleton_mismatches}; different consonantal skeleton = ${g.different_skeleton_mismatches}. Both remain mismatches; for example فَعْل and فِعْل share a skeleton but are different patterns.`);
  lines.push("");
  lines.push(`**Interpretation of the headline rate:** ${g.normalized_matches} of ${p.comparable_entries} comparable entries matched at least one returned pattern (${pct(g.normalized_agreement_rate)}). Of those ${g.normalized_matches} matches, ${g.matches_from_multi_candidate} (${pct(g.share_of_matches_from_multi_candidate)}) came from responses with two or more distinct patterns. Agreement among unambiguous responses is ${g.single_candidate_normalized_matches}/${g.single_candidate_entries} (${pct(g.single_candidate_agreement_rate)}). Any-returned-pattern agreement is therefore optimistic and should not be read as context disambiguation accuracy.`);
  lines.push("");
  lines.push(`**Overlapping categories and denominators (population):** ${p.total_reference_entries} total reference entries; ${p.comparable_entries} comparable; ${p.excluded_entries} excluded. Among comparable entries, ${p.evaluated_entries} were successfully evaluated and ${p.technical_failures} were technical failures. Successfully evaluated entries split into ${p.single_candidate_entries} single-candidate, ${p.multi_candidate_entries} multi-candidate, and ${p.empty_responses} zero-candidate (empty) responses. Multi-candidate results contain ${g.multi_candidate_normalized_matches} matches and ${g.multi_candidate_entries - g.multi_candidate_normalized_matches} mismatches; single-candidate results contain ${g.single_candidate_normalized_matches} matches and ${g.single_candidate_entries - g.single_candidate_normalized_matches} mismatches. Ambiguous-result counts overlap with agreement/mismatch counts, while empty responses and technical failures do not. Outcome partition: ${g.normalized_matches} matched (${g.exact_matches} exact + ${g.matched_normalized_only} normalized-only) + ${g.mismatch_count} mismatched + ${a.empty_responses} empty + ${p.technical_failures} technical failures = ${g.normalized_matches + g.mismatch_count + a.empty_responses + p.technical_failures} comparable entries. Invariants: evaluated = single + multi + empty; comparable = evaluated + technical failures; comparable = matched + mismatched + empty + technical failures.`);
  if (metrics.breakdown?.by_class) {
    lines.push("");
    lines.push("### Breakdown by grammatical class");
    lines.push("");
    lines.push("| Class | Comparable | Exact | Normalized | Mismatch | Empty | Exact rate | Normalized rate | Single match/entries | Multi match/entries |");
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const [cls, s] of Object.entries(metrics.breakdown.by_class)) {
      lines.push(`| ${cls} | ${s.entries} | ${s.exact_matches} | ${s.normalized_matches} | ${s.mismatches} | ${s.empty_responses} | ${pct(s.exact_agreement_rate)} | ${pct(s.normalized_agreement_rate)} | ${s.single_candidate_normalized_matches}/${s.single_candidate_entries} (${pct(s.single_candidate_agreement_rate)}) | ${s.multi_candidate_normalized_matches}/${s.multi_candidate_entries} (${pct(s.multi_candidate_agreement_rate)}) |`);
    }
    lines.push("");
    lines.push(`${officialReference ? "Verbal reference patterns are derived from Qurani.ai verb-form tags" : "Verbal reference patterns are derived from the reference source's verb-form tags"} (canonical form, not full inflection). Siwar returns lexical patterns for many lemmas, so verbal any-match agreement is also optimistic; see the single-candidate vs multi-candidate rows above.`);
  }
  lines.push("");
  lines.push("## 8. Representative mismatches");
  lines.push("");
  lines.push("Pattern values are omitted from the committed report because redistribution rights for the source annotations and Siwar responses are not confirmed. Current code does not retain returned Siwar response values, and the normal CLI does not print or persist individual returned patterns; it writes only aggregate metrics and non-reconstructable diagnostics.");
  lines.push("");
  if (!mismatchRows.length) {
    lines.push("No mismatches to report.");
  } else {
    lines.push("| Word | Ayah | Reference location | Outcome | Explanation |");
    lines.push("|---|---|---|---|---|");
    for (const r of mismatchRows) {
      const explanation = r.skeleton_match ? "Same consonantal skeleton; different vocalization/presentation (still a mismatch)." : r.siwar.distinct_pattern_count > 1 ? "Siwar returns other pattern(s); multiple lexemes/lexicons." : "Different pattern returned.";
      lines.push(`| ${r.word} | ${r.ayah} | ${r.id} | mismatch | ${explanation} |`);
    }
  }
  lines.push("");
  lines.push("## 9. Linguistic and technical limitations");
  lines.push("");
  lines.push("- The reference is a small sample of verses selected to cover nominals, derived verbs, weak/geminated/hamzated roots, and particles. It is not the full Quran.");
  lines.push(`- ${officialReference ? "Qurani.ai annotations" : "Reference-source annotations"} include surface patterns after phonological change. Siwar lexicons may give a different but linguistically related canonical pattern. This is a reference-vs-lexicon representation issue, not necessarily a Siwar error.`);
  lines.push(`- Verb patterns are derived from ${officialReference ? "Qurani.ai" : "the reference source's"} verb-form tags; they describe the canonical verb form, not the fully inflected word. Siwar may return patterns for other lemmas or unvocalized variants, so verbal any-match agreement is not the same as correct contextual analysis.`);
  lines.push("- Any-returned-pattern matching can inflate agreement when Siwar returns many candidates from different lexicons or lemmas. Single-candidate agreement is reported separately.");
  lines.push("- The query word is written unvocalized in imla'i orthography. Siwar's `pattern` endpoint searches lexicons and may return multiple lemmas and patterns for one surface word; agreement with at least one returned pattern is not the same as a disambiguated analysis of the verse context.");
  lines.push("- Siwar returns whitespace-only patterns for some lexicon entries. Those are counted and ignored for matching; this is a data-representation choice, documented here.");
  lines.push("- Some Siwar patterns include the definite article or omit vocalization. The conservative normalization does not strip `ال` or add missing vowels, so such representation differences remain mismatches by design.");
  lines.push("- Reference alignment uses conservative orthographic normalization plus documented Uthmani/imla'i exceptions. Any other mismatch stops the local build instead of being silently accepted.");
  lines.push("- The benchmark reports live measurements only when the run type above says Live API run. Offline fixture runs are marked as not live and must not be cited as Siwar results.");
  lines.push("");
  lines.push("## 10. Conclusions and recommendations");
  lines.push("");
  if (live && p.comparable_entries) {
    lines.push(`Measured on this sample: ${g.normalized_matches} of ${p.comparable_entries} comparable entries (${pct(g.normalized_agreement_rate)}) matched at least one Siwar pattern after conservative normalization; ${g.exact_matches} (${pct(g.exact_agreement_rate)}) matched exactly.`);
    lines.push("");
    lines.push(`This any-match figure is optimistic: ${g.matches_from_multi_candidate} of ${g.normalized_matches} matches came from multi-candidate responses. For unambiguous single-pattern responses, agreement is ${g.single_candidate_normalized_matches}/${g.single_candidate_entries} (${pct(g.single_candidate_agreement_rate)}); for multi-pattern responses it is ${g.multi_candidate_normalized_matches}/${g.multi_candidate_entries} (${pct(g.multi_candidate_agreement_rate)}). A further ${g.zero_candidate_entries} entries returned no usable pattern.`);
    lines.push("");
    lines.push("Recommendations: (1) report single-candidate and multi-candidate agreement separately; (2) filter or document blank patterns and lexicon-specific duplicates; (3) review the mismatch list with an Arabic morphology specialist, especially surface-pattern cases and derived verb patterns; (4) expand the reference to the full Quran before making general accuracy claims.");
  } else {
    lines.push("This is an offline fixture run, not a live Siwar benchmark. Run the script with a key or the public proxy to obtain real agreement numbers.");
  }
  lines.push("");
  return lines.join("\n");
}

async function main() {
  const config = resolveClientConfig(process.env);
  const num = (name, fallback) => {
    const v = process.env[name];
    if (v === undefined || v === "") return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
    return n;
  };
  const datasetPath = process.env.GOLD_PATTERNS || fileURLToPath(new URL("./.local/gold-patterns.json", import.meta.url));
  const dataset = JSON.parse(readFileSync(datasetPath, "utf8"));
  const client = createClient({
    mode: config.mode,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    timeoutMs: num("SIWAR_TIMEOUT_MS", DEFAULT_TIMEOUT_MS),
    maxRetries: num("SIWAR_MAX_RETRIES", DEFAULT_MAX_RETRIES),
    retryBaseMs: num("SIWAR_RETRY_BASE_MS", DEFAULT_RETRY_BASE_MS),
    maxRetryWaitMs: num("SIWAR_MAX_RETRY_WAIT_MS", DEFAULT_MAX_RETRY_WAIT_MS),
  });
  const results = await runBenchmark({
    dataset,
    client,
    pacingMs: num("SIWAR_PACING_MS", DEFAULT_PACING_MS),
    mode: config.mode === "direct" ? "live-direct" : "live-proxy",
    environment: {
      endpoint: sanitizeEndpointUrl(config.baseUrl),
      started_at: new Date().toISOString(),
      auth_mode: config.mode === "direct" ? "api_key_header" : "proxy_injected_key",
    },
  });
  const resultsPath = process.env.PATTERN_RESULTS || fileURLToPath(new URL("./.local/pattern-results.json", import.meta.url));
  const reportUrl = new URL("./PATTERNS-REPORT.md", import.meta.url);
  mkdirSync(dirname(resultsPath), { recursive: true });
  writeFileSync(resultsPath, JSON.stringify(results, null, 2) + "\n");
  const m = results.metrics;
  console.log(`Comparable entries: ${m.population.comparable_entries}`);
  console.log(`Normalized agreement: ${m.agreement.normalized_matches} (${pct(m.agreement.normalized_agreement_rate)})`);
  console.log(`Exact agreement: ${m.agreement.exact_matches} (${pct(m.agreement.exact_agreement_rate)})`);
  console.log(`Mismatches: ${m.agreement.mismatch_count}; empty: ${m.api.empty_responses}; technical failures: ${m.population.technical_failures}`);
  console.log(`Unique query words: ${results.meta.unique_query_words}; HTTP attempts: ${results.meta.network_requests}`);
  console.log("Results contain aggregate metrics and non-reconstructable diagnostics only; no Siwar response values are persisted.");
  if (m.population.technical_failures || !m.population.comparable_entries || !results.meta.network_requests) {
    throw new Error("Incomplete live run. Local diagnostics saved, Markdown report unchanged.");
  }
  writeFileSync(reportUrl, renderReport(results));
  console.log(`Wrote ${resultsPath} and benchmark/PATTERNS-REPORT.md`);
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  main().catch((err) => {
    // Never print request headers or keys. AuthError messages contain only the status.
    console.error(err?.message || "Benchmark failed");
    process.exitCode = 1;
  });
}
