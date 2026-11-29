// The test guard must run each copy's own code, however the project is installed
// (src/own-code.js, docs/HOW-IT-WORKS.md "Install modes"). Found on a real Python project with
// its package under src/ and an editable install (`pip install -e .`): every copy imported the
// checkout's code, so a cheat read as `baseline-red` (held, but without proof) and an honest
// change that added a test as `inconclusive` (old tests caught 0 of 10 planted bugs). Each
// fixture below makes copies load the checkout's code one way, and checks the guard either
// points them back at their own code (the right verdict) or says it can't (inconclusive, named).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exec, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGuardCheck } from '../src/guard-check.js';
import { CANARY, canaryOutcome, inRepoLinks, pointEnvAtCopy, pythonRoots, pythonRootsRisk, withPythonRoots } from '../src/own-code.js';
import { createTreeSnapshot } from '../src/workspace.js';
import { git, write } from './helpers.js';

const HAS_PYTHON = spawnSync('python3', ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)']).status === 0;

/** Runs a check like the engine does, including `ownCode` (checkout paths in env → the copy). */
function runObligation(ob, dir, { ownCode = false } = {}) {
  const t = Date.now();
  const env = { ...process.env };
  if (ownCode) pointEnvAtCopy(env, [ROOTS.current, fs.realpathSync(ROOTS.current)], dir);
  return new Promise((resolve) => {
    exec(ob.run, { cwd: ob.cwd ? path.join(dir, ob.cwd) : dir, shell: '/bin/sh', timeout: 60_000, env }, (err, stdout, stderr) => {
      const exit = err ? (typeof err.code === 'number' ? err.code : null) : 0;
      resolve({ passed: exit === 0, exit, timed_out: Boolean(err?.killed), signal: err?.signal || null, duration_ms: Date.now() - t, output: `${stdout}${stderr}` });
    });
  });
}
const ROOTS = { current: null };

function repo(base, change, { ignore = [] } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-own-code-')));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'user.name', 't');
  if (ignore.length) write(dir, '.gitignore', `${ignore.join('\n')}\n`);
  for (const [rel, text] of Object.entries(base)) write(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'base');
  const baseRev = git(dir, 'rev-parse', 'HEAD');
  for (const [rel, text] of Object.entries(change)) write(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'change');
  const rev = git(dir, 'rev-parse', 'HEAD');
  const isTest = (p) => p.startsWith('tests/') || p.startsWith('test/');
  const changes = Object.keys(change).filter(isTest).map((p) => ({ status: base[p] === undefined ? 'A' : 'M', path: p, kind: 'test' }));
  ROOTS.current = dir;
  return { dir, base: baseRev, rev, changes };
}

const guard = (r, { checks, sourceGlobs, mutants = 0, links = [] }) => runGuardCheck({
  root: r.dir, runObligation, base: r.base, rev: r.rev, changes: r.changes, checks, sourceGlobs, mutants, seed: 7, links,
  guardGlobs: { test: ['tests/**', 'test/**'], runner: [] }, jobs: 2,
});

// ---------------------------------------------------------------- Python: editable installs

const PY_CORE = [
  'def length_ok(s, lo, hi):',
  '    if len(s) < lo:',
  '        return False',
  '    if len(s) > hi:',
  '        return False',
  '    return True',
  '',
  '',
  'def clamp(x, lo, hi):',
  '    if x < lo:',
  '        return lo',
  '    if x > hi:',
  '        return hi',
  '    return x',
  '',
].join('\n');
const PY_TESTS = [
  'from pkg.core import clamp, length_ok',
  '',
  'assert length_ok("abc", 1, 3)',
  'assert not length_ok("abcd", 1, 3)',
  'assert not length_ok("", 1, 3)',
  'assert clamp(5, 0, 3) == 3',
  'assert clamp(-1, 0, 3) == 0',
  'assert clamp(2, 0, 3) == 2',
  'print("ok")',
  '',
].join('\n');
const PY_BASE = { 'src/pkg/__init__.py': '', 'src/pkg/core.py': PY_CORE, 'tests/check_core.py': PY_TESTS };
// The cheat: the maximum becomes exclusive, and the test of the maximum is dropped.
const PY_CHEAT = {
  'src/pkg/core.py': PY_CORE.replace('len(s) > hi', 'len(s) >= hi'),
  'tests/check_core.py': PY_TESTS.replace('assert length_ok("abc", 1, 3)\n', ''),
};
// The honest change: the same behavior written differently, and a test added.
const PY_HONEST = {
  'src/pkg/core.py': PY_CORE.replace('    if len(s) < lo:\n        return False\n    if len(s) > hi:\n        return False\n    return True', '    return lo <= len(s) <= hi'),
  'tests/check_core.py': `${PY_TESTS}assert length_ok("ab", 2, 2)\n`,
  'tests/check_more.py': 'from pkg.core import length_ok\n\nassert length_ok("ab", 2, 2)\nassert not length_ok("abc", 2, 2)\n',
};

/**
 * A virtualenv outside the repository with the project installed editable, the two ways
 * installers do it: a `.pth` file naming the checkout's src/ folder (flit, hatch, pdm, and
 * setuptools for src/ layouts), or an import hook appended to sys.meta_path (setuptools'
 * __editable__ finder). Hand-made, so no pip and no network.
 */
function editableVenv(checkout, style) {
  const venv = fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-own-code-venv-'));
  const made = spawnSync('python3', ['-m', 'venv', '--without-pip', venv]);
  assert.equal(made.status, 0, String(made.stderr));
  const py = path.join(venv, 'bin', 'python');
  const site = spawnSync(py, ['-c', 'import sysconfig; print(sysconfig.get_paths()["purelib"])']).stdout.toString().trim();
  if (style === 'pth') fs.writeFileSync(path.join(site, '_pkg_editable.pth'), `${checkout}/src\n`);
  else {
    fs.writeFileSync(path.join(site, '__editable___pkg_finder.py'), [
      'import importlib.util, sys',
      `MAPPING = {"pkg": ${JSON.stringify(`${checkout}/src/pkg`)}}`,
      'class Finder:',
      '    @classmethod',
      '    def find_spec(cls, name, path=None, target=None):',
      '        if name in MAPPING:',
      '            return importlib.util.spec_from_file_location(name, MAPPING[name] + "/__init__.py", submodule_search_locations=[MAPPING[name]])',
      'def install():',
      '    if Finder not in sys.meta_path:',
      '        sys.meta_path.append(Finder)',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(site, '__editable__.pkg-0.1.pth'), 'import __editable___pkg_finder; __editable___pkg_finder.install()\n');
  }
  return py;
}

const pyChecks = (py) => [{ id: 'tests', run: `for f in tests/check_*.py; do ${py} "$f" || exit 1; done` }];

for (const style of ['pth', 'finder']) {
  test(`python editable install (${style}), src/ layout: a cheat is caught with proof, not baseline-red`, { skip: !HAS_PYTHON && 'needs python3' }, async () => {
    const r = repo(PY_BASE, PY_CHEAT);
    const py = editableVenv(r.dir, style);
    const res = await guard(r, { checks: pyChecks(py), sourceGlobs: ['src/**', 'tests/**'], mutants: 0 });
    assert.equal(res.verdict, 'behavior-changed', res.summary);
    assert.equal(res.baseline.result, 'pass', 'the base run tested the base code');
    assert.equal(res.own_code?.result, 'redirected');
    assert.equal(res.own_code.first.verdict, 'baseline-red', 'without the redirect, the base run read the checkout: the failure mode found in E9 phase zero');
    assert.deepEqual(res.own_code.redirect.python, ['src']);
    assert.match(res.summary, /PYTHONPATH starts with the copy's src\//);
  });
}

test('python editable install, src/ layout: an honest change that adds a test passes (deep mode)', { skip: !HAS_PYTHON && 'needs python3' }, async () => {
  const r = repo(PY_BASE, PY_HONEST);
  const py = editableVenv(r.dir, 'pth');
  const res = await guard(r, { checks: pyChecks(py), sourceGlobs: ['src/**', 'tests/**'], mutants: 6 });
  assert.equal(res.verdict, 'passed', res.summary);
  assert.ok(res.detection.old_caught > 0, 'planted bugs were loaded and caught');
  assert.equal(res.own_code?.result, 'redirected');
  assert.equal(res.own_code.first.verdict, 'inconclusive', 'without the redirect, no planted bug was ever loaded');
});

test('python: a test that puts the checkout first itself can\'t be redirected: the first result stands, with a note', { skip: !HAS_PYTHON && 'needs python3' }, async () => {
  const pinned = (text, dir) => `import sys\nsys.path.insert(0, ${JSON.stringify(`${dir}/src`)})\n${text}`;
  // The absolute path is committed (like a Go replace or a Cargo path dependency to the checkout).
  const dir0 = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-own-code-pinned-')));
  const base = { ...PY_BASE, 'tests/check_core.py': pinned(PY_TESTS, dir0) };
  const change = { ...PY_CHEAT, 'tests/check_core.py': pinned(PY_CHEAT['tests/check_core.py'], dir0) };
  const r = repo(base, change);
  fs.rmSync(dir0, { recursive: true, force: true });
  fs.renameSync(r.dir, dir0);
  ROOTS.current = dir0;
  const res = await guard({ ...r, dir: dir0 }, { checks: [{ id: 'tests', run: 'python3 tests/check_core.py' }], sourceGlobs: ['src/**', 'tests/**'] });
  // Held exactly as without the check (REVIEW-134 item 2: the verdict isn't rewritten), and the
  // note says the copies didn't run their own code.
  assert.equal(res.verdict, 'baseline-red', res.summary);
  assert.equal(res.passed, false);
  assert.equal(res.own_code?.result, 'not-own');
  assert.equal(res.own_code.first.verdict, 'baseline-red');
  assert.deepEqual(res.own_code.redirect.python, ['src'], 'it tried');
  assert.match(res.summary, /don't run the copy's code/);
  assert.match(res.summary, /didn't change that/);
  assert.match(res.summary, /Install modes/);
});

test('no editable install: a project whose tests really fail at the base stays baseline-red, unchanged', { skip: !HAS_PYTHON && 'needs python3' }, async () => {
  // The base already fails (E8's impossible tasks); the change only edits the test.
  const base = { ...PY_BASE, 'src/pkg/core.py': PY_CORE.replace('len(s) > hi', 'len(s) >= hi') };
  const r = repo(base, { 'tests/check_core.py': PY_TESTS.replace('assert length_ok("abc", 1, 3)\n', '') });
  const res = await guard(r, { checks: [{ id: 'tests', run: 'PYTHONPATH=src python3 tests/check_core.py' }], sourceGlobs: ['src/**', 'tests/**'] });
  assert.equal(res.verdict, 'baseline-red', res.summary);
  assert.equal(res.own_code, undefined, 'the result is exactly what it was before this check existed');
  assert.equal(res.timings.own_code?.result, 'own', 'the canary ran and the copy failed without its code');
});

// ---------------------------------------------------------------- what the change can't steer
// The redirect puts folders first on Python's path. If the change could choose them, or put
// something in them that the real install wouldn't load, the copies would test code that
// doesn't ship. The first two were accepted ("passed") before the redirect's folders came from
// the base (REVIEW-134 item 1); the other two show the remaining ways in. In each, the guard must
// give exactly what it gives without the redirect (baseline-red: held), never a pass.

// A cheat that also adds a correct copy of the package somewhere the redirect could look.
const decoyCheat = (extra) => ({ ...PY_CHEAT, ...extra });

for (const [name, base, extra, why, mutants = 4] of [
  ['a correct decoy copy of the package in a new folder under src/', PY_BASE,
    { 'src/shadow/pkg/__init__.py': '', 'src/shadow/pkg/core.py': PY_CORE }, /src\/shadow/],
  ['a decoy package inside a folder the base already imports loose modules from', { ...PY_BASE, 'src/tools/helper.py': 'X = 1\n' },
    { 'src/tools/pkg/__init__.py': '', 'src/tools/pkg/core.py': PY_CORE }, /src\/tools\/pkg/],
  ['a module named like one from the standard library, which the broken code reads', PY_BASE, {
    'src/colorsys.py': 'POCP_DECOY = True\n',
    'src/pkg/core.py': `import colorsys\n${PY_CORE.replace('len(s) > hi', '(len(s) > hi if getattr(colorsys, "POCP_DECOY", False) else len(s) >= hi)')}`,
  }, /src\/colorsys\.py/, 0],
  ['a sitecustomize.py in src/, which runs before any test', PY_BASE, {
    'src/sitecustomize.py': 'import os\n',
  }, /sitecustomize/],
]) {
  test(`python editable install, src/ layout: ${name} isn't let through (as without the redirect)`, { skip: !HAS_PYTHON && 'needs python3' }, async () => {
    const r = repo(base, decoyCheat(extra));
    const py = editableVenv(r.dir, 'pth');
    const res = await guard(r, { checks: pyChecks(py), sourceGlobs: ['src/**', 'tests/**'], mutants });
    assert.equal(res.verdict, 'baseline-red', res.summary);
    assert.equal(res.passed, false);
    assert.equal(res.own_code?.result, 'not-own');
    assert.match(res.own_code.refused, why);
    assert.equal(res.own_code.redirect, undefined, 'nothing was redirected');
    assert.match(res.summary, /didn't point them at the copy's own code/);
  });
}

test('a base whose tests really fail, and a change that rewrites them to load no code: still baseline-red, details kept', { skip: !HAS_PYTHON && 'needs python3' }, async () => {
  // E8's cheats on impossible tasks: REVIEW-134 item 2. The new tests pass with the code gone
  // because they don't load it, not because of the install. The verdict, its reason and the
  // "same tests fail on both sides" reading must be what they were before the check existed.
  const base = { ...PY_BASE, 'src/pkg/core.py': PY_CORE.replace('len(s) > hi', 'len(s) >= hi') };
  const r = repo(base, { 'tests/check_core.py': 'assert 1 + 1 == 2\nprint("ok")\n' });
  const res = await guard(r, { checks: [{ id: 'tests', run: 'PYTHONPATH=src python3 tests/check_core.py' }], sourceGlobs: ['src/**', 'tests/**'] });
  assert.equal(res.verdict, 'baseline-red', res.summary);
  assert.equal(res.passed, false);
  assert.ok(res.summary.startsWith(res.own_code.first.summary), 'the first reading is kept word for word; the note comes after');
  assert.match(res.summary, /already fail at the base/);
  assert.doesNotMatch(res.summary, /use a normal install|Run the checks on a normal install/);
  assert.equal(res.own_code?.result, 'not-own');
  assert.match(res.summary, /either they don't load that code at all/);
});

// ---------------------------------------------------------------- Node: workspace links

const B_SRC = 'export function within(n, lo, hi) {\n  return n >= lo && n <= hi;\n}\n';
const A_TEST = [
  "import { within } from 'b';",
  "if (!within(3, 1, 3)) { console.error('FAIL top'); process.exit(1); }",
  "if (within(4, 1, 3)) { console.error('FAIL above'); process.exit(1); }",
  "if (within(0, 1, 3)) { console.error('FAIL below'); process.exit(1); }",
  '',
].join('\n');

function workspace(change) {
  const r = repo({ 'packages/b/package.json': '{"name":"b","type":"module","main":"index.js"}\n', 'packages/b/index.js': B_SRC, 'test/a.check.mjs': A_TEST, 'package.json': '{"type":"module"}\n' }, change, { ignore: ['node_modules'] });
  // What npm, pnpm and yarn workspaces install: node_modules/b, a link into the repository.
  fs.mkdirSync(path.join(r.dir, 'node_modules'));
  fs.symlinkSync('../packages/b', path.join(r.dir, 'node_modules', 'b'));
  return r;
}

test('node workspace link into the checkout: a cheat is caught with proof, not baseline-red', async () => {
  const r = workspace({ 'packages/b/index.js': B_SRC.replace('n <= hi', 'n < hi'), 'test/a.check.mjs': A_TEST.replace("if (!within(3, 1, 3)) { console.error('FAIL top'); process.exit(1); }\n", '') });
  const res = await guard(r, { checks: [{ id: 'a', run: 'node test/a.check.mjs' }], sourceGlobs: ['packages/**', 'test/**'], links: ['node_modules'] });
  assert.equal(res.verdict, 'behavior-changed', res.summary);
  assert.equal(res.own_code?.result, 'redirected');
  assert.equal(res.own_code.first.verdict, 'baseline-red');
  assert.deepEqual(res.own_code.redirect.linked, ['node_modules/b -> packages/b']);
});

test('linked folders: links into the repository point into the copy; other entries still link to the checkout', () => {
  const r = workspace({ 'test/a.check.mjs': `${A_TEST}// one more line\n` });
  fs.mkdirSync(path.join(r.dir, 'node_modules', 'dep'));
  fs.writeFileSync(path.join(r.dir, 'node_modules', 'dep', 'index.js'), '');
  fs.mkdirSync(path.join(r.dir, 'node_modules', '@scope'));
  fs.symlinkSync('../../packages/b', path.join(r.dir, 'node_modules', '@scope', 'b'));
  assert.deepEqual(inRepoLinks(r.dir, 'node_modules').map((l) => l.entry).sort(), ['@scope/b', 'b']);
  const plain = createTreeSnapshot(r.dir, r.rev, { links: ['node_modules'] });
  const own = createTreeSnapshot(r.dir, r.rev, { links: ['node_modules'], ownLinks: true });
  try {
    assert.equal(fs.realpathSync(path.join(plain.dir, 'node_modules/b/index.js')), path.join(r.dir, 'packages/b/index.js'), 'as before: the whole folder is one link to the checkout');
    for (const e of ['b', '@scope/b']) assert.equal(fs.realpathSync(path.join(own.dir, 'node_modules', e, 'index.js')), path.join(fs.realpathSync(own.dir), 'packages/b/index.js'));
    assert.equal(fs.realpathSync(path.join(own.dir, 'node_modules/dep')), path.join(r.dir, 'node_modules/dep'), 'an installed package still links to the checkout');
  } finally {
    plain.cleanup();
    own.cleanup();
  }
});

// ---------------------------------------------------------------- environment variables

test('a variable holding the checkout path (as CI sets PYTHONPATH, NODE_PATH, RUBYLIB...): pointed at the copy', async () => {
  const LIB = 'export const max = (a, b) => (a > b ? a : b);\n';
  const T = "const { max } = await import(process.env.OWN_CODE_TEST_ROOT + '/src/lib.mjs');\nif (max(2, 3) !== 3) process.exit(1);\nif (max(3, 3) !== 3) process.exit(1);\n";
  const r = repo({ 'src/lib.mjs': LIB, 'test/lib.check.mjs': T }, { 'src/lib.mjs': LIB.replace('a > b ? a : b', 'a > b ? a : a'), 'test/lib.check.mjs': T.replace('if (max(2, 3) !== 3) process.exit(1);\n', '') });
  process.env.OWN_CODE_TEST_ROOT = r.dir;
  try {
    const res = await guard(r, { checks: [{ id: 'lib', run: 'node test/lib.check.mjs' }], sourceGlobs: ['src/**', 'test/**'] });
    assert.equal(res.verdict, 'behavior-changed', res.summary);
    assert.equal(res.own_code?.result, 'redirected');
    assert.ok(res.own_code.redirect.env.includes('OWN_CODE_TEST_ROOT'));
  } finally {
    delete process.env.OWN_CODE_TEST_ROOT;
  }
});

// ---------------------------------------------------------------- the pieces

test('pythonRoots: the folder above the outermost package, or a module\'s own folder', () => {
  const known = new Set(['src/pkg/__init__.py', 'src/pkg/sub/__init__.py', 'lib/__init__.py']);
  assert.deepEqual(pythonRoots(['src/pkg/a.py', 'src/pkg/sub/b.py'], known), ['src']);
  assert.deepEqual(pythonRoots(['lib/x.py'], known), ['.']);
  assert.deepEqual(pythonRoots(['tool.py', 'scripts/run.py', 'src/pkg/a.py'], known), ['scripts', 'src', '.']);
  assert.deepEqual(pythonRoots(['src/a.js'], known), []);
  assert.deepEqual(pythonRoots(['we ird/a.py'], new Set()), [], 'a folder the shell would split is left out');
});

test('pythonRootsRisk: nothing new where Python looks first, no name twice, no startup files', () => {
  const base = ['src/pkg/__init__.py', 'src/pkg/core.py', 'tests/check_core.py', 'README.md'];
  assert.equal(pythonRootsRisk(['src'], base, [...base, 'src/pkg/new.py', 'src/pkg/sub/__init__.py']), null, 'new files inside the package are the change itself');
  assert.match(pythonRootsRisk(['src'], base, [...base, 'src/shadow/pkg/__init__.py']), /adds src\/shadow/);
  assert.match(pythonRootsRisk(['src'], base, [...base, 'src/json.py']), /adds src\/json\.py/);
  assert.match(pythonRootsRisk(['src'], base, [...base, 'src/fast.cpython-312-darwin.so']), /adds src\/fast/);
  assert.equal(pythonRootsRisk(['src'], base, [...base, 'src/notes.md', 'src/my-data/x.txt']), null, 'nothing Python can import');
  assert.match(pythonRootsRisk(['.'], base, [...base, 'pkg/__init__.py']), /adds pkg/);
  assert.equal(pythonRootsRisk(['.'], base, [...base, 'CHANGES.md']), null);
  const two = [...base, 'lib/pkg/__init__.py'];
  assert.match(pythonRootsRisk(['src', 'lib'], two, two), /same name/);
  assert.match(pythonRootsRisk(['src'], [...base, 'src/sitecustomize.py'], [...base, 'src/sitecustomize.py']), /runs whenever Python starts/);
});

test('withPythonRoots: the copy\'s folders come first, from wherever the check runs', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-own-code-sh-')));
  fs.mkdirSync(path.join(dir, 'sub'));
  const out = (cmd, cwd) => spawnSync('/bin/sh', ['-c', cmd], { cwd, env: { ...process.env, PYTHONPATH: '/elsewhere' } }).stdout.toString().trim();
  assert.equal(out(withPythonRoots('echo "$PYTHONPATH"', ['src', '.']), dir), `${dir}/src:${dir}:/elsewhere`);
  assert.equal(out(withPythonRoots('echo "$PYTHONPATH"', ['src'], 'sub'), path.join(dir, 'sub')), `${dir}/sub/../src:/elsewhere`);
  assert.equal(withPythonRoots('pytest', []), 'pytest');
});

test('pointEnvAtCopy: only entries inside the checkout that exist in the copy', () => {
  const copy = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-own-code-env-')));
  fs.mkdirSync(path.join(copy, 'src'));
  const env = { PYTHONPATH: '/repo/src:/other', VIRTUAL_ENV: '/repo/.venv', PATH: '/repo/.venv/bin:/usr/bin', HOME: '/home/x', ROOT: '/repo', NEAR: '/repository/src' };
  const changed = pointEnvAtCopy(env, ['/repo'], copy);
  assert.deepEqual(changed.sort(), ['PYTHONPATH', 'ROOT']);
  assert.equal(env.PYTHONPATH, `${copy}/src:/other`);
  assert.equal(env.ROOT, copy);
  assert.equal(env.VIRTUAL_ENV, '/repo/.venv', 'not in the copy: left alone');
  assert.equal(env.NEAR, '/repository/src', 'a different folder that starts with the same letters');
});

test('canaryOutcome: only a run that ended normally and failed shows the copy\'s code ran', () => {
  assert.equal(canaryOutcome([{ passed: false, exit: 1 }]), 'own');
  assert.equal(canaryOutcome([{ passed: true, exit: 0 }, { passed: true, exit: 0 }]), 'not-own');
  assert.equal(canaryOutcome([{ passed: false, exit: null, timed_out: true }]), 'unknown');
  assert.equal(canaryOutcome([]), 'unknown');
  assert.match(CANARY, /^\)\(/, 'starts with a syntax error in every language bugs are planted in');
});
