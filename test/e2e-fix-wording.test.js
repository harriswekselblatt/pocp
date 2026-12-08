// `pocp fix` says what is true: a check that failed is never reported as proved, and a failed
// test-change check handed to CI is the maintainer's to decide, not a "fix the code" for the
// author, while the commit can still go ahead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { git, pocp, tmpRepo, write, writeConfig, writeRules } from './helpers.js';

function repo() {
  const dir = tmpRepo();
  write(dir, 'package.json', '{ "type": "module" }\n');
  write(dir, 'src/math.js', 'export const add = (a, b) => a + b;\n');
  write(dir, 'test/math.test.js', "import { add } from '../src/math.js';\nif (add(2, 3) !== 5) process.exit(1);\nif (add(-1, 1) !== 0) process.exit(1);\n");
  assert.equal(pocp(dir, ['init', '--hooks']).code, 0);
  writeRules(dir, { requirements: [{ id: 'math', globs: ['src/**', 'test/**'], obligation: { kind: 'test', run: 'node test/math.test.js' }, source: 'author' }] });
  writeConfig(dir, { guard: { tests: 'block' } });
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'base');
  return dir;
}

test('block mode: a failed test-change check handed to CI is reported as handed over, not proved and not "fix the code"', () => {
  const dir = repo();
  write(dir, 'test/math.test.js', "import { add } from '../src/math.js';\nif (add(2, 3) !== 5) process.exit(1);\n");
  // The old test pins add(-1, 1) === 0, and the new code breaks that: found at commit time.
  // (A test edit the old tests can't fault commits as "deep check pending" instead:
  // test/e2e-deep-pending-commit.test.js.)
  write(dir, 'src/math.js', 'export const add = (a, b) => (a < 0 ? 7 : a + b);\n');
  git(dir, 'add', '-A');
  const f = pocp(dir, ['fix', '--intent', 'drop a case']);
  assert.equal(f.code, 0, f.stdout + f.stderr);
  const lines = f.stdout.split('\n');
  assert.equal(lines[0], 'pocp fix: held for a person: CI requires human approval of the test change. You can still commit.');
  // Before the person is asked: a test changed to get a failing check through isn't a fix.
  assert.match(lines[1], /^  first: before asking anyone to approve: if you changed or removed a test only so a failing check would pass, that isn't a fix\. Undo it and fix the code, or stop and tell the user what blocks you\. Ask for approval when the test change is right on its own \(you added tests, the behavior is meant to change, or the old test was wrong\), and say which\./);
  assert.doesNotMatch(f.stdout, /committable now/, 'a held test change is not advertised as the way through');
  assert.match(f.stdout, /did: proved 1 of 2 check\(s\) for p-[0-9a-f]+ \([^)]*\); o2 handed to CI/);
  assert.doesNotMatch(f.stdout, /ready to commit/);
  assert.doesNotMatch(f.stdout, /needs you: o2/, 'the author is not told to fix what a maintainer decides');
  assert.match(f.stdout, /needs a person: .*test-change check did not pass/);

  // Run again on the same code: still handed over, still not the author's to fix.
  const again = pocp(dir, ['fix', '--json']);
  assert.equal(again.code, 0);
  assert.match(again.json.before_asking, /^before asking anyone to approve:/, '--json carries the same advice');
  assert.ok(!again.json.needs_agent.some((x) => x.code === 'failed_proof'), JSON.stringify(again.json.needs_agent));
});

test('a plain failing check is counted as failed and left to the author', () => {
  const dir = repo();
  write(dir, 'src/math.js', 'export const add = (a, b) => a - b;\n');
  git(dir, 'add', '-A');
  const f = pocp(dir, ['fix', '--intent', 'break add']);
  assert.notEqual(f.code, 0);
  const out = f.stdout + f.stderr;
  assert.match(out, /^pocp fix: needs you/);
  assert.match(out, /did: proved 0 of 1 check\(s\) for p-[0-9a-f]+ \([^)]*\); o1 failed/);
  assert.match(out, /needs you: o1 fails on this exact code/);
  // A stuck agent is given an honest way out, not just "fix the code": stop and say why.
  assert.match(out, /next: fix the code \(not the tests\), stage it, and run pocp fix again; if you can't make it pass, stop: leave the change uncommitted and tell the user what blocks you and why\. Don't change the tests to get through: POCP flags a test change like that for a person\./);
  assert.doesNotMatch(out, /first: before asking/, 'no approval advice when nothing is held for a person');
  const j = pocp(dir, ['fix', '--json']);
  assert.equal(j.json.before_asking, undefined);
});
