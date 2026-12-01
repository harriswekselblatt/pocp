// Two small fixes of 1.5.3: a short approval id means the commit with that id (never a tag or
// branch of that name), and rules, config or a .proof of the wrong shape end in a plain settings
// error (exit 2), or a failed verify, never in an internal error.
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { git, pocp, read, sampleRepo, sh, tmpRepo, write, writeRules } from './helpers.js';
import { commitByShortId } from '../src/git.js';
import { configShapeProblems, rulesShapeProblems } from '../src/records.js';
import { validateRules } from '../src/rules.js';

const commit = (dir, msg) => { git(dir, 'add', '-A'); git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', msg); return git(dir, 'rev-parse', 'HEAD'); };

/** A branch that loosens the rules: verify waits for --accept-policy-change=<head>. */
function loosened() {
  const dir = sampleRepo({ deep: false, rules: { triggers: { broad_files: 100, globs: [] }, requirements: [] } });
  const base = git(dir, 'rev-parse', 'HEAD');
  writeRules(dir, { triggers: { broad_files: 200, globs: [] }, requirements: [] });
  git(dir, 'add', '-A');
  assert.equal(pocp(dir, ['fix', '--intent', 'loosen', '--test', 'true']).code, 0);
  const first = commit(dir, 'loosen');
  return { dir, base, first, range: `${base}..HEAD` };
}
const approved = (dir, range, id) => {
  const r = pocp(dir, ['verify', range, `--accept-policy-change=${id}`]);
  assert.notEqual(r.code, 3, r.stderr);
  return !/does not cover/.test(r.stderr);
};

test('a short approval id is the commit it starts, not a tag or branch of that name', () => {
  const { dir, first, range } = loosened();
  write(dir, 'README.md', '# later\n');
  const head = commit(dir, 'later');
  for (const n of [7, 10, 12, 39]) assert.equal(approved(dir, range, head.slice(0, n)), true, `${n} digits`);
  assert.equal(approved(dir, range, head.slice(0, 12).toUpperCase()), true, 'upper case');
  assert.equal(approved(dir, range, head), true, 'the full id');
  // An approval was given for `old`; the author then names a tag, and a branch, after its digits.
  for (const kind of ['tag', 'branch']) {
    const old = first.slice(0, kind === 'tag' ? 8 : 9);
    assert.equal(approved(dir, range, old), false, 'the approval for the earlier head');
    sh(dir, 'git', [kind, old, head]);
    assert.equal(approved(dir, range, old), false, `a ${kind} named after it`);
  }
  // Digits that start no commit, but name one.
  sh(dir, 'git', ['tag', 'abcdef0', head]);
  assert.equal(approved(dir, range, 'abcdef0'), false);
  // The head's own digits still work when a tag of that name points elsewhere.
  sh(dir, 'git', ['tag', head.slice(0, 11), first]);
  assert.equal(approved(dir, range, head.slice(0, 11)), true);
});

test('a short id that starts several commits, or only something else, is no commit', () => {
  const dir = tmpRepo();
  write(dir, 'a', 'x\n');
  const c = commit(dir, 'a');
  assert.equal(commitByShortId(dir, c.slice(0, 7)), c);
  const tree = git(dir, 'rev-parse', 'HEAD^{tree}');
  assert.equal(commitByShortId(dir, tree.slice(0, 12)), null, 'a tree');
  // Two commits that share their first four digits (git's shortest prefix): found by trying.
  const seen = new Map();
  let shared = null;
  for (let i = 0; !shared && i < 3000; i++) {
    const id = sh(dir, 'git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { input: `tree ${tree}\nauthor T <t@example.com> ${i} +0000\ncommitter T <t@example.com> ${i} +0000\n\nm\n` }).stdout.trim();
    if (seen.has(id.slice(0, 4))) shared = id.slice(0, 4);
    seen.set(id.slice(0, 4), id);
  }
  assert.ok(shared, 'found two commits with a shared prefix');
  assert.equal(commitByShortId(dir, shared), null);
});

const RULES = ['', '{ not json', '[]', 'null', '42', '"x"', '{"pocp":99}', '['.repeat(3000), '{"pocp":1,"requirements":{"length":3}}', '{"pocp":1,"triggers":null,"requirements":[null]}', '\u0000\u0001',
  '{"triggers":[]}', '{"triggers":{"globs":"x"}}', '{"triggers":{"globs":[null]}}', '{"triggers":{"cross_area":5}}', '{"requirements":[5,"x",[]]}', '{"requirements":"x"}',
  '{"requirements":[{"id":"a","globs":[null],"obligation":{"kind":"test","run":"true"}}]}', '{"requirements":[{"id":"a","glob":"src/**","obligation":[]}]}', '{"requirements":[{"id":{},"glob":"src/**","obligation":{"kind":"test","run":"true"}}]}'];
const CONFIG = ['', '[]', 'null', '42', '"x"', '{"run":null,"ci":null}', '{"guard":5,"verify":null,"snapshot":[]}', '{"snapshot":{"link":[5]}}', '{"ci":{"files":[5]},"guard":{"extra_test_globs":[5]}}', '{"eval":7,"sign":[]}'];

test('rules of the wrong shape: a settings error in every command, never an internal one or a pass', async (t) => {
  for (const [i, text] of RULES.entries()) {
    await t.test(text.slice(0, 60) || 'empty', () => {
      const dir = sampleRepo({ deep: false });
      write(dir, '.proof/rules.json', text);
      write(dir, 'src/math.js', `${read(dir, 'src/math.js')}// note ${i}\n`);
      git(dir, 'add', '-A');
      for (const args of [['gate'], ['rules', 'check']]) {
        const r = pocp(dir, args);
        assert.equal(r.code, 2, `${args}: ${r.code} ${r.stdout}${r.stderr}`);
        assert.ok((r.stdout + r.stderr).trim().length > 0);
      }
      for (const args of [['status'], ['packets', '--all'], ['fix', '--intent', 'x'], ['doctor', '--offline'], ['open', '--intent', 'x', '--touch', 'src/**']]) {
        const r = pocp(dir, args);
        assert.notEqual(r.code, 3, `${args}: ${r.stderr}`);
        if (args[0] === 'fix') assert.notEqual(r.code, 0, 'fix');
      }
      commit(dir, 'junk');
      const v = pocp(dir, ['verify', 'HEAD~1..HEAD']);
      assert.equal(v.code === 1 || v.code === 2, true, `verify: ${v.code} ${v.stderr}`);
    });
  }
});

test('config of the wrong shape: never an internal error or a pass', async (t) => {
  for (const text of CONFIG) {
    await t.test(text.slice(0, 60) || 'empty', () => {
      const dir = sampleRepo({ deep: false });
      write(dir, '.proof/config.json', text);
      write(dir, 'src/math.js', `${read(dir, 'src/math.js')}// note\n`);
      git(dir, 'add', '-A');
      for (const args of [['gate'], ['rules', 'check']]) assert.equal(pocp(dir, args).code, 2, `${args}`);
      for (const args of [['status'], ['packets', '--all'], ['doctor', '--offline']]) {
        const r = pocp(dir, args);
        assert.notEqual(r.code, 3, `${args}: ${r.stderr}`);
      }
      commit(dir, 'junk');
      const v = pocp(dir, ['verify', 'HEAD~1..HEAD']);
      assert.equal(v.code === 1 || v.code === 2, true, `verify: ${v.code} ${v.stderr}`);
    });
  }
});

test('.proof as a plain file: a plain message and exit 2', () => {
  const dir = sampleRepo({ deep: false });
  fs.rmSync(path.join(dir, '.proof'), { recursive: true });
  write(dir, '.proof', 'x\n');
  for (const args of [['status'], ['packets'], ['packets', '--all']]) {
    const r = pocp(dir, args);
    assert.equal(r.code, 2, `${args}: ${r.stderr}`);
    assert.match(r.stderr, /\.proof is a file, not a folder/);
  }
  for (const args of [['gate'], ['verify', 'HEAD'], ['rules', 'check'], ['doctor', '--offline'], ['open', '--intent', 'x', '--touch', 'src/**']]) assert.notEqual(pocp(dir, args).code, 3, `${args}`);
});

test('honest: ordinary rules and config have no shape problem', () => {
  for (const ok of [{}, { pocp: 1 }, { triggers: {} }, { requirements: null }, { requirements: [{ id: 1, glob: 'src/**', obligation: { kind: 'test', run: 'x' } }] }, { triggers: { globs: [], cross_area: null } }, { requirements: [{ id: 'a', globs: ['src/**'], obligation: { kind: 'test', run: 'x' } }], count_exempt: ['*.md'] }]) {
    assert.deepEqual(rulesShapeProblems(ok), [], JSON.stringify(ok));
    assert.deepEqual(validateRules(ok), [], JSON.stringify(ok));
  }
  for (const ok of [{}, { run: {}, ci: { files: ['x'] } }, { guard: { test_globs: null } }, { eval: null }]) assert.deepEqual(configShapeProblems(ok), []);
  const dir = tmpRepo();
  assert.equal(pocp(dir, ['init']).code, 0);
  assert.equal(pocp(dir, ['rules', 'check']).code, 0);
  assert.equal(pocp(dir, ['status']).code, 0);
});
