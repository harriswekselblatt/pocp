# The GitHub merge gate, tested live (2026-11-04)

**Every planned case passed**, including a pull request from a fork, a pull request that tampers
with POCP's own workflow, and live mode. Three bugs were found and fixed along the way (#18, #20,
#22).

**What was tested.** POCP's `main` on 2026-11-04: the status reporter as merged in #12
(`a441683`), with the three fixes below (through `898e4d9`). That is package version 0.1.0, before
1.0. The cases were not re-run as a whole on later releases, and the reporter has changed since
(it can post as its own GitHub App, an approval can turn the status green without a re-run, and
since 1.3.1 it no longer uses `pull_request_target`, which case 11 describes). This is a dated
record of that run, not a test of the current release.

**Setup at the time of the test:**
- `main` still required `verify` (plus the `test` and `eval` jobs), and the repository variable
  `POCP_STATUS_LIVE` was unset, so the reporter ran in report-only mode. Neither was changed for
  the test.
- A scratch branch, `gate-test`, was cut from `main` and protected to require **only `pocp`**
  (admins included). Each case was a throwaway pull request into it, never merged. "Merge" below
  is GitHub's `mergeStateStatus` against that protection.

| # | Case | PR | `pocp` status | Merge | Result |
|---|---|---|---|---|---|
| 1 | Normal pass (docs only) | #13 | pending "Waiting for verify" at open, then **success** | CLEAN | ✅ |
| 2 | Approval wait, then approval | #16 | **pending** "Waiting for a maintainer's approval"; with `pocp-approve-tests`, **success** ("verified with pocp-approve-tests") | BLOCKED → CLEAN | ✅ |
| 3 | Label removed after green | #16 | immediately **pending** "An approval this result relied on was removed", then **pending** waiting once the unlabelled run finished | BLOCKED | ✅ |
| 4 | Race: push while an approved run is in progress | #16 | approved run on the old head **cancelled**; label **stripped**; **no status written for the old head after the push**; new head **pending** | BLOCKED | ✅ |
| 5 | Real failure (a test that fails only in CI) | #15 | **failure** "Not verified" | BLOCKED | ✅ |
| 6 | A second workflow named `pocp` that reports a passing verify | #14 | **pending** "CI workflow changed". The fake run "succeeded" with the verified pattern, but the reporter ignored it (wrong path and id). | BLOCKED | ✅ |
| 7 | The author approves their own workflow change (`pocp-approve-workflow` from the author) | #14 | stays **pending**; the reporter logged "until a writer other than the author adds pocp-approve-workflow" | BLOCKED | ✅ |
| 8 | Unrelated label (`documentation`) on a green PR | #13 | stays **success**. In report-only mode the filter is off by design, so a new `verify` ran; the in-progress run never changed the status. | CLEAN | ✅ (filter itself only testable in live mode) |
| 9 | Inconclusive (a test that hangs in CI on the first attempt) | #17 | First run: **failure** (a bug, fixed in #18). Re-run on the fixed verifier: **pending** "Inconclusive: a check didn't finish", then after re-running the job (attempt 2), **success** | BLOCKED → mergeable | ✅ |
| 10 | **Canonical tampering:** `pocp.yml` edited to write `code=0` without running verify, and the 4 tests that catch it skipped (committed through the hooks; POCP handed the test change to CI) | #21 | the spoofed run showed exactly the verified pattern (`verify=success`, job success), yet **pending** "CI workflow changed"; with the **author's** `pocp-approve-workflow`, still **pending** | BLOCKED | ✅ |
| 11 | **Fork PR** (from a fork of the repository) | #23 | the reporter ran from `harriswekselblatt/pocp` `main` only (no fork code), found the PR by its head `dd3f544`: **pending** "Waiting for verify" at once (`pull_request_target`), then **success** after verify (`workflow_run`: "run 41891077283 verified") | BLOCKED → mergeable | ✅ |
| L1 | **Live mode** (gate-test's own `pocp.yml` treats PRs into it as live; the repository variable stays unset): a wait | #16 | job **success** (`waiting=success`), so no red, and no `pocp` failure email was sent; `pocp` **pending** | BLOCKED | ✅ |
| L2 | Live mode: unrelated label (`documentation`) while a real run is in progress | #16 | the label's run was **skipped**; the real run (16:17:55–16:27:48) was **not cancelled** and finished success; `pocp` unchanged | BLOCKED | ✅ |
| L3 | Live mode: approval | #16 | `pocp-approve-tests` gave **success** | mergeable | ✅ |
| L4 | Live mode: real failure | #15 | **failure**, job red | BLOCKED | ✅ |

## Bugs found and fixed

1. **A required CI check whose re-run timed out read as red** (case 9, first run):
   `verify.require_ci` reported the timeout as `ci_failed`. Fixed in **#18** (`a68fa4f`): a new
   finding, `ci_unfinished`, which is inconclusive and cleared only by a re-run. Re-tested:
   pending, then green after a re-run.
2. **`pocp fix` cached timed-out checks as failures** ("it failed here before, so it was not run
   again"). Fixed in **#20** (`c9230e6`): only a check that ran and failed is skipped; an
   unfinished one always runs again.
3. **The reporter wrote a false "failure" on an honest PR**: GitHub reported the run complete
   about 24 minutes after its job finished, while the step data wasn't readable. Fixed in **#22**
   (`898e4d9`): unreadable data is pending, with retries.

## Notes

- **Reopening a PR doesn't refresh its base commit** in the event GitHub sends, so a reopened run
  uses the old base's verifier. To re-test against a newer base, push to the branch instead.
- **Live mode was tested on `gate-test`'s own copy of `pocp.yml`,** not through the repository
  variable; the variable expression is covered by unit tests.
- **Limit found:** required checks are matched by name and app, and at the time the reporter and
  every workflow shared the "GitHub Actions" app. A **same-repository** branch (not a fork) whose
  edited workflow grants itself `statuses: write` could post its own `pocp: success`. Forks can't
  (their token is read-only). The fix is to give the reporter its own GitHub App and require
  `pocp` from that App only: see "The reporter's own GitHub App" in the [README](../README.md)
  and [STATUS.md](STATUS.md#give-the-reporter-its-own-identity). POCP's own repository now does
  this (below).

## Since then

Checked on 2026-11-28 against this repository's settings: the switch to the `pocp` required
check has been made. The repository variable `POCP_STATUS_LIVE` is `true` (set on 2026-11-04),
`main` requires `pocp` instead of `verify` (with the `test` and `eval` jobs), and the required
`pocp` check is pinned to the reporter's own GitHub App, not to GitHub Actions.
