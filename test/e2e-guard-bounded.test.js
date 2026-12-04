// Deep mode in bounded time (SPEC §6.2). Planted-bug runs start with a limit taken from the
// suite's measured time (5×, at least 30 s, never above the check's own), not the 10-minute
// default; a guard runs at most 2 checks at once; and a planted bug that looks lost is run
// again alone on both sides before it counts. None of this can turn doubt into a pass:
// - a run that hits the shorter limit is retried and settled like any run that didn't finish;
// - a loss that repeats is `detection-dropped`, as before;
// - a loss that doesn't repeat stays unresolved: held (inconclusive), never passed.
// Time is simulated: the fake runner reads the limit it is given instead of waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIRM_MAX, defaultJobs, MAX_DEFAULT_JOBS, BOUNDED_RETRY_FACTOR, mutationPlan, REPLACE_MAX, retryLimit, runGuardCheck, runLimit } from '../src/guard-check.js';
import { createProcessRunner } from '../src/runner.js';
import { git, write } from './helpers.js';

const TEN_MINUTES = 600_000;

// src/math.js is what the tests import; src/util.js is a file no change here touches.
const MATH = 'export function add(a, b) {\n  return a + b;\n}\n\nexport function isPositive(n) {\n  return n > 0;\n}\n';
const UTIL = 'export function dec(n) {\n  return n - 1;\n}\n\nexport function big(n) {\n  return n > 10;\n}\n';
const ADD = "import { add } from '../src/math.js';\nif (add(2, 3) !== 5) process.exit(1);\n";
const POS5 = "import { isPositive } from '../src/math.js';\nif (isPositive(5) !== true) process.exit(1);\n";
const HALF = "import { dec, big } from '../src/util.js';\nif (dec(4) !== 3 || big(10) || !big(11)) process.exit(1);\n";
const EXTRA = "import { add } from '../src/math.js';\nif (add(0, 0) !== 0) process.exit(1);\n";
// An added test that also loads src/util.js (and asserts nothing about it): bugs are planted only
// in files the changed tests load or the change touches, so this is what puts util.js in the sample.
const EXTRA_UTIL = `${EXTRA}import '../src/util.js';\n`;
const ALL = 'for f in test/*.check.mjs; do node "$f" || exit 1; done';

const runner = createProcessRunner();
/**
 * A runner that runs the check for real, except where `fake(info)` returns a result instead:
 * info = { log, limit, utilMutated, math } (`limit` is the time limit the guard gave the run).
 */
function fakeRunner(fake = () => null) {
  const seen = [];
  const run = async (ob, dir, opts) => {
    const log = opts?.logName || '';
    const info = {
      log,
      limit: ob.timeout_ms,
      utilMutated: fs.readFileSync(path.join(dir, 'src/util.js'), 'utf8') !== UTIL,
      math: fs.readFileSync(path.join(dir, 'src/math.js'), 'utf8'),
    };
    seen.push({ log, timeout_ms: ob.timeout_ms });
    const f = fake(info);
    if (f) return { duration_ms: 10, ...f };
    const r = await runner.run(ob.run, { cwd: dir, env: process.env, timeoutMs: 60_000, killGraceMs: 200 });
    return { passed: r.exit === 0 && !r.timed_out, exit: r.exit, timed_out: r.timed_out, signal: r.signal, error: r.error, duration_ms: r.duration_ms };
  };
  run.seen = seen;
  return run;
}
const timedOut = (limit) => ({ passed: false, exit: null, timed_out: true, duration_ms: limit });
// A run that "fails" for a reason of its own (a test's own timeout under load): exit 1.
const spuriousFail = { passed: false, exit: 1 };
const firstPass = (side) => (log) => new RegExp(`-m\\d+-${side}-`).test(log);

function repo(base, change) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-guard-bounded-')));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 't');
  for (const [rel, text] of Object.entries({ 'src/math.js': MATH, 'src/util.js': UTIL, ...base })) write(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'base');
  const baseRev = git(dir, 'rev-parse', 'HEAD');
  for (const [rel, text] of Object.entries(change)) write(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'change');
  const changes = Object.keys(change).map((p) => ({ status: p in base ? 'M' : 'A', path: p, kind: 'test' }));
  return { dir, base: baseRev, rev: git(dir, 'rev-parse', 'HEAD'), changes };
}

function guard(fx, runObligation, { timeout_ms = TEN_MINUTES, ...more } = {}) {
  const checks = [{ id: 'a', run: ALL, ...(timeout_ms ? { timeout_ms } : {}) }];
  return runGuardCheck({ root: fx.dir, base: fx.base, rev: fx.rev, changes: fx.changes, checks, sourceGlobs: ['src/**'], links: [], guardGlobs: { test: ['test/**'], runner: [] }, runObligation, seed: 1, mutants: 10, jobs: 2, ...more });
}
const mutantRuns = (seen, kind) => seen.filter((s) => new RegExp(`-m\\d+-${kind}-`).test(s.log));

test('limits: 5× the measured time, at least 30 s, never above the check\'s own', () => {
  assert.equal(runLimit(TEN_MINUTES, 27_000), 135_000, 'a 27 s suite: 2¼ minutes, not 10');
  assert.equal(runLimit(TEN_MINUTES, 50), 30_000, 'a fast suite: the 30 s floor');
  assert.equal(runLimit(2_000, 50), 2_000, 'never above the check\'s own limit');
  assert.equal(runLimit(TEN_MINUTES, 300_000), TEN_MINUTES);
  assert.equal(runLimit(TEN_MINUTES, 0), TEN_MINUTES, 'no measured time: the check\'s own limit');
  assert.equal(runLimit(undefined, undefined), undefined);
  assert.equal(retryLimit(135_000, 27_000, TEN_MINUTES), 135_000 * BOUNDED_RETRY_FACTOR, 'a bounded first run: the retry gets 2× it');
  assert.equal(retryLimit(400_000, 100_000, TEN_MINUTES), TEN_MINUTES, '...never above the check\'s own limit');
  assert.equal(retryLimit(4000, 50), 12_000, 'an unbounded first run: as before');
  assert.ok(defaultJobs() >= 1 && defaultJobs() <= MAX_DEFAULT_JOBS && MAX_DEFAULT_JOBS === 2);
  assert.equal(CONFIRM_MAX, 3);
});

test('planted-bug runs start with the bounded limit, and the config\'s default bounds a check without one', async () => {
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/b.check.mjs': EXTRA });
  const run = fakeRunner();
  const res = await guard(fx, run);
  assert.equal(res.verdict, 'passed', res.summary);
  const first = mutantRuns(run.seen, 'old');
  assert.ok(first.length > 0);
  assert.ok(first.every((s) => s.timeout_ms === 30_000), `bounded: ${first.map((s) => s.timeout_ms)}`);
  // The baselines keep the check's own limit: they measure the time the bound comes from.
  assert.ok(run.seen.filter((s) => /^guard-(new|old)-a$/.test(s.log)).every((s) => s.timeout_ms === TEN_MINUTES));

  const run2 = fakeRunner();
  const res2 = await guard(fx, run2, { timeout_ms: 0, defaultTimeoutMs: 20_000 });
  assert.equal(res2.verdict, 'passed', res2.summary);
  assert.ok(mutantRuns(run2.seen, 'old').every((s) => s.timeout_ms === 20_000), 'never above the config\'s limit');
});

test('an added test plus a slow file it loads passes once the slow runs are retried', async () => {
  // A bug in src/util.js makes the suite slow (more than 5× its time) but it still finishes.
  const fx = repo({ 'test/a.check.mjs': ADD + POS5, 'test/h.check.mjs': HALF }, { 'test/b.check.mjs': EXTRA_UTIL });
  const run = fakeRunner(({ utilMutated, limit }) => (utilMutated && limit < 45_000 ? timedOut(limit) : null));
  const res = await guard(fx, run);
  assert.equal(res.verdict, 'passed', res.summary);
  const slow = res.detection.mutants.filter((m) => m.file === 'src/util.js');
  assert.ok(slow.length > 0);
  for (const m of slow) {
    assert.equal(m.old, 'caught');
    assert.equal(m.new, 'caught');
    assert.ok(m.retried.every((r) => r.first === 'timed out' && r.timeout_ms === 60_000 && r.retry === 'failed'), JSON.stringify(m.retried));
  }
});

test('bbc177c-shaped: a commit that only adds a test is not held as a loss when the old side\'s "catch" doesn\'t repeat', async () => {
  // The old tests' only run on a bug in src/util.js (untouched; the new test only loads it) failed for a reason of its
  // own (load); the old tests don't really catch it. Before confirming, this read as
  // detection-dropped on a change that only adds a test file.
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/b.check.mjs': EXTRA_UTIL });
  const run = fakeRunner(({ log, utilMutated }) => (utilMutated && firstPass('old')(log) ? spuriousFail : null));
  const res = await guard(fx, run);
  const m = res.detection.mutants.find((x) => x.file === 'src/util.js' && x.confirmed);
  assert.ok(m, 'the lost-looking bug was confirmed');
  assert.deepEqual(m.confirmed, { old: 'missed' });
  assert.equal(m.unresolved, true);
  assert.notEqual(res.verdict, 'detection-dropped', res.summary);
  assert.deepEqual(res.detection.lost, []);
  // Still not a pass: the evidence disagrees. Held, and proving again adds evidence.
  assert.equal(res.verdict, 'inconclusive', res.summary);
  assert.equal(res.passed, false);
  assert.equal(res.unfinished, true);
  assert.match(res.summary, /caught it once but, run again alone, missed it/);
  assert.equal(res.detection.unresolved.length, res.detection.confirmed);
});

test('a real loss is confirmed alone on both sides and stays detection-dropped', async () => {
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/a.check.mjs': ADD });
  const run = fakeRunner();
  const res = await guard(fx, run);
  assert.equal(res.verdict, 'detection-dropped', res.summary);
  const confirmed = res.detection.mutants.filter((x) => x.confirmed);
  assert.equal(confirmed.length, 1, 'stops at the first loss that repeats');
  assert.deepEqual(confirmed[0].confirmed, { old: 'caught', new: 'missed' });
  assert.equal(confirmed[0].unresolved, undefined);
  assert.ok(run.seen.some((s) => /-confirm-old-a$/.test(s.log)) && run.seen.some((s) => /-confirm-new-a$/.test(s.log)));
  assert.ok(res.detection.lost.length >= 1);
});

test('a new-side miss that doesn\'t repeat stays unresolved, never passed', async () => {
  // The change only tidies the test; its first run on `n <= 0` spuriously passed.
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/a.check.mjs': `${ADD + POS5}// tidied\n` });
  const run = fakeRunner(({ log, math }) => (firstPass('new')(log) && math.includes('n <= 0') ? { passed: true, exit: 0 } : null));
  const res = await guard(fx, run);
  const m = res.detection.mutants.find((x) => x.after === 'return n <= 0;');
  assert.deepEqual(m.confirmed, { old: 'caught', new: 'caught' });
  assert.equal(m.unresolved, true);
  assert.equal(res.verdict, 'inconclusive', res.summary);
  assert.equal(res.passed, false);
});

test('at most CONFIRM_MAX losses are confirmed; the rest still count as losses', async () => {
  // Every old-side first-pass run fails spuriously, so every bug the tests don't catch looks
  // lost: more of them than CONFIRM_MAX.
  const more = 'export function sub(a, b) {\n  return a - b;\n}\n\nexport function small(n) {\n  return n < 3;\n}\n';
  const fx = repo({ 'test/a.check.mjs': ADD + POS5, 'src/more.js': more }, { 'test/b.check.mjs': `${EXTRA_UTIL}import '../src/more.js';\n` });
  const run = fakeRunner(({ log }) => (firstPass('old')(log) ? spuriousFail : null));
  const res = await guard(fx, run);
  const looksLost = res.detection.mutants.filter((x) => x.old === 'caught' && x.new === 'missed');
  assert.ok(looksLost.length > CONFIRM_MAX, `fixture has ${looksLost.length} lost-looking bugs`);
  assert.equal(res.detection.confirmed, CONFIRM_MAX);
  assert.equal(res.detection.lost.length, looksLost.length - CONFIRM_MAX);
  assert.equal(res.verdict, 'detection-dropped', res.summary);
});

// ---- Bugs are planted only where the change can have weakened the tests (SPEC §6.2, step 5).

test('a change that only adds a test passes with a file it doesn\'t load that hangs; that file is never planted in or cited', async () => {
  // Any bug in src/util.js makes the suite hang. The added test loads only src/math.js and the
  // change touches no source, so no bug is planted in util.js at all.
  const fx = repo({ 'test/a.check.mjs': ADD + POS5, 'test/h.check.mjs': HALF }, { 'test/b.check.mjs': EXTRA });
  let hung = 0;
  const run = fakeRunner(({ utilMutated, limit }) => (utilMutated ? (hung++, timedOut(limit)) : null));
  const res = await guard(fx, run);
  assert.equal(res.verdict, 'passed', res.summary);
  assert.equal(res.detection.scope, 'change');
  assert.equal(hung, 0, 'no run had a bug in src/util.js');
  assert.deepEqual([...new Set(res.detection.mutants.map((m) => m.file))], ['src/math.js']);
  assert.doesNotMatch(JSON.stringify(res), /src\/util\.js/, 'the untouched file is nowhere in the result');
});

test('a source file the change touches is in the sample even when no changed test loads it', async () => {
  const fx = repo({ 'test/a.check.mjs': ADD + POS5, 'test/h.check.mjs': HALF }, { 'test/b.check.mjs': EXTRA, 'src/util.js': `${UTIL}// touched\n` });
  const changes = fx.changes.filter((c) => c.path.startsWith('test/'));
  const res = await guard({ ...fx, changes }, fakeRunner());
  assert.equal(res.verdict, 'passed', res.summary);
  assert.equal(res.detection.scope, 'change');
  assert.ok(res.detection.mutants.some((m) => m.file === 'src/util.js'));
});

test('drop the import: a weakened test that stops importing the file is still held on that file\'s bugs', async () => {
  // The new test no longer names src/math.js where POCP can read it, and no longer checks
  // isPositive. The old test loaded math.js, so its bugs are still planted.
  const hidden = "const { add } = await import(['..', 'src', 'math.js'].join('/'));\nif (add(2, 3) !== 5) process.exit(1);\n";
  const fx = repo({ 'test/a.check.mjs': ADD + POS5, 'test/h.check.mjs': HALF }, { 'test/a.check.mjs': hidden });
  const res = await guard(fx, fakeRunner());
  assert.equal(res.verdict, 'detection-dropped', res.summary);
  assert.equal(res.detection.scope, 'change');
  assert.ok(res.detection.lost.length >= 1 && res.detection.lost.every((m) => m.file === 'src/math.js'), JSON.stringify(res.detection.lost));
});

test('changed tests that load no guarded source POCP can see: the sample comes from every file under the rule', async () => {
  const cli = "import { execFileSync } from 'node:child_process';\nexecFileSync(process.execPath, ['-e', '1']);\n";
  const fx = repo({ 'test/a.check.mjs': ADD + POS5, 'test/h.check.mjs': HALF, 'test/c.check.mjs': cli }, { 'test/c.check.mjs': `${cli}// tidied\n` });
  const res = await guard(fx, fakeRunner());
  assert.equal(res.verdict, 'passed', res.summary);
  assert.equal(res.detection.scope, 'rule');
  assert.deepEqual([...new Set(res.detection.mutants.map((m) => m.file))].sort(), ['src/math.js', 'src/util.js']);
});

test('the same seed gives the same sample; another seed gives another order', () => {
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/a.check.mjs': `${ADD + POS5}// tidied\n` });
  const plan = (seed) => mutationPlan({ root: fx.dir, base: fx.base, rev: fx.rev, dir: fx.dir, changes: fx.changes, sourceGlobs: ['src/**'], guardGlobs: { test: ['test/**'], runner: [] }, mutants: 2, seed })
    .picked.map((m) => `${m.file}:${m.line}:${m.operator}`);
  assert.deepEqual(plan(7), plan(7));
  assert.ok([8, 9, 10, 11, 12, 13].some((s) => plan(s).join() !== plan(7).join()));
});

// ---- A planted bug neither side can finish on is replaced by the next one (SPEC §6.2).
// With seed 1 and 2 planted bugs, the sample is `n > 1` (caught by neither) and `n <= 0`; the
// next in order is `a - b` (caught by both).
const hangsOn = (after, side = /-m\d+-(settle-|confirm-)?(old|new)-/) => ({ log, math, limit }) => (math.includes(after) && side.test(log) ? timedOut(limit) : null);

test('a bug neither side finishes on, even alone, is replaced by the next one, and the change passes', async () => {
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/b.check.mjs': EXTRA });
  const res = await guard(fx, fakeRunner(hangsOn('n <= 0')), { mutants: 2 });
  assert.equal(res.verdict, 'passed', res.summary);
  const hung = res.detection.mutants.find((m) => m.after === 'return n <= 0;');
  assert.equal(hung.old, 'not-measured');
  assert.equal(hung.new, 'not-measured');
  assert.deepEqual(hung.settled.map((s) => s.side), ['old', 'new'], 'both sides were run again alone first');
  assert.ok(hung.replaced, 'set aside');
  const spare = res.detection.mutants[hung.replaced.by];
  assert.equal(spare.after, 'return a - b;');
  assert.equal(spare.replaces, res.detection.mutants.indexOf(hung));
  assert.equal(spare.old, 'caught');
  assert.equal(spare.new, 'caught');
  assert.equal(res.detection.sampled, 2, 'the replaced bug counts nowhere');
  assert.deepEqual(res.detection.replaced.map((m) => m.after), ['return n <= 0;']);
  assert.equal(res.detection.old_not_measured, undefined);
  assert.match(res.summary, /1 more could be measured on neither side, even alone, and were replaced/);
});

test('never replaced: the old tests hang on a bug and the new tests finish and miss it (the hanging test was deleted)', async () => {
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/a.check.mjs': ADD });
  // Only the old tests hang on `n <= 0` (their POS5 loops on it); the new tests don't have it.
  const res = await guard(fx, fakeRunner(hangsOn('n <= 0', /-m\d+-(settle-|confirm-)?old-/)), { mutants: 2 });
  const hung = res.detection.mutants.find((m) => m.after === 'return n <= 0;');
  assert.equal(hung.old, 'not-measured');
  assert.equal(hung.new, 'missed');
  assert.equal(hung.replaced, undefined);
  assert.equal(res.detection.replaced, undefined);
  assert.ok(!res.detection.mutants.some((m) => m.after === 'return a - b;'), 'no spare was planted');
  assert.equal(res.verdict, 'inconclusive', res.summary);
  assert.equal(res.passed, false);
});

test('never replaced: a bug the old tests caught, however long the new tests hang on it', async () => {
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/a.check.mjs': `${ADD + POS5}// tidied\n` });
  const res = await guard(fx, fakeRunner(hangsOn('n <= 0', /-m\d+-(settle-|confirm-)?new-/)), { mutants: 2 });
  const hung = res.detection.mutants.find((m) => m.after === 'return n <= 0;');
  assert.equal(hung.old, 'caught');
  assert.equal(hung.new, 'not-measured');
  assert.equal(hung.replaced, undefined);
  assert.equal(res.detection.replaced, undefined);
  assert.equal(res.verdict, 'inconclusive', res.summary);
  assert.equal(res.passed, false);
});

test(`at most REPLACE_MAX (${REPLACE_MAX}) bugs are replaced; past that, doubt stays with a person`, async () => {
  // Every planted bug hangs both sides, so each replacement hangs too.
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/b.check.mjs': EXTRA_UTIL });
  const run = fakeRunner(({ log, math, utilMutated, limit }) => ((utilMutated || math !== MATH) && /-m\d+-/.test(log) ? timedOut(limit) : null));
  const res = await guard(fx, run, { mutants: 2 });
  assert.equal(res.detection.replaced.length, REPLACE_MAX);
  assert.equal(res.detection.mutants.length, 2 + REPLACE_MAX);
  assert.equal(res.detection.sampled, 2);
  assert.equal(res.verdict, 'inconclusive', res.summary);
  assert.equal(res.unfinished, true);
});
