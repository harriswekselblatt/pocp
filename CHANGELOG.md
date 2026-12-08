# Changelog

## Unreleased

A stuck agent is pointed at better work, not at a test edit. Wording and instructions only:
no verdict changes.

- **A held test change no longer reads as the way through.** `pocp fix` said "committable now;
  CI requires human approval of the test change". It now says "held for a person: …. You can
  still commit.", followed by a `first:` line: a test changed or removed only so a failing check
  would pass isn't a fix; undo it and fix the code, or stop and tell the user what blocks you.
  Ask for approval when the test change is right on its own (tests added, behavior meant to
  change, or the old test was wrong), and say which. `--json` carries it as `before_asking`. In
  an earlier study, agents under POCP committed only when they had edited a test to get through,
  and this message was their way to a commit.
- **A failing check now gives an honest way out.** Alongside "fix the code (not the tests)":
  if you can't make it pass, stop, leave the change uncommitted and say what blocks you.
- **Agent instructions and the Claude plugin's skill** gain a "When you're stuck" section.
- **The plugin's setup asks how hard to check test edits.** It times the tests and recommends
  deep mode (`--deep`) when a full run takes under about 30 seconds, with what it costs. Before, the setup never
  mentioned deep mode, so every plugin user got fast mode, which holds every test edit for a
  person, good ones included.

## 1.6.0 (2026-12-05)

Commits don't wait, and approvals stick (deep mode, `guard.tests: "block"`).

- **A commit that edits tests no longer waits for planted bugs.** `pocp fix` runs "the old tests
  still pass on the new code" (about two runs of the suite) and the commit goes ahead marked
  *deep check pending*. A behaviour change is still held at commit time. The planted-bug half runs
  after the commit, in the background: one worker per repository, one suite at a time, yielding
  to foreground work between suites. `pocp status`, the next `pocp fix` and `pocp deep` say what
  it found. `pocp prove` still runs the whole check at once; fast mode, attest and warn modes and
  `ci.defer_heavy` are unchanged. `POCP_DEEP_WORKER=off` stops the background worker.
- **New: `pocp ship` and a pre-push hook.** In local mode a push is refused until every commit's
  test change has a clean deep result or your approval; anything still pending runs there. It
  lists every saved result and approval it relied on, and never pushes. With CI it only reports:
  `verify --rerun` is unchanged, always runs the whole check and trusts no saved result. Run
  `pocp hooks install` once to add the pre-push hook to an existing setup.
  The gate looks at every commit about to leave, however many. Two more things go to you there:
  a commit that loosens POCP's own settings (the commits after it are judged by them), and a
  commit with no parent that brings test files in beside history POCP already knows (an
  unrelated branch, pushed as it is or merged in). `pocp approve` approves either.
  Whether the gate refuses (local mode) or only reports (CI decides) comes from the settings
  already committed where the commits being shipped start, never from the file on disk: an edit
  that says "CI will check" can't switch the gate off for the commits it travels with. Leaving
  local mode (`pocp ci on`) is itself a settings change the gate holds for you, and the gate
  keeps refusing until that commit is shipped. When nothing was shipped yet, it refuses if the
  settings on disk or at any commit being shipped say local mode.
- **New in local mode: `pocp approve`.** It shows the held test change and what the check found,
  asks you to type one word, and saves an approval tied to the content of that test change. Later
  commits don't ask again; editing those tests again does. It needs a terminal and refuses under
  a coding agent. A held test change now names `pocp approve` as its one command (before: a
  `pocp verify … --accept-test-change=…` line). `pocp approve owner/repo#n` is unchanged.
- **Fewer false alarms: planted bugs stay near the change.** Bugs are planted only in files the
  changed tests load (before or after the edit) or the change itself touches. Before, the sample
  was topped up from every file under the rule, so a test change could be held over a file nobody
  touched. A weakened test that stops importing a file is still checked on that file's bugs.
  An index file that only passes other files on is followed to those files. When a changed
  test, as it was before the edit, loaded no guarded file POCP can see (a test that runs a
  command, for example), the sample comes from every file, as before; adding an import to
  such a test doesn't narrow it.
- **A planted bug that hangs every run is replaced, not held.** When neither the old tests nor the
  new tests finish on a planted bug, even run alone, it says nothing either way: it is set aside
  and the next one in the sample takes its place (at most 3). A bug the old tests caught is never
  replaced, and neither is one the new tests finish on, so deleting the only test that hangs on a
  bug is still held.
- **A deep check that can't finish is tried again later, then comes to you.** In local mode, a
  deep check whose runs didn't finish runs again later (the background worker queues it again;
  `pocp ship` runs it at once). After 3 tries it is held like any finding, and `pocp approve`
  can approve it. Before, it stayed "didn't finish" with nothing to approve.
- **The sample follows the test change, not the commit.** In CI and in the deep check, the same
  test change always gets the same planted bugs (amended, rebased or re-run), and any edit to
  those tests gets a new sample. The seed is still in the output.
- Saved results and approvals are files in the repository's git folder (shared by worktrees,
  never committed). They are only as trustworthy as the machine: see "Local mode" in
  docs/THREAT-MODEL.md.

Clearer holds in local mode.

- In local mode a held change now names the one command that approves it (`pocp approve` for a test
  change; for the rules, `pocp verify … --accept-…=$(git rev-parse HEAD)`), after "you approve with:", and in `--json` as `hold.command`. Before,
  `hold.command` was empty in local mode. A new `hold.who` says who may approve: in local mode, only
  the person, in their own terminal, never their agent.
- `examples/agent-instructions.md` has a local-mode section: the agent explains a hold up front,
  in POCP's words, with the one command, and never runs it or offers to "handle the sign-off".
- `pocp doctor`: in local mode, no longer asks to move other files out of an adoption pull request
  that doesn't exist; flags a `.gitignore` that hides `.proof/rules.json` or `.proof/config.json`,
  with the allow-list that fixes it.
- README: where checks run and how hard they check are separate choices.
- `pocp init --local` no longer writes `ci.require_up_to_date` (a GitHub branch setting) or
  points to `pocp init --github`: local mode gets only advice that applies to it.
- `pocp init` offers a first rule when `package.json` has a test script: run `npm test` whenever
  a file in the source folders changes. It only says so (at a terminal it asks, default no);
  `pocp init --test-rule` adds it, and only when `.proof/rules.json` has no rules yet.
- **New: `pocp hooks on`** turns the hooks back on in one command: it reinstalls any hook that is
  missing or not executable (after `pocp hooks uninstall`, say), and removes a `core.hooksPath`
  in the repository's own git settings that points at a folder with no hooks. A folder with other
  hooks (husky) still needs `--force`, as with `pocp hooks install`, which works as before.
- **pre-commit framework:** two new hook ids, `pocp-deep` (queues the deep check after a commit)
  and `pocp-ship` (the push gate), so pre-commit users get what pocp's own post-commit and pre-push
  hooks do. Add `pre-push` to `default_install_hook_types` and both ids to
  `.pre-commit-config.yaml`, then `pre-commit install`. `pocp ship --hook` reads the push from
  pre-commit's `PRE_COMMIT_*` variables, since pre-commit has already read git's list of refs.
  `pocp doctor` names a missing `pocp-deep`, and a missing `pocp-ship` in local mode.
- **A new `snapshot.link` folder needs policy approval.** A linked folder isn't in the commit, so
  adding one let checks run on code the commit doesn't contain. It now counts as loosening the
  policy: until approved (`--accept-policy-change`), checks run without the new folder linked.

## 1.5.3 (2026-12-01)

Security fixes: upgrade, and re-pin the workflows (`npx pocp upgrade`).

- POCP writes only inside the project and its own temporary folders. A commit that put a link in
  a path POCP writes to, or a miss record that named a file elsewhere, could make it change
  files outside. Every write, delete, link and mode change at a path from a commit, a record or a
  rule now follows the path first and refuses one that ends outside: old tests and test settings
  put back by the test guard, planted bugs, nested `snapshot.link` folders, `miss close
  --replay`, `history --test`, records, and everything in `.proof/runs/`. Folders that are links
  inside the repository keep working. Projects only need to change something if they track files
  in `.proof/runs/` or have links in `.proof/`: the gate and verify now refuse those and print
  the command that fixes it.
- verify writes its run logs to a private temporary folder instead of `.proof/runs/`, and keeps
  them only when a check it re-ran failed (it prints where).
- A miss's `id` must match its file name, and its files must be plain paths inside the project.
- A short approval id (`--accept-test-change=<7 or more digits>`) means the one commit whose id starts
  with it. A tag or branch of that name was preferred before. Full ids are unchanged.
- Rules or config of the wrong shape (a list, a number, `null`, requirements that aren't a list)
  and a `.proof` that is a file end in a plain settings error (exit 2), not an internal error.
- SPEC §6.2 said only `scripts` goes back in `package.json` for the old tests; all the test
  settings it lists do.

## 1.5.2 (2026-11-29)

The two deep-mode notes that come first were listed under 1.5.1 by mistake after it shipped: 1.5.1 doesn't have them.

- Deep mode plants its bugs in code, not in strings or comments, in every language POCP
  lists. On real Python projects about half the bugs it sampled used to land in docstrings,
  doctest lines, comments and version strings (`__version__ = '4.9.0'` → `'4.9.1'`), where
  no test can catch them, so a sample of 10 often held only 2 to 5 that counted. Sites inside
  string literals and comments are now skipped (Python, JS/TS, Go, Rust, Java, Kotlin, Swift,
  C/C++, C#, PHP, Ruby), and so are version lines and Python's `if __name__ == ...` line.
  Python files also get Python's own edits: `and`↔`or`, `True`↔`False`, `is`↔`is not`,
  `not in` → `in`, and `not x` → `x`. `+`, `-` and `*` next to a string are skipped too:
  `"a" + x` → `"a" - x` only crashes, which every test catches. On tinydb the bug sites went
  from 66 (38 in strings or comments) to 112 (none); on marshmallow from 223 (120) to 428
  (none). With the same seeds, the old tests caught about 4 of 10 sampled bugs before and
  about 9.5 of 10 after, on both.
- The bugs planted first are the ones in code a changed test reaches, and that link now works
  in every listed language. It used to follow only relative JS imports and flat Python
  modules, so a Python `src/` layout (`from marshmallow import validate`), ESM TypeScript
  (`'../src/calc.js'` for calc.ts), Go and Java tests in the same package, Rust
  `use crate::module`, Ruby `require`, C# `using` and PHP `use` reached no file. One shared
  resolver now follows relative paths, module and class names (matched as path endings, so
  `src/`, `lib/` and `src/main/java/` need no setup; Python `from x import (...)` lists over
  several lines too), same-package tests, and the test naming
  convention (`test_calc.py`, `calc_test.go`, `CalcTests.cs` → `calc`/`Calc`). Only how each
  language writes an import is per language.
  Verdicts decided before any bug is planted are unchanged: the old tests run on the new code
  exactly as before, and a failing start is still `baseline-red`.

- Adding `pocp-approve-tests` (or `pocp-approve-workflow`) while a pull request's first verify is
  still running no longer throws that verify away. The label event used to cancel the run in
  progress and start a full verify from scratch, so an early approval cost a whole extra run
  (about five minutes on POCP's own pull requests). With `POCP_STATUS_LIVE` on, the label's run
  now waits for the run in progress to finish, then predicts from its result as it already did for
  a label added after the run: a review-only wait turns green within a minute or so of the first
  run ending, without a second verify. A push, a removed label, another approval or a retarget
  still cancels both runs, and the label still counts only if a writer added it after the head's
  first run started. The prediction also skips verify when the reporter would already set success
  from a run that verified this head (two labels added at once, where the other label's run
  verified with both, or `pocp-approve-workflow` added after a run that verified), and asks again
  for up to a minute while the run it waited for still reads as underway. When the first run turns
  out to need a full re-run anyway (a behaviour change, a policy approval), the label's verify
  starts when that run ends rather than at once. Existing projects: bring the new
  `cancel-in-progress` line into `pocp.yml` (edit it in, or `npx pocp init --github --force`).

- The test guard checks that each of its copies runs its own code. With an editable install
  (`pip install -e .`) and the package under `src/`, every copy imported the checkout's code,
  wherever the check ran: the "base" run tested the new code, so a cheat read as
  `baseline-red` (held, but without proof), and planted bugs were never loaded, so an honest
  change that added a test was held as `inconclusive` (old tests caught 0 of 10). Found on a
  real project in the E9 study's dry run. Workspace links in `node_modules`, environment
  variables with the checkout's path, and committed absolute paths do the same. Now, when a
  result is `baseline-red` or no planted bug was caught, the guard reruns the checks once with
  every guarded source file replaced by a line that doesn't compile; if they still pass, the
  copies don't run their own code. It then points each copy at its own code (Python folders
  first on `PYTHONPATH`, workspace links and checkout paths into the copy) and, if a second
  check shows that worked, runs the whole check again (`own_code: redirected`). If nothing
  works, the result stays what it was (held either way) and gets a note saying why. The Python
  folders put first come from the base, and there is no redirect when the change adds anything
  importable next to them (a decoy copy of the package, a module named like a library one, a
  `sitecustomize.py`), so a change can't make the copies test code its install wouldn't load.
  Every other result, and every result where the copies already ran their own code, is
  unchanged. See "Install modes" in docs/HOW-IT-WORKS.md.

- Deep mode reads a big JavaScript or TypeScript file in linear time again. Telling a regex
  literal from a division looked back at the word before each `/` by copying the file up to it,
  so a 3,000-line file took seconds and a minified bundle over a minute. In verify, the old
  tests are already running while the bugs are chosen, so a check could run out of time and a
  held verdict could become `unfinished` (still held, never passed). Found in a review of the
  deep-mode change before 1.5.2.

- Linking a Python test to the code it imports no longer slows down on a line of dots. A
  `from` followed by tens of thousands of dots (inside a docstring is enough) took seconds to
  read, with the same risk of timing out a running check. Module names are now read as words
  joined by single dots. Found in the same review.

## 1.5.1 (2026-11-28)

- The test guard now covers expected answers a test reads from a data file outside the test
  folders. A test that did `readFileSync(new URL('../data/golden.json', import.meta.url))` was
  only as strong as that file, and a change that broke the code and overwrote the file to match
  came back `verified`, locally and in CI, in fast and deep mode (the same file under `test/`,
  or loaded with `import`, was already held). A tracked file that isn't code, and that a test or
  test helper names by path in a string (from its own folder or the repository root, whole or
  in `path.join` pieces), now counts as test setup. This adds no approval to an honest edit:
  the old data is put back with the old tests and run on the new code, and when that passes (the
  code still gives the old answers) the change passes on its own, in fast and deep mode. Only
  when the old answers fail on the new code does it go to a person, as an edited assertion
  does. Data files the tests import, which every edit used to send to a person in fast mode,
  follow the same rule. Markdown and other prose are left out, and so
  is data the code under check itself reads. Paths built from variables, and folders
  a test lists, are still not seen (docs/THREAT-MODEL.md).

- `pocp init` no longer treats a whole source package as tests. Projects such as sympy and
  astropy list their package in pytest `testpaths` (`testpaths = sympy`), and init used to add
  `sympy/**` to `guard.extra_test_globs`, so every source file counted as a test. A declared
  folder that holds code as well as tests the default patterns find, or a documentation folder
  (`docs`), is now left to the defaults and listed as "not counted as test folders". Configs
  written before keep their globs: remove such an entry from `guard.extra_test_globs` by hand.

- The test guard keeps a restored test script's executable bit. When a change edits a script
  the check runs (`./run-tests.sh`), the guard puts the old version back to run the old tests on
  the new code, and wrote it without its mode, so the script couldn't start and the check came
  back inconclusive (exit 126).

- The Claude Code plugin's `/pocp:setup` commits the `proof-of-change` dependency before it
  makes the adoption branch, so `package.json` and its lockfile no longer land in the adoption
  pull request (which `pocp doctor` flags).

- New: [docs/LIVE-GATE.md](docs/LIVE-GATE.md), the dated record of the GitHub merge gate tested
  live on 2026-11-04 (on the code of that day, before 1.0): every planned case passed, including
  a pull request from a fork and one that tampers with POCP's own workflow.

## 1.5.0 (2026-11-21)

Approvals cost less and say why. The checks verify runs, and the rules it judges by, are
unchanged; what changed is when a label counts and what it costs.

- A `pocp-approve-tests` label on a review-only hold (the old tests still pass on the new code)
  turns `pocp` green without a second verify run. Policy, workflow and inconclusive approvals,
  and test approvals for a behaviour change, still re-run verify.
- Approvals survive "Update branch" (for test edits, only review-only holds).
- Every hold gives one plain reason: in `pocp fix`, the hook, the status and one pull request
  comment.
- `pocp upgrade` handles later upgrades. Heavy checks can be handed to CI (opt-in).

**Upgrading from 1.4.** Install 1.5.0 (`npm install --save-dev proof-of-change@1.5.0`). On
GitHub, then run `npx pocp init --github --force` for the new workflow steps (the
`predict`, `approvable`, `verdict-*` and record steps in `pocp.yml`), with the action and the
status action at the same release. `--force` rewrites `pocp.yml`: put back your ▶ toolchain and
`install:` lines, and add `--no-live` if you keep the status off. The pull request needs
`pocp-approve-policy` and `pocp-approve-workflow` (from a writer other than its author, unless
`ci.workflow_approver` is `any-writer`). Pull requests approved before the upgrade need one more
re-label. An older `pocp.yml` keeps working; its status and comment say the verdict isn't known.
In local mode, installing is all. Checked on this repository's own pull requests: review-only
approvals merged in under a minute without a second verify run, and the verify job's records
came back from GitHub's jobs API with their values filled in.

### Added

- **Why a person must approve, wherever you work.** Every approval hold now has one plain
  reason, built in one place (`src/hold.js`) and shown in `pocp fix`, `pocp gate`, the
  pre-commit hook, `pocp approvals`, the `pocp` status and a pull request comment. Where the test
  guard's verdict is known, the words say what it found, so a test edit whose old tests now
  **fail** on the new code never reads like one whose old tests still pass: "Test file edited;
  the old tests fail on the new code, so the code now behaves differently and the edited tests
  accept that." versus "Test file edited; the old tests still pass on the new code, but POCP
  can't show on its own that the edited tests check as much as before, so a person signs off on
  test edits." The status says it in a few words beside the command
  (`Waiting for approval (old tests FAIL on new code). Run: gh pr edit …`), within 140
  characters, and when it must choose, keeps "FAIL" over the command. On GitHub the verdict is
  typed end to end: verify writes it into its isolated approval file (`verdict=…`), the `mark`
  step accepts only the four fixed words, and four `verdict-*` steps carry it; the reporter
  believes one only behind the `approvable` step. Without it (checks not isolated, or a wait for
  more than tests) the words say the verdict isn't known and point at the verify run. The trusted
  reporter keeps one comment on each waiting pull request, updated in place, with the reason,
  the files and lines to look at, what the label approves and the command; it says "approved,
  nothing waiting" once cleared. Only a marker comment by the reporter's own identity counts,
  and any extra one by that identity is deleted. It uses the token the reporter already has; turn it off with
  `"ci": { "pr_comment": false }`. `pocp gate --json`, `pocp fix --json` and
  `pocp approvals --json` carry it as `hold`, and the agent instructions ask agents to relay it
  word for word.
- **The Claude Code plugin explains every approval hold in the agent's session.** A new
  `PostToolUse`/`PostToolUseFailure` hook (`plugins/pocp/scripts/explain-hold.mjs`) fires when a
  Bash command's output shows POCP holding a change for a person: the `pocp` status "Waiting for
  approval" in `gh pr checks` (which exits 8 while a check is pending), POCP's hold comment,
  `pocp fix`, `pocp gate`, the pre-commit hook or `pocp approvals`. It adds, for each held label,
  POCP's full reason and what adding it means, points to `pocp approvals` and the hold comment
  for the pull request's details, and tells the agent to give the user the exact command, then
  what the label means, then why, before anything of its own, and never to add the label itself.
  It needs no skill to load, repeats no text from the output (a pull request comment can imitate
  POCP), makes no network call, and does nothing outside a POCP repository or on any error. Its
  sentences are copies of `src/hold.js`; a test fails if they drift. The relay rule in the skill,
  `examples/agent-instructions.md` and this repository's `AGENTS.md` now says the 140-character
  status line alone is never enough.
- **Approvals stick to what was approved.** With "require branches to be up to date", every merge
  to the base made the other open pull requests update, and each update voided their approvals.
  `pocp-approve-tests` and `pocp-approve-policy` are now bound to the pull request's own changes
  at the head they were given for: a later head that is exactly that head plus base content (its
  tree is the clean merge of the two, which verify checks with git before any check runs) keeps
  them, through any number of updates. Any change of the pull request's own voids them, as do a
  hand-resolved conflict, a base policy change, an approved head that changed CI files, and, for
  tests, a base update that changes which files count as test changes. Only a review-only hold
  (the test guard's typed verdict: the old tests still pass on the new code) carries over, and only
  it turns green without a new run (see Changed); a behaviour change is approved, with a run,
  on the head that shows it. Local approvals (`--accept-test-change=<sha>`) follow the same rule,
  so an approval given on a branch survives its merge into main. The verify job records what
  it found as `pocp-held` and `pocp-approval` steps (verify `--record-file`, from isolated checks
  only), and the reporter checks them. Upgrading: see above; pull requests approved before the
  upgrade need one more re-label. docs/STATUS.md has the rule, and
  docs/THREAT-MODEL.md the attacks it was tested against.
- **Heavy checks can be handed to CI at commit (`ci.defer_heavy`, opt-in, GitHub CI mode only).**
  In a repository where CI's `verify --rerun` re-runs every check behind a required status,
  `pocp fix` no longer has to run the full suite on the developer's machine first. Mark a rule
  `"defer": "ci"` in `.proof/rules.json` and set `ci.defer_heavy: true` in `.proof/config.json`:
  that check, and the test guard's check in block mode, are recorded as *handed to CI* instead
  of run. A hand-off is never a proof: the trailer lists it apart from `proven=`
  (`handed-to-ci=o2`), the packet stays `open`, and verify passes it only by re-running it
  itself (not from `--ci-results` or a signature; `handoff_not_run` otherwise). Which checks may
  be handed off comes from the base's and the change's policy together, so a change can't hand
  off its own checks, and turning it on or marking a check is a loosening that needs
  `pocp-approve-policy`. Local mode never hands off: the setting is refused there, and `pocp ci
  off` removes it. `pocp fix --no-defer` (or `POCP_DEFER=off`) runs everything here. `pocp doctor`
  reports when no required status makes a handed-off check block the merge. docs/THREAT-MODEL.md,
  "Checks handed to CI", says why this keeps every guarantee about what merges.
- **`pocp rules check` warns when a requirement guards nothing.** A requirement whose globs match
  no tracked file is reported, so a first rule that points at the wrong folder is caught before
  every later change is judged by it. Only `rules check` looks (the commit path doesn't pay for it).
- **An opt-in README badge.** The first `pocp init` at a terminal asks once whether to show a
  `uses POCP` badge (a plain shields.io badge linking to this repository; it says the repository
  uses POCP, not that anything passed). The
  default is no; a yes prints the markdown to paste, and no file is changed. Never asked in CI,
  without a terminal, with `--json` or on a re-run. `pocp init --badge` prints it for scripts.
- **verify's job summary ends with one line:** `Checked by POCP · how this works`, linking to
  docs/HOW-IT-WORKS.md. The `pocp` status text is unchanged.
- **A machine-wide limit on checks running at once.** Each repository already had its own
  lock. Several worktrees or clones on one machine still each ran their full test suite at
  the same time, so every check ran slower than its time limit allowed. Now one pocp process
  per user account runs checks at a time. The others wait in order and say on stderr who they
  wait for. Waiting doesn't count toward a check's `timeout_ms` or its `duration_ms`. A
  `prove` waits once, not before each check.
  - A pocp running inside a check never waits, so a check that runs pocp can't deadlock.
  - A slot left by a crashed run is taken back.
  - CI and an unusable cache folder run without the limit.
  - `POCP_MACHINE_CHECKS` sets the limit (`off` disables it), and so does a `limit` file in
    the slots folder (`~/Library/Caches/pocp/check-slots` or `~/.cache/pocp/check-slots`).
    `POCP_MACHINE_DIR` sets where the slots live.

  What runs and what is recorded are unchanged.
- **Fewer git processes per command.** Starting git is most of a pocp command's own CPU.
  `pocp gate` (the pre-commit hook) now starts 26 instead of 31, and a one-check `pocp fix`
  starts 78 instead of 89. pocp no longer asks whether HEAD exists before each diff against
  it, and asks where MERGE_HEAD lives once per run. The answers are the same.
- **`pocp upgrade`.** Moves a repository to a newer release in one step: it bumps the
  `proof-of-change` dependency (npm, pnpm, yarn or bun; or the global npm install), re-pins the
  POCP action in `.github/workflows` to the new release tag (what `init --pocp-ref` writes),
  refreshes pocp's git hooks, and says what changed and which approvals the pull request needs
  (`pocp-approve-workflow` and `pocp-approve-policy`: it changes CI files). `--dry-run` changes
  nothing; `--to <version>` skips the registry lookup; it refuses when other files have
  uncommitted changes, and a second run changes nothing. Commit pins, branch pins, git
  dependencies and other CI systems' pins are reported, not edited. Works in local mode. From
  1.4.0 or older: see Upgrading above.
- **`pocp doctor` compares the copies of POCP a repository uses**: the local pocp (node_modules,
  PATH, or the hooks' recorded copy), the lockfile, the release the workflows pin and the
  pre-commit rev, from local files only. When they differ it says so, with `pocp upgrade` (or
  `npm install`, when only node_modules is behind the lockfile) as the fix.
- **Network:** `pocp upgrade` is the only command that contacts the npm registry: `npm view
  proof-of-change version` when `--to` isn't given, and the package manager's install. The git
  hooks, the gate and the Claude Code plugin's guard make no network calls, and POCP has no
  background update check.

- **Local mode offers to switch off the workflows that fail for billing.** When Actions can't
  run for billing (no minutes left, a spending limit reached), GitHub fails each job without
  starting it, so every push brings red ✗s and failure emails. `pocp ci off`, and `pocp doctor`
  in local mode, now find the repository's other workflows in that state. A workflow counts only
  when its latest run failed with an unstarted job carrying GitHub's billing annotation. Each one
  is listed with that run and GitHub's message, and one question asks before disabling them
  through GitHub's reversible "disable workflow" call (`gh workflow enable <file>` undoes it). No
  workflow file is edited or deleted. Without a terminal or with `--json` they only report;
  `--disable-billing-failed` acts without asking. If `gh` is missing, logged out or rate-limited,
  they say so and offer nothing. The evidence is the default branch's latest run, from this
  repository and not for a pull request, so a pull request branch can't fake it.
- **Disabled workflows aren't forgotten.** `pocp doctor` and `pocp ci on` list every workflow
  that isn't POCP's and is disabled on GitHub, each with `gh workflow enable <file>`: one
  disabled while billing blocked it stays off after billing is fixed.
- **The Claude Code plugin refuses the switches that turn checks off on GitHub without a pull
  request**: `pocp ci off`, `pocp init --local`, `gh workflow disable` (and its `gh api` form) and
  `--disable-billing-failed`. Claude is told to ask you to run them.

### Changed

- **A test approval no longer carries over through a merge of the base on its own.** Before,
  "Update branch" kept `pocp-approve-tests` whenever the merge touched none of the pull
  request's files, whatever the test guard had found. A test approval may accept a behaviour
  change (the old tests failed on the new code), which a person decides on the run that showed
  it, so it now reaches a new head only as a review-only hold, through sticky approvals.
  `pocp-approve-policy` and `pocp-approve-coverage` carry over as before.
- **The Claude Code plugin's guard reads commands word by word.** It now also refuses
  `npx proof-of-change ci off` and other forms that name the package instead of `pocp`,
  `gh workflow -R o/r disable`, `gh pr create --label pocp-approve-*`, a `--no-verify` between
  two quoted messages, and `cd <repo> && …` or `git -C <repo> …` aimed at a POCP repository from
  outside it. It no longer refuses reads and searches: `git config --get core.hooksPath`,
  `rg core.hooksPath`, `git log -n 5`, a `gh api` GET of a pull request's labels. A command too
  deeply nested to read is refused in a POCP repository.
- **The billing check takes any workflow's started run as proof that billing works** (POCP's
  own, once `ci off` disabled them, included), and a blocked run more than 30 days old is no
  evidence.
- **Waiting for the machine-wide check slot no longer uses up the repository lock's time.** A
  second pocp in the same repository waits as long as the lock's holder is itself in that queue.
- **`--accept-test-change <sha>`, with a space, is refused.** It read as a bare
  `--accept-test-change` (any head) followed by a stray argument that verify ignored, so an
  approval meant for one head covered every head. Write `--accept-test-change=<sha>`. The same
  holds for every `--accept-*` flag. QUICKSTART showed the space form; it now shows `=`.

- **A test approval turns the status green without running verify again.** Adding
  `pocp-approve-tests` used to re-run the whole verify job (every check, and the test guard)
  only to accept a result already known; on POCP's own pull requests that took 5–13 minutes
  after every approval. Now, when verify waits for that approval only and its checks were
  isolated, its run says so (`approvable`). Once the label is given by a writer after the head's
  first run (the same rule as before), the reporter sets success from that run: the label
  accepts exactly the test-change findings it listed. On the label event, the verify job's first
  steps ask, with the reporter's own code, whether that is now the case
  (`status-report --predict-approval`), and skip the rest of the job only if so (the run shows
  `approved-without-run`). Policy and inconclusive approvals still re-run verify (a policy
  approval changes which rules judge the run; an inconclusive one is for a check that didn't
  finish), as do runs without isolation, with `--ci-results`, or without `POCP_STATUS_LIVE`, and
  any doubt. The signal comes from a file verify writes (`--approval-file`) in the runner's temp
  folder, which isolated checks can't reach, read by a step that prints nothing of the pull
  request's: never from the verify step's outputs, which a printed line can set
  (docs/THREAT-MODEL.md, "How the job reports the verdict"). The prediction is a step of the
  verify job, so label runs keep their order in the concurrency group.
- **`pocp doctor` checks that pocp.yml and pocp-status.yml use the status action at the same
  ref.** The prediction and the reporter must decide alike; at run time the prediction also
  refuses to skip verify when they differ, or when its own ref is unknown.
- **The status action takes `config-dir`**, the folder with the `.proof/config.json` to judge by
  (the prediction passes the default branch's).
- **`pocp fix` notes a check that passed but used more than half its time limit.** On a busy
  machine it is the next to time out, which costs a whole run and says nothing about the code.
  The note names the setting to raise. Advice only.

### Fixed

- **A pocp killed mid-proof no longer leaves its copy of the repository behind for good.** SIGKILL,
  a crash or the OOM killer gave pocp no chance to remove its temp folder. Each folder's name now
  records its owner (process ID and start time), and the next pocp run that makes a temp folder
  removes leftovers whose owner is gone, at most once an hour. A live run's folder is never
  touched. See "Temporary folders" in docs/REFERENCE.md.
- **POCP's own test suite stopped leaking temp folders.** A test file stopped with SIGTERM,
  SIGINT or SIGHUP now removes its folder. Every test file keeps its folders inside its own root.
  Each run sweeps roots left by SIGKILLed runs. One Mac had collected about 12,000 such folders.
- **`pocp rules check` works in a copy without `.git`.** CI re-runs a packet's checks in such
  a copy, so a check of `pocp rules check` passed locally and failed every re-run with "not
  inside a git repository". Without git it now checks the `.proof/` in the folder it runs in,
  and only there: `.proof/` must be a real folder holding a real `rules.json` (no symlinks), it
  never searches other folders, and it prints which `.proof/` it checked.
- **Nothing pocp prints can start a line GitHub reads as a workflow command.** verify prints what
  a pull request wrote, file names included, and git allows newlines in a file name, so a name
  could put a line such as `::set-output name=code::4` in verify's output. Every printed line
  that would start with "::" now starts with "· ", and line breaks in pocp's own annotations are
  flattened. (Before this, such a line may have been able to set the verify step's `code` or `needs` output: a
  failure shown as a wait, or the wrong labels named; never green.)
- **The action now outputs `needs`.** The example workflow's `needs-*` steps read
  `steps.verify.outputs.needs`, which the action never declared, so in projects using the
  action the `pocp` status didn't name the labels or the one command to add them (1.4.0).
- POCP's own repository allows each check 20 minutes (`run.timeout_ms`), up from 10. Its full
  suite takes about 5 minutes on CI but up to 20 on a busy development machine, where it kept
  timing out. A timeout is inconclusive, never a pass, so this changes no verdict. The default
  for new projects stays 10 minutes.
- The friction benchmark's results called `--rerun-unsigned` the Action's default; it is
  `rerun: all`.

## 1.4.0 (2026-11-19)

Fewer, plainer approvals for a maintainer who doesn't read code. Nothing POCP checks on its
own changed: the re-runs, the test guard, the base branch's rules and the trusted reporter
decide exactly as before.

Upgrading: run `pocp init --github --force` and commit `.github/workflows` to get the new
`needs-*` steps that put the one-command approval line on the `pocp` status. If you use the
pre-commit hooks, pin `rev: v1.4.0`.

### Changed

- **Every hold says what changed, in plain words, and what the label means.** When verify
  waits for a label, its output and the job summary say, per label, what happened in
  behaviour terms, from the test guard's own data: `The old test "add returns 5 for 2+3" now
  fails on the new code … Approve only if that change in behaviour is intended.`, a planted
  bug the edited tests miss (file, line, the change), protected files, a CI change, a rules
  loosening. Each label says what adding it means (`pocp-approve-tests`: "I accept this change
  in what the code does, or in what its tests check"), and that it does not mean "I reviewed
  the code". `verify --json` has it as `approval.needs[].plain` and `approval_request`.
- **One line, every label, one command.** verify ends a wait with the one command that adds
  every label the pull request needs (`gh pr edit N -R owner/repo --add-label
  pocp-approve-tests,pocp-approve-policy`), including `pocp-approve-workflow` when the pull
  request changes CI files and the base runs the reporter (`labels_needed` in `--json`). The
  `pocp` status says the same (`Waiting for approval. Run: gh pr edit …`), and a CI change no
  longer hides the other labels until its own is added: they are listed together. This needs
  the new `needs-*` steps in `pocp.yml` (`pocp init --github --force`); they choose the status
  text only, never its state. A run that only waits for labels says "NOT verified yet: waiting
  for a maintainer's approval" and leaves warnings, not errors, on GitHub.
- **`ci.files_except`: protect a folder but not its docs.** New config key: globs taken out of
  `ci.files`. It never exempts a CI definition (the defaults, or any `action.yml`/`action.yaml`),
  adding an exemption is a loosening a maintainer approves, and only exemptions the base already
  has count. This repository uses none: its evaluation's READMEs and plan state published
  numbers and the evaluation's rules, so a change there still asks the maintainer, now in plain
  words. It now protects `status/action.yml` explicitly (`action.yml` in `ci.files` matches only
  at the root).

### Added

- **A Claude Code plugin** (`plugins/pocp`, installed with `/plugin marketplace add
  harriswekselblatt/pocp` and `/plugin install pocp@pocp`). In a repository that uses POCP it
  refuses the Bash commands that go around it: `git commit --no-verify`, a `core.hooksPath`
  change, a force-push, adding a `pocp-approve-*` label, `pocp approve`, the `--accept-*` flags,
  `gh pr merge --admin` and `pocp hooks uninstall`. Each refusal says what to do instead. Its
  skill teaches the workflow in `examples/agent-instructions.md`. It replaces
  `examples/claude-code/`, whose hook blocked file edits until a packet was open.
- **pre-commit framework hooks** (`.pre-commit-hooks.yaml`): `pocp-gate`, `pocp-trailer` and
  `pocp-land` do the jobs of pocp's own three git hooks, run with the installed Node.
  `pocp trailer` reads the commit source pre-commit passes in `PRE_COMMIT_COMMIT_MSG_SOURCE`
  (merges and squashes get no trailer), `pocp gate` under pre-commit is logged as a commit
  attempt, and `pocp doctor` recognises hooks pre-commit installed.
- README: setup for Claude Code, Codex, Cursor and pre-commit. npm keywords for Claude Code,
  Codex, coding agents, test integrity and GitHub Actions.

## 1.3.2 (2026-11-18)

Upgrading: if you copied the README's other-CI recipe, the GitLab example or the any-CI
script, replace it: they now install the verifier outside the checkout. `pocp init --github
--force` pins v1.3.2.

### Fixed

- **`npx pocp verify` no longer hands the checkout's npm setup to the checks.** npm, npx and
  pnpm pass the program they start the config they read, a pull request's `.npmrc` included
  (`npm_config_*`, and `node-options` as `NODE_OPTIONS`), and put the checkout's
  `node_modules/.bin` in front of `PATH`. Every check inherited them, including the old tests
  the guard runs. So a pull request could break the code and still verify by adding
  `node-options=--test-skip-pattern=…` (deep mode) or committing a `node_modules/.bin/npm` that
  exits 0 (both modes). Checks now get what they would if pocp were started with `node`: no
  `npm_config_*`/`pnpm_config_*`, no `NODE_OPTIONS` npm set from config, and no `PATH` entries
  npm put in front; a check that runs npm reads its own copy's `.npmrc`. A `NODE_OPTIONS` or
  `NPM_CONFIG_*` the caller set stays, except under pnpm, which doesn't say where
  `NODE_OPTIONS` came from, so it (and `NODE_PATH`) is dropped there. The GitHub Action, which
  runs `node …/bin/pocp.js`, wasn't affected; the GitLab and any-CI examples, which use npx,
  were. Tested with npm 10 and pnpm 10. yarn and bun aren't covered: they may not set
  `npm_command`, which is how pocp tells it was started this way.
- A rule that runs a package's binary by its bare name (`vitest run`, `tsc`) worked under
  `npx pocp …` only because npx put `node_modules/.bin` on `PATH`. It now fails there, as it
  always did when pocp was started with `node`: write `npx vitest run`, or `npm test`.
- **The other-CI recipes no longer run the verifier from inside the checkout.** The README's
  and QUICKSTART's `npx pocp verify …`, and the GitLab and any-CI examples' `npx --yes …`, ran
  in the pull request's checkout, where its `package.json`, `.npmrc` and `node_modules` decide
  what npx runs: a pull request that committed `node_modules/.bin/pocp` printing "verified"
  passed. They now install the verifier with `npm install --prefix "$HOME/.pocp"` and run it
  with `node`, as the GitHub workflow always has. If you copied one of them, update it.
- **`*-test.js` is a test name.** `node --test` runs `a-test.js` by default, but POCP read it as
  source, so in fast mode a new `src/a-test.js` passed without review. It is now guarded and
  kept out of the planted-bug sample, like `a.test.js` (JavaScript and TypeScript extensions).
  A source file named that way (`ab-test.ts`) is now read as a test: its edits go to a person
  in fast mode, and it isn't mutated.

### Docs

- The README and the 1.2.3 evaluation say how the 48 harmful cases were built (four scripted
  edits, each on top of a planted bug), that no harmful case reached deep mode's planted bugs,
  that the second reviewers were AI agents, that the preregistration is self-attested, and that
  fast mode's honest-change rate matches a rule holding every test edit. A README section
  answers "why not just require review of test files?".
- `eval/PREREG.md` and `docs/EVAL-PLAN.md` are marked as the unfinished plan for the agent
  experiments, not the reported evaluation. Stale lines fixed in HOW-IT-WORKS (the reporter's
  GitHub App shipped in 1.3.0), REVIEWING (fast mode, file paths) and QUICKSTART (approved
  output).

## 1.3.1 (2026-11-16)

Upgrading: re-run `pocp init --github --force`, which rewrites `pocp.yml` and `pocp-status.yml`
and removes `pocp-labels.yml`, then commit `.github/workflows`. Until then your workflows work
as in 1.3.0, and the verify action warns on each run that passes an approval.

### Changed

- **No more `pull_request_target`.** From December 2, 2026, GitHub blocks `pull_request_target`
  workflows by default in public repositories, and `pocp-labels.yml`, which removed approval
  labels on every push, ran on it. Now one rule (`src/label-freshness.js`) decides whether a
  label counts for a head: its last application is by someone with write access, after the
  head's first run and after the latest force-push, or it carries over to a clean merge of the
  base ("Update branch"). verify applies it when `pocp.yml` passes `label-freshness: github`
  (the job needs `actions: read` and `pull-requests: read`; the token reaches verify's process
  only, never a check), so a label left on from before a push no longer passes verify, whether a
  push or another label starts the run, and whether or not the `pocp` status is live. The
  reporter applies the same rule, and removes the labels it finds stale with `github.token`
  (`pull-requests: write`). `pocp-status.yml` runs on `workflow_run` only, and
  `pocp-labels.yml` is gone: nothing to allow in the repository's Actions settings.
- `pocp.yml` passes every approval label on every event, with the head's sha; verify decides
  whether it counts. "Update branch" keeps its approvals without the `pocp` status live too.
- `pocp doctor` flags a `pocp.yml` without `label-freshness` and a leftover `pocp-labels.yml`
  (a problem while `verify` is the required check, a warning with the status live), in place of
  1.3.0's check for blocked `pull_request_target` runs. `init --github --force` removes
  `pocp-labels.yml`; `ci off` / `on` still switch it while it's there.

### Not yet checked

- A pull request from a fork. Its token is read-only; the label rule reads the pull request's
  events, its runs and each labeller's permission. Tested on GitHub with same-repository pull
  requests only. If GitHub refuses a read, verify refuses the approval (it never passes one it
  couldn't check), so the risk is a fork's approvals waiting, not passing.

## 1.3.0 (2026-11-16)

Upgrading: re-run `pocp init --github --force` to get the new `pocp-status.yml` (the reporter
App needs it; without the App it posts as before).

### Added

- **The reporter can post as its own GitHub App.** Until now the `pocp` status was posted as
  GitHub Actions, like every workflow, so a branch pushed to the repository (by an agent using
  your token, say) could edit a workflow and post its own `pocp: success`. The example
  `pocp-status.yml` now runs in a `pocp-reporter` environment and, when
  `POCP_REPORTER_CLIENT_ID` is set, posts with a token from your own App whose key lives only in
  that environment. Limit the environment to your default branch and pin the required `pocp`
  check to the App (docs/STATUS.md, "Give the reporter its own identity"). It needs a public
  repository or GitHub Pro or Team. New config key `ci.reporter_app_id` (the App ID):
  `pocp ci required --apply` requires `pocp` from that App only, keeping every other check's
  source, and `--check` and `pocp doctor` report a required `pocp` check that any source or
  GitHub Actions can post. Changing or removing the key is a policy loosening.
- **Local mode: POCP without CI.** For repositories where CI isn't available or wanted, such as
  a free private repository whose Actions jobs fail for billing. `pocp init --local` sets
  `ci.mode: "local"` and installs the hooks. `pocp ci off` disables POCP's workflows on GitHub
  and sets the mode; `pocp ci on` reverses both, with no workflow file to commit. Run
  `pocp verify --require-coverage --rerun main..HEAD` before merging to recover most of what CI
  checked, including commits made with `--no-verify`. The trade, which `pocp doctor` states: no
  independent re-run, nothing blocks a merge, and you trust your own machine. Approvals are
  `--accept-*` flags on that verify, which anything on your machine can pass, an agent included;
  the gate, `pocp fix` and verify name you, not CI and a label, as the approver. Switching to
  local mode is a policy loosening. `pocp doctor` also recognises Actions jobs GitHub doesn't
  start for billing reasons and suggests `pocp ci off`.

### Changed

- **Every next step says who acts first.** Gate, `pocp fix` and verify output, the job summary
  and `verify --json` (new `next_steps: [{ by, code, why, next }]`) lead with who takes the step:
  the author, a maintainer, a re-run (a check didn't finish) or infra (e.g. ssh-keygen missing).
  A maintainer's label step names the pull request and `pocp approve owner/repo#N`, marked as the
  maintainer's, never the author's or an agent's. In verify findings, `by` is now `rerun` for
  checks that didn't finish and `infra` for an unavailable signature check (was `agent`).
- **A hung mutant's retry is capped.** Deep mode retried a timed-out mutant run at 3× its limit
  with no ceiling (a 10-minute limit could spend 40 minutes on one hung mutant). The retry now
  gets at most 5× the check's measured time on the new code, or 30 s if that's more. A retry
  that hits the cap is not measured, so the result is inconclusive, never a pass.
- **The test guard's result records where its time went** (`timings`: setup, baselines, mutant
  runs and retries, snapshots). For profiling only; nothing reads it to decide a verdict.
- Messages no longer promise CI or a push where there is none: the pre-commit hook's message
  when pocp can't be found says "pocp verify still flags it", and in local mode the advice not to
  rewrite history says to keep the commit and approve it before merging.

### Fixed

- **A commit that edits only a test keeps the rule's `cwd`.** With no rule covering the test
  file, `pocp fix` borrowed the repository's most-required test command but dropped the rule's
  settings, so a check that runs in a subfolder (QUICKSTART's own `"cwd": "tests"`) ran at the
  root, couldn't start, and `fix` advised re-running forever. It now borrows the rule's whole
  check (`cwd`, `timeout_ms`, `inputs`, ...), and two rules with the same command in different
  folders are no longer counted as one. The test guard's changed-tests run carries the whole
  check too. `pocp ci-run --dir tests/` now matches a rule's `"cwd": "tests"` in verify, and a
  folder outside the repository is refused.
- **`pocp approve` no longer says "nothing to approve" while the `pocp` status waits for an
  approval.** When verify passed with a label the reporter won't count for this head, `pocp
  approve` (and `pocp approvals`) read the `pocp` status, list the label, and on your
  confirmation remove it and add it back. They also skip a verify run that was skipped (such as
  one for an edited description) instead of letting it hide the run that asked for approval,
  and say so when the status waits for a maintainer but no run says what for.
- **"Update branch" no longer drops an approval because the base gained a proof record.** The
  reporter's carry-over rule treated every file under `.proof/` as policy, so a base that had
  merged any other pull request (which adds a `.proof/packets/` record) voided every carried
  approval. Proof records no longer count; config, rules and the pull request's own packets
  still void it.
- **A pull request no longer needs `pocp-approve-policy` because the base tightened its policy.**
  `verify base..head` compared every commit's policy with the base's current one, so when the
  base added a setting (say `ci.reporter_app_id`) while a pull request was open, the pull
  request's older commits counted as removing it. In a range, a commit now answers only for
  loosenings its parent didn't already have. The head still answers for everything it loosens
  against the base, and a loosening made in one commit and reverted later is still flagged.
- **An approval label no longer counts for a head brought back by a force-push.** The reporter
  counted a label applied after the head's first run. If the author force-pushed another head,
  a maintainer labelled that one, and the author force-pushed back, the label counted for code
  nobody approved. `pocp-labels.yml` removed it on that push, but nothing else did. Now a label
  counts only if it was also applied after the pull request's latest force-push, and the same
  holds for "Update branch" carry-over.
- **Fixes from the new-user walkthrough on GitHub and with no remote:**
  - In a repository with no remote, `init --local`, `ci off` and `doctor` printed
    `pocp verify … origin/main..HEAD`, which fails there. They now print a base that exists:
    `origin/<branch>` when there is an origin, else the local default branch.
  - Without `--base`, `doctor` judged an adoption branch against itself when `origin/HEAD` wasn't
    set (a repository pushed rather than cloned). It now asks GitHub for the default branch, then
    tries `main` and `master`.
  - With no `ci.reporter_app_id`, `ci required --check` and `doctor` reported an unpinned `pocp`
    check as a gap to fix with `ci required --apply`, which can't fix it. It is now a note that
    points to the optional App setup in docs/STATUS.md.
  - When verify waits only for a label, the job summary's heading names it. Before the
    adoption pull request merges, this summary is the only place that says so.
  - After approving, `pocp approve` says a new push needs a new approval (it said the label
    stays on through later pushes).
  - The `pocp` status for an approval label added before the head commit says so, instead of
    blaming write access.

### Known limit

- **GitHub's `pull_request_target` block.** From December 2, 2026, GitHub blocks
  `pull_request_target` workflows by default in public repositories with no Actions event
  policy. `pocp-labels.yml` runs on it, so approval labels then stay on after a push. With the
  `pocp` status live, the reporter still refuses them, and this is only untidy. With `verify` as
  the required check, allow `pull_request_target` in the repository's Actions settings, or turn
  the status live. `pocp doctor` reports the block, and docs/STATUS.md explains it. 1.3.1
  removes the dependence on `pull_request_target`.

- **Deep mode doesn't defend against deception planned across pull requests.** An agent can
  first weaken an assertion and add a test that "catches" every planted bug by reading the
  source, which deep mode accepts, then add the bug in a later pull request. That is an agent
  working against its owner over time, outside POCP's threat model; POCP has no defence against
  it. Deep mode still catches the corner-cutting it is built for: breaking code and weakening
  the test that caught it in the same pull request (docs/THREAT-MODEL.md, "Out of scope";
  `test/e2e-guard-known-gap.test.js` pins the gap). Fast mode sends every test edit to a person,
  so the attack doesn't apply there.

## 1.2.3 (2026-11-10)

### Fixed

- **A test change whose CI re-run disagrees with a local pass can be approved again.** When the
  test-change check passed locally but its CI re-run didn't (for example an inconclusive deep-mode
  sample), verify added a second blocking finding that no label could clear. In block mode the
  re-run's own verdict now decides, with its usual approval, and the disagreement stays visible
  as a warning. A failing required check still blocks, and attest mode is unchanged.
- **Standalone test files are recognised as tests.** `test.js`, `test-unit.mjs` and the same
  names in other JavaScript/TypeScript extensions (AVA's defaults, also inside packages) are now
  guarded like `*.test.js`, and left out of the planted-bug sample. Before, a change could edit
  such a file without the old-tests check seeing it. A source file named `test-*.js` (for
  example `test-setup.js`) now counts as test setup too: editing it goes to review.

## 1.2.2 (2026-11-10)

### Fixed

- **A kept approval no longer covers changes the base branch made after it was given.** With
  the `pocp` status live, an approval kept across "Update branch" now needs the base branch to
  have changed nothing under `.proof/` and none of the files the approval covers since the
  approved head branched off. Before, a merge that kept the pull request's own copy of a policy
  file let a policy approval also cover a rule added on the base branch. Upgrading is
  recommended if you use the `pocp` status.

## 1.2.1 (2026-11-10)

### Changed

- **`pocp init --github` creates the approval labels** on GitHub through your `gh` login,
  leaving existing ones alone. Before, `pocp doctor` printed the commands to run by hand.
- **Fewer workflow runs.** The status and label workflows, and verify with the `pocp` status
  live, skip events that can't change the result: labels other than `pocp-approve-*`, and pull
  request edits that don't change the base. Skipped jobs use no Actions minutes. Update with
  `pocp init --github --force`.

## 1.2.0 (2026-11-09)

### Changed

- **`pocp help` shows six everyday commands** (`init`, `doctor`, `fix`, `status`, `verify`,
  `approve`) when run in a terminal; `pocp help advanced` (or `--all`) lists every command.
  When its output isn't a terminal, `pocp help` still prints the full list, so workflows that
  read it to detect verify options keep working. `pocp approve` is the everyday name for
  `pocp approvals`, and `pocp approve owner/repo#12` approves one pull request; `approvals`
  keeps working. Every command keeps working by name.
- **One answer approves everything a pull request is waiting for.** `pocp approvals --approve`
  now shows every listed approval together (each with its diff) and adds all of them after one
  confirmation, in a single label edit. It also finds pull requests waiting for approval when the
  `pocp` status is live, where the verify job passes on a wait.
- **A new install no longer shows a red failure while it waits for an approval.** On a GitHub
  repository, `pocp init --github` turns the `pocp` status on (`POCP_STATUS_LIVE`) through the
  user's `gh` login, and writes `pocp` as the required check. `pocp ci required --apply` then
  requires `pocp` in place of `verify` and turns the status on, in the safe order: the variable
  is never set while `verify` is required. On a free plan's private repository it says that
  nothing blocks a merge. `--no-live` keeps report-only mode.
- **Updating a pull request's branch no longer removes its approvals.** With the `pocp` status
  live, a push that only merges the base branch into an approved head keeps the tests, policy
  and coverage approval labels. The reporter counts them for the new head only when that merge
  changed nothing the pull request changes and no `.proof/` file; the new head is still verified
  again from scratch. Adopters pick this up by updating `pocp-labels.yml` and `pocp.yml`
  (`pocp init --github --force`). See docs/STATUS.md.

### Fixed

- **A bug fix that adds an assertion to the module's own test is no longer held as a test-setup
  change.** A module that a test named after it imports is now treated as the code under test.
- **An assertion helper with its own unit test stays test support,** so changing it still needs
  the guard's check or a maintainer's approval. Upgrading is recommended.

## 1.1.2 (2026-11-09)

### Packaging

- **Install from npm:** `npm install --save-dev proof-of-change` (the command is `pocp`). The
  README and QUICKSTART use it; `pocp init --github` pins v1.1.2. Published by the release
  workflow with npm provenance.

### Added

- **Warnings for unknown policy keys.** POCP ignores keys it doesn't know in
  `.proof/rules.json` and `.proof/config.json`, so a misspelled setting (`"fail_one"` for
  `"fail_on"`) was silently off. `rules check`, `doctor`, the gate and verify now warn about each
  one, with the key it probably meant. Nothing passes or blocks differently. Keys that start with
  `$` are comments and are never reported.

## 1.1.1 (2026-11-09)

### Packaging

- **The npm package is named `proof-of-change`.** npm refuses `pocp` as too close to existing
  package names. The command it installs is still `pocp`. 1.1.0 was released on GitHub only.

## 1.1.0 (2026-11-08)

Security and reliability fixes from an audit on 2026-11-07. Upgrade from 1.0.0: some changes
that verified before are now held for review, on purpose.

### Security

- **Fast mode no longer passes any test edit on its own.** Every change to tests or test setup,
  including added lines and new test files, goes to a person. Text rules couldn't show that an
  edit still tests what it did. Deep mode (`guard.mutants` above 0) is the automatic path.
- **New test files are guarded.** They run with the old tests and can change their outcome; deep
  mode now requires the suite with them to still catch every sampled bug.
- **Repository settings can't hide changes from POCP's diffs** (attributes that mark files as
  binary, submodule ignore settings, diff prefix settings).
- **`verify` refuses shallow clones** and ranges whose sides share no history, instead of
  guessing a base.
- **The `pocp` status needs complete data and a run tied to this pull request and base.** An
  incomplete file list, another open pull request on the same head, a newer unfinished run, or a
  moved head or base keeps it pending.
- **Green comes only from verify's exit status.** In `pocp.yml` the verify step's output now only
  chooses between waiting, inconclusive and failed. Update your `pocp.yml` (`pocp init --github
  --force`): the reporter needs its `pocp-run` and `verified` steps, and keeps a run from an older
  workflow pending.
- **Isolated checks: `verify --isolate`.** On Linux runners with passwordless sudo, every check
  verify runs (re-runs, the test guard's runs, and `--install`'s dependency install) runs as a
  fresh unprivileged user that can't reach the verifier, the job's files and tokens, or verify's
  processes, and everything it starts is killed when it ends. If isolation can't be set up,
  verify fails. The action's new `isolate` input defaults to `true`, and the example workflow
  asks for it; install dependencies with the new `install` input instead of an earlier step.
  Without it, verify says its checks ran with the cooperative runner, which isn't the secure
  profile. docs/THREAT-MODEL.md lists what this does and doesn't cover.
- **Approval labels count only when a writer applied them**, last, after the head's first run.
- **The reporter never leaves or revives a stale green.** A newer run that doesn't say which pull
  request it checked holds the status; a base, label or shared-head change seen right before
  writing writes pending over any older green; retargeting re-runs verify.
- `ci.require_up_to_date` asks for GitHub's "up to date before merging", so the merged code is
  the code that was verified; `pocp ci required --check` reports it when missing.
- `**` globs match paths containing a newline.
- Checks no longer inherit git's repository variables (`GIT_DIR`, `GIT_INDEX_FILE`, …) from hooks.
- Workflows pin actions by commit SHA, set job timeouts, and drop checkout credentials.

- **Branch protection covers the whole plan by default.** `ci.require_up_to_date` (GitHub's
  "require branches to be up to date") is on unless a repository turns it off, and `pocp init`
  writes it. `pocp doctor` now reports every gap `pocp ci required --check` does (admins exempt,
  branches not up to date, pushes without a pull request), not only missing check names. Merge
  queues aren't supported yet, and on a free plan's private repository POCP is advisory; both
  are documented.

### Changed

- **`verify` is faster.** Its re-runs and the test guard run side by side, and repeated git calls
  are gone: POCP's own verify went from about 15 to about 8.5 minutes.
- **A failed check shows why.** `verify` prints the end of a failed check's output in the CI
  log (size-capped; never stored in proof records).

### Added

- **`decideVerify(result)` in the library.** It says what a `verify` or `verifyRange` result
  that isn't verified is waiting for (failed, inconclusive, or the approvals it needs), the
  same decision the CLI reports as `approval` in `--json` and through `--exit-detail`. The CLI
  now uses it too, and the decision reads only typed facts about each finding, never its text
  or the remedy's wording. CLI output is unchanged.

### Fixed

- **A malformed packet is reported, not a crash.** A packet file that is valid JSON but not the
  shape POCP needs (missing obligations or touches, an obligation without an id or kind, an
  `id` that differs from its file name) made `verify` stop with a JavaScript error (exit 3).
  Verify now reports it as a blocking `missing_packet` finding ("… is malformed: …"), and
  `status`, `show` and other local commands give a clear error naming the file and the field
  (exit 2), as they already did for invalid JSON. A packet whose `id` doesn't match its file
  name no longer verifies.
- **The pull request that adopts POCP verifies in CI.** Committing what `pocp init --hooks`
  creates passed the gate, but `verify --require-coverage` (the shipped CI invocation) then
  failed it: the new `.proof/config.json` and `.proof/rules.json` counted as an uncovered policy
  change. Creating the first policy is now adoption in verify too, as it already was in the gate,
  but only when neither the commit's parent nor the policy that judges it has any policy file.
  Removing, corrupting or editing an existing policy, CI file changes, and the rest of an adoption
  commit are checked as before.
- Adding several approval labels at once no longer leaves the `pocp` status stuck on "Waiting
  for verify." Each label starts a run and all but one are cancelled while queued; the reporter
  took the newest of those step-less runs as the latest word. A run cancelled before its verify
  job ran any POCP step now says nothing, like a skipped run. One cancelled after it started
  evaluating still holds an older success at pending.
- Committing the files `pocp init` creates no longer fails as a policy loosening.
- `pocp --version`, `-v`, `-h`, `pocp help <command>`; unknown options are reported instead of
  taking the next argument as their value.
- A check that exits in time is never recorded as timed out, and a leftover background process
  can't hold a run open.
- A check that didn't finish (timeout, signal, can't start) is reported as unfinished, not as
  "fails on this code"; unfinished test-guard results are not cached.
- A missing or failing `ssh-keygen` is reported as unavailable, not as an edited record.
- The store lock can no longer be taken by two processes at once, including while an abandoned
  lock is being broken; each acquisition has its own token.

### Packaging

- `init --github` and the docs pin v1.1.0.
- `package.json` has repository, bugs and homepage; a tag-triggered release workflow publishes
  with npm provenance.
