# Siwar `root` vs Quran morphology roots

Gold roots: quran.ai fetch_word_morphology (word-level root; null = no root, e.g. particles and pronouns). Verses: 1:2-7, 112:1-4, 2:255. 72 distinct (word, root) pairs, queried with diacritics removed. Roots are compared after folding hamza/alef forms and removing spaces.

**Run type:** live API run through the public project proxy, processed in memory.

- **Run date (UTC):** 2026-12-23T17:44:41.995Z
- **Node.js:** v24.22.2
- **Endpoint:** `https://siwar-explorer.itqan.dev`

**Data policy:** live responses are not saved and no response cache is used. This report contains only aggregate metrics, reference words and roots from `gold-roots.json`, and the top-ranked root label selected for each word. Returned lemmas, full candidate lists, raw response bodies and individual candidate details are not written.

## Objective

Issue #28: test a generalizable re-ranking rule for Siwar's fuzzy `root` endpoint, to reduce false-positive roots such as `ء ب ء`, and measure before/after top-1 accuracy on the same reference sample and candidate responses.

## Reference data

Reference: `benchmark/gold-roots.json` (word-level roots from quran.ai fetch_word_morphology (word-level root; null = no root, e.g. particles and pronouns)). Verses: 1:2-7, 112:1-4, 2:255. 90 reference entries reduce to 72 distinct (word, root) pairs; 53 have a reference root and 19 have no applicable root (particles, pronouns). Queries are sent with diacritics removed. The reference file is unchanged by this experiment.

## Method

### Baseline

Most frequent root among the returned candidates, counted after folding hamza/alef forms and removing spaces. Equal counts keep the first appearance order. This is the historical rule from the earlier report, not a documented Siwar ordering.

### Re-ranking

Only the query word and the returned candidate objects `{ root, lemma, lexiconName }` are used. The function never receives the gold root, verse id, row id, or any lookup table. There is no word-specific rule and `ء ب ء` is not blacklisted. For each candidate, the score is the sum of:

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
| Total reference entries | 90 | 90 |
| Distinct (word, root) pairs | 72 | 72 |
| Rooted comparable entries | 53 | 53 |
| Evaluated rooted entries (successful responses) | 53 | 53 |
| Entries with no applicable root | 19 | 19 |
| Unique query words | 72 | 72 |
| Actual HTTP attempts (including retries) | 72 | 72 |
| Retry attempts | 0 | 0 |
| Top-1 accuracy on rooted entries | 35/53 (66.0%) | 45/53 (84.9%) |
| Absolute improvement | - | 18.9 percentage points |
| Correct root present among evaluated responses | 47/53 (88.7%) | same candidates |
| Conditional top-1 when correct root is present | 74.5% | 95.7% |
| Top-3 accuracy | 83.0% | 88.7% |
| Mean Reciprocal Rank (MRR) | 0.7463 | 0.8679 |
| Successful empty responses | 3 | 3 |
| Technical failures (not evaluated) | 0 | 0 |
| — API failures | 0 | 0 |
| — HTTP failures | 0 | 0 |
| — Network failures | 0 | 0 |
| — Malformed responses | 0 | 0 |
| — Exhausted retries (subset of failures) | 0 | 0 |
| Ambiguous top score (tie at rank 1) | - | 3 |
| `ء ب ء` as an incorrect winner (all 72 pairs) | 18 | 0 |
| `ء ب ء` as an incorrect winner (rooted entries only) | 7 | 0 |

### Prediction changes (rooted entries)

| Outcome | Count |
|---|---:|
| Corrected (baseline wrong, re-ranked right) | 10 |
| Regressed (baseline right, re-ranked wrong) | 0 |
| Unchanged correct | 35 |
| Unchanged incorrect | 8 |

### Words without an applicable reference root

Of 19 pairs without a reference root, 19 received non-empty API candidates and the re-ranker selected a root for 19. The re-ranker does not abstain: it always selects a root when candidates exist. These pairs are excluded from the rooted accuracy denominators and are not used to claim reduced false positives.

### Denominators

- Top-1 accuracy, Top-3 and MRR use all rooted comparable entries (53) as denominator. Technical failures stay in this denominator as not correct and are never excluded to inflate accuracy. The unchanged-incorrect count includes unevaluated technical failures so the prediction-change counts sum to the rooted denominator.
- Candidate presence and conditional accuracy are evaluated only on successful responses (53); technical failures are never treated as evidence that the correct root was absent. Conditional accuracy uses successful responses where the folded correct root appears in the candidates (47).
- Successful empty responses and technical failures are subsets of rooted entries. HTTP failures, network failures and malformed responses are subsets of technical failures; exhausted retries are a subset of technical failures.
- Ambiguous results are rooted non-empty entries where the top two re-ranked roots have the same score.
- The `ء ب ء` all-pairs count follows the historical report: any pair whose winner is `ء ب ء` and is not a correct rooted prediction, including no-root pairs.
- Zero-denominator rates are reported as n/a.

## Corrected predictions

| Word | Gold root | Baseline top root | Re-ranked top root |
|---|---|---|---|
| لله | اله | ء ب ء | ء ل ه |
| مالك | ملك | ء ب ء | م ل ك |
| يوم | يوم | ء ب ء | ي و م |
| نعبد | عبد | ء ب ء | ع ب د |
| قل | قول | ق ل ل | ق و ل |
| الله | اله | ء ب ء | ء ل ه |
| احد | احد | ح د د | ء ح د |
| كفوا | كفا | ك ف ف | ك ف أ |
| الارض | ارض | ء ب ء | ء ر ض |
| والارض | ارض | ء ب ء | ء ر ض |

## Regressions

None.

## Remaining incorrect predictions

Of the 8 rooted entries where the re-ranked top root is still incorrect, 3 received a successful non-empty response that did not contain the correct root, 3 received a successful empty response, 2 contain the correct root but another candidate scored higher, and 0 could not be evaluated because of technical failures (0 HTTP failures, 0 network failures, 0 malformed responses; 0 exhausted their retries).

| Word | Gold root | Re-ranked top root | Status | Correct root in candidates | Hits |
|---|---|---|---|---|---:|
| الرحمان | رحم | - | empty | no | 0 |
| نستعين | عون | - | empty | no | 0 |
| اهدنا | هدي | - | empty | no | 0 |
| الضالين | ضلل | ض ي ل | missing | no | 1 |
| يكن | كون | ك ن ي | present | yes | 22 |
| الاه | اله | ء ل و | missing | no | 15 |
| سنة | وسن | س ن و | present | yes | 21 |
| ييوده | اود | ي و د | missing | no | 1 |

## Per word

| Word | Gold root | Baseline top root | Re-ranked top root | Hits | Baseline correct | Re-ranked correct | Correct root in candidates | Status |
|---|---|---|---:|---|---|---|---|---|
| الحمد | حمد | ح م د   | ح م د   | 5 | yes | yes | yes | present |
| لله | اله | ء ب ء | ء ل ه | 129 | no | yes | yes | present |
| رب | ربب | ر ب ب | ر ب ب | 9 | yes | yes | yes | present |
| العالمين | علم | ع ل م | ع ل م | 7 | yes | yes | yes | present |
| الرحمان | رحم | - | - | 0 | no | no | no | empty |
| الرحيم | رحم | ر ح م | ر ح م | 7 | yes | yes | yes | present |
| مالك | ملك | ء ب ء | م ل ك | 41 | no | yes | yes | present |
| يوم | يوم | ء ب ء | ي و م | 53 | no | yes | yes | present |
| الدين | دين | د ي ن | د ي ن | 9 | yes | yes | yes | present |
| اياك | - | ء ي ي | ء ي ي | 4 | n/a | n/a | n/a | responded |
| نعبد | عبد | ء ب ء | ع ب د | 68 | no | yes | yes | present |
| واياك | - | ء ي ي | ء ي ي | 3 | n/a | n/a | n/a | responded |
| نستعين | عون | - | - | 0 | no | no | no | empty |
| اهدنا | هدي | - | - | 0 | no | no | no | empty |
| الصراط | صرط | ص ر ط | ص ر ط | 4 | yes | yes | yes | present |
| المستقيم | قوم | ق و م | ق و م | 6 | yes | yes | yes | present |
| صراط | صرط | ص ر ط | ص ر ط | 3 | yes | yes | yes | present |
| الذين | - | ن ق ض | ن ق ض | 3 | n/a | n/a | n/a | responded |
| انعمت | نعم | ن ع م | ن ع م | 5 | yes | yes | yes | present |
| عليهم | - | ع ل و | ع ل و | 145 | n/a | n/a | n/a | responded |
| غير | غير | غ ي ر | غ ي ر | 22 | yes | yes | yes | present |
| المغضوب | غضب | غ ض ب | غ ض ب | 1 | yes | yes | yes | present |
| ولا | - | ء ب ء | و ل ي | 120 | n/a | n/a | n/a | responded |
| الضالين | ضلل | ض ي ل | ض ي ل | 1 | no | no | no | missing |
| قل | قول | ق ل ل | ق و ل | 12 | no | yes | yes | present |
| هو | - | ء ب ء | ه و و | 44 | n/a | n/a | n/a | responded |
| الله | اله | ء ب ء | ء ل ه | 124 | no | yes | yes | present |
| احد | احد | ح د د | ء ح د | 17 | no | yes | yes | present |
| الصمد | صمد | ص م د | ص م د | 5 | yes | yes | yes | present |
| لم | - | ل م | ل م م | 25 | n/a | n/a | n/a | responded |
| يلد | ولد | و ل د | و ل د | 9 | yes | yes | yes | present |
| ولم | - | ل م | و ل م | 27 | n/a | n/a | n/a | responded |
| يولد | ولد | و ل د | و ل د | 6 | yes | yes | yes | present |
| يكن | كون | ك ن ن | ك ن ي | 22 | no | no | yes | present |
| له | - | ء ب ء | ل ه ه | 66 | n/a | n/a | n/a | responded |
| كفوا | كفا | ك ف ف | ك ف أ | 21 | no | yes | yes | present |
| لا | - | ء ب ء | ل | 95 | n/a | n/a | n/a | responded |
| الاه | اله | ء ل و | ء ل و | 15 | no | no | no | missing |
| الا | - | ء ل و | ء ل ل | 28 | n/a | n/a | n/a | responded |
| الحي | حيي | ح ي ي | ح ي ي | 26 | yes | yes | yes | present |
| القيوم | قوم | ق و م | ق و م | 3 | yes | yes | yes | present |
| تاخذه | اخذ | ء خ ذ | ء خ ذ | 8 | yes | yes | yes | present |
| سنة | وسن | س ن ن | س ن و | 21 | no | no | yes | present |
| نوم | نوم | ن و م | ن و م | 7 | yes | yes | yes | present |
| ما | - | ء ب ء | م | 192 | n/a | n/a | n/a | responded |
| في | - | ء ب ء | ف ي ي | 235 | n/a | n/a | n/a | responded |
| السماوات | سمو | س م و | س م و | 6 | yes | yes | yes | present |
| وما | - | ء ب ء | م | 193 | n/a | n/a | n/a | responded |
| الارض | ارض | ء ب ء | ء ر ض | 77 | no | yes | yes | present |
| من | - | ء ب ء | م ن ن | 248 | n/a | n/a | n/a | responded |
| ذا | - | ء ب ء | ذ و | 202 | n/a | n/a | n/a | responded |
| الذي | - | ل ذ ي | ل ذ ي | 6 | n/a | n/a | n/a | responded |
| يشفع | شفع | ش ف ع | ش ف ع | 13 | yes | yes | yes | present |
| عنده | عند | ع ن د | ع ن د | 14 | yes | yes | yes | present |
| باذنه | اذن | ء ذ ن | ء ذ ن | 27 | yes | yes | yes | present |
| يعلم | علم | ع ل م | ع ل م | 19 | yes | yes | yes | present |
| بين | بين | ب ي ن | ب ي ن | 43 | yes | yes | yes | present |
| ايديهم | يدي | ي د ي | ي د ي | 9 | yes | yes | yes | present |
| خلفهم | خلف | خ ل ف | خ ل ف | 21 | yes | yes | yes | present |
| يحيطون | حوط | ح و ط | ح و ط | 2 | yes | yes | yes | present |
| بشيء | شيا | ش ي ء | ش ي ء | 22 | yes | yes | yes | present |
| علمه | علم | ع ل م | ع ل م | 15 | yes | yes | yes | present |
| بما | - | ء ب ء | م | 195 | n/a | n/a | n/a | responded |
| شاء | شيا | ش ي ء | ش ي ء | 3 | yes | yes | yes | present |
| وسع | وسع | و س ع | و س ع | 11 | yes | yes | yes | present |
| كرسيه | كرس | ك ر س | ك ر س | 3 | yes | yes | yes | present |
| والارض | ارض | ء ب ء | ء ر ض | 77 | no | yes | yes | present |
| ييوده | اود | ي و د | ي و د | 1 | no | no | no | missing |
| حفظهما | حفظ | ح ف ظ | ح ف ظ | 5 | yes | yes | yes | present |
| وهو | - | ء ب ء | ه و و | 46 | n/a | n/a | n/a | responded |
| العلي | علو | ع ل و | ع ل و | 38 | yes | yes | yes | present |
| العظيم | عظم | ع ظ م | ع ظ م | 7 | yes | yes | yes | present |

## Reproduction

- Automated tests (mocked/local only, no live network): `npm test`
- Direct official API (key never printed or sent to a proxy): `SIWAR_KEY=<your key> node benchmark/run.mjs`
- Public project proxy (no key in the shell): `SIWAR_BASE_URL=https://siwar-explorer.itqan.dev node benchmark/run.mjs`

## Limitations

- No independent held-out reference sample was available or evaluated. The result is a development-set measurement, not independent validation.
- A re-ranking algorithm cannot recover a missing candidate. 3 remaining rooted entries received a successful non-empty response that did not contain the correct root in the API candidates.
- 3 remaining rooted entries received a successful empty response with no candidates.
- 2 remaining rooted entries contain the correct root but another candidate scored higher. These are ranking ties or near-ties where the unvocalized surface form cannot distinguish an absent weak radical (ا/و/ي) or its order; the lemma and capped evidence signals then select another candidate.
- 0 remaining rooted entries could not be evaluated because of technical failures (0 HTTP failures, 0 network failures, 0 malformed responses; 0 exhausted their retries). They are kept in the accuracy denominator.
- The gold sample is 53 rooted entries from three verse groups. It is not the full Quran, and the reported rate is not a Quran-wide accuracy claim.
- The rules were developed on this small benchmark. No word-specific rules or root lookup table were added, but there is no independent held-out dataset, so the result is a development-set measurement.
- Ranking weights were chosen by hand as linguistic heuristics on this development set; they were not frozen or validated on an independent sample.
- Two-letter unvocalized forms and homographs can leave legitimate ties. Ties are resolved deterministically by score, frequency, lexicon count, folded root key, then original root string.
- The re-ranker does not abstain when no candidate is correct. It selects the best available candidate whenever candidates exist.
- Live requests in this run went through the public project proxy with pacing and `x-full: 1`. Direct `SIWAR_KEY` access is covered by mocked tests only.
