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
} from "../benchmark/run-patterns.mjs";
import {
  alignmentKey,
  buildGoldDataset,
  classifyAlignment,
  deriveReferenceEntry,
  parseCsv,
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
      if (!r) return { outcome: "api_error", status: 404, error: "http_error" };
      if (r.outcome === "malformed" || r.outcome === "api_error") return r;
      return { outcome: "ok", status: 200, items: Array.isArray(r) ? r : r.body };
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
  assert.equal(r.rows[0].siwar.matched_pattern, "فِعْل");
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
  assert.deepEqual(s.returned_patterns, ["فَعْل", "فَعِلَ", "فُعِلَ"]);
  assert.equal(s.blank_pattern_count, 2);
  assert.equal(s.duplicate_count, 1);
  assert.equal(s.distinct_pattern_count, 3);
  assert.equal(s.ambiguous, true);
  assert.equal(r.rows[0].outcome, "matched_exact");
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
  assert.equal(byId["1:2:1"].reference_patterns[0], "فَعْل");
  assert.ok(rep1.includes("العالمين"));
  assert.ok(rep1.includes("| 1:2:4 | mismatch |"));
  assert.ok(rep1.includes("Pattern values are omitted"));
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

test("patterns_unicodeValuesPreservedInResults", async () => {
  const word = "الْمُسْتَقِيم";
  const pattern = "مُسْتَفْعِل";
  const r = await runBenchmark({
    dataset: dataset([entry("1:6:3", word, [pattern])]),
    client: fakeClient({ [word]: items(pattern) }),
  });
  const serial = JSON.stringify(r);
  assert.ok(serial.includes(word));
  assert.ok(serial.includes(pattern));
  assert.equal(r.rows[0].word, word);
  assert.equal(r.rows[0].reference_patterns[0], pattern);
  assert.equal(r.rows[0].siwar.matched_pattern, pattern);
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

test("builder_LocationCoverageRejectsMissingAndDuplicateLocations", () => {
  const header = "surah_index,verse_index,word_index,tanzil_imlaay";
  const valid = selectVerseRows(`${header}\n1,1,1,بسم\n1,1,2,الله\n`, ["1:1"]);
  assert.deepEqual(validateLocationCoverage(valid, ["1:1"]), { checked: 2, verses: 1 });

  const gap = selectVerseRows(`${header}\n1,1,1,بسم\n1,1,3,الله\n`, ["1:1"]);
  assert.throws(() => validateLocationCoverage(gap, ["1:1"]), /Missing MAQAM location: 1:1:2/);

  const duplicate = selectVerseRows(`${header}\n1,1,1,بسم\n1,1,1,بسم\n`, ["1:1"]);
  assert.throws(() => validateLocationCoverage(duplicate, ["1:1"]), /Duplicate/);

  const missingVerse = selectVerseRows(`${header}\n1,1,1,بسم\n`, ["1:1", "1:2"]);
  assert.throws(() => validateLocationCoverage(missingVerse, ["1:1", "1:2"]), /Missing MAQAM locations for verse: 1:2/);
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

test("builder_CliEndToEndOfflineWithMockQuraniServer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "patterns-builder-"));
  const csvPath = join(dir, "maqam.mini.csv");
  const outPath = join(dir, "gold.json");
  writeFileSync(
    csvPath,
    ["surah_index,verse_index,word_index,tanzil_imlaay", "1,1,1,بسم", "1,1,2,الله"].join("\n") + "\n",
  );
  const server = createServer((req, res) => {
    if (req.url === "/gw/qh/v1/morphology/word/1:1:1") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: {
          word: { text: "بِسْمِ" },
          morphology: { all_tags: [{ category: "Asma", code: "سم", meaning: "noun" }, { category: "Sarf", code: "و1", meaning: "وزن الكلمة: افْع" }] },
        },
      }));
      return;
    }
    if (req.url === "/gw/qh/v1/morphology/word/1:1:2") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: {
          word: { text: "ٱللَّهِ" },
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
        GOLD_VERSES: "1:1",
        QURANI_PACING_MS: "0",
        QURANI_MAX_RETRIES: "0",
      },
    });
    const ds = JSON.parse(readFileSync(outPath, "utf8"));
    assert.equal(ds.entries.length, 2);
    assert.deepEqual(ds.entries[0].reference_patterns, ["افْع"]);
    assert.equal(ds.entries[0].source_word_uthmani, "بِسْمِ");
    assert.deepEqual(ds.entries[1].reference_patterns, []);
    assert.equal(ds.entries[1].grammatical_class, "nominal");
    assert.equal(ds.meta.license, "Misraj Non-Commercial License (NCL)");
    assert.equal(ds.meta.retrieved.length, 10);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
