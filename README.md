# Siwar Explorer

A small Cloudflare Worker that lets the Itqan team explore the [Siwar](https://siwar.ksaa.gov.sa) Arabic lexicon API and judge its data (roots, senses, synonyms, Quranic coverage) before building on it.

- `public/index.html` - Postman-style API explorer. The endpoint list is built from Siwar's live OpenAPI spec, so nothing is hardcoded.
- `public/demo.html` - seven idea demos on live data: word card, verse coverage, root family, lexicon comparison, lexicon scorecard, interactive verse reader, root constellation graph.
- `public/theme.css` - shared styling that follows the itqan.dev design tokens (brand greens, Readex Pro, radii, shadows).
- `benchmark/` - `node benchmark/run.mjs` compares Siwar roots with Quran morphology roots (`gold-roots.json`); the latest run is in `benchmark/REPORT.md`.
- `worker/index.js` - a same-origin proxy to Siwar. Siwar sends no CORS headers, so browsers cannot call it directly.

**Live demo:** https://siwar-explorer.itqan.dev/demo#3 (opens the lexicon comparison tab; `#0` to `#6` select the seven demo tabs). It is open, no login needed.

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
browser --> Worker --apikey header--> siwar.ksaa.gov.sa
```

- Pages and `/api/*` are public: no login.
- There is no shared key: each user brings their own Siwar API key ([get one](https://siwar.ksaa.gov.sa/developers)). The pages keep it in the browser (if you tick "Remember") and send it with each request; the Worker forwards it to Siwar and does not store it.
- The proxy is not an open relay: GET only, fixed upstream host, path allowlist `/api/v1/external/{public,private}/...` plus `/api/spec`, no redirects followed, `Authorization` headers and cookies are never forwarded.
- Responses are capped at 1 MB (`x-truncated: 1`); send header `x-full: 1` to lift the cap. Upstream calls time out after 30 s.
- Rate limit (Workers rate-limiting binding): 300 requests/min per IP.

## Develop

Needs Node 20+.

```bash
npm install
npm test                      # node --test, mocks fetch, no network
npx wrangler dev
```

Open the printed URL and paste your key in the explorer. With a dummy key, Siwar answers 401, which is expected.

## Deploy

Nothing account-specific is committed. You do not need to deploy to contribute: `npm test` and `npx wrangler dev` run locally. To deploy your own copy, point wrangler at your Cloudflare account and deploy:

```bash
export CLOUDFLARE_ACCOUNT_ID=<your account id>   # in your shell only; never commit it
```

If your login has more than one account, this variable is what stops wrangler picking the wrong one. Change the `name` in `wrangler.jsonc` and the `namespace_id` values under `ratelimits` if they clash with something of yours, and delete the `routes` and `vars` entries: they claim `siwar-explorer.itqan.dev` and redirect `*.workers.dev` visitors there, which only works on the Itqan account. The Itqan team deploys the official copy with its own account id; the old `siwar-explorer.an-alshayea.workers.dev` address redirects to the custom domain.

```bash
npx wrangler deploy
```

Never commit a key or password.

## Things to know

- **No key, no data.** Without a key the API answers 401 and the demo page shows how to get one.
- `run_worker_first: true` in `wrangler.jsonc` is what lets static pages get the `*.workers.dev` redirect. Do not remove it.
- Siwar lexicon ids are `_id`, not `id`. Check field names in real responses before relying on them.
- `root` is a fuzzy search, not a lemmatizer, so "found" does not mean "correct root". On 53 Quranic words Siwar's most frequent root was right 66% of the time (89% had the right root somewhere in the hits), and the bogus root `ء ب ء` won for 18 unrelated words; see `benchmark/REPORT.md`.
- With a public-tier key all `private/*` endpoints return 400/403. Use a private-tier key to test them.
- Public `examples` returns 500 on Siwar's side (`Cannot read properties of undefined`), and public `conjugations` returned `[]` for every word we tried.
- Siwar's terms and rate limits have not been reviewed: no caching or redistribution of responses.

## Contributing

Get assigned to an issue before you start: see [CONTRIBUTING.md](CONTRIBUTING.md).

Backend changes (`worker/`) are test-first: add a failing test in `test/worker.test.js`, then the code. The frontend is plain HTML/JS with no build step and no framework; keep it that way unless there is a concrete need. Build DOM with `textContent`/`createElement`, never `innerHTML` with data.

## License

MIT, see [LICENSE](LICENSE).
