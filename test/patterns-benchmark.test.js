import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  AuthError,
  DEFAULT_BASE_URL,
  computeMetrics,
  createClient,
  createFixtureClient,
  normalizePattern,
  patternSkeleton,
  renderReport,
  resolveClientConfig,
  runBenchmark,
  sanitizeEndpointUrl,
} from "../benchmark/run-patterns.mjs";
import {
  DEFAULT_MAQAM_CSV_URL,
  MAQAM_COMMIT,
  EXPECTED_VERSE_WORD_COUNTS,
  alignmentKey,
  buildGoldDataset,
  classifyAlignment,
  classifyReferenceSource,
  deriveReferenceEntry,
  fetchQuraniWord,
  parseCsv,
  parseExpectedCounts,
  parseVerseSpecs,
  resolveExpectedCounts,
  selectVerseRows,
  validateLocationCoverage,
  verbPatternFromTag,
} from "../benchmark/build-gold-patterns.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/pattern-responses.json", import.meta.url), "utf8"));

function entry(id, word, patterns, extra = {}) {
  const [s, a, p] = id.split(":").map(Number);
  return {
    id,
    surah: s,
    ayah: `${s}:${a}`,
    ayah_number: a,
    word_position: p,
    word,
    root: null,
    grammatical_class: patterns.length ? "nominal" : "other",
    reference_derivation: patterns.length ? "explicit-pattern" : "none",
    reference_patterns: patterns,
    reference_tags: [],
    ...extra,
  };
}

function dataset(entries) {
  return {
    meta: {
      title: "Test dataset",
      reference_source: "fixture",
      license: "fixture",
      verses: ["1:1-7"],
      derivation_rules: {},
      notes: [],
    },
    entries,
  };
}

function fakeClient(map) {
  const calls = [];
  return {
    calls,
    async requestPatterns(query) {
      calls.push(query);
      const r = map[query];
      if (!r) return { outcome: "api_error", status: 404, error: "http_error", attempts: 1 };
      if (r.outcome === "malformed" || r.outcome === "api_error") return { attempts: 1, ...r };
      return { outcome: "ok", status: 200, items: Array.isArray(r) ? r : r.body, attempts: 1 };
    },
  };
}

const items = (...patterns) => patterns.map((pattern, i) => ({ pattern, lemma: `l${i}`, lexiconName: `lex${i}` }));

// ---- normalization

test("patterns_normalize_ExactAndPresentationVariants", () => {
  assert.equal(normalizePattern("فَعْل"), "فَعْل");
  assert.equal(normalizePattern("  فَعْل  "), "فَعْل");
  assert.equal(normalizePattern("فَعَلَ"), normalizePattern("فَعَل"));
  assert.equal(normalizePattern("أَفْعَلَ"), normalizePattern("اَفْعَل"));
  assert.equal(normalizePattern("إِفْعَال"), normalizePattern("اِفْعَال"));
  assert.equal(normalizePattern("فُعْلَى"), normalizePattern("فُعْلَي"));
  assert.equal(normalizePattern("فَـعْل"), "فَعْل");
  assert.equal(normalizePattern("فَعْل\u200B"), "فَعْل");
  assert.equal(normalizePattern("فَعْلٌ"), "فَعْل");
});

test("patterns_normalize_KeepsDistinctVowelsAndShadda", () => {
  assert.notEqual(normalizePattern("فَعَل"), normalizePattern("فَعِل"));
  assert.notEqual(normalizePattern("فَعَل"), normalizePattern("فَعْل"));
  assert.notEqual(normalizePattern("فَعَّلَ"), normalizePattern("فَعَلَ"));
  assert.notEqual(normalizePattern("فِعْل"), normalizePattern("فَعْل"));
  assert.notEqual(normalizePattern("فَاعِل"), normalizePattern("فاعل"));
  assert.equal(normalizePattern("فَعَّلَ"), "فَعَّل");
  assert.equal(patternSkeleton("فَعَّلَ"), "فععل");
  assert.notEqual(patternSkeleton("فَعَّلَ"), patternSkeleton("فَعَلَ"));
  assert.equal(patternSkeleton("فَاعِل"), patternSkeleton("فاعل"));
});

test("patterns_normalize_PreservesFinalShaddaSukunAndCanonicalOrdering", () => {
  // Regression: final shadda must not be removed like a final vowel.
  assert.equal(normalizePattern("فَعَلّ"), "فَعَلّ");
  assert.notEqual(normalizePattern("فَعَلّ"), normalizePattern("فَعَل"));
  assert.equal(normalizePattern("فُعْلِيّ"), "فُعْلِيّ");
  // Final sukun is significant and must be preserved.
  assert.equal(normalizePattern("فَعَلْ"), "فَعَلْ");
  assert.notEqual(normalizePattern("فَعَلْ"), normalizePattern("فَعَل"));
  assert.equal(normalizePattern("فِلْ"), "فِلْ");
  assert.equal(normalizePattern("فَعِّلْ"), "فَعِّلْ");
  // Shadda combined with a final vowel: remove the vowel, keep shadda.
  assert.equal(normalizePattern("فَعَلَّ"), "فَعَلّ");
  assert.equal(normalizePattern("فَعَلُّ"), "فَعَلّ");
  assert.equal(normalizePattern("فَعَلٌّ"), "فَعَلّ");
  assert.equal(normalizePattern("فَعَلٍّ"), "فَعَلّ");
  // Shadda plus sukun: preserve both.
  assert.equal(normalizePattern("فَعَلّْ"), "فَعَلّْ");
  // Canonical Unicode ordering can put a vowel before shadda after NFC.
  const nonCanonical = "فَعَل\u0651\u064e";
  assert.equal(nonCanonical.normalize("NFC"), "فَعَل\u064e\u0651");
  assert.equal(normalizePattern(nonCanonical), normalizePattern("فَعَلَّ"));
  assert.equal(normalizePattern(nonCanonical), "فَعَلّ");
  // Dagger alef is not a short vowel/tanwin and stays.
  assert.equal(normalizePattern("فَعٰلَ"), "فَعٰل");
});

// ---- matching and metrics

test("patterns_run_ExactNormalizedMismatchEmptyExcluded", async () => {
  const client = fakeClient({
    "و1": items("فَعْل"),
    "و2": items("اَفْعَل"),
    "و3": items("فَعَلَ"),
    "و4": items("فاعل"),
    "و5": [],
    "و6": items("فِعْل"),
  });
  const ds = dataset([
    entry("1:1:1", "و1", ["فَعْل"]),
    entry("1:1:2", "و2", ["أَفْعَلَ"]),
    entry("1:1:3", "و3", ["فَعَّلَ"]),
    entry("1:1:4", "و4", ["فَاعِل"]),
    entry("1:1:5", "و5", ["فَعْل"]),
    entry("1:1:6", "و6", ["فَعْل"], { grammatical_class: "other" }),
  ]);
  const dsWithExcluded = dataset([...ds.entries, entry("1:1:7", "لا", [])]);
  const r = await runBenchmark({ dataset: dsWithExcluded, client, pacingMs: 0 });

  assert.deepEqual(client.calls, ["و1", "و2", "و3", "و4", "و5", "و6"], "excluded entry must not be queried");
  assert.equal(r.rows[0].outcome, "matched_exact");
  assert.equal(r.rows[0].exact_match, true);
  assert.equal(r.rows[1].outcome, "matched_normalized");
  assert.equal(r.rows[1].exact_match, false);
  assert.equal(r.rows[1].normalized_match, true);
  assert.equal(r.rows[2].outcome, "mismatch");
  assert.equal(r.rows[2].skeleton_match, false);
  assert.equal(r.rows[3].outcome, "mismatch");
  assert.equal(r.rows[3].skeleton_match, true);
  assert.equal(r.rows[4].outcome, "empty");
  assert.equal(r.rows[5].outcome, "mismatch");
  assert.equal(r.rows[6].outcome, "excluded");
  assert.equal(r.rows[6].excluded_reason, "no_reference_pattern");

  const p = r.metrics.population;
  const a = r.metrics.api;
  const g = r.metrics.agreement;
  assert.equal(p.total_reference_entries, 7);
  assert.equal(p.comparable_entries, 6);
  assert.equal(p.excluded_entries, 1);
  assert.equal(a.api_success, 6);
  assert.equal(a.empty_responses, 1);
  assert.equal(a.empty_response_rate, 16.67);
  assert.equal(a.api_coverage_rate, 100);
  assert.equal(g.exact_matches, 1);
  assert.equal(g.normalized_matches, 2);
  assert.equal(g.mismatch_count, 3);
  assert.equal(g.same_skeleton_mismatches, 2);
  assert.equal(g.different_skeleton_mismatches, 1);
  assert.equal(g.exact_agreement_rate, 16.67);
  assert.equal(g.normalized_agreement_rate, 33.33);
  assert.equal(g.mismatch_rate, 50);
  // Categories partition comparable entries.
  assert.equal(g.normalized_matches + g.mismatch_count + a.empty_responses + a.api_failures + a.malformed_responses, p.comparable_entries);
});

test("patterns_run_AmbiguousReferenceAnyPatternCounts", async () => {
  const client = fakeClient({ "و": items("فِعْل") });
  const r = await runBenchmark({
    dataset: dataset([entry("1:1:1", "و", ["فَعْل", "فِعْل"])]),
    client,
  });
  assert.equal(r.metrics.population.ambiguous_reference_entries, 1);
  assert.equal(r.rows[0].outcome, "matched_exact");
  assert.equal(r.rows[0].siwar.distinct_pattern_count, 1);
});

test("patterns_run_MultipleReturnedAndDuplicatesAndBlank", async () => {
  const client = fakeClient({
    "و1": items(" ", " ", "فَعْل", "فَعْل", "فَعِلَ", "فُعِلَ"),
    "و2": items(" ", " "),
  });
  const r = await runBenchmark({
    dataset: dataset([entry("1:1:1", "و1", ["فَعِلَ"]), entry("1:1:2", "و2", ["فَعْل"])]),
    client,
  });
  const s = r.rows[0].siwar;
  assert.equal(s.raw_result_count, 6);
  assert.equal(s.blank_pattern_count, 2);
  assert.equal(s.duplicate_count, 1);
  assert.equal(s.distinct_pattern_count, 3);
  assert.equal(s.ambiguous, true);
  assert.equal(r.rows[0].outcome, "matched_exact");
  assert.equal(s.returned_patterns, undefined, "returned patterns must not be persisted");
  assert.equal(s.distinct_patterns, undefined, "candidate sets must not be persisted");
  assert.equal(r.metrics.api.ambiguous_results, 1);
  assert.equal(r.rows[1].outcome, "empty");
  assert.equal(r.rows[1].siwar.blank_pattern_count, 2);
  assert.equal(r.metrics.api.empty_responses, 1);
});

test("patterns_run_ApiFailureAndMalformedAreNotMismatchesOrEmpty", async () => {
  const client = fakeClient({
    "و1": { outcome: "api_error", status: 503, error: "server_error" },
    "و2": { outcome: "malformed", status: 200, error: "invalid_json" },
    "و3": items("فَعْل"),
  });
  const r = await runBenchmark({
    dataset: dataset([entry("1:1:1", "و1", ["فَعْل"]), entry("1:1:2", "و2", ["فَعْل"]), entry("1:1:3", "و3", ["فَعْل"])]),
    client,
  });
  assert.equal(r.rows[0].outcome, "api_failure");
  assert.equal(r.rows[1].outcome, "malformed");
  assert.equal(r.metrics.api.api_failures, 1);
  assert.equal(r.metrics.api.malformed_responses, 1);
  assert.equal(r.metrics.api.api_failure_rate, 66.67);
  assert.equal(r.metrics.agreement.mismatch_count, 0);
  assert.equal(r.metrics.api.empty_responses, 0);
  assert.equal(r.metrics.api.api_success, 1);
});

test("patterns_run_RepeatedWordQueriedOnceAndPacing", async () => {
  const sleeps = [];
  const client = fakeClient({ "و1": items("فَعْل"), "و2": items("فَعْل") });
  const r = await runBenchmark({
    dataset: dataset([
      entry("1:1:1", "و1", ["فَعْل"]),
      entry("1:1:2", "و1", ["فَعْل"]),
      entry("1:1:3", "و2", ["فَعْل"]),
    ]),
    client,
    pacingMs: 250,
    sleep: async (ms) => sleeps.push(ms),
  });
  assert.deepEqual(client.calls, ["و1", "و2"]);
  assert.deepEqual(sleeps, [250]);
  assert.equal(r.meta.network_requests, 2);
  assert.equal(r.meta.unique_query_words, 2);
  assert.equal(r.rows[0].outcome, "matched_exact");
  assert.equal(r.rows[1].outcome, "matched_exact");
  assert.equal(r.metrics.population.comparable_entries, 3);
});

// ---- HTTP client and retries

function res(status, body, headers = {}) {
  return new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("patterns_client_AuthErrorsThrowWithoutRetryOrKeyLeak", async () => {
  for (const status of [401, 403]) {
    let calls = 0;
    const client = createClient({
      apiKey: "SUPER-SECRET-KEY",
      fetchImpl: async () => {
        calls++;
        return res(status, { error: "denied" });
      },
      maxRetries: 3,
      sleep: async () => assert.fail("auth error must not sleep/retry"),
    });
    await assert.rejects(
      () => client.requestPatterns("الحمد"),
      (err) => err instanceof AuthError && err.status === status && !err.message.includes("SUPER-SECRET-KEY"),
    );
    assert.equal(calls, 1);
  }
});

test("patterns_client_429HonorsRetryAfterThenSucceeds", async () => {
  let calls = 0;
  const sleeps = [];
  const client = createClient({
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return res(429, { error: "slow down" }, { "retry-after": "2" });
      return res(200, items("فَعْل"));
    },
    maxRetries: 2,
    sleep: async (ms) => sleeps.push(ms),
  });
  const r = await client.requestPatterns("الحمد");
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [2000]);
  assert.equal(r.outcome, "ok");
  assert.equal(r.items[0].pattern, "فَعْل");
});

test("patterns_client_RetryBoundsAndServerErrors", async () => {
  let calls = 0;
  const sleeps = [];
  const client = createClient({
    fetchImpl: async () => {
      calls++;
      return res(500, { error: "boom" });
    },
    maxRetries: 2,
    retryBaseMs: 100,
    sleep: async (ms) => sleeps.push(ms),
  });
  const r = await client.requestPatterns("الحمد");
  assert.equal(r.outcome, "api_error");
  assert.equal(r.status, 500);
  assert.equal(r.error, "server_error");
  assert.equal(calls, 3, "initial request + 2 retries");
  assert.deepEqual(sleeps, [100, 200]);
});

test("patterns_client_429ExhaustedAndRetryAfterCapped", async () => {
  let calls = 0;
  const sleeps = [];
  const client = createClient({
    fetchImpl: async () => {
      calls++;
      return res(429, { error: "limited" }, { "retry-after": "9999" });
    },
    maxRetries: 1,
    maxRetryWaitMs: 5000,
    sleep: async (ms) => sleeps.push(ms),
  });
  const r = await client.requestPatterns("الحمد");
  assert.equal(r.outcome, "api_error");
  assert.equal(r.error, "rate_limited");
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [5000]);
});

test("patterns_client_TimeoutsAndNetworkErrorsRetriedBounded", async () => {
  for (const [name, fakeError, expected] of [
    ["timeout", new DOMException("timed out", "TimeoutError"), "timeout"],
    ["network", new TypeError("fetch failed"), "network_error"],
  ]) {
    let calls = 0;
    const sleeps = [];
    const client = createClient({
      fetchImpl: async () => {
        calls++;
        throw fakeError;
      },
      maxRetries: 2,
      retryBaseMs: 50,
      sleep: async (ms) => sleeps.push(ms),
    });
    const r = await client.requestPatterns("الحمد");
    assert.equal(r.outcome, "api_error", name);
    assert.equal(r.error, expected, name);
    assert.equal(calls, 3, name);
    assert.deepEqual(sleeps, [50, 100], name);
  }
});

test("patterns_client_4xxOtherThanAuthNotRetried", async () => {
  let calls = 0;
  const client = createClient({
    fetchImpl: async () => {
      calls++;
      return res(400, { error: "bad request" });
    },
    maxRetries: 3,
    sleep: async () => assert.fail("must not retry 400"),
  });
  const r = await client.requestPatterns("الحمد");
  assert.equal(r.outcome, "api_error");
  assert.equal(r.status, 400);
  assert.equal(calls, 1);
});

test("patterns_client_MalformedResponses", async () => {
  const cases = [
    ["invalid JSON", "{not json"],
    ["not array", { pattern: "فَعْل" }],
    ["missing field", [{ pattern: "فَعْل", lemma: "حَمْد" }]],
    ["non-object item", ["فَعْل"]],
    ["wrong field type", [{ pattern: 1, lemma: "حَمْد", lexiconName: "lex" }]],
  ];
  for (const [name, body] of cases) {
    const client = createClient({ fetchImpl: async () => res(200, body), maxRetries: 0 });
    const r = await client.requestPatterns("الحمد");
    assert.equal(r.outcome, "malformed", name);
  }
});

test("patterns_client_RequestContractEncodesArabicAndSendsKeyHeader", async () => {
  let seen;
  const client = createClient({
    mode: "direct",
    baseUrl: DEFAULT_BASE_URL + "/",
    apiKey: "KEY-123",
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return res(200, []);
    },
  });
  const r = await client.requestPatterns("الحمد");
  assert.equal(r.outcome, "ok");
  assert.equal(seen.url, `${DEFAULT_BASE_URL}/api/v1/external/public/pattern?query=%D8%A7%D9%84%D8%AD%D9%85%D8%AF`);
  assert.equal(seen.init.method, "GET");
  assert.equal(seen.init.redirect, "manual");
  assert.equal(seen.init.headers.apikey, "KEY-123");
  assert.equal(seen.init.headers.accept, "application/json");
  assert.equal(seen.init.headers["x-full"], undefined);
  assert.ok(seen.init.signal instanceof AbortSignal);
});

test("patterns_client_ProxyModeSendsFullHeaderWithoutKey", async () => {
  let seen;
  const client = createClient({
    mode: "proxy",
    baseUrl: "https://proxy.test",
    apiKey: null,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return res(200, []);
    },
  });
  await client.requestPatterns("الحمد");
  assert.equal(seen.init.headers.apikey, undefined);
  assert.equal(seen.init.headers["x-full"], "1");
});

test("patterns_client_RejectsConflictingConfigBeforeAnyRequest", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return res(200, []);
  };
  assert.throws(
    () => createClient({ baseUrl: "https://proxy.test", apiKey: "SECRET-KEY", fetchImpl }),
    /custom base URL/,
  );
  assert.throws(
    () => createClient({ mode: "proxy", baseUrl: "https://proxy.test", apiKey: "SECRET-KEY", fetchImpl }),
    /must not receive an API key/,
  );
  assert.throws(
    () => createClient({ mode: "direct", apiKey: null, fetchImpl }),
    /requires an API key/,
  );
  assert.equal(calls, 0, "configuration error must happen before fetch");
});

test("patterns_config_SeparatesDirectAndProxyModes", () => {
  assert.deepEqual(resolveClientConfig({ SIWAR_KEY: "KEY-123" }), {
    mode: "direct",
    baseUrl: DEFAULT_BASE_URL,
    apiKey: "KEY-123",
  });
  assert.deepEqual(resolveClientConfig({ SIWAR_BASE_URL: "https://proxy.test" }), {
    mode: "proxy",
    baseUrl: "https://proxy.test",
    apiKey: null,
  });
  assert.throws(
    () => resolveClientConfig({ SIWAR_KEY: "TOP-SECRET-KEY", SIWAR_BASE_URL: "https://proxy.test" }),
    (err) => /Conflicting configuration/.test(err.message) && !err.message.includes("TOP-SECRET-KEY"),
  );
  assert.throws(() => resolveClientConfig({}), /Set SIWAR_KEY/);
});

test("patterns_client_DirectModeDoesNotFollowRedirectsOrForwardKey", async () => {
  const seen = [];
  const client = createClient({
    mode: "direct",
    apiKey: "REDIRECT-SECRET-KEY",
    maxRetries: 2,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return new Response(null, { status: 302, headers: { location: "https://evil.test/steal" } });
    },
    sleep: async () => assert.fail("redirect must not be retried"),
  });
  const r = await client.requestPatterns("الحمد");
  assert.equal(r.outcome, "api_error");
  assert.equal(r.status, 302);
  assert.equal(r.error, "http_error");
  assert.equal(seen.length, 1, "redirect target must never receive the request");
  assert.equal(seen[0].init.redirect, "manual");
  assert.equal(seen[0].init.headers.apikey, "REDIRECT-SECRET-KEY");
  assert.ok(!seen[0].url.includes("evil.test"));
});

test("patterns_cli_RejectsConflictingCredentialsBeforeRequest", async () => {
  const run = promisify(execFile);
  let err;
  try {
    await run(process.execPath, ["benchmark/run-patterns.mjs"], {
      env: {
        ...process.env,
        SIWAR_KEY: "CLI-CONFLICT-SECRET",
        SIWAR_BASE_URL: "http://127.0.0.1:9",
      },
    });
  } catch (e) {
    err = e;
  }
  assert.ok(err, "conflicting configuration must fail");
  assert.match(err.stderr, /Conflicting configuration/);
  assert.ok(!err.stderr.includes("CLI-CONFLICT-SECRET"));
});

test("patterns_credentialsNeverAppearInResultsOrReport", async () => {
  const secret = "DO-NOT-LEAK-THIS-KEY";
  const client = fakeClient({ "و1": items("فَعْل") });
  const r = await runBenchmark({
    dataset: dataset([entry("1:1:1", "و1", ["فَعْل"])]),
    client,
    mode: "fixture",
    environment: { endpoint: "https://siwar.ksaa.gov.sa", auth_mode: "api_key_header" },
  });
  const report = renderReport(r);
  const dump = JSON.stringify(r) + report;
  assert.ok(!dump.includes(secret));
  assert.ok(!dump.includes("DO-NOT-LEAK"));
});

// ---- fixtures, Unicode, determinism, report

test("patterns_fixtureClient_OfflineRunAndDeterministicReport", async () => {
  const client = createFixtureClient(fixture);
  const ds = dataset([
    entry("1:2:1", "الحمد", ["فَعْل"]),
    entry("1:2:3", "العالمين", ["فَاعَلَ"]),
    entry("1:2:4", "العالمين", ["فَاعِل"]),
    entry("1:5:2", "نعبد", ["فَعَلَ"]),
    entry("2:255:2", "لا", ["فَعْل"]),
    entry("1:1:2", "الله", []),
  ]);
  const opts = {
    dataset: ds,
    client,
    pacingMs: 0,
    mode: "fixture",
    environment: { endpoint: "fixture", auth_mode: "none" },
  };
  const r1 = await runBenchmark(opts);
  const r2 = await runBenchmark(opts);
  assert.deepEqual(r1, r2);

  const rep1 = renderReport(r1);
  const rep2 = renderReport(r2);
  assert.equal(rep1, rep2);
  assert.match(rep1, /NOT live API measurements/);
  assert.ok(rep1.includes("not committed"));
  assert.ok(rep1.includes("build-gold-patterns.mjs"));
  for (const heading of [
    "## 1. Objective",
    "## 2. Reference source and licence",
    "## 3. Dataset composition",
    "## 4. Methodology",
    "## 5. Normalization and matching rules",
    "## 6. Execution environment and reproduction commands",
    "## 7. Actual benchmark results",
    "## 8. Representative mismatches",
    "## 9. Linguistic and technical limitations",
    "## 10. Conclusions and recommendations",
  ]) {
    assert.ok(rep1.includes(heading), heading);
  }

  const byId = Object.fromEntries(r1.rows.map((x) => [x.id, x]));
  assert.equal(byId["1:2:1"].outcome, "matched_exact");
  assert.equal(byId["1:2:1"].siwar.duplicate_count, 1);
  assert.equal(byId["1:2:1"].siwar.blank_pattern_count, 1);
  assert.equal(byId["1:2:3"].outcome, "matched_normalized");
  assert.equal(byId["1:5:2"].outcome, "matched_exact");
  assert.equal(byId["2:255:2"].outcome, "empty");
  assert.equal(byId["1:1:2"].outcome, "excluded");
  assert.equal(byId["1:2:1"].word, "الحمد");
  assert.equal(byId["1:2:1"].reference_pattern_count, 1);
  assert.equal(byId["1:2:1"].reference_patterns, undefined);
  assert.equal(r1.meta.network_requests, 0, "offline fixture run must report zero HTTP requests");
  assert.equal(r1.meta.unique_query_words, 4);
  assert.ok(!JSON.stringify(r1).includes("فَعْل"), "reference and returned pattern values must not persist");
  assert.ok(rep1.includes("العالمين"));
  assert.ok(rep1.includes("| 1:2:4 | mismatch |"));
  assert.ok(rep1.includes("Pattern values are omitted"));
});

test("patterns_fixtureClient_ZeroHttpAttemptsForAllResponseBranches", async () => {
  const client = createFixtureClient({
    responses: {
      ok: { status: 200, body: [] },
      http: { status: 500, body: [] },
      invalid: { status: 200 },
      malformed: { status: 200, body: { not: "array" } },
      auth: { status: 401, body: [] },
    },
  });
  for (const query of ["ok", "http", "invalid", "malformed"]) {
    const response = await client.requestPatterns(query);
    assert.equal(response.attempts, 0, `${query} branch must report zero HTTP attempts`);
  }
  const missing = await client.requestPatterns("missing");
  assert.equal(missing.outcome, "api_error");
  assert.equal(missing.attempts, 0, "missing fixture entry must report zero HTTP attempts");
  await assert.rejects(
    () => client.requestPatterns("auth"),
    (err) => err instanceof AuthError && err.attempts === 0,
  );

  const r = await runBenchmark({
    dataset: dataset([
      entry("1:1:1", "ok", ["فَعْل"]),
      entry("1:1:2", "ok", ["فَعْل"]),
      entry("1:1:3", "missing", ["فَعْل"]),
      entry("1:1:4", "malformed", ["فَعْل"]),
    ]),
    client,
    pacingMs: 0,
    mode: "fixture",
    environment: { endpoint: "fixture", auth_mode: "none" },
  });
  assert.equal(r.meta.network_requests, 0, "offline fixture run must report zero HTTP attempts");
  assert.equal(r.meta.unique_query_words, 3, "unique grouped query words stay independent");
  assert.equal(r.metrics.api.api_failures, 1);
  assert.equal(r.metrics.api.malformed_responses, 1);
});

test("patterns_fixtureClient_MissingAndMalformedResponses", async () => {
  const client = createFixtureClient({
    responses: {
      "و1": { status: 500, body: [] },
      "و2": { status: 200, body: { not: "array" } },
      "و3": { status: 200, body: [] },
    },
  });
  const r = await runBenchmark({
    dataset: dataset([
      entry("1:1:1", "و1", ["فَعْل"]),
      entry("1:1:2", "و2", ["فَعْل"]),
      entry("1:1:3", "و3", ["فَعْل"]),
      entry("1:1:4", "missing", ["فَعْل"]),
    ]),
    client,
  });
  assert.equal(r.rows[0].outcome, "api_failure");
  assert.equal(r.rows[1].outcome, "malformed");
  assert.equal(r.rows[2].outcome, "empty");
  assert.equal(r.rows[3].outcome, "api_failure");
  assert.equal(r.metrics.api.api_failures, 2);
  assert.equal(r.metrics.api.malformed_responses, 1);
});

test("patterns_report_DeterministicAndLiveFlagged", async () => {
  const client = fakeClient({ "و1": items("فَعْل"), "و2": items("فَعَل") });
  const ds = dataset([
    entry("1:1:1", "و1", ["فَعْل"]),
    entry("1:1:2", "و2", ["فَعَّلَ"]),
  ]);
  const r = await runBenchmark({
    dataset: ds,
    client,
    mode: "live-proxy",
    environment: { endpoint: "https://siwar-explorer.itqan.dev", auth_mode: "proxy_injected_key" },
  });
  const rep = renderReport(r);
  assert.match(rep, /Run type:\*\* Live API run \(live-proxy\)/);
  assert.ok(!rep.includes("NOT live API measurements"));
  assert.equal(rep, renderReport(r));
  assert.ok(rep.includes("| و2 | 1:1 | 1:1:2 | mismatch |"));
  assert.ok(rep.includes("Pattern values are omitted"));
  assert.ok(!rep.includes("| Reference pattern |"));
  assert.ok(!rep.includes("Siwar distinct patterns"));
});

test("patterns_unicodeValuesPreservedInResultsWithoutSiwarResponseRetention", async () => {
  const word = "الْمُسْتَقِيم";
  const refPattern = "مُسْتَفْعِل";
  const returnedPattern = "مُسْتَفْعَل";
  const lemma = "LEMMA-SHOULD-NOT-PERSIST";
  const r = await runBenchmark({
    dataset: dataset([entry("1:6:3", word, [refPattern])]),
    client: fakeClient({ [word]: [{ pattern: returnedPattern, lemma, lexiconName: "lex-secret" }] }),
  });
  const serial = JSON.stringify(r);
  assert.ok(serial.includes(word), "reference word must keep Unicode characters");
  assert.equal(r.rows[0].word, word);
  assert.equal(r.rows[0].response_retention, undefined);
  assert.ok(!serial.includes(returnedPattern), "returned pattern must not persist");
  assert.ok(!serial.includes(lemma), "returned lemma must not persist");
  assert.ok(!serial.includes("lex-secret"), "lexicon response value must not persist");
  assert.ok(!serial.includes(refPattern), "reference pattern value must not persist in results");
  assert.match(r.meta.response_retention, /memory only/);
});

test("patterns_run_InvalidInputsThrow", async () => {
  await assert.rejects(() => runBenchmark({ dataset: {}, client: fakeClient({}) }), /Invalid reference dataset/);
  await assert.rejects(() => runBenchmark({ dataset: dataset([]), client: null }), /client is required/);
});

// ---- metrics audit: single vs multi candidate and class breakdown

test("patterns_metrics_SingleVsMultiCandidateAndClassBreakdown", async () => {
  const client = fakeClient({
    "و1": items("فَعَل"),
    "و2": items("فَعَلَ", "فَعَّلَ"),
    "و3": items("فِعْل"),
    "و4": items("فَاعِل", "فَعَال"),
    "و5": [],
  });
  const r = await runBenchmark({
    dataset: dataset([
      entry("1:1:1", "و1", ["فَعَلَ"], { grammatical_class: "verb", reference_derivation: "verb-form-tag" }),
      entry("1:1:2", "و2", ["فَعَلَ"], { grammatical_class: "verb", reference_derivation: "verb-form-tag" }),
      entry("1:1:3", "و3", ["فَعْل"], { grammatical_class: "nominal", reference_derivation: "explicit-pattern" }),
      entry("1:1:4", "و4", ["فَاعِل"], { grammatical_class: "nominal", reference_derivation: "explicit-pattern" }),
      entry("1:1:5", "و5", ["فَعْل"], { grammatical_class: "nominal", reference_derivation: "explicit-pattern" }),
    ]),
    client,
  });
  const m = r.metrics;
  assert.equal(m.population.comparable_entries, 5);
  assert.equal(m.agreement.exact_matches, 2);
  assert.equal(m.agreement.normalized_matches, 3);
  assert.equal(m.agreement.mismatch_count, 1);
  assert.equal(m.agreement.single_candidate_entries, 2);
  assert.equal(m.agreement.single_candidate_normalized_matches, 1);
  assert.equal(m.agreement.single_candidate_agreement_rate, 50);
  assert.equal(m.agreement.multi_candidate_entries, 2);
  assert.equal(m.agreement.multi_candidate_normalized_matches, 2);
  assert.equal(m.agreement.multi_candidate_agreement_rate, 100);
  assert.equal(m.agreement.zero_candidate_entries, 1);
  assert.equal(m.agreement.matches_from_multi_candidate, 2);
  assert.equal(m.agreement.share_of_matches_from_multi_candidate, 66.67);
  assert.equal(m.api.ambiguous_results, 2);
  assert.equal(m.api.ambiguous_result_rate, 40);
  assert.equal(m.api.ambiguous_result_rate_among_nonempty, 50);
  assert.equal(m.breakdown.by_class.verb.entries, 2);
  assert.equal(m.breakdown.by_class.verb.normalized_agreement_rate, 100);
  assert.equal(m.breakdown.by_class.verb.single_candidate_entries, 1);
  assert.equal(m.breakdown.by_class.verb.single_candidate_normalized_matches, 1);
  assert.equal(m.breakdown.by_class.verb.multi_candidate_entries, 1);
  assert.equal(m.breakdown.by_class.nominal.entries, 3);
  assert.equal(m.breakdown.by_class.nominal.normalized_agreement_rate, 33.33);
  assert.equal(m.breakdown.by_class.nominal.single_candidate_entries, 1);
  assert.equal(m.breakdown.by_class.nominal.single_candidate_normalized_matches, 0);
  assert.equal(m.breakdown.by_class.nominal.multi_candidate_entries, 1);
  assert.equal(m.breakdown.by_class.nominal.empty_responses, 1);
  // Recomputing from rows gives identical metrics.
  assert.deepEqual(computeMetrics(r.rows), m);
  const report = renderReport({ ...r, meta: { ...r.meta, mode: "live-proxy", environment: {} } });
  assert.ok(report.includes("unambiguous agreement"));
  assert.ok(report.includes("Any-returned-pattern agreement is therefore optimistic"));
  assert.ok(report.includes("### Breakdown by grammatical class"));
  assert.ok(report.includes("Overlapping categories and denominators"));
});

// ---- local reference builder

test("builder_ParseCsvSelectAndDeriveReferenceRules", () => {
  const csv = [
    "surah_index,verse_index,word_index,tanzil_imlaay",
    '1,1,1,"بسم، الله"',
    "1,1,2,الله",
    "1,2,1,الحمد",
    "2,3,1,الذين",
  ].join("\n");
  assert.equal(parseCsv(csv)[1][3], "بسم، الله");
  const rows = selectVerseRows(csv, ["1:1"]);
  assert.deepEqual(rows.map((x) => x.loc), ["1:1:1", "1:1:2"]);
  assert.equal(rows[1].word, "الله");

  const base = { surah: 1, ayah: 2, word_position: 1, word: "الحمد", source_word_uthmani: "ٱلْحَمْدُ" };
  const nominal = deriveReferenceEntry({
    ...base,
    loc: "1:2:1",
    tags: [
      { category: "Asma", code: "سم", meaning: "noun" },
      { category: "Sarf", code: "و41", meaning: "وزن الكلمة: فَعْل" },
      { category: "Root", code: "حمد", meaning: "حمد" },
    ],
  });
  assert.equal(nominal.grammatical_class, "nominal");
  assert.equal(nominal.reference_derivation, "explicit-pattern");
  assert.deepEqual(nominal.reference_patterns, ["فَعْل"]);
  assert.equal(nominal.root, "حمد");
  assert.equal(nominal.ayah, "1:2");
  assert.equal(nominal.ayah_number, 2);

  const verb = deriveReferenceEntry({
    ...base,
    loc: "1:5:2",
    word: "نعبد",
    tags: [
      { category: "Afal", code: "فع", meaning: "verb" },
      { category: "Sarf", code: "ف21", meaning: "باب فَعَل مطلق (الأفعال وما اشتق منها)" },
      { category: "Sarf", code: "ف2", meaning: "فَعَلَ-يَفْعُلُ (الأفعال وما اشتق منها)" },
    ],
  });
  assert.equal(verb.grammatical_class, "verb");
  assert.equal(verb.reference_derivation, "verb-form-tag");
  assert.deepEqual(verb.reference_patterns, ["فَعَلَ"]);

  assert.equal(verbPatternFromTag({ meaning: "فَعُلَ-يَفْعُلُ (الأفعال وما اشتق منها)" }), "فَعُلَ");
  assert.equal(verbPatternFromTag({ meaning: "فَعَّلَ (الأفعال وما اشتق منها)" }), "فَعَّلَ");
  assert.equal(verbPatternFromTag({ meaning: "أَفْعَلَ (الأفعال وما اشتق منها)" }), "أَفْعَلَ");

  const none = deriveReferenceEntry({
    ...base,
    loc: "1:1:2",
    word: "الله",
    tags: [{ category: "Asma", code: "سم", meaning: "noun" }],
  });
  assert.deepEqual(none.reference_patterns, []);
  assert.equal(none.reference_derivation, "none");
});

test("builder_BuildDatasetCountsAndLicenseNote", () => {
  const src = [
    {
      loc: "1:2:1", surah: 1, ayah: 2, word_position: 1, word: "الحمد", source_word_uthmani: "ٱلْحَمْدُ",
      tags: [{ category: "Asma", code: "سم", meaning: "n" }, { category: "Sarf", code: "و41", meaning: "وزن الكلمة: فَعْل" }],
    },
    {
      loc: "1:5:2", surah: 1, ayah: 5, word_position: 2, word: "نعبد", source_word_uthmani: "نَعْبُدُ",
      tags: [{ category: "Afal", code: "فع", meaning: "v" }, { category: "Sarf", code: "ف21", meaning: "باب فَعَل مطلق" }],
    },
    {
      loc: "1:1:2", surah: 1, ayah: 1, word_position: 2, word: "الله", source_word_uthmani: "ٱللَّهِ", tags: [],
    },
  ];
  const ds = buildGoldDataset(src, { retrieved: "2026-12-21", droppedJoinedToken: 1 });
  assert.deepEqual(ds.counts, { total: 3, verb_pattern: 1, explicit_pattern: 1, ambiguous: 0, none: 1, dropped_joined_token: 1 });
  assert.equal(ds.meta.license, "Misraj Non-Commercial License (NCL)");
  assert.match(ds.meta.license_notes, /do not commit/i);
  assert.equal(ds.entries[0].reference_patterns[0], "فَعْل");
  assert.equal(ds.entries[1].reference_patterns[0], "فَعَلَ");
});

test("builder_AlignmentVerificationAcceptsOrthographicDifferencesAndRejectsMismatches", () => {
  assert.equal(alignmentKey("ٱلۡعَٰلَمِينَ"), alignmentKey("العالمين"));
  assert.equal(classifyAlignment("العالمين", "ٱلۡعَٰلَمِينَ").kind, "normalized");
  assert.equal(classifyAlignment("يئوده", "يَـُٔودُهُۥ").kind, "normalized");
  assert.equal(classifyAlignment("آمنوا", "ءَامَنُواْ").kind, "normalized");

  const absentDagger = classifyAlignment("الرحمن", "ٱلرَّحۡمَٰنِ");
  assert.equal(absentDagger.ok, true);
  assert.equal(absentDagger.kind, "orthographic");
  assert.equal(absentDagger.rule, "dagger_alef_absent");
  assert.equal(classifyAlignment("إله", "إِلَٰهَ").rule, "dagger_alef_absent");
  assert.equal(classifyAlignment("وإلى", "وَإِلَىٰ").rule, "dagger_alef_absent");

  const rasmWaw = classifyAlignment("الصلاة", "ٱلصَّلَوٰةَ");
  assert.equal(rasmWaw.ok, true);
  assert.equal(rasmWaw.kind, "orthographic");
  assert.equal(rasmWaw.rule, "rasm_waw_for_alif");

  const misaligned = classifyAlignment("مالك", "مَلِكِ");
  assert.equal(misaligned.ok, false);
  assert.match(misaligned.reason, /alignment mismatch/);
  assert.equal(classifyAlignment("الحمد", "").ok, false);
});

test("builder_LocationCoverageRejectsMissingFirstMiddleFinalDuplicateAndUnexpectedPositions", () => {
  const header = "surah_index,verse_index,word_index,tanzil_imlaay";
  const csvFor = (positions) =>
    `${header}\n${positions.map((p) => `1,1,${p},word${p}`).join("\n")}\n`;
  const valid = selectVerseRows(csvFor([1, 2, 3, 4]), ["1:1"]);
  assert.deepEqual(validateLocationCoverage(valid, ["1:1"]), { checked: 4, verses: 1 });

  const missingFirst = selectVerseRows(csvFor([2, 3, 4]), ["1:1"]);
  assert.throws(() => validateLocationCoverage(missingFirst, ["1:1"]), /Missing MAQAM location: 1:1:1/);

  const missingMiddle = selectVerseRows(csvFor([1, 3, 4]), ["1:1"]);
  assert.throws(() => validateLocationCoverage(missingMiddle, ["1:1"]), /Missing MAQAM location: 1:1:2/);

  const missingFinal = selectVerseRows(csvFor([1, 2, 3]), ["1:1"]);
  assert.throws(() => validateLocationCoverage(missingFinal, ["1:1"]), /Missing MAQAM location: 1:1:4/);

  const duplicate = selectVerseRows(`${header}\n1,1,1,a\n1,1,1,b\n1,1,2,c\n1,1,3,d\n1,1,4,e\n`, ["1:1"]);
  assert.throws(() => validateLocationCoverage(duplicate, ["1:1"]), /Duplicate/);

  const unexpected = selectVerseRows(csvFor([1, 2, 3, 4, 5]), ["1:1"]);
  assert.throws(() => validateLocationCoverage(unexpected, ["1:1"]), /Unexpected MAQAM location: 1:1:5/);

  const missingVerse = selectVerseRows(csvFor([1, 2, 3, 4]), ["1:1", "1:2"]);
  assert.throws(() => validateLocationCoverage(missingVerse, ["1:1", "1:2"]), /Missing MAQAM locations for verse: 1:2/);

  // Expected counts come from an independent documented table or supplied counts,
  // never from the CSV being validated.
  const supplied = validateLocationCoverage(
    selectVerseRows(csvFor([1, 2]), ["1:1"]),
    ["1:1"],
    { expectedCounts: { "1:1": 2 } },
  );
  assert.deepEqual(supplied, { checked: 2, verses: 1 });
  assert.throws(() => resolveExpectedCounts(["3:4"]), /Missing expected word count for verse\(s\): 3:4/);
  assert.equal(EXPECTED_VERSE_WORD_COUNTS["61:2"], 8, "61:2 count includes dropped joined token 61:2:1");
});

test("builder_BuildDatasetRejectsMisalignedWords", () => {
  const bad = [{
    loc: "1:1:1", surah: 1, ayah: 1, word_position: 1, word: "مالك", source_word_uthmani: "مَلِكِ", tags: [],
  }];
  assert.throws(() => buildGoldDataset(bad), /Misaligned reference word at 1:1:1/);

  const ok = [{
    loc: "1:1:1", surah: 1, ayah: 1, word_position: 1, word: "الصلاة", source_word_uthmani: "ٱلصَّلَوٰةَ", tags: [],
  }];
  const ds = buildGoldDataset(ok, { retrieved: "2026-12-21", droppedJoinedToken: 1 });
  assert.equal(ds.meta.alignment.checked, 1);
  assert.equal(ds.meta.alignment.orthographic_exceptions.length, 1);
  assert.equal(ds.meta.alignment.orthographic_exceptions[0].rule, "rasm_waw_for_alif");
  assert.equal(ds.meta.alignment.segmentation_exceptions[0].id, "61:2:1");
});

test("builder_CliEndToEndOfflineWithMockQuraniServerAndMockedProvenance", async () => {
  const dir = mkdtempSync(join(tmpdir(), "patterns-builder-"));
  const csvPath = join(dir, "maqam.mini.csv");
  const outPath = join(dir, "gold.json");
  // 1:3 has two MAQAM tokens in the documented expected-count table.
  writeFileSync(
    csvPath,
    ["surah_index,verse_index,word_index,tanzil_imlaay", "1,3,1,الرحمن", "1,3,2,الرحيم"].join("\n") + "\n",
  );
  const server = createServer((req, res) => {
    if (req.url === "/gw/qh/v1/morphology/word/1:3:1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: {
          word: { text: "ٱلرَّحۡمَٰنِ" },
          morphology: { all_tags: [{ category: "Asma", code: "سم", meaning: "noun" }, { category: "Sarf", code: "و1", meaning: "وزن الكلمة: افْع" }] },
        },
      }));
      return;
    }
    if (req.url === "/gw/qh/v1/morphology/word/1:3:2") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: {
          word: { text: "ٱلرَّحِيمِ" },
          morphology: { all_tags: [{ category: "Asma", code: "سم", meaning: "proper noun" }] },
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const run = promisify(execFile);
    await run(process.execPath, ["benchmark/build-gold-patterns.mjs"], {
      env: {
        ...process.env,
        QURANI_BASE_URL: `http://127.0.0.1:${port}`,
        MAQAM_CSV_PATH: csvPath,
        GOLD_PATTERNS_OUT: outPath,
        GOLD_VERSES: "1:3",
        QURANI_PACING_MS: "0",
        QURANI_MAX_RETRIES: "0",
      },
    });
    const ds = JSON.parse(readFileSync(outPath, "utf8"));
    assert.equal(ds.meta.maqam_commit, null);
    assert.match(ds.meta.word_text_source, /custom file/);
    assert.equal(ds.entries.length, 2);
    assert.deepEqual(ds.entries[0].reference_patterns, ["افْع"]);
    assert.equal(ds.entries[0].source_word_uthmani, "ٱلرَّحۡمَٰنِ");
    assert.deepEqual(ds.entries[1].reference_patterns, []);
    assert.equal(ds.entries[1].grammatical_class, "nominal");
    assert.deepEqual(ds.meta.expected_verse_word_counts, { "1:3": 2 });
    assert.deepEqual(ds.meta.expected_verse_word_count_sources, { "1:3": "documented_default" });
    assert.equal(ds.meta.source_kind, "mocked");
    assert.equal(ds.meta.official_reference, false);
    assert.match(ds.meta.reference_source, /Mocked morphology endpoint/);
    assert.ok(!/word-level morphology API, Sarf tags/.test(ds.meta.reference_source));
    assert.ok(!ds.meta.source_url.includes("/gw/"));
    assert.match(ds.meta.license, /Unverified/);
    assert.match(ds.meta.attribution, /not official Qurani\.ai annotations/);
    assert.equal(ds.meta.retrieved.length, 10);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- CodeRabbit regression coverage

test("patterns_client_BodyReadTransientErrorsRetriedAndJsonSyntaxNotRetried", async () => {
  for (const [name, fakeError, expected] of [
    ["timeout", new DOMException("timed out", "TimeoutError"), "timeout"],
    ["network", new TypeError("body stream failed"), "network_error"],
  ]) {
    let calls = 0;
    const sleeps = [];
    const client = createClient({
      fetchImpl: async () => {
        calls++;
        return {
          status: 200,
          headers: new Headers(),
          json: async () => {
            throw fakeError;
          },
        };
      },
      maxRetries: 2,
      retryBaseMs: 50,
      sleep: async (ms) => sleeps.push(ms),
    });
    const r = await client.requestPatterns("الحمد");
    assert.equal(r.outcome, "api_error", name);
    assert.equal(r.error, expected, name);
    assert.equal(r.attempts, 3, name);
    assert.equal(calls, 3, name);
    assert.deepEqual(sleeps, [50, 100], name);
  }

  let syntaxCalls = 0;
  const syntaxClient = createClient({
    fetchImpl: async () => {
      syntaxCalls++;
      return res(200, "{not json");
    },
    maxRetries: 2,
    sleep: async () => assert.fail("JSON syntax error must not be retried"),
  });
  const sr = await syntaxClient.requestPatterns("الحمد");
  assert.equal(sr.outcome, "malformed");
  assert.equal(sr.error, "invalid_json");
  assert.equal(sr.attempts, 1);
  assert.equal(syntaxCalls, 1);
});

test("patterns_metrics_NetworkRequestsCountRetriesAndFailuresWithSeparateUniqueQueries", async () => {
  // Same query repeated in the dataset: one unique query, two HTTP attempts (429 then success).
  let calls = 0;
  const client = createClient({
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return res(429, { error: "slow down" }, { "retry-after": "0" });
      return res(200, items("فَعْل"));
    },
    maxRetries: 2,
    sleep: async () => {},
  });
  const r = await runBenchmark({
    dataset: dataset([
      entry("1:1:1", "و1", ["فَعْل"]),
      entry("1:1:2", "و1", ["فَعْل"]),
    ]),
    client,
  });
  assert.equal(calls, 2);
  assert.equal(r.meta.retries, 1);
  assert.equal(r.meta.network_requests, 2, "429 plus success is two HTTP attempts");
  assert.equal(r.meta.unique_query_words, 1, "repeated query is one unique query");
  assert.equal(r.rows[0].outcome, "matched_exact");
  assert.equal(r.rows[1].outcome, "matched_exact");

  // Failed attempts after exhausted retries are also counted.
  let failCalls = 0;
  const failing = createClient({
    fetchImpl: async () => {
      failCalls++;
      return res(500, { error: "boom" });
    },
    maxRetries: 2,
    retryBaseMs: 0,
    sleep: async () => {},
  });
  const failed = await runBenchmark({
    dataset: dataset([
      entry("1:1:1", "و1", ["فَعْل"]),
      entry("1:1:2", "و1", ["فَعِل"]),
    ]),
    client: failing,
  });
  assert.equal(failCalls, 3, "initial attempt plus two retries");
  assert.equal(failed.meta.network_requests, 3);
  assert.equal(failed.meta.retries, 2);
  assert.equal(failed.meta.unique_query_words, 1);
  assert.equal(failed.metrics.population.technical_failures, 2);
});

test("patterns_metrics_PopulationInvariantsAndZeroDenominators", async () => {
  const client = fakeClient({
    "و1": items("فَعْل"),
    "و2": items("فَعْل", "فَعِل"),
    "و3": [],
    "و4": { outcome: "malformed", status: 200, error: "invalid_json" },
    "و5": { outcome: "api_error", status: 503, error: "server_error" },
  });
  const r = await runBenchmark({
    dataset: dataset([
      entry("1:1:1", "و1", ["فَعْل"]),
      entry("1:1:2", "و2", ["فَعِل"]),
      entry("1:1:3", "و3", ["فَعْل"]),
      entry("1:1:4", "و4", ["فَعْل"]),
      entry("1:1:5", "و5", ["فَعْل"]),
      entry("1:1:6", "لا", []),
    ]),
    client,
    mode: "live-proxy",
    environment: { endpoint: "https://siwar-explorer.itqan.dev", auth_mode: "proxy_injected_key" },
  });
  const p = r.metrics.population;
  const a = r.metrics.api;
  const g = r.metrics.agreement;
  assert.equal(p.total_reference_entries, 6);
  assert.equal(p.comparable_entries, 5);
  assert.equal(p.excluded_entries, 1);
  assert.equal(p.evaluated_entries, 3);
  assert.equal(p.single_candidate_entries, 1);
  assert.equal(p.multi_candidate_entries, 1);
  assert.equal(p.empty_responses, 1);
  assert.equal(p.technical_failures, 2);
  assert.equal(p.evaluated_entries, p.single_candidate_entries + p.multi_candidate_entries + p.empty_responses);
  assert.equal(p.comparable_entries, p.evaluated_entries + p.technical_failures);
  assert.equal(p.comparable_entries, g.normalized_matches + g.mismatch_count + p.empty_responses + p.technical_failures);
  assert.equal(a.evaluated_entries, p.evaluated_entries);
  assert.equal(a.technical_failures, p.technical_failures);
  const report = renderReport(r);
  assert.ok(report.includes("Successfully evaluated entries: 3"));
  assert.ok(report.includes("Technical failures: 2"));
  assert.ok(report.includes("evaluated = single + multi + empty"));

  const empty = computeMetrics([]);
  assert.equal(empty.population.total_reference_entries, 0);
  assert.equal(empty.agreement.normalized_agreement_rate, null);
  assert.equal(empty.agreement.single_candidate_agreement_rate, null);
  assert.equal(empty.agreement.multi_candidate_agreement_rate, null);
  assert.equal(empty.api.ambiguous_result_rate_among_nonempty, null);
  assert.ok(!/NaN|Infinity/.test(JSON.stringify(empty)));
  const onlyFailure = computeMetrics([
    { reference_pattern_count: 1, outcome: "api_failure", grammatical_class: "nominal", reference_derivation: "x", siwar: null },
  ]);
  assert.equal(onlyFailure.population.evaluated_entries, 0);
  assert.equal(onlyFailure.population.technical_failures, 1);
  assert.equal(onlyFailure.agreement.single_candidate_agreement_rate, null);
  assert.ok(!/NaN|Infinity/.test(JSON.stringify(onlyFailure)));
});

test("builder_provenance_DistinguishesOfficialCustomMockAndSanitizesUrls", async () => {
  const official = classifyReferenceSource("https://api.qurani.ai");
  assert.equal(official.kind, "official");
  assert.equal(official.official, true);
  assert.equal(official.source_url, "https://api.qurani.ai/gw/qh/v1/morphology/word/{surah}:{ayah}:{position}");

  const custom = classifyReferenceSource("https://user:pass@example.test/secret-path?token=SECRET#frag");
  assert.equal(custom.kind, "custom");
  assert.equal(custom.official, false);
  assert.equal(custom.source_url, "https://example.test");
  assert.ok(!/user|pass|secret|token|SECRET|frag|path/i.test(custom.source_url));

  const mock = classifyReferenceSource("http://127.0.0.1:9999");
  assert.equal(mock.kind, "mocked");
  assert.equal(mock.official, false);
  assert.throws(() => classifyReferenceSource("http://127.0.0.1:9999", { sourceKind: "official" }), /official.*base URL/i);
  assert.throws(() => classifyReferenceSource("https://api.qurani.ai", { sourceKind: "weird" }), /must be official/);

  assert.equal(sanitizeEndpointUrl("https://user:pass@proxy.test/private?key=SECRET#frag"), "https://proxy.test");
  assert.ok(!/user|pass|SECRET|private|frag/.test(sanitizeEndpointUrl("https://user:pass@proxy.test/private?key=SECRET#frag")));

  const src = [{
    loc: "1:1:1", surah: 1, ayah: 1, word_position: 1, word: "بسم", source_word_uthmani: "بِسْمِ", tags: [],
  }];
  const ds = buildGoldDataset(src, {
    retrieved: "2026-12-21",
    sourceBaseUrl: "https://user:pass@example.test/secret?token=TOPSECRET",
    sourceKind: "custom",
  });
  assert.equal(ds.meta.source_kind, "custom");
  assert.equal(ds.meta.official_reference, false);
  assert.match(ds.meta.reference_source, /Custom morphology endpoint/);
  assert.ok(!/Qurani\.ai \(Misraj AI\) word-level morphology API/.test(ds.meta.reference_source));
  assert.match(ds.meta.license, /Unverified/);
  assert.ok(!JSON.stringify(ds.meta).includes("TOPSECRET"));
  assert.ok(!JSON.stringify(ds.meta).includes("user:pass"));
  assert.ok(!JSON.stringify(ds.meta).includes("secret"));

  const r = await runBenchmark({
    dataset: ds,
    client: createFixtureClient({ responses: {} }),
    pacingMs: 0,
    mode: "fixture",
    environment: { endpoint: "https://user:pass@siwar.example/private?key=LEAK", auth_mode: "none" },
  });
  const report = renderReport(r);
  assert.match(report, /Reference source kind:\*\* custom/);
  assert.match(report, /non-official reference source/);
  assert.ok(!/\*\*Reference:\*\* Qurani\.ai \(Misraj AI\) word-level morphology API, Sarf tags/.test(report));
  assert.ok(!/Official NCL text/.test(report));
  assert.ok(!report.includes("LEAK"));
  assert.ok(!report.includes("user:pass"));
  assert.ok(!report.includes("siwar.example/private"));
  assert.ok(report.includes("https://siwar.example"));
});

test("builder_InvalidVerseSelectionsFailBeforeNetworkOrOutputWrite", async () => {
  assert.throws(() => parseVerseSpecs(["1:7-1"]), /Invalid verse spec: 1:7-1/);
  assert.throws(() => parseVerseSpecs([]), /Empty verse selection/);
  assert.deepEqual(parseExpectedCounts("1:1=4,2:3=8"), { "1:1": 4, "2:3": 8 });
  assert.throws(() => parseExpectedCounts("bad"), /Invalid expected count entry/);

  const dir = mkdtempSync(join(tmpdir(), "patterns-invalid-"));
  const outPath = join(dir, "gold.json");
  writeFileSync(outPath, '{"keep":"existing"}\n');
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    res.writeHead(200, { "content-type": "text/csv" });
    res.end("surah_index,verse_index,word_index,tanzil_imlaay\n");
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const run = promisify(execFile);
    const cases = [
      ["1:7-1", /Invalid verse spec: 1:7-1/],
      [",", /at least one verse spec/],
      ["3:4", /Missing expected word count for verse\(s\): 3:4/],
    ];
    for (const [verses, pattern] of cases) {
      let err;
      try {
        await run(process.execPath, ["benchmark/build-gold-patterns.mjs"], {
          env: {
            ...process.env,
            MAQAM_CSV_URL: `http://127.0.0.1:${port}/csv`,
            MAQAM_CSV_PATH: "",
            GOLD_PATTERNS_OUT: outPath,
            GOLD_VERSES: verses,
            QURANI_BASE_URL: "http://127.0.0.1:9",
            QURANI_PACING_MS: "0",
            QURANI_MAX_RETRIES: "0",
          },
        });
      } catch (e) {
        err = e;
      }
      assert.ok(err, `must fail for ${verses}`);
      assert.match(err.stderr, pattern);
      assert.equal(hits, 0, `no network request for ${verses}`);
      assert.equal(readFileSync(outPath, "utf8"), '{"keep":"existing"}\n');
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("builder_IncompleteCsvIsRejectedBeforeWritingOutputOrQueryingWords", async () => {
  const dir = mkdtempSync(join(tmpdir(), "patterns-incomplete-"));
  const csvPath = join(dir, "maqam.csv");
  const outPath = join(dir, "gold.json");
  writeFileSync(outPath, '{"keep":"existing"}\n');
  writeFileSync(
    csvPath,
    ["surah_index,verse_index,word_index,tanzil_imlaay", "1,1,1,بسم", "1,1,2,الله", "1,1,3,الرحمن"].join("\n") + "\n",
  );
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    res.writeHead(500);
    res.end();
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const run = promisify(execFile);
    let err;
    try {
      await run(process.execPath, ["benchmark/build-gold-patterns.mjs"], {
        env: {
          ...process.env,
          QURANI_BASE_URL: `http://127.0.0.1:${port}`,
          MAQAM_CSV_PATH: csvPath,
          GOLD_PATTERNS_OUT: outPath,
          GOLD_VERSES: "1:1",
          QURANI_PACING_MS: "0",
          QURANI_MAX_RETRIES: "0",
        },
      });
    } catch (e) {
      err = e;
    }
    assert.ok(err);
    assert.match(err.stderr, /Missing MAQAM location: 1:1:4/);
    assert.equal(hits, 0, "no word query may run for an incomplete snapshot");
    assert.equal(readFileSync(outPath, "utf8"), '{"keep":"existing"}\n');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("builder_FetchQuraniWordRetriesOnlyTransientAndRespectsRetryAfter", async () => {
  const okBody = {
    data: {
      word: { text: "بِسْمِ" },
      morphology: { all_tags: [{ category: "Asma", code: "سم", meaning: "noun" }] },
    },
  };
  for (const status of [400, 401, 403, 404, 422, 501]) {
    let calls = 0;
    await assert.rejects(
      () =>
        fetchQuraniWord("1:1:1", {
          baseUrl: "https://test.example",
          fetchImpl: async () => {
            calls++;
            return res(status, { error: "permanent" });
          },
          maxRetries: 3,
          sleepImpl: async () => assert.fail(`HTTP ${status} must not be retried`),
        }),
      new RegExp(`HTTP ${status}`),
    );
    assert.equal(calls, 1, `permanent HTTP ${status} attempt count`);
  }

  let calls = 0;
  const sleeps = [];
  const ok = await fetchQuraniWord("1:1:1", {
    baseUrl: "https://test.example",
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return res(429, { error: "slow" }, { "retry-after": "2" });
      return res(200, okBody);
    },
    maxRetries: 2,
    sleepImpl: async (ms) => sleeps.push(ms),
    now: () => 0,
  });
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [2000]);
  assert.equal(ok.text, "بِسْمِ");

  let netCalls = 0;
  const netOk = await fetchQuraniWord("1:1:1", {
    baseUrl: "https://test.example",
    fetchImpl: async () => {
      netCalls++;
      if (netCalls === 1) throw new TypeError("fetch failed");
      return res(200, okBody);
    },
    maxRetries: 2,
    retryBaseMs: 10,
    sleepImpl: async () => {},
  });
  assert.equal(netCalls, 2);
  assert.equal(netOk.text, "بِسْمِ");

  let exhaustedCalls = 0;
  const exhaustedSleeps = [];
  await assert.rejects(
    () =>
      fetchQuraniWord("1:1:1", {
        baseUrl: "https://test.example",
        fetchImpl: async () => {
          exhaustedCalls++;
          return res(503, { error: "down" });
        },
        maxRetries: 2,
        retryBaseMs: 500,
        sleepImpl: async (ms) => exhaustedSleeps.push(ms),
      }),
    /HTTP 503/,
  );
  assert.equal(exhaustedCalls, 3, "initial attempt plus two retries");
  assert.deepEqual(exhaustedSleeps, [500, 1000]);
});

test("builder_BuildDatasetRecordsResolvedExpectedCountProvenance", () => {
  const wordAt = (loc) => {
    const [s, a, p] = loc.split(":").map(Number);
    return { loc, surah: s, ayah: a, word_position: p, word: "و", source_word_uthmani: "وَ", tags: [] };
  };

  const customSupplied = { "3:4": 5 };
  const custom = buildGoldDataset([wordAt("3:4:1")], {
    retrieved: "2026-12-21",
    verses: ["3:4"],
    expectedCounts: customSupplied,
    resolvedExpectedCounts: resolveExpectedCounts(["3:4"], customSupplied),
  });
  assert.deepEqual(custom.meta.expected_verse_word_counts, { "3:4": 5 });
  assert.deepEqual(custom.meta.expected_verse_word_count_sources, { "3:4": "supplied" });

  const override = { "1:3": 7 };
  const overridden = buildGoldDataset([wordAt("1:3:1")], {
    retrieved: "2026-12-21",
    verses: ["1:3"],
    expectedCounts: override,
    resolvedExpectedCounts: resolveExpectedCounts(["1:3"], override),
  });
  assert.deepEqual(overridden.meta.expected_verse_word_counts, { "1:3": 7 });
  assert.deepEqual(overridden.meta.expected_verse_word_count_sources, { "1:3": "override" });

  const mixedSupplied = { "3:4": 5 };
  const mixed = buildGoldDataset([wordAt("1:3:1"), wordAt("3:4:1")], {
    retrieved: "2026-12-21",
    verses: ["1:3", "3:4"],
    expectedCounts: mixedSupplied,
    resolvedExpectedCounts: resolveExpectedCounts(["1:3", "3:4"], mixedSupplied),
  });
  assert.deepEqual(mixed.meta.expected_verse_word_counts, { "1:3": 2, "3:4": 5 });
  assert.deepEqual(mixed.meta.expected_verse_word_count_sources, {
    "1:3": "documented_default",
    "3:4": "supplied",
  });

  const sameAsDefault = { "1:3": 2 };
  const equal = buildGoldDataset([wordAt("1:3:1")], {
    retrieved: "2026-12-21",
    verses: ["1:3"],
    expectedCounts: sameAsDefault,
    resolvedExpectedCounts: resolveExpectedCounts(["1:3"], sameAsDefault),
  });
  assert.deepEqual(equal.meta.expected_verse_word_count_sources, { "1:3": "supplied" });
});

test("builder_FetchQuraniWordRetriesTransientBodyReadsAndNotSyntaxErrors", async () => {
  const okBody = {
    data: {
      word: { text: "بِسْمِ" },
      morphology: { all_tags: [{ category: "Asma", code: "سم", meaning: "noun" }] },
    },
  };
  const failedBody = (error) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => {
      throw error;
    },
  });

  for (const [name, error] of [
    ["network", new TypeError("body stream failed")],
    ["timeout", new DOMException("timed out", "TimeoutError")],
  ]) {
    let calls = 0;
    const sleeps = [];
    const result = await fetchQuraniWord("1:1:1", {
      baseUrl: "https://test.example",
      fetchImpl: async () => {
        calls++;
        return calls === 1 ? failedBody(error) : res(200, okBody);
      },
      maxRetries: 2,
      retryBaseMs: 25,
      sleepImpl: async (ms) => sleeps.push(ms),
    });
    assert.equal(result.text, "بِسْمِ", name);
    assert.equal(calls, 2, name);
    assert.deepEqual(sleeps, [25], name);
  }

  let exhaustedCalls = 0;
  const exhaustedSleeps = [];
  await assert.rejects(
    () =>
      fetchQuraniWord("1:1:1", {
        baseUrl: "https://test.example",
        fetchImpl: async () => {
          exhaustedCalls++;
          return failedBody(new TypeError("body stream failed"));
        },
        maxRetries: 2,
        retryBaseMs: 25,
        sleepImpl: async (ms) => exhaustedSleeps.push(ms),
      }),
    /body stream failed/,
  );
  assert.equal(exhaustedCalls, 3, "initial attempt plus two retries");
  assert.deepEqual(exhaustedSleeps, [25, 50]);

  let syntaxCalls = 0;
  await assert.rejects(
    () =>
      fetchQuraniWord("1:1:1", {
        baseUrl: "https://test.example",
        fetchImpl: async () => {
          syntaxCalls++;
          return res(200, "{broken");
        },
        maxRetries: 2,
        sleepImpl: async () => assert.fail("JSON syntax errors must not be retried"),
      }),
    /invalid JSON response/,
  );
  assert.equal(syntaxCalls, 1);
});

test("patterns_reports_DoNotClaimIndividualPatternInspection", async () => {
  const client = createFixtureClient(fixture);
  const r = await runBenchmark({
    dataset: dataset([entry("1:2:4", "العالمين", ["فَاعِل"])]),
    client,
    pacingMs: 0,
    mode: "fixture",
    environment: { endpoint: "fixture", auth_mode: "none" },
  });
  const report = renderReport(r);
  const committed = readFileSync(new URL("../benchmark/PATTERNS-REPORT.md", import.meta.url), "utf8");
  const phrase = "the normal CLI does not print or persist individual returned patterns";
  for (const text of [report, committed]) {
    assert.ok(text.includes(phrase));
    assert.ok(!/can be inspected by running/i.test(text));
    assert.ok(!/inspect the exact patterns for each location/i.test(text));
    assert.ok(!/run the benchmark to inspect/i.test(text));
  }
});

test("MAQAM uses an immutable revision and only the pinned CSV carries its attribution", async () => {
  assert.match(MAQAM_COMMIT, /^[a-f0-9]{40}$/);
  assert.equal(DEFAULT_MAQAM_CSV_URL,
    `https://raw.githubusercontent.com/CAMeL-Lab/MAQAM-Quranic-Corpus/${MAQAM_COMMIT}/data/MAQAM%20Dataset.csv`);
  for (const csvSource of ["pinned", "custom file", "custom URL", "unspecified"]) {
    const dataset = buildGoldDataset([], { csvSource });
    const pinned = csvSource === "pinned";
    assert.equal(dataset.meta.maqam_commit, pinned ? MAQAM_COMMIT : null);
    const r = await runBenchmark({ dataset, client: createFixtureClient({ responses: {} }), mode: "fixture" });
    assert.equal(r.meta.retries, 0);
    const report = renderReport(r);
    assert.equal(report.includes(MAQAM_COMMIT), pinned);
    assert.equal(report.includes("New York University Abu Dhabi"), pinned);
    assert.match(report, /HTTP retries: 0/);
  }
});

test("an incomplete CLI run preserves the last Markdown report", async () => {
  const dir = mkdtempSync(join(tmpdir(), "patterns-incomplete-"));
  const report = join(dir, "PATTERNS-REPORT.md");
  const runner = join(dir, "run-patterns.mjs");
  const gold = join(dir, "gold.json");
  const server = createServer((req, res) => res.writeHead(400).end());
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    writeFileSync(runner, readFileSync(new URL("../benchmark/run-patterns.mjs", import.meta.url)));
    writeFileSync(report, "previous report");
    const env = {
      SIWAR_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      GOLD_PATTERNS: gold,
      PATTERN_RESULTS: join(dir, "results.json"),
    };
    for (const entries of [[], [{ word: "كتب", reference_patterns: ["فعل"] }]]) {
      writeFileSync(gold, JSON.stringify({ entries }));
      await assert.rejects(promisify(execFile)(process.execPath, [runner], { env }), /Incomplete live run/);
      assert.equal(readFileSync(report, "utf8"), "previous report");
      const { meta, metrics } = JSON.parse(readFileSync(env.PATTERN_RESULTS));
      assert.equal(meta.network_requests, entries.length);
      assert.equal(metrics.population.technical_failures, entries.length);
      assert.ok(Number.isFinite(Date.parse(meta.environment.started_at)));
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- expected word count metadata propagation and reporting

async function runExpectedReport({ meta = {}, entries = [entry("1:1:1", "و1", ["فَعْل"])], client = fakeClient({ "و1": items("فَعْل") }) } = {}) {
  const ds = dataset(entries);
  Object.assign(ds.meta, meta);
  return runBenchmark({
    dataset: ds,
    client,
    pacingMs: 0,
    mode: "fixture",
    environment: { endpoint: "fixture", auth_mode: "none" },
  });
}

test("patterns_expectedWordCounts_PropagatedIntoResultsMetadata", async () => {
  const expected_verse_word_counts = { "1:1": 4 };
  const expected_verse_word_count_sources = { "1:1": "documented_default" };
  const r = await runExpectedReport({ meta: { expected_verse_word_counts, expected_verse_word_count_sources } });
  assert.deepEqual(r.meta.expected_verse_word_counts, expected_verse_word_counts);
  assert.deepEqual(r.meta.expected_verse_word_count_sources, expected_verse_word_count_sources);
});

test("patterns_report_DisplaysExpectedWordCountsImmediatelyAfterVerses", async () => {
  const r = await runExpectedReport({
    meta: {
      verses: ["1:1-2"],
      expected_verse_word_counts: { "1:1": 4, "1:2": 4 },
      expected_verse_word_count_sources: { "1:1": "documented_default", "1:2": "supplied" },
    },
  });
  const lines = renderReport(r).split("\n");
  const versesIndex = lines.findIndex((line) => line === "- Verses: 1:1-2");
  assert.ok(versesIndex >= 0, "verses line must be present");
  assert.equal(
    lines[versesIndex + 1],
    "- Expected word counts per verse: 1:1=4 (documented_default), 1:2=4 (supplied)",
  );
});

test("patterns_report_MissingExpectedMetadataFallsBackToUnknown", async () => {
  const r = await runExpectedReport();
  assert.deepEqual(r.meta.expected_verse_word_counts, {});
  assert.deepEqual(r.meta.expected_verse_word_count_sources, {});
  const lines = renderReport(r).split("\n");
  const versesIndex = lines.findIndex((line) => line.startsWith("- Verses:"));
  assert.equal(lines[versesIndex + 1], "- Expected word counts per verse: unknown");

  const legacy = { ...r, meta: { ...r.meta } };
  delete legacy.meta.expected_verse_word_counts;
  delete legacy.meta.expected_verse_word_count_sources;
  assert.ok(renderReport(legacy).includes("\n- Expected word counts per verse: unknown\n"));
});

for (const [name, meta, expected] of [
  [
    "documented_default",
    { expected_verse_word_counts: { "1:1": 4 }, expected_verse_word_count_sources: { "1:1": "documented_default" } },
    "1:1=4 (documented_default)",
  ],
  [
    "supplied",
    { expected_verse_word_counts: { "1:1": 4 }, expected_verse_word_count_sources: { "1:1": "supplied" } },
    "1:1=4 (supplied)",
  ],
  [
    "override",
    { expected_verse_word_counts: { "1:1": 4 }, expected_verse_word_count_sources: { "1:1": "override" } },
    "1:1=4 (override)",
  ],
  [
    "mixed_sources",
    {
      expected_verse_word_counts: { "1:1": 4, "1:2": 4, "1:3": 2 },
      expected_verse_word_count_sources: { "1:1": "documented_default", "1:2": "supplied", "1:3": "override" },
    },
    "1:1=4 (documented_default), 1:2=4 (supplied), 1:3=2 (override)",
  ],
  [
    "missing_per_verse_value",
    {
      expected_verse_word_counts: { "1:1": 4, "1:2": 4 },
      expected_verse_word_count_sources: { "1:1": "documented_default", "1:2": "override", "1:3": "supplied" },
    },
    "1:1=4 (documented_default), 1:2=4 (override), 1:3=unknown (supplied)",
  ],
]) {
  test(`patterns_report_ExpectedCountSource_${name}`, async () => {
    const r = await runExpectedReport({ meta });
    assert.ok(renderReport(r).includes(`- Expected word counts per verse: ${expected}`));
  });
}

test("patterns_report_DeterministicRenderingWithExpectedWordCounts", async () => {
  const meta = {
    verses: ["1:1-2"],
    expected_verse_word_counts: { "1:1": 4, "1:2": 4 },
    expected_verse_word_count_sources: { "1:1": "documented_default", "1:2": "override" },
  };
  const entries = [entry("1:1:1", "و1", ["فَعْل"]), entry("1:2:1", "و2", ["فَعِل"])];
  const client = fakeClient({ "و1": items("فَعْل"), "و2": items("فَعِل") });
  const r1 = await runExpectedReport({ meta, entries, client });
  const r2 = await runExpectedReport({ meta, entries, client });
  assert.deepEqual(r1, r2);
  const report1 = renderReport(r1);
  assert.equal(report1, renderReport(r2));
  assert.equal(report1.split("- Expected word counts per verse:").length - 1, 1);
});
