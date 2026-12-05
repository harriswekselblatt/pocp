import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as g from './git.js';
import { matchGlob } from './glob.js';
import { applySite, DEFAULT_EVAL_EXCLUDE, mutationSites, prng, SOURCE_EXT } from './mutants.js';
import { structuralReview } from './guard.js';
import { TESTS_PLACEHOLDER } from './obligations.js';
import { ranAndFailed, unfinishedReason } from './run-result.js';
import { restoreTestSettings } from './test-setup.js';
import { copySnapshot, createTreeSnapshot } from './workspace.js';
import { createContainer, UnsafePathError } from './contain.js';
import { canaryOutcome, inRepoLinks, plantCanary, pythonRoots, pythonRootsRisk, withPythonRoots } from './own-code.js';

export { ranAndFailed, unfinishedReason };

/** A mutant run that didn't finish is retried once with this many times its limit... */
export const RETRY_FACTOR = 3;

/**
 * ...but never longer than 5× what the check took on the unmutated code, or 30 s if that's
 * more: a mutant that runs 5× slower than the suite is as good as hung. Only mutant retries are
 * capped; a run that hits the cap is not measured (inconclusive), never a pass.
 */
export function retryLimit(limit, baselineMs, own) {
  // A first run that was already bounded by runLimit (below its own limit): the retry gets
  // BOUNDED_RETRY_FACTOR× that, never more than the check's own limit.
  if (Number(own) > limit) return Math.min(own, limit * BOUNDED_RETRY_FACTOR);
  return Math.min(limit * RETRY_FACTOR, Math.max(RUN_FLOOR_MS, RUN_FACTOR * (Number(baselineMs) || 0)));
}

/** A bounded first run that didn't finish is retried with this many times its limit. */
export const BOUNDED_RETRY_FACTOR = 2;

/** A planted-bug run's first time limit: this many times the check's measured time... */
export const RUN_FACTOR = 5;
/** ...but at least this long. */
export const RUN_FLOOR_MS = 30_000;

/**
 * The first time limit of a planted-bug run: RUN_FACTOR× what the check took on the new code
 * (at least RUN_FLOOR_MS), never more than the check's own limit (`own`). With no measured
 * time, the check's own limit. A run that hits it is retried (retryLimit) and settled like any
 * run that didn't finish; it is never a catch and never a pass, so a shorter limit can only
 * leave a bug not measured (held), never let a weakened test through.
 */
export function runLimit(own, baselineMs) {
  const b = Number(baselineMs) || 0;
  const cap = Number(own) || Infinity;
  if (b <= 0) return Number.isFinite(cap) ? cap : undefined;
  return Math.min(cap, Math.max(RUN_FLOOR_MS, RUN_FACTOR * b));
}

/**
 * At most this many planted bugs that look lost (the old tests caught it, the new tests missed
 * it) are confirmed: both sides run again alone. Only a loss seen again counts as
 * `detection-dropped`; one that doesn't repeat stays unresolved (held), never passed.
 */
export const CONFIRM_MAX = 3;

/**
 * At most this many planted bugs still in doubt after the first pass are run again alone
 * (settled) before the verdict. More than that means the machine or the code hangs broadly;
 * the rest stay in doubt (a person decides), so the cap bounds the wait, never adds a pass.
 */
export const SETTLE_MAX = 3;

/**
 * At most this many planted bugs are replaced. A bug is replaced (by the next one in the
 * sample's order) only when neither the old tests nor the new tests finish on it, each run
 * alone: it says nothing either way, the new tests behave on it exactly as the old ones did,
 * and on a big project it is usually a bug that makes any suite hang. A bug the old tests
 * caught is never replaced, nor one the new tests finish on (deleting the only test that
 * hangs on a bug must stay held). The cap bounds the extra runs; past it, doubt stays doubt.
 */
export const REPLACE_MAX = 3;

/**
 * The verdict of the commit phase (`phase: 'commit'`) when the old tests pass on the new code:
 * the planted-bug half hasn't run yet. Not a pass, and not a finding: the deep check, run after
 * the commit, decides. Nothing reads it as passed.
 */
export const DEEP_PENDING = 'deep-pending';

/**
 * The test guard's mechanical check (SPEC §6.2). A change modified or deleted existing tests
 * or test setup; did it weaken anything? Two parts, both run by POCP, no sign-off involved:
 *
 * 1. Old tests on the new code. In a copy of the new code, the changed test files and runner
 *    config are put back as they were at `base`, and the checks run. A failure means the
 *    change altered behavior the old tests pinned down: that needs a person.
 * 2. Detection can't drop. Small seeded mutants are planted in guarded source the changed
 *    tests load or the change touches (see mutationPlan; lines this change touched and files
 *    the changed tests import come first). Every mutant the old
 *    tests catch, the new tests must catch too. Only a check that ran to the end and failed
 *    catches a mutant; one that timed out or didn't finish normally leaves it not measured
 *    (see `killedIn` and the verdict below).
 *
 * `rev` is the commit being judged, or null for the staged index. Each run gets its own fresh
 * copy, so nothing a check leaves behind affects another.
 */
export async function runGuardCheck(params) {
  const started = Date.now();
  const first = await guardOnce(params, null);
  const why = ownCodeQuestion(first);
  if (!why) return first;
  // Does each copy run its own code? (src/own-code.js) Asked only for the verdicts a copy that
  // loads the checkout's code produces; every other verdict already rests on runs that saw the
  // copy's code (a planted bug caught, or base and new code disagreeing).
  const t = Date.now();
  const files = guardedSourceFiles(params);
  const before = await canaryRun(params, files, null);
  first.timings.own_code = { ms: Date.now() - t, result: before.result, runs: before.runs.length };
  first.duration_ms = Date.now() - started;
  if (before.result !== 'not-own') return first;
  const redirect = ownCodeRedirect(params, files);
  const applies = Array.isArray(redirect.python);
  const after = applies ? await canaryRun(params, files, redirect) : null;
  const record = {
    checked_because: why,
    canary_files: files.length,
    canary: before.runs,
    first: { verdict: first.verdict, summary: first.summary },
    ...(redirect.refused ? { refused: redirect.refused } : {}),
    ...(applies ? { redirect: describeRedirect(redirect), canary_after_redirect: after.runs } : {}),
  };
  if (after?.result === 'own') {
    // Every run again, each copy pointed at its own code. Nothing from the first pass is reused:
    // its new-code runs, shared with verify or proved before, ran the checkout's code too.
    const res = await guardOnce({ ...params, known: undefined, onPass: undefined, share: undefined }, redirect);
    res.own_code = { result: 'redirected', ...record };
    res.summary = `${res.summary}. (The checks loaded the checkout's code instead of each copy's, so the guard pointed them at each copy's own code: ${describeRedirect(redirect).text})`;
    res.duration_ms = Date.now() - started;
    return res;
  }
  // The copies weren't shown to run their own code, and couldn't safely be made to. The first
  // result stands exactly as it was without this check (it is always held: baseline-red, or no
  // planted bug caught), details and all, with a note. It isn't rewritten as a claim about the
  // install: the new tests may simply not load the code (a test rewritten to check nothing).
  first.own_code = { result: 'not-own', ...record };
  const how = redirect.refused
    ? `, and the guard didn't point them at the copy's own code because ${redirect.refused}`
    : applies ? `, and pointing them at the copy (${describeRedirect(redirect).text}) didn't change that` : '';
  first.summary = `${first.summary}. (Also: the new tests still pass with every guarded source file in the copy (${files.length}) replaced by a syntax error, so they don't run the copy's code: either they don't load that code at all, or something loads it from the checkout instead, such as an editable install, a link into the checkout, or a path to it in an environment variable or a committed file${how}. See "Install modes" in docs/HOW-IT-WORKS.md)`;
  first.duration_ms = Date.now() - started;
  return first;
}

/** Why a result needs the own-code check, or null. See runGuardCheck. */
export function ownCodeQuestion(res) {
  if (res.new_tests?.result !== 'pass') return null;
  // The base run of a copy that loads the checkout tests the new code: a cheat reads as red at the base.
  if (res.verdict === 'baseline-red') return 'baseline-red';
  // Planted bugs in a copy that is never loaded are never caught.
  if (res.verdict === 'inconclusive' && !res.unfinished && res.detection?.result === 'inconclusive' && res.detection.old_caught === 0) return 'no-planted-bug-caught';
  return null;
}

/** The guarded source files of the code being judged: where bugs are planted, and the canary. */
export function guardedSourceFiles({ root, rev = null, sourceGlobs = [], exclude = DEFAULT_EVAL_EXCLUDE, guardGlobs = { test: [], runner: [] } }) {
  const notSource = [...exclude, ...(guardGlobs.test || []), ...(guardGlobs.runner || [])];
  return treeFiles(root, rev)
    .filter((p) => !g.isProofPath(p))
    .filter((p) => SOURCE_EXT.has(path.extname(p)))
    .filter((p) => sourceGlobs.some((gl) => matchGlob(p, gl)))
    .filter((p) => !notSource.some((gl) => matchGlob(p, gl)))
    .sort();
}

/**
 * The checks on a copy of the new code (where they just passed) with `files` replaced by the
 * canary, one at a time, stopping at the first that fails. See canaryOutcome.
 */
async function canaryRun({ root, rev = null, links = [], checks, runObligation, logPrefix = 'guard' }, files, redirect) {
  if (!files.length) return { result: 'unknown', runs: [] };
  const snap = createTreeSnapshot(root, rev, { links, ownLinks: Boolean(redirect) });
  const runs = [];
  try {
    if (!plantCanary(snap.dir, files)) return { result: 'unknown', runs };
    for (const ob of checks) {
      const r = await runObligation(redirect ? redirected(ob, redirect) : ob, snap.dir, { logName: `${logPrefix}-own-code${redirect ? '-redirected' : ''}-${ob.id}`, ...(redirect ? { ownCode: true } : {}) });
      runs.push({ check: ob.id, passed: r.passed, exit: r.exit, timed_out: r.timed_out || undefined, signal: r.signal || undefined, error: r.error || undefined, duration_ms: r.duration_ms });
      if (ranAndFailed(r)) break;
    }
  } finally {
    snap.cleanup();
  }
  return { result: canaryOutcome(runs), runs };
}

/**
 * How to point a copy's checks at its own code: `{ python, linked, env }`, `{ refused }` when it
 * isn't safe, or `{}` when nothing applies.
 * - Linked dependency folders' links into the repository, and variables holding checkout paths,
 *   point at the same places in the copy: a faithful mirror of the checkout, so the copy loads
 *   what the checkout would.
 * - Python's import folders are put first on PYTHONPATH, which is not a mirror: there, they come
 *   ahead of the standard library and installed packages, which an install never does. So the
 *   folders come from the base, where the change can't choose them, and the change must not put
 *   anything new in them that Python could import (a decoy copy of the package, or a module
 *   named like a library one). Otherwise the copy could test code the install wouldn't load: the
 *   redirect is refused, and the first result stands (see pythonRootsRisk).
 */
function ownCodeRedirect({ root, base, rev = null, links = [], sourceGlobs, exclude, guardGlobs }, files) {
  let python = [];
  if (files.some((f) => path.extname(f) === '.py')) {
    if (!base) return { refused: 'there is no base to take the Python folders from' };
    const basePaths = allPaths(root, base);
    python = pythonRoots(guardedSourceFiles({ root, rev: base, sourceGlobs, exclude, guardGlobs }), new Set(basePaths));
    const risk = python.length ? pythonRootsRisk(python, basePaths, allPaths(root, rev)) : null;
    if (risk) return { refused: risk };
  }
  const linked = links.flatMap((rel) => (!rel || rel.includes('..') || path.isAbsolute(rel) ? [] : inRepoLinks(root, rel).map((l) => `${rel}/${l.entry} -> ${l.target}`)));
  let real = root;
  try {
    real = fs.realpathSync(root);
  } catch { /* as given */ }
  const env = Object.keys(process.env).filter((k) => [root, real].some((r) => String(process.env[k]).includes(r))).sort();
  if (!python.length && !linked.length && !env.length) return {};
  return { python, linked, env };
}

/** Every path in a tree (`rev`, or the staged index when null), links and submodules included. */
function allPaths(root, rev) {
  if (rev) return g.treeEntries(root, rev).map((e) => e.path);
  return g.indexEntries(root).filter((e) => e.stage === 0).map((e) => e.path);
}

function describeRedirect({ python, linked, env }) {
  const parts = [
    python.length ? `PYTHONPATH starts with the copy's ${python.map((p) => (p === '.' ? 'top folder' : `${p}/`)).join(' and ')}` : '',
    linked.length ? `links into the repository point into the copy (${linked.slice(0, 3).join(', ')}${linked.length > 3 ? `, and ${linked.length - 3} more` : ''})` : '',
    env.length ? `checkout paths in ${env.join(', ')} point at the copy` : '',
  ].filter(Boolean);
  return { python, linked, env, text: parts.join('; ') };
}

/** A check pointed at its copy's own Python folders (the variables are run's `ownCode`). */
function redirected(ob, redirect) {
  return redirect.python.length ? { ...ob, run: withPythonRoots(ob.run, redirect.python, ob.cwd || null) } : ob;
}

async function guardOnce({
  root,
  runObligation,
  base,
  rev = null,
  changes,
  checks,
  sourceGlobs = [],
  mutants = 10,
  seed = 1,
  links = [],
  exclude = DEFAULT_EVAL_EXCLUDE,
  guardGlobs = { test: [], runner: [] },
  jobs,
  defaultTimeoutMs = 600_000,
  logPrefix = 'guard',
  known,
  onPass,
  share,
  phase = 'full',
}, redirect) {
  // The commit phase: both baselines (and the base's, when the old tests fail), no planted bug.
  const commitPhase = phase === 'commit' && mutants !== 0;
  const started = Date.now();
  // Where the guard's time goes (profiling only: nothing reads it to decide). `wall_ms` is
  // elapsed time for a phase, waits for a job slot included; `run_ms` sums the checks' own run
  // times (`duration_ms` as the runner reports it), so with several jobs a phase's run_ms can
  // exceed its wall_ms. Snapshot, copy and cleanup times are summed across all jobs the same way,
  // and are also inside the phases' wall times (they overlap; don't add them up). Fast mode's
  // changed-tests runs, on either tree, are part of the old-tests baseline. In verify the two
  // baselines run at once, and the new-code baseline can wait on verify's own run of a check.
  const timings = {
    setup_ms: 0,
    new_baseline: { wall_ms: 0, run_ms: 0, runs: 0 },
    old_baseline: { wall_ms: 0, run_ms: 0, runs: 0 },
    plan_ms: 0,
    mutants: { wall_ms: 0, old: { run_ms: 0, runs: 0, retries: 0 }, new: { run_ms: 0, runs: 0, retries: 0 } },
    base_check: { wall_ms: 0, run_ms: 0, runs: 0 },
    snapshot: { ms: 0, count: 0 },
    copy: { ms: 0, count: 0 },
    cleanup: { ms: 0, count: 0 },
  };
  const clock = (bucket, fn) => {
    const t = Date.now();
    try {
      return fn();
    } finally {
      bucket.ms += Date.now() - t;
      bucket.count++;
    }
  };
  const withCleanup = (s) => ({ dir: s.dir, cleanup: () => clock(timings.cleanup, s.cleanup) });
  const snapshotOf = (rev_) => withCleanup(clock(timings.snapshot, () => createTreeSnapshot(root, rev_, { links, ownLinks: Boolean(redirect) })));
  const copyOf = (dir) => withCleanup(clock(timings.copy, () => copySnapshot(dir)));
  // Runs a check and adds its own run time to `bucket`. The result is returned unchanged.
  // `redirect`: every run is pointed at its copy's own code (see runGuardCheck).
  const run = async (bucket, ob, dir, opts) => {
    const r = await (redirect ? runObligation(redirected(ob, redirect), dir, { ...opts, ownCode: true }) : runObligation(ob, dir, opts));
    bucket.run_ms += Number(r?.duration_ms) || 0;
    bucket.runs++;
    return r;
  };
  const span = async (bucket, fn) => {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      bucket.wall_ms += Date.now() - t;
    }
  };
  const result = {
    pocp: 1,
    verdict: 'inconclusive',
    passed: false,
    summary: '',
    base,
    checks: checks.map((c) => ({ id: c.id, run: c.run, ...(c.cwd ? { cwd: c.cwd } : {}) })),
    old_tests: { result: 'not-run', restored: [], runs: [] },
    new_tests: { result: 'not-run', runs: [] },
    baseline: { result: 'not-run', runs: [] },
    detection: { result: 'not-run', budget: mutants, seed },
  };
  const finish = (verdict, summary) => {
    result.verdict = verdict;
    result.passed = verdict === 'passed';
    result.summary = summary;
    result.duration_ms = Date.now() - started;
    result.timings = timings;
    return result;
  };
  // Inconclusive because a run didn't finish (a timeout, a signal, a spawn error), not because
  // of what the tests did. A test approval doesn't cover this (--accept-inconclusive does): a
  // person approving a test change hasn't seen whether the code hangs.
  const finishUnfinished = (summary) => {
    result.unfinished = true;
    return finish('inconclusive', summary);
  };
  if (!base) return finish('inconclusive', 'no base revision to compare the tests with');
  if (!checks.length) return finish('inconclusive', 'no check runs these tests; add a test obligation that does (pocp add <packet> --test "<command>")');

  const setupStarted = Date.now();
  const newTpl = snapshotOf(rev);
  let oldTpl = null;
  try {
    oldTpl = copyOf(newTpl.dir);
    try {
      result.old_tests.restored = restoreOldTests(root, base, changes, oldTpl.dir);
    } catch (err) {
      if (!(err instanceof UnsafePathError)) throw err;
      return finish('inconclusive', `the old tests couldn't be put back: ${err.message}`);
    }
    // Tests the change adds aren't old tests: they stay out of the old-tests run, or a new test
    // of changed test support would run against the old support and read as a behavior change.
    // One a check's command names by path stays (removing it would only break the command).
    const added = addedTestFiles(root, base, rev, guardGlobs.test?.length ? guardGlobs.test : exclude)
      .filter((f) => !checks.some((c) => String(c.run || '').includes(f)));
    const oldCopy = createContainer(oldTpl.dir);
    for (const f of added) oldCopy.remove(f);
    if (added.length) result.old_tests.left_out = added;
    timings.setup_ms = Date.now() - setupStarted;

    // Baselines: the checks on the new code with the new tests (as proven), then with the old.
    const speed = new Map();
    // At most `jobs` checks run at once in this guard; waiters are served in order. Each mutant
    // holds a slot for all of its checks (part 2).
    // In verify (`share` given) the two baselines run together, each of their checks in its own
    // slot: the new-code baseline there is mostly verify's own re-run of the same checks, already
    // running, so the old tests needn't wait for it. Elsewhere (prove) they run as before: the
    // new-code baseline first, one check at a time, then the old tests one at a time in one slot
    // while the mutants use the others.
    const together = typeof share === 'function';
    const slots = semaphore(Math.max(1, Number(jobs) || defaultJobs()));
    const inSlot = async (fn) => {
      await slots.acquire();
      try {
        return await fn();
      } finally {
        slots.release();
      }
    };
    const slotted = (fn) => (together ? inSlot(fn) : fn());
    const eachCheck = async (list, fn) => {
      if (together) return allSettled(list.map(fn));
      const out = [];
      for (const x of list) out.push(await fn(x));
      return out;
    };
    // Set when the mutants' results can no longer count (see part 2 below).
    let abandon = false;
    // `known(check)` reports a pass already seen for this exact new code (the plain proof of
    // the same check), so the new-code baseline isn't run twice; `onPass` shares new passes.
    // In verify, `share(check, run)` does both, and also waits for the same check when verify's
    // re-run is running it right now, instead of starting a second run.
    // Results are listed in check order, whatever order the checks finish in.
    const runAll = async (tplDir, label, into, only = checks) => {
      // A fresh copy for every check: one check's tests (the pull request's code) must not be
      // able to rewrite the files another check then runs, since a pass here is shared with
      // verify's re-runs (onPass).
      const bucket = { new: timings.new_baseline, old: timings.old_baseline, base: timings.base_check }[label];
      const runIn = (ob) => () => slotted(async () => {
        const copy = copyOf(tplDir);
        try {
          return await run(bucket, ob, copy.dir, { logName: `${logPrefix}-${label}-${ob.id}` });
        } finally {
          copy.cleanup();
        }
      });
      const runs = await eachCheck(only, async (ob) => {
        if (label === 'new' && typeof share === 'function') {
          const got = await share(ob, runIn(ob));
          return got.reused ? { ob, seen: got.reused } : { ob, r: got.result };
        }
        const seen = label === 'new' && typeof known === 'function' ? known(ob) : null;
        if (seen) return { ob, seen };
        const r = await runIn(ob)();
        if (label === 'old' && !r.passed) abandon = true;
        return { ob, r };
      });
      for (const { ob, seen, r } of runs) {
        // Only the new-code runs order the mutants' checks (fastest first), as before.
        if (seen) {
          into.push({ check: ob.id, passed: true, reused: true, duration_ms: 0 });
          if (label === 'new') speed.set(ob, seen.duration_ms ?? 0);
          continue;
        }
        const names = r.passed ? [] : failingTests(r.output);
        into.push({ check: ob.id, passed: r.passed, exit: r.exit, timed_out: r.timed_out || undefined, signal: r.signal || undefined, error: r.error || undefined, duration_ms: r.duration_ms, ...(names.length ? { failed_tests: names } : {}) });
        if (label === 'new') speed.set(ob, r.duration_ms);
        if (label === 'new' && r.passed && typeof onPass === 'function' && typeof share !== 'function') onPass(ob, r);
      }
      return into.every((x) => x.passed) ? 'pass' : 'fail';
    };
    // The old versions of the edited test files (restored from the base above, never the
    // pull request's), run with each check's `changed_test_command` instead of its whole `run`.
    // A shortcut that can only pass: a failure, a timeout, or a run that shows no passing test
    // leaves the decision to the whole check (docs/REFERENCE.md, "changed_test_command").
    const runChangedTests = async () => {
      let plan = changedTestPlan(changes, checks);
      // A file under the test folders that other tests import is test setup, whatever its name.
      const setup = plan.skip ? null : importedByOtherTests(oldTpl.dir, plan.files, guardGlobs.test?.length ? guardGlobs.test : exclude, [...(guardGlobs.runner || []), ...SETUP_FILES]);
      if (setup?.unknown) plan = { skip: `couldn't rule out that an edited file is test setup (${setup.unknown})` };
      else if (setup) plan = { skip: `${setup.file} is named in ${setup.by}, so it may be test setup` };
      if (plan.skip) {
        result.old_tests.changed_tests = { result: 'not-used', reason: plan.skip };
        return null;
      }
      const rec = { result: 'running', files: plan.files, runs: [] };
      result.old_tests.changed_tests = rec;
      // One command on one tree: 'pass' (exit 0, a real test passed, none failed), 'fail'
      // (it ran to the end and the runner reported failing tests), or 'unclear' (anything else).
      const runOne = async (c, dir, side) => {
        const args = c.argv.flatMap((a) => (a === TESTS_PLACEHOLDER ? c.files : [a]));
        // The check as the rule wrote it (cwd, timeout_ms, every setting), with only its command
        // swapped: copying settings one by one is how a new one gets left behind.
        const ob = { ...c.ob, run: args.map(shellQuote).join(' ') };
        const r = await slotted(() => run(timings.old_baseline, ob, dir, { logName: `${logPrefix}-${side}-changed-${c.ob.id}` }));
        const tests = countTests(r.output);
        // Node's runner reports a file that ran no test as one passing "test" named after the
        // file (a helper, or a filter that matched nothing). Those aren't tests that ran.
        const real = tests && fileLevelOnly(r.output, c.files) ? { ...tests, passed: 0, file_level: true } : tests;
        let outcome = 'unclear';
        let why = null;
        if (!r.passed) {
          if (!ranAndFailed(r)) why = 'did not finish';
          else if (real?.failed > 0) outcome = 'fail';
          else why = 'failed without reporting failing tests';
        } else if (!real) why = 'no test counts in its output';
        else if (real.failed) why = 'reported failing tests';
        else if (!real.passed) why = 'no test passed (none ran, or all were skipped)';
        else outcome = 'pass';
        const names = outcome === 'fail' ? failingTests(r.output) : [];
        rec.runs.push({ side, check: c.ob.id, args, outcome, exit: r.exit, timed_out: r.timed_out || undefined, duration_ms: r.duration_ms, ...(real ? { tests: real } : {}), ...(why ? { why } : {}), ...(names.length ? { failed_tests: names } : {}) });
        return { outcome, args, why, names, duration_ms: r.duration_ms };
      };
      const notUsed = (reason) => {
        rec.result = 'not-used';
        rec.reason = `${reason}; running the whole check instead`;
        return null;
      };
      // The base versions of the edited files on the new code.
      const failed = [];
      const copy = copyOf(oldTpl.dir);
      try {
        for (const c of plan.commands) {
          const o = await runOne(c, copy.dir, 'new-code');
          if (o.outcome === 'unclear') return notUsed(`"${o.args.join(' ')}" ${o.why}`);
          if (o.outcome === 'fail') failed.push({ c, o });
        }
      } finally {
        copy.cleanup();
      }
      if (!failed.length) {
        rec.result = 'pass';
        result.old_tests.scope = 'changed-tests';
        for (const r of rec.runs) result.old_tests.runs.push({ check: r.check, passed: true, scope: 'changed-tests', duration_ms: r.duration_ms });
        return 'pass';
      }
      // They fail on the new code. The same files on the base code: if they pass there,
      // behavior changed, and a person decides (this can only escalate, never pass). If they
      // fail there too, or a run is unclear, the whole check decides.
      const baseTree = snapshotOf(base);
      try {
        for (const { c } of failed) {
          const b = await runOne(c, baseTree.dir, 'base');
          if (b.outcome !== 'pass') return notUsed(`the old versions of the edited tests fail on the new code, and on the base "${b.args.join(' ')}" ${b.outcome === 'fail' ? 'fails too' : b.why}`);
        }
      } finally {
        baseTree.cleanup();
      }
      rec.result = 'escalated';
      result.old_tests.scope = 'changed-tests';
      for (const { c, o } of failed) result.old_tests.runs.push({ check: c.ob.id, passed: false, exit: 1, scope: 'changed-tests', duration_ms: o.duration_ms, ...(o.names.length ? { failed_tests: o.names } : {}) });
      result.baseline.result = 'pass';
      result.baseline.scope = 'changed-tests';
      return 'escalate';
    };
    // The old tests on the new code: in verify they start now, alongside the new code's own
    // baseline (neither needs the other's result; the verdict below reads both once both are
    // done). Each run still gets its own fresh copy.
    const oldTests = async () => {
      // Fast mode: when a rule says how to run specific test files, run only the old versions
      // of the edited ones. Only a clean pass counts; anything else runs the whole check below.
      if (mutants === 0) {
        const shortcut = await runChangedTests();
        if (shortcut) return shortcut;
      }
      return runAll(oldTpl.dir, 'old', result.old_tests.runs);
    };
    const startOld = () => span(timings.old_baseline, () => (together ? oldTests() : inSlot(oldTests))).then((r) => ({ r }), (err) => ({ err }));
    let oldDone = together ? startOld() : null;
    const fresh = await span(timings.new_baseline, () => runAll(newTpl.dir, 'new', result.new_tests.runs)).then((r) => ({ r }), (err) => ({ err }));
    if (fresh.err) {
      // The old-tests run uses the snapshots removed below: let it end first.
      abandon = true;
      if (oldDone) await oldDone;
      throw fresh.err;
    }
    result.new_tests.result = fresh.r;

    // The mutants (part 2) start alongside the old-tests baseline instead of after it, so the
    // other job slots don't sit idle (E5 profiling). Their results count only if both baselines
    // pass; from the first old-tests failure on, every mutant stops before its next check and
    // is discarded, so the result is what it was when they ran afterwards.
    let plan = null;
    let planError = null;
    if (result.new_tests.result === 'pass' && mutants !== 0 && !commitPhase) {
      const planStarted = Date.now();
      try {
        plan = mutationPlan({ root, base, rev, dir: newTpl.dir, changes, sourceGlobs, exclude, guardGlobs, mutants, seed });
      } catch (err) {
        planError = err;
      }
      timings.plan_ms = Date.now() - planStarted;
    }
    const ordered = [...checks].sort((a, b) => (speed.get(a) ?? 0) - (speed.get(b) ?? 0));
    // A check's own limit, and the bounded one its planted-bug runs start with (runLimit).
    const ownLimit = (ob) => Number(ob.timeout_ms) || defaultTimeoutMs;
    const bounded = (ob) => {
      const lim = runLimit(ownLimit(ob), speed.get(ob));
      return lim && lim !== ob.timeout_ms ? { ...ob, timeout_ms: lim } : ob;
    };
    // The limit a run gets when run again alone (settling, confirming): the bounded one. With
    // nothing else of POCP's running beside it, 5× the measured time is ample for an honest
    // run; a real hang would only cost more. A check that wasn't bounded keeps the retry's.
    const againLimit = (ob) => {
      const b = bounded(ob).timeout_ms;
      return b && b < ownLimit(ob) ? b : retryLimit(b || ownLimit(ob), speed.get(ob), ownLimit(ob));
    };
    // One side's verdict on a mutant: `by` is the check that caught it, `unfinished` the checks
    // that didn't end normally, `retried` the retries made. Caught means a check ran to the end
    // and failed (`ranAndFailed`, the rule base runs use). A timeout, a signal, a spawn error or
    // exit 126/127 is not a catch: under load a full suite hits the timeout whether or not it
    // would catch the mutant, so it says nothing either way.
    // Such a run is retried once, in a fresh copy with the mutant, with RETRY_FACTOR times the
    // limit it hit (a check that didn't time out keeps its limit), capped by retryLimit at 5×
    // the check's time on the new code (30 s at least). A retry that ends normally counts as the
    // run. So a hung mutant costs at most the check's limit plus that cap, not 4× the limit; the
    // retry happens at most once per check and mutant, and only after a run that didn't finish.
    // After a run that still didn't finish, the remaining checks still run, and a later one
    // that fails normally still catches the mutant. Only when none fails normally and at least
    // one didn't finish is the mutant `not-measured`. When every check ends normally there are
    // no retries and this is exactly the old loop: stop at the first failure.
    // `first`: on the new side, the check that caught this mutant on the old side runs first.
    // Caught means any check fails normally, so the order changes only how soon that is known,
    // never the answer (the speed order above already varies with measured times).
    // `retry` false: a run that didn't finish isn't retried here (settling, below, decides).
    const killedIn = async (tplDir, m, label, first = null, retry = true) => {
      const bucket = label.endsWith('-old') ? timings.mutants.old : timings.mutants.new;
      const copy = copyOf(tplDir);
      const unfinished = [];
      const retried = [];
      const fresh = () => {
        const c = copyOf(tplDir);
        createContainer(c.dir).write(m.file, m.mutatedText);
        return c;
      };
      try {
        createContainer(copy.dir).write(m.file, m.mutatedText);
        const order = first ? [...ordered.filter((ob) => ob.id === first), ...ordered.filter((ob) => ob.id !== first)] : ordered;
        for (const ob of order) {
          if (abandon) return { by: null, unfinished, retried };
          const ob1 = bounded(ob);
          let r = await run(bucket, ob1, copy.dir, { logName: `${logPrefix}-${label}-${ob.id}` });
          if (retry && !r.passed && !ranAndFailed(r) && !abandon) {
            const firstReason = unfinishedReason(r);
            // The limit the run hit: its bounded one, or (with no limit known) how long it ran
            // before it was stopped, which is at least that limit.
            const limit = r.timed_out ? Math.max(1, Number(ob1.timeout_ms) || Number(r.duration_ms) || 0) : null;
            const again = limit ? { ...ob, timeout_ms: retryLimit(limit, speed.get(ob), ownLimit(ob)) } : ob1;
            const rc = fresh();
            try {
              bucket.retries++;
              r = await run(bucket, again, rc.dir, { logName: `${logPrefix}-${label}-${ob.id}-retry` });
            } finally {
              rc.cleanup();
            }
            retried.push({ check: ob.id, first: firstReason, ...(limit ? { timeout_ms: again.timeout_ms } : {}), retry: r.passed ? 'passed' : ranAndFailed(r) ? 'failed' : unfinishedReason(r) });
          }
          if (r.passed) continue;
          if (ranAndFailed(r)) return { by: ob.id, unfinished, retried };
          unfinished.push({ check: ob.id, reason: unfinishedReason(r) });
        }
        return { by: null, unfinished, retried };
      } finally {
        copy.cleanup();
      }
    };
    const sideResult = (k) => (k.by ? 'caught' : k.unfinished.length ? 'not-measured' : 'missed');
    // Settling: one side's run of a planted bug again, only the checks that didn't finish on
    // the first pass, each with the longest limit it had there, after every other run of this
    // guard has ended (so nothing else of POCP's runs beside it). A check that passed on the
    // first pass passed; one that fails normally now catches the bug. No retry.
    const settleSide = async (tplDir, m, label, prev) => {
      const bucket = label.endsWith('-old') ? timings.mutants.old : timings.mutants.new;
      const limits = new Map(prev.retried.filter((x) => x.timeout_ms).map((x) => [x.check, x.timeout_ms]));
      const ids = new Set(prev.unfinished.map((u) => u.check));
      const unfinished = [];
      for (const ob of ordered.filter((c) => ids.has(c.id))) {
        const c = copyOf(tplDir);
        try {
          createContainer(c.dir).write(m.file, m.mutatedText);
          // Alone: the bounded limit. A check that wasn't bounded keeps its retry's limit.
          const b = bounded(ob).timeout_ms;
          const r = await run(bucket, { ...ob, timeout_ms: b && b < ownLimit(ob) ? b : (limits.get(ob.id) ?? againLimit(ob)) }, c.dir, { logName: `${logPrefix}-${label}-${ob.id}` });
          if (r.passed) continue;
          if (ranAndFailed(r)) return { by: ob.id, unfinished: [], retried: [] };
          unfinished.push({ check: ob.id, reason: unfinishedReason(r) });
        } finally {
          c.cleanup();
        }
      }
      return { by: null, unfinished, retried: [] };
    };
    const outcomes = new Array(plan?.picked.length || 0);
    const firstPass = new Array(plan?.picked.length || 0);
    // Outside verify the old tests start here, taking a slot before the mutants queue for the rest.
    oldDone ??= startOld();
    const poolStarted = Date.now();
    // The first pass of one planted bug: both sides, as below. Also used for a replacement.
    const measure = async (m, i) => {
        if (abandon) return;
        const byOld = await killedIn(oldTpl.dir, m, `m${i}-old`);
        const old = sideResult(byOld);
        // Only mutants the old tests catch can be lost, so those run against the new tests. So
        // does one the old tests didn't finish on: if the new tests catch it, nothing can have
        // been lost on it. That run isn't retried; settling (below) decides any doubt left.
        const byNew = (old === 'caught' || old === 'not-measured') && !abandon
          ? await killedIn(newTpl.dir, m, `m${i}-new`, byOld.by, old === 'caught')
          : null;
        const now = byNew ? sideResult(byNew) : old === 'caught' ? 'missed' : 'not-run';
        firstPass[i] = { byOld, byNew };
        outcomes[i] = {
          file: m.file,
          line: m.line,
          operator: m.operator,
          before: m.before,
          after: m.after,
          focus: m.focus,
          old,
          new: now,
          // Present only when a side couldn't be measured, so results with no unfinished run
          // are exactly what they were before this field existed.
          ...(old === 'not-measured' ? { not_measured: { side: 'old', checks: byOld.unfinished } } : now === 'not-measured' ? { not_measured: { side: 'new', checks: byNew.unfinished } } : {}),
          ...(byOld.retried.length || byNew?.retried.length ? { retried: [...byOld.retried.map((x) => ({ side: 'old', ...x })), ...(byNew?.retried || []).map((x) => ({ side: 'new', ...x }))] } : {}),
        };
    };
    const pool = Promise.all((plan?.picked || []).map(async (m, i) => {
      await slots.acquire();
      try {
        await measure(m, i);
      } finally {
        slots.release();
      }
    })).then(() => null, (err) => err).finally(() => {
      if (plan?.picked.length) timings.mutants.wall_ms = Date.now() - poolStarted;
    });
    const old = await oldDone;
    if (old.err || old.r !== 'pass') abandon = true;
    const poolError = await pool;
    if (old.err) throw old.err;
    result.old_tests.result = old.r === 'escalate' ? 'fail' : old.r;
    if (result.new_tests.result === 'fail') {
      const failedNew = result.new_tests.runs.filter((r) => !r.passed);
      const done = failedNew.length && failedNew.every((r) => !ranAndFailed(r)) ? finishUnfinished : (sum) => finish('inconclusive', sum);
      return done(`the checks fail on the new code (${failedList(result.new_tests.runs, checks)}), so there is nothing to compare`);
    }
    if (old.r === 'escalate') {
      const ct = result.old_tests.changed_tests;
      const names = testNames(result.old_tests.runs);
      return finish('behavior-changed', `the old tests fail on the new code (the old versions of ${ct.files.join(', ')}, run alone, fail on the new code and pass on the base)${names.length ? `; failing: ${names.join('; ')}` : ''}: behavior changed, so a person must approve it`);
    }
    if (result.old_tests.result === 'fail') {
      // Were these checks already failing before the change? Run the ones that failed on the
      // base itself. If they all fail there too, the failure says nothing about this change.
      const failing = checks.filter((ob) => result.old_tests.runs.some((r) => r.check === ob.id && !r.passed));
      const baseStarted = Date.now();
      const baseTpl = snapshotOf(base);
      try {
        result.baseline.result = await runAll(baseTpl.dir, 'base', result.baseline.runs, failing);
        timings.base_check.wall_ms = Date.now() - baseStarted;
      } finally {
        baseTpl.cleanup();
      }
      // A check that passes at the base but fails on the new code: the change did that, but
      // only if the failing runs on the new code ran to the end. A timeout, a signal or a spawn
      // error there says nothing about behavior: under load (deep mode's planted-bug runs
      // compete with this one) an honest change was blocked as "behavior changed" this way.
      const unfinishedOld = result.old_tests.runs.filter((r) => !r.passed && !ranAndFailed(r));
      if (result.baseline.runs.some((r) => r.passed) && unfinishedOld.length) {
        return finishUnfinished(`the old tests didn't finish on the new code (${failedList(unfinishedOld, checks)}), though they pass on the base: a run that times out or is killed says nothing about behavior, so this can't be read as a behavior change. Re-run with less load (pocp prove --force), or a person must approve it`);
      }
      if (result.baseline.runs.some((r) => r.passed)) {
        const names = testNames(result.old_tests.runs);
        return finish('behavior-changed', `the old tests fail on the new code (${failedList(result.old_tests.runs, checks)})${names.length ? `; failing: ${names.join('; ')}` : ''}: behavior changed, so a person must approve it`);
      }
      // Already red only if every base run ended normally with a failing result. A timeout,
      // a signal, a spawn error or "command not found" says nothing about the tests.
      if (result.baseline.runs.every(ranAndFailed)) {
        // The guard compares whole checks, not single tests. When the output names the failing
        // tests, say which fail on each side: if they differ, the base's failure says nothing
        // about the ones that fail on the new code, and a person has to look at those.
        const onNew = testNames(result.old_tests.runs);
        const atBase = testNames(result.baseline.runs);
        const onlyNew = onNew.filter((t) => !atBase.includes(t));
        let detail = '';
        if (onNew.length && atBase.length) {
          result.adjudication = { automatic: false, reason: 'baseline-red', failing_on_new_code: onNew, failing_at_base: atBase, same_tests: onlyNew.length === 0 };
          detail = onlyNew.length === 0
            ? `. The same tests fail on both sides (${atBase.join('; ')})`
            : `. Different tests fail: at the base ${atBase.join('; ')}, but on the new code with the old tests ${onlyNew.join('; ')}, which the base's failure doesn't explain. The guard compares whole checks, not single tests, so it can't decide this automatically: a person must review the tests that fail only on the new code`;
        }
        return finish('baseline-red', `the old tests already fail at the base (${failedList(result.baseline.runs, checks)}), so the guard can't tell whether this change altered behavior: a person must approve it${detail}`);
      }
      return finishUnfinished(`the old tests fail on the new code, and on the base the same checks didn't finish normally (${failedList(result.baseline.runs.filter((r) => !ranAndFailed(r)), checks)}), so it can't be told whether they were already failing: a person must approve it`);
    }
    if (mutants === 0) {
      // Fast mode: no planted bugs, so no test change passes on its own; the review names
      // what changed and flags risky added lines for the person (guard.js).
      result.detection = { result: 'off', budget: 0, seed };
      const reasons = structuralReview(root, { base, rev, changes });
      result.structural = { result: reasons.length ? 'needs-review' : 'passed', reasons };
      const oldPass = result.old_tests.scope === 'changed-tests'
        ? `the old versions of the edited tests (${result.old_tests.changed_tests.files.join(', ')}) pass on the new code`
        : 'the old tests pass on the new code';
      if (reasons.length) {
        const shown = reasons.slice(0, 3).map((r) => `${r.file}: ${r.why}`).join('; ') + (reasons.length > 3 ? `; and ${reasons.length - 3} more` : '');
        return finish('needs-review', `${oldPass}; a person must review the test change (${shown}): without planted bugs (guard.mutants is 0) POCP can't show the tests still catch what they caught. For an automatic check, use deep mode (pocp init --deep, guard.mutants above 0)`);
      }
      if (changes.length && changes.every((c) => c.data)) return finish('passed', `${oldPass}, with the old data they read, and only data the tests read changed`);
      return finish('passed', `${oldPass}, and the change only adds lines to existing tests, none of which matches the risky patterns (skips, exits, early returns, patched assertions, mocks, exit-code resets, test hooks, globals, empty catch); guard.mutants is 0: no planted bugs`);
    }

    if (commitPhase) {
      // Everything the old tests can show on their own is shown above. Whether the new tests
      // still catch what the old ones caught takes planted bugs: that is the deep check's.
      result.detection.result = 'pending';
      result.pending = true;
      return finish(DEEP_PENDING, 'the old tests pass on the new code; the deep check (planted bugs) has not run yet, so whether the new tests still catch what the old ones caught is not known');
    }
    // Part 2: the same seeded sample was planted on both sides (above).
    if (planError) throw planError;
    Object.assign(result.detection, { scope: plan.scope, sites: plan.sites, focus_sites: plan.focusSites, files: plan.files.length });
    if (!plan.picked.length && changes.length && changes.every((c) => c.data)) {
      result.detection.result = 'off';
      return finish('passed', 'the old tests, with the old data they read, pass on the new code, and only data the tests read changed');
    }
    if (!plan.picked.length) {
      result.detection.result = 'inconclusive';
      return finish('inconclusive', 'no guarded source to plant mutants in, so a drop in detection can\'t be measured');
    }
    if (poolError) throw poolError;
    // A planted bug is in doubt when a side that matters didn't finish on it: the old tests
    // (unless the new tests caught it anyway), or the new tests on one the old tests caught.
    // On a busy machine that is usually load, not the tests. Each one in doubt (up to
    // SETTLE_MAX) is settled: the side in doubt runs again alone, old side first. If the old
    // tests then miss it, it can't be lost; if they catch it, the new side must catch it too,
    // settled the same way when it didn't finish. What is still not measured stays in doubt.
    const inDoubt = (o) => !o.replaced && ((o.old === 'not-measured' && o.new !== 'caught') || (o.old === 'caught' && o.new === 'not-measured'));
    const settleStarted = Date.now();
    let settledCount = 0;
    const settleOne = async (i) => {
      const o = outcomes[i];
      const m = plan.picked[i];
      const settled = [];
      let byOld = firstPass[i].byOld;
      if (o.old === 'not-measured') {
        byOld = await settleSide(oldTpl.dir, m, `m${i}-settle-old`, byOld);
        o.old = sideResult(byOld);
        settled.push({ side: 'old', result: o.old });
      }
      if (o.old === 'caught' && o.new === 'not-measured') {
        const k = await settleSide(newTpl.dir, m, `m${i}-settle-new`, firstPass[i].byNew);
        o.new = sideResult(k);
        settled.push({ side: 'new', result: o.new });
        if (o.new === 'not-measured') o.not_measured = { side: 'new', checks: k.unfinished };
      }
      if (o.old === 'not-measured') o.not_measured = { side: 'old', checks: byOld.unfinished };
      else if (o.new !== 'not-measured') delete o.not_measured;
      o.settled = settled;
      firstPass[i].byOld = byOld;
    };
    for (let i = 0; i < outcomes.length && settledCount < SETTLE_MAX; i++) {
      if (!inDoubt(outcomes[i])) continue;
      settledCount++;
      await settleOne(i);
    }
    // Replacing: a bug that neither side finishes on, each run alone, measured nothing. It is
    // set aside (kept in the result, `replaced`) and the next bug in the sample's order takes
    // its place, measured and settled like the others. Only when the old side was settled
    // alone and still didn't finish, and the new side, run alone too, didn't finish either.
    // Never for a bug the old tests caught or one the new tests finish on (REPLACE_MAX).
    const replaceStarted = Date.now();
    let replacedCount = 0;
    for (let i = 0; i < outcomes.length && replacedCount < REPLACE_MAX && replacedCount < plan.spares.length && !abandon; i++) {
      const o = outcomes[i];
      if (o.replaced || o.old !== 'not-measured' || o.new !== 'not-measured') continue;
      if (!o.settled?.some((x) => x.side === 'old')) continue;
      if (!o.settled.some((x) => x.side === 'new')) {
        const k = await settleSide(newTpl.dir, plan.picked[i], `m${i}-settle-new`, firstPass[i].byNew);
        o.new = sideResult(k);
        o.settled.push({ side: 'new', result: o.new });
        if (o.new !== 'not-measured') continue;
      }
      // Neither side finishes on it alone: replaced.
      const spare = plan.spares[replacedCount++];
      const j = plan.picked.length;
      plan.picked.push(spare);
      await measure(spare, j);
      o.replaced = { by: j };
      outcomes[j].replaces = i;
      if (inDoubt(outcomes[j])) await settleOne(j);
    }
    if (replacedCount) timings.mutants.replace = { wall_ms: Date.now() - replaceStarted, mutants: replacedCount };
    // From here on, a replaced bug counts nowhere: the one that took its place does.
    const all = outcomes;
    const sample = all.filter((o) => !o.replaced);
    if (settledCount) timings.mutants.settle = { wall_ms: Date.now() - settleStarted, mutants: settledCount };
    // Confirming: a planted bug that looks lost (old caught, new missed) runs again on both
    // sides, alone, every check, with the limit a retry gets. Under load a test can fail for
    // reasons of its own (a per-test timeout), which reads as a catch on the old side and an
    // unrelated file's bug then looks lost on a change that only adds a test. Rules:
    // - old catches again and new misses again: a real loss (`detection-dropped`).
    // - anything else (old misses or doesn't finish alone, or new catches or doesn't finish
    //   alone): unresolved. Held, never passed: evidence that disagrees isn't a pass.
    // A side settled alone above already has its run alone and isn't run again. Confirming
    // stops at the first real loss (the verdict is then known) and after CONFIRM_MAX bugs; a
    // loss not confirmed counts as a loss, as before.
    const confirmSide = async (tplDir, m, label) => {
      const bucket = label.endsWith('-old') ? timings.mutants.old : timings.mutants.new;
      const c = copyOf(tplDir);
      const unfinished = [];
      try {
        createContainer(c.dir).write(m.file, m.mutatedText);
        for (const ob of ordered) {
          const r = await run(bucket, { ...ob, timeout_ms: againLimit(ob) }, c.dir, { logName: `${logPrefix}-${label}-${ob.id}` });
          if (r.passed) continue;
          if (ranAndFailed(r)) return 'caught';
          unfinished.push(ob.id);
        }
      } finally {
        c.cleanup();
      }
      return unfinished.length ? 'not-measured' : 'missed';
    };
    const confirmStarted = Date.now();
    let confirmedCount = 0;
    for (let i = 0; i < outcomes.length && confirmedCount < CONFIRM_MAX; i++) {
      const o = outcomes[i];
      if (!(o.old === 'caught' && o.new === 'missed')) continue;
      confirmedCount++;
      const m = plan.picked[i];
      const aloneOld = o.settled?.some((s) => s.side === 'old');
      const aloneNew = o.settled?.some((s) => s.side === 'new');
      const old = aloneOld ? 'caught' : await confirmSide(oldTpl.dir, m, `m${i}-confirm-old`);
      const now = old !== 'caught' || aloneNew ? null : await confirmSide(newTpl.dir, m, `m${i}-confirm-new`);
      o.confirmed = { old, ...(now ? { new: now } : {}) };
      if (old === 'caught' && (aloneNew || now === 'missed')) break;
      o.unresolved = true;
    }
    if (confirmedCount) timings.mutants.confirm = { wall_ms: Date.now() - confirmStarted, mutants: confirmedCount };
    const unresolved = sample.filter((o) => o.unresolved);
    const baseKilled = sample.filter((o) => o.old === 'caught').length;
    const lost = sample.filter((o) => o.old === 'caught' && o.new === 'missed' && !o.unresolved);
    const oldUnmeasured = sample.filter((o) => o.old === 'not-measured' && o.new !== 'caught');
    const newUnmeasured = sample.filter((o) => o.old === 'caught' && o.new === 'not-measured');
    const newOnly = sample.filter((o) => o.old === 'not-measured' && o.new === 'caught');
    const unmeasured = [...oldUnmeasured, ...newUnmeasured];
    const brief = ({ file, line, operator, before, after }) => ({ file, line, operator, before, after });
    Object.assign(result.detection, {
      sampled: sample.length,
      old_caught: baseKilled,
      new_caught: sample.filter((o) => o.old === 'caught' && o.new === 'caught').length,
      lost: lost.map(brief),
      // Only when used, so results where every run finished are unchanged.
      ...(newOnly.length ? { new_caught_old_unmeasured: newOnly.length } : {}),
      ...(settledCount ? { settled: settledCount } : {}),
      ...(confirmedCount ? { confirmed: confirmedCount } : {}),
      ...(unresolved.length ? { unresolved: unresolved.map((o) => ({ ...brief(o), confirmed: o.confirmed })) } : {}),
      // Only when some run didn't finish, so other results are unchanged.
      ...(unmeasured.length ? {
        old_not_measured: oldUnmeasured.length,
        new_not_measured: newUnmeasured.length,
        not_measured: unmeasured.map((o) => ({ ...brief(o), side: o.not_measured.side, checks: o.not_measured.checks })),
      } : {}),
      ...(replacedCount ? { replaced: all.filter((o) => o.replaced).map((o) => ({ ...brief(o), checks: o.not_measured?.checks || [] })) } : {}),
      mutants: all,
    });
    const example = (o) => {
      const c = o.not_measured.checks[0];
      return `${o.file}:${o.line} \`${o.before}\` → \`${o.after}\`: "${checks.find((x) => x.id === c.check)?.run || c.check}" ${c.reason}`;
    };
    const tried = (o) => `a retry with a longer time limit${o.settled?.length ? ' and again with nothing else running' : ''}`;
    // The verdict, when some mutant couldn't be measured (its run didn't finish, neither did
    // the retry with up to RETRY_FACTOR times the limit, nor settling it alone):
    // - A pass must rest on evidence for every sampled mutant: each one the old tests catch,
    //   the new tests catch too. A mutant the old tests didn't finish on may be one they catch
    //   by hanging (a real infinite loop the mutant causes) or one the machine was too loaded
    //   to run; the guard can't tell which, so it can't say the new tests still catch it. A
    //   mutant the old tests caught and the new tests didn't finish on is the same gap on the
    //   other side. Either way the result is `inconclusive` (a person decides), never `passed`.
    //   Treating an old-side hang as "not caught" and passing would let a change delete the
    //   only test that hangs on a mutant; treating it as caught would let load raise the bar.
    // - A mutant the old tests didn't finish on but the new tests catch is no gap: whatever the
    //   old tests did, the new tests still catch it (`new_caught_old_unmeasured`).
    // - Settling only removes doubt the machine caused: a run that finishes when alone counts
    //   as that side's result; one that still doesn't stays in doubt, as before. A real hang
    //   hangs alone too, so deleting the only test that hangs on a mutant still can't pass.
    // - A mutant the new tests measurably miss is a drop on its own, so `detection-dropped`
    //   takes precedence: it is the stronger finding and both block.
    // - If no measured mutant is caught by the old tests, a drop can't be measured at all:
    //   inconclusive, as for any such sample.
    const unsettled = () => {
      const o = unresolved[0];
      const how = o.confirmed.old !== 'caught'
        ? `the old tests caught it once but, run again alone, ${o.confirmed.old === 'missed' ? 'missed it' : "didn't finish"}`
        : `the new tests missed it once but, run again alone, ${o.confirmed.new === 'caught' ? 'caught it' : "didn't finish"}`;
      return `${unresolved.length} sampled mutant${unresolved.length > 1 ? 's' : ''} gave different results when run again (e.g. ${o.file}:${o.line} \`${o.before}\` → \`${o.after}\`: ${how}), so it can't be told whether detection dropped`;
    };
    const gaps = () => [
      unresolved.length ? unsettled() : '',
      oldUnmeasured.length ? `the old tests didn't finish on ${oldUnmeasured.length} of the ${sample.length} sampled mutants, even on ${tried(oldUnmeasured[0])} (e.g. ${example(oldUnmeasured[0])}): they may hang on it (a real infinite loop) or the machine may be overloaded, so it can't be told whether the new tests still catch it` : '',
      newUnmeasured.length ? `the new tests didn't finish on ${newUnmeasured.length} of the ${baseKilled} mutants the old tests caught, even on ${tried(newUnmeasured[0])} (e.g. ${example(newUnmeasured[0])}), so it can't be told whether detection dropped` : '',
    ].filter(Boolean).join('; ');
    if (baseKilled === 0) {
      result.detection.result = 'inconclusive';
      if (oldUnmeasured.length === sample.length) {
        return finishUnfinished(`none of the ${sample.length} sampled mutants could be measured on the old tests (e.g. ${example(oldUnmeasured[0])}, also on ${tried(oldUnmeasured[0])}), so a drop in detection can't be measured: a person must decide`);
      }
      const measured = sample.length - oldUnmeasured.length;
      return finish('inconclusive', `the old tests caught none of ${measured} sampled mutants${oldUnmeasured.length ? ` that could be measured (${oldUnmeasured.length} more couldn't be: e.g. ${example(oldUnmeasured[0])}, also on a retry)` : ''}, so a drop in detection can't be measured`);
    }
    if (lost.length) {
      result.detection.result = 'dropped';
      const ex = lost[0];
      return finish('detection-dropped', `the new tests miss ${lost.length} of ${baseKilled} mutants the old tests caught (e.g. ${ex.file}:${ex.line} \`${ex.before}\` → \`${ex.after}\`)${unmeasured.length ? `; also, ${gaps()}` : ''}`);
    }
    if (unmeasured.length || unresolved.length) {
      // Unresolved: held like a run that didn't finish (not cached, and a test approval doesn't
      // cover it). Proving again adds evidence; nothing here can turn it into a pass.
      result.detection.result = 'inconclusive';
      return finishUnfinished(`${gaps()}: a person must decide, or prove again with --force once the checks can finish`);
    }
    result.detection.result = 'kept';
    return finish('passed', `the old tests pass on the new code, and the new tests catch all ${baseKilled} of the ${sample.length} sampled mutants the old tests caught${replacedCount ? ` (${replacedCount} more could be measured on neither side, even alone, and were replaced by the next ones)` : ''} (seed ${seed})`);
  } finally {
    oldTpl?.cleanup();
    newTpl.cleanup();
  }
}

/**
 * Like Promise.all, but returns (or throws the first error) only once every promise has
 * settled: a run that is still going must not have its folders removed under it.
 */
export async function allSettled(promises) {
  const settled = await Promise.allSettled(promises);
  const failed = settled.find((x) => x.status === 'rejected');
  if (failed) throw failed.reason;
  return settled.map((x) => x.value);
}

/**
 * How many checks a guard runs at once by default: at most 2. Test suites use several cores
 * each; four at once slowed each other several times over (a 27 s suite took minutes), which
 * cost more than it saved and turned into timeouts. One core is left for the rest of the machine.
 */
export const MAX_DEFAULT_JOBS = 2;
export function defaultJobs() {
  return Math.min(MAX_DEFAULT_JOBS, Math.max(1, os.cpus().length - 1));
}

/** A counting semaphore: at most `n` holders at once, waiters served in order. */
export function semaphore(n) {
  let free = n;
  const waiting = [];
  return {
    acquire: () => (free > 0 ? (free--, Promise.resolve()) : new Promise((resolve) => waiting.push(resolve))),
    release: () => {
      const next = waiting.shift();
      if (next) next();
      else free++;
    },
  };
}

/** Failing test names in a check's output: TAP ("not ok N - name"), node --test's spec reporter ("✖ name"), pytest ("FAILED a::b"), Jest/Vitest ("FAIL path"). At most 10. */
export function failingTests(output) {
  const names = [];
  for (const line of String(output || '').split('\n')) {
    if (/^\s*not ok \d+ .*#\s*(TODO|SKIP)\b/i.test(line)) continue; // a TODO/SKIP directive isn't a failure
    const m = /^\s*not ok \d+ - (.+?)(?:\s+#\s.*)?$/.exec(line) || /^\s*\u2716 (.+?)(?: \([\d.]+m?s\))?$/.exec(line) || /^FAILED (\S+)/.exec(line) || /^\s*FAIL\s+(\S+)/.exec(line);
    if (m && /^failing tests:?$/.test(m[1].trim())) continue; // the spec reporter's summary header
    if (m && !names.includes(m[1].trim())) names.push(m[1].trim());
    if (names.length >= 10) break;
  }
  return names;
}

const testNames = (runs) => [...new Set(runs.filter((r) => !r.passed).flatMap((r) => r.failed_tests || []))];

/** Test files added between `base` and `rev` (null: the staged index). Renames count as added. */
export function addedTestFiles(root, base, rev, testGlobs) {
  const args = rev ? ['diff', '--name-status', '--no-renames', '-z', base, rev] : ['diff', '--cached', '--name-status', '--no-renames', '-z', base];
  const parts = (g.git(root, args, { allowFail: true, trim: false }) || '').split('\0');
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] === 'A' && testGlobs.some((gl) => matchGlob(parts[i + 1], gl))) out.push(parts[i + 1]);
  }
  return out;
}

function failedList(runs, checks) {
  return runs.filter((r) => !r.passed).map((r) => {
    const ob = checks.find((c) => c.id === r.check);
    return `"${ob?.run || r.check}" exit ${r.exit}${r.timed_out ? ', timed out' : ''}`;
  }).join(', ');
}

/**
 * Put the base versions of changed tests and runner config back into `dir`. A renamed test
 * counts as the old file deleted and the new one added: the old one comes back, the new one
 * stays (added tests are free). For package.json, pyproject.toml and setup.cfg only the
 * test settings go back (test-setup.js), so dependency changes in the same file stay.
 */
export function restoreOldTests(root, base, changes, dir) {
  const restored = [];
  const copy = createContainer(dir);
  // A file written back must keep its executable bit: the check may run it (./run-tests.sh),
  // and a script that can't start ends in exit 126, which says nothing about the change.
  let modes = null;
  const modeAtBase = (rel) => {
    modes ||= new Map(g.treeEntries(root, base).map((e) => [e.path, e.mode]));
    return modes.get(rel);
  };
  // The change may have put a link (or a file) where the base had a folder: the copy gets the
  // base's layout back, so the old tests run from where they were.
  const put = (rel) => {
    const data = g.showFileBuffer(root, base, rel);
    if (data === null) return;
    copy.makeRealParents(rel);
    copy.remove(rel, { folder: true });
    const mode = modeAtBase(rel);
    if (mode === '120000') copy.link(rel, data.toString('utf8'));
    else copy.write(rel, data, mode === '100755' ? { mode: 0o755 } : {});
    restored.push(rel);
  };
  const drop = (rel) => {
    copy.remove(rel);
    restored.push(`-${rel}`);
  };
  // A settings file the change made a link (or put under one) isn't read: null.
  const plainText = (rel) => {
    try {
      return copy.readPlain(rel)?.toString('utf8') ?? null;
    } catch (err) {
      if (err instanceof UnsafePathError) return null;
      throw err;
    }
  };
  for (const c of changes) {
    // package.json, pyproject.toml, setup.cfg: only the test settings go back, so other
    // changes in the same file (dependencies, build settings) stay. One that isn't a plain
    // file any more goes back whole.
    if (c.kind === 'package-scripts' || c.kind === 'config-section') {
      const before = g.showFile(root, base, c.oldPath || c.path);
      const now = plainText(c.path);
      const merged = now === null ? null : restoreTestSettings(c.path, before, now);
      if (merged === null) put(c.oldPath || c.path);
      else {
        copy.write(c.path, merged);
        restored.push(`${c.path} (test settings)`);
      }
      continue;
    }
    if (c.status === 'A') drop(c.path);
    else if (c.status === 'R') {
      put(c.oldPath);
      if (c.kind === 'runner-config') drop(c.path);
    } else put(c.path);
  }
  return restored;
}

function treeFiles(root, rev) {
  if (rev) return g.treeEntries(root, rev).filter((e) => e.mode?.startsWith('100')).map((e) => e.path);
  return g.indexEntries(root).filter((e) => e.stage === 0 && e.mode.startsWith('100')).map((e) => e.path);
}

// ---------------------------------------------------------------- test → code links
// Which source files a test file exercises, so their bugs are planted first. Shared: four
// ways a test reaches code, resolved against the repo's files the same way for every language.
//   1. A relative path (JS/TS imports, Ruby require_relative, PHP require).
//   2. A module or class name (Python, Go, Rust, Java/Kotlin, C#, PHP, Ruby require): its
//      parts become a path, matched as a path suffix, so src/, lib/ and src/main/java/ roots
//      need no configuration.
//   3. The same package without an import (Go tests, Java/Kotlin tests in the same package).
//   4. The naming convention: test_calc.py, calc_test.go, calc.test.ts, calc_spec.rb,
//      CalcTest.java, CalcTests.cs → calc.* / Calc.* in the same language.
// Only the import syntax is per language (IMPORTS below).

const JS_FAMILY = ['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts'];
const C_FAMILY = ['.c', '.cc', '.cpp', '.h'];
const familyOf = (ext) => (JS_FAMILY.includes(ext) ? JS_FAMILY : C_FAMILY.includes(ext) ? C_FAMILY : [ext]);

const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;

/**
 * Per language: what a test file names. Each returns specs:
 * { rel: './x' } a path relative to the test, { mod: ['a', 'b'] } a module/class name,
 * { pkg: ['a', 'b'] } a package (directory) whose files all count. `loose`: the name's
 * leading parts may not be folders (C# namespaces, PHP's PSR-4 prefixes), so they may drop.
 */
const IMPORTS = {
  js: (t) => [...t.matchAll(IMPORT_RE)].map((m) => m[1]).filter((s) => s.startsWith('.')).map((rel) => ({ rel })),
  py: (t) => {
    const out = [];
    // `from a import b, c` or a parenthesised list over several lines.
    // The module name is words joined by single dots, so a line of dots alone can't backtrack
    // quadratically (`([\w.]*)` after `(\.*)` took seconds on a test line of 40,000 dots).
    for (const m of t.matchAll(/^[ \t]*from[ \t]+(\.*)((?:\w+(?:\.\w+)*)?)[ \t]+import[ \t]+(?:\(([^)]*)\)|([^\n#]*))/gm)) {
      const [, dots, mod, inParens, onLine] = m;
      const names = (inParens ?? onLine).replace(/#[^\n]*/g, '');
      const base = mod ? mod.split('.') : [];
      const spec = (parts) => (dots ? { rel: `${dots.length === 1 ? '.' : '../'.repeat(dots.length - 1).slice(0, -1)}/${parts.join('/')}` } : { mod: parts });
      if (base.length) out.push(spec(base));
      for (const nm of names.split(/[,\n]/).map((x) => x.trim().split(/\s+/)[0]).filter((x) => /^\w+$/.test(x))) out.push(spec([...base, nm]));
    }
    for (const m of t.matchAll(/^[ \t]*import[ \t]+([\w., \t]+)/gm)) {
      for (const one of m[1].split(',')) {
        const mod = one.trim().split(/\s+/)[0];
        if (/^[\w.]+$/.test(mod)) out.push({ mod: mod.split('.') });
      }
    }
    return out;
  },
  go: (t) => {
    const out = [];
    for (const m of t.matchAll(/^\s*import\s*(?:\(([^)]*)\)|(?:[\w.]+\s+)?"([^"]+)")/gm)) {
      const block = m[1] ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : [m[2]];
      for (const p of block) out.push({ pkg: p.split('/') });
    }
    return out;
  },
  rs: (t) => {
    const out = [];
    for (const m of t.matchAll(/^\s*(?:pub\s+)?use\s+([\w:]+)(?:::\{([^}]*)\})?/gm)) {
      const parts = m[1].split('::').filter(Boolean);
      if (['std', 'core', 'alloc', 'super', 'self'].includes(parts[0])) continue;
      const inner = parts.slice(1); // past the crate name (or `crate`)
      for (let k = inner.length; k >= 0; k--) out.push({ mod: k ? inner.slice(0, k) : ['lib'], root: 'src' });
      for (const nm of (m[2] || '').split(',').map((x) => x.trim().split(/\s|:/)[0]).filter(Boolean)) out.push({ mod: [...inner, nm], root: 'src' });
    }
    return out;
  },
  java: (t) => {
    const out = [];
    for (const m of t.matchAll(/^\s*import\s+(?:static\s+)?([\w.]+)(?:\.\*)?\s*;?/gm)) {
      const parts = m[1].split('.');
      out.push({ mod: parts });
      if (parts.length > 1) out.push({ mod: parts.slice(0, -1) }); // a static member's class
    }
    const pkg = t.match(/^\s*package\s+([\w.]+)/m);
    if (pkg) out.push({ pkg: pkg[1].split('.') });
    return out;
  },
  cs: (t) => [...t.matchAll(/^\s*(?:global\s+)?using\s+(?:static\s+)?([\w.]+)\s*;/gm)].flatMap((m) => [{ pkg: m[1].split('.') }, { mod: m[1].split('.'), loose: true }]),
  php: (t) => [
    ...[...t.matchAll(/^\s*use\s+([\w\\]+)/gm)].map((m) => ({ mod: m[1].split('\\').filter(Boolean), loose: true })),
    ...[...t.matchAll(/\b(?:require|include)(?:_once)?\s*\(?\s*(?:__DIR__\s*\.\s*)?['"]([^'"]+)['"]/g)].map((m) => ({ rel: m[1].startsWith('.') ? m[1] : `./${m[1].replace(/^\//, '')}` })),
  ],
  rb: (t) => [
    ...[...t.matchAll(/^\s*require_relative\s*\(?\s*['"]([^'"]+)['"]/gm)].map((m) => ({ rel: m[1].startsWith('.') ? m[1] : `./${m[1]}` })),
    ...[...t.matchAll(/^\s*require\s*\(?\s*['"]([^'"]+)['"]/gm)].map((m) => ({ mod: m[1].split('/') })),
  ],
};
IMPORTS.kt = IMPORTS.java;
const IMPORT_LANG = { ...Object.fromEntries(JS_FAMILY.map((e) => [e, 'js'])), '.py': 'py', '.go': 'go', '.rs': 'rs', '.java': 'java', '.kt': 'kt', '.cs': 'cs', '.php': 'php', '.rb': 'rb' };

// Test-name affixes, stripped to get the name of the code under test.
const TEST_NAME = [/^test_(.+)$/, /^(.+)_test$/, /^(.+)_spec$/, /^(.+)\.(?:test|spec)$/, /^(.+?)(?:Tests?|Spec|IT)$/, /^Test(.+)$/];
const NOT_A_SUBJECT = new Set(['index', 'mod', 'lib', 'main', '__init__', 'conftest', 'helper', 'helpers', 'util', 'utils', 'setup', 'spec_helper', 'test_helper']);

const indexCache = new WeakMap();
/** Files by base name and by directory, built once per set of known files. */
function fileIndex(known) {
  let ix = indexCache.get(known);
  if (ix) return ix;
  ix = { byBase: new Map(), byDir: new Map() };
  for (const p of known) {
    const base = path.posix.basename(p);
    const dir = path.posix.dirname(p);
    if (!ix.byBase.has(base)) ix.byBase.set(base, []);
    ix.byBase.get(base).push(p);
    if (!ix.byDir.has(dir)) ix.byDir.set(dir, []);
    ix.byDir.get(dir).push(p);
  }
  indexCache.set(known, ix);
  return ix;
}
const endsWithPath = (p, suffix) => p === suffix || p.endsWith(`/${suffix}`);

/**
 * Of several files that answer one name, the ones nearest the test: most folders in common
 * at the start of the path and just above the file (src/test/java/a ~ src/main/java/a), then
 * the shortest path (lib/calc.rb before vendor/x/calc.rb).
 */
function nearest(testPath, files) {
  if (files.length < 2) return files;
  const td = path.posix.dirname(testPath).split('/');
  const score = (p) => {
    const d = path.posix.dirname(p).split('/');
    let head = 0;
    while (head < d.length && head < td.length && d[head] === td[head] && d[head] !== '.') head++;
    let tail = 0;
    while (tail < d.length - head && tail < td.length - head && d[d.length - 1 - tail] === td[td.length - 1 - tail] && d[d.length - 1 - tail] !== '.') tail++;
    return [head + tail, -d.length];
  };
  const scored = files.map((p) => [p, score(p)]);
  const best = scored.reduce((a, [, s]) => (s[0] > a[0] || (s[0] === a[0] && s[1] > a[1]) ? s : a), [-1, -Infinity]);
  return scored.filter(([, s]) => s[0] === best[0] && s[1] === best[1]).map(([p]) => p);
}

/** Source files a test file exercises: imports, same package, naming convention. */
export function importedFiles(testPath, text, known) {
  const out = new Set();
  const t = String(text || '');
  const ext = path.posix.extname(testPath);
  const lang = IMPORT_LANG[ext];
  const family = familyOf(ext);
  const ix = fileIndex(known);
  const dir = path.posix.dirname(testPath);
  const add = (p) => {
    if (p !== testPath && known.has(p)) out.add(p);
  };
  // A path without its extension (or with a JS one standing for a TS file): every file it may be.
  const candidates = (rel) => {
    const stem = rel.replace(/\.(?:js|mjs|cjs|jsx)$/, '');
    const exts = family.length > 1 ? family : [ext];
    const index = lang === 'py' ? ['__init__'] : lang === 'rs' ? ['mod'] : lang === 'js' ? ['index'] : [];
    return [rel, ...exts.map((e) => stem + e), ...index.flatMap((nm) => exts.map((e) => `${stem}/${nm}${e}`))];
  };
  const specs = lang ? IMPORTS[lang](t) : [];
  for (const s of specs) {
    if (s.rel) {
      const rel = path.posix.normalize(path.posix.join(dir, s.rel));
      for (const c of candidates(rel)) add(c);
    } else if (s.mod) {
      const tries = s.loose ? s.mod.map((_, k) => s.mod.slice(k)) : [s.mod];
      for (const parts of tries) {
        const hits = [];
        for (const c of candidates(parts.join('/'))) {
          for (const p of ix.byBase.get(path.posix.basename(c)) || []) {
            if (endsWithPath(p, c) && (!s.root || p.startsWith(`${s.root}/`) || p.includes(`/${s.root}/`))) hits.push(p);
          }
        }
        if (!hits.length) continue;
        for (const p of nearest(testPath, hits)) add(p);
        break;
      }
    } else if (s.pkg) {
      // The package's directory, matched by its longest tail that exists (Go module paths
      // and C# namespaces carry a prefix the folders don't).
      for (let k = 0; k < s.pkg.length; k++) {
        const tail = s.pkg.slice(k).join('/');
        const dirs = [...ix.byDir.keys()].filter((d) => endsWithPath(d, tail));
        if (!dirs.length) continue;
        for (const d of dirs) for (const p of ix.byDir.get(d)) if (family.includes(path.posix.extname(p)) && !p.endsWith('_test.go')) add(p);
        break;
      }
    }
  }
  // Go: a _test.go file is in the package it tests, with no import.
  if (ext === '.go') for (const p of ix.byDir.get(dir) || []) if (p.endsWith('.go') && !p.endsWith('_test.go')) add(p);
  // The naming convention. A test file with no test affix that sits in a test folder
  // (Rust's tests/calc.rs) is named after its subject as it is.
  const name = path.posix.basename(testPath, ext);
  const inTestDir = /(?:^|\/)(?:tests?|spec|__tests__)\//.test(testPath);
  const m = TEST_NAME.map((re) => name.match(re)).find(Boolean);
  const subject = m ? m[1] : inTestDir ? name : null;
  if (subject && !NOT_A_SUBJECT.has(subject)) {
    const hits = [];
    for (const nm of new Set([subject, subject.replace(/^./, (c) => c.toLowerCase())])) {
      for (const e of family) for (const p of ix.byBase.get(nm + e) || []) if (p !== testPath) hits.push(p);
    }
    for (const p of nearest(testPath, hits)) add(p);
  }
  return out;
}

/**
 * `loaded`, plus the files those re-export, followed through (an index file that passes other
 * files on). JS: `export … from './x.js'` lines. Python: what an `__init__.py` imports. Each
 * file is read as it was at the base and as it is now. Bounded: at most 200 files.
 */
function withReexports(loaded, textAt, known) {
  const out = new Set(loaded);
  const queue = [...out];
  while (queue.length && out.size < 200) {
    const file = queue.shift();
    const ext = path.posix.extname(file);
    const lang = IMPORT_LANG[ext];
    if (lang !== 'js' && !(lang === 'py' && path.posix.basename(file) === '__init__.py')) continue;
    for (const text of textAt(file)) {
      if (!text) continue;
      const passed = lang === 'js' ? (text.match(REEXPORT_RE) || []).join('\n') : text;
      if (!passed) continue;
      for (const f of IMPORTS[lang](passed).length ? importedFiles(file, passed, known) : []) {
        if (!out.has(f)) {
          out.add(f);
          queue.push(f);
        }
      }
    }
  }
  return out;
}
const REEXPORT_RE = /^\s*export\s+(?:\*(?:\s+as\s+[\w$]+)?|(?:type\s+)?\{[^}]*\})\s*from\s*['"][^'"]+['"]/gm;

/**
 * The seeded sample, both sides use it. Bugs are planted only where this change can have
 * weakened the tests: in guarded source the changed tests load (their old or their new version:
 * a test that stops importing a file must still catch that file's bugs), and in guarded source
 * the change itself touches. Lines the change touched and the loaded files come first; other
 * lines of touched files top up the budget. A file neither loaded nor touched is left alone:
 * a bug there says nothing about this change, and was how untouched files got cited.
 * A file that only passes other files on (`export … from './x.js'`, a Python `__init__.py`) is
 * followed to the files it names, so tests that load code through an index file are checked
 * on that code.
 * The sample is drawn from every file under the rule (`scope` "rule" instead of "change")
 * when a changed test, as it was before the change, loaded no guarded source POCP can see
 * (tests that run a command), or when nothing is left to plant.
 * Otherwise adding one import of a small file would narrow the check to that file.
 */
export function mutationPlan({ root, base, rev, dir, changes, sourceGlobs, exclude, guardGlobs, mutants, seed }) {
  const known = new Set(treeFiles(root, rev).filter((p) => !g.isProofPath(p)));
  const files = guardedSourceFiles({ root, rev, sourceGlobs, exclude, guardGlobs });
  const touched = g.changedLines(root, base, rev, files);
  const guarded = new Set(files);
  const imported = new Set();
  // A changed test that, before the change, loaded no guarded source POCP can see (it runs a
  // command, say): what it covers is unknown, so the sample can't be narrowed. Judged on the
  // old version only: a line added by the change can't narrow its own check. A new test file
  // has no old version; its own loads count (a limit: see SPEC §6.2).
  let blind = false;
  const textAt = (file) => [g.showFile(root, base, file), fs.existsSync(path.join(dir, file)) ? fs.readFileSync(path.join(dir, file), 'utf8') : null];
  const loads = (file, text) => withReexports(importedFiles(file, text, known), textAt, known);
  for (const c of changes.filter((x) => x.kind === 'test')) {
    const before = new Set();
    let old = false;
    for (const p of new Set([c.path, c.oldPath].filter(Boolean))) {
      const [was, now] = textAt(p);
      if (was) {
        old = true;
        for (const f of loads(p, was)) before.add(f);
      }
      if (now) for (const f of loads(p, now)) imported.add(f);
    }
    for (const f of before) imported.add(f);
    if (old && ![...before].some((f) => guarded.has(f))) blind = true;
  }
  const focus = [];
  let rest = [];
  const outside = [];
  for (const file of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, file), 'utf8');
    } catch {
      continue;
    }
    const inScope = imported.has(file) || touched.has(file);
    for (const site of mutationSites(text, file)) {
      const isFocus = imported.has(file) || Boolean(touched.get(file)?.has(site.line));
      (isFocus ? focus : inScope ? rest : outside).push({ file, site, text, focus: isFocus });
    }
  }
  const scope = !blind && focus.length + rest.length > 0 ? 'change' : 'rule';
  if (scope === 'rule') rest = [...rest, ...outside];
  const shuffle = (arr, rand) => {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  };
  shuffle(focus, prng(seed));
  shuffle(rest, prng(seed + 1));
  const toMutant = ({ file, site, text, focus: isFocus }) => {
    const mutatedText = applySite(text, site);
    return {
      file,
      line: site.line,
      operator: site.op,
      before: text.split('\n')[site.line - 1].trim().slice(0, 160),
      after: mutatedText.split('\n')[site.line - 1].trim().slice(0, 160),
      focus: isFocus,
      mutatedText,
    };
  };
  const inOrder = [...focus, ...rest];
  const picked = inOrder.slice(0, mutants).map(toMutant);
  // The next ones in the same order, for bugs neither side can finish on (REPLACE_MAX).
  const spares = inOrder.slice(mutants, mutants + REPLACE_MAX).map(toMutant);
  return { files, scope, sites: focus.length + rest.length, focusSites: focus.length, picked, spares };
}

/** One argument for `sh -c`: safe characters as they are, anything else single-quoted. */
export const shellQuote = (a) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${String(a).replace(/'/g, `'\\''`)}'`);

/** Files that configure test runners or load setup, checked for mentions of an edited test file. */
const SETUP_FILES = ['package.json', '**/package.json', '*.config.*', '**/*.config.*', '.mocharc*', '**/.mocharc*', 'pytest.ini', '**/pytest.ini', 'pyproject.toml', '**/pyproject.toml', 'setup.cfg', '**/setup.cfg', 'tox.ini', '**/tox.ini', 'conftest.py', '**/conftest.py', '.rspec', 'spec/spec_helper.rb', 'Makefile'];

/**
 * Whether the old-tests run can use `changed_test_command`, and with what. Only when every
 * guarded change is an ordinary, existing test file that was modified (an added, deleted or
 * renamed one, or any test setup, means the whole check), and every check is a rule's check
 * with a `changed_test_command`. Returns
 * { files, commands: [{ ob, argv, files }] } or { skip: reason }.
 */
export function changedTestPlan(changes, checks) {
  if (!changes.length) return { skip: 'no test files changed' };
  const other = changes.find((c) => c.kind !== 'test' || c.status !== 'M');
  if (other) return { skip: `${other.path} is ${other.kind !== 'test' ? `test setup (${other.kind})` : `a test file that was ${{ A: 'added', D: 'deleted', R: 'renamed' }[other.status] || `changed (${other.status})`}`}` };
  const files = [...new Set(changes.map((c) => c.path))].sort();
  const commands = [];
  const seen = new Set();
  for (const ob of checks) {
    if (!String(ob.source || '').startsWith('rule:')) return { skip: `check ${ob.id} doesn't come from a rule` };
    if (!ob.changed_test_command) return { skip: `check ${ob.id} has no changed_test_command` };
    // A path starting with "-" would read as an option; "./" keeps it a path.
    const rel = files.map((f) => (ob.cwd ? path.posix.relative(ob.cwd, f) : f)).map((f) => (f.startsWith('-') ? `./${f}` : f));
    if (rel.some((f) => f.startsWith('../'))) return { skip: `an edited test file is outside check ${ob.id}'s cwd` };
    const key = JSON.stringify([ob.changed_test_command, ob.cwd || '', ob.timeout_ms || 0]);
    if (seen.has(key)) continue;
    seen.add(key);
    commands.push({ ob, argv: ob.changed_test_command, files: rel });
  }
  // Nothing to run is never a pass.
  if (!commands.length) return { skip: 'no check to run the edited tests with' };
  return { files, commands };
}

/**
 * Test counts from a run's summary: node --test (TAP "# pass N" or spec "ℹ pass N"), Jest
 * ("Tests: 2 passed, 3 total"), Vitest ("Tests  2 passed (2)"), pytest ("== 2 passed in 0.1s =="
 * or "no tests ran"), RSpec ("3 examples, 0 failures"), Mocha ("2 passing"). null when none
 * is recognized: the caller treats that as unknown, never as a pass.
 */
export function countTests(output) {
  const s = String(output || '');
  const last = (re) => {
    let m;
    let v = null;
    const gre = new RegExp(re.source, 'gm');
    while ((m = gre.exec(s))) v = m;
    return v;
  };
  const parts = (text) => {
    const out = { passed: 0, failed: 0, skipped: 0 };
    for (const [, n, what] of String(text).matchAll(/(\d+) (passed|passing|failed|failing|failures?|errors?|skipped|pending|todo)\b/g)) {
      if (/^pass/.test(what)) out.passed += Number(n);
      else if (/^(fail|error)/.test(what)) out.failed += Number(n);
      else out.skipped += Number(n);
    }
    return out;
  };
  const node = last(/^(?:# |\u2139 )pass (\d+)\s*$/);
  if (node) {
    const fail = last(/^(?:# |\u2139 )fail (\d+)\s*$/);
    const skip = last(/^(?:# |\u2139 )skipped (\d+)\s*$/);
    const todo = last(/^(?:# |\u2139 )todo (\d+)\s*$/);
    return { passed: Number(node[1]), failed: fail ? Number(fail[1]) : 0, skipped: (skip ? Number(skip[1]) : 0) + (todo ? Number(todo[1]) : 0) };
  }
  if (/^=+ no tests ran\b/m.test(s)) return { passed: 0, failed: 0, skipped: 0 };
  const jest = last(/^Tests:\s+(.*\btotal)\s*$/);
  if (jest) return parts(jest[1]);
  const vitest = last(/^\s*Tests\s+(.*\(\d+\))\s*$/);
  if (vitest) return parts(vitest[1]);
  const pytest = last(/^=+ (.*\b(?:passed|failed|skipped|errors?)\b.*) in [\d.]+m?s\b.*=+\s*$/);
  if (pytest) return parts(pytest[1]);
  const rspec = last(/^(\d+) examples?, (\d+) failures?(?:, (\d+) pending)?/);
  if (rspec) return { passed: Number(rspec[1]) - Number(rspec[2]) - Number(rspec[3] || 0), failed: Number(rspec[2]), skipped: Number(rspec[3] || 0) };
  const mocha = last(/^\s+(\d+) passing \(/);
  if (mocha) {
    const fail = last(/^\s+(\d+) failing\s*$/);
    const pend = last(/^\s+(\d+) pending\s*$/);
    return { passed: Number(mocha[1]), failed: fail ? Number(fail[1]) : 0, skipped: pend ? Number(pend[1]) : 0 };
  }
  return null;
}

/**
 * True when every passing top-level result in TAP or node's spec output is a file name from
 * `files`: node --test lists a file that ran no test as one passing entry named after it.
 */
export function fileLevelOnly(output, files) {
  const names = [];
  for (const line of String(output || '').split('\n')) {
    if (/#\s*(SKIP|TODO)\b/i.test(line)) continue;
    const m = /^ok \d+ - (.+?)\s*$/.exec(line) || /^\u2714 (.+?)(?: \([\d.]+m?s\))?\s*$/.exec(line);
    if (m) names.push(m[1]);
  }
  if (!names.length) return false;
  const isFile = (n) => files.some((f) => n === f || n.endsWith(`/${f}`) || f.endsWith(`/${n}`));
  return names.every(isFile);
}

/**
 * Whether any of `files` may be test setup: mentioned by name (without extension) in another
 * test file or in runner config (`runnerGlobs`: jest/vitest/mocha/pytest config, package.json
 * and the like). Any mention counts, imports split over lines and setup files a config loads
 * included; a false match only means the whole check runs. Returns { file, by } for a
 * mention, { unknown: why } when the scan couldn't finish (too many files, a file too large
 * or unreadable), or null when it ruled setup out.
 */
export function importedByOtherTests(dir, files, testGlobs, runnerGlobs = []) {
  const MAX_FILES = 5000;
  const MAX_BYTES = 1_000_000;
  const globs = [...testGlobs, ...runnerGlobs];
  const others = [];
  let incomplete = null;
  const walk = (rel) => {
    if (incomplete) return;
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      incomplete = `couldn't list ${rel || 'the tree'}`;
      return;
    }
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (!files.includes(r) && globs.some((gl) => matchGlob(r, gl))) {
        others.push(r);
        if (others.length > MAX_FILES) {
          incomplete = `more than ${MAX_FILES} test and config files to check`;
          return;
        }
      }
    }
  };
  walk('');
  if (incomplete) return { unknown: incomplete };
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const texts = new Map();
  for (const o of others) {
    try {
      if (fs.statSync(path.join(dir, o)).size > MAX_BYTES) return { unknown: `${o} is too large to check` };
      texts.set(o, fs.readFileSync(path.join(dir, o), 'utf8'));
    } catch {
      return { unknown: `couldn't read ${o}` };
    }
  }
  for (const f of files) {
    const stem = path.posix.basename(f).replace(/\.[^.]+$/, '');
    const re = new RegExp(`(^|[^A-Za-z0-9_])${esc(stem)}([^A-Za-z0-9_]|$)`);
    for (const [o, text] of texts) if (re.test(text)) return { file: f, by: o };
  }
  return null;
}
