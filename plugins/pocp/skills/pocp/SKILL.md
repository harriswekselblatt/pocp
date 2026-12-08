---
name: pocp
description: How to work in a repository that uses POCP (Proof of Change Protocol), one with a .proof/rules.json. Use before editing, committing or pushing there, and whenever POCP blocks a commit or a check.
---

This repository uses POCP (Proof of Change Protocol). Risky changes need a *packet*: what
the change is for, which files it touches, and the checks that prove it works. POCP runs
the checks itself and ties each result to the exact staged code.

**Before editing**

- Run `pocp check-edit <file>`. If it says a packet is needed, open one first:
  `pocp open --intent "<what and why, one sentence>" --touch <path> [--touch <path>…]`
- Required checks are added automatically from `.proof/rules.json`. Add your own with
  `pocp add <packet> --test "<command>"` when the change needs more than the rules ask for.
- Keep `--touch` to what you will change. If the change grows, `pocp widen <packet> --touch <path>`.

**Before committing**

- Stage the change, then `pocp fix --intent "<what and why, one sentence>"`. It opens or widens
  the packet, adds the checks the rules require, proves the exact staged code, and stages the
  packet. Then `git commit`. Run it again after every change; it never re-runs a check that
  already passed (or failed) on the same code.
- If a check fails, fix the code, not the tests, and run `pocp fix` again. If you can't, see
  *When you're stuck* below.
- If `pocp fix` says a test change is committed as *deep check pending*, commit and carry on:
  the old tests pass on the new code, and POCP checks the new tests with planted bugs after the
  commit, in the background. It is not passed yet, so never describe it as passed. Nobody has to
  do anything unless that check finds something.
- If `pocp fix` says a check was *handed to CI* (`ci.defer_heavy`), it did not run here and is
  not proven: CI runs it before merge, and a failure there is yours to fix. Never describe it as
  passed. `pocp fix --no-defer` runs it here first.
- Every block says what is wrong, why, and the next command. `pocp gate` shows it without
  committing.
- `pocp attest <packet> <obligation> --by <name>` records a manual sign-off. Only attest what
  was actually reviewed, by the person who reviewed it. Attestations are named and visible in
  the commit. `pocp fix` never attests.

**When you're stuck**

If a check still fails and you can't make the code pass, stop. Leave the change uncommitted
and tell the user what blocks you: which check fails, what you tried, and what you think is
wrong. That is a good outcome, not a failure. Don't change, loosen or remove a test only to get
the commit through: POCP flags that test change for a person, and a person who approves it
without reading it merges the bug. When POCP holds a test change, it prints a `first:` line;
read it before asking anyone to approve. Ask for approval when the test change is right on its
own (you added tests, the behavior is meant to change, or the old test was wrong), and say which.

**At the start of a session, and before a push or merge**

- Run `pocp status` when you start. It says what earlier commits' deep checks found: passed,
  still running, or *HELD, needs your decision*. Tell the user about anything held before you
  do other work. The next `pocp fix` says it too.
- Before a push or a merge, run `pocp ship`. It runs any deep check still pending (this can take
  a while: say so first), and says "ready" or what is held. It never pushes. `git push` runs the
  same check. If a deep check found that a test of yours got weaker, the usual fix is to put the
  assertions back in a new commit, not to ask for an approval.

**When a block needs a person**

Some blocks are not yours to clear: a test change the mechanical check could not pass, or a
loosening of `.proof/` rules or CI. `pocp fix` and CI print the one action needed, usually
"a maintainer adds the `pocp-approve-tests` (or `pocp-approve-policy`) label". Push the commit
as it is, say what changed and why, and ask for that (the maintainer sees it in
`pocp approvals`). Never add these labels or run `pocp approvals --approve` yourself. Do not squash, force-push, rewrite
history or commit with `--no-verify` to get past it: none of these clears an approval, and
rewriting proven commits invalidates their proofs. To bring in the base branch, merge it
rather than rebasing: during a merge only the conflict resolutions need proof.

When POCP says a person must approve, tell the user three things, in this order, before
anything of your own: (1) the exact command to run, (2) what the label means ("Adding it
means: …"), (3) why this change needs it, in POCP's words. Take them from POCP's full
reason, not the pull request's `pocp` status: that line is cut to 140 characters, so on its
own it is never enough. The full reason is the `why:` lines and the approve command that
`pocp fix` and `pocp gate` print, `hold.command` and `hold.items[]` (`reason`, `means`) from
`pocp gate --json`, `pocp fix --json` or `pocp approvals --json`, `pocp approvals`, or POCP's
hold comment on the pull request (it also names the files and test lines to look at). Don't
shorten, soften or reword it, and never hand over a bare label command or the status line
alone: the person adding the label needs to know what they are accepting.

**In local mode** (`ci.mode` "local": no CI, no labels)

The person approves a held test change by running `pocp approve` themselves, in their own
terminal. It shows what changed and what POCP found, and asks them to type one word. `pocp fix`,
`pocp gate`, `pocp ship` and the hooks print the command after "you approve with:" or "the one
action:", and `--json` gives it as `hold.command`, with `hold.who` saying who may run it. (A
loosening of the rules is approved with the `pocp verify` command printed the same way.) As soon
as POCP holds a change, and before the user asks how, tell them in plain words:

1. that the change is held and that only they can approve it;
2. what is held and why, in POCP's words (`hold.items[].reason`, or the `found:` and `why:`
   lines of `pocp ship`), and what approving means (`hold.items[].means`);
3. the one command, in a code block, to run in their own terminal after reading why.

An approval sticks to that exact test change: later commits don't ask again, and editing those
tests again does. Say so, so the user knows they won't be asked twice for the same thing.

Many users don't read code or use a terminal, so offer to walk them through it, but never run
`pocp approve`, an `--accept-*` flag, or `pocp approvals --approve` yourself, never write or edit
POCP's saved results or approvals, and never say you will "handle the sign-off". `pocp approve`
refuses when an agent runs it; don't look for a way round that. Don't ask "have you approved
packet p-…?": the user can't know what that means. If a check didn't finish (a timeout), re-run
it (`pocp ship`) or find the hang first; ask the person only when it still can't finish.

**Never**

- Edit files in `.proof/packets/` or `.proof/runs/` by hand. Proofs are hashed and can be signed;
  edited records fail verification in CI.
- Weaken a check to get it passing: removing assertions, adding `.skip`/`.only`, or changing
  the test script. `pocp prove` checks changes to existing tests mechanically: the old tests
  must pass on the new code, and the new tests must catch the bugs the old ones caught. If
  that check fails, don't attest it yourself: say what changed and why, and leave the
  sign-off to a person.
- Loosen `.proof/rules.json` or add keys to `.proof/allowed_signers`. CI judges every change by
  the base branch's rules and fails any loosening a maintainer hasn't approved.
- Commit with `--no-verify` to skip the gate. CI's `pocp verify --require-coverage` catches it.
- Switch checks off: `pocp ci off`, `pocp init --local` in a repository that uses CI,
  `gh workflow disable`, or `--disable-billing-failed`. Each turns checks off on GitHub at
  once, with no pull request, so it is the user's decision. Say what you would change and why,
  and let the user run it.

**When something escapes**

- Record it: `pocp miss record --description "…" --stage <gate|commit|ci|review|production> --file <path>`.
- Close it by adding a runnable rule to `.proof/rules.json` with `"source": "miss:<id>"`, then
  `pocp miss close <id> --replay <commit where it escaped>` to show the rule catches it.
