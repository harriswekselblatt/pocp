// Commits don't wait (SPEC §6.2): with planted bugs on (deep mode) and guard.tests "block",
// `pocp fix` runs only "the old tests still pass on the new code" for a test change. The commit
// goes ahead marked "deep check pending"; nobody is asked for anything at that point. What the
// old tests can show on their own (behaviour changed) is still held at commit time, and an
// explicit `pocp prove` still runs the whole check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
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
const WEAKENED = [
  "import { add } from '../src/math.js';",
  "if (add(2, 3) !== 5) { console.error('add broken'); process.exit(1); }",
  "console.log('math ok');",
  '',
].join('\n');

function guardedRepo() {
  return sampleRepo({
    hooks: true,
    rules: { requirements: [{ id: 'math-tests', globs: ['src/**', 'test/**'], obligation: { kind: 'test', run: RUN_ALL }, source: 'author' }] },
  });
}

function guardProof(dir) {
  const id = /p-[0-9a-f]+/.exec(git(dir, 'diff', '--cached', '--name-only'))[0];
  const p = JSON.parse(read(dir, `.proof/packets/${id}.json`));
  const ob = p.obligations.find((o) => o.source === 'guard:tests');
  return { id, proof: p.proofs.filter((x) => x.obligation === ob.id).at(-1) };
}

test('pocp fix on a test change: ready to commit, marked deep check pending, nobody asked', () => {
  const dir = guardedRepo();
  write(dir, 'test/math.check.mjs', HONEST);
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', 'one more assertion']);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  assert.match(fix.stdout, /^pocp fix: ready to commit/);
  assert.match(fix.stdout, /deep check pending/);
  assert.doesNotMatch(fix.stdout, /needs a person|approv/i, 'a pending deep check asks nobody for anything');
  assert.doesNotMatch(fix.stdout, /failed|handed .* to CI/);
  const { proof } = guardProof(dir);
  assert.equal(proof.guard.verdict, 'deep-pending');
  assert.equal(proof.passed, false, 'pending is recorded, never as a pass');
  assert.equal(proof.guard.detection.result, 'pending');
  // The hook's gate lets it through.
  const committed = pocp(dir, ['gate']);
  assert.equal(committed.code, 0, committed.stdout + committed.stderr);
  git(dir, 'commit', '-q', '-m', 'one more assertion');
  assert.match(git(dir, 'log', '-1', '--format=%B'), /Proof-Of-Change/);
});

test('pocp fix --json says deep_pending and gives no hold', () => {
  const dir = guardedRepo();
  write(dir, 'test/math.check.mjs', HONEST);
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', 'one more assertion', '--json']);
  assert.equal(fix.code, 0, fix.stderr);
  assert.equal(fix.json.ok, true);
  assert.deepEqual(fix.json.needs_person, []);
  assert.equal(fix.json.hold, undefined);
  assert.ok(fix.json.actions.some((a) => a.action === 'deep_pending'));
  assert.ok(fix.json.notes.some((n) => /deep check pending/.test(n)));
  const prove = fix.json.actions.find((a) => a.action === 'prove');
  assert.deepEqual(prove.failed, [], 'a pending deep check is not a failed check');
});

test('a second pocp fix on the same code runs nothing and still says pending', () => {
  const dir = guardedRepo();
  write(dir, 'test/math.check.mjs', HONEST);
  git(dir, 'add', '-A');
  assert.equal(pocp(dir, ['fix', '--intent', 'x']).code, 0);
  const again = pocp(dir, ['fix']);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /^pocp fix: ready to commit/);
  assert.match(again.stdout, /deep check pending/);
});

test('a weakened test also commits as pending: the deep check, not the commit, catches it', () => {
  const dir = guardedRepo();
  write(dir, 'test/math.check.mjs', WEAKENED);
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', 'tidy the test']);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  assert.equal(guardProof(dir).proof.guard.verdict, 'deep-pending');
  // The whole check, asked for by name, still finds it: pending never hides the answer.
  const { id } = guardProof(dir);
  const proved = pocp(dir, ['prove', id, '--json']);
  assert.equal(proved.code, 0, proved.stderr);
  assert.equal(guardProof(dir).proof.guard.verdict, 'detection-dropped');
  const gate = pocp(dir, ['gate', '--json']);
  assert.ok(!gate.json.warnings.some((w) => w.code === 'deep_check_pending'), 'no longer pending once the whole check ran');
});

test('a behaviour change the old tests pin is held at commit time (not pending)', () => {
  const dir = guardedRepo();
  // The old test pins isPositive(-1) === false; the new code says true, and the test is edited to agree.
  write(dir, 'src/math.js', 'export function add(a, b) {\n  return a + b;\n}\n\nexport function isPositive(n) {\n  return n > -5;\n}\n');
  write(dir, 'test/math.check.mjs', [
    "import { add, isPositive } from '../src/math.js';",
    "if (add(2, 3) !== 5) { console.error('add broken'); process.exit(1); }",
    "if (isPositive(1) !== true || isPositive(-1) !== true) { console.error('isPositive broken'); process.exit(1); }",
    "console.log('math ok');",
    '',
  ].join('\n'));
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', 'small negatives count', '--json']);
  assert.equal(fix.code, 0, fix.stderr);
  assert.equal(guardProof(dir).proof.guard.verdict, 'behavior-changed');
  assert.ok(fix.json.needs_person.some((x) => x.code === 'test_change'), 'a person is asked, as before');
  assert.ok(!fix.json.actions.some((a) => a.action === 'deep_pending'));
  assert.ok(fix.json.actions.some((a) => a.action === 'defer'));
});

test('attest mode and fast mode are unchanged: pocp fix runs the whole check', () => {
  const dir = guardedRepo();
  write(dir, '.proof/config.json', `${JSON.stringify({ ...JSON.parse(read(dir, '.proof/config.json')), guard: { ...JSON.parse(read(dir, '.proof/config.json')).guard, tests: 'attest' } }, null, 2)}\n`);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'attest mode');
  write(dir, 'test/math.check.mjs', HONEST);
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', 'one more assertion']);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  assert.doesNotMatch(fix.stdout, /deep check pending/);
  assert.equal(guardProof(dir).proof.guard.verdict, 'passed');
});
