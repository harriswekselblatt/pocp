// The one place that writes inside a folder (src/contain.js), and a check that it stays the one
// place: no other module may call fs to write, delete, link or chmod unless it is listed here with
// the reason its paths don't come from a commit, a record or a rule.
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { TEST_TMP, read, write } from './helpers.js';
import { createContainer, logFileName, openLog, proofDirProblem, relProblem } from '../src/contain.js';
import { sha256Hex } from '../src/hash.js';

const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(TEST_TMP, `${name}-`)));

test('a path inside a project is relative, with no "..", and not in .git', () => {
  for (const bad of ['', '.', './', '/x', '..', '../x', 'a/../../x', 'a/..', '.git', '.git/config', 'a/.GIT/x', 'a\0b', null, 42]) assert.ok(relProblem(bad), String(bad));
  for (const ok of ['a', 'a/b', './a', 'a..b/c', '..a', '.github/x', '.gitignore', 'a//b', 'node_modules/']) assert.equal(relProblem(ok), null, ok);
});

test('every operation refuses a folder that leads out, and allows one that stays in', () => {
  const dir = tmp('in');
  const out = tmp('out');
  write(out, 'f', 'marker\n');
  write(dir, 'real/f', 'x\n');
  fs.symlinkSync(out, path.join(dir, 'away'));
  fs.symlinkSync('away', path.join(dir, 'hop'));
  fs.symlinkSync('nothing', path.join(dir, 'dangling'));
  fs.symlinkSync('loop', path.join(dir, 'loop'));
  fs.symlinkSync('real', path.join(dir, 'near'));
  const c = createContainer(dir);
  const ops = { write: (r) => c.write(r, 'new'), remove: (r) => c.remove(r), mkdir: (r) => c.mkdir(`${r}/sub`), link: (r) => c.link(r, 'x'), linkTo: (r) => c.linkTo(r, '/x'), linkAsCommitted: (r) => c.linkAsCommitted(r, 'x'), chmod: (r) => c.chmod(r, 0o600), append: (r) => c.append(r, 'x'), replace: (r) => c.replace(r, 'x'), kind: (r) => c.kind(r), readPlain: (r) => c.readPlain(r), readLink: (r) => c.readLink(r) };
  for (const [name, op] of Object.entries(ops)) {
    for (const folder of ['away', 'hop', 'dangling', 'loop', 'real/f']) assert.throws(() => op(`${folder}/f`), { name: 'UnsafePathError' }, `${name} ${folder}`);
    for (const r of ['../x/f', `${out}/f`, '.git/f']) assert.throws(() => op(r), { name: 'UnsafePathError' }, `${name} ${r}`);
  }
  assert.deepEqual(fs.readdirSync(out), ['f']);
  assert.equal(read(out, 'f'), 'marker\n');
  c.write('near/g', 'inside\n');
  assert.equal(read(dir, 'real/g'), 'inside\n');
  assert.throws(() => createContainer(dir, { links: false }).write('near/g', 'x'), { name: 'UnsafePathError' });
  // Through a link to the repository's own git folder.
  fs.mkdirSync(path.join(dir, '.git'));
  fs.symlinkSync('.git', path.join(dir, 'g'));
  assert.throws(() => c.write('g/config', 'x'), { name: 'UnsafePathError' });
});

test('a link at the path itself is replaced or refused, never written through', () => {
  const dir = tmp('in');
  const out = tmp('out');
  write(out, 'f', 'marker\n');
  const c = createContainer(dir);
  const at = (r) => path.join(dir, r);
  for (const r of ['w', 'a', 'r', 'c', 'm', 'l']) fs.symlinkSync(path.join(out, 'f'), at(r));
  c.write('w', 'new');
  assert.equal(fs.lstatSync(at('w')).isFile(), true);
  assert.throws(() => c.append('a', 'x'), { name: 'UnsafePathError' });
  c.replace('r', 'new');
  assert.equal(fs.lstatSync(at('r')).isFile(), true);
  c.chmod('c', 0o600);
  assert.throws(() => c.mkdir('m'), { name: 'UnsafePathError' });
  const fd = openLog(at('l'));
  fs.writeSync(fd, 'log');
  fs.closeSync(fd);
  c.remove('a');
  assert.equal(fs.existsSync(at('a')), false);
  assert.equal(read(out, 'f'), 'marker\n');
});

test('write keeps an existing file\'s mode, makes folders, and leaves links alone in read-only files', () => {
  const dir = tmp('in');
  const c = createContainer(dir);
  c.write('a/b/run.sh', 'x\n', { mode: 0o755 });
  c.write('a/b/run.sh', 'y\n');
  assert.equal(fs.statSync(path.join(dir, 'a/b/run.sh')).mode & 0o777, 0o755);
  fs.chmodSync(path.join(dir, 'a/b/run.sh'), 0o444);
  c.write('a/b/run.sh', 'z\n', { mode: 0o644 });
  assert.equal(read(dir, 'a/b/run.sh'), 'z\n');
  assert.throws(() => c.write('a/b', 'x'), { name: 'UnsafePathError' });
  assert.throws(() => c.remove('a/b'), { name: 'UnsafePathError' });
});

test('a link is put back only when following it stays inside', () => {
  const dir = tmp('in');
  const c = createContainer(dir);
  fs.mkdirSync(path.join(dir, 'd1/d2/d3'), { recursive: true });
  write(dir, 'd1/f', 'x\n');
  fs.symlinkSync('../../..', path.join(dir, 'd1/d2/d3/top'));
  for (const target of ['/etc/hosts', '../../../../x', 'top/../x']) assert.throws(() => c.link('d1/d2/d3/l', target), { name: 'UnsafePathError' }, target);
  for (const target of ['../../f', 'not-there-yet', 'top/d1/f']) {
    c.link('d1/d2/d3/l', target);
    assert.equal(fs.readlinkSync(path.join(dir, 'd1/d2/d3/l')), target);
  }
});

test('log names: plain names stay, others are cleaned and stay apart', () => {
  assert.equal(logFileName('guard-p-1a2b-old-math-tests', sha256Hex), 'guard-p-1a2b-old-math-tests.log');
  const odd = ['../up', '/abs', 'a/b', 'a\\b', '.hidden', '', 'a b', 'x'.repeat(300)].map((n) => logFileName(n, sha256Hex));
  for (const n of odd) assert.match(n, /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,120}\.log$/);
  assert.equal(new Set(odd).size, odd.length);
});

test('.proof/: links, submodules and tracked run logs are named; ordinary records are fine', () => {
  const f = (path_, mode = '100644') => ({ path: path_, mode });
  assert.equal(proofDirProblem([f('.proof/rules.json'), f('.proof/packets/p-1.json'), f('.proof/.gitignore'), f('src/l', '120000'), f('vendor', '160000'), f('docs/.proof/runs/x'), f('.proof-old/runs/x')]), null);
  for (const e of [f('.proof', '120000'), f('.proof/packets', '120000'), f('.proof/x', '160000'), f('.proof/runs/a.log'), f('.proof/runs'), f('.PROOF/Runs/x'), f('.Proof', '120000')]) assert.match(proofDirProblem([e]), /git rm -r --cached/, e.path);
});

// What may call fs to change files outside contain.js, and how many times. A new call fails here:
// use createContainer, or add it with the reason its path can't come from a commit, record or rule.
const ALLOWED = {
  'cli/shared.js': [1, 'GITHUB_STEP_SUMMARY, from the environment'],
  'commands/ci-run.js': [2, 'a results file outside the checkout, from the command line'],
  'commands/eval.js': [1, '--save, from the command line'],
  'commands/status-report.js': [1, 'GITHUB_OUTPUT, from the environment'],
  'commands/verify.js': [7, 'GITHUB_OUTPUT, --approval-file and --record-file'],
  'deep-queue.js': [8, 'the worker lock, its log and the last-shipped mark in the git folder; names are fixed or an encoded branch name'],
  'deep-store.js': [4, 'deep results, approvals and the queue in the git folder; names are checked hashes and commit ids'],
  'engine/land.js': [1, 'the commit message file git passes to the hook'],
  'init.js': [17, 'hooks in the git folder, and workflow files a maintainer asks for (init, hooks)'],
  'isolate.js': [7, 'folders this process makes (mkdtemp), $HOME and RUNNER_TEMP'],
  'machine-slots.js': [11, 'the machine-wide slot folder, in the user\'s cache'],
  'sign.js': [6, 'folders this process makes (mkdtemp)'],
  'store.js': [8, 'lock files, in the .proof/runs that runsDir() has checked'],
  'temp-sweep.js': [9, 'pocp\'s own temporary folders, and its stamp in the user\'s cache'],
  'upgrade.js': [1, 'workflow files a maintainer asks for (upgrade)'],
  'workspace.js': [7, 'folders this process makes (mkdtemp); makeWritable walks one and skips links'],
};

test('no other module writes, deletes, links or changes modes by itself', () => {
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
  const CALL = /\bfs\.(?:promises\b|(?:write|writeFile|append|appendFile|open|rm|rmdir|unlink|symlink|link|copyFile|cp|rename|mkdir|chmod|fchmod|lchmod|chown|fchown|lchown|truncate|ftruncate|utimes|lutimes|futimes)(?:Sync)?\(|create(?:Write)Stream\()/g;
  const found = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.js')) {
        const rel = path.relative(src, full).split(path.sep).join('/');
        const text = fs.readFileSync(full, 'utf8');
        // Calls are only recognised as fs.<name>(, so nothing may take the functions out of fs.
        assert.doesNotMatch(text, /import\s*\{[^}]*\}\s*from\s*'(?:node:)?fs(?:\/promises)?'|from\s*'(?:node:)?fs\/promises'|(?:const|let|var)\s*\{[^}]*\}\s*=\s*fs\b/, rel);
        for (const m of text.matchAll(/import\s+(?:\*\s+as\s+)?(\w+)\s+from\s*'(?:node:)?fs'/g)) assert.equal(m[1], 'fs', `${rel}: import fs under its own name`);
        assert.doesNotMatch(text, /require\(['"](?:node:)?fs|import\(['"](?:node:)?fs/, rel);
        const n = (text.match(CALL) || []).length;
        if (n && rel !== 'contain.js') found[rel] = n;
      }
    }
  };
  walk(src);
  // openSync in git.js and writeSync in runner.js: reading, and the log openLog opened.
  assert.equal(found['git.js'], 1);
  delete found['git.js'];
  assert.equal(found['runner.js'], 4);
  delete found['runner.js'];
  assert.deepEqual(found, Object.fromEntries(Object.entries(ALLOWED).map(([f, [n]]) => [f, n])));
});
