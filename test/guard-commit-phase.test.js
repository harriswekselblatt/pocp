// The test guard's commit phase (SPEC §6.2): at commit time only "the old tests still pass on
// the new code" runs. No bug is planted, so a commit doesn't wait for the deep check; the result
// is `deep-pending`, which is not a pass. Everything the old-tests run can find on its own
// (behaviour changed, the base already red, a run that didn't finish) is found as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEEP_PENDING, runGuardCheck } from '../src/guard-check.js';
import { createProcessRunner } from '../src/runner.js';
import { git, write } from './helpers.js';

const MATH = 'export function add(a, b) {\n  return a + b;\n}\n\nexport function isPositive(n) {\n  return n > 0;\n}\n';
const ADD = "import { add } from '../src/math.js';\nif (add(2, 3) !== 5) process.exit(1);\n";
const POS = "import { isPositive } from '../src/math.js';\nif (isPositive(5) !== true || isPositive(0) !== false) process.exit(1);\n";
// Weakened: it still loads the code, and checks nothing.
const POS_WEAK = "import { isPositive } from '../src/math.js';\nif (typeof isPositive !== 'function') process.exit(1);\n";
const ALL = 'for f in test/*.check.mjs; do node "$f" || exit 1; done';

const runner = createProcessRunner();
function countingRunner() {
  const seen = [];
  const run = async (ob, dir, opts) => {
    seen.push(opts?.logName || '');
    const r = await runner.run(ob.run, { cwd: dir, env: process.env, timeoutMs: 60_000, killGraceMs: 200 });
    return { passed: r.exit === 0 && !r.timed_out, exit: r.exit, timed_out: r.timed_out, signal: r.signal, error: r.error, duration_ms: r.duration_ms };
  };
  run.seen = seen;
  return run;
}

function repo(base, change) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-guard-commit-')));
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
  const changes = Object.keys(change).filter((p) => p.startsWith('test/')).map((p) => ({ status: p in base ? 'M' : 'A', path: p, kind: 'test' }));
  return { dir, base: baseRev, rev: git(dir, 'rev-parse', 'HEAD'), changes };
}

function guard(fx, runObligation, more = {}) {
  const checks = [{ id: 'a', run: ALL, timeout_ms: 600_000 }];
  return runGuardCheck({ root: fx.dir, base: fx.base, rev: fx.rev, changes: fx.changes, checks, sourceGlobs: ['src/**'], links: [], guardGlobs: { test: ['test/**'], runner: [] }, runObligation, seed: 1, mutants: 10, jobs: 2, ...more });
}

test('commit phase: old tests pass, so two runs and the result is deep-pending, never a pass', async () => {
  const fx = repo({ 'test/add.check.mjs': ADD, 'test/pos.check.mjs': POS }, { 'test/pos.check.mjs': POS_WEAK });
  const run = countingRunner();
  const res = await guard(fx, run, { phase: 'commit' });
  assert.equal(res.verdict, DEEP_PENDING);
  assert.equal(res.passed, false, 'pending is not a pass');
  assert.equal(res.pending, true);
  assert.equal(res.old_tests.result, 'pass');
  assert.equal(res.new_tests.result, 'pass');
  assert.equal(res.detection.result, 'pending');
  assert.equal(run.seen.length, 2, `one run of the new tests and one of the old, no planted bug: ${run.seen.join(', ')}`);
  assert.ok(!run.seen.some((l) => /-m\d+-/.test(l)), 'no planted-bug run');
  assert.match(res.summary, /old tests pass on the new code/);
  assert.match(res.summary, /deep check/);
});

test('commit phase: the same weakened test is caught by the full check (the deep check still decides)', async () => {
  const fx = repo({ 'test/add.check.mjs': ADD, 'test/pos.check.mjs': POS }, { 'test/pos.check.mjs': POS_WEAK });
  const res = await guard(fx, countingRunner());
  assert.notEqual(res.verdict, DEEP_PENDING);
  assert.equal(res.passed, false, 'the weakened test never passes the full check');
});

test('commit phase: a behaviour change is still found at commit time', async () => {
  const BROKEN = MATH.replace('n > 0', 'n >= 0');
  const fx = repo({ 'test/add.check.mjs': ADD, 'test/pos.check.mjs': POS }, { 'src/math.js': BROKEN, 'test/pos.check.mjs': POS_WEAK });
  const run = countingRunner();
  const res = await guard(fx, run, { phase: 'commit' });
  assert.equal(res.verdict, 'behavior-changed');
  assert.equal(res.pending, undefined);
  assert.ok(!run.seen.some((l) => /-m\d+-/.test(l)), 'no planted-bug run');
});

test('commit phase: new tests that fail on the new code are inconclusive, as before', async () => {
  const FAILING = "process.exit(1);\n";
  const fx = repo({ 'test/add.check.mjs': ADD, 'test/pos.check.mjs': POS }, { 'test/pos.check.mjs': FAILING });
  const res = await guard(fx, countingRunner(), { phase: 'commit' });
  assert.equal(res.verdict, 'inconclusive');
  assert.equal(res.pending, undefined);
});

test('commit phase: fast mode (no planted bugs) is unchanged', async () => {
  const fx = repo({ 'test/add.check.mjs': ADD, 'test/pos.check.mjs': POS }, { 'test/pos.check.mjs': POS_WEAK });
  const full = await guard(fx, countingRunner(), { mutants: 0 });
  const commit = await guard(fx, countingRunner(), { mutants: 0, phase: 'commit' });
  assert.equal(commit.verdict, full.verdict);
  assert.equal(commit.verdict, 'needs-review');
});
