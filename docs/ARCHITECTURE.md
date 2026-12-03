# Architecture

How POCP's source is organized, and the rules that keep it that way. [SPEC.md](../SPEC.md) is
the protocol; this is the code.

## Layers

```
bin/pocp.js            the executable: runs src/cli.js and turns unexpected errors into exit 3
src/cli.js, cli-args   parse arguments, help and version, build the engine, dispatch to a command
src/commands/<name>.js one file per command: run({ cmd, rest, flags, json, obligations, engine })
src/cli/shared.js      what commands share: text and --json output, error text, building the engine
src/engine.js          createPocp(): the engine, one instance per repository
src/engine/            parts of the engine, each built by a factory createPocp calls
src/*.js               the domain and adapters the engine uses (below)
```

A layer uses only what's beneath it. Nothing in `src/` imports `cli.js`, and no module in
`src/engine/` imports `engine.js`.

## The engine

`createPocp(opts)` builds one engine for one repository: its store, runner, policy host and
caches. It returns the operations the CLI and library callers use: packets, proving, the gate,
trailers, verify, and misses.

Parts of the engine live in `src/engine/`, each made by a factory that receives exactly what it
uses:

| Module | What it does |
|---|---|
| `engine/context.js` | `createContext`: shared setup for one engine: repository root, store, runner, actor, events and locks; rules and config in force; host hooks; merge filtering; the staged, guard, landed and subject caches; and loading, saving and listing packets |
| `engine/gate.js` | `createGate`: decide whether the staged change may be committed, suggest a packet for uncovered files, and check an edit before it is made |
| `engine/deep.js` | `createDeep`: the deep check on a commit already made: whether it needs one, the names its result and a person's approval are saved under (by content), and running it |
| `engine/land.js` | `createLand`: trailer lines for proven packets that cover the staged files, and marking packets landed once their commit exists |
| `engine/misses.js` | `createMisses`: record a bug that escaped, link it to the packets that let it through (`blame`), close it with a rule whose check, replayed, catches it where it escaped |
| `engine/packets.js` | `createPackets`: packet operations: open a packet, add a check, widen what it covers, sync, mark ready, abandon, attest, defer to CI, evaluate one against a subject, and report status |
| `engine/policy-at.js` | `createPolicyAt`: policy as committed at a revision (rules, config and whether the repository is enrolled there), the policy that judges a commit against its base, the exception list for files left without a packet, and which CI definition files a change touched |
| `engine/prove.js` | `createProve`: run the outstanding checks for packets, reusing passing proofs for the same subject from any packet |
| `engine/range.js` | `createRange`: verify a range of commits (a pull request): each commit judged by the policy at its base, then the net change as one change, with the test guard run on the whole pull request |
| `engine/rerun.js` | `createRerun`: re-run checks on a commit's exact code in a clean checkout, the checks `verify.require_ci` lists, what a re-run says about each recorded proof, and recording a CI test step (`ci-run`) |
| `engine/verify.js` | `createVerify`: verify one commit: the policy that judges it, its packets and their proofs, the test guard for changes to existing tests, and the findings that decide the result |
| `engine/run.js` | `createRun`: run one check in a directory, the runner's identity and lockfile hash, signing, index flags that would hide edits, and the test guard's mechanical check with its result cache |
| `engine/shared.js` | Definitions several parts use (`PocpError`, `STAGES`, `SEVERITIES`, the run memo, CI-result and protected-file helpers), so none of them imports the facade |

`createPocp` builds the context, calls each factory in order, and returns the engine's API.

Rules for a part:
- **It gets its dependencies as arguments.** A factory's parameter list is exactly what it uses from the rest of the engine. Live readers (`config()`, `rules()`) are passed as functions, never as snapshots, and the options object is passed whole, so calls on it keep their receiver.
- **State stays with its owner.** Caches that live for one engine stay inside `createPocp` or the part that owns them, behind functions. They're never copied into another part.
- **Building a part does no work.** A factory only creates functions. It doesn't read policy, scan history or run checks. Only `createPocp` does work at construction (resolving the repository, reading the actor), as it always has.
- **The public surface is `createPocp`'s return value.** `engine.js` re-exports shared definitions under the same names and identities.

## Domain and adapters

| Module | Responsibility |
|---|---|
| `packets.js`, `obligations.js` | Packets and obligations: creating, widening, evaluating proofs against a subject |
| `rules.js`, `policy.js`, `schema.js` | Rules and triggers; the policy algebra (loosening, strict combination, blocking); known policy keys |
| `decision.js`, `finding.js`, `remedies.js` | What a verify result waits for, from typed findings; the words shown for each finding |
| `guard.js`, `guard-check.js`, `test-setup.js`, `mutants.js` | The test guard: which changes are test changes, and the mechanical check (old tests on new code, planted mutants) |
| `records.js`, `errors.js` | Shapes of records read back; one base error and the exit-code table |
| `git.js`, `store.js`, `workspace.js` | Git access, the `.proof/` store, snapshots and checkouts |
| `runner.js`, `isolate.js`, `run-result.js`, `output-tail.js`, `exit.js`, `machine-slots.js` | Running checks, isolated runs, how a run ended, cleanup, the machine-wide limit on checks at once |
| `sign.js`, `hash.js`, `trailer.js`, `glob.js` | Signatures, digests, commit trailers, globs |
| `status-report.js`, `approvals.js`, `ci-results.js`, `ci-github.js` | The trusted CI reporter, approval labels, recorded CI results, GitHub setup |
| `deep-store.js`, `deep-queue.js`, `ship.js`, `approve-local.js` | After the commit: saved deep results, approvals and the queue (in the git folder); the background worker and where each test change stands; the push gate (`pocp ship`); a person's approval in local mode |
| `init.js`, `doctor.js`, `fix.js`, `history.js`, `metrics.js`, `host.js` | Setup, health checks, `pocp fix`, history replay, metrics, host policy modules |

## Tests that hold it in place

- `test/golden.test.js`: what POCP prints and returns on fixed scenarios. A restructuring leaves every golden identical.
- `test/security-invariants.test.js`: the properties POCP must keep (the base judges the head, evidence is bound to content, and so on), checked by outcome.
