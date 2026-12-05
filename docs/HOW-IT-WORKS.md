# How POCP works

What POCP checks, how its two test-check modes differ, what it catches, and what it doesn't do. Setup is in [QUICKSTART.md](QUICKSTART.md); every option is in [REFERENCE.md](REFERENCE.md).


A rule in `.proof/rules.json` says which files need which checks:

```json
{
  "pocp": 1,
  "requirements": [
    { "id": "billing-tests", "globs": ["src/billing/**"],
      "obligation": { "kind": "test", "run": "node --test test/billing.test.js" } }
  ]
}
```

A check is any command, such as `npm test`, `pytest`, `cargo test`, `go test ./...` or `make check`.

Locally, a git hook blocks a commit that touches `src/billing/**` until a packet records that `node --test test/billing.test.js` passed on exactly the staged code. `pocp fix` runs the checks and writes the packet, and the commit gets a trailer that points to it (a repository whose CI re-runs every check can opt to hand heavy ones to CI instead: below):

```
Proof-Of-Change: p-2f007850 subject=sha256:2ad8c12023b7 policy=sha256:f21acbea749e proven=1/1 attested=0/0
```

With several checkouts on one machine (worktrees, agents working side by side), their checks take turns: by default one pocp process runs checks at a time. The time a check spends waiting for its turn doesn't count toward its time limit. See [REFERENCE.md](REFERENCE.md#several-checkouts-on-one-machine).

In CI, `pocp verify origin/main..HEAD --require-coverage --rerun` (the base branch, then the pull request's head):

- re-runs every required check itself, instead of trusting the packets, which are only pointers;
- judges the pull request by the base branch's rules, so the pull request can't remove or loosen a rule or add its own signing key;
- when the pull request edits existing tests or test setup, runs the test check once, on the pull request's net change, so a weakening split across commits or placed in a merge commit is judged the same way. It has two modes (below);
- fails with a named reason, and says when only a maintainer can resolve it, for example by approving an intended test change with a label. On GitHub, a separate trusted workflow turns that into one commit status, **`pocp`**: green when verified, yellow while it waits for a maintainer or a check didn't finish, red on a real failure ([docs/STATUS.md](STATUS.md)).

**Commits don't wait for planted bugs.** In deep mode with `guard.tests: "block"` (the default), `pocp fix` runs the first half of the test guard only: the new tests, and the old tests on the new code. A behaviour change is held there, as before. Otherwise the commit goes ahead with the result `deep-pending` (never a pass), the post-commit hook queues it, and one background worker per repository runs the planted-bug half, one suite at a time, giving its machine-wide check slot back after every suite. The result is saved by content (the code and policy before and after), so the same change is never checked twice; `pocp status` and the next `pocp fix` show it. In local mode `pocp ship` and the pre-push hook are the gate: every such commit needs a clean result or a person's approval (`pocp approve`, tied to the content of the test change), and anything still pending runs there in the foreground. With CI, `verify --rerun` runs the whole check itself and reads none of this. `pocp prove` still runs the whole check at once. `POCP_DEEP_WORKER=off` stops the background worker (the queue still fills; `pocp ship` runs it).

**Heavy checks can wait for CI (opt-in).** Running the full suite at every commit and again in CI is the same work twice. A repository whose CI runs `verify --rerun` behind a required status can set `ci.defer_heavy` and mark heavy rules `"defer": "ci"`: `pocp fix` then records those checks as *handed to CI* instead of running them, the commit goes ahead, and its trailer says so (`handed-to-ci=o2`), apart from what was proven. Nothing about the merge changes: CI runs every handed-off check itself before the pull request can merge, and a handed-off check is never counted as proven anywhere. Turning it on is a policy loosening a maintainer approves, and local mode (no CI) never does it, because there the hooks are the only gate ([REFERENCE.md](REFERENCE.md#hand-heavy-checks-to-ci-cidefer_heavy), [THREAT-MODEL.md](THREAT-MODEL.md#checks-handed-to-ci)).

## The test check: fast and deep

Both modes first run the old versions of the edited tests on the new code. If they run to the end and fail, but pass on the base, behavior changed, and a person approves it. If they don't finish (a timeout, for example, under load), the result is inconclusive rather than a behavior change, and it still needs a re-run or a person.

- **Fast** (`guard.mutants: 0`, what `pocp init` sets up). No test edit passes on its own: every change to tests or test setup goes to a person, including added lines and new test files. Text rules can't tell whether an edit still tests what it did (added lines alone can disable existing assertions), so fast mode doesn't pretend to. Its review lists what changed and flags added lines that match common risky patterns (skipping or focusing tests, exiting, early returns, patched assertions, mocking APIs, exit-code resets, test hooks, globals, empty `catch`) so the reviewer knows where to look first.
- **Deep** (`guard.mutants: 10`, `pocp init --deep`). The only mode where a test edit can pass without a person. POCP plants a sample of small bugs (flipped comparisons, swapped operators, changed constants, and in Python `and`/`or`, `not`, `is`/`is not`, `True`/`False`) in code, never in strings or comments, only in files the changed tests load (before or after the edit) or the change itself touches, and checks that the new tests catch every sampled bug the old tests caught. New test files count too: they run with the old ones, so one that exits early or patches an assertion makes the suite miss bugs it caught. It samples: a weakening that matters only outside the sample, or only in a file the changed tests don't load, passes, and only the bug types POCP can plant are tried. A planned attack across pull requests, weakening an assertion behind a test that reads the source and adding the bug later, is out of scope ([THREAT-MODEL.md](THREAT-MODEL.md)). On POCP's own code, about 14% of StrykerJS's mutants are edits POCP's operators can make. It is much slower (below).

A project set up before fast mode existed, with no `guard.mutants` in its config, keeps deep mode: the built-in default is still 10, and upgrading POCP never rewrites a config. To switch such a project to fast mode, set `"guard": { "mutants": 0 }` in `.proof/config.json` in a pull request of its own. Lowering `guard.mutants` is a policy change, so CI fails it until a maintainer approves it with the `pocp-approve-policy` label.

Within the limits in [docs/THREAT-MODEL.md](THREAT-MODEL.md):

| Change | Plain CI | Fast mode | Deep mode |
|---|---|---|---|
| Deletes or weakens a failing assertion | passes | blocked if the old tests run to the end and fail on the new code; otherwise the edit goes to a person | blocked if the old tests run to the end and fail on the new code, or a sampled bug goes undetected |
| Marks tests skipped or `.only` | passes | goes to a person | blocked if a sampled bug goes undetected |
| Hollows out the test script, runner config, or an assertion helper the tests import | passes | goes to a person, for helpers POCP finds by following imports | blocked, for helpers POCP finds by following imports |
| Adds a test file, or lines to a test, that disable other tests | passes | goes to a person | blocked if a sampled bug goes undetected |
| Weakens an assertion behind a new test that reads the source under test, then adds the bug in a later pull request | passes | goes to a person | out of scope: deliberate deception across pull requests ([threat model](THREAT-MODEL.md)); in one change, blocked (the old tests fail on the new code) |
| Removes or loosens the rule that requires a check | n/a | blocked: the base branch's rules apply | same |
| Edits a packet so failing proofs read as passed | n/a | blocked: the checks are re-run | same |
| Edits or removes POCP's CI workflow | passes | with `pocp` required: stays yellow until a maintainer approves the workflow change (`pocp-approve-workflow`); see the limit below | same |
| Writes code that special-cases the test inputs | passes | not blocked | not blocked |

"Goes to a person" means the change waits until a maintainer approves it with a label. With the `pocp` status that's a yellow wait, not a red ✗. In fast mode every test edit is reviewed. In deep mode an edit passes without review only when the sampled bugs show no loss, which is evidence, not a proof that the tests are as strong as before.

## Install modes

The test check runs your checks in copies of the project: the new code with the old tests, the base, and, in deep mode, copies with planted bugs. That only works if each copy runs the code inside it. Some installs make every copy load the code from your checkout instead, wherever the check runs:

- **Python editable installs** (`pip install -e .`, `uv pip install -e .`, Poetry and PDM in development mode). The environment points Python at your checkout. With a `src/` layout nothing in the copy comes first; with the package at the top it happens only when the copy's folder isn't on Python's path (bare `pytest` with no `tests/__init__.py`, for example).
- **Workspace links in `node_modules`** (npm, pnpm and yarn workspaces, `npm link`), or Composer path repositories in `vendor/`, when that folder is in `snapshot.link`.
- **An environment variable with your checkout's path** (`PYTHONPATH=$GITHUB_WORKSPACE/src`, `NODE_PATH`, `RUBYLIB`, `BUNDLE_GEMFILE`, `CLASSPATH`).
- **An absolute path committed in the project** (a Go `replace`, a Cargo path dependency, a Gradle included build), or a module installed from the checkout (a Maven module run alone, with its siblings from `~/.m2`). Relative paths are fine.

POCP checks for this whenever a result could come from it (`baseline-red`, or deep mode's old tests catching none of the planted bugs): in a copy of the new code, where the checks just passed, it replaces every guarded source file with a line that doesn't compile, and runs the checks again. A copy that runs its own code fails. If they still pass, POCP points each copy at its own code (workspace links and checkout paths in the environment to the same places in the copy, and the base's Python folders first on `PYTHONPATH`), checks again, and if that worked runs the whole test check again that way. The result then says so (`own_code: redirected`). Results that don't depend on it, such as `behavior-changed`, are never affected.

Putting folders first on `PYTHONPATH` puts them ahead of the standard library and installed packages too, which an install never does. So POCP takes those folders from the base, and doesn't redirect at all if the change adds anything Python could import directly in them (a new package or module next to yours, or a `sitecustomize.py`): a copy of your package hidden there, or a module named like a library one, would be loaded in the copies but not in your install.

If it can't redirect, or the checks still pass afterwards, the result stays exactly what it was (`baseline-red`, or no bugs caught: held either way), with `own_code: not-own` and a note. The new tests may also pass without the code simply because they no longer load it.

POCP can't redirect a committed absolute path or a module installed from the checkout. Under `--isolate` a check can't read the checkout at all, so an editable install there usually fails the checks outright. With the code under `src/`, any install (editable or `pip install .`) makes the copies load the installed code, so the simplest setup for the check is `PYTHONPATH=src` in the check's command (for example `PYTHONPATH=src python -m pytest`).

## What it doesn't do

- It doesn't judge whether code is honest. Code written to pass the specific test inputs passes every mechanical check.
- It doesn't enforce merges. `verify` fails a check; whether a failing check blocks the merge is your Git host's setting (on GitHub, branch protection).
- It can't fully stop a pull request from faking its own check. A pull request runs its own copy of the workflow. With the `pocp` status required, a pull request that edits CI files stays yellow until a maintainer approves the edit, and pull requests from forks can't post a status at all. But a branch pushed to your repository by someone with write access, including an agent using your token, can edit its workflow to post its own `pocp` status. Read the diff of any such pull request that touches `.github/` ([docs/STATUS.md](STATUS.md#a-limit-of-the-pocp-status)). Giving the reporter its own GitHub App closes this ([docs/STATUS.md](STATUS.md#give-the-reporter-its-own-identity)).
- It doesn't measure new tests. The test check compares a change with tests that already existed, so a weak test added in the same pull request isn't measured.
- It isn't hermetic. Checks can read the network, environment variables and installed packages, and the re-runs execute the pull request's code in your CI job.
- It adds CI time, and on a private repository GitHub bills it as Actions minutes. The status and label workflows skip events that can't change the result (other labels, title edits), but each push and approval still costs about a minute. `verify` re-runs your required checks, so each pull request costs about one extra test run, in parallel with your other jobs. On POCP's own pull requests in fast mode, `verify` took 3 to 4 minutes next to test jobs of 3 to 4 minutes, and 10 to 11 minutes when several commits edited tests, because the old tests ran as the whole suite. A rule's `changed_test_command` runs only the edited test files instead ([docs/REFERENCE.md](REFERENCE.md#faster-test-edits-changed_test_command)). It hasn't been measured on other projects yet.
- Deep mode is slow. It re-runs the required checks for each planted bug, so its cost grows with your suite's run time. On POCP's own repository it took up to about 17 minutes locally. One measured case: on 2026-11-02, a full `verify` of a 13-commit pull request to POCP that edited test helpers took about 25 minutes on a GitHub runner, of which the test check took about 16 ([run](https://github.com/harriswekselblatt/pocp/actions/runs/41524329250)).
- A process a check starts in a new session (`setsid`, a daemon) can outlive the check.
- Native Windows isn't supported. The hooks and checks need a POSIX shell: Linux, macOS, or Windows through WSL.

