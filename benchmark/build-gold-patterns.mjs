// Builds the local Qurani.ai reference snapshot used by run-patterns.mjs.
// The snapshot is NOT committed: Qurani.ai terms do not clearly grant redistribution
// rights for API annotations. Output defaults to benchmark/.local/gold-patterns.json.
//
// Usage: node benchmark/build-gold-patterns.mjs
// Optional env: QURANI_BASE_URL, MAQAM_CSV_URL, MAQAM_CSV_PATH, GOLD_PATTERNS_OUT,
//               GOLD_VERSES, QURANI_PACING_MS, QURANI_TIMEOUT_MS, QURANI_MAX_RETRIES
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_VERSES = ["1:1-7", "2:3", "2:255", "61:1-4", "94:5-8", "110:1-3", "112:1-4"];
export const DEFAULT_QURANI_BASE_URL = "https://api.qurani.ai";
export const MAQAM_COMMIT = "2e52c1354a901e998a311c94f43d14c99f467f6f";
export const DEFAULT_MAQAM_CSV_URL =
  `https://raw.githubusercontent.com/CAMeL-Lab/MAQAM-Quranic-Corpus/${MAQAM_COMMIT}/data/MAQAM%20Dataset.csv`;
export const JOINED_TOKEN_LOCATION = "61:2:1";
export const DEFAULT_QURANI_WORD_PATH = "/gw/qh/v1/morphology/word/{surah}:{ayah}:{position}";

// Documented MAQAM token counts for DEFAULT_VERSES. These counts were checked
// independently against Quran.com imla'i verse text (standard whitespace words,
// excluding standalone pause marks). 61:2 has 8 MAQAM tokens because the MAQAM
// token at 61:2:1 joins "يا أيها"; the standard text has 9 words. Counts for
// other selections must be supplied explicitly; they are never inferred from
// the CSV being validated.
export const EXPECTED_VERSE_WORD_COUNTS = Object.freeze({
  "1:1": 4,
  "1:2": 4,
  "1:3": 2,
  "1:4": 3,
  "1:5": 4,
  "1:6": 3,
  "1:7": 9,
  "2:3": 8,
  "2:255": 50,
  "61:1": 11,
  "61:2": 8,
  "61:3": 9,
  "61:4": 11,
  "94:5": 4,
  "94:6": 4,
  "94:7": 3,
  "94:8": 3,
  "110:1": 5,
  "110:2": 7,
  "110:3": 7,
  "112:1": 4,
  "112:2": 2,
  "112:3": 4,
  "112:4": 5,
});
export const EXPECTED_VERSE_WORD_COUNT_SOURCE =
  "Documented per-verse MAQAM token counts for DEFAULT_VERSES, independently checked against Quran.com imla'i verse text (standard whitespace words, excluding pause marks). 61:2 has 8 MAQAM tokens because 61:2:1 joins 'يا أيها'; the standard text has 9 words. Supplied documented per-verse counts are required for other selections.";

// Classify the actual reference endpoint. Alternate endpoints must never be
// presented as the official Qurani.ai API. Only the origin is exposed for
// non-official sources so URLs cannot leak credentials, paths, queries or fragments.
export function classifyReferenceSource(baseUrl = DEFAULT_QURANI_BASE_URL, { sourceKind = null } = {}) {
  let u;
  try {
    u = new URL(String(baseUrl));
  } catch {
    throw new Error("Invalid QURANI_BASE_URL");
  }
  const isOfficialUrl = u.href === new URL(DEFAULT_QURANI_BASE_URL).href;
  let kind;
  if (sourceKind !== null && sourceKind !== undefined && sourceKind !== "") {
    if (!["official", "custom", "mocked"].includes(sourceKind)) {
      throw new Error("QURANI_SOURCE_KIND must be official, custom, or mocked.");
    }
    kind = sourceKind;
    if (kind === "official" && !isOfficialUrl) {
      throw new Error("QURANI_SOURCE_KIND=official requires the default official Qurani.ai base URL.");
    }
  } else if (isOfficialUrl) {
    kind = "official";
  } else if (["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname)) {
    kind = "mocked";
  } else {
    kind = "custom";
  }
  const sourceUrl = kind === "official" ? `https://api.qurani.ai${DEFAULT_QURANI_WORD_PATH}` : `${u.protocol}//${u.host}`;
  if (kind === "official") {
    return {
      kind,
      official: true,
      requestBaseUrl: String(baseUrl).replace(/\/+$/, ""),
      reference_source: "Qurani.ai (Misraj AI) word-level morphology API, Sarf tags",
      source_url: sourceUrl,
      source_docs:
        "https://qurani.ai/en/docs/1-general-apis/morphology/Get_Word_Morphological_Analysis_v1_morphology_word__location__get",
      license: "Misraj Non-Commercial License (NCL)",
      license_url: "https://qurani.ai/en/terms",
      license_notes:
        "Local-only snapshot. Qurani.ai terms do not clearly grant redistribution rights for API annotations; do not commit this file.",
      attribution:
        "Morphology annotations: Qurani.ai / Misraj AI (https://qurani.ai). Data used for non-commercial research and benchmark purposes under the Misraj Non-Commercial License. This repository's MIT licence does not replace the data licence.",
    };
  }
  if (kind === "mocked") {
    return {
      kind,
      official: false,
      requestBaseUrl: String(baseUrl).replace(/\/+$/, ""),
      reference_source: "Mocked morphology endpoint (not official Qurani.ai API)",
      source_url: sourceUrl,
      source_docs: null,
      license: "Unverified for mocked source (not official Qurani.ai data)",
      license_url: null,
      license_notes:
        "Local-only mocked/test data. Not official Qurani.ai annotations; do not attribute to Qurani.ai / Misraj AI.",
      attribution:
        "Reference annotations came from a mocked test endpoint. They are test data and are not official Qurani.ai annotations.",
    };
  }
  return {
    kind,
    official: false,
    requestBaseUrl: String(baseUrl).replace(/\/+$/, ""),
    reference_source: "Custom morphology endpoint (not official Qurani.ai API)",
    source_url: sourceUrl,
    source_docs: null,
    license: "Unverified for custom source (not verified as Qurani.ai / Misraj NCL data)",
    license_url: null,
    license_notes:
      "Local-only snapshot from a custom endpoint. Licence and redistribution rights were not verified; do not attribute these annotations to Qurani.ai / Misraj AI.",
    attribution:
      "Reference annotations came from an operator-configured custom endpoint, not the official Qurani.ai API. Attribution and licence are unverified.",
  };
}

// Alignment normalization is separate from pattern normalization. It removes
// Uthmani recitation marks for comparison only, and never edits stored words.
export function alignmentKey(value, { daggerAlef = "alif" } = {}) {
  if (typeof value !== "string") return "";
  let s = value.normalize("NFC").trim();
  if (!s) return "";
  s = s.replace(/[\u0640\u200B-\u200D\uFEFF]/g, "");
  s = s.replace(/\u0670/g, daggerAlef === "remove" ? "" : "ا");
  // Uthmani hamza above/below is written on a tatweel; map it to a hamza seat
  // before general combining-mark removal.
  s = s.replace(/[\u0654\u0655]/g, "ئ");
  s = s.replace(/[\u06E5\u06E6]/g, "");
  s = s.replace(/\p{M}/gu, "");
  s = s.replace(/ءا/g, "ا");
  s = s.replace(/[أإآٱء]/g, "ا");
  s = s.replace(/ؤ/g, "و").replace(/ئ/g, "ي").replace(/ى/g, "ي");
  s = s.replace(/ا+/g, "ا");
  return s.replace(/\s+/g, " ").trim();
}

// Explicit legitimate Uthmani/imla'i orthographic pairs that need more than
// mark removal and dagger-alef handling. Keys use alignmentKey with dagger
// alef removed on the Uthmani side.
export const ORTHOGRAPHIC_VARIANTS = [
  {
    queryKey: "الصلاة",
    uthmaniKey: "الصلوة",
    rule: "rasm_waw_for_alif",
    reason: "Uthmani rasm writes waw where imla'i writes alif (الصلاة).",
  },
];

export function classifyAlignment(queryWord, uthmaniWord) {
  if (typeof queryWord !== "string" || !queryWord.trim()) return { ok: false, reason: "missing MAQAM query word" };
  if (typeof uthmaniWord !== "string" || !uthmaniWord.trim()) return { ok: false, reason: "missing reference Uthmani word" };
  const query = alignmentKey(queryWord);
  const withDaggerAlef = alignmentKey(uthmaniWord);
  if (query === withDaggerAlef) return { ok: true, kind: "normalized" };
  const withoutDaggerAlef = alignmentKey(uthmaniWord, { daggerAlef: "remove" });
  if (query === withoutDaggerAlef) {
    return {
      ok: true,
      kind: "orthographic",
      rule: "dagger_alef_absent",
      reason: "Uthmani dagger alef is not represented in the imla'i query word.",
    };
  }
  const variant = ORTHOGRAPHIC_VARIANTS.find((v) => v.queryKey === query && v.uthmaniKey === withoutDaggerAlef);
  if (variant) return { ok: true, kind: "orthographic", rule: variant.rule, reason: variant.reason };
  return { ok: false, reason: `alignment mismatch: query key "${query}" vs Uthmani keys "${withDaggerAlef}" / "${withoutDaggerAlef}"` };
}

function validateCountMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected word counts must be an object mapping verse to a positive integer.");
  }
  const out = {};
  for (const [verse, count] of Object.entries(value)) {
    if (!/^\d+:\d+$/.test(verse) || !Number.isInteger(count) || count < 1) {
      throw new Error(`Invalid expected word count entry: ${verse}=${count}`);
    }
    out[verse] = count;
  }
  return out;
}

export function parseExpectedCounts(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "object" && !Array.isArray(value)) return validateCountMap(value);
  const text = String(value).trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return validateCountMap(parsed);
  } catch {
    // Fall through to the verse=count list format.
  }
  const out = {};
  for (const part of text.split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d+:\d+)=(\d+)$/.exec(part);
    if (!m) throw new Error(`Invalid expected count entry: ${part}`);
    const count = Number(m[2]);
    if (!Number.isInteger(count) || count < 1) throw new Error(`Invalid expected word count entry: ${part}`);
    out[m[1]] = count;
  }
  if (!Object.keys(out).length) throw new Error("GOLD_EXPECTED_COUNTS must contain at least one verse=count entry");
  return out;
}

export function resolveExpectedCounts(verseSpecs = DEFAULT_VERSES, expectedCounts = null) {
  const wanted = parseVerseSpecs(verseSpecs);
  const supplied = expectedCounts instanceof Map ? Object.fromEntries(expectedCounts) : validateCountMap(expectedCounts || {});
  const resolved = new Map();
  const missing = [];
  for (const verse of wanted) {
    const value = Object.prototype.hasOwnProperty.call(supplied, verse)
      ? supplied[verse]
      : EXPECTED_VERSE_WORD_COUNTS[verse];
    if (!Number.isInteger(value) || value < 1) missing.push(verse);
    else resolved.set(verse, value);
  }
  if (missing.length) {
    throw new Error(
      `Missing expected word count for verse(s): ${missing.sort().join(", ")}; supply documented per-verse counts with GOLD_EXPECTED_COUNTS.`,
    );
  }
  return resolved;
}

export function validateLocationCoverage(rows, verseSpecs = DEFAULT_VERSES, { expectedCounts = null } = {}) {
  const errors = [];
  const wanted = parseVerseSpecs(verseSpecs);
  const expected = resolveExpectedCounts(verseSpecs, expectedCounts);
  const byVerse = new Map();
  const seen = new Map();
  for (const row of rows) {
    const verse = `${row.surah}:${row.ayah}`;
    if (!wanted.has(verse)) errors.push(`Unexpected verse location: ${row.loc}`);
    if (seen.has(row.loc)) errors.push(`Duplicate reference location: ${row.loc}`);
    else seen.set(row.loc, row);
    if (!byVerse.has(verse)) byVerse.set(verse, []);
    byVerse.get(verse).push(row.word_position);
  }
  for (const verse of [...wanted].sort((a, b) => {
    const [as, aa] = a.split(":").map(Number);
    const [bs, ba] = b.split(":").map(Number);
    return as - bs || aa - ba;
  })) {
    const positions = byVerse.get(verse);
    const count = expected.get(verse);
    if (!positions || positions.length === 0) {
      errors.push(`Missing MAQAM locations for verse: ${verse} (expected ${count})`);
      continue;
    }
    const sorted = [...positions].sort((a, b) => a - b);
    for (let p = 1; p <= count; p++) {
      if (!sorted.includes(p)) errors.push(`Missing MAQAM location: ${verse}:${p}`);
    }
    for (const p of sorted) {
      if (!Number.isInteger(p) || p < 1 || p > count) {
        errors.push(`Unexpected MAQAM location: ${verse}:${p} (expected positions 1-${count})`);
      }
    }
  }
  if (errors.length) throw new Error(`Reference location validation failed: ${[...new Set(errors)].join("; ")}`);
  return { checked: rows.length, verses: wanted.size };
}

export function validateAlignment(sourceWords) {
  const errors = [];
  const seen = new Set();
  const orthographic = [];
  for (const w of sourceWords) {
    const loc = w?.loc ?? w?.id;
    if (!w || typeof loc !== "string") {
      errors.push("missing reference location");
      continue;
    }
    if (seen.has(loc)) errors.push(`Duplicate reference location: ${loc}`);
    seen.add(loc);
    const result = classifyAlignment(w.word, w.source_word_uthmani);
    if (!result.ok) {
      errors.push(`Misaligned reference word at ${loc}: ${result.reason}`);
    } else if (result.kind === "orthographic") {
      orthographic.push({
        id: loc,
        word: w.word,
        word_uthmani: w.source_word_uthmani,
        rule: result.rule,
        reason: result.reason,
      });
    }
  }
  if (errors.length) throw new Error(`Reference alignment validation failed: ${errors.join("; ")}`);
  return {
    checked: sourceWords.length,
    missing_locations: 0,
    duplicate_locations: 0,
    misaligned_locations: 0,
    orthographic_exceptions: orthographic,
  };
}

export function buildAlignmentMetadata(sourceWords, { droppedJoinedToken = 0 } = {}) {
  const alignment = validateAlignment(sourceWords);
  return {
    method:
      "Every MAQAM imla'i query word is checked against the reference-source Uthmani word at the same location after alignment normalization. Only documented Uthmani/imla'i orthographic differences are accepted; all other differences fail the build.",
    ...alignment,
    segmentation_exceptions: droppedJoinedToken > 0
      ? [{
          id: JOINED_TOKEN_LOCATION,
          dropped: droppedJoinedToken,
          reason: "MAQAM imla'i token joins two words and cannot be queried as one word; dropped before querying.",
        }]
      : [],
  };
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (c !== "\r") field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function parseVerseSpecs(specs) {
  if (!Array.isArray(specs) || specs.length === 0) {
    throw new Error("Empty verse selection: provide at least one verse spec");
  }
  const set = new Set();
  for (const spec of specs) {
    const m = /^(\d+):(\d+)(?:-(\d+))?$/.exec(spec);
    if (!m) throw new Error(`Invalid verse spec: ${spec}`);
    const surah = Number(m[1]);
    const from = Number(m[2]);
    const to = Number(m[3] ?? m[2]);
    if (!Number.isInteger(surah) || surah < 1 || !Number.isInteger(from) || from < 1 || !Number.isInteger(to)) {
      throw new Error(`Invalid verse spec: ${spec}`);
    }
    if (to < from) throw new Error(`Invalid verse spec: ${spec}`);
    for (let a = from; a <= to; a++) set.add(`${surah}:${a}`);
  }
  if (!set.size) throw new Error("Empty verse selection: provide at least one verse spec");
  return set;
}

export function selectVerseRows(csvText, verseSpecs = DEFAULT_VERSES) {
  const rows = parseCsv(csvText);
  if (!rows.length) throw new Error("Empty CSV");
  const header = rows[0];
  const col = (name) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`CSV column missing: ${name}`);
    return i;
  };
  const iSurah = col("surah_index");
  const iAyah = col("verse_index");
  const iWord = col("word_index");
  const iText = col("tanzil_imlaay");
  const wanted = parseVerseSpecs(verseSpecs);
  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.length < header.length) continue;
    const surah = Number(row[iSurah]);
    const ayah = Number(row[iAyah]);
    if (!wanted.has(`${surah}:${ayah}`)) continue;
    const pos = Number(row[iWord]);
    out.push({
      loc: `${surah}:${ayah}:${pos}`,
      surah,
      ayah,
      word_position: pos,
      word: row[iText],
    });
  }
  return out;
}

const isVerb = (tags) => tags.some((t) => t.category === "Afal" && t.code === "فع");
const isNominal = (tags) => tags.some((t) => t.category === "Asma" && t.code === "سم");
const explicitPatterns = (tags) =>
  tags
    .filter((t) => t.category === "Sarf" && typeof t.meaning === "string" && t.meaning.startsWith("وزن الكلمة:"))
    .map((t) => ({ code: t.code, meaning: t.meaning, pattern: t.meaning.slice("وزن الكلمة:".length).trim() }));
const verbFormTags = (tags) => tags.filter((t) => t.category === "Sarf" && /^ف\d+$/.test(t.code));

export function verbPatternFromTag(tag) {
  const m = /^باب (فَعَل|فَعِل|فَعُل)/.exec(tag.meaning || "");
  if (m) return `${m[1]}\u064E`;
  return String(tag.meaning || "")
    .replace(/ \(.*$/, "")
    .split("-")[0]
    .trim();
}

function rootOf(tags) {
  const found = tags.filter((t) => t.category === "Root" && t.code !== "خص" && t.code !== "أص").map((t) => t.code);
  return found[0] || null;
}

export function deriveReferenceEntry(sourceWord) {
  const { loc, surah, ayah, word_position, word, source_word_uthmani, tags } = sourceWord;
  const verb = isVerb(tags);
  const nominal = isNominal(tags);
  const explicit = explicitPatterns(tags);
  let patterns = [];
  let usedTags = [];
  let derivation = "none";
  if (verb) {
    const vt = verbFormTags(tags);
    patterns = [...new Set(vt.map(verbPatternFromTag).filter(Boolean))];
    usedTags = vt.map((t) => ({ code: t.code, meaning: t.meaning }));
    if (patterns.length) derivation = "verb-form-tag";
  } else if (explicit.length) {
    patterns = [...new Set(explicit.map((x) => x.pattern).filter(Boolean))];
    usedTags = explicit.map((t) => ({ code: t.code, meaning: t.meaning }));
    derivation = "explicit-pattern";
  }
  return {
    id: loc,
    surah,
    ayah: `${surah}:${ayah}`,
    ayah_number: ayah,
    word_position,
    word,
    source_word_uthmani: source_word_uthmani ?? null,
    root: rootOf(tags),
    grammatical_class: verb ? "verb" : nominal ? "nominal" : "other",
    reference_derivation: derivation,
    reference_patterns: patterns,
    reference_tags: usedTags,
  };
}

export function buildGoldDataset(
  sourceWords,
  {
    retrieved,
    droppedJoinedToken = 0,
    verses = DEFAULT_VERSES,
    sourceBaseUrl = DEFAULT_QURANI_BASE_URL,
    sourceKind = null,
    csvSource = "unspecified",
    expectedCounts = null,
    resolvedExpectedCounts = null,
  } = {},
) {
  const source = classifyReferenceSource(sourceBaseUrl, { sourceKind });
  const alignment = buildAlignmentMetadata(sourceWords, { droppedJoinedToken });
  const suppliedCounts =
    expectedCounts instanceof Map ? Object.fromEntries(expectedCounts) : validateCountMap(expectedCounts || {});
  const resolvedMap =
    resolvedExpectedCounts instanceof Map
      ? resolvedExpectedCounts
      : resolvedExpectedCounts && typeof resolvedExpectedCounts === "object"
        ? new Map(Object.entries(validateCountMap(resolvedExpectedCounts)))
        : resolveExpectedCounts(verses, expectedCounts);
  const expectedVerseWordCounts = {};
  const expectedVerseWordCountSources = {};
  for (const verse of parseVerseSpecs(verses)) {
    const value = resolvedMap.get(verse);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`Resolved expected word count missing for verse: ${verse}`);
    }
    expectedVerseWordCounts[verse] = value;
    if (Object.prototype.hasOwnProperty.call(suppliedCounts, verse)) {
      const documented = EXPECTED_VERSE_WORD_COUNTS[verse];
      expectedVerseWordCountSources[verse] =
        Number.isInteger(documented) && documented !== value ? "override" : "supplied";
    } else {
      expectedVerseWordCountSources[verse] = "documented_default";
    }
  }
  const entries = sourceWords.map(deriveReferenceEntry);
  const counts = {
    total: entries.length,
    verb_pattern: entries.filter((e) => e.reference_derivation === "verb-form-tag").length,
    explicit_pattern: entries.filter((e) => e.reference_derivation === "explicit-pattern").length,
    ambiguous: entries.filter((e) => e.reference_patterns.length > 1).length,
    none: entries.filter((e) => e.reference_patterns.length === 0).length,
    dropped_joined_token: droppedJoinedToken,
  };
  return {
    meta: {
      title: "Quran word patterns for Siwar `public/pattern` agreement benchmark",
      source_kind: source.kind,
      official_reference: source.official,
      reference_source: source.reference_source,
      source_url: source.source_url,
      source_docs: source.source_docs,
      license: source.license,
      license_url: source.license_url,
      license_notes: source.license_notes,
      attribution: source.attribution,
      expected_verse_word_counts: expectedVerseWordCounts,
      expected_verse_word_count_sources: expectedVerseWordCountSources,
      expected_verse_word_count_source: EXPECTED_VERSE_WORD_COUNT_SOURCE,
      retrieved: retrieved || new Date().toISOString().slice(0, 10),
      verses,
      maqam_commit: csvSource === "pinned" ? MAQAM_COMMIT : null,
      word_text_source: csvSource === "pinned"
        ? "MAQAM Dataset © 2026 New York University Abu Dhabi (CC BY 4.0, https://github.com/CAMeL-Lab/MAQAM-Quranic-Corpus, https://aclanthology.org/2026.arabicnlp-main.11/), selected imla'i words and locations. Tanzil text © Tanzil Project (CC BY 3.0, https://tanzil.net)."
        : `MAQAM-format input (${csvSource}), origin and licence unverified.`,
      derivation_rules: {
        nominal: "If a Sarf tag starts with 'وزن الكلمة:' use its value verbatim as the reference pattern.",
        verb: "Use the Sarf verb-form tag (فN). If it starts with 'باب فَعَل/فَعِل/فَعُل' derive the canonical form I pattern فَعَلَ/فَعِلَ/فَعُلَ; otherwise take the pattern before ' (' and before '-', e.g. أَفْعَلَ, فَعَّلَ, اسْتَفْعَلَ.",
        no_pattern:
          "Entries with no explicit pattern tag and not a verb have reference_patterns=[] and are outside the agreement denominator (particles, pronouns, proper names).",
        ambiguous: "If several distinct patterns qualify, all are kept in reference_patterns; a match with any of them counts as agreement.",
      },
      alignment,
      notes: [
        "One token (61:2:1, Uthmani 'يَٰٓأَيُّهَا' / imla'i 'يا أيها') was dropped because its orthographic token joins two words and cannot be queried as one word.",
        "Source tags and source word forms are kept verbatim; no reference value was edited to improve agreement.",
        "Alignment is verified at every location. Missing, duplicate or misaligned locations fail the build; accepted orthographic exceptions are recorded in meta.alignment.",
        "This file is generated locally and is gitignored because redistribution rights for the source annotations are not explicitly granted.",
      ],
    },
    counts,
    entries,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseRetryAfter(value, now) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(value);
  if (!Number.isNaN(at)) return Math.max(0, at - now());
  return null;
}

const isTransientHttpStatus = (status) => status === 429 || status === 500 || status === 502 || status === 503 || status === 504;

async function fetchText(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).origin}`);
  return res.text();
}

// Fetch one morphology record. Permanent HTTP failures (400, 401, 403, 404,
// 422, and other non-transient 4xx/5xx) stop immediately. Only network errors,
// timeouts, HTTP 429, and transient 5xx responses are retried with a bound.
export async function fetchQuraniWord(
  loc,
  {
    baseUrl = DEFAULT_QURANI_BASE_URL,
    timeoutMs = 30_000,
    maxRetries = 2,
    retryBaseMs = 500,
    maxRetryWaitMs = 30_000,
    fetchImpl = globalThis.fetch,
    sleepImpl = sleep,
    now = Date.now,
  } = {},
) {
  const url = `${baseUrl.replace(/\/+$/, "")}${DEFAULT_QURANI_WORD_PATH.replace("{surah}:{ayah}:{position}", loc)}`;
  let lastError = "request failed";
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let res;
    try {
      res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const timeout = err?.name === "TimeoutError" || err?.name === "AbortError";
      lastError = timeout ? "timeout" : err?.message || "network_error";
      if (attempt < maxRetries) {
        await sleepImpl(Math.min(maxRetryWaitMs, retryBaseMs * 2 ** attempt));
        continue;
      }
      throw new Error(`Reference source ${loc}: ${lastError}`);
    }
    const status = res.status;
    if (isTransientHttpStatus(status)) {
      lastError = `HTTP ${status}`;
      if (attempt < maxRetries) {
        const retryAfter = parseRetryAfter(res.headers?.get?.("retry-after"), now);
        const wait = retryAfter === null ? retryBaseMs * 2 ** attempt : retryAfter;
        await sleepImpl(Math.min(maxRetryWaitMs, Math.max(0, wait)));
        continue;
      }
      throw new Error(`Reference source ${loc}: ${lastError}`);
    }
    if (!res.ok) throw new Error(`Reference source ${loc}: HTTP ${status}`);
    let j;
    try {
      j = await res.json();
    } catch (err) {
      const syntax = err instanceof SyntaxError || err?.name === "SyntaxError";
      if (syntax) throw new Error(`Reference source ${loc}: invalid JSON response`);
      const timeout = err?.name === "TimeoutError" || err?.name === "AbortError";
      lastError = timeout ? "timeout" : err?.message || "network_error";
      if (attempt < maxRetries) {
        await sleepImpl(Math.min(maxRetryWaitMs, retryBaseMs * 2 ** attempt));
        continue;
      }
      throw new Error(`Reference source ${loc}: ${lastError}`);
    }
    const tags = j?.data?.morphology?.all_tags;
    const text = j?.data?.word?.text;
    if (!Array.isArray(tags) || typeof text !== "string" || !text.trim()) {
      throw new Error(`Reference source ${loc}: unexpected morphology response`);
    }
    return { text, tags: tags.map((t) => ({ category: t.category, code: t.code, meaning: t.meaning })) };
  }
  throw new Error(`Reference source ${loc}: ${lastError}`);
}

async function main() {
  const num = (name, fallback) => {
    const v = process.env[name];
    if (v === undefined || v === "") return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
    return n;
  };
  const verses = process.env.GOLD_VERSES
    ? process.env.GOLD_VERSES.split(",").map((s) => s.trim()).filter(Boolean)
    : DEFAULT_VERSES;
  if (!verses.length) throw new Error("GOLD_VERSES must contain at least one verse spec");
  // Validate selection and expected counts before any network request or output write.
  const expectedCounts = parseExpectedCounts(process.env.GOLD_EXPECTED_COUNTS || null);
  const resolvedExpectedCounts = resolveExpectedCounts(verses, expectedCounts);
  const baseUrl = process.env.QURANI_BASE_URL || DEFAULT_QURANI_BASE_URL;
  const sourceKind = process.env.QURANI_SOURCE_KIND || null;
  const source = classifyReferenceSource(baseUrl, { sourceKind });
  const csvPath = process.env.MAQAM_CSV_PATH || null;
  const csvText = csvPath
    ? readFileSync(csvPath, "utf8")
    : await fetchText(process.env.MAQAM_CSV_URL || DEFAULT_MAQAM_CSV_URL, 120_000);
  const allWords = selectVerseRows(csvText, verses);
  validateLocationCoverage(allWords, verses, { expectedCounts });
  const words = allWords.filter((w) => w.loc !== JOINED_TOKEN_LOCATION);
  const dropped = allWords.length - words.length;
  const timeoutMs = num("QURANI_TIMEOUT_MS", 30_000);
  const maxRetries = num("QURANI_MAX_RETRIES", 2);
  const pacingMs = num("QURANI_PACING_MS", 150);
  const sourceWords = [];
  for (let i = 0; i < words.length; i++) {
    if (i > 0 && pacingMs > 0) await sleep(pacingMs);
    const w = words[i];
    const q = await fetchQuraniWord(w.loc, {
      baseUrl: source.requestBaseUrl,
      timeoutMs,
      maxRetries,
    });
    sourceWords.push({ ...w, source_word_uthmani: q.text, tags: q.tags });
  }
  const dataset = buildGoldDataset(sourceWords, {
    droppedJoinedToken: dropped,
    verses,
    sourceBaseUrl: baseUrl,
    sourceKind,
    csvSource: csvPath ? "custom file" : process.env.MAQAM_CSV_URL ? "custom URL" : "pinned",
    expectedCounts,
    resolvedExpectedCounts,
  });
  const outPath = process.env.GOLD_PATTERNS_OUT || fileURLToPath(new URL("./.local/gold-patterns.json", import.meta.url));
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(dataset, null, 2) + "\n");
  console.log(`Wrote ${outPath}`);
  console.log(dataset.counts);
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  main().catch((err) => {
    console.error(err?.message || "Reference build failed");
    process.exitCode = 1;
  });
}
