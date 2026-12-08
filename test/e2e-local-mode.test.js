// Local mode (ci.mode "local"): no CI by choice. init --local, pocp ci off / on, what doctor
// says in each state (including Actions jobs that never start for billing), and the gate
// naming you, not CI, as the approver.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { git, pocp, read, sampleRepo, tmpRepo, write, writeConfig } from './helpers.js';
import { configWeakening, withDefaults } from '../src/store.js';

const execGit = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const check = (r, id) => r.json.checks.filter((c) => c.id === id);
const config = (dir) => JSON.parse(read(dir, '.proof/config.json'));

/**
 * A fake gh: `repo view` answers me/site; `api [-X M] <endpoint>` answers from the table by
 * endpoint (a miss exits 1). Every call is logged, one per line, to <dir>-gh.log.
 */
function fakeGh(dir, table) {
  const file = path.join(dir, '..', `${path.basename(dir)}-gh.mjs`);
  const log = `${file}.log`;
  fs.writeFileSync(file, `#!/usr/bin/env node
import fs from 'node:fs';
const table = ${JSON.stringify(table)};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
if (args[0] === 'repo') {
  process.stdout.write(args.includes('--jq') ? 'me/site\\n' : JSON.stringify({ nameWithOwner: 'me/site', isPrivate: true }));
  process.exit(0);
}
const hit = table[args[args.length - 1]];
if (!hit) { process.stderr.write('HTTP 404: not found'); process.exit(1); }
process.stdout.write(JSON.stringify(hit.body ?? {}));
process.exit(hit.status || 0);
`);
  fs.chmodSync(file, 0o755);
  return { gh: file, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) };
}

const WORKFLOWS = (states) => ({
  'repos/me/site/actions/workflows?per_page=100': {
    body: { workflows: Object.entries(states).map(([f, state], i) => ({ id: i + 1, path: `.github/workflows/${f}`, state })) },
  },
});

function githubRepo({ local = false } = {}) {
  const dir = sampleRepo({ hooks: true });
  writeConfig(dir, { guard: { tests: 'block' }, ci: { branch: 'main', ...(local ? { mode: 'local' } : { required_checks: ['pocp'] }) } });
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'config');
  git(dir, 'remote', 'add', 'origin', 'https://github.com/me/site.git');
  return dir;
}

test('init --local writes ci.mode "local", installs the hooks and says what it gives up', () => {
  const dir = tmpRepo();
  const r = pocp(dir, ['init', '--local']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(config(dir).ci.mode, 'local');
  assert.match(r.stdout, /hooks installed in/);
  assert.match(r.stdout, /local mode \(ci\.mode "local"\): .*nothing blocks a merge.*--no-verify/);
  // No remote: the base it prints is the local main, not an origin/main that doesn't exist.
  assert.match(r.stdout, /before merging: pocp verify --require-coverage --rerun main\.\.HEAD$/m);
  assert.ok(!fs.existsSync(path.join(dir, '.github')), 'local mode writes no workflows');
  // Re-run on an existing .proof/: the mode is still set.
  const again = tmpRepo();
  pocp(again, ['init']);
  assert.equal(config(again).ci.mode, undefined);
  pocp(again, ['init', '--local']);
  assert.equal(config(again).ci.mode, 'local');
});

test('init refuses --local with --github, and plain init names the choice', () => {
  const both = pocp(tmpRepo(), ['init', '--local', '--github']);
  assert.equal(both.code, 2);
  assert.match(both.stderr, /choose --github .* or --local/);
  const plain = pocp(tmpRepo(), ['init']);
  assert.match(plain.stdout, /CI: not set up\. Choose: pocp init --github .* or pocp init --local/);
});

test('ci.mode accepts only "github" and "local"', () => {
  const dir = sampleRepo();
  writeConfig(dir, { ci: { mode: 'none' } });
  const r = pocp(dir, ['rules', 'check']);
  assert.notEqual(r.code, 0);
  assert.match(r.stdout + r.stderr, /ci\.mode must be "github" .* or "local"/);
});

test('ci off disables only POCP\'s active workflows, sets local mode, and points at the rest', () => {
  const dir = githubRepo();
  const { gh, calls } = fakeGh(dir, {
    ...WORKFLOWS({ 'pocp.yml': 'active', 'pocp-status.yml': 'active', 'pocp-labels.yml': 'disabled_manually', 'tests.yml': 'active' }),
    'repos/me/site/actions/workflows/1/disable': {},
    'repos/me/site/actions/workflows/2/disable': {},
    'repos/me/site/branches/main/protection': { body: { required_status_checks: { contexts: ['pocp'] } } },
  });
  const r = pocp(dir, ['ci', 'off'], { env: { POCP_GH: gh } });
  assert.equal(r.code, 0, r.stderr);
  const puts = calls().filter((c) => c.includes('PUT'));
  assert.deepEqual(puts, ['api -X PUT repos/me/site/actions/workflows/1/disable', 'api -X PUT repos/me/site/actions/workflows/2/disable']);
  assert.equal(config(dir).ci.mode, 'local');
  assert.match(r.stdout, /disabled on me\/site: \.github\/workflows\/pocp\.yml, \.github\/workflows\/pocp-status\.yml/);
  assert.match(r.stdout, /set ci\.mode "local" in \.proof\/config\.json: commit it/);
  assert.match(r.stdout, /branch protection on main requires "pocp", which nothing posts now/);
  assert.match(r.stdout, /not POCP's, left alone\): \.github\/workflows\/tests\.yml\n\s+to stop it: gh workflow disable tests\.yml/);
  assert.ok(!calls().some((c) => c.includes('workflows/4/')), 'tests.yml is never touched');
});

test('ci on enables them again and removes local mode', () => {
  const dir = githubRepo({ local: true });
  const { gh, calls } = fakeGh(dir, {
    ...WORKFLOWS({ 'pocp.yml': 'disabled_manually', 'pocp-status.yml': 'disabled_manually', 'pocp-labels.yml': 'active' }),
    'repos/me/site/actions/workflows/1/enable': {},
    'repos/me/site/actions/workflows/2/enable': {},
  });
  const r = pocp(dir, ['ci', 'on'], { env: { POCP_GH: gh } });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(calls().filter((c) => c.includes('PUT')), ['api -X PUT repos/me/site/actions/workflows/1/enable', 'api -X PUT repos/me/site/actions/workflows/2/enable']);
  assert.equal(config(dir).ci.mode, undefined);
  assert.match(r.stdout, /removed ci\.mode "local" from \.proof\/config\.json/);
});

test('ci off / on change nothing locally when GitHub did not do it', () => {
  const dir = githubRepo();
  const before = read(dir, '.proof/config.json');
  const failing = fakeGh(dir, {});
  const off = pocp(dir, ['ci', 'off'], { env: { POCP_GH: failing.gh } });
  assert.equal(off.code, 1);
  assert.match(off.stdout, /nothing changed: could not list the workflows/);
  assert.equal(read(dir, '.proof/config.json'), before);

  const local = githubRepo({ local: true });
  const none = fakeGh(local, WORKFLOWS({ 'tests.yml': 'active' }));
  const on = pocp(local, ['ci', 'on'], { env: { POCP_GH: none.gh } });
  assert.equal(on.code, 2);
  assert.match(on.stdout, /no POCP workflows on me\/site.*pocp init --github writes them/);
  assert.equal(config(local).ci.mode, 'local');
});

test('doctor in local mode: no CI problems, and the trade stated once', () => {
  const dir = githubRepo({ local: true });
  const r = pocp(dir, ['doctor', '--offline', '--json']);
  assert.equal(r.json.ok, true, JSON.stringify(r.json.checks.filter((c) => c.status === 'problem')));
  assert.equal(check(r, 'workflow')[0].status, 'skipped');
  assert.equal(check(r, 'required-checks')[0].status, 'skipped');
  const note = check(r, 'local-mode')[0];
  assert.equal(note.status, 'warning');
  assert.match(note.why, /nothing blocks a merge.*--no-verify/);
  assert.match(note.fix, /pocp verify --require-coverage --rerun origin\/main\.\.HEAD/);
});

// Regression: with no remote, init --local and doctor printed "origin/<branch>..HEAD", which
// fails; and doctor, on a feature branch, took that branch for the base. The command they print
// must run as printed.
test('with no remote, init --local and doctor print a base that exists, and the command runs', () => {
  const dir = sampleRepo({ hooks: true });
  const init = pocp(dir, ['init', '--local']);
  assert.equal(init.code, 0, init.stderr);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'Adopt POCP');
  git(dir, 'checkout', '-q', '-b', 'default-name');
  write(dir, 'README.md', 'notes\n'); // a file no rule covers
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'notes');
  const printed = [
    init.stdout.match(/before merging: (pocp verify [^\n]*?\.\.HEAD)/)[1],
    check(pocp(dir, ['doctor', '--offline', '--json']), 'local-mode')[0].fix.match(/before merging: (pocp verify .*?\.\.HEAD)/)[1],
  ];
  for (const cmd of printed) {
    assert.equal(cmd, 'pocp verify --require-coverage --rerun main..HEAD');
    const r = pocp(dir, cmd.split(' ').slice(1));
    assert.equal(r.code, 0, `${cmd}\n${r.stdout}\n${r.stderr}`);
  }
  // The old command fails here: that is the bug.
  assert.notEqual(pocp(dir, ['verify', '--require-coverage', '--rerun', 'origin/main..HEAD']).code, 0);
});

test('with an origin remote, the printed base stays origin/<branch>', () => {
  const dir = githubRepo({ local: true }); // origin added, never fetched
  git(dir, 'checkout', '-q', '-b', 'feature');
  const fix = check(pocp(dir, ['doctor', '--offline', '--json']), 'local-mode')[0].fix;
  assert.match(fix, /before merging: pocp verify --require-coverage --rerun origin\/main\.\.HEAD/);
});

test('doctor flags POCP workflows that disagree with the mode', () => {
  const local = githubRepo({ local: true });
  const running = fakeGh(local, WORKFLOWS({ 'pocp.yml': 'active' }));
  const r = pocp(local, ['doctor', '--json'], { env: { POCP_GH: running.gh } });
  assert.equal(check(r, 'ci-mode')[0].status, 'warning');
  assert.equal(check(r, 'ci-mode')[0].fix, 'pocp ci off');
  assert.equal(check(r, 'labels').length, 0, 'local mode checks no labels');

  const ci = githubRepo();
  write(ci, '.github/workflows/pocp.yml', 'name: pocp\non: pull_request\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npx pocp verify # pocp-approve-tests pocp-approve-policy\n');
  const off = fakeGh(ci, WORKFLOWS({ 'pocp.yml': 'disabled_manually' }));
  const d = pocp(ci, ['doctor', '--json'], { env: { POCP_GH: off.gh } });
  const c = check(d, 'ci-mode')[0];
  assert.equal(c.status, 'problem');
  assert.match(c.fix, /pocp ci on/);
});

// GitHub's pull_request_target block (public repositories, from 2026-12-02): since 1.3.1 no POCP
// workflow uses it, and doctor flags a pocp-labels.yml left over from before: a note while the
// pocp status is live (the reporter refuses stale labels), a problem while verify is required
// (test/label-freshness.test.js).
test('doctor flags a leftover pocp-labels.yml: a warning with the pocp status live', () => {
  const live = githubRepo(); // requires the pocp status
  write(live, '.github/workflows/pocp-labels.yml', 'name: pocp-labels\non:\n  pull_request_target:\n');
  const warn = check(pocp(live, ['doctor', '--offline', '--json']), 'workflows-outdated')[0];
  assert.equal(warn.status, 'warning');
  assert.match(warn.what, /pocp-labels\.yml runs on pull_request_target/);
  assert.match(warn.fix, /pocp init --github --force/);
});

test('doctor recognises Actions jobs that never start for billing, and suggests local mode', () => {
  const dir = githubRepo();
  const billing = 'The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the \'Billing & plans\' section in your settings';
  const table = {
    ...WORKFLOWS({ 'pocp.yml': 'active', 'pocp-status.yml': 'active', 'tests.yml': 'active', 'old.yml': 'disabled_manually' }),
    'repos/me/site/actions/runs?per_page=20&status=completed': { body: { workflow_runs: [
      // Newest first. The blocked run is recent (older ones are no evidence); old.yml's success
      // came before it, so it doesn't show that billing works again.
      { id: 91, path: '.github/workflows/tests.yml', conclusion: 'failure', created_at: new Date(Date.now() - 3600e3).toISOString() },
      { id: 90, path: '.github/workflows/old.yml', conclusion: 'success', created_at: new Date(Date.now() - 7200e3).toISOString() },
    ] } },
    'repos/me/site/actions/runs/91/jobs': { body: { jobs: [{ id: 7, conclusion: 'failure', steps: [] }] } },
    'repos/me/site/check-runs/7/annotations': { body: [{ annotation_level: 'failure', message: billing }] },
  };
  const { gh } = fakeGh(dir, table);
  const r = pocp(dir, ['doctor', '--json'], { env: { POCP_GH: gh } });
  const c = check(r, 'actions-billing')[0];
  assert.equal(c.status, 'problem');
  assert.match(c.what, /not starting: The job was not started because recent account payments have failed/);
  assert.match(c.why, /3 workflow\(s\) that fail at once/);
  assert.match(c.fix, /^pocp ci off \(local mode\), then gh workflow disable tests\.yml; or fix billing/);

  // A job that ran and failed on its own merits is not a billing problem.
  const ordinary = githubRepo();
  const plain = fakeGh(ordinary, { ...table, 'repos/me/site/actions/runs/91/jobs': { body: { jobs: [{ id: 7, conclusion: 'failure', steps: [{ name: 'test' }] }] } } });
  assert.equal(check(pocp(ordinary, ['doctor', '--json'], { env: { POCP_GH: plain.gh } }), 'actions-billing').length, 0);
});

test('in local mode the gate names you, through verify, as the approver, not CI', () => {
  const dir = githubRepo({ local: true });
  write(dir, '.github/workflows/build.yml', 'name: build\non: push\njobs: {}\n');
  git(dir, 'add', '-A');
  const r = pocp(dir, ['gate', '--json']);
  const w = r.json.warnings.find((x) => x.code === 'awaiting_policy_approval');
  assert.ok(w, JSON.stringify(r.json.warnings));
  assert.match(w.detail, /in local mode you approve it before merging, after reading it: pocp verify --require-coverage --rerun <base>\.\.HEAD --accept-policy-change <head sha>/);
  assert.doesNotMatch(w.detail, /CI will ask/);
});

test('in local mode verify tells you how to approve what it waits on', () => {
  const dir = githubRepo({ local: true });
  write(dir, '.github/workflows/build.yml', 'name: build\non: push\njobs: {}\n');
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'a workflow');
  const r = pocp(dir, ['verify', 'HEAD']);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /\[you, before merging \(local mode\)\] ci_config_changed: .*next: in local mode you approve it before merging, after reading it: pocp verify --require-coverage --rerun <base>\.\.HEAD --accept-policy-change <head sha>/);
  assert.doesNotMatch(r.stdout, /label|pocp approve/);
});

test('local mode end to end: a test edit commits without CI, you approve it in verify, and --no-verify is caught', () => {
  const dir = sampleRepo({ hooks: true, deep: false });
  writeConfig(dir, { guard: { tests: 'block', mutants: 0 }, ci: { mode: 'local' } });
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'local mode');
  git(dir, 'checkout', '-q', '-b', 'work');
  // A test edit: fast mode always sends it to a person.
  write(dir, 'test/math.check.mjs', `${read(dir, 'test/math.check.mjs')}if (add(0, 0) !== 0) process.exit(1);\n`);
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', 'one more test case']);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  assert.match(fix.stdout, /held for a person: the test change needs your approval before you merge \(local mode\)\. You can still commit\./);
  // A good test change (here, one more test case) is not steered away from approval.
  assert.match(fix.stdout, /first: .*Ask for approval when the test change is right on its own \(you added tests/);
  const commit = execGit(dir, ['commit', '-q', '-m', 'more tests']);
  assert.equal(commit.status, 0, commit.stderr);
  assert.match(commit.stderr + commit.stdout, /needs your approval before you merge \(local mode\)/);
  for (const out of [fix.stdout, commit.stderr + commit.stdout]) assert.doesNotMatch(out, /\bCI\b|label/, out);
  // Nothing is pushed for approval and no maintainer approves in local mode: the advice says so.
  for (const out of [fix.stdout, commit.stderr + commit.stdout]) {
    assert.match(out, /keep the commit as it is and approve it before merging/, out);
    assert.doesNotMatch(out, /push the commit|only a maintainer/, out);
  }

  const range = 'main..HEAD';
  const waiting = pocp(dir, ['verify', '--require-coverage', '--rerun', range]);
  assert.equal(waiting.code, 1, waiting.stdout);
  // The one command for a test change is pocp approve (test/e2e-approve-local.test.js); verify's
  // own flag, used below, still approves for that run.
  assert.match(waiting.stdout, /\[you, before merging \(local mode\)\] test_change: .*in your own terminal: pocp approve/);
  assert.doesNotMatch(waiting.stdout, /label|push the commit/);
  assert.match(waiting.stdout, /keep the commit as it is and approve it before merging/);
  const approved = pocp(dir, ['verify', '--require-coverage', '--rerun', range, `--accept-test-change=${git(dir, 'rev-parse', 'HEAD')}`]);
  assert.equal(approved.code, 0, approved.stdout + approved.stderr);

  // Skipping the gate: the recipe's --require-coverage catches the commit made without proof.
  write(dir, 'src/math.js', `${read(dir, 'src/math.js')}export const zero = 0;\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--no-verify', '-m', 'skipped the gate');
  const caught = pocp(dir, ['verify', '--require-coverage', '--rerun', range, `--accept-test-change=${git(dir, 'rev-parse', 'HEAD')}`]);
  assert.equal(caught.code, 1, caught.stdout);
  assert.match(caught.stdout, /not covered: src\/math\.js/);
});

test('switching a CI repository to local mode is a policy loosening; switching back is not', () => {
  const ci = withDefaults({ pocp: 1 });
  const local = withDefaults({ pocp: 1, ci: { mode: 'local' } });
  assert.deepEqual(configWeakening(ci, local), ['ci.mode switched to "local" (no CI)']);
  assert.deepEqual(configWeakening(withDefaults({ pocp: 1, ci: { mode: 'github' } }), local), ['ci.mode switched to "local" (no CI)']);
  assert.deepEqual(configWeakening(local, ci), []);
  assert.deepEqual(configWeakening(local, local), []);

  // End to end: a pull request that flips the mode needs the policy approval.
  const dir = githubRepo();
  writeConfig(dir, { ...config(dir), ci: { ...config(dir).ci, mode: 'local' } });
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'go local');
  const r = pocp(dir, ['verify', 'HEAD', '--json']);
  assert.equal(r.code, 1);
  assert.match(JSON.stringify(r.json), /ci\.mode switched to \\"local\\"/);
  assert.equal(pocp(dir, ['verify', 'HEAD', '--accept-policy-change']).code, 0);
});
