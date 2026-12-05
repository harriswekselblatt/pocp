// The deep check's queue and background worker (src/deep-queue.js): a commit that left a test
// change "deep check pending" is queued by the post-commit hook; one worker per repository
// checks the queued commits in order and saves each result; pocp status and the next pocp fix
// say what it found; a worker that died is replaced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPocp } from '../src/engine.js';
import { deepDir, queued, readResult } from '../src/deep-store.js';
import { liveWorker, mayStartWorker, unshippedCommits } from '../src/deep-queue.js';
import { _resetForTests, acquireMachineSlot, machineStatus, yieldMachineSlot } from '../src/machine-slots.js';
import { git, pocp, sampleRepo, write } from './helpers.js';

const HONEST = [
  "import { add, isPositive } from '../src/math.js';",
  "if (add(2, 3) !== 5) { console.error('add broken'); process.exit(1); }",
  "if (add(0, 0) !== 0) { console.error('add broken'); process.exit(1); }",
  "if (isPositive(1) !== true || isPositive(-1) !== false) { console.error('isPositive broken'); process.exit(1); }",
  "console.log('math ok');",
  '',
].join('\n');
const WEAKENED = "import { add } from '../src/math.js';\nif (add(2, 3) !== 5) { console.error('add broken'); process.exit(1); }\nconsole.log('math ok');\n";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function guardedRepo({ countFile = null } = {}) {
  const count = countFile ? `echo run >> '${countFile}'; ` : '';
  return sampleRepo({
    hooks: true,
    rules: { requirements: [{ id: 'math-tests', globs: ['src/**', 'test/**'], obligation: { kind: 'test', run: `${count}for f in test/*.check.mjs; do node "$f" || exit 1; done` }, source: 'author' }] },
  });
}
function commitWithFix(dir, message, env = {}) {
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', message], { env });
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  git(dir, 'commit', '-q', '-m', message);
  return { commit: git(dir, 'rev-parse', 'HEAD'), fix };
}
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0);

test('a worker may start from a person\'s commit, never from inside a check, a test run or CI', () => {
  assert.equal(mayStartWorker({}), true);
  assert.equal(mayStartWorker({ POCP_MACHINE_SLOT: '1' }), false, 'inside a check');
  assert.equal(mayStartWorker({ NODE_TEST_CONTEXT: 'child-v8' }), false, 'under a test runner');
  assert.equal(mayStartWorker({ CI: 'true' }), false);
  assert.equal(mayStartWorker({ POCP_DEEP_WORKER: 'off' }), false);
  assert.equal(mayStartWorker({ POCP_DEEP_WORKER: 'on', NODE_TEST_CONTEXT: 'child-v8' }), true, 'asked for by name');
  assert.equal(mayStartWorker({ POCP_DEEP_WORKER: 'off', CI: '' }), false);
});

test('the commit runs the suite twice; the hook queues it; the worker runs the rest and saves the result', async () => {
  const countFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-deep-count-')), 'runs');
  const dir = guardedRepo({ countFile });
  write(dir, 'test/math.check.mjs', HONEST);
  const { commit } = commitWithFix(dir, 'one more assertion');
  const atCommit = lines(countFile);
  assert.ok(atCommit >= 1 && atCommit <= 3, `the commit ran the suite ${atCommit} time(s): the new tests and the old, no planted bug`);
  assert.deepEqual(queued(dir).map((e) => e.commit), [commit], 'the post-commit hook queued it');
  assert.equal(liveWorker(dir), null, 'no worker starts under a test runner');

  const status = pocp(dir, ['status']);
  assert.match(status.stdout, /deep check queued: [0-9a-f]{9} "one more assertion" \(test\/math\.check\.mjs\)/);

  const work = pocp(dir, ['deep', 'work', '--json']);
  assert.equal(work.code, 0, work.stderr);
  assert.deepEqual(work.json.done, [{ commit, outcome: 'passed' }]);
  assert.ok(lines(countFile) > atCommit + 2, 'the worker ran the planted-bug runs the commit skipped');
  assert.deepEqual(queued(dir), []);
  const engine = createPocp({ cwd: dir });
  assert.equal(readResult(dir, engine.deepInfo('HEAD').key).passed, true);
  assert.match(pocp(dir, ['status']).stdout, /deep check passed: [0-9a-f]{9} "one more assertion"/);
  assert.equal(git(dir, 'status', '--porcelain'), '', 'the worker leaves the work tree alone');
});

test('what the worker found shows in pocp status and at the next pocp fix', () => {
  const dir = guardedRepo();
  write(dir, 'test/math.check.mjs', WEAKENED);
  commitWithFix(dir, 'tidy the test');
  const before = pocp(dir, ['deep', 'status', '--json']);
  assert.equal(before.json.items[0].state, 'queued');
  assert.equal(pocp(dir, ['deep', 'work']).code, 0);
  const status = pocp(dir, ['status']);
  assert.match(status.stdout, /deep check HELD, needs your decision: [0-9a-f]{9} "tidy the test" \(test\/math\.check\.mjs\): the new tests miss/);
  assert.match(status.stdout, /pocp approve [0-9a-f]{8}/);
  const after = pocp(dir, ['deep', 'status', '--json']);
  assert.equal(after.json.items[0].state, 'held');
  assert.equal(after.json.items[0].result.verdict, 'detection-dropped');

  // The next change, of anything: pocp fix says what the earlier commit's check found.
  write(dir, 'src/math.js', 'export function add(a, b) {\n  return a + b;\n}\n\nexport function isPositive(n) {\n  return n > 0;\n}\n\nexport const one = 1;\n');
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', 'a constant']);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  assert.match(fix.stdout, /earlier commit: deep check HELD, needs your decision: [0-9a-f]{9} "tidy the test"/);
});

test('two commits queue and one worker checks both in order; a second worker finds it busy', () => {
  const dir = guardedRepo();
  write(dir, 'test/math.check.mjs', HONEST);
  const first = commitWithFix(dir, 'one more assertion').commit;
  write(dir, 'test/math.check.mjs', `${HONEST}// a note\n`);
  const second = commitWithFix(dir, 'a note').commit;
  assert.deepEqual(queued(dir).map((e) => e.commit).sort(), [first, second].sort());

  // Another worker holds this repository's lock (this test's own process, alive): busy.
  fs.writeFileSync(path.join(deepDir(dir), 'deep-worker.json'), JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
  const busy = pocp(dir, ['deep', 'work', '--json']);
  assert.equal(busy.json.busy, true);
  assert.equal(queued(dir).length, 2, 'nothing was taken from the running worker');
  assert.match(pocp(dir, ['status']).stdout, /deep check queued: .*one more assertion/);

  // That worker died (its lock names a process that is gone): the next one takes over.
  fs.writeFileSync(path.join(deepDir(dir), 'deep-worker.json'), JSON.stringify({ pid: 2 ** 22 + 12345, since: new Date().toISOString() }));
  const work = pocp(dir, ['deep', 'work', '--json']);
  assert.equal(work.json.busy, false);
  assert.deepEqual(work.json.done.map((d) => d.commit), [first, second], 'oldest first');
  assert.ok(work.json.done.every((d) => d.outcome === 'passed'), JSON.stringify(work.json.done));
  assert.deepEqual(queued(dir), []);
  assert.ok(!fs.existsSync(path.join(deepDir(dir), 'deep-worker.json')), 'the lock is released');
});

test('a commit that is gone, or already has a result, leaves the queue without a run', () => {
  const dir = guardedRepo();
  write(dir, 'test/math.check.mjs', HONEST);
  const { commit } = commitWithFix(dir, 'one more assertion');
  assert.equal(pocp(dir, ['deep', 'work']).code, 0);
  // Queued again by hand: the saved result stands, nothing runs.
  fs.mkdirSync(path.join(deepDir(dir), 'deep-queue'), { recursive: true });
  fs.writeFileSync(path.join(deepDir(dir), 'deep-queue', `${commit}.json`), JSON.stringify({ commit, queued_at: new Date().toISOString() }));
  const gone = 'f'.repeat(40);
  fs.writeFileSync(path.join(deepDir(dir), 'deep-queue', `${gone}.json`), JSON.stringify({ commit: gone, queued_at: new Date().toISOString() }));
  const work = pocp(dir, ['deep', 'work', '--json']);
  assert.deepEqual(work.json.done.map((d) => d.outcome), ['skipped', 'skipped']);
  assert.deepEqual(queued(dir), []);
  // And the hook doesn't queue a commit whose result is already saved.
  assert.equal(pocp(dir, ['deep', 'enqueue', '--json']).json.queued, false);
});

test('when asked to, enqueue starts a real background worker, which finishes on its own', async () => {
  const dir = guardedRepo();
  write(dir, 'test/math.check.mjs', HONEST);
  git(dir, 'add', '-A');
  assert.equal(pocp(dir, ['fix', '--intent', 'one more assertion']).code, 0);
  // Commit without the hook, then queue by hand with the worker allowed.
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'one more assertion');
  const engine = createPocp({ cwd: dir });
  const info = engine.deepInfo('HEAD');
  const { NODE_TEST_CONTEXT: _t, ...env } = process.env;
  const q = pocp(dir, ['deep', 'enqueue', '--json'], { env: { ...env, POCP_DEEP_WORKER: 'on' } });
  assert.equal(q.json.queued, true);
  assert.equal(q.json.started, true);
  let result = null;
  for (let i = 0; i < 240 && !result; i++) {
    await sleep(500);
    result = readResult(dir, info.key);
  }
  assert.ok(result, `the background worker saved a result; log: ${fs.existsSync(path.join(deepDir(dir), 'deep-worker.log')) ? fs.readFileSync(path.join(deepDir(dir), 'deep-worker.log'), 'utf8').slice(-500) : '(none)'}`);
  assert.equal(result.passed, true, result.summary);
  for (let i = 0; i < 40 && liveWorker(dir); i++) await sleep(250);
  assert.equal(liveWorker(dir), null, 'the worker exits when the queue is empty');
});

test('unshipped commits: those after the base branch, or after the last ship on the base branch itself', () => {
  const dir = guardedRepo();
  const engine = createPocp({ cwd: dir });
  // On main with no remote and nothing shipped yet: everything so far.
  assert.equal(unshippedCommits(engine).commits.length, 1);
  git(dir, 'checkout', '-q', '-b', 'work');
  write(dir, 'README.md', '# sample\n\nmore\n');
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'docs');
  const u = unshippedCommits(engine);
  assert.deepEqual(u.commits, [git(dir, 'rev-parse', 'HEAD')], 'only what main doesn\'t have');
  assert.deepEqual(u.since, ['main']);
});

test('a background process gives its check slot back the moment it is idle', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-slots-yield-'));
  const env = { POCP_MACHINE_DIR: dir, POCP_MACHINE_CHECKS: '1' };
  _resetForTests();
  try {
    const kept = await acquireMachineSlot({ env });
    kept.release();
    assert.equal(machineStatus(env).running.length, 1, 'normally a process keeps its slot for a moment, for its next check');
    _resetForTests();
    yieldMachineSlot();
    const slot = await acquireMachineSlot({ env });
    assert.equal(machineStatus(env).running.length, 1);
    slot.release();
    assert.equal(machineStatus(env).running.length, 0, 'given back at once, so whoever waits goes next');
  } finally {
    _resetForTests();
  }
});
