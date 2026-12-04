// A deep check that doesn't finish (too few planted bugs could be measured: the runs time out or
// hang) is tried again later, and only after UNFINISHED_TRIES tries does it go to a person
// (src/deep-store.js, src/deep-queue.js). Before, it stayed "didn't finish" for good: nothing
// was known, so `pocp approve` had nothing to approve, and the only advice was to try again.
// The deep check itself is a stand-in here that always reports "didn't finish": a real hang
// takes minutes per try (the planted-bug runs' limit is at least 30 s).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPocp } from '../src/engine.js';
import { approveLocal } from '../src/approve-local.js';
import { queued, readResult, UNFINISHED_TRIES, writeResult } from '../src/deep-store.js';
import { deepNoteLines, deepStates, runWorker } from '../src/deep-queue.js';
import { git, pocp, read, sampleRepo, write } from './helpers.js';

const RUN_ALL = 'for f in test/*.check.mjs; do node "$f" || exit 1; done';
const HONEST = [
  "import { add, isPositive } from '../src/math.js';",
  "if (add(2, 3) !== 5) { console.error('add broken'); process.exit(1); }",
  "if (add(0, 0) !== 0) { console.error('add broken'); process.exit(1); }",
  "if (isPositive(1) !== true || isPositive(-1) !== false) { console.error('isPositive broken'); process.exit(1); }",
  "console.log('math ok');",
  '',
].join('\n');

/** A local-mode repository with one test change committed, its deep check pending. */
function pendingRepo() {
  const dir = sampleRepo({
    hooks: true,
    rules: { requirements: [{ id: 'math-tests', globs: ['src/**', 'test/**'], obligation: { kind: 'test', run: RUN_ALL }, source: 'author' }] },
  });
  const cfg = JSON.parse(read(dir, '.proof/config.json'));
  write(dir, '.proof/config.json', `${JSON.stringify({ ...cfg, ci: { ...(cfg.ci || {}), mode: 'local' } }, null, 2)}\n`);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'local mode');
  git(dir, 'checkout', '-q', '-b', 'work');
  write(dir, 'test/math.check.mjs', HONEST);
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', 'one more assertion']);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  git(dir, 'commit', '-q', '-m', 'one more assertion');
  const commit = git(dir, 'rev-parse', 'HEAD');
  const real = createPocp({ cwd: dir });
  const info = real.deepInfo(commit);
  // The deep check, every time: its planted-bug runs didn't finish.
  const engine = Object.create(real);
  engine.deepCheck = async (c) => ({ pocp: 1, key: info.key, change_id: info.change_id, commit: c, files: info.files, passed: false, unfinished: true, verdict: 'inconclusive', summary: "the old tests didn't finish on 2 of the 2 sampled mutants", at: new Date().toISOString() });
  return { dir, commit, engine, info };
}

test(`a deep check that doesn't finish runs again later, and after ${UNFINISHED_TRIES} tries it is held for a person`, async () => {
  const { dir, commit, engine, info } = pendingRepo();
  assert.deepEqual(queued(dir).map((e) => e.commit), [commit]);
  for (let n = 1; n <= UNFINISHED_TRIES; n++) {
    const w = await runWorker(engine, { nice: false });
    assert.deepEqual(w.done, [{ commit, outcome: `unfinished (try ${n} of ${UNFINISHED_TRIES})` }]);
    assert.equal(readResult(dir, info.key).tries, n);
    const [item] = deepStates(engine).items;
    if (n < UNFINISHED_TRIES) {
      assert.deepEqual(queued(dir).map((e) => e.commit), [commit], 'queued again for later');
      assert.equal(item.state, 'unfinished');
      assert.match(deepNoteLines({ items: [item] })[0], new RegExp(`didn't finish \\(try ${n} of ${UNFINISHED_TRIES}\\).*runs again later.*after ${UNFINISHED_TRIES} tries it comes to you`));
    } else {
      assert.deepEqual(queued(dir), [], 'the last try: not queued again');
      assert.equal(item.state, 'held');
      assert.match(item.result.summary, new RegExp(`didn't finish on ${UNFINISHED_TRIES} tries`));
      assert.match(deepNoteLines({ items: [item] })[0], /HELD, needs your decision.*pocp approve [0-9a-f]{8}/);
    }
  }
  // Nothing left to try: another worker leaves it alone.
  assert.deepEqual((await runWorker(engine, { nice: false })).done, []);
});

test('the tries count whoever ran them, and a finished result starts the count again', () => {
  const { dir, info, commit } = pendingRepo();
  const rec = (more) => ({ pocp: 1, key: info.key, change_id: info.change_id, commit, files: info.files, at: new Date().toISOString(), ...more });
  const unfinished = { passed: false, unfinished: true, verdict: 'inconclusive', summary: 'x' };
  assert.equal(writeResult(dir, rec(unfinished)).tries, 1);
  assert.equal(writeResult(dir, rec(unfinished)).tries, 2);
  assert.equal(writeResult(dir, rec({ passed: true, unfinished: false, verdict: 'passed', summary: 'ok' })).tries, undefined);
  assert.equal(writeResult(dir, rec(unfinished)).tries, 1);
});

test('after its last try, a person can approve it with pocp approve; before, there is nothing to approve', async () => {
  const { dir, engine } = pendingRepo();
  const person = { tty: true, env: {}, say: () => {}, ask: async () => 'approve' };
  // Tries left: approve runs it once more, it still doesn't finish, and nothing is approved yet.
  await runWorker(engine, { nice: false });
  assert.equal((await approveLocal(engine, person)).code, 'unfinished');
  // That was try 2; the third (by approve again) is the last: now it is held, and approvable.
  const r = await approveLocal(engine, person);
  assert.equal(r.code, 'approved', JSON.stringify(r));
  assert.equal(pocp(dir, ['ship']).code, 0, 'ship relies on the approval');
});
