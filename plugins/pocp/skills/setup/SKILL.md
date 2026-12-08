---
name: setup
description: Set up POCP (Proof of Change Protocol) in a repository that doesn't use it yet, one with no .proof/rules.json. Use when the user runs /pocp:setup, asks to set up POCP, or asks how to stop coding agents from editing or weakening tests to make CI pass.
---

Set up POCP in this repository with the user. POCP checks that the tests a change was supposed
to pass actually ran on the exact code being committed and merged. When a change edits existing
tests, it runs the old tests on the new code and holds risky test edits for a person. Work through
the steps below in order. Ask before anything that commits, pushes or changes GitHub settings.

**1. Check where things stand**

- If `.proof/rules.json` already exists, POCP is set up. Run `pocp doctor` (or
  `npx pocp doctor`), report what it says is missing, and stop here.
- POCP needs a git repository, Node 20 or later and a POSIX shell. Check with
  `git rev-parse --show-toplevel` and `node --version`. If something is missing, say what and stop.
- If the working tree has uncommitted changes, ask the user to commit or stash them first.

**2. Find the test command**

Look for the command that runs this project's tests: `scripts.test` in `package.json`, `pytest`,
`go test ./...`, `cargo test`, a `make test` or `make check` target, or a CI workflow that runs
tests. Show the user the command you found and the source folders it covers, and confirm both.
If there are no tests, say that POCP needs a check to run and stop.

**3. Ask where the checks run**

Give the user these two options, one line each, and let them choose:

- **GitHub CI** (`pocp init --hooks --github`): CI re-runs every check on a clean machine and can
  block merges. It needs a GitHub `origin` and a logged-in `gh`, and costs about one extra test
  run of Actions minutes per pull request.
- **Local only** (`pocp init --local`): the git hooks on this machine are the gate. Nothing runs
  in CI and nothing blocks a merge.

**4. Ask how hard to check test edits**

This is a separate choice from step 3. Time one full run of the test command from step 2 (ask
first if it is slow or touches anything outside the repository), then give the user both options in
a sentence or two each, and recommend one:

- **Deep** (`--deep`): when a change edits tests, POCP plants small bugs in the code and checks
  that the new tests still catch every one the old tests caught. A test edit that passes goes
  through with no one asked. It runs the full test check about 20 times per test edit (old and
  new tests on each planted bug, two at a time): about 5 minutes for a 30-second suite, in the
  background after the commit. In local mode a push waits for it if it hasn't finished; with
  GitHub CI, CI runs it before merge instead.
  **Recommend it when a full test run takes under about 30 seconds.**
- **Fast** (the default): every test change (edited tests, new test files, test setup) is held
  for the user to approve, even a good one. Recommend it when the tests are slower. It can be
  switched to deep later by setting `"guard": { "mutants": 10 }` in `.proof/config.json`, in a
  commit of its own.

**5. Install and initialize**

- Node project (a `package.json` at the root): `npm install --save-dev proof-of-change`, then use
  `npx pocp …`. Anything else: ask before running `npm install -g proof-of-change`, then use `pocp …`.
- With GitHub CI and a Node project, the dependency goes in its own commit before the adoption
  branch: the adoption pull request must carry only `.proof/` and CI files, and `pocp doctor`
  flags anything else in it. Ask the user, then commit `package.json` and its lockfile on their
  own (`git commit -m "Add proof-of-change"`).
- With GitHub CI, then make a branch: `git checkout -b adopt-pocp`.
- Run the `init` command the user chose, with `--deep` added if they chose deep mode. It creates `.proof/` and prints the test layout it found.
- With GitHub CI, fill in the toolchain and install command in `.github/workflows/pocp.yml` (the
  lines marked ▶) from what the project uses: CI runs every check on a fresh machine.

**6. Write the first rule**

In `.proof/rules.json`, replace `"requirements": []` with one rule that maps the source folders
from step 2 to the test command, and keep the rest of the file as `init` wrote it:

```json
"requirements": [
  { "id": "tests", "globs": ["src/**"],
    "obligation": { "kind": "test", "run": "npm test" } }
]
```

Use the real folders and command. Add `"cwd"` to the obligation if the command must run in a
subfolder. Then run `pocp rules check`: fix every problem, and treat a warning that a requirement
"matches no tracked file" as a mistake in the globs, not something to leave.

This first rule judges every later change, so the user decides it, not you. Show them the rule
as written, the command it runs, and a few of the files its globs cover (`git ls-files` filtered
by them), and ask them to confirm or correct it before you go on.

**7. Commit, with the user's go-ahead**

- Stage the changes and run `pocp fix --intent "Adopt POCP"`, then `git commit -m "Adopt POCP"`.
- With GitHub CI, push the branch and open a pull request only if the user says to. Once it has
  merged, `pocp ci required --apply` makes GitHub block merges until the `pocp` status is green.
- Finish with `pocp doctor` and tell the user what it reports.

**Never**

- Add `pocp-approve-*` labels, run `pocp approve`, or pass `--accept-*` flags. Approvals are the
  user's.
- Commit with `--no-verify` or change `core.hooksPath` to get past the gate.
- Write rules that cover nothing, or point a rule at a command that doesn't run the tests, just
  to get set up.

From then on, the `pocp` skill covers everyday work in the repository.
