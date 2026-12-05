// Running checks: one check in a directory (runObligation), the runner's identity and lockfile
// hash, signing, index flags that would hide edits, and the test guard's mechanical check with
// its file-backed result cache.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import * as g from '../git.js';
import { DEFAULT_EVAL_EXCLUDE } from '../mutants.js';
import { effectiveGuardGlobs } from '../guard.js';
import { isRunnable, obligationDigest } from '../obligations.js';
import { runGuardCheck } from '../guard-check.js';
import { randomId, sha256Hex } from '../hash.js';
import { buildEnv } from '../runner.js';
import { SLOT_ENV, acquireMachineSlot } from '../machine-slots.js';
import { matchAny } from '../glob.js';
import { pointEnvAtCopy } from '../own-code.js';
import { logFileName } from '../contain.js';
import { createLogDir } from '../workspace.js';

const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'Cargo.lock', 'poetry.lock', 'go.sum', 'Gemfile.lock'];

/** Check running for one engine, given the context it uses. */
export function createRun({ root, store, VERSION, config, runner }) {
  let realRootPath;
  const realRoot = () => {
    if (realRootPath === undefined) {
      try {
        realRootPath = fs.realpathSync(root);
      } catch {
        realRootPath = root;
      }
    }
    return realRootPath;
  };
  /**
   * What the guard's mechanical check runs for a packet: the required checks for the files it
   * covers (from the rules in force, so the change can't pick its own), and the source those
   * rules guard as the place to plant mutants. With no required check, the packet's own.
   */
  function guardInputs(packet, required) {
    const seen = new Set();
    const checks = [];
    const sourceGlobs = new Set();
    for (const r of required) {
      if (!isRunnable(r.obligation) || seen.has(r.digest)) continue;
      seen.add(r.digest);
      checks.push({ ...r.obligation, id: r.id });
      for (const gl of r.globs) sourceGlobs.add(gl);
    }
    if (!checks.length) {
      for (const ob of packet.obligations.filter(isRunnable)) {
        if (seen.has(obligationDigest(ob))) continue;
        seen.add(obligationDigest(ob));
        checks.push(ob);
      }
      for (const t of packet.touches) sourceGlobs.add(t);
      return { checks, sourceGlobs: [...sourceGlobs], from: 'packet' };
    }
    return { checks, sourceGlobs: [...sourceGlobs], from: 'rules' };
  }

  /** Local cache of guard results by everything that decides them (prove only; verify never reads it). */
  function guardCacheKey(ob, { subject, base, inputs, guardInfo, cfg }) {
    const files = new Set(ob.files);
    const changes = (guardInfo.changes || []).filter((c) => files.has(c.path) || (c.oldPath && files.has(c.oldPath)));
    return sha256Hex(JSON.stringify({
      v: 1, subject, base, ob: obligationDigest(ob), checks: inputs.checks.map((c) => [obligationDigest(c), c.cwd || null]),
      source: [...inputs.sourceGlobs].sort(), changes, links: cfg.snapshot.link, exclude: cfg.eval?.exclude || null, globs: effectiveGuardGlobs(cfg),
    }));
  }
  function guardCacheFile(key) {
    return store.kind === 'fs' ? path.join(store.dir, 'runs', 'guard-cache', `${key}.json`) : null;
  }
  function readGuardCache(key) {
    const f = guardCacheFile(key);
    if (!f) return null;
    try {
      const r = JSON.parse(fs.readFileSync(f, 'utf8'));
      // A result that didn't finish says nothing about the tests: never reused, including
      // entries written before such results stopped being cached.
      return r && typeof r.verdict === 'string' && !r.unfinished ? r : null;
    } catch {
      return null;
    }
  }
  function writeGuardCache(key, res) {
    const f = guardCacheFile(key);
    // Under load a run times out; caching that would make it stick until the code changes.
    // Nor one where the checks didn't run the copy's code: that depends on how the project is
    // installed, which the cache key doesn't see, so fixing the install must clear it.
    // Nor a commit-phase result (deep-pending): the full check has not run.
    if (!f || res?.unfinished || res?.pending || res?.own_code?.result === 'not-own') return;
    try {
      store.writeRun(`guard-cache/${key}.json`, JSON.stringify(res));
    } catch { /* the cache is best effort */ }
  }

  /** Run the mechanical check for one guard obligation. `rev` null means the staged index. */
  /**
   * In verify, pass `memo` and `subject`: the guard's runs then count toward verify's limit on
   * checks at once, and its new-code baseline is shared with verify's re-runs (memo.share).
   */
  async function guardCheckFor(ob, { packet, required, guardInfo, base, rev, cfg, known, onPass, seed, memo, subject, ciResults = [], phase }) {
    const { checks, sourceGlobs, from } = guardInputs(packet, required);
    const files = new Set(ob.files);
    const changes = (guardInfo.changes || []).filter((c) => files.has(c.path) || (c.oldPath && files.has(c.oldPath)));
    const res = await runGuardCheck({
      root,
      runObligation: memo ? (o, dir, x) => memo.limit(() => runObligation(o, dir, x)) : runObligation,
      // In verify, the guard's own slots match verify's limit (--jobs): with fewer, its old-tests
      // runs queued behind its new-code baseline instead of running alongside it.
      ...(memo ? { jobs: memo.jobs } : {}),
      share: memo ? (o, run) => memo.share(subject, o, run, ciResults) : undefined,
      base,
      rev,
      changes,
      checks,
      sourceGlobs,
      mutants: ob.mutants,
      // A check with no timeout_ms of its own runs with the config's: the guard's bounded
      // planted-bug limits never go above it.
      defaultTimeoutMs: cfg.run.timeout_ms,
      seed: seed ?? ob.seed,
      links: cfg.snapshot.link,
      exclude: cfg.eval?.exclude || DEFAULT_EVAL_EXCLUDE,
      guardGlobs: withNamedSetup(effectiveGuardGlobs(cfg), guardInfo),
      logPrefix: `guard-${packet.id}-${ob.id}`,
      known,
      onPass,
      // 'commit': only the old tests on the new code, no planted bug (guard-check.js).
      ...(phase ? { phase } : {}),
    });
    // Checks the packet chose itself (no rule requires one) could skip the changed tests.
    res.checks_from = from;
    return res;
  }

  /** Guard globs plus the setup files found by following references (exact paths). */
  function withNamedSetup(globs, guardInfo) {
    return { ...globs, runner: [...new Set([...globs.runner, ...(guardInfo?.named || [])])] };
  }

  function lockfileHash(dir) {
    const cfg = config();
    const candidates = cfg.run.lockfile ? [cfg.run.lockfile] : LOCKFILES;
    for (const f of candidates) {
      const full = path.join(dir, f);
      if (fs.existsSync(full)) return sha256Hex(fs.readFileSync(full));
    }
    return null;
  }

  function runnerIdentity(dir) {
    return {
      pocp: VERSION,
      node: process.versions.node,
      platform: `${process.platform}-${process.arch}`,
      ci: Boolean(process.env.CI),
      lockfile_sha256: lockfileHash(dir),
    };
  }

  /** Signing key and principal: env vars override .proof/config.json. Off unless a key is set. */
  function signingSetup() {
    const cfg = config();
    const key = process.env.POCP_SIGN_KEY || cfg.sign?.key || null;
    if (!key) return null;
    const principal = process.env.POCP_SIGN_PRINCIPAL || cfg.sign?.principal || g.git(root, ['config', '--get', 'user.email'], { allowFail: true });
    return { key, principal };
  }

  function localSigners() {
    const f = path.join(root, '.proof', 'allowed_signers');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  }

  /** Index flags that would hide working-copy edits from the checks below. */
  function flagProblem() {
    const flagged = g.flaggedEntries(root);
    if (!flagged.length) return null;
    return {
      code: 'index_flags',
      detail: 'files are marked assume-unchanged or skip-worktree, so git would not report edits to them (clear the flags with git update-index --no-assume-unchanged / --no-skip-worktree, or use --mode snapshot)',
      files: flagged.slice(0, 20).map((e) => `${e.path} (${e.flag})`),
    };
  }

  function cleanProblems(paths) {
    const problems = [];
    const flags = flagProblem();
    if (flags) problems.push(flags);
    const diffs = g.worktreeDiffs(root);
    if (diffs.length) problems.push({ code: 'worktree_differs', detail: 'tracked files differ from what is staged', files: diffs.slice(0, 20) });
    if (paths.length) {
      const untracked = g.untrackedFiles(root).filter((f) => matchAny(f, paths));
      if (untracked.length) problems.push({ code: 'untracked_inputs', detail: 'untracked files inside touches or inputs', files: untracked.slice(0, 20) });
    }
    return problems;
  }

  // Where run logs go: .proof/runs, except in verify. Verify judges a commit it doesn't trust,
  // and .proof/runs is in a checkout of that commit, so its logs go to a private temp folder.
  const inVerify = new AsyncLocalStorage();
  let verifyLogs = null;
  function logPath(name) {
    if (store.kind !== 'fs') return null;
    if (inVerify.getStore()) return path.join((verifyLogs ||= createLogDir()).dir, logFileName(name, sha256Hex));
    return path.join(store.runsDir(), logFileName(name, sha256Hex));
  }
  /** Run `fn` as part of verify: its logs are kept (and their folder returned by keepLogs) only if asked. */
  const withVerifyLogs = (fn) => inVerify.run(true, fn);
  function keepLogs() {
    verifyLogs?.keep();
    return verifyLogs?.dir ?? null;
  }

  /** Run one obligation in `dir`; returns the runner result plus pass/fail. */
  async function runObligation(ob, dir, { logName, keepCiFiles = false, ownCode = false } = {}) {
    const cfg = config();
    const runId = randomId('r');
    const logFile = logPath(logName || runId);
    // SLOT_ENV: a pocp started inside this check doesn't wait for a machine-wide slot (this
    // process holds one for it); waiting for one would deadlock with a limit of 1.
    const env = buildEnv({ mode: cfg.run.env, allow: cfg.run.env_allow, extra: { POCP: '1', POCP_OBLIGATION: ob.id, [SLOT_ENV]: '1' }, keepCiFiles });
    // The test guard, once a copy was shown to run the checkout's code: variables that point
    // into the checkout point into the copy instead (src/own-code.js).
    if (ownCode && dir !== root) pointEnvAtCopy(env, [root, realRoot()], dir);
    // The machine-wide limit on pocp processes running checks at once (src/machine-slots.js).
    // The wait comes before the runner starts its clock, so it never counts toward the
    // check's time limit or its duration_ms.
    const slot = await acquireMachineSlot({ label: ob.run, repo: path.basename(root) });
    const startedAt = new Date().toISOString();
    let res;
    try {
      res = await runner.run(ob.run, {
        cwd: ob.cwd ? path.join(dir, ob.cwd) : dir,
        // The snapshot the check runs in, and the variables run.env_allow passes: the isolated
        // runner copies the snapshot for each check and gives it only those variables.
        root: dir,
        envAllow: cfg.run.env_allow || [],
        env,
        timeoutMs: ob.timeout_ms || cfg.run.timeout_ms,
        killGraceMs: cfg.run.kill_grace_ms,
        logFile,
        logCapBytes: cfg.run.log_cap_bytes,
      });
    } finally {
      slot.release();
    }
    let passed = res.exit === 0 && !res.timed_out && !res.error;
    if (passed && ob.expect) passed = new RegExp(ob.expect, 'm').test(res.output || '');
    return { ...res, passed, run_id: runId, started_at: startedAt, queued_ms: slot.queued_ms };
  }

  return { guardInputs, guardCacheKey, readGuardCache, writeGuardCache, guardCheckFor, runnerIdentity, signingSetup, localSigners, flagProblem, cleanProblems, runObligation, logPath, withVerifyLogs, keepLogs };
}
