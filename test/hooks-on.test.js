// `pocp hooks on`: one command that makes git run pocp's hooks again, whatever turned them off
// (an uninstall, a deleted or non-executable hook, a core.hooksPath pointing at no hooks).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hooksHealth } from '../src/init.js';
import { git, pocp, sampleRepo, sh, write } from './helpers.js';

const allOk = (dir) => {
  const h = hooksHealth(dir);
  assert.deepEqual(h.problems, []);
  for (const [name, st] of Object.entries(h.hooks)) assert.equal(st, 'ok', name);
};

test('after "hooks uninstall", "hooks on" puts every hook back', () => {
  const dir = sampleRepo({ hooks: true });
  pocp(dir, ['hooks', 'uninstall']);
  assert.equal(hooksHealth(dir).installed, false);
  const r = pocp(dir, ['hooks', 'on']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^hooks on in .*\.git\/hooks$/m);
  assert.match(r.stdout, /^pre-push: ok$/m);
  allOk(dir);
});

test('a deleted or non-executable hook is put right; "on" twice changes nothing', () => {
  const dir = sampleRepo({ hooks: true });
  fs.rmSync(path.join(dir, '.git', 'hooks', 'pre-push'));
  fs.chmodSync(path.join(dir, '.git', 'hooks', 'pre-commit'), 0o644);
  assert.equal(pocp(dir, ['hooks', 'on']).code, 0);
  allOk(dir);
  const text = fs.readFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), 'utf8');
  assert.equal(pocp(dir, ['hooks', 'on']).code, 0);
  assert.equal(fs.readFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), 'utf8'), text);
});

test('core.hooksPath naming a folder with no hooks (or /dev/null) is removed, and the hooks run again', () => {
  for (const off of ['/dev/null', 'no-hooks-here']) {
    const dir = sampleRepo({ hooks: true });
    git(dir, 'config', 'core.hooksPath', off);
    const r = pocp(dir, ['hooks', 'on', '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.unset, off);
    assert.equal(sh(dir, 'git', ['config', '--local', '--get', 'core.hooksPath'], { allowFail: true }).stdout, '', off);
    allOk(dir);
  }
});

test('core.hooksPath naming a folder with other hooks is left alone unless --force, as "install" does', () => {
  const dir = sampleRepo({ hooks: true });
  write(dir, '.husky/pre-commit', '#!/bin/sh\nnpm run lint\n');
  fs.chmodSync(path.join(dir, '.husky', 'pre-commit'), 0o755);
  git(dir, 'config', 'core.hooksPath', '.husky');
  const r = pocp(dir, ['hooks', 'on']);
  assert.equal(r.code, 2);
  assert.match(r.stdout + r.stderr, /hooks not turned on: core\.hooksPath is set to "\.husky".*--force/);
  assert.equal(git(dir, 'config', '--get', 'core.hooksPath'), '.husky');
  const forced = pocp(dir, ['hooks', 'on', '--force']);
  assert.equal(forced.code, 0, forced.stdout + forced.stderr);
  assert.match(fs.readFileSync(path.join(dir, '.husky', 'pre-commit'), 'utf8'), /npm run lint[\s\S]*# >>> pocp >>>/);
  // Once pocp's hooks are in that folder, "on" refreshes them there without --force.
  fs.chmodSync(path.join(dir, '.husky', 'pre-push'), 0o644);
  assert.equal(pocp(dir, ['hooks', 'on']).code, 0);
  assert.ok(fs.statSync(path.join(dir, '.husky', 'pre-push')).mode & 0o111);
});

test('"hooks install" still works as before', () => {
  const dir = sampleRepo();
  const r = pocp(dir, ['hooks', 'install']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /hooks installed in /);
  allOk(dir);
});
