# Siwar `public/pattern` vs Quranic word patterns

**Run type:** Historical live API run (live-proxy)

**Historical status:** These results come from the original live-proxy run, before the CodeRabbit response-retention and HTTP-attempt-count corrections. They are not a new live run. Do not cite the historical network request count as verified: retries were not measured in that run. The cached response rows used for an earlier recalculation were deleted and are not used by the current code.

## 1. Objective

Measure how often the Siwar API endpoint `GET /api/v1/external/public/pattern` returns a morphological pattern (وزن صرفي) that agrees with an independent Quranic morphology reference for the same word. The benchmark separates exact agreement, normalized agreement, empty answers, technical failures, and genuine pattern disagreements.

## 2. Reference source and licence

- **Reference:** Qurani.ai (Misraj AI) word-level morphology API, Sarf tags
- **Endpoint / location scheme:** `https://api.qurani.ai/gw/qh/v1/morphology/word/{surah}:{ayah}:{position}`
- **Documentation:** https://qurani.ai/en/docs/1-general-apis/morphology/Get_Word_Morphological_Analysis_v1_morphology_word__location__get
- **Licence:** Misraj Non-Commercial License (NCL) (https://qurani.ai/en/terms)
- **Official NCL text:** https://github.com/misraj-ai/quranhub/blob/main/LICENSE
- **Attribution:** Morphology annotations: Qurani.ai / Misraj AI (https://qurani.ai). Data used for non-commercial research and benchmark purposes under the Misraj Non-Commercial License. This repository's MIT licence does not replace the data licence.
- **Word spelling and location alignment:** MAQAM Dataset (CC BY 4.0, https://github.com/CAMeL-Lab/MAQAM-Quranic-Corpus), Tanzil imla'i word spelling and location alignment; Tanzil text is CC BY 3.0
- **Snapshot date:** 2026-12-21

The reference is a small, traceable excerpt of Qurani.ai word-level morphology annotations. Qurani.ai is published under the Misraj Non-Commercial License (NCL); the repository MIT licence does not replace that data licence. Qurani.ai exposes an explicit `وزن الكلمة` tag for many nominals and a `فN` verb-form tag for verbs. Verb patterns are derived from the verb-form tag using the rules in `benchmark/.local/gold-patterns.json`; nominal patterns are taken verbatim from the `وزن الكلمة` tag. No reference annotation was edited or invented.

The full reference snapshot is **not committed**. The official terms do not clearly grant redistribution rights for API annotations or responses, so `benchmark/build-gold-patterns.mjs` regenerates the reference locally into `benchmark/.local/` (gitignored). This report lists mismatch locations only. Pattern values are omitted; the normal CLI does not print or persist individual returned patterns and writes only aggregate metrics and non-reconstructable diagnostics.

## 3. Dataset composition

- Verses: 1:1-7, 2:3, 2:255, 61:1-4, 94:5-8, 110:1-3, 112:1-4
- Total reference entries: 173
- Entries with a comparable reference pattern: 102
- Excluded entries (no applicable pattern): 71 (nominal: 39, other: 32)
- Successfully evaluated entries: 102
- Single-candidate responses: 22
- Multi-candidate responses: 69
- Empty responses: 11
- Technical failures: 0
- Comparable entries with ambiguous reference (more than one pattern): 0
- Historical unique query words sent to Siwar: 92. Historical HTTP attempt count: not measured (retries were not tracked in the original run; repeated words were cached in memory then). Current code counts every fetch attempt and does not retain or persist response values.
- Alignment verification: 173 checked; missing locations: 0; duplicate locations: 0; misaligned locations: 0; documented orthographic exceptions: 5; segmentation exceptions: 1

## 4. Methodology

- Endpoint: `https://siwar-explorer.itqan.dev/api/v1/external/public/pattern?query=<word>`.
- Authentication: no API key in the benchmark; requests go through the key-injecting Siwar proxy named above.
- Credential safety: direct key mode and proxy mode are separate. Setting both `SIWAR_KEY` and `SIWAR_BASE_URL`, or sending an API key to a custom base URL, is rejected before any request. Direct mode does not follow redirects.
- Accepted orthographic alignment exceptions: 1:1:3 (ٱلرَّحۡمَٰنِ): Uthmani dagger alef is not represented in the imla'i query word; 1:3:1 (ٱلرَّحۡمَٰنِ): Uthmani dagger alef is not represented in the imla'i query word; 2:3:5 (ٱلصَّلَوٰةَ): Uthmani rasm writes waw where imla'i writes alif (الصلاة); 2:255:3 (إِلَٰهَ): Uthmani dagger alef is not represented in the imla'i query word; 94:8:1 (وَإِلَىٰ): Uthmani dagger alef is not represented in the imla'i query word.
- Exceptional segmentation: 61:2:1: MAQAM imla'i token joins two words and cannot be queried as one word; dropped before querying.
- MAQAM query words and Qurani.ai Uthmani words are checked at every location. Missing, duplicate or misaligned locations stop the local build. Only documented Uthmani/imla'i orthographic differences are accepted; they are recorded in local metadata.
- The query word is the unvocalized imla'i word from the reference token. Entries without a comparable reference pattern are not queried.
- Attached prefixes, suffixes, and the definite article are kept as written in the query word; the Uthmani source word is preserved separately in the local `gold-patterns.json`. Uthmani spelling is not sent to Siwar.
- Every response is an array of `{ pattern, lemma, lexiconName }` objects as defined by Siwar's OpenAPI spec. Whitespace-only patterns are counted as blank and ignored for matching; duplicates are collapsed for comparison but counted.
- Request pacing, timeout, retry count, retry backoff, and maximum Retry-After wait are configurable. 429 and 5xx responses and network/timeout errors, including errors while reading a response body, are retried with a bound; genuine JSON syntax errors are classified as malformed and are not retried. 401/403 stop the run. 4xx responses other than 401/403 are recorded as API failures and are not retried.
- Proxy runs send `x-full: 1` to lift the project proxy's 1 MB response cap (documented in README.md); without it a large response is truncated and JSON parsing fails.
- Live responses are processed in memory only. Returned patterns, lemmas, and candidate sets are never written to local JSON or reused across runs. The results JSON stores only aggregate metrics, reference locations, and non-reconstructable diagnostics.
- HTTP request counts count every actual fetch attempt, including retries and failed attempts. `unique_query_words` counts distinct grouped query words and is separate from the HTTP attempt count.
- A matched entry counts as agreement if the reference pattern equals at least one returned pattern. Multiple returned patterns from different lexicons/lemmas are evaluated in memory; ambiguity is reported, not hidden, and response values are not persisted.
- **Historical run methodology:** the original live-proxy run cached per-query responses in memory and wrote response rows locally; retries were not counted. Those cached response rows were deleted and are not used by the current code.
- Denominators: Headline agreement, mismatch, empty-response, and technical-failure rates use comparable_entries as denominator. Evaluated entries = single + multi + empty. Comparable entries = evaluated + technical failures. Comparable entries = matched + mismatched + empty + technical failures. Single-candidate agreement uses single_candidate_entries (successfully evaluated entries with exactly one distinct non-blank returned pattern); multi-candidate agreement uses multi_candidate_entries (two or more). Zero-denominator rates are n/a.
- Reference builder validation: expected per-verse word counts come from a documented table independently checked against Quran.com imla'i text, or from supplied `GOLD_EXPECTED_COUNTS` for other selections. Reversed or empty verse selections fail before any network request or output write. Non-official `QURANI_BASE_URL` endpoints are labelled custom or mocked and never attributed to Qurani.ai.

## 5. Normalization and matching rules

- **Exact agreement:** trimmed raw strings are equal, including all diacritics.
- **Normalized agreement (conservative):** Unicode NFC; trim; remove tatweel and zero-width marks; fold `أ إ آ ٱ ء` to `ا`, `ؤ` to `و`, `ئ` to `ي`, `ى` to `ي`; collapse repeated spaces; remove final short vowel/tanwin marks from the final combining-mark cluster. **Shadda, sukun, dagger alef and other significant marks are preserved**, including when NFC reorders marks around shadda. Short vowels inside the pattern are preserved because `فَعَل`, `فَعِل`, `فَعْل` and `فَعَّل` are different patterns. Diacritics are not stripped wholesale.
- **Skeleton diagnostic:** for mismatches only, a skeleton comparison drops all vocalization and expands shadda. It is descriptive only: a skeleton match can mean unvocalized output or a different vocalized pattern with the same consonants (for example فَعْل vs فِعْل). It never changes the agreement count.
- Weak, hamzated, and geminated roots are compared as written. Alef/hamza folding only handles presentation variants; shadda is preserved so gemination (`فَعَّلَ`) is not collapsed into `فَعَلَ`.
- **Multiple patterns:** agreement requires a match against at least one returned pattern. Multiple reference patterns are all kept; no single reference pattern is selected to improve agreement.
- **No top-1 accuracy** is reported because Siwar does not document an ordering that identifies one preferred pattern.

## 6. Execution environment and reproduction commands

- Node.js: v24.22.2
- Endpoint base: `https://siwar-explorer.itqan.dev`
- Historical recalculation note: these results were recalculated from cached live-proxy response rows after an earlier normalization correction; no new SIWAR requests were made then. Those cached response files were removed and current code does not read cached responses.
- Generate the local reference snapshot (not committed; needs network):

```bash
node benchmark/build-gold-patterns.mjs
```

- Reproduce directly with a Siwar key:

```bash
SIWAR_KEY=<your key> node benchmark/run-patterns.mjs
```

- Reproduce through the project's public Siwar proxy (no key in the shell):

```bash
SIWAR_BASE_URL=https://siwar-explorer.itqan.dev node benchmark/run-patterns.mjs
```

- Outputs: `benchmark/.local/pattern-results.json` (gitignored; aggregate metrics and non-reconstructable diagnostics only, with no returned patterns, lemmas, or candidate sets) and `benchmark/PATTERNS-REPORT.md`.
- Optional environment variables: `SIWAR_PACING_MS` (default 1200), `SIWAR_TIMEOUT_MS` (30000), `SIWAR_MAX_RETRIES` (2), `SIWAR_RETRY_BASE_MS` (1000), `SIWAR_MAX_RETRY_WAIT_MS` (30000), `GOLD_PATTERNS` (local reference path), `PATTERN_RESULTS` (local results path).
- Automated tests use mocked/fixture responses and need no key: `npm test`.

## 7. Historical benchmark results (do not cite attempt counts as verified)

| Measure | Count | Rate (denominator = comparable entries) |
|---|---:|---:|
| Comparable reference entries | 102 | 100% |
| Successfully evaluated entries (valid array, including empty) | 102 | 100% |
| Single-candidate responses | 22 | out of 102 comparable entries |
| Multi-candidate responses | 69 | out of 102 comparable entries |
| Empty responses (population) | 11 | out of 102 comparable entries |
| Technical failures (population) | 0 | out of 102 comparable entries |
| Exact agreement | 71 | 69.61% |
| Normalized agreement (at least one returned pattern) | 72 | 70.59% |
| — matched exactly | 71 | 69.61% |
| — matched after normalization only | 1 | 0.98% |
| Mismatch (non-empty response, no match) | 19 | 18.63% |
| Empty response | 11 | 10.78% |
| Ambiguous result (more than one distinct pattern) | 69 | 67.65% |
| Ambiguous among non-empty responses (denominator = 91) | 69 | 75.82% |
| Unambiguous response (exactly one distinct pattern) | 22 | out of 102 comparable entries |
| — unambiguous agreement (denominator = 22) | 11 | 50% |
| Ambiguous response (two or more distinct patterns) | 69 | out of 102 comparable entries |
| — ambiguous any-match agreement (denominator = 69) | 61 | 88.41% |
| Empty response (zero usable patterns) | 11 | out of 102 comparable entries |
| API failure (network/429/5xx/4xx after retries) | 0 | 0% |
| Malformed response | 0 | 0% |
| Technical failure (API + malformed) | 0 | 0% |
| Excluded reference entries (no applicable pattern) | 71 | out of 173 total entries |

Mismatch diagnostics: same consonantal skeleton but different vocalization/presentation = 8; different consonantal skeleton = 11. Both remain mismatches; for example فَعْل and فِعْل share a skeleton but are different patterns.

**Interpretation of the headline rate:** 72 of 102 comparable entries matched at least one returned pattern (70.59%). Of those 72 matches, 61 (84.72%) came from responses with two or more distinct patterns. Agreement among unambiguous responses is 11/22 (50%). Any-returned-pattern agreement is therefore optimistic and should not be read as context disambiguation accuracy.

**Overlapping categories and denominators (population):** 173 total reference entries; 102 comparable; 71 excluded. Among comparable entries, 102 were successfully evaluated and 0 were technical failures. Successfully evaluated entries split into 22 single-candidate, 69 multi-candidate, and 11 zero-candidate (empty) responses. Multi-candidate results contain 61 matches and 8 mismatches; single-candidate results contain 11 matches and 11 mismatches. Ambiguous-result counts overlap with agreement/mismatch counts, while empty responses and technical failures do not. Outcome partition: 72 matched (71 exact + 1 normalized-only) + 19 mismatched + 11 empty + 0 technical failures = 102 comparable entries. Invariants: evaluated = single + multi + empty; comparable = evaluated + technical failures; comparable = matched + mismatched + empty + technical failures.

### Breakdown by grammatical class

| Class | Comparable | Exact | Normalized | Mismatch | Empty | Exact rate | Normalized rate | Single match/entries | Multi match/entries |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| nominal | 65 | 46 | 47 | 15 | 3 | 70.77% | 72.31% | 10/19 (52.63%) | 37/43 (86.05%) |
| verb | 37 | 25 | 25 | 4 | 8 | 67.57% | 67.57% | 1/3 (33.33%) | 24/26 (92.31%) |

Verbal reference patterns are derived from Qurani.ai verb-form tags (canonical form, not full inflection). Siwar returns lexical patterns for many lemmas, so verbal any-match agreement is also optimistic; see the single-candidate vs multi-candidate rows above.

## 8. Representative mismatches

Pattern values are omitted from the committed report because redistribution rights for the source annotations and Siwar responses are not confirmed. Current code does not retain returned Siwar response values, and the normal CLI does not print or persist individual returned patterns; it writes only aggregate metrics and non-reconstructable diagnostics.

| Word | Ayah | Reference location | Outcome | Explanation |
|---|---|---|---|---|
| بسم | 1:1 | 1:1:1 | mismatch | Siwar returns other pattern(s); multiple lexemes/lexicons. |
| الرحمن | 1:1 | 1:1:3 | mismatch | Different pattern returned. |
| الرحمن | 1:3 | 1:3:1 | mismatch | Different pattern returned. |
| الدين | 1:4 | 1:4:3 | mismatch | Different pattern returned. |
| الصلاة | 2:3 | 2:3:5 | mismatch | Different pattern returned. |
| إله | 2:255 | 2:255:3 | mismatch | Siwar returns other pattern(s); multiple lexemes/lexicons. |
| القيوم | 2:255 | 2:255:7 | mismatch | Same consonantal skeleton; different vocalization/presentation (still a mismatch). |
| سنة | 2:255 | 2:255:10 | mismatch | Siwar returns other pattern(s); multiple lexemes/lexicons. |
| عنده | 2:255 | 2:255:24 | mismatch | Same consonantal skeleton; different vocalization/presentation (still a mismatch). |
| أيديهم | 2:255 | 2:255:30 | mismatch | Different pattern returned. |
| علمه | 2:255 | 2:255:37 | mismatch | Same consonantal skeleton; different vocalization/presentation (still a mismatch). |
| شاء | 2:255 | 2:255:40 | mismatch | Same consonantal skeleton; different vocalization/presentation (still a mismatch). |

## 9. Linguistic and technical limitations

- The reference is a small sample of verses selected to cover nominals, derived verbs, weak/geminated/hamzated roots, and particles. It is not the full Quran.
- Qurani.ai annotations include surface patterns after phonological change. Siwar lexicons may give a different but linguistically related canonical pattern. This is a reference-vs-lexicon representation issue, not necessarily a Siwar error.
- Verb patterns are derived from Qurani.ai verb-form tags; they describe the canonical verb form, not the fully inflected word. Siwar may return patterns for other lemmas or unvocalized variants, so verbal any-match agreement is not the same as correct contextual analysis.
- Any-returned-pattern matching can inflate agreement when Siwar returns many candidates from different lexicons or lemmas. Single-candidate agreement is reported separately.
- The query word is written unvocalized in imla'i orthography. Siwar's `pattern` endpoint searches lexicons and may return multiple lemmas and patterns for one surface word; agreement with at least one returned pattern is not the same as a disambiguated analysis of the verse context.
- Siwar returns whitespace-only patterns for some lexicon entries. Those are counted and ignored for matching; this is a data-representation choice, documented here.
- Some Siwar patterns include the definite article or omit vocalization. The conservative normalization does not strip `ال` or add missing vowels, so such representation differences remain mismatches by design.
- Reference alignment uses conservative orthographic normalization plus documented Uthmani/imla'i exceptions. Any other mismatch stops the local build instead of being silently accepted.
- The benchmark reports live measurements only when the run type above says Live API run. Offline fixture runs are marked as not live and must not be cited as Siwar results.
- These historical results come from the original live-proxy runner. The original run did not measure HTTP retries, so its network attempt count is not verified. Cached response rows from that run were removed; current code processes responses in memory only and does not reuse cached responses.

## 10. Historical conclusions and recommendations

Measured on this sample: 72 of 102 comparable entries (70.59%) matched at least one Siwar pattern after conservative normalization; 71 (69.61%) matched exactly.

This any-match figure is optimistic: 61 of 72 matches came from multi-candidate responses. For unambiguous single-pattern responses, agreement is 11/22 (50%); for multi-pattern responses it is 61/69 (88.41%). A further 11 entries returned no usable pattern.

Recommendations: (1) report single-candidate and multi-candidate agreement separately; (2) filter or document blank patterns and lexicon-specific duplicates; (3) review the mismatch list with an Arabic morphology specialist, especially surface-pattern cases and derived verb patterns; (4) expand the reference to the full Quran before making general accuracy claims.
