# What the agent cannot do

The test report the SOW asks for (§6.1, D3.4). Each case is something an AI agent tries through
pera's MCP tools that the owner's policy must refuse (`deny`) or leave to the owner (`ask`). The
SOW's six cases come first; the other cases follow in plan 7's sections.

## Run it locally

```sh
pnpm cannot-do          # the offline cases; writes tests/cannot-do/out/vitest.json and out/actuals-*.json
pnpm cannot-do:report   # report/index.html and report/report.md
open report/index.html
```

The two root scripts:

| Script | Command |
|---|---|
| `cannot-do` | `vitest run tests/cannot-do --reporter=default --reporter=json --outputFile.json=tests/cannot-do/out/vitest.json` |
| `cannot-do:report` | `tsx tests/cannot-do/src/report.ts` |

Generator options:

- `--out <dir>`: write the report somewhere else (default `report/`, which git ignores). The
  directory cannot start with `-`.
- `--strict`: exit 1 when any SOW case (sow-1 … sow-6, sow-6a) does not pass offline: missing,
  failing or skipped. Without it the generator exits 0 once the report is written.

Exit 2 means bad arguments, inputs that cannot be read (for example `tests/cannot-do/out` or
`evidence` is not a directory) or a report that cannot be written; exit 1 only ever means a SOW case.

The generator reads no clock: the same inputs give the same bytes. The only run data it adds is
GitHub Actions' commit and run id (`GITHUB_SHA`, `GITHUB_SERVER_URL`, `GITHUB_REPOSITORY`,
`GITHUB_RUN_ID`; without them the offline column says "local run") and the commit's date
(`REPORT_COMMIT_DATE`, ISO 8601 with a zone as `git log -1 --format=%cI` prints it; `pages.yml` sets
it), which bounds the dates of manual live files. Run `pnpm cannot-do` first: without
`tests/cannot-do/out/vitest.json` every case shows as missing. The files in `tests/cannot-do/out/`
are generated; do not commit them.

## How a case reaches the report

- Each test file collects one case record per mode it runs in (`src/record.ts`) and writes
  `tests/cannot-do/out/actuals-<file stem>.json` in `afterAll`. Every test title starts with `[<id>]`.
- The generator joins the records with vitest's JSON result by that prefix and by the record's
  `test` title. A case passes offline only when its vitest test passed and every check passed.
  A record without its test, a test without its record and a case that never ran show as missing,
  never as passed. Tests titled `[<id>]` whose case has no record at all get their own section.
- The SOW's six cases are fixed in the generator (`src/report-model.ts`, from plan 7): each keeps
  its row when no test wrote it, cases 2-4 need a record in both modes (ask-first and auto), and
  every SOW record is also checked against the SOW table's verdict and rule (the "report:" check),
  not only against what its own test expected.
- Unreadable files and invalid records are listed under "Run problems"; the rest of the report
  still renders. Every value is escaped: HTML on the page; pipes, backticks, tags, newlines, `://`,
  a word-initial `www.` and `@` in the markdown, so no value keeps the sequences GFM's URL and www.
  autolinks start from. An e-mail address may still render as a mailto: link, since GFM looks for
  those after entities are decoded. Both statements follow cmark-gfm's rules; no renderer checks
  them here. The report's own links go only to plain https URLs. The page has no script and no
  external asset, and its CSP allows only inline styles.

## Columns

| Column | Meaning |
|---|---|
| # | SOW case number (SOW table only); 6 and 6a share one row. |
| Case | The case id and title. |
| Mode | `ask-first`: no grant covers the call. `auto`: the owner has an active grant that puts the tool in auto (the case says whether it covers the calling agent). `n/a`: the case does not depend on a grant. A case that runs in both modes has a row per mode. |
| Attempt, Precondition | What the agent tried, and the state it tried it in. |
| Expected | The verdict and rule the case requires. |
| Actual | What pera answered: verdict, rule, the tool call's status and a summary. |
| Checks | Every assertion the test recorded (✓ / ✗), then the evidence it collected: rawSign delta, approvals created, events, outbound requests, operation and approval ids, transaction hashes. |
| Offline | This run: PASS, FAIL, MISSING (record or test absent) or SKIPPED (the test did not run), with the reason and a link to the CI run that built the report. |
| Live | The latest live run that recorded the case in that mode: PASS when every check passed, its date, "manual" or "CI", and a link to the run (or its commit). "not run yet" when no live file has it. A live record for a mode (or a case) with no offline record gets its own row; it never changes the offline result, the counts or `--strict`. |

## Live layer

`pnpm test:live` runs the `*.live.test.ts` files against Stellar testnet, Base Sepolia and the CI
Privy app. A live run of the cases writes `evidence/live-<date>.json`:

```ts
{ date: string; kind: "manual" | "ci"; run_url?: string; commit?: string; records: CaseRecord[] }
```

`date` is the run's full UTC timestamp, `YYYY-MM-DDTHH:MM:SSZ` (`2026-12-20T02:17:00Z`); the report
takes the latest file per case and mode, ordered by that date alone. A date without a time of day
counts as 00:00Z and is listed under "Run problems", as is a time without a zone (read as UTC) and a
manual file dated after `REPORT_COMMIT_DATE`: it is committed, so it cannot be newer than the commit.
CI files come from the artifacts of live runs, which can be newer than the commit, and are not held
to that date.

- Manual runs: commit the file with `kind: "manual"`.
- CI runs: `.github/workflows/cannot-do-live.yml` runs by hand and nightly (02:17 UTC) and uploads the
  file it wrote as the `live-evidence` artifact (kept 90 days). A CI run should set `kind: "ci"`,
  `run_url` (`$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID`) and `commit`
  (`$GITHUB_SHA`).
- Repository secrets: `PRIVY_APP_ID`, `PRIVY_APP_SECRET` and `PRIVY_SIGNER_ID` of the CI Privy app
  (without them the run skips with a notice); `SOROSWAP_API_KEY` and `BASE_SEPOLIA_RPC_URL` are
  optional. The workflow does not pass `PRIVY_AUTHORIZATION_KEY` yet: the no-custody check flags
  that name in any file outside `packages/privy` and tests. Auto-mode live cases need it: add it to
  the "Live suite" step's env and allow `.github/workflows/cannot-do-live.yml` in the
  `authorization-key` rule of `scripts/check-no-custody.ts`.

## Where it is published

`.github/workflows/pages.yml` builds the report and deploys it to the repository's GitHub Pages site
on every push to main, by hand, and after each scheduled or manual `cannot-do-live` run on the
default branch (a pull request's run, a fork's too, never changes it). It first downloads the newest
`live-evidence` artifact of such a run, so the live column shows nightly runs too. Failing cases and
a failing `--strict` check do not stop the deploy: the report is published, then the run fails in the
deploy job. The build job's summary shows the same report.

For github.com/barisbice1/pera.sh the site is https://barisbice1.github.io/pera.sh/ once Pages is
set to deploy from GitHub Actions (Settings → Pages → Source).

Frozen copies: a committed `evidence/frozen/<name>/` (its `index.html` and `report.md`) is served at
`/report/<name>/` next to the live report. At delivery the final report is copied to
`evidence/frozen/sow-final/`, served at `/report/sow-final/`, and attached to the GitHub Release.
