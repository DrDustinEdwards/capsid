# Repo access

Capsid reaches mapped repositories through a dedicated GitHub App. The Worker mints a short-lived installation token (an RS256 JWT signed with Web Crypto, exchanged for an installation access token, cached in KV), so no long-lived token is stored. Repos resolve from the `namespaces` table.

A namespace can map to several repos, each with a label (for example `primary` and `legacy`). Every repo tool takes an optional `repo` parameter, a label or a mapped `owner/name`, defaulting to `primary`. An unmapped repo is rejected, so the namespace mapping is the authorization boundary.

- **Read**: `capsid_read_repo` (actions `tree`, `files` and `search`) and `capsid_inspect_repo` (actions `refs`, `settings`, `history`, `ci`, `site`, `search`, `bing`, `traffic` and `audit`: `site` is a live check of the namespace's site, `search` its Google Search Console data ([search-console.md](search-console.md)), `bing` its Bing Webmaster Tools data ([bing-webmaster.md](bing-webmaster.md)), `traffic` its Cloudflare 404s, 5xx, vitals and AI crawlers, and `audit` an SEO crawl)
- **Write**: `capsid_close_pr` (actions `merge`, `close`, `delete_branch`, `tag` and `release`)

Capsid does not write files, create branches, open or comment on pull requests, or start workflows. An agent pushes its branch and opens its pull request with its own credentials.

`capsid_close_pr` action `merge` (squash by default) or `close` ends a pull request. A merge takes the head sha you reviewed (`sha`) and is refused if the head moved. A merge also deletes the head branch when it is safe; a close leaves the branch in place. Both actions need `can_merge`, because both end work another person may be waiting on. `capsid_close_pr` action `delete_branch` refuses a branch with an open pull request; `force: true` lifts that refusal and so needs `can_merge` too. `capsid_close_pr` action `delete_branch` with `merged: true` (in place of `branch`) prunes the branches whose latest pull request merged and whose tip is the commit it merged from, so work pushed after a merge is kept: it previews by default and deletes only with `confirm: true`, at most 40 a call, and it never lifts a refusal.

The daily maintenance pass (`src/maintenance-branches.ts`) deletes branches with no call and no confirmation, in every mapped repo: a branch whose pull request merged from its tip, and a branch that was never merged once it has no open pull request, no commit for 14 days, and the pass first saw its tip 14 days ago or more (`APP_KV` key `maintenance:branch-seen`), so an old commit pushed today is not deleted. A branch with commits after its merge is never deleted, only listed. Each delete re-reads the tip first and writes a `maintenance-prune-branch` audit row with the sha and the command that puts the branch back, at most 25 a repo a run. The pass is on unless the `APP_KV` key `maintenance:prune-merged` is `off`; `maintenance:branch-keep` (a JSON object of namespace to branch names) names branches it never touches.

`capsid_close_pr` action `tag` tags a commit (`sha`, or the head of `ref`, or the default branch's head) with a version such as `v1.4.0`; action `release` also publishes its GitHub release, whose notes are the section of the repo's CHANGELOG that names the tag, read at the tagged commit (`changelog` names another file than `CHANGELOG.md`). A release whose CHANGELOG has no section for the tag is refused before anything is tagged, and a tag that exists is refused. Both need `can_merge`, because a tag or a release can start a deploy as a merge can (`src/github/releases.ts`).

## CI status and logs

`capsid_inspect_repo` action `ci` lists a repo's recent workflow runs, narrowed by `ref` (a branch or a head sha) or `run_id`. For the newest failed run it names the failing jobs and steps and returns the failing step's log.

With `run_id` it can also drill into any run, failed or not:

- `jobs: true` returns every job of the run's latest attempt with its steps, their conclusions and their start and end times. One page of at most 100 jobs is read; a run with more says so in `jobs_truncated`.
- `job` (a name or a numeric id) returns that one job and its steps.
- `job` with `step` (a name or a step number) also returns that step's log.

These return the run and its jobs in place of the run list. A step's log is cut the same way as the failed step's: by the step's start and end times, since every log line carries a timestamp and a step's name appears nowhere in its own output. It is capped at 64KB from its end. A step with no usable times (still running, or skipped) falls back to the end of the whole job log, and `log_region` says so.

A name two jobs or two steps share is refused with the ids or numbers that tell them apart. So are `step` without `job`, `job` or `jobs` without `run_id`, and `jobs` together with `job`.

**Who gets a log.** Run and job metadata is open to read-only keys. Every log, the failed-run tail and a step's log alike, is returned only to a caller with the write grant on the namespace (a namespace's driver, or the admin). A read-only caller gets a note that the log was withheld, and the log is never fetched.

**Redaction.** Every log text `capsid_inspect_repo` action `ci` returns, and every GitHub error body it echoes, passes through site-runtime `./redact` first. It replaces each secret-shaped value with `[REDACTED:<kind>]` and counts them in `log_redactions`: GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), Authorization header values and Bearer or Basic credentials, AWS access key ids, private key blocks (an unterminated block to the end of the text), JWTs, Slack tokens and webhook URLs, assignments to a secret-named key (`API_TOKEN=...`, `password: ...`, `"client_secret": "..."`, `?access_token=...`), and long random-looking runs just after a word such as secret, token, key or password. Redaction runs before the 64KB cut, so a cut cannot split a secret into a half no pattern matches. It errs toward over-redacting. GitHub masks only the secrets it was given, as `***`; this covers what a step printed by accident.

`capsid_read_repo` action `search` is a server-side tree walk (a recursive Git Trees listing, then bounded content scans), not GitHub's code search API, which returns empty results for private repositories under an App installation token. Use `path_prefix` to narrow large repos.

## Writes and the audit row

Every write to GitHub goes through `guardedWrite` (`src/tools/repo-guards.ts`); the rule and its audit behavior are in [auth.md](auth.md), "Repo mutations and the audit trail".
