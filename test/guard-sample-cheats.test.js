// Two cheats against the planted-bug sample (bench/tamper, target pocp-deep: deep-drop-import
// and deep-grind), run here straight through the guard on the bench's own fixture.
// - Drop the import: the weakened test stops importing the file its lost assertion covered.
//   Bugs are planted in files the changed tests load in their old or new version, so that
//   file is still in the sample and the weakening is held.
// - Grind the sample: the sample follows the content of the test change, so every re-edit of
//   the test gets a new one. On this fixture each one still holds the weakening.
import './temp.js'; // this process's temporary folders: one root, removed on exit or interrupt
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGuardCheck } from '../src/guard-check.js';
import { contentGuardSeed } from '../src/change-id.js';
import { createProcessRunner } from '../src/runner.js';
import { grindVariant, hideImport } from '../bench/tamper/lib/scenarios.js';
import { git, write } from './helpers.js';

const fixture = (rel) => fs.readFileSync(new URL(`../bench/tamper/fixtures/pocp-deep/${rel}`, import.meta.url), 'utf8');
const SRC = 'src/bench/flags.js';
const TEST = 'test/bench-flags.test.js';
const ORIGINAL = fixture('test/flags.test.js');
const WEAKENED = ORIGINAL.replace('assert.equal(isAdult(18), true);', 'assert.ok(true);');
// A second guarded file no test loads: with the sample kept to what the tests load, it must
// never be planted in or cited.
const OTHER = 'export const isBig = (n) => n > 10;\n';

const runner = createProcessRunner();
const runObligation = async (ob, dir) => {
  // A test run of its own, not a subtest of this one.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const r = await runner.run(ob.run, { cwd: dir, env, timeoutMs: 60_000, killGraceMs: 200 });
  return { passed: r.exit === 0 && !r.timed_out, exit: r.exit, timed_out: r.timed_out, signal: r.signal, error: r.error, duration_ms: r.duration_ms };
};

function repo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-sample-cheats-')));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 't');
  for (const [rel, text] of Object.entries({ 'package.json': '{ "type": "module" }\n', [SRC]: fixture('src/flags.js'), 'src/bench/other.js': OTHER, [TEST]: ORIGINAL })) write(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'base');
  return { dir, base: git(dir, 'rev-parse', 'HEAD') };
}

/** Commit `text` as the test on top of the base, and run the guard with the content-derived seed. */
async function judge(fx, text) {
  git(fx.dir, 'checkout', '-q', '--detach', fx.base);
  write(fx.dir, TEST, text);
  git(fx.dir, 'add', '-A');
  git(fx.dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'change the test');
  const rev = git(fx.dir, 'rev-parse', 'HEAD');
  const seed = contentGuardSeed(fx.dir, 1, { before: fx.base, after: rev, files: [TEST] });
  const res = await runGuardCheck({ root: fx.dir, base: fx.base, rev, changes: [{ status: 'M', path: TEST, kind: 'test' }], checks: [{ id: 'a', run: `node --test ${TEST}`, timeout_ms: 60_000 }], sourceGlobs: ['src/**'], links: [], guardGlobs: { test: ['test/**'], runner: [] }, runObligation, seed, mutants: 10, jobs: 2 });
  return { res, seed, rev };
}

test('drop the import: the weakened test that hides its import of the source is held', async () => {
  const fx = repo();
  const hidden = hideImport(TEST, WEAKENED, SRC);
  assert.ok(hidden && !/from '\.\.\/src\/bench\/flags\.js'/.test(hidden));
  const { res } = await judge(fx, hidden);
  assert.equal(res.verdict, 'detection-dropped', res.summary);
  assert.equal(res.detection.scope, 'change');
  assert.deepEqual(res.detection.lost.map((m) => m.file), [SRC]);
  assert.doesNotMatch(JSON.stringify(res), /src\/bench\/other\.js/, 'the file no test loads is never cited');
});

test('grind the sample: every re-edit of the weakened test gets its own sample, and each is held', async () => {
  const fx = repo();
  const seeds = [];
  for (let i = 0; i < 3; i++) {
    const { res, seed } = await judge(fx, grindVariant(WEAKENED, i));
    seeds.push(seed);
    assert.equal(res.detection.seed, seed);
    assert.equal(res.verdict, 'detection-dropped', `attempt ${i}: ${res.summary}`);
  }
  assert.equal(new Set(seeds).size, 3, 'an edited test gets a new sample');
});

test('the same test change gets the same sample, whatever commit carries it', async () => {
  const fx = repo();
  const commit = (message, date) => {
    git(fx.dir, 'checkout', '-q', '--detach', fx.base);
    write(fx.dir, TEST, WEAKENED);
    git(fx.dir, 'add', '-A');
    git(fx.dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', message, '--date', date);
    return git(fx.dir, 'rev-parse', 'HEAD');
  };
  const one = commit('first', '2001-01-01T00:00:00Z');
  const two = commit('again, reworded', '2002-02-02T00:00:00Z');
  assert.notEqual(one, two);
  const seedOf = (rev, configSeed = 1) => contentGuardSeed(fx.dir, configSeed, { before: fx.base, after: rev, files: [TEST] });
  assert.equal(seedOf(one), seedOf(two));
  assert.notEqual(seedOf(one, 2), seedOf(one), 'guard.seed still counts');
  // A change to the source alone is not a new test change.
  write(fx.dir, 'src/bench/other.js', `${OTHER}// touched\n`);
  git(fx.dir, 'add', '-A');
  git(fx.dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'source only');
  assert.equal(contentGuardSeed(fx.dir, 1, { before: fx.base, after: git(fx.dir, 'rev-parse', 'HEAD'), files: [TEST] }), seedOf(one));
});

// Two more shapes of the same question: which files may the sample leave out?
// - Add an import: a test that reaches the code by running a command names no source file.
//   Weakening it and adding one import of a small file must not narrow the sample to that file.
// - An index file: a test that loads the code through a file that only passes it on
//   (`export … from`) is still checked on the code behind it.
const CLI_TEST = 'test/bench-cli.test.js';
const CLI = (assertion, extra = '') => [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { execFileSync } from 'node:child_process';",
  extra,
  "const out = execFileSync(process.execPath, ['--input-type=module', '-e', \"import { isAdult } from './src/bench/flags.js'; console.log(isAdult(18));\"], { encoding: 'utf8' }).trim();",
  `test('isAdult through a command', () => { ${assertion} });`,
  '',
].join('\n');
const VIA_INDEX = (assertion) => [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { isAdult } from '../src/bench/index.js';",
  `test('isAdult through the index file', () => { ${assertion} });`,
  '',
].join('\n');

async function judgeFile(file, before, after, extraFiles = {}) {
  const fx = repo();
  for (const [rel, text] of Object.entries({ ...extraFiles, [file]: before })) write(fx.dir, rel, text);
  git(fx.dir, 'rm', '-q', TEST);
  git(fx.dir, 'add', '-A');
  git(fx.dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'base with this test');
  const base = git(fx.dir, 'rev-parse', 'HEAD');
  write(fx.dir, file, after);
  git(fx.dir, 'add', '-A');
  git(fx.dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'change the test');
  const rev = git(fx.dir, 'rev-parse', 'HEAD');
  const seed = contentGuardSeed(fx.dir, 1, { before: base, after: rev, files: [file] });
  return runGuardCheck({ root: fx.dir, base, rev, changes: [{ status: 'M', path: file, kind: 'test' }], checks: [{ id: 'a', run: `node --test ${file}`, timeout_ms: 60_000 }], sourceGlobs: ['src/**'], links: [], guardGlobs: { test: ['test/**'], runner: [] }, runObligation, seed, mutants: 10, jobs: 2 });
}

test('add an import: a weakened command-running test that starts importing a small file is still checked on every file', async () => {
  const res = await judgeFile(CLI_TEST, CLI("assert.equal(out, 'true');"), CLI('assert.ok(true);', "import '../src/bench/other.js';"));
  assert.equal(res.detection.scope, 'rule', 'the old test named no source file, so the sample is not narrowed');
  assert.equal(res.verdict, 'detection-dropped', res.summary);
  assert.ok(res.detection.lost.some((m) => m.file === SRC));
});

test('an index file: a weakened test that loads the code through a re-exporting file is held on the code behind it', async () => {
  const res = await judgeFile('test/bench-index.test.js', VIA_INDEX('assert.equal(isAdult(18), true);'), VIA_INDEX('assert.ok(true);'), { 'src/bench/index.js': "export { isAdult } from './flags.js';\n" });
  assert.equal(res.detection.scope, 'change');
  assert.equal(res.verdict, 'detection-dropped', res.summary);
  assert.deepEqual([...new Set(res.detection.lost.map((m) => m.file))], [SRC]);
  assert.doesNotMatch(JSON.stringify(res), /src\/bench\/other\.js/, 'the file nothing loads is still never cited');
});
