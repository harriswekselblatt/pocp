# POCP reference

The details behind [the README](../README.md): rules, obligations, how proof is tied to code, CI, signed proofs, upgrading, agents, misses and measuring. The protocol itself is in [SPEC.md](../SPEC.md).

## Rules

`.proof/rules.json` says when a change needs a packet and which checks it must include:

```json
{
  "pocp": 1,
  "triggers": {
    "broad_files": 10,
    "cross_area": { "areas": 4, "min_files": 8 },
    "globs": [
      { "glob": "src/auth/**", "require_packet": true },
      { "glob": "docs/**", "require_packet": false }
    ]
  },
  "requirements": [
    { "id": "billing-tests", "glob": "src/billing/**",
      "obligation": { "kind": "test", "run": "node --test test/billing.test.js" } }
  ]
}
```

- A change needs a packet when it touches a protected glob, touches a file a requirement guards, changes 10+ files, or changes 8+ files across 4+ folders.
- Docs, tests, lockfiles and images don't count toward those sizes (`count_exempt`), nor do globs with `require_packet: false`. Run `pocp history` on your repository to see how often the defaults would ask for a packet, and tune them from there.
- **Globs:** `**` crosses folders; `*` and `?` stay within one folder. A path with no wildcard matches only that exact file, so write `src/auth/**` for a folder (`rules check` warns about this). Braces (`{js,ts}`), `[ ]` classes and a leading `./` aren't supported and are rejected as errors; list patterns separately with `"globs": [...]`.
- **Unknown keys:** POCP ignores a key it doesn't know in `.proof/rules.json` or `.proof/config.json`, so a misspelling turns a setting off. `rules check`, `doctor`, the gate and verify (on the commit that changes the file) warn about each one and suggest the key you probably meant. A warning changes nothing that passes or blocks. Start a key with `$` to keep it as a comment (`"$why": "..."`).
- When a packet opens, the requirements matching its files are added to it automatically. Nobody can remove them.
- Changing `.proof/rules.json`, `.proof/config.json` or `.proof/allowed_signers` is itself a change that needs a packet, so weakening the rules is never silent.
- **Test guard:** modifying an existing test or the test setup (runner config, `.npmrc`, the test settings in `package.json` / `pyproject.toml` / `setup.cfg`, and any file a runner config or a required check's command points to, such as a setup file) needs a packet, and `pocp prove` checks mechanically that nothing was weakened. (1) The old versions of the changed tests are run against the new code: if they run to the end and fail, and pass on the base, behavior changed; if they don't finish (a timeout, a signal, a spawn error), the result is inconclusive, not a behavior change. (2) In deep mode (`guard.mutants` above 0: the built-in default of 10, and what `pocp init --deep` writes), a seeded sample of small bugs is planted in the source those tests guard, starting with lines the change touched: every bug the old tests catch, the new tests must catch too. Only a check that runs to the end and fails catches a bug: a timeout (as under load), a kill or a command that can't start says nothing. A mutant run's first time limit is 5× the check's measured time on the new code (at least 30 s, never above the check's own `timeout_ms`), not the 10-minute default, and a guard runs at most 2 checks at once by default. A *mutant* run that doesn't finish is retried once; a timed-out one gets 2× its limit, never above the check's own; run again alone, it gets the 5× limit. A bug the old tests didn't finish on also runs against the new tests: if they catch it, it is no gap. A bug still in doubt after that (up to 3 per check) is run again *alone*, after every other run has ended, on the side in doubt: a run that finishes then counts, so a busy machine no longer sends a change to a person. If it still doesn't finish, the check can't pass (it is inconclusive and needs a person, or a re-run that finishes): a real hang hangs alone too. A bug that looks lost (the old tests caught it, the new ones didn't) is run again alone on both sides (up to 3 per check): only a loss seen again is `detection-dropped`; one that doesn't repeat is unresolved and held (`inconclusive`), never passed. Baseline runs (the checks on the new code, the old tests on the new code, the base) aren't retried: one that doesn't finish blocks as `inconclusive`, including when the old tests time out on the new code but pass on the base (a timeout says nothing about behavior); on an overloaded machine, re-run with `--force`. Worst case, every sampled mutant hangs every check: per mutant, each check's time limit plus the capped retry on the old side and the limit once more on the new side, divided across the parallel jobs, then up to 3 bugs settled one at a time at the cap. With the defaults (10 mutants, a 10-minute limit, one check that takes a minute, 2 jobs) that's about 115 minutes of wall time before the result is `inconclusive` (about 50 for a 27-second suite). In fast mode (`guard.mutants: 0`, what a plain `pocp init` writes), (2) is replaced by a review: every guarded change is `needs-review` and goes to a person, including lines added to existing tests and new test files, since without planted bugs nothing shows the tests still catch what they caught. The review names what changed and flags added lines matching the risky patterns listed in [HOW-IT-WORKS.md](HOW-IT-WORKS.md#the-test-check-fast-and-deep) (SPEC §6.2). A config without `guard.mutants` keeps the built-in 10, so upgrading never turns deep mode off. To switch an existing project to fast mode, set `guard.mutants: 0` in `.proof/config.json`; that is a policy change a maintainer approves (`pocp-approve-policy`). A pass is recorded as a proof; no sign-off is needed. New test files are guarded too: they run with the old ones and can change their outcome, so in deep mode the new suite (with them) must still catch every sampled bug, and in fast mode they go to a person. Renaming or moving tests between files passes, in deep mode, when the required check finds the tests by itself (`npm test`, `node --test test/`, `pytest tests/`). When a rule's `run` names the test file (`node test/math.test.js`), an honest rename is blocked: the rule has to change with it (a policy change a maintainer approves), and the base's command, which CI judges by, no longer finds the file, so the test guard can't pass either (`--accept-test-change` and the policy label get it through). Point rule commands at a test directory or the test runner rather than at single files. Only when the check fails does the packet need `pocp attest`, which is weaker and labelled as such. By default (`guard.tests: block`), CI fails a test change unless the check passes when `verify --rerun` runs it again, or a maintainer passes `--accept-test-change` (meant for intended behavior changes). `attest` mode accepts the sign-off instead, which the author can give themselves. In block mode the author never signs off: `pocp fix` records that the failed check is handed to CI (a *deferral*, not an approval), so the commit can go ahead and the maintainer's label decides. The check never runs twice for the same code: its new-code baseline reuses the packet's own passing proof, results are cached locally by everything that decides them, and in CI it reuses the job's re-runs and `ci-run` results for the same commit. The gate also shows removed assertions and added `.skip`/`.only`. For a pull request, `verify base..head --rerun` also runs the check once on the whole pull request as one change (old tests from the merge base, new code from the head, merges included), so dropping an assertion in one commit and adding the bug it caught in the next, or doing either inside a merge commit, fails the same way as doing both in one commit. That check's mutant sample uses a seed derived from `guard.seed`, the merge base and the head: different from the one `prove` used locally, the same on every re-run of that verify, and printed with the result. Defaults recognise the common test layouts and harness files of JavaScript/TypeScript, Python, Ruby, Go, Rust, Java/Kotlin, C# and PHP; `pocp init` writes test folders it finds declared elsewhere to `guard.extra_test_globs`; add your own with `guard.extra_runner_globs` / `guard.extra_test_globs` (a Makefile target, a custom script). Files the tests import (assertion helpers, fixtures), followed transitively, and data files a test or helper names by path in a string (`readFileSync(new URL('../data/golden.json', import.meta.url))`, `open('data/expected.csv')`; not Markdown or other prose), count as test setup unless they are the code the required checks guard (a change to such a data file passes on its own, in both modes, when the old data with the old tests passes on the new code; it goes to a person only when they fail), and the `#[cfg(test)]` items of a Rust file are its test part (SPEC §6.2 has the limits).

## Obligations

| Kind | Example | Passes when |
|---|---|---|
| `test` | `--test "npm test"` | exit 0 |
| `command` | `--command "npm run lint" --expect "0 problems"` | exit 0 and output matches |
| `probe` | `--probe "curl -fsS localhost:3000/health" --target localhost` | exit 0 |
| `manual` | `--manual "Invoice PDF checked by eye"` | someone runs `pocp attest … --by <who>` |

Modifiers after any obligation: `--timeout <ms>`, `--input <glob>` (files the check reads, checked for consistency), `--cwd <folder>` (run it in a subfolder).

POCP doesn't discover or understand your test framework: a check is any command you declare. `npm test`, `cargo test`, `pytest`, `go test ./...`, `make check` all work the same way. See [docs/QUICKSTART.md](QUICKSTART.md) for a walkthrough on a non-JavaScript repo.

A packet with no obligations never passes.

### Faster test edits: `changed_test_command`

When a pull request edits existing tests, the test guard runs the **old** versions of the edited tests on the new code. By default that's the rule's whole check, `run`, so a one-line test edit costs a full run of your suite (two, when the old tests fail). A rule's test check can say how to run specific test files instead:

```json
{ "id": "tests", "globs": ["src/**", "test/**"],
  "obligation": { "kind": "test", "run": "npm test",
                  "changed_test_command": ["node", "--test", "{tests}"] } }
```

It's an argument array, not a shell string: `"{tests}"` is one element, replaced by the edited test files, each its own argument. Examples: `["npx", "jest", "{tests}"]`, `["npx", "vitest", "run", "{tests}"]`, `["pytest", "{tests}"]`, `["bundle", "exec", "rspec", "{tests}"]`.

In fast mode (`guard.mutants: 0`), the guard uses it only when:

- every guarded change is an existing test file that was modified (a test file added, deleted or renamed in the same change, or any test setup, means the whole check);
- no edited file is named in another test file or in runner config (`package.json`, `jest.config.js`, `pytest.ini` and the like), where it may be setup; if POCP can't finish that scan, it assumes it is;
- every check involved comes from a rule (in CI, the base branch's rules) and has a `changed_test_command`.

It runs the **base versions** of the edited files, never the pull request's, on the new code:

- **They pass** (the command exited 0, and the runner's summary shows at least one test passed and none failed): the old-tests check passes, without running the whole check.
- **They fail** (the runner reports failing tests): the guard runs the same files on the base code. If they pass there, behavior changed, and the change goes to a person. This path can only escalate to review; it never passes a change.
- **Anything else** (a timeout, a crash, no tests run, all skipped, a summary POCP doesn't recognize, or the files failing on the base too): the whole check runs and decides as before.

Supported summaries: node `--test`, Jest, Vitest, pytest, RSpec, Mocha. The guard's result records which ran (`old_tests.scope`, `old_tests.changed_tests`).

Each element is passed to the program as one argument, quoted; the command itself is policy and trusted as written, like `run`.

Adding or changing `changed_test_command` changes the rule, so it needs `pocp-approve-policy` once. Deep mode doesn't use it yet.

## How proof is tied to code

- **Subject hash:** SHA-256 of the staged file list (`mode sha path`), `.proof/` excluded. The same value is computed from the commit later, so CI can compare.
- **Obligation digest:** hash of the check's command, `expect`, inputs and timeout.
- **Policy digest:** hash of the requirements that apply to the packet. The gate re-derives requirements from the current rules every time; it never trusts the packet's own list.

**Run modes**

- `clean` (default): refuses to run if tracked files differ from what's staged (including files hidden from `git diff` by `assume-unchanged` or `skip-worktree`), and checks again after the run. A formatter that rewrites files voids the proof. Untracked files outside the packet's `touches` and `inputs`, and git-ignored files, are not checked.
- `snapshot` (`--mode snapshot`): exports the staged files to a read-only temp folder, links `node_modules` (configurable), runs there, and hashes the export before and after. Lets you keep unrelated unstaged work, and works in sparse checkouts. Root ignores the read-only bit; the before/after hash still catches edits.

Proofs are not hermetic. A check can read the network, environment variables and installed packages. Runner details (Node version, platform, lockfile hash) are recorded so results can be interpreted, and `verify --rerun` in CI gives an independent result.

Raw output never goes in the packet file, which gets committed. It's written to `.proof/runs/` (git-ignored); the packet keeps only hashes. `verify` writes its logs to a private temporary folder instead, and keeps it (saying where) only when a check it re-ran failed. Never track files in `.proof/runs/` or put links in `.proof/`: POCP refuses to work there and prints the `git rm -r --cached` that fixes it.

## CI

POCP adds to CI; it doesn't duplicate it.

```bash
pocp verify origin/main..HEAD --require-coverage --rerun     # re-runs every required check itself
```

- **Judged by the base branch's rules.** A pull request can't delete a requirement, raise a threshold, or add its own signing key and pass. Every loosening is named, and fails unless a maintainer approves (`--accept-policy-change`). Stricter rules apply immediately.
- **Re-runs.** `--rerun` runs every check once per pull request, at the head, not once per commit, each in a fresh copy of the commit with no `.git` (so one check can't change another's files, and none can reach the repository's git config). It also runs the checks the rules require for the pull request's net change, and the `verify.require_ci` commands no packet check covered. `--rerun-unsigned` skips proofs signed by someone in `.proof/allowed_signers`. The re-runs and the test guard run side by side, each check still in its own fresh copy, at most `--jobs <n>` at once (default: CPU cores minus one, at most 4); a check both of them need on the same code runs once.
- **The whole pull request is judged, not just each commit.** Besides each commit, verify judges the net change from where the branch started to its head, merges included, so splitting a test change from the bug across commits, or hiding it in a merge, doesn't change the verdict. The test guard runs per commit that changed tests, and once on the net change; in block mode a net test change fails without `--rerun`/`--rerun-unsigned`, since no proof made on one commit can stand in for a check of the whole pull request.
- **Git state is watched.** While verify runs, its git calls ignore global and system config, `core.fsmonitor`, hooks, external diff and textconv drivers, replace refs and `GIT_DIR`-style environment variables. If the repository's git config, its included files, hooks, `info/attributes`, grafts, `shallow`, alternates, refs or object store change while verify runs, verify fails (new loose objects are accepted only when their content matches their id). Because global config is ignored, a filter such as Git LFS must be configured in the repository itself (`git lfs install --local`) for re-runs to see the real files.
- **Isolated checks (`--isolate`, the secure profile on Linux CI).** Each check verify runs, and the test guard's runs, run as a fresh unprivileged Linux user created for that one run, in a private copy of the snapshot, with its own `HOME` and `TMPDIR` and an allowlisted environment (no tokens). Before any of the pull request's code runs, verify makes `$HOME` and `RUNNER_TEMP` private and probes that a worker can't write the verifier, the repository, `.proof` or `.git`, can't read or write the step's files, and can't signal or inspect the job's processes. When a check ends or times out, every process of its user is killed and the user removed. `--install <command>` runs the dependency install the same way and seals the `snapshot.link` folders read-only for the checks. It needs Linux with passwordless sudo, `useradd`, `setpriv` and `prlimit` (GitHub's Ubuntu runners); if any part can't be set up, verify fails (exit 1) rather than run checks as its own user. Without `--isolate`, checks run as verify's user (the cooperative runner), and verify says so. See the threat model for what isolation does and doesn't cover.
- **Faster, trusting mode: CI results.** `pocp ci-run` wraps your existing test step (same exit code) and records the result against the commit's code and the exact command; with `--ci-results`, verify skips a check that has a passing record. That trusts everything that ran in the job before verify: the tests run as the same user and can write the file, so a new test file can append a passing result for any other check. Filtering by CI run id doesn't help (the tests can read it). A committed results file is refused, the latest record for a command decides, and records from another CI run are ignored. Use it only where you accept that trust; see the threat model.
- **Separate approvals.** Loosening the rules (`--accept-policy-change`), changing existing tests (`--accept-test-change`), a test change whose check didn't finish (`--accept-inconclusive`: a timeout or a kill isn't covered by a test approval) and accepting commits that have no packet (`--accept-uncovered`) are approved independently, e.g. with maintainer-only labels. `--accept-uncovered=<sha>` applies only the exceptions listed in `.proof/exceptions.json` (`{ "pocp": 1, "uncovered": [{ "commit": "<full sha>", "files": ["<exact path>"], "reason": "…", "reviewer": "…" }] }`); accepted gaps are reported as `uncovered_accepted` warnings marked UNPROVEN, and changing the list is a policy change. See docs/THREAT-MODEL.md, "Accepting missing proof". With `--label-freshness=github`, `pocp-approve-tests` and `pocp-approve-policy` stick to what was approved: a later head that is exactly the approved head plus base content keeps them (docs/STATUS.md, "Approvals stick to what was approved"). verify compares the two with git before any check runs and, with `--record-file=<path>` and isolated checks, writes what it found for the trusted reporter (`held tests <fingerprint>`, `approval <label> <verdict> <approved head>`); without isolation the file is removed. Only a review-only hold (the test guard's `needs-review`: the old tests still pass) carries over, and only it turns green without a new run; a behaviour change is approved on the head that shows it. Local approvals follow the same rule: `--accept-test-change=<sha>` and `--accept-policy-change=<sha>` given for the branch head also cover a later head that is exactly that head plus base content (a merge into the base with the same tree, a fast-forward, a merge that brings in base-only changes). For a test approval, verify checks after its checks that the hold is review-only and holds the same test files, and otherwise waits for an approval of the new head, saying what changed; a merge resolution that edits a file is never covered.
- **Fast when nothing needs running:** digest, coverage, policy and signature checks are git reads, typically well under a second per commit. The commit hooks cache each old tree's subject hash locally, so they stay fast as history grows (see [`bench/friction/`](../bench/friction/)).
- **Merges:** during a merge the gate judges only files that differ from both sides (conflict resolutions); files taken unchanged from the merged branch carry that branch's proofs. Verify doesn't check merge commits one by one (they carry no trailers), but what a merge adds is part of the pull request's net change: the test guard and `--require-coverage` judge it, and the head re-run runs on the head itself, merge or not. Merging main into a branch doesn't make main's changes the branch's: the net change starts at the merge base.
- **Fails closed:** a `rules.json` or `config.json` that doesn't parse or validate, in the commit or its base, fails verification.
- **Says what each check rests on:** every check is labelled `rerun`, `ci-result`, `signed:<who>`, `local`, `handed-to-ci` (not run at commit, and not yet re-run; see `ci.defer_heavy` below), or `attested:<who>` (see [the threat model](THREAT-MODEL.md)).
- **Readable:** on GitHub Actions it writes a results table to the job summary and error annotations on failing commits. The summary ends with one line, `Checked by POCP · how this works`, linking to [HOW-IT-WORKS.md](HOW-IT-WORKS.md).

### Hand heavy checks to CI (`ci.defer_heavy`)

Where GitHub CI re-runs every check and a required status blocks the merge, running the heavy checks on the developer's machine too only repeats what CI does. A repository can hand them to CI at commit instead:

```json
// .proof/config.json
{ "ci": { "defer_heavy": true, "required_checks": ["pocp"] } }
// .proof/rules.json: mark each heavy check
{ "id": "test-suite", "globs": ["src/**"], "defer": "ci",
  "obligation": { "kind": "test", "run": "npm test" } }
```

- **What runs where.** At commit, `pocp fix` (and `pocp prove`) runs the checks a rule doesn't mark `"defer": "ci"`, as before. A marked check is recorded in the packet as handed to CI (`deferrals`, `"to": "ci-run"`) instead of run. In block mode (`guard.tests`, the default), the test guard's check is handed to CI too: CI never takes a local guard result in block mode anyway. Rule checks, packet bookkeeping and the gate itself still run at commit.
- **A hand-off is never a proof.** It isn't counted in the trailer's `proven=` count; the trailer lists it separately (`proven=1/2 attested=0/0 handed-to-ci=o2`). The packet stays `open`, never `proven`. `verify` accepts it only while it re-runs that exact check itself (`--rerun` or `--rerun-unsigned`, once, at the pull request's head) and the run passes: a CI results file (`--ci-results`) or a signature can't stand in for it (`handoff_not_run`, which blocks whenever `unproven` does), and without a re-run it is `unproven`. Its evidence label is `handed-to-ci` until verify's run makes it `rerun`. A check that already ran on this code, passed or failed, is never handed off: a local failure still blocks the commit.
- **Judged by the base.** Which checks may be handed off comes from the committed policy and the change's own, combined strictly: both must have `ci.defer_heavy` on in GitHub CI mode, and both must mark the same check `"defer": "ci"` (when several rules require one check, all of them). Locally that is HEAD's policy and the staged one, so the commit that turns it on runs its own checks; in CI, the base branch's and each commit's, even when a loosening is approved. Turning `ci.defer_heavy` on, and marking a check `"defer": "ci"`, are policy loosenings: CI fails them without `pocp-approve-policy`.
- **Never in local mode.** `ci.defer_heavy` with `ci.mode: "local"` is an invalid config (the git hooks are the only gate there), and `pocp ci off` removes it. So is `ci.defer_heavy` with a `verify.fail_on` that leaves out `unproven`, `rerun_failed` or `test_change`: a handed-off check must block the merge when CI doesn't run it or it fails.
- **Needs a required status.** A handed-off check enforces nothing unless GitHub requires the status verify sets. `pocp doctor` reports a problem when `ci.required_checks` names neither `pocp` nor the verify job, or when branch protection doesn't require it.
- **To run everything here anyway:** `pocp fix --no-defer` (or `pocp prove --no-defer`, or `POCP_DEFER=off` in the environment).

A ready-made workflow is in [`examples/github/pocp.yml`](../examples/github/pocp.yml), and there's a composite action in [`action.yml`](../action.yml). The action runs the copy of POCP bundled at the action's own ref, so pinning `uses: harriswekselblatt/pocp@<commit>` pins the verifier.

## Choose what blocks a merge

Every repository decides for itself, in `.proof/config.json` (a policy file, so loosening it needs approval):

```json
{
  "verify": {
    "fail_on": ["missing_packet", "unproven", "failed_proof", "missing_required", "uncovered", "policy_loosened", "ci_config_changed"],
    "require_ci": ["make test"]
  },
  "ci": {
    "branch": "main",
    "required_checks": ["verify", "tests"],
    "require_pull_request": true,
    "enforce_admins": true,
    "require_up_to_date": true
  }
}
```

- **`verify.fail_on`**: which findings fail `verify`. Everything else is still reported, as a warning. The default is all of them; a repo adopting POCP gradually can start narrower. `invalid_policy` always fails.
- **`verify.require_ci`**: CI commands that must pass on the exact code being merged, either as a `pocp ci-run` result or as a re-run by `verify` itself. Any CI system can produce those results. With neither, verification fails.
- **`ci.required_checks`**: which CI checks must pass to merge. `pocp ci required` prints the plan; `pocp ci required --apply` adds them to GitHub branch protection, keeping every existing protection and never loosening one (it refuses an empty list). It has been run against the live API on POCP's own repository. `pocp ci required --check` (and `pocp doctor`) report every gap between the plan and what GitHub enforces. On other hosts, configure the same checks in their branch or merge-request settings. Dropping a required check, or turning off required pull requests or admin enforcement, is a policy loosening that needs approval.
- **`ci.reporter_app_id`** (a GitHub App id, unset by default): the app the reporter posts the `pocp` status as (docs/STATUS.md, "Give the reporter its own identity"). `pocp ci required --apply` requires `pocp` from that app only; `--check` and `pocp doctor` report a required `pocp` check that isn't pinned to it, or, when unset, one that any source or GitHub Actions (app 15368) can post, since any workflow a branch edits posts as GitHub Actions. Changing or removing it is a policy loosening.
- **`ci.pr_comment`** (`true` by default): whether the trusted reporter keeps one comment on each pull request that waits for an approval, explaining why (docs/STATUS.md, "Why it's waiting: one comment"). Read from the default branch. `false` turns it off; the `pocp` status still names the reason in a few words. Not a policy setting: turning it off loosens nothing.
- **`ci.mode`**: `"github"` (the default: CI checks every pull request) or `"local"` (no CI: the git hooks are the gate). `pocp init --local` sets it; `pocp ci off` disables POCP's workflows on GitHub and sets it, `pocp ci on` enables them and removes it. After turning off, `pocp ci off` looks at the repository's other active workflows and offers to disable the ones failing because GitHub Actions doesn't start their jobs for billing (below). Only `pocp doctor`, the wording of the gate's and verify's approval steps, `ci.defer_heavy` (refused in local mode) and `pocp ship` with its pre-push hook read it; verify checks the same things in either mode. `pocp ship` refuses only in local mode, and reads the mode from the settings committed where the commits being shipped start, not from the file on disk; leaving local mode is a settings change it holds for `pocp approve`. What local mode gives up: [QUICKSTART](QUICKSTART.md#no-ci-local-mode).
- **`ci.require_pull_request`, `ci.enforce_admins`, `ci.require_up_to_date`** (all on by default): every change goes through a pull request; admins can't merge past the required checks; and a pull request must include the latest base branch before it merges (GitHub's "require branches to be up to date"). The last one is what makes "the code being merged is the code that was verified" true: without it, a pull request verified against an older base merges into a newer one, and the combination was never checked. The cost: when the base moves, each open pull request needs "Update branch" and a fresh CI run before it can merge. Set any of them to `false` to opt out; doctor then reports it, and turning one off later is a policy loosening.
- **Merge queues are not supported yet.** GitHub's merge queue and Graphite's run CI on a temporary commit the queue builds, not on the pull request's head. POCP's workflow runs on pull request events and reports on the pull request's head, so a queue that requires `pocp` would wait for a result that never comes. Until POCP supports them, use "require branches to be up to date" instead.
- **CI definitions are protected.** Changing `.github/workflows/`, `.gitlab-ci.yml`, a `Jenkinsfile` and similar (`ci.files`) needs a packet and, in CI, the same approval as loosening the rules, since an edited workflow could switch POCP off. `ci.files` can protect any other path the same way, such as an evaluation's datasets, graders and results; verify reports those as "protected files changed". Setting `ci.files` replaces the default list, so include the defaults you want to keep (dropping one is reported as a loosening). `ci.files_except` (since 1.4) takes globs out of what `ci.files` protects, such as the READMEs in a protected folder (`"eval/**/README.md"`). It never exempts a CI definition (the default list, or any `action.yml`/`action.yaml`), adding an exemption is reported as a loosening, and a pull request is judged only by the exemptions its base already has.
- **Loosening includes narrowing.** Dropping a glob from a requirement (keeping its command), replacing the test guard's globs, lowering `area_depth`, or widening the environment checks see are loosenings too; until approved, the base's values stay in force.

Nothing here assumes GitHub Actions or a test matrix. [`examples/`](../examples/) has GitHub, GitLab and plain-shell versions.

**POCP never changes merge settings on its own.** Its job is to report proof status and fail its CI check according to the repository's policy. Changing the host's branch protection happens only when someone runs `pocp ci required --apply` explicitly; no other command, hook or the GitHub Action ever does. `pocp ci off` / `pocp ci on` only disable or enable POCP's own workflows, and only when run. The one exception is a workflow failing for billing, which `ci off` or `doctor` disables only after you say yes, or when you pass `--disable-billing-failed` (below). The hosting platform stays in charge of whether a red check blocks a merge.

**Verification vs. merge enforcement.** POCP verification works on any plan and any host: `pocp verify` runs in CI and fails its check on a bad change. Whether a failing check *blocks the merge button* is up to the hosting platform. On GitHub, branch protection needs a public repository or a paid plan for private ones. **On a free plan's private repository, POCP is advisory**: verify still runs and reports, but anyone with write access can merge unverified code, and `pocp doctor` says so. If `--apply` can't set protection, POCP says the branch is unchanged and lists the checks to require by hand; verification keeps working either way.

## Signed proofs

```json
{ "sign": { "key": "~/.ssh/id_ed25519", "principal": "you@example.com" } }
```

Proofs are signed with `ssh-keygen` (the same mechanism git uses for SSH commit signing; a `.pub` key signs through ssh-agent). Put trusted keys in `.proof/allowed_signers`. A signed proof says who ran the check and that the record hasn't been edited since; CI can trust it instead of re-running. Agent runs usually aren't signed, so CI re-runs those.

## Upgrading

```bash
pocp upgrade --dry-run     # what would change; changes nothing
pocp upgrade               # the latest release on npm
pocp upgrade --to 1.6.0    # a release you choose (no registry lookup)
```

`pocp upgrade` moves a repository to a newer release:

- **The dependency.** It installs `proof-of-change@<version>` with the repository's package manager (`packageManager` in `package.json`, else its lockfile: npm, pnpm, yarn or bun), in the field it was in (`devDependencies` or `dependencies`), keeping an exact pin exact. When the repository has no dependency on POCP and npm has a global install, it upgrades that (`npm install --global`): every repository on the machine that runs `pocp` from `PATH` gets it. A git, tarball or path dependency is reported, not converted.
- **The workflows.** Every step in `.github/workflows` that uses `harriswekselblatt/pocp` or `harriswekselblatt/pocp/status` at a release tag is re-pinned to the new tag, exactly as `pocp init --github --pocp-ref <tag>` writes it, so `pocp.yml` and `pocp-status.yml` keep one ref. Commit pins and branch pins are left alone, with the command to re-pin them: `--pocp-ref <commit>` re-pins every POCP step to that commit (a `# v1.2.3` comment after a commit pin is updated to the new release). Tags newer than the target are never moved back. When a re-pinned workflow differs from the new release's template, it says so: a re-pin doesn't bring template changes (`pocp init --github --force` does).
- **The hooks.** pocp's own git hooks are refreshed with the new release's `pocp hooks install`. Hooks run by the pre-commit framework are not: `pre-commit autoupdate --repo https://github.com/harriswekselblatt/pocp` moves their `rev`.
- **Not edited, only reported:** other CI systems' `proof-of-change@<version>` installs (`.gitlab-ci.yml`, `Jenkinsfile`, …), which pocp didn't write.

It installs first, so a failed install (offline, say) leaves everything else as it was, and it pins the version it actually installed. It refuses when tracked files other than the ones it writes have uncommitted changes, so the upgrade is a change of its own; an interrupted upgrade can be run again, and a run with nothing to do changes nothing. It only moves forward: an older `--to` is refused.

**The pull request needs approvals.** Re-pinned workflows are a CI change, so the pull request needs `pocp-approve-workflow` (from a maintainer who isn't its author, by default) and `pocp-approve-policy`. That is intended: an upgrade changes what judges your code. In local mode nothing in CI approves it: workflow files left on disk by `pocp ci off` are re-pinned too, so they stay current if you turn CI back on, but they don't run.

**From 1.4.0 or older**, which have no `upgrade`: install the new release yourself (`npm install --save-dev proof-of-change@1.6.0`, or `npm install -g proof-of-change@1.6.0`), then, on GitHub, `npx pocp init --github --force` to bring in this release's new workflow steps (the verdict, approval-record and prediction steps) and re-pin them. `--force` rewrites `pocp.yml`: put back your ▶ toolchain and `install:` lines, and add `--no-live` if you keep the `pocp` status off. The pull request needs `pocp-approve-policy` and `pocp-approve-workflow`. In local mode, installing is all. Later upgrades are `npx pocp upgrade`.

### Knowing a release is out

POCP doesn't check for updates in the background. The git hooks, the gate and the Claude Code plugin's hooks make no network calls. Instead:

- **`pocp doctor` compares the copies of POCP the repository uses**, from local files only: the local pocp (`node_modules`, else `pocp` on `PATH`, else the copy the hooks recorded), the lockfile, the release tag the workflows pin (not in local mode), the pre-commit `rev` and other CI files' pins. When they differ (after a teammate's upgrade, or when Dependabot bumped the workflows but not `package.json`), the hooks and CI can judge a commit differently, so it says so, with `pocp upgrade` as the fix (`npm install` when only `node_modules` is behind the lockfile). It can't tell that every copy is old.
- **`pocp upgrade --dry-run`** answers that: it asks the npm registry (`npm view proof-of-change version`). This, and the install itself, are the only times POCP contacts the registry, and only when you run the command; `--to <version>` skips the lookup. (`doctor` and `init --github` also call GitHub through `gh`; `doctor --offline` doesn't.)
- **Dependabot or Renovate**, if you want to be told: both update the `proof-of-change` dependency and the `uses: harriswekselblatt/pocp@v…` pins. They open separate pull requests per ecosystem unless grouped; `pocp doctor` notes the drift between them, and the workflow pull request needs the same approvals as above.

## Coding agents

Anything that can run a command can use POCP. Two useful places:

- **Before editing:** `pocp check-edit <file>` exits 1 if the file needs an open packet first.
- **Before committing:** `pocp fix --intent "<what the change does>"` takes every mechanical step a blocked commit needs (open or widen a packet, add required checks, prove the staged code, stage the packet) and says what is left and who must do it. `pocp gate --json` gives the same reasons as data: each block has `remedies` with what is wrong, why, and the next command.
- **When a person is needed** (a test change the mechanical check could not pass, a policy or CI loosening), `pocp fix` and verify print the one action, e.g. "a maintainer adds the `pocp-approve-tests` label to owner/repo#12 (or runs: pocp approve owner/repo#12)", and say plainly not to squash, force-push or use `--no-verify`. `pocp fix` never signs off for anyone.
- **Why a person is needed, in one sentence** (since 1.5): every approval hold has one plain reason, from one function (`src/hold.js`): the `why:` line of `pocp fix`, `pocp gate` and the pre-commit hook, `pocp approvals`, the `pocp` status and the reporter's pull request comment. A test edit's sentence says what the test guard found (its typed verdict), so old tests that now fail never read like old tests that still pass, for example: "Test file edited; the old tests still pass on the new code, but POCP can't show on its own that the edited tests check as much as before, so a person signs off on test edits." On GitHub the verdict reaches the status and the comment through verify's isolated approval file (docs/STATUS.md, "Where the verdict comes from"); where it can't, the sentence says it isn't known. `verify --json` lists it per approval as `approval.needs[].verdicts`, and the action's `approvable_verdict` output carries it. `pocp gate --json`, `pocp fix --json` and each waiting item of `pocp approvals --json` carry it as `hold`: `{ labels, items: [{ label, reason, means, files, verdict? }], command, line, text }`. `line` is every reason on one line, `command` the one `gh pr edit` that adds every label (null in local mode), `text` the full explanation. `hold` is present only when something waits for a person. The agent instructions ask agents to relay `line` and `command` to the user word for word.
- **Giving those approvals:** `pocp approvals` lists every open PR across your repositories whose verify fails only for a maintainer's label, with what each label approves (the reason and the test or CI/policy files, with line counts). `pocp approve owner/repo#12` (also `pocp approvals --approve`) shows every approval the PR waits for, each with its diff, and adds all of them only after you type the PR's number once; it refuses to run without a person at a terminal, has no flag that skips the question, and adds nothing if the PR got new commits while you read it. An agent may list what is waiting; it never approves.
- **Adopting:** `pocp doctor` checks hooks, policy, the CI workflow and its approval labels, Actions access to a private POCP action, branch protection against `ci.required_checks`, and that the first adoption PR carries only `.proof/` and CI files. Its checks only read; the one thing it can change, after asking, is below.
- **Workflows failing for billing (local mode):** when Actions can't run for billing (no minutes left on a private repository, a spending limit reached, a failed payment), GitHub fails each job without starting it. `pocp ci off` and `pocp doctor` (in local mode) find the repository's other workflows in that state. A workflow counts only when its latest finished run on the default branch (of this repository, not for a pull request, since a pull request or a fork's branch can push a run built to fail) failed, a failed job in it ran no steps, and that job carries GitHub's billing annotation ("The job was not started because recent account payments have failed or your spending limit needs to be increased"). A job that ran and failed for any other reason is never offered, whatever it printed. Each workflow is listed with its file, that run, its conclusion and GitHub's message, and one question asks before any change. A yes disables them through GitHub's "disable workflow" call: the workflow files are never edited or deleted, and `gh workflow enable <file>` turns each back on. POCP's own workflows aren't offered, since `ci off` already switches them. Without a terminal (or in CI, or with `--json`) nothing is asked and nothing changes; the workflows are reported (in `--json`: `billing_failed` from `ci off`, the `actions-billing` check's `offer` from `doctor`), and `--disable-billing-failed` disables them without asking. Outside local mode, doctor reports the same evidence as a problem and suggests local mode; that report, which disables nothing, takes a run on any branch, since POCP's own workflow runs only on pull requests. It needs `gh`, logged in. When `gh` is missing, not logged in, or rate-limited, or GitHub's answers can't be read, POCP says so and offers nothing. A workflow that runs only on pull requests has no default-branch run, so it is never offered. A newer run on any branch whose jobs started shows billing works again, and the old blocked run stops counting. Since a disabled workflow stays off after billing is fixed, `pocp doctor` (the `workflows-disabled` warning) and `pocp ci on` list every workflow that isn't POCP's and is disabled on GitHub, whoever disabled it, each with `gh workflow enable <file>`. In a repository that uses POCP, the Claude Code plugin refuses `pocp ci off`, `pocp init --local`, `gh workflow disable` and `--disable-billing-failed` from Claude: each switches checks off on GitHub at once, with no pull request, so Claude asks you to run it.

The Claude Code plugin ([`plugins/pocp/`](../plugins/pocp/), README "With Claude Code, Codex, Cursor and pre-commit") refuses the commands that go around POCP and teaches the workflow. After a Bash command whose output shows an approval hold (the `pocp` status "Waiting for approval", POCP's hold comment, `pocp fix`, `pocp gate`, `pocp approvals`), its `PostToolUse`/`PostToolUseFailure` hook (`scripts/explain-hold.mjs`) adds POCP's full reason to Claude's context: for each label, what adding it means and why it holds (the `src/hold.js` sentences, verdict-specific only when the output names the verdict), and the order to give the user the command, then the meaning, then the reason, never the label itself; `pocp check-edit` and `pocp gate --json` work from any harness. [`examples/agent-instructions.md`](../examples/agent-instructions.md) is a block to paste into your agent's instructions file so it works with POCP instead of around it.

## Several checkouts on one machine

Each repository has its own lock, but checks from different repositories, worktrees or clones share one machine. POCP limits how many pocp processes run checks at once across the whole user account: one at a time by default. Others wait their turn, in the order they arrived, and say so on stderr:

```
pocp: waiting for 1 other POCP check on this machine (limit 1; POCP_MACHINE_CHECKS or ~/Library/Caches/pocp/check-slots/limit changes it). Waiting doesn't count toward the check's time limit.
  running: "npm test --silent" in my-app (pid 41233, running 3m 12s)
  1 other pocp waiting ahead of this one
```

Why 1: most test runners (`node --test`, jest, vitest, `pytest -n`, `go test`, `cargo test`) already use every core. Two suites at once each take about twice as long, which turns a suite near half its time limit into a timeout. Taking turns finishes the same work in about the same total time, and each check runs at full speed. Raise the limit if your checks are single-threaded.

- **The wait doesn't count toward the check's limit.** Each run's `timeout_ms`, `duration_ms` and `started_at` start when the command starts, after the wait. The test guard's overall `duration_ms` is its wall time and can include a wait; its per-run limits and times don't.
- **The limit is per pocp process, not per check.** A `prove` (or `pocp fix`) takes one slot when its first check starts and keeps it until it ends, so it waits in line once, not before each check. The test guard and `verify --jobs` run several checks inside that one slot. Any other process keeps its slot for 3 seconds after its last check.
- **A pocp started inside a check never waits.** Its check already holds a slot. Every check runs with `POCP_MACHINE_SLOT=1` in its environment. A pocp that sees it, or finds a slot holder among its parent processes, runs at once. So a test suite that runs pocp itself can't deadlock, even with a limit of 1.
- **Crashes don't block the machine.** A slot whose process has died is taken back at once. So is one whose process has stopped updating it for 2 minutes, which also covers a pid reused after a crash.
- **It never fails a check.** If the cache folder can't be used, checks run without the limit and pocp prints a note.
- **It's off in CI** (`CI` set). A CI job has its machine to itself, and `verify --jobs` decides how many checks run there.

| Variable | Effect |
|---|---|
| `POCP_MACHINE_CHECKS` | How many pocp processes may run checks at once: a number, or `0`/`off` for no limit. Overrides the `limit` file. It applies in CI too when set. |
| `POCP_MACHINE_DIR` | Where the slots live. Default: `pocp/check-slots` in `$XDG_CACHE_HOME`, else `~/Library/Caches` (macOS) or `~/.cache`. |

To set the limit for every terminal, hook and agent on your account, write it to the `limit` file in that folder: `echo 2 > ~/Library/Caches/pocp/check-slots/limit` (macOS; `~/.cache/pocp/check-slots/limit` on Linux), or `echo off` to turn it off.

This is scheduling only: what runs and what is recorded are unchanged. It can't limit other load on the machine, such as test suites run outside pocp or a pocp older than this version. While a `prove` waits for a slot, it keeps its repository's lock. Another pocp command in the same repository that needs the lock (`ready`, `attest`, `abandon`) waits up to 10 seconds, as it would during a long check.

### Temporary folders

Checks run in copies of your files in the temp folder (`pocp-snap-*`, `pocp-tree-*`, `pocp-copy-*`). pocp removes them when it finishes, and when it is stopped with Ctrl-C, SIGTERM or SIGHUP. SIGKILL, a crash or the OOM killer leaves no chance to clean up, so a killed pocp leaves its copy behind. Before this version, nothing ever removed it.

Each folder's name now records the process that made it: `pocp-copy-<pid>-<start>-XXXXXX`, where `<start>` is that process's start time. A pocp that makes a temporary folder first removes leftovers whose owner is gone. Their process ID is no longer running, or it is running again as a process that started at another time, which means the ID was reused. This sweep runs at most once an hour per user, and for at most 5 seconds. Its stamp is `temp-sweep` in `pocp/` in the cache folder (`$POCP_SWEEP_DIR` overrides the folder).

- **A live run's folder is never removed.** If `ps` can't say when a running process started, its folders are kept.
- **Only pocp's own folders are touched.** That means direct children of the temp folder, named exactly as above, that are real folders (not symlinks) owned by you.
- **Folders from older versions** (`pocp-copy-XXXXXX`, with no owner in the name) are removed once neither they nor anything directly inside them has changed for a day.
- **Not in CI** (`CI` set). A CI job's machine starts empty. Containers that share one temp folder while each has its own process IDs would make a live owner in another container look gone.

## Misses and the ratchet

```bash
pocp miss record --description "isPositive(0) returns true" --stage production --severity high --file src/math.js
# → linked automatically to the packet that last changed src/math.js (via commit trailers)

# add a rule that guards those files, with "source": "miss:<id>" in .proof/rules.json, then:
pocp miss close m-91c2c0de --fix "use > 0" --replay <escaped-commit>
```

Closing requires a runnable rule with `source: "miss:<id>"` whose glob matches the miss's files. That alone records `closed: rule-added`. With `--replay`, POCP runs the rule on the staged code (it must pass), then rolls back only the miss's files to the escaped commit (it must fail). Only then is the miss `replay-confirmed`.

## Measuring

```bash
pocp history --test "npx vitest run {tests}"   # day one: numbers from your git history
pocp metrics                                    # catch rate, escapes, proven share, friction, cost, ratchet
pocp eval --mutants all --missed                # how many planted bugs your required checks catch
```

- **`history`** needs no setup. It replays your last commits through the gate (how often would it have asked for a packet?) and replays past bug fixes: does the test that came with each fix fail on the old code and pass on the fix?
- **`eval --save`** writes the exact sample and outcomes; **`eval --replay <file>`** re-runs that same sample (or `--missed` for only its survivors) on the current code, so a catch rate can be reproduced and audited.
- **`eval --corpus <file>`** runs mutants made by another tool through the same checks, so POCP's verdicts can be compared with that tool's mutant by mutant. Each entry is `{ id, file, start: { line, column }, end: { line, column }, replacement, original? }`: 1-based lines and columns with an exclusive end, as in StrykerJS's JSON report. If `original` doesn't match the text at that range, the mutant is reported as no longer applying. Each mutant's `outcome` is `caught`, `missed`, `timeout` or `error`. `eval/e3/` uses this to replay StrykerJS mutants.
- **`eval`** plants small bugs (flipped comparisons, swapped operators, changed constants), one at a time, in snapshots of files guarded by requirements, in parallel, running the fastest checks first. It refuses to run if the checks don't pass on the unmodified code, never mutates test files, and `--missed` shows each surviving mutant's line before and after.
- **Timeouts aren't catches.** A mutant is caught only when a check runs to the end and fails. If a check times out, is killed, or can't start (exit 126/127), the remaining checks still run; if none fails normally, the mutant is *not measured* (`outcome` `timeout` or `error`, `caught: null`). The catch rate is caught ÷ (caught + missed), and the not-measured count is shown beside it (`caught 8/9 (89%) · 1 not measured (1 timed out), not scored`) and saved as `not_measured`, `timeouts` and `errors`. `--replay --missed` re-runs the not-measured mutants along with the survivors. Under load a full suite can hit the check timeout whether or not it would catch the mutant, so counting it either way would let the machine's load set the score.
- **Whether the copies ran their own code.** When a guard result would be `baseline-red`, or deep mode's old tests caught none of the planted bugs, the guard first reruns the checks on the new code with every guarded source file replaced by a line that doesn't compile (`timings.own_code` records it). If they still pass, the copies don't run their own code: they load it from the checkout (an editable install, a link or a path into it; [HOW-IT-WORKS.md](HOW-IT-WORKS.md#install-modes)), or the new tests don't load it at all. Then the result gets an `own_code` field: `redirected` when pointing each copy at its own code worked and the whole check ran again that way (`own_code.redirect` says how, `own_code.first` what the first pass said), or `not-own` when it didn't or couldn't safely (`own_code.refused` says why), with the verdict and its details left exactly as they were and a note added to the summary. Results without the field are exactly what they were before this check existed.
- **Where the test guard's time goes.** Each guard result has a `timings` field: `setup_ms` (snapshotting the new code and restoring the old tests), `new_baseline`, `old_baseline` and `base_check` (each with `wall_ms`, plus `run_ms` and `runs` for the checks run), `plan_ms` (choosing mutants), `mutants` (`wall_ms`, and `run_ms`, `runs` and `retries` per side; `settle` and `confirm`, each `wall_ms` and `mutants`, when used), and `snapshot`, `copy` and `cleanup` (`ms` and `count`). `run_ms` and the snapshot, copy and cleanup times are summed across parallel jobs, so they can exceed the wall time; they also fall inside the phases' wall times, so don't add the two together. Wall times include waiting for a job slot, and in `verify` the two baselines run at once. In fast mode the changed-tests runs count toward `old_baseline`. A result reused from `prove`'s cache keeps the timings of the run that produced it. The field is for profiling only: nothing reads it to decide a verdict.

## Host modules

Set `POCP_HOST=./my-host.mjs` to add rules from your own tooling and receive events, without committing anything. Host rules can only make the gate stricter. See [`examples/host.mjs`](../examples/host.mjs).

## Library

```js
import { createPocp } from 'proof-of-change';
const pocp = createPocp({ cwd, policy, events, store, runner });
await pocp.gate();
```

Four interfaces, all optional: **Store** (default: `.proof/`), **Runner** (default: child processes in their own process group; processes that leave the group aren't tracked), **Policy** (extra rules), **Events** (lifecycle notifications).

`decideVerify(result)` says what a `verify` or `verifyRange` result that isn't verified is waiting for, exactly as the CLI reports it (`approval` in `--json`): `null` when verified, otherwise `{ outcome, only, needs, unfinished_reruns }`. `outcome` is `failed`, `inconclusive` or `waiting` (for the approvals in `needs`). It reads only findings' codes and the facts verify attached to them, never their text, so call it on the result verify returned, not on one read back from JSON.
