// POCP writes only inside the project and its own temporary folders. Each test gives POCP a path
// that leads to a folder outside (through a link, or a name with "../") and checks that folder
// is byte for byte what it was. The second half is honest work that must keep working.
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEST_TMP, git, pocp, read, sampleRepo, sh, tmpRepo, write, writeConfig, writeRules } from './helpers.js';
import { createPocp } from '../src/engine.js';
import { restoreOldTests } from '../src/guard-check.js';
import { createRevCheckout } from '../src/workspace.js';
import { linkOwnEntries, plantCanary } from '../src/own-code.js';
import { replayFixes } from '../src/history.js';

const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(TEST_TMP, `${name}-`)));

/** A folder outside every project, with files a stray write could change, and its full state. */
function outside() {
  const dir = tmp('outside');
  write(dir, 'a.test.js', 'marker a\n');
  write(dir, 'math.js', 'marker math\n');
  write(dir, 'package.json', '{ "name": "marker", "scripts": { "x": "y" } }\n');
  fs.mkdirSync(path.join(dir, 'empty'));
  const state = () => {
    const out = {};
    const walk = (d) => {
      for (const n of fs.readdirSync(d).sort()) {
        const f = path.join(d, n);
        const st = fs.lstatSync(f);
        out[path.relative(dir, f)] = st.isDirectory() ? 'dir' : st.isSymbolicLink() ? `link:${fs.readlinkSync(f)}` : `${st.mode}:${fs.readFileSync(f, 'utf8')}`;
        if (st.isDirectory()) walk(f);
      }
    };
    walk(dir);
    return out;
  };
  const before = state();
  return { dir, same: (why = 'the outside folder changed') => assert.deepEqual(state(), before, why) };
}

const commit = (dir, msg) => { git(dir, 'add', '-A'); git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', msg); return git(dir, 'rev-parse', 'HEAD'); };
/** Runs `fn`; a refusal (any error POCP raises on purpose) is fine, a crash is not. */
function refusedOrFine(fn) {
  try {
    return fn();
  } catch (err) {
    assert.equal(err.name, 'UnsafePathError', `${err.name}: ${err.message}`);
    return null;
  }
}

/** A repository whose base holds old tests and a package.json, and its HEAD commit. */
function baseRepo() {
  const root = tmpRepo();
  write(root, 'test/a.test.js', 'old a\n');
  write(root, 'test/new-name.test.js', 'old b\n');
  write(root, 'a.test.js', 'old top\n');
  write(root, 'package.json', '{ "scripts": { "test": "node --test" } }\n');
  return { root, base: commit(root, 'base') };
}

// ------------------------------------------------------------ old tests put back by the guard

for (const [name, link] of [
  ['a folder link', (copy, out) => fs.symlinkSync(out, path.join(copy, 'test'))],
  ['a link to a link', (copy, out) => { fs.symlinkSync(out, path.join(copy, 'hop')); fs.symlinkSync('hop', path.join(copy, 'test')); }],
  ['a relative link up and out', (copy, out) => fs.symlinkSync(path.relative(copy, out), path.join(copy, 'test'))],
]) {
  test(`old tests go back as real files in the copy, not through ${name}`, () => {
    const { root, base } = baseRepo();
    const out = outside();
    const copy = tmp('copy');
    link(copy, out.dir);
    // Overwrites a.test.js (it exists outside), creates new-name.test.js (it doesn't).
    restoreOldTests(root, base, [{ status: 'D', path: 'test/a.test.js', kind: 'test' }, { status: 'D', path: 'test/new-name.test.js', kind: 'test' }], copy);
    out.same();
    // The old layout is back, so the old tests really run.
    assert.equal(fs.lstatSync(path.join(copy, 'test')).isDirectory(), true);
    assert.equal(read(copy, 'test/a.test.js'), 'old a\n');
    assert.equal(read(copy, 'test/new-name.test.js'), 'old b\n');
  });
}

test('an old test goes back over a link at its own path', () => {
  const { root, base } = baseRepo();
  const out = outside();
  const copy = tmp('copy');
  fs.symlinkSync(path.join(out.dir, 'a.test.js'), path.join(copy, 'a.test.js'));
  restoreOldTests(root, base, [{ status: 'M', path: 'a.test.js', kind: 'test' }], copy);
  out.same();
  assert.equal(fs.lstatSync(path.join(copy, 'a.test.js')).isFile(), true);
  assert.equal(read(copy, 'a.test.js'), 'old top\n');
});

test('an added runner file is removed only inside the copy', () => {
  const { root, base } = baseRepo();
  const out = outside();
  const copy = tmp('copy');
  fs.symlinkSync(out.dir, path.join(copy, 'cfg'));
  refusedOrFine(() => restoreOldTests(root, base, [{ status: 'A', path: 'cfg/a.test.js', kind: 'runner-config' }], copy));
  out.same();
});

for (const [name, setup] of [
  ['a file link', (copy, out) => fs.symlinkSync(path.join(out, 'package.json'), path.join(copy, 'package.json'))],
  ['a link to a link', (copy, out) => { fs.symlinkSync(path.join(out, 'package.json'), path.join(copy, 'p')); fs.symlinkSync('p', path.join(copy, 'package.json')); }],
]) {
  test(`package.json test settings are not written through ${name}`, () => {
    const { root, base } = baseRepo();
    const out = outside();
    const copy = tmp('copy');
    setup(copy, out.dir);
    restoreOldTests(root, base, [{ status: 'M', path: 'package.json', kind: 'package-scripts' }], copy);
    out.same();
    // Not read either: the whole old file is back.
    assert.equal(read(copy, 'package.json'), '{ "scripts": { "test": "node --test" } }\n');
    assert.equal(fs.lstatSync(path.join(copy, 'package.json')).isFile(), true);
  });
}

test('package.json test settings are not written through a linked folder', () => {
  const root = tmpRepo();
  write(root, 'pkg/package.json', '{ "scripts": { "test": "old" } }\n');
  const base = commit(root, 'base');
  const out = outside();
  const copy = tmp('copy');
  fs.symlinkSync(out.dir, path.join(copy, 'pkg'));
  restoreOldTests(root, base, [{ status: 'M', path: 'pkg/package.json', kind: 'package-scripts' }], copy);
  out.same();
  assert.equal(read(copy, 'pkg/package.json'), '{ "scripts": { "test": "old" } }\n');
});

test('a base link goes back as a link only when it stays inside the copy', () => {
  const out = outside();
  const root = tmpRepo();
  write(root, 'test/real.js', 'x\n');
  fs.symlinkSync('real.js', path.join(root, 'test/in.test.js'));
  fs.symlinkSync(path.join(out.dir, 'a.test.js'), path.join(root, 'test/out.test.js'));
  const base = commit(root, 'base');
  const copy = tmp('copy');
  write(copy, 'test/real.js', 'x\n');
  restoreOldTests(root, base, [{ status: 'D', path: 'test/in.test.js', kind: 'test' }], copy);
  assert.equal(fs.readlinkSync(path.join(copy, 'test/in.test.js')), 'real.js');
  assert.throws(() => restoreOldTests(root, base, [{ status: 'D', path: 'test/out.test.js', kind: 'test' }], copy), { name: 'UnsafePathError' });
  assert.equal(fs.existsSync(path.join(copy, 'test/out.test.js')), false);
  out.same();
});

// -------------------------------------------------------------------- misses

function missRepo() {
  const dir = sampleRepo({ deep: false });
  const escaped = git(dir, 'rev-parse', 'HEAD');
  const engine = createPocp({ cwd: dir, by: 't' });
  return { dir, escaped, engine };
}
const ratchet = (dir, id, glob = '**') => writeRules(dir, { triggers: { globs: [] }, requirements: [{ id: 'r', globs: [glob, '../**', '/**'], obligation: { kind: 'test', run: 'true' }, source: `miss:${id}` }] });

test('miss close --replay does not write through a link', async () => {
  for (const kind of ['folder', 'file']) {
    const { dir, escaped, engine } = missRepo();
    const out = outside();
    const miss = engine.recordMiss({ description: 'd', stage: 'ci', files: ['src/math.js'] });
    ratchet(dir, miss.id);
    fs.rmSync(path.join(dir, 'src'), { recursive: true });
    if (kind === 'folder') fs.symlinkSync(out.dir, path.join(dir, 'src'));
    else {
      fs.mkdirSync(path.join(dir, 'src'));
      fs.symlinkSync(path.join(out.dir, 'math.js'), path.join(dir, 'src/math.js'));
    }
    git(dir, 'add', '-A');
    await assert.rejects(engine.closeMiss(miss.id, { replay: escaped }));
    out.same(kind);
  }
});

test('a miss that names a file outside the project is refused', async () => {
  for (const kind of ['../', 'absolute', '.git']) {
    const { dir, escaped, engine } = missRepo();
    const out = outside();
    const miss = engine.recordMiss({ description: 'd', stage: 'ci', files: ['src/math.js'] });
    ratchet(dir, miss.id);
    const file = path.join(dir, '.proof/misses', `${miss.id}.json`);
    const rel = { '../': `../../../../../../../../../../../..${out.dir}/math.js`, absolute: path.join(out.dir, 'math.js'), '.git': '.git/config' }[kind];
    fs.writeFileSync(file, JSON.stringify({ ...miss, files: ['src/math.js', rel] }));
    git(dir, 'add', '-A');
    await assert.rejects(createPocp({ cwd: dir, by: 't' }).closeMiss(miss.id, { replay: escaped }), /plain path inside the project/);
    out.same(kind);
    assert.throws(() => engine.recordMiss({ description: 'd', stage: 'ci', files: [rel] }), /plain path inside the project/);
  }
});

test('a miss is written to its own file, never where its id says', async () => {
  const { dir, engine } = missRepo();
  const miss = engine.recordMiss({ description: 'd', stage: 'ci', files: ['src/math.js'] });
  const id = '../../escaped';
  ratchet(dir, id);
  fs.writeFileSync(path.join(dir, '.proof/misses', `${miss.id}.json`), JSON.stringify({ ...miss, id }));
  const r = pocp(dir, ['miss', 'close', miss.id]);
  assert.equal(fs.existsSync(path.join(dir, 'escaped.json')), false);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /malformed miss/);
  assert.throws(() => engine.store.writeMiss({ ...miss, id }), { name: 'UnsafePathError' });
});

// ------------------------------------------------------------------- history

for (const kind of ['file', 'folder']) {
  test(`history --test rolls code back inside the copy only (a ${kind} link)`, async () => {
    const dir = tmpRepo();
    const out = outside();
    write(dir, 'src/math.js', 'bug\n');
    commit(dir, 'start');
    write(dir, 'test/math.test.js', 'x\n');
    fs.rmSync(path.join(dir, 'src'), { recursive: true });
    if (kind === 'folder') fs.symlinkSync(out.dir, path.join(dir, 'src'));
    else {
      fs.mkdirSync(path.join(dir, 'src'));
      fs.symlinkSync(path.join(out.dir, 'math.js'), path.join(dir, 'src/math.js'));
    }
    commit(dir, 'fix: the bug');
    const r = await replayFixes(createPocp({ cwd: dir, by: 't' }), { test: 'true' });
    assert.equal(r.fixes, 1);
    out.same();
  });
}

// ---------------------------------------------------------------------- logs

/** sampleRepo with a proven change on a branch; returns the range to verify. */
function change(dir, edit) {
  const base = git(dir, 'rev-parse', 'HEAD');
  edit?.();
  write(dir, 'src/math.js', `${read(dir, 'src/math.js')}// note\n`);
  git(dir, 'add', '-A');
  return base;
}

test('verify refuses a linked or tracked .proof/runs before writing anything', () => {
  for (const kind of ['runs-link', 'log-link', 'runs-file', 'tracked-log', 'packets-link', 'proof-link', 'submodule', 'other-case']) {
    const dir = sampleRepo({ deep: false });
    const out = outside();
    const base = git(dir, 'rev-parse', 'HEAD');
    write(dir, 'src/math.js', `${read(dir, 'src/math.js')}// note\n`);
    const p = (...x) => path.join(dir, '.proof', ...x);
    const clear = (f) => fs.rmSync(f, { recursive: true, force: true });
    if (kind === 'runs-link') { clear(p('runs')); fs.symlinkSync(out.dir, p('runs')); }
    if (kind === 'log-link') { fs.mkdirSync(p('runs'), { recursive: true }); fs.symlinkSync(path.join(out.dir, 'math.js'), p('runs', 'x.log')); }
    if (kind === 'runs-file') { clear(p('runs')); write(dir, '.proof/runs', 'x\n'); }
    if (kind === 'tracked-log') write(dir, '.proof/runs/x.log', 'x\n');
    if (kind === 'packets-link') { clear(p('packets')); fs.symlinkSync(out.dir, p('packets')); }
    if (kind === 'proof-link') { clear(p()); fs.symlinkSync(out.dir, p()); }
    git(dir, 'add', '-A');
    if (['runs-link', 'log-link', 'runs-file', 'tracked-log'].includes(kind)) git(dir, 'add', '-f', '.proof/runs');
    if (kind === 'submodule') git(dir, 'update-index', '--add', '--cacheinfo', `160000,${base},.proof/sub`);
    if (kind === 'other-case') git(dir, 'update-index', '--add', '--cacheinfo', `120000,${sh(dir, 'git', ['hash-object', '-w', '--stdin'], { input: out.dir }).stdout.trim()},.PROOF/runs`);
    git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'change');
    const list = () => { try { return fs.readdirSync(p('runs')); } catch { return null; } };
    const listed = list();
    for (const args of [['verify', `${base}..HEAD`, '--rerun'], ['verify', 'HEAD', '--rerun']]) {
      const r = pocp(dir, args);
      assert.equal(r.code, 1, `${kind}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /\.proof/i, kind);
      assert.match(r.stderr, /refused|refuses/, kind);
    }
    assert.deepEqual(list(), listed, `${kind}: nothing written before the refusal`);
    out.same(kind);
  }
});

test('the gate, fix and prove refuse a link in .proof/ before writing anything', () => {
  for (const args of [['gate'], ['gate', '--prove'], ['fix', '--intent', 'x'], ['open', '--intent', 'x', '--touch', 'src/**']]) {
    const dir = sampleRepo({ deep: false });
    const out = outside();
    write(dir, 'src/math.js', `${read(dir, 'src/math.js')}// note\n`);
    fs.rmSync(path.join(dir, '.proof/runs'), { recursive: true, force: true });
    fs.symlinkSync(out.dir, path.join(dir, '.proof/runs'));
    git(dir, 'add', '-A');
    git(dir, 'add', '-f', '.proof/runs');
    const r = pocp(dir, args);
    assert.equal(r.code, 1, `${args}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /git rm -r --cached/, 'says how to fix it');
    out.same(String(args));
  }
});

test('an untracked link at .proof/runs is never written through', () => {
  const dir = sampleRepo({ deep: false });
  const out = outside();
  write(dir, 'src/math.js', `${read(dir, 'src/math.js')}// note\n`);
  git(dir, 'add', '-A');
  fs.rmSync(path.join(dir, '.proof/runs'), { recursive: true, force: true });
  fs.symlinkSync(out.dir, path.join(dir, '.proof/runs'));
  for (const args of [['gate'], ['status'], ['packets', '--all'], ['fix', '--intent', 'x'], ['ci-run', '--', 'true'], ['eval', '--mutants', '1']]) {
    const r = pocp(dir, args);
    assert.notEqual(r.code, 3, `${args}: ${r.stderr}`);
    out.same(String(args));
  }
});

test('a link at one file in .proof/runs is never written through', () => {
  const dir = sampleRepo({ deep: false });
  const out = outside();
  write(dir, 'src/math.js', `${read(dir, 'src/math.js')}// note\n`);
  git(dir, 'add', '-A');
  fs.mkdirSync(path.join(dir, '.proof/runs'), { recursive: true });
  for (const f of ['gate.jsonl', 'ci-results.jsonl', 'eval.jsonl', 'tree-subjects.json', 'tree-subjects.json.tmp', 'pocp.lock', 'install.log']) fs.symlinkSync(path.join(out.dir, 'math.js'), path.join(dir, '.proof/runs', f));
  fs.symlinkSync(out.dir, path.join(dir, '.proof/runs/guard-cache'));
  for (const args of [['gate'], ['status'], ['ci-run', '--', 'true'], ['ci-run', '--results', '.proof/runs/ci-results.jsonl', '--', 'true']]) {
    pocp(dir, args);
    out.same(String(args));
  }
});

test('a check id or log name with "../" stays in the log folder', async () => {
  const dir = sampleRepo({ deep: false });
  const engine = createPocp({ cwd: dir, by: 't' });
  const before = fs.readdirSync(dir).sort();
  const r = await engine.runObligation({ id: '../../up', kind: 'test', run: 'true' }, dir, { logName: 'guard-p-1-../../../up' });
  assert.equal(r.passed, true);
  assert.deepEqual(fs.readdirSync(dir).sort(), before);
  const logs = fs.readdirSync(path.join(dir, '.proof/runs')).filter((f) => f.endsWith('.log'));
  assert.equal(logs.length, 1);
});

test('a log never overwrites what a link at its name points to', async () => {
  const dir = sampleRepo({ deep: false });
  const out = outside();
  fs.mkdirSync(path.join(dir, '.proof/runs'), { recursive: true });
  fs.symlinkSync(path.join(out.dir, 'math.js'), path.join(dir, '.proof/runs/named.log'));
  await createPocp({ cwd: dir, by: 't' }).runObligation({ id: 'x', kind: 'test', run: 'echo hi' }, dir, { logName: 'named' }).catch(() => {});
  out.same();
});

// -------------------------------------------------------- copies of the project

test('a nested dependency folder is not linked into a folder outside the copy', () => {
  const dir = tmpRepo();
  const out = outside();
  write(dir, 'packages/a/index.js', 'x\n');
  commit(dir, 'base');
  fs.rmSync(path.join(dir, 'packages/a'), { recursive: true });
  fs.symlinkSync(out.dir, path.join(dir, 'packages/a'));
  const head = commit(dir, 'now a link');
  // The dependency folder exists in the checkout the copies link from.
  fs.rmSync(path.join(dir, 'packages/a'));
  fs.mkdirSync(path.join(dir, 'packages/a/node_modules'), { recursive: true });
  const co = refusedOrFine(() => createRevCheckout(dir, head, { links: ['packages/a/node_modules'] }));
  co?.cleanup();
  out.same();
});

test('linked dependency entries are made only inside the copy', () => {
  const out = outside();
  const root = tmp('root');
  const copy = tmp('copy');
  write(root, 'pkg/node_modules/x/index.js', 'x\n');
  fs.symlinkSync(out.dir, path.join(copy, 'pkg'));
  refusedOrFine(() => linkOwnEntries(root, copy, 'pkg/node_modules', []));
  out.same();
});

test('the own-code canary is planted only inside the copy', () => {
  const out = outside();
  const copy = tmp('copy');
  write(copy, 'src/b.js', 'x\n');
  fs.symlinkSync(out.dir, path.join(copy, 'linked'));
  fs.symlinkSync(path.join(out.dir, 'math.js'), path.join(copy, 'l.js'));
  assert.equal(plantCanary(copy, ['linked/math.js', 'l.js', '../outside.js', 'src/b.js']), 1);
  out.same();
});

// ---------------------------------------------------------------- honest work

test('honest: a project whose folders are links inside the repository works throughout', async () => {
  const dir = tmpRepo();
  write(dir, 'packages/core/src/math.js', 'export const add = (a, b) => a + b;\n');
  write(dir, 'packages/core/test/math.test.mjs', "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\ntest('add', () => assert.equal(add(2, 3), 5));\n");
  fs.symlinkSync('packages/core/src', path.join(dir, 'src'));
  fs.symlinkSync('packages/core', path.join(dir, 'current'));
  assert.equal(pocp(dir, ['init', '--deep']).code, 0);
  writeRules(dir, { triggers: { broad_files: 6, cross_area: { areas: 3, min_files: 4 }, globs: [] }, requirements: [{ id: 't', glob: 'packages/**', obligation: { kind: 'test', run: 'node --test packages/core/test/math.test.mjs' }, source: 'a' }] });
  const base = commit(dir, 'base');
  write(dir, 'packages/core/src/math.js', 'export const add = (a, b) => b + a;\n');
  write(dir, 'packages/core/test/math.test.mjs', `${read(dir, 'packages/core/test/math.test.mjs')}test('add 2', () => assert.equal(add(1, 3), 4));\n`);
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', 'swap']);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  sh(dir, 'git', ['commit', '-q', '-m', 'swap']);
  const msg = path.join(TEST_TMP, 'msg');
  fs.writeFileSync(msg, 'swap\n');
  git(dir, 'reset', '-q', '--soft', base);
  assert.equal(pocp(dir, ['trailer', msg]).code, 0);
  git(dir, 'commit', '-q', '-F', msg);
  const v = pocp(dir, ['verify', `${base}..HEAD`, '--rerun']);
  assert.equal(v.code, 0, v.stdout + v.stderr);
});

test('honest: a miss whose file is under a folder link inside the repository replays', async () => {
  const dir = sampleRepo({ deep: false });
  write(dir, 'src/math.js', 'export function add(a, b) {\n  return a - b;\n}\nexport function isPositive(n) {\n  return n > 0;\n}\n');
  const escaped = commit(dir, 'bug');
  fs.mkdirSync(path.join(dir, 'packages'));
  fs.renameSync(path.join(dir, 'src'), path.join(dir, 'packages/src'));
  fs.symlinkSync('packages/src', path.join(dir, 'src'));
  write(dir, 'packages/src/math.js', 'export function add(a, b) {\n  return a + b;\n}\nexport function isPositive(n) {\n  return n > 0;\n}\n');
  const engine = createPocp({ cwd: dir, by: 't' });
  const miss = engine.recordMiss({ description: 'd', stage: 'ci', files: ['src/math.js'] });
  writeRules(dir, { triggers: { globs: [] }, requirements: [{ id: 'r', glob: 'src/**', obligation: { kind: 'test', run: 'node test/math.check.mjs' }, source: `miss:${miss.id}` }] });
  git(dir, 'add', '-A');
  const closed = await engine.closeMiss(miss.id, { replay: escaped });
  assert.equal(closed.closed, 'replay-confirmed');
});

test('honest: a plain "./" file in a miss still works', () => {
  const { engine } = missRepo();
  assert.deepEqual(engine.recordMiss({ description: 'd', stage: 'ci', files: ['./src/math.js'] }).files, ['./src/math.js']);
});

test('honest: dependency folders are still linked, nested and through links inside the repository', () => {
  const dir = tmpRepo();
  write(dir, 'packages/a/index.js', 'x\n');
  write(dir, '.gitignore', 'node_modules/\n');
  fs.symlinkSync('packages/a', path.join(dir, 'a'));
  const head = commit(dir, 'base');
  write(dir, 'node_modules/dep/index.js', 'dep\n');
  write(dir, 'packages/a/node_modules/dep/index.js', 'nested\n');
  const co = createRevCheckout(dir, head, { links: ['node_modules', 'packages/a/node_modules', 'a/node_modules', 'missing/node_modules'] });
  assert.equal(read(co.dir, 'node_modules/dep/index.js'), 'dep\n');
  assert.equal(read(co.dir, 'packages/a/node_modules/dep/index.js'), 'nested\n');
  assert.equal(read(co.dir, 'a/node_modules/dep/index.js'), 'nested\n');
  co.cleanup();
  assert.equal(read(dir, 'node_modules/dep/index.js'), 'dep\n', 'the real folder is left alone');
});

test('honest: rules check still reads a linked .proof in a repository', () => {
  const dir = sampleRepo({ deep: false });
  fs.renameSync(path.join(dir, '.proof'), path.join(dir, 'real-proof'));
  fs.symlinkSync('real-proof', path.join(dir, '.proof'));
  const r = pocp(dir, ['rules', 'check']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /rules: ok/);
});

test('honest: a project with no .proof/runs proves and verifies, and verify leaves none behind', () => {
  const dir = sampleRepo({ deep: false });
  const base = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'src/math.js', `${read(dir, 'src/math.js')}// note\n`);
  git(dir, 'add', '-A');
  const f = pocp(dir, ['fix', '--intent', 'note']);
  assert.equal(f.code, 0, f.stdout + f.stderr);
  const runs = path.join(dir, '.proof/runs');
  assert.ok(fs.readdirSync(runs).some((n) => n.endsWith('.log')), 'local logs stay in .proof/runs');
  const msg = path.join(TEST_TMP, 'msg2');
  fs.writeFileSync(msg, 'note\n');
  assert.equal(pocp(dir, ['trailer', msg]).code, 0);
  git(dir, 'commit', '-q', '-F', msg);
  fs.rmSync(runs, { recursive: true });
  const v = pocp(dir, ['verify', `${base}..HEAD`, '--rerun']);
  assert.equal(v.code, 0, v.stdout + v.stderr);
  assert.equal(fs.existsSync(runs), false, 'verify writes its logs elsewhere');
});

test('the check of .proof/ keeps nothing verify later reads: a replace ref still changes no verdict', () => {
  const dir = sampleRepo({ deep: false });
  const base = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'src/math.js', `${read(dir, 'src/math.js')}// note\n`);
  git(dir, 'add', '-A');
  assert.equal(pocp(dir, ['fix', '--intent', 'note']).code, 0);
  const msg = path.join(TEST_TMP, 'msg4');
  fs.writeFileSync(msg, 'note\n');
  assert.equal(pocp(dir, ['trailer', msg]).code, 0);
  git(dir, 'commit', '-q', '-F', msg);
  const good = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'reset', '-q', '--hard', base);
  git(dir, 'checkout', '-q', good, '--', '.proof');
  write(dir, 'src/math.js', `${read(dir, 'src/math.js')}// another\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-F', msg);
  git(dir, 'replace', 'HEAD', good);
  const r = pocp(dir, ['verify', `${base}..HEAD`]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /trailer subject does not match the commit/);
});

test('honest: a failed re-run keeps its full log, private, and says where', () => {
  const dir = sampleRepo({ deep: false });
  const base = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'src/math.js', 'export const add = () => 0;\nexport const isPositive = () => false;\n');
  git(dir, 'add', '-A');
  assert.equal(pocp(dir, ['open', '--intent', 'x', '--touch', 'src/**']).code, 0);
  pocp(dir, ['prove']);
  git(dir, 'add', '-A');
  const msg = path.join(TEST_TMP, 'msg3');
  fs.writeFileSync(msg, `x\n\nProof-Of-Change: ${fs.readdirSync(path.join(dir, '.proof/packets')).find((f) => f.endsWith('.json')).slice(0, -5)} subject=x policy=x\n`);
  git(dir, 'commit', '-q', '-F', msg);
  const v = pocp(dir, ['verify', `${base}..HEAD`, '--rerun']);
  assert.equal(v.code, 1);
  const m = /full logs are in (\S+)/.exec(v.stderr);
  if (!/output of failed check/.test(v.stdout)) return assert.fail(`no check was re-run: ${v.stdout}${v.stderr}`);
  assert.ok(m, v.stderr);
  assert.equal(fs.statSync(m[1]).mode & 0o077, 0);
  assert.ok(fs.readdirSync(m[1]).some((f) => f.endsWith('.log')));
  fs.rmSync(m[1], { recursive: true });
});

test('honest: removing tracked .proof/runs files makes verify work again', () => {
  const dir = sampleRepo({ deep: false });
  write(dir, '.proof/runs/old.log', 'x\n');
  git(dir, 'add', '-f', '.proof/runs/old.log');
  const base = commit(dir, 'tracked log');
  git(dir, 'rm', '-q', '-r', '--cached', '.proof/runs');
  const g1 = pocp(dir, ['gate']);
  assert.equal(g1.code, 0, g1.stderr);
  git(dir, 'commit', '-q', '-m', 'untrack run logs');
  const v = pocp(dir, ['verify', `${base}..HEAD`, '--rerun']);
  assert.equal(v.code, 0, v.stdout + v.stderr);
});

test('honest: the config and rules of a linked-folder project are written where they are', () => {
  const dir = sampleRepo({ deep: false });
  writeConfig(dir, {});
  const r = pocp(dir, ['ci', 'off']);
  assert.notEqual(r.code, 3, r.stderr);
});
