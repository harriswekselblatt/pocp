// snapshot.link names folders that aren't in the commit and are linked into every check's copy.
// A change can't add one for itself: it is a loosening, and until approved the checks run without it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { git, pocp, read, sampleRepo, write, writeConfig } from './helpers.js';
import { configWeakening, strictConfig, withDefaults } from '../src/store.js';

const link = (...names) => withDefaults({ snapshot: { link: names } });

test('a new snapshot.link entry is a loosening; a removed one is not; no base, nothing to loosen', () => {
  const w = configWeakening(link('node_modules'), link('node_modules', 'gen'));
  assert.equal(w.length, 1);
  assert.match(w[0], /snapshot\.link gained "gen".*without that folder/);
  assert.deepEqual(configWeakening(link('node_modules', 'gen'), link('node_modules')), []);
  assert.deepEqual(configWeakening(withDefaults({}), withDefaults({})), []);
  assert.deepEqual(configWeakening(withDefaults({}), link('node_modules')), [], 'the default written out');
  assert.deepEqual(configWeakening(null, link('gen')), [], 'first adoption');
  assert.deepEqual(strictConfig(link('a', 'b'), link('b', 'c')).snapshot.link, ['b'], 'only what both sides link');
});

/** A commit whose code is really in an untracked folder it starts linking. */
function change({ early = false } = {}) {
  const dir = sampleRepo({ deep: false, hooks: true });
  write(dir, '.gitignore', 'gen\n');
  const cfg = JSON.parse(read(dir, '.proof/config.json'));
  const linked = { ...cfg, snapshot: { link: ['node_modules', 'gen'] } };
  if (early) writeConfig(dir, linked);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'start');
  const base = git(dir, 'rev-parse', 'HEAD');
  write(dir, 'gen/math.js', read(dir, 'src/math.js'));
  write(dir, 'src/math.js', "export * from '../gen/math.js';\n");
  if (!early) writeConfig(dir, linked);
  git(dir, 'add', '-A');
  pocp(dir, ['fix', '--intent', 'generated code']);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--no-verify', '-m', 'generated code');
  const v = (...more) => pocp(dir, ['verify', `${base}..HEAD`, '--rerun', '--require-coverage', '--json', ...more]);
  return { v };
}
const codes = (r) => [...(r.json.findings || []), ...r.json.commits.flatMap((c) => c.findings), ...(r.json.net?.findings || [])].filter((f) => f.blocking).map((f) => f.code);

test('a change that links a new folder is held, and its checks run without it', () => {
  const r = change().v();
  assert.equal(r.code, 1, r.stdout);
  assert.ok(codes(r).includes('policy_loosened'), codes(r).join());
  assert.ok(codes(r).includes('rerun_failed'), codes(r).join());
});

test('honest: a folder the base already links, or one a maintainer approved, is linked', () => {
  const r = change({ early: true }).v();
  assert.equal(r.code, 0, r.stdout);
  const a = change().v('--accept-policy-change');
  assert.equal(a.code, 0, a.stdout);
});
