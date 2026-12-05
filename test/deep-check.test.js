// The deep check on a commit already made (src/engine/deep.js) and its saved records
// (src/deep-store.js): which commits need one, the names its result and a person's approval are
// saved under (by content), and what it finds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPocp } from '../src/engine.js';
import { deepDir, dequeue, enqueue, queued, readApproval, readResult, writeApproval, writeResult } from '../src/deep-store.js';
import { git, pocp, sampleRepo, write, writeConfig } from './helpers.js';

const RUN_ALL = 'for f in test/*.check.mjs; do node "$f" || exit 1; done';
const HONEST = [
  "import { add, isPositive } from '../src/math.js';",
  "if (add(2, 3) !== 5) { console.error('add broken'); process.exit(1); }",
  "if (add(0, 0) !== 0) { console.error('add broken'); process.exit(1); }",
  "if (isPositive(1) !== true || isPositive(-1) !== false) { console.error('isPositive broken'); process.exit(1); }",
  "console.log('math ok');",
  '',
].join('\n');
const WEAKENED = "import { add } from '../src/math.js';\nif (add(2, 3) !== 5) { console.error('add broken'); process.exit(1); }\nconsole.log('math ok');\n";

function guardedRepo() {
  return sampleRepo({
    hooks: true,
    rules: { requirements: [{ id: 'math-tests', globs: ['src/**', 'test/**'], obligation: { kind: 'test', run: RUN_ALL }, source: 'author' }] },
  });
}

/** Stage everything, pocp fix, commit: the way an agent commits. */
function commitWithFix(dir, message) {
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', message]);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

test('an honest test change: the deep check applies, runs, and passes', async () => {
  const dir = guardedRepo();
  write(dir, 'test/math.check.mjs', HONEST);
  const commit = commitWithFix(dir, 'one more assertion');
  const engine = createPocp({ cwd: dir });
  const info = engine.deepInfo('HEAD');
  assert.equal(info.commit, commit);
  assert.equal(info.applies, true);
  assert.deepEqual(info.files, ['test/math.check.mjs']);
  assert.match(info.key, /^[0-9a-f]{64}$/);
  assert.match(info.change_id, /^[0-9a-f]{64}$/);
  const rec = await engine.deepCheck('HEAD', { jobs: 1 });
  assert.equal(rec.passed, true, rec.summary);
  assert.equal(rec.verdict, 'passed');
  assert.equal(rec.unfinished, false);
  assert.equal(rec.key, info.key);
  assert.equal(rec.change_id, info.change_id);
  assert.equal(rec.commit, commit);
  assert.equal(rec.seed, info.seed, 'the sample\'s seed is in the record');
});

test('a weakened test committed as pending: the deep check finds it', async () => {
  const dir = guardedRepo();
  write(dir, 'test/math.check.mjs', WEAKENED);
  commitWithFix(dir, 'tidy the test');
  const rec = await createPocp({ cwd: dir }).deepCheck('HEAD', { jobs: 1 });
  assert.equal(rec.passed, false);
  assert.equal(rec.verdict, 'detection-dropped');
  assert.equal(rec.unfinished, false);
  assert.match(rec.summary, /miss/);
});

test('no check for a commit without a test change or on the first commit; fast mode has the fast one', async () => {
  const dir = guardedRepo();
  const engine = createPocp({ cwd: dir });
  assert.equal(engine.deepInfo('HEAD').applies, false, 'the first commit has nothing to compare with');
  write(dir, 'src/math.js', 'export function add(a, b) {\n  return a + b;\n}\n\nexport function isPositive(n) {\n  return n > 0;\n}\n\nexport const one = 1;\n');
  commitWithFix(dir, 'add a constant');
  assert.equal(engine.deepInfo('HEAD').applies, false);
  assert.equal(await engine.deepCheck('HEAD'), null);

  const fast = sampleRepo({ hooks: true, deep: false, rules: { requirements: [{ id: 'math-tests', globs: ['src/**', 'test/**'], obligation: { kind: 'test', run: RUN_ALL }, source: 'author' }] } });
  writeConfig(fast, { guard: { mutants: 0 } });
  git(fast, 'add', '-A');
  git(fast, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'fast mode');
  write(fast, 'test/math.check.mjs', HONEST);
  git(fast, 'add', '-A');
  git(fast, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'test change');
  const info = createPocp({ cwd: fast }).deepInfo('HEAD');
  assert.deepEqual(info.files, ['test/math.check.mjs']);
  assert.equal(info.applies, true, 'fast mode sends test changes to a person: the same gate and approval apply');
  const rec = await createPocp({ cwd: fast }).deepCheck('HEAD', { jobs: 1 });
  assert.equal(rec.passed, false);
  assert.equal(rec.verdict, 'needs-review');
  assert.equal(rec.unfinished, false);
});

test('names and the sample are by content: a reworded commit keeps them, another edit of the tests gets new ones', () => {
  const dir = guardedRepo();
  write(dir, 'test/math.check.mjs', HONEST);
  commitWithFix(dir, 'one more assertion');
  const engine = createPocp({ cwd: dir });
  const first = engine.deepInfo('HEAD');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--amend', '-m', 'one more assertion (reworded)');
  const reworded = createPocp({ cwd: dir }).deepInfo('HEAD');
  assert.notEqual(reworded.commit, first.commit);
  assert.equal(reworded.key, first.key, 'same code before and after: the saved result still applies');
  assert.equal(reworded.change_id, first.change_id, 'same test change: an approval still applies');
  assert.equal(typeof first.seed, 'number');
  assert.equal(reworded.seed, first.seed, 'same test change: the same planted-bug sample');

  // A later commit that doesn't touch the tests has no test change of its own.
  write(dir, 'README.md', '# sample\n\nmore\n');
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'docs');
  assert.equal(createPocp({ cwd: dir }).deepInfo('HEAD').applies, false);
  assert.equal(createPocp({ cwd: dir }).deepInfo('HEAD~1').change_id, first.change_id, 'later commits don\'t change it');

  // Editing the same tests again is a new test change.
  write(dir, 'test/math.check.mjs', WEAKENED);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'edit the tests again');
  const again = createPocp({ cwd: dir }).deepInfo('HEAD');
  assert.equal(again.applies, true);
  assert.notEqual(again.change_id, first.change_id);
  assert.notEqual(again.seed, first.seed, 'an edited test gets a new sample');
  assert.notEqual(again.key, first.key);
});

test('records live in the git folder: shared by worktrees, never in the work tree', () => {
  const dir = guardedRepo();
  const key = 'a'.repeat(64);
  const id = 'b'.repeat(64);
  assert.equal(readResult(dir, key), null);
  writeResult(dir, { pocp: 1, key, passed: true, verdict: 'passed' });
  writeApproval(dir, { pocp: 1, change_id: id, by: 'someone' });
  assert.equal(readResult(dir, key).verdict, 'passed');
  assert.equal(readApproval(dir, id).by, 'someone');
  assert.equal(readResult(dir, 'not-a-key'), null);
  assert.equal(readApproval(dir, '../../x'), null);
  assert.equal(git(dir, 'status', '--porcelain'), '', 'nothing appears in the work tree');
  assert.ok(deepDir(dir).startsWith(path.join(dir, '.git')));

  const wt = `${dir}-wt`;
  git(dir, 'worktree', 'add', '-q', wt, '-b', 'other');
  try {
    assert.equal(readResult(wt, key).verdict, 'passed', 'a worktree sees the same result');
    assert.equal(readApproval(wt, id).by, 'someone');
  } finally {
    git(dir, 'worktree', 'remove', '--force', wt);
  }
  // A record under the wrong name is not that record.
  fs.copyFileSync(path.join(deepDir(dir), 'deep', `${key}.json`), path.join(deepDir(dir), 'deep', `${'c'.repeat(64)}.json`));
  assert.equal(readResult(dir, 'c'.repeat(64)), null);
});

test('the queue: oldest first, no duplicates, removable', () => {
  const dir = guardedRepo();
  const a = '1'.repeat(40);
  const b = '2'.repeat(40);
  assert.equal(enqueue(dir, a, { now: '2026-01-01T00:00:02.000Z' }), true);
  assert.equal(enqueue(dir, b, { now: '2026-01-01T00:00:01.000Z' }), true);
  assert.equal(enqueue(dir, a), false, 'already queued');
  assert.deepEqual(queued(dir).map((e) => e.commit), [b, a]);
  dequeue(dir, b);
  assert.deepEqual(queued(dir).map((e) => e.commit), [a]);
  assert.throws(() => enqueue(dir, '../x'));
});
