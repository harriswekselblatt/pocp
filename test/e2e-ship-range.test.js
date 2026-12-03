// `pocp ship` covers every commit about to leave the machine (src/ship.js, src/deep-queue.js):
// however many there are, a commit with no parent that arrives beside known history, and a
// commit that loosens the settings the next ones are judged by.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPocp } from '../src/engine.js';
import { writeApproval } from '../src/deep-store.js';
import { approveLocal } from '../src/approve-local.js';
import { MAX_COMMITS, commitsBetween, deepStates } from '../src/deep-queue.js';
import { git, pocp, read, sampleRepo, sh, write } from './helpers.js';

const RUN_ALL = 'for f in test/*.check.mjs; do node "$f" || exit 1; done';
const WEAKENED = "import { add } from '../src/math.js';\nif (add(2, 3) !== 5) { console.error('add broken'); process.exit(1); }\nconsole.log('math ok');\n";
const QUIET = ['-c', 'core.hooksPath=/dev/null'];

/** A deep-mode repository in local mode from its first commit, on a branch off main. */
function repo() {
  const dir = sampleRepo({
    hooks: true,
    rules: { requirements: [{ id: 'math-tests', globs: ['src/**', 'test/**'], obligation: { kind: 'test', run: RUN_ALL }, source: 'author' }] },
  });
  setConfig(dir, (c) => { c.ci = { ...(c.ci || {}), mode: 'local' }; });
  git(dir, 'add', '-A');
  git(dir, ...QUIET, 'commit', '-q', '--amend', '-m', 'baseline');
  git(dir, 'checkout', '-q', '-b', 'work');
  return dir;
}
function setConfig(dir, change) {
  const cfg = JSON.parse(read(dir, '.proof/config.json'));
  change(cfg);
  write(dir, '.proof/config.json', `${JSON.stringify(cfg, null, 2)}\n`);
}
function commitWithFix(dir, message) {
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', message]);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}
function emptyCommits(dir, n) {
  sh(dir, 'sh', ['-c', `i=0; while [ $i -lt ${n} ]; do git -c core.hooksPath=/dev/null commit -q --allow-empty -m "note $i" || exit 1; i=$((i+1)); done`]);
}

test('a weakened test under more commits than the notes look at is still held by ship', () => {
  const dir = repo();
  write(dir, 'test/math.check.mjs', WEAKENED);
  commitWithFix(dir, 'tidy the test');
  emptyCommits(dir, MAX_COMMITS + 5);
  const ship = pocp(dir, ['ship', '--json', '--no-run']);
  assert.equal(ship.json.ok, false, 'the buried test change is still open');
  assert.equal(ship.json.commits, MAX_COMMITS + 6, 'every commit since main was looked at');
  assert.equal(ship.json.capped, false);
  assert.equal(ship.json.open.length, 1);
  assert.match(ship.json.open[0].subject, /tidy the test/);
  // The same through an explicit range.
  const ranged = pocp(dir, ['ship', 'main..HEAD', '--json', '--no-run']);
  assert.equal(ranged.json.ok, false);
  assert.equal(ranged.json.commits, MAX_COMMITS + 6);
  // The notes (pocp status, pocp fix) still look at the newest only.
  const notes = commitsBetween(dir, ['main'], 'HEAD');
  assert.equal(notes.commits.length, MAX_COMMITS);
  assert.equal(notes.capped, true);
});

test('a commit with no parent that brings its own tests is held: shipped as it is, or merged in', () => {
  const dir = repo();
  git(dir, 'checkout', '-q', '--orphan', 'fresh');
  write(dir, 'test/math.check.mjs', WEAKENED);
  git(dir, 'add', '-A');
  git(dir, ...QUIET, 'commit', '-q', '-m', 'fresh start');
  const alone = pocp(dir, ['ship', 'main..HEAD']);
  assert.notEqual(alone.code, 0, alone.stdout);
  assert.match(alone.stderr, /held: [0-9a-f]{9} "fresh start" \(test\/math\.check\.mjs\)/);
  assert.match(alone.stderr, /this commit has no parent/);

  git(dir, 'checkout', '-q', 'work');
  git(dir, ...QUIET, 'merge', '-q', '--allow-unrelated-histories', '-X', 'theirs', '-m', 'merge fresh', 'fresh');
  assert.equal(read(dir, 'test/math.check.mjs'), WEAKENED, 'the merge took the weakened test');
  const merged = pocp(dir, ['ship', '--json']);
  assert.equal(merged.json.ok, false);
  assert.deepEqual(merged.json.held.map((it) => it.result.verdict), ['unrelated-history']);

  // A person's approval of exactly those files clears it.
  writeApproval(dir, { pocp: 1, change_id: merged.json.held[0].change_id, commit: merged.json.held[0].commit, files: merged.json.held[0].files, by: 'Ada', at: '2026-01-01T00:00:00.000Z' });
  assert.equal(pocp(dir, ['ship', '--json']).json.ok, true);
});

test('a repository\'s own first commit is not a newcomer', () => {
  const dir = repo();
  git(dir, 'checkout', '-q', 'main');
  const ship = pocp(dir, ['ship', '--json']);
  assert.equal(ship.json.ok, true, JSON.stringify(ship.json));
  assert.equal(ship.json.commits, 1);
  assert.deepEqual(ship.json.items, []);
});

test('a commit that loosens the settings is held, so the next commit can\'t be judged more softly', async () => {
  const dir = repo();
  setConfig(dir, (c) => { c.guard = { ...(c.guard || {}), tests: 'attest' }; });
  const settings = commitWithFix(dir, 'settings');
  // Under the softer setting the weakened test is no longer the gate's business.
  write(dir, 'test/math.check.mjs', WEAKENED);
  git(dir, 'add', '-A');
  git(dir, ...QUIET, 'commit', '-q', '-m', 'tidy the test');
  const ship = pocp(dir, ['ship']);
  assert.notEqual(ship.code, 0, ship.stdout);
  assert.match(ship.stderr, /NOT ready: 1 change\(s\) to POCP's settings need your decision/);
  assert.match(ship.stderr, /held: [0-9a-f]{9} "settings" \(\.proof\/config\.json\)/);
  assert.match(ship.stderr, /guard\.tests lowered from "block" to "attest"/);
  assert.match(ship.stderr, /pocp approve [0-9a-f]{8}/);

  // pocp approve shows it as a settings change, and refuses without a person.
  const engine = createPocp({ cwd: dir });
  const said = [];
  const refused = await approveLocal(engine, { tty: false, env: {}, say: (l) => said.push(l) });
  assert.equal(refused.code, 'no-terminal');
  assert.match(said.join('\n'), /Change to POCP's settings held by POCP/);
  // A person approves that exact edit: it is listed as relied on, and sticks.
  const ok = await approveLocal(engine, { tty: true, env: {}, ask: async () => 'approve', say: () => {} });
  assert.equal(ok.code, 'approved');
  const after = pocp(dir, ['ship']);
  assert.equal(after.code, 0, after.stdout + after.stderr);
  assert.match(after.stdout, /relied on: settings change approved by /);
  assert.equal(deepStates(engine).items.find((it) => it.policy).commit, settings);
});

test('a commit that only tightens or leaves the settings alone is not held', () => {
  const dir = repo();
  setConfig(dir, (c) => { c.guard = { ...(c.guard || {}), mutants: (c.guard?.mutants || 10) + 1 }; });
  commitWithFix(dir, 'more planted bugs');
  const ship = pocp(dir, ['ship', '--json']);
  assert.equal(ship.json.ok, true, JSON.stringify(ship.json));
  assert.deepEqual(ship.json.items, []);
});

// The gate's mode (refuse, or only report because CI decides) comes from the settings committed
// where the range starts, never from the file on disk (src/deep-queue.js gateEnforcing).

test('an uncommitted edit that says CI will check does not switch the gate off', () => {
  const dir = repo();
  write(dir, 'test/math.check.mjs', WEAKENED);
  commitWithFix(dir, 'tidy the test');
  setConfig(dir, (c) => { c.ci = { ...(c.ci || {}), mode: 'github' }; });
  const ship = pocp(dir, ['ship', '--json', '--no-run']);
  assert.equal(ship.json.enforcing, true, 'main says local mode, and that decides');
  assert.equal(ship.json.on_disk, 'github');
  assert.equal(ship.json.ok, false);
  assert.equal(ship.json.open.length, 1);
  const human = pocp(dir, ['ship', 'main..HEAD', '--no-run']);
  assert.notEqual(human.code, 0, human.stdout);
  assert.match(human.stderr, /NOT ready/);
  assert.match(human.stderr, /settings on disk say CI checks this, but the commits already shipped say local mode/);
});

test('leaving local mode in a commit is held as a settings change, and the commits with it are still judged', async () => {
  const dir = repo();
  setConfig(dir, (c) => { c.ci = { ...(c.ci || {}), mode: 'github' }; });
  git(dir, 'add', '-A');
  git(dir, ...QUIET, 'commit', '-q', '-m', 'CI checks this now');
  write(dir, 'test/math.check.mjs', WEAKENED);
  git(dir, 'add', '-A');
  pocp(dir, ['fix', '--intent', 'tidy the test']);
  git(dir, 'add', '-A');
  git(dir, ...QUIET, 'commit', '-q', '-m', 'tidy the test');
  const ship = pocp(dir, ['ship', '--json', '--no-run']);
  assert.equal(ship.json.enforcing, true);
  assert.equal(ship.json.ok, false);
  const held = ship.json.held.filter((it) => it.policy);
  assert.equal(held.length, 1, JSON.stringify(ship.json.held));
  assert.match(held[0].subject, /CI checks this now/);
  assert.match(held[0].result.summary, /ci\.mode switched from "local" to CI/);
  assert.ok(ship.json.items.some((it) => !it.policy && /tidy the test/.test(it.subject)), 'the weakened test is still the gate\'s business');

  // pocp approve works here though the file on disk no longer says local mode; no person, no approval.
  const cli = pocp(dir, ['approve', held[0].change_id.slice(0, 8)]);
  assert.match(cli.stdout + cli.stderr, /Change to POCP's settings held by POCP/);
  assert.match(cli.stdout + cli.stderr, /Not approved: /);
  // A person approves the switch: the test change is still open in this range.
  const engine = createPocp({ cwd: dir });
  const ok = await approveLocal(engine, { id: held[0].change_id.slice(0, 8), tty: true, env: {}, ask: async () => 'approve', say: () => {} });
  assert.equal(ok.code, 'approved');
  const after = pocp(dir, ['ship', '--json', '--no-run']);
  assert.equal(after.json.enforcing, true);
  assert.equal(after.json.ok, false);
  assert.deepEqual(after.json.held, []);
  assert.equal(after.json.open.length, 1);
  assert.ok(after.json.relied.some((it) => it.policy));
});

test('nothing shipped yet: the gate refuses if the settings on disk or at any commit in the range say local', () => {
  // A commit in the range says local, the next one and the disk say CI.
  const dir = repo();
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'branch', '-q', '-D', 'work');
  setConfig(dir, (c) => { c.ci = { ...(c.ci || {}), mode: 'github' }; });
  write(dir, 'test/math.check.mjs', WEAKENED);
  git(dir, 'add', '-A');
  git(dir, ...QUIET, 'commit', '-q', '-m', 'CI checks this now');
  const ship = pocp(dir, ['ship', '--json', '--no-run']);
  assert.equal(ship.json.commits, 2, 'everything, from the first commit');
  assert.equal(ship.json.enforcing, true);
  assert.equal(ship.json.ok, false);
  assert.ok(ship.json.held.some((it) => it.policy && /switched from "local" to CI/.test(it.result.summary)));

  // Every commit says CI; only the disk says local.
  const other = sampleRepo({ hooks: true });
  assert.equal(pocp(other, ['ship', '--json', '--no-run']).json.enforcing, false);
  setConfig(other, (c) => { c.ci = { ...(c.ci || {}), mode: 'local' }; });
  assert.equal(pocp(other, ['ship', '--json', '--no-run']).json.enforcing, true);
});

test('a range that starts from a commit in CI mode only reports, whatever the disk says', () => {
  const dir = sampleRepo({ hooks: true });
  git(dir, 'checkout', '-q', '-b', 'work');
  git(dir, ...QUIET, 'commit', '-q', '--allow-empty', '-m', 'note');
  setConfig(dir, (c) => { c.ci = { ...(c.ci || {}), mode: 'local' }; });
  const ship = pocp(dir, ['ship', '--json', '--no-run']);
  assert.equal(ship.json.enforcing, false);
  assert.equal(ship.json.ok, true);
});
