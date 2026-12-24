import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeWord,
  normalizeRoot,
  rootCoverage,
  scoreCandidate,
  rankRoots,
  pickTopRoot,
} from "../benchmark/rerank-roots.mjs";
import {
  foldRoot,
  baselineRanking,
  baselineTopRoot,
  computeMetrics,
  resolveClientConfig,
  createClient,
  AuthError,
  classifyRowStatus,
  rowStatusLabel,
  transportLimitation,
  DEFAULT_BASE_URL,
} from "../benchmark/run.mjs";

const c = (root, lemma, lexiconName = "L") => ({ root, lemma, lexiconName });

// ---- historical baseline
test("baseline_MostFrequentRootWins", () => {
  const hits = [c("ء ب ء", "عبد الله"), c("ء ب ء", "أفازَهُ اللهُ"), c("ء ل ه", "اَللَّه")];
  assert.equal(baselineTopRoot(hits), "ء ب ء");
  assert.equal(baselineRanking(hits)[0].count, 2);
});
test("baseline_EqualCounts_PreserveFirstAppearance", () => {
  const ranked = baselineRanking([c("ب ب", "ب"), c("ا ا", "ا"), c("ج ج", "ج")]);
  assert.deepEqual(
    ranked.map((r) => r.key),
    ["بب", "اا", "جج"],
  );
});

// ---- new ranking
test("rerank_CorrectCandidateRankedFirst", () => {
  const hits = [c("ع ب د", "عَبَدَ"), c("ح ن ب ش", "عبد الصمد")];
  assert.equal(pickTopRoot(hits, "نعبد"), "ع ب د");
});
test("rerank_CorrectCandidateInitiallyBelowFrequentRoot", () => {
  const hits = [
    ...Array.from({ length: 6 }, () => c("ء ب ء", "ابن مالِك المَرْجوم", "القاموس المحيط")),
    c("م و ل", "مال", "القاموس المحيط"),
    c("م ل ك", "مالِك", "معجم الرياض للغة العربية المعاصرة"),
  ];
  assert.equal(baselineTopRoot(hits), "ء ب ء");
  assert.equal(pickTopRoot(hits, "مالك"), "م ل ك");
});
test("rerank_MisleadingFrequentRootSuppressedByGeneralRules", () => {
  const hits = [
    ...Array.from({ length: 10 }, () => c("ء ب ء", "يوم الخَنْفَسِ", "القاموس المحيط")),
    c("ي و م", "يَوْم", "القاموس المحيط"),
    c("ي و م", "يَوْم", "معجم الرياض"),
  ];
  assert.equal(baselineTopRoot(hits), "ء ب ء");
  assert.equal(pickTopRoot(hits, "يوم"), "ي و م");
});
test("rerank_LegitimateOccurrenceOfHamzaRootNotBlacklisted", () => {
  const hits = [c("ء ب ء", "أبأ", "معجم"), c("و ب و", "وبأ", "معجم")];
  assert.equal(pickTopRoot(hits, "أبأ"), "ء ب ء");
});
test("rerank_DuplicateCandidatesCollapsedIntoOneRoot", () => {
  const hits = [
    c("ق و ل", "قال", "L1"),
    c("ق و ل", "قال", "L1"),
    c("ق ل ل", "قالّ", "L2"),
  ];
  const ranked = rankRoots(hits, "قل");
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].root, "ق و ل");
  assert.equal(ranked[0].count, 2);
});
test("rerank_DuplicateLexiconEntriesCountedOncePerLexicon", () => {
  const hits = [c("ق و ل", "قال", "Same"), c("ق و ل", "قالَ", "Same"), c("ق و ل", "قَال", "Same")];
  const [top] = rankRoots(hits, "قل");
  assert.equal(top.count, 3);
  assert.equal(top.lexiconCount, 1);
});
test("rerank_TieBreakingIsDeterministic", () => {
  const hits = [c("س ن و", "سَنَة", "L1"), c("و س ن", "سِنَةٍ", "L2"), c("س ن ن", "سَنَّ", "L3")];
  const a = rankRoots(hits, "سنة").map((r) => r.root);
  const b = rankRoots([...hits].reverse(), "سنة").map((r) => r.root);
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, a.length);
});
test("rerank_EqualScoresUseCodePointKeyOrder", () => {
  const hits = [c("ب ي", "بِي", "L1"), c("ب و", "بَو", "L1")];
  const fromForward = rankRoots(hits, "بب").map((r) => r.root);
  const fromReverse = rankRoots([...hits].reverse(), "بب").map((r) => r.root);
  assert.equal(rankRoots(hits, "بب")[0].score, rankRoots(hits, "بب")[1].score);
  assert.deepEqual(fromForward, ["ب و", "ب ي"]);
  assert.deepEqual(fromReverse, fromForward);
});
test("rerank_EmptyAndMissingCandidateRoots", () => {
  assert.deepEqual(rankRoots([], "مالك"), []);
  assert.equal(pickTopRoot([], "مالك"), "");
  assert.equal(pickTopRoot([{ root: "", lemma: "x", lexiconName: "L" }], "مالك"), "");
  assert.equal(pickTopRoot([{ root: "م ل ك", lexiconName: "L" }], "مالك"), "");
});
test("rerank_DoesNotAcceptOrUseReferenceRoot", () => {
  assert.equal(pickTopRoot.length, 2);
  assert.equal(rankRoots.length, 2);
  const hits = [c("ع ب د", "عَبَدَ")];
  assert.equal(pickTopRoot(hits, "نعبد"), "ع ب د");
  assert.equal(pickTopRoot([c("م ل ك", "مَالِك")], "نعبد"), "م ل ك");
});
test("rerank_MissingCorrectCandidateReturnsBestAvailable", () => {
  assert.equal(pickTopRoot([c("ض ي ل", "ضال")], "الضالين"), "ض ي ل");
});

// ---- Arabic normalization and morphology
test("arabic_UnicodeNfcNfdTatweelZeroWidthNormalized", () => {
  const decomposed = "مَـ\u200Dـالِك".normalize("NFD");
  assert.equal(normalizeWord(decomposed), "مالك");
  assert.equal(normalizeWord("مَالِك"), "مالك");
});
test("arabic_DiacriticsRemovedForComparison", () => {
  assert.equal(normalizeWord("الْعَالَمِينَ"), "العالمين");
  assert.equal(normalizeRoot("ض ل ل"), "ضلل");
});
test("arabic_AlefMaqsuraKeptDistinctForWords", () => {
  assert.equal(normalizeWord("ألحى"), "الحى");
  assert.equal(normalizeWord("الحي"), "الحي");
  assert.equal(normalizeRoot("ح ي ي"), "حيي");
});
test("arabic_PrefixArticleSuffixAndContainment", () => {
  assert.equal(pickTopRoot([c("ء ل ه", "اَللَّه"), c("ء ب ء", "عبد الله")], "لله"), "ء ل ه");
  assert.equal(pickTopRoot([c("ء ر ض", "أرض"), c("ء ب ء", "أرض ملازة")], "الارض"), "ء ر ض");
  assert.equal(pickTopRoot([c("ع ل م", "عِلْم"), c("ع د و", "عدو")], "علمه"), "ع ل م");
});
test("arabic_WeakRootsAllowOmittedRadical", () => {
  assert.ok(rootCoverage("قل", "ق و ل") > 0.8);
  assert.ok(rootCoverage("يكن", "ك و ن") > 0.8);
  assert.equal(pickTopRoot([c("ق و ل", "قال"), c("ق ي ل", "قِلَ")], "قل"), "ق و ل");
  assert.equal(pickTopRoot([c("و س ن", "سِنَةٍ"), c("س ن ن", "سَنَّ")], "سنة"), "و س ن");
});
test("arabic_GeminatedRootsAndShadda", () => {
  assert.equal(rootCoverage("رب", "ر ب ب"), 1);
  assert.equal(rootCoverage("الضالين", "ض ل ل"), 1);
  const hits = [
    c("ر ب ب", "رَبّ", "L1"),
    c("ر ب ب", "رُبّ", "L2"),
    c("ر ب و", "ربا", "L1"),
  ];
  assert.equal(pickTopRoot(hits, "رب"), "ر ب ب");
});
test("arabic_HamzatedRootsHandledWithoutTreatingHamzaAsWeak", () => {
  assert.ok(rootCoverage("نعبد", "ع ب د") > 0.9);
  assert.ok(rootCoverage("نعبد", "ء ب ء") <= 0.5);
  assert.equal(rootCoverage("احد", "ء ح د"), 1);
  assert.equal(pickTopRoot([c("ء ح د", "أَحَد"), c("ح د د", "أَحَدّ")], "احد"), "ء ح د");
});
test("arabic_QuadriliteralRoots", () => {
  assert.equal(rootCoverage("دحرجت", "د ح ر ج"), 1);
  assert.equal(pickTopRoot([c("د ح ر ج", "دَحْرَجَ"), c("ء ب ء", "دحرج شيء")], "دحرجت"), "د ح ر ج");
});
// ---- generalization on unseen root families (synthetic only; no accuracy claim)
test("generalization_UnseenSoundRootWithPrefixAndArticle", () => {
  const hits = [
    ...Array.from({ length: 7 }, () => c("ء ب ء", "كتاب فلان", "L1")),
    c("ك ت ب", "كِتَاب", "L2"),
    c("د ر س", "دَرْس", "L3"),
  ];
  assert.equal(pickTopRoot(hits, "والكتاب"), "ك ت ب");
});
test("generalization_UnseenDerivedVerbAndWeakRoot", () => {
  const hits = [
    ...Array.from({ length: 5 }, () => c("ء ب ء", "استغفار فلان", "L1")),
    c("غ ف ر", "اسْتَغْفَرَ", "L2"),
    c("غ ف ر", "اِسْتِغْفَار", "L3"),
    c("غ ي ر", "غَيْر", "L4"),
  ];
  assert.equal(pickTopRoot(hits, "يستغفرون"), "غ ف ر");
});
test("generalization_UnseenPluralAndNounFamily", () => {
  const hits = [
    ...Array.from({ length: 4 }, () => c("ء ب ء", "مهندس فلان", "L1")),
    c("ه ن د", "مُهَنْدِس", "L2"),
    c("ه ن د", "هَنْدَسَة", "L3"),
    c("ن د س", "نَدَسَ", "L4"),
  ];
  assert.equal(pickTopRoot(hits, "المهندسون"), "ه ن د");
});
test("generalization_RankingNeedsNoReferenceData", () => {
  const hits = [c("ط ل ب", "طُلَّاب", "L1"), c("ط و ل", "طِوَال", "L2")];
  const first = rankRoots(hits, "الطلاب").map((r) => r.root);
  const second = rankRoots(hits, "الطلاب").map((r) => r.root);
  assert.deepEqual(first, second);
  assert.equal(first[0], "ط ل ب");
});

test("arabic_ShortHomographsDoNotGetExactBonus", () => {
  const wrong = scoreCandidate("قل", c("ق ي ل", "قِلَ"));
  const right = scoreCandidate("قل", c("ق و ل", "قال"));
  assert.ok(wrong.exactStrong);
  assert.ok(right.score > wrong.score);
});

// ---- synthetic generalization checks (no real-world accuracy claim)
test("synthetic_UnseenRootFamiliesRankCorrectly", () => {
  assert.equal(pickTopRoot([c("غ ف ر", "غَفَرَ"), c("ء ب ء", "استغفار")], "استغفر"), "غ ف ر");
  assert.equal(pickTopRoot([c("ك ت ب", "كِتَاب"), c("ء ب ء", "مكتبة")], "بالكتاب"), "ك ت ب");
  assert.equal(pickTopRoot([c("ع ل م", "مُعَلِّم"), c("ء ب ء", "علامة")], "معلمات"), "ع ل م");
  assert.equal(pickTopRoot([c("و ع د", "وَعَدَ"), c("ء ب ء", "موعد")], "وعد"), "و ع د");
  assert.equal(pickTopRoot([c("ق و ل", "يَقُولُ"), c("ء ب ء", "قيل")], "يقول"), "ق و ل");
});
test("synthetic_HamzatedRootValidWithoutBlacklist", () => {
  assert.equal(pickTopRoot([c("س ء ل", "سَأَلَ"), c("ء ب ء", "سؤال")], "سأل"), "س ء ل");
});
test("synthetic_PredictionsNeverFabricateRoots", () => {
  const candidates = [c("غ ف ر", "غفر"), c("ك ت ب", "كتب")];
  const ranked = rankRoots(candidates, "استغفر");
  assert.equal(ranked.length, 2);
  for (const r of ranked) {
    assert.ok(candidates.some((x) => x.root === r.root));
  }
});
test("ranking_UsesNoNetworkOrFilesystem", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("ranking must not use the network");
  };
  try {
    assert.equal(pickTopRoot([c("غ ف ر", "غَفَرَ"), c("ء ب ء", "استغفار")], "استغفر"), "غ ف ر");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---- API client reliability
function response(status, body, headers = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
const proxyClient = (fetchImpl, extra = {}) =>
  createClient({
    mode: "proxy",
    baseUrl: "https://proxy.test",
    fetchImpl,
    sleep: async () => {},
    ...extra,
  });

test("api_ValidEmptyArrayIsOk", async () => {
  const client = proxyClient(async () => response(200, []));
  const r = await client.requestRoots("مالك");
  assert.equal(r.outcome, "ok");
  assert.deepEqual(r.hits, []);
  assert.equal(r.attempts, 1);
});
test("api_MalformedResponseShapesClassifiedWithoutRetry", async () => {
  const cases = [
    async () => response(200, { nope: true }),
    async () => response(200, [{ root: "م ل ك" }]),
    async () => response(200, [{ root: 1, lemma: "x", lexiconName: "L" }]),
  ];
  for (const fetchImpl of cases) {
    const client = proxyClient(fetchImpl);
    const r = await client.requestRoots("مالك");
    assert.equal(r.outcome, "malformed");
    assert.equal(r.attempts, 1);
  }
});
test("api_InvalidJsonIsMalformedAndNotRetried", async () => {
  let sleeps = 0;
  const client = proxyClient(async () => response(200, "not json"), {
    maxRetries: 2,
    sleep: async () => {
      sleeps += 1;
    },
  });
  const r = await client.requestRoots("مالك");
  assert.equal(r.outcome, "malformed");
  assert.equal(r.error, "invalid_json");
  assert.equal(r.attempts, 1);
  assert.equal(sleeps, 0);
});
test("api_NetworkAndTimeoutFailuresRetriedThenExhausted", async () => {
  for (const err of [new TypeError("net"), new DOMException("t", "TimeoutError")]) {
    let calls = 0;
    const client = proxyClient(
      async () => {
        calls += 1;
        throw err;
      },
      { maxRetries: 2 },
    );
    const r = await client.requestRoots("مالك");
    assert.equal(r.outcome, "api_error");
    assert.equal(r.attempts, 3);
    assert.equal(calls, 3);
    assert.equal(r.error, err.name === "TimeoutError" ? "timeout" : "network_error");
  }
});
test("api_BodyReadFailureIsRetriedAsTransient", async () => {
  let calls = 0;
  const client = proxyClient(
    async () => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 200,
          headers: { get: () => null },
          json: async () => {
            throw new TypeError("body read failed");
          },
        };
      }
      return response(200, [c("م ل ك", "مالِك")]);
    },
    { maxRetries: 1 },
  );
  const r = await client.requestRoots("مالك");
  assert.equal(r.outcome, "ok");
  assert.equal(r.attempts, 2);
});
test("api_Http429RespectsRetryAfterWithCap", async () => {
  const sleeps = [];
  let calls = 0;
  const client = proxyClient(
    async () => {
      calls += 1;
      if (calls === 1) return response(429, { error: "slow" }, { "retry-after": "2" });
      return response(200, []);
    },
    {
      maxRetries: 1,
      maxRetryWaitMs: 500,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
  const r = await client.requestRoots("مالك");
  assert.equal(r.outcome, "ok");
  assert.equal(r.attempts, 2);
  assert.deepEqual(sleeps, [500]);
});
test("api_TransientServerErrorRetried", async () => {
  let calls = 0;
  const client = proxyClient(
    async () => {
      calls += 1;
      return calls === 1 ? response(503, {}) : response(200, []);
    },
    { maxRetries: 1 },
  );
  const r = await client.requestRoots("مالك");
  assert.equal(r.outcome, "ok");
  assert.equal(r.attempts, 2);
});
test("api_PermanentHttpErrorNotRetried", async () => {
  let calls = 0;
  const client = proxyClient(
    async () => {
      calls += 1;
      return response(400, { error: "bad" });
    },
    { maxRetries: 2 },
  );
  const r = await client.requestRoots("مالك");
  assert.equal(r.outcome, "api_error");
  assert.equal(r.status, 400);
  assert.equal(r.attempts, 1);
  assert.equal(calls, 1);
});
test("api_AuthErrorNotRetried", async () => {
  let calls = 0;
  const client = proxyClient(
    async () => {
      calls += 1;
      return response(401, {});
    },
    { maxRetries: 2 },
  );
  await assert.rejects(() => client.requestRoots("مالك"), (err) => err instanceof AuthError && err.status === 401);
  assert.equal(calls, 1);
});
test("api_BodyTransferFailuresAfter200StayNetworkFailuresAndRetry", async () => {
  for (const [makeError, expectedError] of [
    [() => new TypeError("body read failed"), "network_error"],
    [() => new DOMException("body timeout", "TimeoutError"), "timeout"],
  ]) {
    let calls = 0;
    const client = proxyClient(
      async () => {
        calls += 1;
        return {
          status: 200,
          headers: { get: () => null },
          json: async () => {
            throw makeError();
          },
        };
      },
      { maxRetries: 2 },
    );
    const r = await client.requestRoots("مالك");
    assert.equal(r.outcome, "api_error");
    assert.equal(r.status, 200);
    assert.equal(r.error, expectedError);
    assert.equal(r.attempts, 3);
    assert.equal(calls, 3);
    assert.equal(r.retriesExhausted, true);
    assert.equal(classifyRowStatus(r), "network_failure");
    assert.equal(rowStatusLabel(r), "network_failure (retries exhausted)");
  }
});
test("api_HttpStatusLifecycleClassification", async () => {
  for (const status of [401, 403]) {
    let calls = 0;
    const client = proxyClient(
      async () => {
        calls += 1;
        return response(status, {});
      },
      { maxRetries: 2 },
    );
    await assert.rejects(() => client.requestRoots("مالك"), (err) => err instanceof AuthError && err.status === status);
    assert.equal(calls, 1);
  }
  for (const status of [400, 404]) {
    let calls = 0;
    const client = proxyClient(
      async () => {
        calls += 1;
        return response(status, {});
      },
      { maxRetries: 2 },
    );
    const r = await client.requestRoots("مالك");
    assert.equal(r.outcome, "api_error");
    assert.equal(r.status, status);
    assert.equal(r.error, "http_error");
    assert.equal(r.attempts, 1);
    assert.equal(calls, 1);
    assert.equal(classifyRowStatus(r), "http_failure");
  }
  const transient = [
    [408, "request_timeout"],
    [429, "rate_limited"],
    [500, "server_error"],
    [502, "server_error"],
    [503, "server_error"],
    [504, "server_error"],
  ];
  for (const [status, error] of transient) {
    let calls = 0;
    const client = proxyClient(
      async () => {
        calls += 1;
        return response(status, {});
      },
      { maxRetries: 2 },
    );
    const r = await client.requestRoots("مالك");
    assert.equal(r.outcome, "api_error");
    assert.equal(r.status, status);
    assert.equal(r.error, error);
    assert.equal(r.attempts, 3);
    assert.equal(calls, 3);
    assert.equal(r.retriesExhausted, true);
    assert.equal(classifyRowStatus(r), "http_failure");
    assert.equal(rowStatusLabel(r), "http_failure (retries exhausted)");
  }
  for (const status of [408, 500, 502, 503, 504]) {
    let calls = 0;
    const client = proxyClient(
      async () => {
        calls += 1;
        return calls === 1 ? response(status, {}) : response(200, []);
      },
      { maxRetries: 1 },
    );
    const r = await client.requestRoots("مالك");
    assert.equal(r.outcome, "ok");
    assert.equal(r.attempts, 2);
  }
});

// ---- credential protection
test("credentials_DirectAndProxyModesAreMutuallyExclusive", () => {
  assert.throws(() => resolveClientConfig({ SIWAR_KEY: "k", SIWAR_BASE_URL: "https://evil.test" }));
  assert.throws(() => resolveClientConfig({}));
  assert.equal(resolveClientConfig({ SIWAR_KEY: "k" }).mode, "direct");
  assert.equal(resolveClientConfig({ SIWAR_BASE_URL: "https://proxy.test" }).mode, "proxy");
});
test("credentials_KeyNeverSentToCustomBaseOrProxy", () => {
  assert.throws(() => createClient({ mode: "direct", baseUrl: "https://evil.test", apiKey: "k" }));
  assert.throws(() => createClient({ mode: "proxy", baseUrl: "https://evil.test", apiKey: "k" }));
});
test("credentials_DirectModeUsesDefaultHostManualRedirectAndKeyHeader", async () => {
  let seen;
  const client = createClient({
    mode: "direct",
    baseUrl: DEFAULT_BASE_URL,
    apiKey: "SECRET",
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return response(200, []);
    },
    sleep: async () => {},
  });
  const r = await client.requestRoots("مالك");
  assert.equal(r.outcome, "ok");
  assert.ok(seen.url.startsWith(DEFAULT_BASE_URL + "/api/v1/external/public/root?query="));
  assert.equal(seen.init.redirect, "manual");
  assert.equal(seen.init.headers.apikey, "SECRET");
});
test("credentials_ProxyModeNeverReceivesKey", async () => {
  let seen;
  const client = createClient({
    mode: "proxy",
    baseUrl: "https://proxy.test",
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return response(200, []);
    },
    sleep: async () => {},
  });
  const r = await client.requestRoots("مالك");
  assert.equal(r.outcome, "ok");
  assert.equal(seen.init.headers.apikey, undefined);
  assert.equal(seen.init.headers["x-full"], "1");
  assert.equal(client.endpoint, "https://proxy.test");
  assert.ok(!JSON.stringify(r).includes("SECRET"));
});

// ---- CodeRabbit regression fixes
test("arabic_PresentationCharactersDoNotAffectRootCoverageOrScores", () => {
  const plain = "ك ت ب";
  const decorated = "كـ تـ بـ";
  const zeroWidth = "ك\u200D ت\u200B ب\uFEFF";
  const base = scoreCandidate("كتب", c(plain, "كتب", "L"));
  const tatweel = scoreCandidate("كتب", c(decorated, "كتب", "L"));
  const zw = scoreCandidate("كتب", c(zeroWidth, "كتب", "L"));
  assert.equal(rootCoverage("كتب", plain), 1);
  assert.equal(rootCoverage("كتب", decorated), 1);
  assert.equal(rootCoverage("كتب", zeroWidth), 1);
  assert.deepEqual(tatweel, base);
  assert.deepEqual(zw, base);
  assert.deepEqual(scoreCandidate("كـتـب", c(plain, "كتب", "L")), base);
  assert.equal(pickTopRoot([c(decorated, "كتب", "L"), c("ك ت م", "كتب", "L")], "كتب"), decorated);
});
test("arabic_GeminationUsesFoldedRadicalsAndKeepsHamzaDistinct", () => {
  const reference = scoreCandidate("يل", c("ي ي ل", "يل", "L"));
  for (const root of ["ي ي ل", "ي ى ل", "ى ي ل"]) {
    assert.equal(rootCoverage("يل", root), 1);
    const scored = scoreCandidate("يل", c(root, "يل", "L"));
    assert.equal(scored.coverage, 1);
    assert.equal(scored.score, reference.score);
  }
  // Plain alef and hamza are not the same repeated radical.
  assert.equal(rootCoverage("ا", "ا ا"), 1);
  for (const root of ["ا ء", "ا أ", "ا إ", "ا آ"]) {
    assert.equal(rootCoverage("ا", root), 0.5);
  }
  // Seated hamza keeps the existing weak-radical folding.
  assert.equal(rootCoverage("قال", "ق ؤ ل"), rootCoverage("قال", "ق و ل"));
  assert.equal(rootCoverage("قال", "ق ئ ل"), rootCoverage("قال", "ق ي ل"));
});
test("arabic_AllHamzaSeatsShareGeminationKeyAndStayDistinctFromAlef", () => {
  const hamzaSeats = ["ء", "أ", "إ", "آ"];
  const reference = scoreCandidate("ا", c("ء ء", "ا", "L"));
  assert.equal(reference.coverage, 1);
  for (const first of hamzaSeats) {
    for (const second of hamzaSeats) {
      const root = `${first} ${second}`;
      assert.equal(rootCoverage("ا", root), 1, root);
      const scored = scoreCandidate("ا", c(root, "ا", "L"));
      assert.equal(scored.coverage, reference.coverage, root);
      assert.equal(scored.score, reference.score, root);
    }
  }
  // Plain alef and hamza are not the same repeated radical.
  for (const hamza of hamzaSeats) {
    assert.equal(rootCoverage("ا", `ا ${hamza}`), 0.5);
    assert.equal(rootCoverage("ا", `${hamza} ا`), 0.75);
  }
  assert.equal(rootCoverage("ا", "ا ا"), 1);
  // Mixed hamza seats no longer lose the 60 * coverage term to a uniform seat.
  const mixed = rankRoots([c("ء أ", "ا", "L"), c("ا و ي", "ا", "L")], "ا");
  const uniform = rankRoots([c("ء ء", "ا", "L"), c("ا و ي", "ا", "L")], "ا");
  assert.equal(mixed[0].root, "ء أ");
  assert.equal(mixed[0].score, uniform[0].score);
});
test("arabic_HamzaVariantsAndAlefMaqsuraHaveEquivalentCoverage", () => {
  for (const q of ["اله", "نعبد", "قل", "كفوا"]) {
    assert.equal(rootCoverage(q, "ء ل ه"), rootCoverage(q, "أ ل ه"));
    assert.equal(rootCoverage(q, "س ء ل"), rootCoverage(q, "س أ ل"));
    assert.equal(rootCoverage(q, "ء ح د"), rootCoverage(q, "أ ح د"));
    assert.equal(rootCoverage(q, "ء ح د"), rootCoverage(q, "إ ح د"));
    assert.equal(rootCoverage(q, "ء ح د"), rootCoverage(q, "آ ح د"));
    assert.equal(rootCoverage(q, "ح ي ي"), rootCoverage(q, "ح ى ي"));
    assert.equal(rootCoverage(q, "ق ي ل"), rootCoverage(q, "ق ى ل"));
  }
  const right = scoreCandidate("احد", c("ء ح د", "أحد", "L"));
  const variant = scoreCandidate("احد", c("أ ح د", "أحد", "L"));
  assert.equal(right.score, variant.score);
  // Surface-word normalization keeps alef maqsura distinct from ya.
  assert.notEqual(normalizeWord("ألحى"), normalizeWord("الحي"));
});
test("rerank_BlankLemmaKeepsValidRootWithoutBonus", () => {
  const empty = c("ق و ل", "", "L1");
  const spaces = c("ق و ل", "   ", "L1");
  assert.ok(scoreCandidate("قل", empty));
  assert.ok(scoreCandidate("قل", spaces));
  assert.deepEqual(scoreCandidate("قل", empty), scoreCandidate("قل", spaces));
  assert.equal(pickTopRoot([empty], "قل"), "ق و ل");
  assert.equal(pickTopRoot([spaces], "قل"), "ق و ل");
  const mixed = [empty, c("ء ب ء", "قال", "L2"), c("ء ب ء", "قال", "L3")];
  const ranked = rankRoots(mixed, "قل");
  assert.equal(ranked[0].root, "ق و ل");
  assert.deepEqual(new Set(ranked.map((r) => r.root)), new Set(["ق و ل", "ء ب ء"]));
  assert.equal(scoreCandidate("قل", { root: "ق و ل", lexiconName: "L" }), null);
  assert.equal(scoreCandidate("قل", { root: "ق و ل", lemma: null, lexiconName: "L" }), null);
});
test("api_BlankLemmaIsAcceptedAsValidCandidate", async () => {
  const client = proxyClient(async () => response(200, [c("ق و ل", "")]));
  const r = await client.requestRoots("قل");
  assert.equal(r.outcome, "ok");
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].lemma, "");
});

// ---- metrics
test("metrics_ZeroDenominatorsAreReportedAsNa", () => {
  const m = computeMetrics([], { totalReferenceEntries: 0, httpAttempts: 0, uniqueQueryWords: 0 });
  assert.equal(m.baseline_top1_accuracy, "n/a");
  assert.equal(m.new_top1_accuracy, "n/a");
  assert.equal(m.conditional_new_accuracy, "n/a");
  assert.equal(m.absolute_improvement_pp, "n/a");
  assert.equal(m.baseline_mrr, "0.0000");
  assert.equal(m.rooted_denominator, 0);
});
test("metrics_CorrectedRegressedAndConsistency", () => {
  const row = (over) => ({
    text: "w",
    root: "r",
    isRooted: true,
    outcome: "ok",
    hitCount: 1,
    empty: false,
    baselineExact: false,
    newExact: false,
    inAny: true,
    baselineTop: "",
    newTop: "",
    baselineRank: Infinity,
    newRank: Infinity,
    newTopTie: false,
    selectedRoot: "",
    ...over,
  });
  const rows = [
    row({ baselineExact: false, newExact: true, baselineRank: 2, newRank: 1 }), // corrected
    row({ baselineExact: true, newExact: false, baselineRank: 1, newRank: 2 }), // regressed
    row({ baselineExact: true, newExact: true, baselineRank: 1, newRank: 1 }), // unchanged correct
    row({ baselineExact: false, newExact: false, baselineRank: Infinity, newRank: Infinity }), // unchanged incorrect
  ];
  const m = computeMetrics(rows, { totalReferenceEntries: 4, httpAttempts: 6, retryAttempts: 2 });
  assert.equal(m.corrected, 1);
  assert.equal(m.regressed, 1);
  assert.equal(m.unchanged_correct, 1);
  assert.equal(m.unchanged_incorrect, 1);
  assert.equal(m.corrected + m.regressed + m.unchanged_correct + m.unchanged_incorrect, m.comparable_rooted_entries);
  assert.equal(m.baseline_correct, 2);
  assert.equal(m.new_correct, 2);
  assert.equal(m.new_correct, m.baseline_correct + m.corrected - m.regressed);
  assert.equal(m.retry_attempts, 2);
  assert.equal(m.rooted_denominator, 4);
  assert.equal(m.new_top3_accuracy, "75.0%");
  assert.equal(m.baseline_top3_accuracy, "75.0%");
});
test("metrics_TechnicalFailuresEmptyAndAmbiguous", () => {
  const row = (over) => ({
    text: "w",
    root: "r",
    isRooted: true,
    outcome: "ok",
    hitCount: 0,
    empty: true,
    baselineExact: false,
    newExact: false,
    inAny: false,
    baselineTop: "",
    newTop: "",
    baselineRank: Infinity,
    newRank: Infinity,
    newTopTie: false,
    selectedRoot: "",
    ...over,
  });
  const m = computeMetrics(
    [
      row(),
      row({ outcome: "api_error", empty: false }),
      row({ outcome: "malformed", empty: false }),
      row({ empty: false, hitCount: 2, newTopTie: true }),
    ],
    { totalReferenceEntries: 4, httpAttempts: 6 },
  );
  assert.equal(m.empty_responses, 1);
  assert.equal(m.api_failures, 1);
  assert.equal(m.malformed_responses, 1);
  assert.equal(m.technical_failures, 2);
  assert.equal(m.ambiguous_results, 1);
});
test("metrics_MixedPopulationsKeepFailuresOutOfAbsentEvidence", () => {
  const row = (over) => ({
    text: "w",
    root: "r",
    isRooted: true,
    outcome: "ok",
    hitCount: 1,
    empty: false,
    baselineExact: false,
    newExact: false,
    inAny: false,
    baselineTop: "",
    newTop: "",
    baselineRank: Infinity,
    newRank: Infinity,
    newTopTie: false,
    selectedRoot: "",
    status: 200,
    error: "",
    retriesExhausted: false,
    ...over,
  });
  const rows = [
    row({ inAny: true, newExact: true, baselineRank: 2, newRank: 1 }),
    row({ inAny: false }),
    row({ hitCount: 0, empty: true }),
    row({ outcome: "api_error", status: 503, error: "server_error", attempts: 3, retriesExhausted: true }),
    row({ outcome: "api_error", status: 0, error: "network_error", attempts: 3, retriesExhausted: true }),
    row({ outcome: "malformed", status: 200, error: "invalid_json", attempts: 1 }),
  ];
  const m = computeMetrics(rows, { totalReferenceEntries: 6, httpAttempts: 9, retryAttempts: 5 });
  assert.equal(m.comparable_rooted_entries, 6);
  assert.equal(m.evaluated_rooted_entries, 3);
  assert.equal(m.correct_root_present, 1);
  assert.equal(m.correct_root_present_rate, "33.3%");
  assert.equal(m.new_correct, 1);
  assert.equal(m.new_top1_accuracy, "16.7%");
  assert.equal(m.technical_failures, 3);
  assert.equal(m.api_failures, 2);
  assert.equal(m.http_failures, 1);
  assert.equal(m.network_failures, 1);
  assert.equal(m.malformed_responses, 1);
  assert.equal(m.exhausted_retries, 2);
  assert.equal(m.empty_responses, 1);
  assert.equal(m.successful_missing_rooted, 1);
  assert.equal(m.conditional_new_accuracy, "100.0%");
  assert.equal(m.corrected + m.regressed + m.unchanged_correct + m.unchanged_incorrect, m.rooted_denominator);
});
test("metrics_AllFailuresReportEvaluatedDenominatorsAsNa", () => {
  const row = (over) => ({
    text: "w",
    root: "r",
    isRooted: true,
    outcome: "api_error",
    hitCount: 0,
    empty: false,
    baselineExact: false,
    newExact: false,
    inAny: false,
    baselineTop: "",
    newTop: "",
    baselineRank: Infinity,
    newRank: Infinity,
    newTopTie: false,
    selectedRoot: "",
    status: 0,
    error: "network_error",
    retriesExhausted: true,
    ...over,
  });
  const m = computeMetrics([row(), row({ status: 500, error: "server_error" })], { totalReferenceEntries: 2 });
  assert.equal(m.evaluated_rooted_entries, 0);
  assert.equal(m.correct_root_present_rate, "n/a");
  assert.equal(m.conditional_new_accuracy, "n/a");
  assert.equal(m.conditional_baseline_accuracy, "n/a");
  assert.equal(m.new_top1_accuracy, "0.0%");
  assert.equal(m.technical_failures, 2);
  assert.equal(m.http_failures, 1);
  assert.equal(m.network_failures, 1);
  assert.equal(m.exhausted_retries, 2);
});
test("metrics_ClassifiesSuccessfulAndFailedOutcomesSeparately", () => {
  assert.equal(classifyRowStatus({ outcome: "ok", empty: false, hitCount: 3, isRooted: true, inAny: true }), "present");
  assert.equal(classifyRowStatus({ outcome: "ok", empty: false, hitCount: 3, isRooted: true, inAny: false }), "missing");
  assert.equal(classifyRowStatus({ outcome: "ok", empty: true, hitCount: 0, isRooted: true }), "empty");
  for (const status of [401, 403, 404, 408, 429, 500, 502, 503, 504]) {
    const error = status === 408 ? "request_timeout" : status === 429 ? "rate_limited" : status >= 500 ? "server_error" : "http_error";
    assert.equal(classifyRowStatus({ outcome: "api_error", status, error }), "http_failure");
  }
  assert.equal(classifyRowStatus({ outcome: "api_error", status: 200, error: "network_error" }), "network_failure");
  assert.equal(classifyRowStatus({ outcome: "api_error", status: 200, error: "timeout" }), "network_failure");
  assert.equal(classifyRowStatus({ outcome: "api_error", status: 0, error: "network_error" }), "network_failure");
  assert.equal(classifyRowStatus({ outcome: "api_error", status: 0, error: "timeout" }), "network_failure");
  assert.equal(classifyRowStatus({ outcome: "malformed", status: 200, error: "invalid_json" }), "malformed");
  assert.equal(rowStatusLabel({ outcome: "api_error", status: 503, error: "server_error", retriesExhausted: true }), "http_failure (retries exhausted)");
});
test("report_TransportLimitationMatchesExecutionMode", () => {
  const direct = transportLimitation({ mode: "direct", endpoint: DEFAULT_BASE_URL, fullResponse: false });
  assert.match(direct, /directly to the official Siwar API/);
  assert.match(direct, /personal API key/);
  assert.doesNotMatch(direct, /public project proxy/);
  assert.match(direct, /no `x-full` header/);
  const publicProxy = transportLimitation({ mode: "proxy", endpoint: "https://siwar-explorer.itqan.dev", fullResponse: true });
  assert.match(publicProxy, /public project proxy/);
  assert.match(publicProxy, /`x-full: 1`/);
  const keyProxy = transportLimitation({ mode: "proxy", endpoint: "https://proxy.test", fullResponse: true });
  assert.match(keyProxy, /custom key-injecting proxy endpoint/);
  assert.doesNotMatch(keyProxy, /public project proxy|live API|official Siwar API|mocked|offline/);
  for (const endpoint of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"]) {
    const localProxy = transportLimitation({ mode: "proxy", endpoint, fullResponse: true });
    assert.match(localProxy, /local development proxy endpoint/);
    assert.match(localProxy, /`x-full: 1`/);
    assert.doesNotMatch(localProxy, /No live API measurements|live API|mocked|offline/);
  }
  const mocked = transportLimitation({ mode: "mocked", endpoint: "http://127.0.0.1:1234", fullResponse: true });
  assert.match(mocked, /simulated responses/);
  assert.match(mocked, /No live API measurements/);
  assert.doesNotMatch(mocked, /x-full: 1/);
  const offline = transportLimitation({ mode: "offline" });
  assert.match(offline, /offline fixtures/);
  assert.match(offline, /No live API measurements/);
});
test("transport_DirectModeDoesNotSendXFullHeader", async () => {
  let seen;
  const client = createClient({
    mode: "direct",
    baseUrl: DEFAULT_BASE_URL,
    apiKey: "SECRET",
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return response(200, []);
    },
    sleep: async () => {},
  });
  const r = await client.requestRoots("مالك");
  assert.equal(r.outcome, "ok");
  assert.equal(seen.init.headers["x-full"], undefined);
  assert.equal(client.fullResponse, false);
  const note = transportLimitation({ mode: client.mode, endpoint: client.endpoint, fullResponse: client.fullResponse });
  assert.doesNotMatch(note, /x-full: 1/);
  assert.doesNotMatch(note, /public project proxy/);
});

// ---- CLI/report contains no persisted response values
const rerankedTopFor = (report, word) => {
  const perWord = report.split("## Per word")[1] || "";
  const line = perWord.split("\n").find((l) => l.startsWith(`| ${word} |`));
  const cells = line.split("|").slice(1, -1).map((s) => s.trim());
  return cells[3];
};
test("report_PredictionsDoNotDependOnGoldReference", async () => {
  const server = createServer((req, res) => {
    const query = new URL(req.url, "http://localhost").searchParams.get("query");
    const body =
      query === "نعبد"
        ? [
            ...Array.from({ length: 5 }, () => c("ء ب ء", "عبد الله", "L1")),
            c("ع ب د", "عَبَدَ", "L2"),
          ]
        : [
            ...Array.from({ length: 5 }, () => c("ء ب ء", "قول الله", "L1")),
            c("ق و ل", "قال", "L2"),
          ];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = await mkdtemp(join(tmpdir(), "siwar-gold-independence-"));
  try {
    const { port } = server.address();
    const goldA = {
      source: "test",
      verses: ["test"],
      words: [
        { ayah: "test", text: "نعبد", root: "عبد" },
        { ayah: "test", text: "قل", root: "قول" },
      ],
    };
    const goldB = {
      source: "test",
      verses: ["test"],
      words: [
        { ayah: "test", text: "نعبد", root: "ضلل" },
        { ayah: "test", text: "قل", root: "كفف" },
      ],
    };
    const goldPathA = join(dir, "gold-a.json");
    const goldPathB = join(dir, "gold-b.json");
    await writeFile(goldPathA, JSON.stringify(goldA));
    await writeFile(goldPathB, JSON.stringify(goldB));
    const run = async (goldPath, reportPath) => {
      const env = {
        ...process.env,
        SIWAR_KEY: "",
        SIWAR_BASE_URL: `http://127.0.0.1:${port}`,
        SIWAR_PACING_MS: "0",
        GOLD_ROOTS_PATH: goldPath,
        ROOT_REPORT_PATH: reportPath,
      };
      await promisify(execFile)(
        process.execPath,
        [fileURLToPath(new URL("../benchmark/run.mjs", import.meta.url)), "--simulated"],
        { env, timeout: 60_000 },
      );
      return readFile(reportPath, "utf8");
    };
    const reportA = await run(goldPathA, join(dir, "report-a.md"));
    const reportB = await run(goldPathB, join(dir, "report-b.md"));
    const topA = ["نعبد", "قل"].map((w) => rerankedTopFor(reportA, w));
    const topB = ["نعبد", "قل"].map((w) => rerankedTopFor(reportB, w));
    assert.deepEqual(topA, ["ع ب د", "ق و ل"]);
    assert.deepEqual(topB, topA);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("report_LocalProxyWithoutSimulatedFlagIsDescribedAsLocalProxy", async () => {
  let seenXFull = null;
  const server = createServer((req, res) => {
    seenXFull = req.headers["x-full"];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ root: "ر ب ب", lemma: "رب", lexiconName: "TEST" }]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = await mkdtemp(join(tmpdir(), "siwar-local-proxy-"));
  const reportPath = join(dir, "REPORT.md");
  const goldPath = join(dir, "gold.json");
  try {
    const { port } = server.address();
    await writeFile(goldPath, JSON.stringify({ source: "test", verses: ["test"], words: [{ ayah: "test", text: "رب", root: "ربب" }] }));
    const env = {
      ...process.env,
      SIWAR_KEY: "",
      SIWAR_BASE_URL: `http://127.0.0.1:${port}`,
      SIWAR_PACING_MS: "0",
      GOLD_ROOTS_PATH: goldPath,
      ROOT_REPORT_PATH: reportPath,
    };
    await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("../benchmark/run.mjs", import.meta.url))],
      { env, timeout: 60_000 },
    );
    const text = await readFile(reportPath, "utf8");
    assert.equal(seenXFull, "1");
    assert.ok(text.includes("proxy run through a local development proxy endpoint"));
    assert.ok(text.includes("local development proxy endpoint with pacing and `x-full: 1`"));
    assert.ok(text.includes("Upstream provenance is not verified."));
    assert.ok(!text.includes("No live API measurements"));
    assert.ok(!text.includes("simulated-data run"));
    assert.ok(!text.includes("live API run"));
    assert.ok(text.includes(`http://127.0.0.1:${port}`));
    assert.ok(!text.includes("?query="));
    const files = await readdir(dir);
    assert.deepEqual(files.sort(), ["REPORT.md", "gold.json"]);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test("report_ContainsNoReturnedLemmasOrResponseData", async () => {
  const sentinel = "SECRET_LEMMA_SENTINEL_28";
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ root: "ر ب ب", lemma: sentinel, lexiconName: "TEST" }]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = await mkdtemp(join(tmpdir(), "siwar-root-report-"));
  const reportPath = join(dir, "REPORT.md");
  try {
    const { port } = server.address();
    const env = { ...process.env, SIWAR_KEY: "", SIWAR_BASE_URL: `http://127.0.0.1:${port}`, SIWAR_PACING_MS: "0", ROOT_REPORT_PATH: reportPath };
    await promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("../benchmark/run.mjs", import.meta.url)), "--simulated"],
      { env, timeout: 60_000 },
    );
    const text = await readFile(reportPath, "utf8");
    assert.ok(text.includes("simulated-data run"));
    assert.ok(text.includes("simulated responses returned by an explicit mock data source"));
    assert.ok(!text.includes("live API run"));
    assert.ok(text.includes("Run date (UTC):"));
    assert.ok(text.includes(`Node.js:** ${process.version}`));
    assert.ok(!text.includes(sentinel));
    assert.ok(!text.includes('"lemma"'));
    const files = await readdir(dir);
    assert.deepEqual(files, ["REPORT.md"]);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
