// Settling planted bugs that didn't finish (SPEC §6.2). On a busy machine a planted-bug run can
// time out even after its retry. Such a bug used to send the change to a person whatever the
// other side did, so an honest change that only added a test could be held because an
// unrelated run timed out. Now:
// - a bug the old tests didn't finish on also runs against the new tests: if they catch it,
//   no detection can have been lost on it;
// - any bug still in doubt is run again on the side(s) in doubt, alone, with nothing else
//   running, before the verdict;
// - a bug still not measured after that stays a hold, exactly as before: a real hang can't be
//   used to slip a weakened test through.
// "Busy" here is simulated: the check hangs only on chosen runs (the first pass), never on the
// settling runs, the way load comes and goes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGuardCheck } from '../src/guard-check.js';
import { createProcessRunner } from '../src/runner.js';
import { git, write } from './helpers.js';

const TIMEOUT_MS = 2000;

// Mutation sites: line 2 `a + b` (→ `a - b`), line 6 `n > 0` (→ `n <= 0`, → `n > 1`).
const MATH = 'export function add(a, b) {\n  return a + b;\n}\n\nexport function isPositive(n) {\n  return n > 0;\n}\n';
const ADD = "import { add } from '../src/math.js';\nif (add(2, 3) !== 5) process.exit(1);\n";
// Catches `n <= 0` but not `n > 1`.
const POS5 = "import { isPositive } from '../src/math.js';\nif (isPositive(5) !== true) process.exit(1);\n";
const EXTRA = "import { add } from '../src/math.js';\nif (add(0, 0) !== 0) process.exit(1);\n";

// Runs every check file; never names one by path, so an added file runs only on the new side.
const ALL = 'for f in test/*.check.mjs; do node "$f" || exit 1; done';
// A busy run: hangs when the copy holds a `.busy` marker.
const CHECK = `if [ -f .busy ]; then node -e "setInterval(() => {}, 1000)"; else ${ALL}; fi`;

const runner = createProcessRunner();
function busyRunner(busy) {
  const seen = [];
  const run = async (ob, dir, opts) => {
    const log = opts?.logName || '';
    const code = fs.readFileSync(path.join(dir, 'src/math.js'), 'utf8');
    if (busy(log, code)) fs.writeFileSync(path.join(dir, '.busy'), '');
    const start = Date.now();
    const r = await runner.run(ob.run, { cwd: dir, env: process.env, timeoutMs: ob.timeout_ms ?? 60_000, killGraceMs: 200 });
    seen.push({ log, start, end: Date.now(), timeout_ms: ob.timeout_ms });
    return { passed: r.exit === 0 && !r.timed_out, exit: r.exit, timed_out: r.timed_out, signal: r.signal, error: r.error, duration_ms: r.duration_ms };
  };
  run.seen = seen;
  return run;
}
// Busy on the first pass of one side for the `n <= 0` bug; never while settling.
const firstPass = (side) => (log, code) => new RegExp(`-m\\d+-${side}-`).test(log) && code.includes('n <= 0');

function repo(base, change) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-guard-settle-')));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 't');
  for (const [rel, text] of Object.entries({ 'src/math.js': MATH, ...base })) write(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'base');
  const baseRev = git(dir, 'rev-parse', 'HEAD');
  for (const [rel, text] of Object.entries(change)) write(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'change');
  const changes = Object.keys(change).map((p) => ({ status: p in base ? 'M' : 'A', path: p, kind: 'test' }));
  return { dir, base: baseRev, rev: git(dir, 'rev-parse', 'HEAD'), changes };
}

function guard(fx, runObligation) {
  const checks = [{ id: 'a', run: CHECK, timeout_ms: TIMEOUT_MS }];
  return runGuardCheck({ root: fx.dir, base: fx.base, rev: fx.rev, changes: fx.changes, checks, sourceGlobs: ['src/**'], links: [], guardGlobs: { test: ['test/**'], runner: [] }, runObligation, seed: 1, mutants: 10, jobs: 3 });
}

const at = (res, after) => res.detection.mutants.find((m) => m.after === after);
const settleRuns = (seen) => seen.filter((s) => /-settle-/.test(s.log));

test('an added test is not held because the old tests timed out on a bug the new tests catch', async () => {
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/b.check.mjs': EXTRA });
  const run = busyRunner(firstPass('old'));
  const res = await guard(fx, run);
  const m = at(res, 'return n <= 0;');
  assert.equal(m.old, 'not-measured');
  assert.equal(m.new, 'caught', 'a bug the old tests did not finish on now runs against the new tests');
  assert.equal(m.settled, undefined, 'nothing is in doubt, so nothing is settled');
  assert.equal(settleRuns(run.seen).length, 0);
  assert.equal(res.verdict, 'passed', res.summary);
  assert.equal(res.detection.result, 'kept');
  assert.equal(res.detection.new_caught_old_unmeasured, 1);
  assert.equal(res.detection.not_measured, undefined, 'no gap is left to report');
});

test('a bug neither side catches is settled alone and does not need a person', async () => {
  // Neither the old nor the new tests check isPositive at all.
  const fx = repo({ 'test/a.check.mjs': ADD }, { 'test/b.check.mjs': EXTRA });
  const run = busyRunner(firstPass('old'));
  const res = await guard(fx, run);
  const m = at(res, 'return n <= 0;');
  assert.equal(m.old, 'missed', 'settled: the old tests, run alone, finish and miss it');
  assert.equal(m.new, 'missed');
  assert.deepEqual(m.settled, [{ side: 'old', result: 'missed' }]);
  assert.equal(res.verdict, 'passed', res.summary);
});

test('settling never hides a weakened test: the old tests catch the bug when run alone, so detection dropped', async () => {
  // The change deletes the isPositive assertion; the old tests' only run on `n <= 0` was busy.
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/a.check.mjs': ADD });
  const run = busyRunner(firstPass('old'));
  const res = await guard(fx, run);
  const m = at(res, 'return n <= 0;');
  assert.equal(m.old, 'caught');
  assert.equal(m.new, 'missed');
  assert.deepEqual(m.settled, [{ side: 'old', result: 'caught' }]);
  assert.equal(res.verdict, 'detection-dropped', res.summary);
  assert.equal(res.passed, false);
  assert.match(res.summary, /src\/math\.js:6 `return n > 0;` → `return n <= 0;`/);
});

test('a new-side run that timed out on a bug the old tests caught is settled alone', async () => {
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/a.check.mjs': `${ADD + POS5}// tidied\n` });
  const run = busyRunner(firstPass('new'));
  const res = await guard(fx, run);
  const m = at(res, 'return n <= 0;');
  assert.equal(m.old, 'caught');
  assert.equal(m.new, 'caught');
  assert.deepEqual(m.settled, [{ side: 'new', result: 'caught' }]);
  assert.equal(res.verdict, 'passed', res.summary);
});

test('both sides busy: settled old first, then new, each alone', async () => {
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/a.check.mjs': `${ADD + POS5}// tidied\n` });
  const run = busyRunner((log, code) => /-m\d+-(old|new)-/.test(log) && code.includes('n <= 0'));
  const res = await guard(fx, run);
  const m = at(res, 'return n <= 0;');
  assert.deepEqual(m.settled, [{ side: 'old', result: 'caught' }, { side: 'new', result: 'caught' }]);
  assert.equal(res.verdict, 'passed', res.summary);
  // Alone: no other run overlaps a settling run.
  const settling = settleRuns(run.seen);
  assert.equal(settling.length, 2);
  for (const s of settling) {
    const overlap = run.seen.filter((o) => o !== s && o.start < s.end && s.start < o.end);
    assert.deepEqual(overlap.map((o) => o.log), [], `${s.log} ran alone`);
  }
});

test('a bug that still does not finish when run alone stays with a person', async () => {
  // A real hang on the old side (every run, settling included); the new tests miss the bug.
  const fx = repo({ 'test/a.check.mjs': ADD + POS5 }, { 'test/a.check.mjs': ADD });
  const run = busyRunner((log, code) => /-(settle-)?old-/.test(log) && /-m\d+-/.test(log) && code.includes('n <= 0'));
  const res = await guard(fx, run);
  const m = at(res, 'return n <= 0;');
  assert.equal(m.old, 'not-measured');
  assert.deepEqual(m.settled, [{ side: 'old', result: 'not-measured' }]);
  assert.equal(res.passed, false);
  // `n > 1` is caught by neither, `a - b` by both: the only doubt is the hung bug, so this
  // is not a drop the guard can show, and a person decides.
  assert.equal(res.verdict, 'inconclusive', res.summary);
  assert.equal(res.unfinished, true);
  assert.match(res.summary, /and again with nothing else running/);
});
