// Compares Siwar's fuzzy `root` endpoint with Quran morphology roots (gold-roots.json).
// Usage: SIWAR_KEY=... node benchmark/run.mjs   (writes benchmark/REPORT.md)
import { readFileSync, writeFileSync } from "node:fs";

const key = process.env.SIWAR_KEY;
if (!key) throw new Error("Set SIWAR_KEY");
const gold = JSON.parse(readFileSync(new URL("./gold-roots.json", import.meta.url)));

// Roots are written with different hamza/alef forms ("اله" vs "أله" vs "ء ل ه"); compare on a folded form.
const fold = (s) => (s || "").replace(/\s+/g, "").replace(/[أإآء]/g, "ا").replace(/ؤ/g, "و").replace(/ئ/g, "ي").replace(/ى/g, "ي");

const distinct = [...new Map(gold.words.map((w) => [w.text + "|" + (w.root || ""), w])).values()];
const rows = [];
for (const w of distinct) {
  const r = await fetch(`https://siwar.ksaa.gov.sa/api/v1/external/public/root?query=${encodeURIComponent(w.text)}`, { headers: { apikey: key } });
  if (!r.ok) throw new Error(`${w.text}: ${r.status}`);
  const hits = await r.json();
  const count = new Map();
  for (const h of hits) count.set(fold(h.root), (count.get(fold(h.root)) || 0) + 1);
  const ranked = [...count].sort((a, b) => b[1] - a[1]);
  const top = ranked[0]?.[0] || "";
  const g = fold(w.root);
  rows.push({ ...w, hits: hits.length, top, topShown: hits.find((h) => fold(h.root) === top)?.root || "", inAny: !!g && count.has(g), exact: !!g && top === g });
  await new Promise((res) => setTimeout(res, 300));
}

const withRoot = rows.filter((r) => r.root), noRoot = rows.filter((r) => !r.root);
const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : "n/a");
const exact = withRoot.filter((r) => r.exact).length, any = withRoot.filter((r) => r.inAny).length, none = withRoot.filter((r) => !r.hits).length;
const spurious = noRoot.filter((r) => r.hits).length;

// A root that wins for many unrelated words is a sign the endpoint matches on something other than the root.
const wrong = new Map();
for (const r of rows) if (r.top && !r.exact) wrong.set(r.topShown, (wrong.get(r.topShown) || 0) + 1);
const attractors = [...wrong].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([root, n]) => `\`${root}\` (${n} words)`).join(", ");

const md = `# Siwar \`root\` vs Quran morphology roots

Gold roots: ${gold.source}. Verses: ${gold.verses.join(", ")}. ${distinct.length} distinct (word, root) pairs, queried with diacritics removed. Roots are compared after folding hamza and alef forms and removing spaces.

## Summary

| Measure | Result |
|---|---|
| Words that have a root | ${withRoot.length} |
| Siwar's most frequent root is the correct root | ${exact} (${pct(exact, withRoot.length)}) |
| Correct root appears somewhere in Siwar's hits | ${any} (${pct(any, withRoot.length)}) |
| Siwar returned no hits at all | ${none} (${pct(none, withRoot.length)}) |
| Words with no root (particles, pronouns) where Siwar still returned roots | ${spurious} of ${noRoot.length} |

"Most frequent root" is a simple majority over the fuzzy hits and is not something Siwar documents. A consumer would need a rule like this to pick one root.

Most common wrong top roots across all ${rows.length} words: ${attractors}. When one root wins for many unrelated words (including particles that have no root), the endpoint is matching on something other than the word's root.

## Per word

| Word | Gold root | Siwar top root | Hits | Top is correct | Correct root in hits |
|---|---|---|---|---|---|
${rows.map((r) => `| ${r.text} | ${r.root || "-"} | ${r.topShown || "-"} | ${r.hits} | ${r.root ? (r.exact ? "yes" : "no") : "n/a"} | ${r.root ? (r.inAny ? "yes" : "no") : "n/a"} |`).join("\n")}
`;
writeFileSync(new URL("./REPORT.md", import.meta.url), md);
console.log(md.split("## Per word")[0]);
