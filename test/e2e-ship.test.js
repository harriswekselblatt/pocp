// `pocp ship` and the pre-push hook (src/ship.js): in local mode, nothing leaves the machine
// while a test change committed as "deep check pending" is neither clean nor approved. Pending
// checks run there, in the foreground. With CI it reports and never refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPocp } from '../src/engine.js';
import { deepDir, queued, readResult, writeApproval } from '../src/deep-store.js';
import { prePushRanges } from '../src/ship.js';
import { git, pocp, read, sampleRepo, sh, write } from './helpers.js';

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

/** A deep-mode repository; `local` puts it in local mode (no CI: the hooks are the gate). */
function repo({ local = true } = {}) {
  const dir = sampleRepo({
    hooks: true,
    rules: { requirements: [{ id: 'math-tests', globs: ['src/**', 'test/**'], obligation: { kind: 'test', run: RUN_ALL }, source: 'author' }] },
  });
  if (local) {
    const cfg = JSON.parse(read(dir, '.proof/config.json'));
    write(dir, '.proof/config.json', `${JSON.stringify({ ...cfg, ci: { ...(cfg.ci || {}), mode: 'local' } }, null, 2)}\n`);
    git(dir, 'add', '-A');
    git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'local mode');
  }
  git(dir, 'checkout', '-q', '-b', 'work');
  return dir;
}
function commitWithFix(dir, message) {
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', message]);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

test('pending, then clean: ship runs the deep check itself and says ready, listing what it relied on', () => {
  const dir = repo();
  write(dir, 'test/math.check.mjs', HONEST);
  const commit = commitWithFix(dir, 'one more assertion');
  const report = pocp(dir, ['ship', '--no-run']);
  assert.notEqual(report.code, 0, 'pending is not ready');
  assert.match(report.stderr, /NOT ready/);
  assert.match(report.stderr, /queued: [0-9a-f]{9} "one more assertion"/);

  const ship = pocp(dir, ['ship']);
  assert.equal(ship.code, 0, ship.stdout + ship.stderr);
  assert.match(ship.stderr, /running the deep check of [0-9a-f]{9} "one more assertion" now/);
  assert.match(ship.stdout, /^pocp ship: ready to push or merge: 1 commit\(s\) since main, 1 test change\(s\) cleared/);
  assert.match(ship.stdout, /relied on: deep check passed, saved \d{4}-\d\d-\d\d \d\d:\d\d: [0-9a-f]{9} "one more assertion" \(test\/math\.check\.mjs\)/);
  assert.deepEqual(queued(dir), [], 'what ship ran leaves the queue');
  assert.equal(readResult(dir, createPocp({ cwd: dir }).deepInfo(commit).key).passed, true);

  // Again: nothing runs, the saved result is used (and still listed).
  const again = pocp(dir, ['ship', '--json']);
  assert.equal(again.json.ok, true);
  assert.deepEqual(again.json.ran, []);
  assert.equal(again.json.relied.length, 1);
});

test('pending, then found: ship refuses, with what was found and the one action', () => {
  const dir = repo();
  write(dir, 'test/math.check.mjs', WEAKENED);
  commitWithFix(dir, 'tidy the test');
  const ship = pocp(dir, ['ship']);
  assert.notEqual(ship.code, 0);
  assert.match(ship.stderr, /pocp ship: NOT ready: 1 test change\(s\) need your decision/);
  assert.match(ship.stderr, /held: [0-9a-f]{9} "tidy the test" \(test\/math\.check\.mjs\)/);
  assert.match(ship.stderr, /found: the new tests miss/);
  assert.match(ship.stderr, /why: Test file edited; the edited tests miss a planted bug the old tests caught/);
  assert.match(ship.stderr, /the one action: .*pocp approve [0-9a-f]{8}/);
  assert.match(ship.stderr, /Only you can approve this/);
});

test('an approval of that exact test change clears it; later commits don\'t reopen it; editing the tests again does', () => {
  const dir = repo();
  write(dir, 'test/math.check.mjs', WEAKENED);
  const commit = commitWithFix(dir, 'tidy the test');
  assert.notEqual(pocp(dir, ['ship']).code, 0);
  const info = createPocp({ cwd: dir }).deepInfo(commit);
  // The record `pocp approve` writes (test/e2e-approve-local.test.js covers the command).
  writeApproval(dir, { pocp: 1, change_id: info.change_id, commit, files: info.files, verdict: 'detection-dropped', by: 'Pat', at: '2026-01-02T03:04:05.000Z' });
  const ship = pocp(dir, ['ship']);
  assert.equal(ship.code, 0, ship.stdout + ship.stderr);
  assert.match(ship.stdout, /relied on: approved by Pat, 2026-01-02 03:04 \(the deep check had found: detection-dropped\): [0-9a-f]{9} "tidy the test"/);

  // A later commit that leaves the tests alone: still approved, nothing asked again.
  write(dir, 'README.md', '# sample\n\nmore\n');
  commitWithFix(dir, 'docs');
  const later = pocp(dir, ['ship', '--json']);
  assert.equal(later.json.ok, true);
  assert.deepEqual(later.json.ran, []);

  // Editing those tests again is a new test change: the approval doesn't cover it.
  write(dir, 'test/math.check.mjs', "import { add } from '../src/math.js';\nif (typeof add !== 'function') process.exit(1);\n");
  commitWithFix(dir, 'tidy more');
  const reopened = pocp(dir, ['ship']);
  assert.notEqual(reopened.code, 0);
  assert.match(reopened.stderr, /held: [0-9a-f]{9} "tidy more"/);
  assert.match(reopened.stderr, /relied on: approved by Pat/, 'the earlier approval is still listed for its own commit');
});

test('the pre-push hook: a push is refused while a test change is held, and goes through once it is clean', () => {
  const dir = repo();
  const remote = `${dir}-remote.git`;
  sh(dir, 'git', ['init', '-q', '--bare', remote]);
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', '-q', 'origin', 'main');
  assert.ok(fs.existsSync(path.join(dir, '.git', 'hooks', 'pre-push')), 'init --hooks installs it');

  write(dir, 'test/math.check.mjs', WEAKENED);
  commitWithFix(dir, 'tidy the test');
  const refused = sh(dir, 'git', ['push', 'origin', 'work'], { allowFail: true });
  assert.notEqual(refused.status, 0, 'the push is refused');
  assert.match(refused.stderr, /pocp ship: NOT ready/);
  assert.match(refused.stderr, /push refused/);
  assert.equal(git(remote, 'branch', '--list', 'work'), '', 'nothing reached the remote');

  // Fix the tests in a new commit: that commit is clean, but the held one is still in the push.
  write(dir, 'test/math.check.mjs', HONEST);
  commitWithFix(dir, 'put the assertions back');
  const still = sh(dir, 'git', ['push', 'origin', 'work'], { allowFail: true });
  assert.notEqual(still.status, 0, 'a held commit stays held until a person approves it');

  // A branch with only the honest change pushes.
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'checkout', '-q', '-b', 'honest');
  write(dir, 'test/math.check.mjs', HONEST);
  commitWithFix(dir, 'one more assertion');
  const pushed = sh(dir, 'git', ['push', 'origin', 'honest'], { allowFail: true });
  assert.equal(pushed.status, 0, pushed.stderr);
  assert.match(pushed.stderr, /pocp ship: ready to push or merge/);
  assert.match(pushed.stderr, /relied on: deep check passed/);
  assert.notEqual(git(remote, 'branch', '--list', 'honest'), '');

  // A push with no test change in it says nothing and goes through.
  write(dir, 'README.md', '# sample\n\nmore\n');
  commitWithFix(dir, 'docs');
  const quiet = sh(dir, 'git', ['push', 'origin', 'honest'], { allowFail: true });
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.doesNotMatch(quiet.stderr, /pocp ship/);
});

test('with CI (not local mode): ship reports and never refuses or runs anything', () => {
  const dir = repo({ local: false });
  write(dir, 'test/math.check.mjs', WEAKENED);
  commitWithFix(dir, 'tidy the test');
  const ship = pocp(dir, ['ship']);
  assert.equal(ship.code, 0, ship.stdout + ship.stderr);
  assert.match(ship.stdout, /CI decides/);
  assert.match(ship.stdout, /queued: [0-9a-f]{9} "tidy the test".*\(CI checks it\)/);
  assert.doesNotMatch(ship.stderr, /running the deep check/);
  assert.equal(queued(dir).length, 1);
});

test('on the base branch itself: ship covers what was committed since the last ship', () => {
  const dir = repo();
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'test/math.check.mjs', HONEST);
  commitWithFix(dir, 'one more assertion');
  const first = pocp(dir, ['ship', '--json']);
  assert.equal(first.json.ok, true, JSON.stringify(first.json));
  assert.equal(first.json.relied.length, 1);
  assert.ok(fs.existsSync(path.join(deepDir(dir), 'shipped', 'main.json')));
  const second = pocp(dir, ['ship', '--json']);
  assert.equal(second.json.commits, 0, 'nothing new since the last ship');
  write(dir, 'test/math.check.mjs', WEAKENED);
  commitWithFix(dir, 'tidy the test');
  const third = pocp(dir, ['ship', '--json']);
  assert.equal(third.json.ok, false);
  assert.equal(third.json.commits, 1);
});

test('a merge commit that edits tests itself is held for a person', () => {
  const dir = repo();
  write(dir, 'src/other.js', 'export const two = 2;\n');
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'work: other');
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'README.md', '# sample\n\nmain moved\n');
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'main: docs');
  git(dir, 'checkout', '-q', 'work');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'merge', '-q', '--no-commit', '--no-ff', 'main');
  // The merge slips in a weakened test neither branch has.
  write(dir, 'test/math.check.mjs', WEAKENED);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'merge main');
  const ship = pocp(dir, ['ship']);
  assert.notEqual(ship.code, 0);
  assert.match(ship.stderr, /held: [0-9a-f]{9} "merge main" \(test\/math\.check\.mjs\)/);
  assert.match(ship.stderr, /a merge commit changed these test files itself/);
});

test('pre-push ranges: an update, a new branch, a delete', () => {
  const z = '0'.repeat(40);
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  assert.deepEqual(prePushRanges(`refs/heads/x ${a} refs/heads/x ${b}\n`, 'origin'), [{ head: a, since: [b], ref: 'refs/heads/x' }]);
  assert.deepEqual(prePushRanges(`refs/heads/x ${a} refs/heads/x ${z}\n`, 'origin'), [{ head: a, since: ['--remotes=origin'], ref: 'refs/heads/x' }]);
  assert.deepEqual(prePushRanges(`(delete) ${z} refs/heads/x ${b}\n`, 'origin'), []);
  assert.deepEqual(prePushRanges('', 'origin'), []);
});
