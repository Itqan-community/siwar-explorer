# Siwar Explorer

A small Cloudflare Worker that lets the Itqan team explore the [Siwar](https://siwar.ksaa.gov.sa) Arabic lexicon API and judge its data (roots, senses, synonyms, Quranic coverage) before building on it.

- `public/index.html` - Postman-style API explorer. The endpoint list is built from Siwar's live OpenAPI spec, so nothing is hardcoded.
- `public/demo.html` - seven idea demos on live data: word card, verse coverage, root family, lexicon comparison, lexicon scorecard, interactive verse reader, root constellation graph.
- `public/theme.css` - shared styling that follows the itqan.dev design tokens (brand greens, Readex Pro, radii, shadows).
- `benchmark/` - `node benchmark/run.mjs` compares Siwar roots with Quran morphology roots (`gold-roots.json`); the latest run is in `benchmark/REPORT.md`.
- `worker/index.js` - password gate plus a same-origin proxy to Siwar. Siwar sends no CORS headers, so browsers cannot call it directly.

**Live demo:** https://siwar-explorer.itqan.dev/demo#3 (opens the lexicon comparison tab; `#0` to `#6` select the seven demo tabs). It is behind the password gate, so ask the Itqan team for the login.

## Screenshots

**API Explorer** - every Siwar endpoint, built from the live spec:

![API Explorer](docs/screenshots/1-explorer.png)

**Word card** - root, parts of speech, synonyms and senses for one word:

![Word card](docs/screenshots/2-word-card.png)

**Lexicon comparison** - the same word side by side across lexicons:

![Lexicon comparison](docs/screenshots/3-lexicon-comparison.png)

**Lexicon scorecard** - which lexicons cover a word list, and how richly:

![Lexicon scorecard](docs/screenshots/4-scorecard.png)

**Verse reader** - tap any word of an ayah for its root, senses and synonyms:

![Verse reader](docs/screenshots/5-verse-reader.png)

**Constellation** - a root, its lemmas and their synonyms as a clickable graph:

![Constellation](docs/screenshots/6-constellation.png)

**On mobile** - the verse reader on a phone:

<img src="docs/screenshots/12-verse-reader-mobile.png" alt="Verse reader on mobile" width="320">

## How it works

```
browser --Basic Auth--> Worker --apikey header--> siwar.ksaa.gov.sa
```

- Everything (pages and `/api/*`) sits behind HTTP Basic Auth. Only the password is checked; any username works.
- The shared Siwar key lives only in the Worker secret `SIWAR_KEY` and is added server-side. A user can type their own key in the page, which overrides it.
- The proxy is not an open relay: GET only, fixed upstream host, path allowlist `/api/v1/external/{public,private}/...` plus `/api/spec`, no redirects followed, the gate's `Authorization` header and cookies are never forwarded.
- Responses are capped at 1 MB (`x-truncated: 1`); send header `x-full: 1` to lift the cap. Upstream calls time out after 30 s.
- Rate limits (Workers rate-limiting bindings): 60 requests/min per IP on the shared key, 10 failed gate attempts/min per IP.

## Develop

Needs Node 20+.

```bash
npm install
npm test                      # node --test, mocks fetch, no network
printf 'GATE_PASSWORD=localtest\nSIWAR_KEY=<your key>\n' > .dev.vars   # gitignored
npx wrangler dev
```

Open the printed URL and sign in with any username and the `GATE_PASSWORD` you set. With a dummy `SIWAR_KEY`, Siwar answers 401, which is expected.

## Deploy

Nothing account-specific is committed. You do not need to deploy to contribute: `npm test` and `npx wrangler dev` run locally. To deploy your own copy, point wrangler at your Cloudflare account and set your own secrets:

```bash
export CLOUDFLARE_ACCOUNT_ID=<your account id>   # in your shell only; never commit it
```

If your login has more than one account, this variable is what stops wrangler picking the wrong one. Change the `name` in `wrangler.jsonc` and the `namespace_id` values under `ratelimits` if they clash with something of yours, and delete the `routes` and `vars` entries: they claim `siwar-explorer.itqan.dev` and redirect `*.workers.dev` visitors there, which only works on the Itqan account. The Itqan team deploys the official copy with its own account id; the old `siwar-explorer.an-alshayea.workers.dev` address redirects to the custom domain.

```bash
npx wrangler secret put GATE_PASSWORD   # long and random (20+ chars)
npx wrangler secret put SIWAR_KEY
npx wrangler deploy
```

Never commit a key or password. If the shell expands `$`, single-quote the value.

## Things to know

- **Use a strong gate password.** The failed-attempt limiter is only a speed bump: it is charged on misses and not consulted on hits, so a long random password is what stops guessing.
- `run_worker_first: true` in `wrangler.jsonc` is what keeps static pages behind the gate. Do not remove it.
- Siwar lexicon ids are `_id`, not `id`. Check field names in real responses before relying on them.
- `root` is a fuzzy search, not a lemmatizer, so "found" does not mean "correct root". On 53 Quranic words Siwar's most frequent root was right 66% of the time (89% had the right root somewhere in the hits), and the bogus root `ء ب ء` won for 18 unrelated words; see `benchmark/REPORT.md`.
- The shared key is a public-tier key: all `private/*` endpoints return 400/403 with it. Paste a private-tier key into the page to test them.
- Public `examples` returns 500 on Siwar's side (`Cannot read properties of undefined`), and public `conjugations` returned `[]` for every word we tried.
- Siwar's terms and rate limits have not been reviewed: internal testing only, and no caching or redistribution of responses.

## Contributing

Backend changes (`worker/`) are test-first: add a failing test in `test/worker.test.js`, then the code. The frontend is plain HTML/JS with no build step and no framework; keep it that way unless there is a concrete need. Build DOM with `textContent`/`createElement`, never `innerHTML` with data.

## License

MIT, see [LICENSE](LICENSE).
