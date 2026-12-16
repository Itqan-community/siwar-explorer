# Contributing

**Get assigned before you start.** Two people should never be working on the same task.

1. Pick an unassigned issue from the [board](https://github.com/orgs/Itqan-community/projects/14).
2. Comment on it and wait until a maintainer assigns it to you. Do not start before that.
3. Open a pull request with `Closes #<number>` in the description. A check fails if the issue is not assigned to you.
4. If you can no longer work on it, say so on the issue so someone else can take it.

You can hold up to two open tasks at a time.

## Security-critical changes

Passing PRs that only touch `public/`, `README.md`, or data and docs files in `docs/`, `benchmark/` and `test/` can be merged after a quick review, and are then deployed. Everything else waits for a maintainer, including:

- `worker/` (holds the shared Siwar key)
- `.github/` (runs with repository access)
- `wrangler.jsonc`, `package.json`, `package-lock.json`
- test files, and any script outside `public/`
- symlinks, submodules, executable files, `_headers`, `_redirects`

A PR is also held if it:

- loads scripts, styles or other code from a new external site
- sends data anywhere except this site's `/api`
- reads or changes the visitor's saved API key (`localStorage`) in a new way
- renders data with `innerHTML`, `eval` or similar
- contains a key, token or password
- removes or weakens tests

Setup, tests and code conventions are in the [README](README.md#develop).
