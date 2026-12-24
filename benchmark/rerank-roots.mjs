// Deterministic re-ranking for Siwar `public/root` candidates.
//
// Siwar's `root` endpoint is a fuzzy search. Each candidate is
// { root, lemma, lexiconName } as defined by the OpenAPI spec. This module
// ranks candidate roots using only the query word and the returned candidates.
// It never receives a reference/gold root and contains no word-specific rules.
//
// Signals (all deterministic):
// 1. Lemma-query compatibility after Arabic normalization and affix folding.
//    - Exact normalized lemma matches score highest.
//    - A single-word lemma contained in the query (or vice versa) scores next.
//    - Remaining similarity uses an ordered character overlap (LCS) ratio.
// 2. Root-letter coverage: root radicals must appear in order in the query.
//    Weak radicals (ا و ي) may drop with partial credit. Adjacent repeated
//    radicals (gemination) may share one surface letter. Hamza (ء) is not
//    treated as a droppable weak letter.
// 3. Multi-word lemma penalty: for a single-token query, a multi-word lemma is
//    usually a compound, idiom or proper name. It is penalized, not removed.
// 4. Shadda mismatch: unvocalized query lacks shadda while a lemmatized camera
//    may mark gemination. This is a small tie-breaking penalty, not a filter.
// 5. Evidence: capped lexicon diversity and raw candidate count break ties.
//    Evidence is capped so frequency cannot override linguistic compatibility.

const DIACRITICS = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/gu;
const SHADDA = "\u0651";
const TATWEEL = /\u0640/g;
const ZERO_WIDTH = /[\u200B-\u200D\uFEFF]/g;
const COMBINING_MARK = /\p{M}/u;
const HAMZA_STRONG = new Set(["\u0621", "\u0623", "\u0625", "\u0622"]);

// Remove presentation-only characters: tatweel, zero-width marks and NFC.
function stripPresentation(value) {
  if (typeof value !== "string") return "";
  return value.normalize("NFC").replace(TATWEEL, "").replace(ZERO_WIDTH, "");
}

// Fold presentation variants only. Meaningful consonant identity is preserved.
// Alef maqsura (ى) is kept distinct for word/lemma comparison because it can
// separate lexemes (for example حي vs لحى). Root comparison folds it to ي.
export function foldArabic(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0623\u0625\u0622\u0671\u0621]/g, "\u0627") // أ إ آ ٱ ء -> ا
    .replace(/\u0624/g, "\u0648") // ؤ -> و
    .replace(/\u0626/g, "\u064A"); // ئ -> ي
}

function foldRootArabic(value) {
  return foldArabic(value).replace(/\u0649/g, "\u064A");
}

function baseNormalize(value) {
  let s = stripPresentation(value).trim();
  if (!s) return "";
  s = s.replace(DIACRITICS, "");
  s = foldArabic(s);
  return s.replace(/\s+/g, " ").trim();
}

// Normalization that keeps shadda visible so gemination can be compared.
function shaddaNormalize(value) {
  let s = stripPresentation(value).trim();
  if (!s) return "";
  let out = "";
  for (const ch of s) {
    if (ch === SHADDA) {
      out += ch;
    } else if (COMBINING_MARK.test(ch)) {
      continue;
    } else {
      out += foldArabic(ch);
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

export function normalizeWord(value) {
  return baseNormalize(value);
}

export function normalizeRoot(value) {
  return foldRootArabic(baseNormalize(value)).replace(/\s+/g, "");
}

// Generate conservative affix variants for a single token: the original form,
// a form with a proclitic (و ف ب ك ل) removed, and forms with the definite
// article ال removed. Suffixes are not stripped; they are handled by root
// coverage and containment instead. Keeping the original variant prevents
// over-stripping radicals such as the ك of كرسي.
export function wordVariants(normalized) {
  // Input is already normalized (base form or shadda-preserving form).
  // Do not re-strip diacritics here, or shadda would be lost before comparison.
  const base = typeof normalized === "string" ? normalized.trim().replace(/\s+/g, " ") : "";
  if (!base || base.includes(" ")) return base ? [base] : [];
  const out = new Set([base]);
  const addArticleStripped = (w) => {
    if (w.startsWith("\u0627\u0644") && w.length > 2) out.add(w.slice(2));
  };
  addArticleStripped(base);
  const first = base[0];
  if (first && "\u0648\u0641\u0628\u0643\u0644".includes(first) && base.length > 2) {
    const rest = base.slice(1);
    out.add(rest);
    addArticleStripped(rest);
  }
  return [...out];
}

function lcsLength(a, b) {
  if (!a || !b) return 0;
  const s1 = [...a];
  const s2 = [...b];
  const prev = new Array(s2.length + 1).fill(0);
  for (let i = 1; i <= s1.length; i++) {
    let diag = 0;
    for (let j = 1; j <= s2.length; j++) {
      const tmp = prev[j];
      if (s1[i - 1] === s2[j - 1]) prev[j] = diag + 1;
      else if (prev[j - 1] > prev[j]) prev[j] = prev[j - 1];
      diag = tmp;
    }
  }
  return prev[s2.length];
}

// Ordered root-letter coverage of query by root. Strong radicals must appear
// in order. Weak radicals (ا و ي, including final ى after folding to ي) that
// are absent get half credit. Adjacent repeated radicals compare by radical
// key: folded non-hamza spelling, or one canonical hamza key for all hamza
// seats (ء أ إ آ) so they match each other but not plain ا. All hamza variants
// stay strong before folding so they are not droppable weak alef forms.
export function rootCoverage(query, root) {
  const rootRaw = stripPresentation(root).replace(DIACRITICS, "").replace(/\s+/g, "");
  if (!rootRaw) return 0;
  const variants = wordVariants(stripPresentation(query).replace(DIACRITICS, ""));
  if (!variants.length) return 0;
  let best = 0;
  for (const variant of variants) {
    const cov = coverageAgainst(variant, rootRaw);
    if (cov > best) best = cov;
  }
  return best;
}

function coverageAgainst(query, rootRaw) {
  const rootChars = [...rootRaw];
  const queryChars = [...foldRootArabic(query)];
  let cursor = 0;
  let matched = 0;
  let prevKey = null;
  let prevMatched = false;
  for (const raw of rootChars) {
    const isHamza = HAMZA_STRONG.has(raw);
    const ch = foldArabic(raw);
    const folded = foldRootArabic(ch);
    const key = isHamza ? "\u0621" : folded;
    const weak = !isHamza && (folded === "\u0627" || folded === "\u0648" || folded === "\u064A");
    // Find the next matching query letter.
    let found = -1;
    for (let j = cursor; j < queryChars.length; j++) {
      if (queryChars[j] === folded) {
        found = j;
        break;
      }
    }
    if (found >= 0) {
      matched += 1;
      cursor = found + 1;
      prevMatched = true;
      prevKey = key;
      continue;
    }
    // Gemination: a repeated radical can be represented by the same surface letter.
    if (key === prevKey && prevMatched) {
      matched += 1;
      continue;
    }
    if (weak) {
      matched += 0.5;
      prevMatched = false;
      prevKey = key;
      continue;
    }
    prevMatched = false;
    prevKey = key;
  }
  return matched / rootChars.length;
}

// Compatibility score for one candidate entry. Exported for tests and for
// explainable diagnostics; the ranking function does not use a gold root.
export function scoreCandidate(query, candidate) {
  if (!candidate || typeof candidate.root !== "string" || !candidate.root.trim()) return null;
  if (typeof candidate.lemma !== "string") return null;
  const queryBase = baseNormalize(query);
  const queryShadda = shaddaNormalize(query);
  const lemmaBase = baseNormalize(candidate.lemma);
  const lemmaShadda = shaddaNormalize(candidate.lemma);
  const queryHasShadda = queryShadda.includes(SHADDA);
  const lemmaHasShadda = lemmaShadda.includes(SHADDA);
  const hasLemma = lemmaBase.length > 0;
  const multiWord = hasLemma && lemmaBase.includes(" ");
  const singleWord = hasLemma && !multiWord;

  const qVariants = wordVariants(queryBase);
  const lVariants = wordVariants(lemmaBase);
  const qShaddaVariants = new Set(wordVariants(queryShadda));
  const lShaddaVariants = new Set(wordVariants(lemmaShadda));

  let exactStrong = false;
  let exactSkeleton = false;
  let exactLen = 0;
  let contained = false;
  for (const qv of qVariants) {
    for (const lv of lVariants) {
      if (qv === lv) {
        exactSkeleton = true;
        exactLen = Math.max(exactLen, [...qv].length);
      }
      // Two-letter lemmas are highly homographic in unvocalized text, so a
      // containment match needs at least three letters on the shorter side.
      const shorter = Math.min([...qv].length, [...lv].length);
      if (singleWord && shorter >= 3 && (qv.includes(lv) || lv.includes(qv))) {
        contained = true;
      }
    }
  }
  for (const qv of qShaddaVariants) {
    for (const lv of lShaddaVariants) {
      if (qv === lv) {
        exactStrong = true;
        exactLen = Math.max(exactLen, [...qv].length);
      }
    }
  }

  const lcs = Math.max(
    0,
    ...qVariants.flatMap((qv) => lVariants.map((lv) => lcsLength(qv, lv))),
  );
  const maxLen = Math.max(1, ...[...qVariants, ...lVariants].map((v) => [...v].length));
  const lcsRatio = lcs / maxLen;
  const coverage = rootCoverage(queryBase, candidate.root);

  // Exact matches get full weight from three letters up. An unvocalized
  // two-letter exact match gets no bonus because it is often a homograph.
  // A two-letter skeleton match that differs only by shadda keeps partial
  // weight so geminated lemmas are not lost.
  const exactStrongBonus = exactLen >= 4 ? 100 : exactLen === 3 ? 60 : 0;
  const exactSkeletonBonus = exactLen >= 4 ? 80 : exactLen === 3 ? 45 : 25;
  let score = 0;
  if (multiWord) score -= 80;
  if (exactStrong) score += exactStrongBonus;
  else if (exactSkeleton) score += exactSkeletonBonus;
  else if (contained) score += 55;
  else score += 25 * lcsRatio;
  score += 60 * coverage;
  if (lemmaHasShadda && !queryHasShadda) score -= 20;
  if (singleWord) score += 5;
  return { score, coverage, exactStrong, exactSkeleton, contained, multiWord };
}

const compareCodePoints = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Rank candidate roots. Returns one entry per folded root, sorted by score.
// Ties are resolved deterministically: score, count, distinct lexicons,
// folded root key, then original root string. Code-point comparison avoids
// host-locale differences. Original candidates are not changed.
export function rankRoots(candidates, query) {
  if (!Array.isArray(candidates) || !candidates.length) return [];
  const groups = new Map();
  let order = 0;
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.root !== "string" || !candidate.root.trim()) continue;
    const scored = scoreCandidate(query, candidate);
    if (!scored) continue;
    const key = normalizeRoot(candidate.root);
    if (!key) continue;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        root: candidate.root,
        count: 0,
        lexicons: new Set(),
        bestScore: -Infinity,
        firstIndex: order++,
      });
    }
    const group = groups.get(key);
    group.count += 1;
    if (typeof candidate.lexiconName === "string" && candidate.lexiconName.trim()) {
      group.lexicons.add(candidate.lexiconName.trim());
    }
    if (scored.score > group.bestScore) group.bestScore = scored.score;
  }
  const ranked = [...groups.values()].map((g) => {
    const evidence = 1.5 * Math.min(g.lexicons.size, 3) + 0.5 * Math.min(g.count, 5);
    return {
      key: g.key,
      root: g.root,
      score: Number((g.bestScore + evidence).toFixed(6)),
      count: g.count,
      lexiconCount: g.lexicons.size,
      firstIndex: g.firstIndex,
    };
  });
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      b.count - a.count ||
      b.lexiconCount - a.lexiconCount ||
      compareCodePoints(a.key, b.key) ||
      compareCodePoints(a.root, b.root) ||
      a.firstIndex - b.firstIndex,
  );
  return ranked;
}

export function pickTopRoot(candidates, query) {
  const ranked = rankRoots(candidates, query);
  return ranked.length ? ranked[0].root : "";
}
