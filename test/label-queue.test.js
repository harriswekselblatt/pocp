// A pocp-approve-tests (or -workflow) label added while the head's verify is still running must not throw that
// run away. Seen live: the label event joined the verify job's concurrency group with
// cancel-in-progress, cancelled a first run that was minutes from done, and ran a full verify
// from scratch, though the first run would have waited for that one label and the reporter
// turns such a wait green without a re-run. Now that label's run waits behind the run in
// progress (cancel-in-progress false for it alone), then predicts from its result. Every other
// event still cancels: a push above all, so an approval never outlives the code it was for.
import './temp.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeGithubWorkflows } from '../src/init.js';
import { decideStatus, predictApproval, runMarker, TEXT, workflowFiles } from '../src/status-report.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The verify job's concurrency `group` and `cancel-in-progress` expressions, from each pocp.yml. */
function concurrencyOf(yaml) {
  const lines = yaml.split('\n');
  const at = lines.findIndex((l) => /^ {4}concurrency:\s*$/.test(l));
  assert.ok(at >= 0, 'the verify job has a concurrency block');
  const value = (key) => {
    const l = lines.slice(at + 1, at + 3).find((x) => x.trim().startsWith(`${key}:`));
    assert.ok(l, `concurrency.${key}`);
    const v = l.trim().slice(key.length + 1).trim();
    const m = /^\$\{\{ (.*) \}\}$/.exec(v);
    return m ? m[1] : v;
  };
  assert.equal(lines.filter((l) => /^\s*concurrency:/.test(l)).length, 1, 'one concurrency block');
  return { group: value('group'), cancel: value('cancel-in-progress') };
}

// Just enough of GitHub's expression language for these two expressions: literals, property
// access (null when missing, never an error), == and != (case-insensitive on strings: every
// value read is lowercased, and the literals here already are), !, &&, ||, parentheses,
// startsWith() and format().
function evaluate(expr, ctx) {
  const bare = expr.replace(/'[^']*'/g, "''");
  assert.doesNotMatch(bare, /[`;{}[\]]|=>|\bfunction\b|\bnew\b/, 'only an expression');
  for (const lit of expr.match(/'[^']*'/g) || []) assert.equal(lit, lit.toLowerCase(), 'lowercase literals');
  const js = expr
    .replace(/(^|[^\w.'])(vars|github)((?:\.[\w-]+)+)/g, (_, pre, root, rest) => `${pre}get(${root}, ${JSON.stringify(rest.slice(1).split('.'))})`)
    .replace(/==/g, '===').replace(/!=(?!=)/g, '!==');
  const get = (obj, keys) => {
    const v = keys.reduce((o, k) => (o == null ? null : o[k] ?? null), obj);
    return typeof v === 'string' ? v.toLowerCase() : v;
  };
  // eslint-disable-next-line no-new-func
  const fn = new Function('vars', 'github', 'get', 'startsWith', 'format', `return (${js});`);
  return fn(ctx.vars, ctx.github, get,
    (s, p) => String(s ?? '').startsWith(String(p).toLowerCase()),
    (f, ...args) => f.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)])));
}

const PR = 42;
function ctx({ live = true, action, label = null, base = false, run = 1000 } = {}) {
  return {
    vars: live ? { POCP_STATUS_LIVE: 'true' } : {},
    github: { run_id: run, event: { action, label: label ? { name: label } : null, changes: base ? { base: { ref: { from: 'old' } } } : {}, pull_request: { number: PR } } },
  };
}

function everyPocpYml() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-queue-')));
  writeGithubWorkflows(dir);
  const generated = fs.readFileSync(path.join(dir, '.github/workflows/pocp.yml'), 'utf8');
  fs.rmSync(dir, { recursive: true, force: true });
  return {
    '.github/workflows/pocp.yml': fs.readFileSync(path.join(ROOT, '.github/workflows/pocp.yml'), 'utf8'),
    'examples/github/pocp.yml': fs.readFileSync(path.join(ROOT, 'examples/github/pocp.yml'), 'utf8'),
    'pocp init --github': generated,
  };
}

test('pocp-approve-tests or -workflow added (status live) waits behind the run in progress; every other event cancels it', () => {
  for (const [file, yaml] of Object.entries(everyPocpYml())) {
    const { group, cancel } = concurrencyOf(yaml);
    const real = `pocp-verify-${PR}`;
    const cases = [
      // [what, event, same group as the run in progress, cancels it]
      ['a push', ctx({ action: 'synchronize' }), real, true],
      ['opened', ctx({ action: 'opened' }), real, true],
      ['reopened', ctx({ action: 'reopened' }), real, true],
      ['a retarget', ctx({ action: 'edited', base: true }), real, true],
      ['pocp-approve-tests added', ctx({ action: 'labeled', label: 'pocp-approve-tests' }), real, false],
      ['pocp-approve-tests removed', ctx({ action: 'unlabeled', label: 'pocp-approve-tests' }), real, true],
      ['pocp-approve-policy added', ctx({ action: 'labeled', label: 'pocp-approve-policy' }), real, true],
      ['pocp-approve-inconclusive added', ctx({ action: 'labeled', label: 'pocp-approve-inconclusive' }), real, true],
      ['pocp-approve-coverage added', ctx({ action: 'labeled', label: 'pocp-approve-coverage' }), real, true],
      // Never passed to verify: the reporter applies it to the run it waited behind.
      ['pocp-approve-workflow added', ctx({ action: 'labeled', label: 'pocp-approve-workflow' }), real, false],
      ['pocp-approve-workflow removed', ctx({ action: 'unlabeled', label: 'pocp-approve-workflow' }), real, true],
      // With the status off there is no prediction, so a label run must re-run verify: waiting
      // for the old run would only make it later.
      ['pocp-approve-tests added, status off', ctx({ live: false, action: 'labeled', label: 'pocp-approve-tests' }), real, true],
      ['a push, status off', ctx({ live: false, action: 'synchronize' }), real, true],
    ];
    for (const [what, c, wantGroup, wantCancel] of cases) {
      assert.equal(evaluate(group, c), wantGroup, `${file}: ${what}: group`);
      assert.equal(evaluate(cancel, c), wantCancel, `${file}: ${what}: cancel-in-progress`);
    }
    // An ignored label event still gets a group of its own: it can't cancel or queue behind a real run.
    assert.equal(evaluate(group, ctx({ action: 'labeled', label: 'bug', run: 7 })), 'pocp-ignored-7', file);
    // Same name in another case is the same label to GitHub.
    assert.equal(evaluate(cancel, ctx({ action: 'labeled', label: 'POCP-Approve-Tests' })), false, file);
  }
});

// The label's run, once the run it waited behind has finished: the prediction must see that
// run's wait and skip verify, as for a label added after the run.
const SHA = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const WF = { id: 11, path: '.github/workflows/pocp.yml' };
const FIRST_RUN = '2026-11-07T10:00:00Z';
const LABELLED = '2026-11-07T10:03:00Z'; // while the first run was still going
const LABEL_RUN = '2026-11-07T10:03:01Z';
const ran = (n) => ({ name: n, conclusion: 'success' });
const skipped = (n) => ({ name: n, conclusion: 'skipped' });
const reviewOnlyWait = { status: 'completed', conclusion: 'success', steps: [ran(runMarker(7, BASE)), { name: 'verify', conclusion: 'failure' }, ran('needs-tests'), ran('approvable'), ran('verdict-needs-review'), skipped('verified'), ran('waiting'), skipped('inconclusive'), skipped('failed')] };
const verifiedJob = { status: 'completed', conclusion: 'success', steps: [ran(runMarker(7, BASE)), ran('verify'), ran('approval-tests'), ran('approval-policy'), ran('verified'), skipped('waiting'), skipped('inconclusive'), skipped('failed')] };

/** A fake GitHub whose first run reads as `states[i]` on the i-th time it is asked (the last one after). */
function fakeGh({ states, labels = ['pocp-approve-tests'], labelled = LABELLED, files = ['src/a.js'] }) {
  let asked = 0;
  const asGitHub = { head_branch: 'topic', head_repository: { full_name: 'o/r' }, pull_requests: [{ number: 7, head: { ref: 'topic', sha: SHA }, base: { ref: 'main', sha: BASE } }] };
  const first = () => states[Math.min(asked - 1, states.length - 1)];
  const get = async (url) => {
    if (url.endsWith('/pulls/7')) {
      asked++;
      return { number: 7, state: 'open', head: { sha: SHA, ref: 'topic', label: 'o:topic', repo: { full_name: 'o/r' } }, base: { sha: BASE, ref: 'main' }, labels: labels.map((name) => ({ name })), user: { login: 'author' }, changed_files: files.length };
    }
    if (url.endsWith('/actions/workflows/pocp.yml')) return WF;
    if (/\/collaborators\/maintainer\/permission$/.test(url)) return { permission: 'write' };
    if (/\/commits\/\w+$/.test(url)) return { parents: [{ sha: 'f'.repeat(40) }] };
    throw new Error(`unexpected GET ${url}`);
  };
  const list = async (url) => {
    const ok = (items) => ({ items, complete: true, reason: null });
    if (url.includes('/pulls?state=open')) return ok([{ number: 7, state: 'open', head: { sha: SHA } }]);
    if (url.includes('/pulls/7/files')) return ok(files.map((filename) => ({ filename })));
    if (url.includes(`/commits/${SHA}/pulls`) || url.includes('/pulls?state=all&head=o%3Atopic')) return ok([{ number: 7, state: 'open', head: { sha: SHA, label: 'o:topic' } }]);
    if (url.includes(`/workflows/${WF.id}/runs`)) {
      const s = first();
      return ok([
        { id: 100, workflow_id: WF.id, path: WF.path, event: 'pull_request', head_sha: SHA, repository: { full_name: 'o/r' }, ...asGitHub, status: s.status, conclusion: s.conclusion, created_at: FIRST_RUN, run_started_at: FIRST_RUN, run_attempt: 1 },
        { id: 200, workflow_id: WF.id, path: WF.path, event: 'pull_request', head_sha: SHA, repository: { full_name: 'o/r' }, ...asGitHub, status: 'in_progress', conclusion: null, created_at: LABEL_RUN, run_started_at: LABEL_RUN, run_attempt: 1 },
      ]);
    }
    const m = /\/actions\/runs\/(\d+)\/jobs/.exec(url);
    if (m) return ok(m[1] === '100' ? [{ name: 'verify', ...first().job }] : [{ name: 'verify', status: 'in_progress', conclusion: null, steps: [] }]);
    if (url.includes('/issues/7/events')) return ok(labels.map((l) => ({ event: 'labeled', label: { name: l }, actor: { login: 'maintainer' }, created_at: labelled })));
    throw new Error(`unexpected list ${url}`);
  };
  return { get, list, asked: () => asked };
}
const done = (job) => ({ status: 'completed', conclusion: 'success', job });
const going = { status: 'in_progress', conclusion: null, job: { status: 'in_progress', conclusion: null, steps: [ran(runMarker(7, BASE)), { name: 'verify', conclusion: null }] } };
const ask = (gh, extra = {}) => predictApproval(gh, { repository: 'o/r', sha: SHA, prNumber: 7, baseConfig: null, runId: 200, sleep: async () => {}, ...extra });

test('a label added during the first run counts once that run ends: its run skips verify, from the run it waited behind', async () => {
  const p = await ask(fakeGh({ states: [done(reviewOnlyWait)] }));
  assert.equal(p.skip, true, p.reason);
  assert.match(p.reason, /waited only for pocp-approve-tests, now given by a writer after this head's first run/);
});

test('the run waited behind still reads as underway for a moment: the prediction asks again, then skips', async () => {
  const gh = fakeGh({ states: [going, going, done(reviewOnlyWait)] });
  const p = await ask(gh, { attempts: 7 });
  assert.equal(p.skip, true, p.reason);
  assert.equal(gh.asked(), 3, 'asked until the run read as finished, no more');
});

test('a run still underway after every attempt: verify runs (never a skip on a run not finished)', async () => {
  const gh = fakeGh({ states: [going] });
  const p = await ask(gh, { attempts: 3 });
  assert.equal(p.skip, false);
  assert.match(p.reason, /still in_progress/);
  assert.equal(gh.asked(), 3);
  // One attempt (the default, as in older reporters): asked once.
  const once = fakeGh({ states: [going] });
  assert.equal((await ask(once)).skip, false);
  assert.equal(once.asked(), 1);
});

test('the run waited behind found a behaviour change: no skip, the label re-runs verify', async () => {
  const behaviour = { ...reviewOnlyWait, steps: reviewOnlyWait.steps.map((s) => (s.name === 'verdict-needs-review' ? { name: 'verdict-behavior-changed', conclusion: 'success' } : s)) };
  const p = await ask(fakeGh({ states: [done(behaviour)] }));
  assert.equal(p.skip, false, p.reason);
});

test('a label added before the head first ran still never counts, waited or not', async () => {
  const p = await ask(fakeGh({ states: [done(reviewOnlyWait)], labelled: '2026-11-07T09:59:00Z' }));
  assert.equal(p.skip, false, p.reason);
});

test('a run already verified this head with the label (two labels added at once): no second verify', async () => {
  const p = await ask(fakeGh({ states: [done(verifiedJob)], labels: ['pocp-approve-tests', 'pocp-approve-policy'] }));
  assert.equal(p.skip, true, p.reason);
  assert.match(p.reason, /verified with pocp-approve-tests, pocp-approve-policy/);
  // A verified run that relied on a label since removed is not green: verify runs.
  const gone = await ask(fakeGh({ states: [done(verifiedJob)], labels: ['pocp-approve-tests'] }));
  assert.equal(gone.skip, false, gone.reason);
});

test('a run that verified a CI change: the workflow label added afterwards skips verify; without it, no skip', async () => {
  const ci = ['.github/workflows/pocp.yml'];
  const plain = { ...verifiedJob, steps: verifiedJob.steps.filter((x) => !x.name.startsWith('approval-')) };
  const without = await ask(fakeGh({ states: [done(plain)], labels: [], files: ci }));
  assert.equal(without.skip, false, without.reason);
  assert.match(without.reason, /CI files changed/);
  const withLabel = await ask(fakeGh({ states: [done(plain)], labels: ['pocp-approve-workflow'], files: ci }));
  assert.equal(withLabel.skip, true, withLabel.reason);
  assert.match(withLabel.reason, /workflow approved with pocp-approve-workflow/);
  // Given before the head's first run: not this code's approval, so verify runs.
  const early = await ask(fakeGh({ states: [done(plain)], labels: ['pocp-approve-workflow'], files: ci, labelled: '2026-11-07T09:59:00Z' }));
  assert.equal(early.skip, false, early.reason);
});

test('the reporter decides the same way: while the first run is underway, pending; once it ends, green from it', () => {
  const facts = (first) => ({
    event_sha: SHA, repository: 'o/r', workflow: WF, ci_globs: workflowFiles(null), base_sha: BASE, head_prs: [7], incomplete: [],
    pr: { number: 7, state: 'open', head_sha: SHA, labels: ['pocp-approve-tests'], author: 'author' },
    files: [{ filename: 'src/a.js' }], changed_files: 1, label_events: [{ label: 'pocp-approve-tests', actor: 'maintainer', permission: 'write', created_at: LABELLED }], label_events_complete: true, force_pushes: [],
    runs: [{ id: 100, workflow_id: WF.id, path: WF.path, event: 'pull_request', head_sha: SHA, repository: 'o/r', status: first.status, conclusion: first.conclusion, created_at: FIRST_RUN, run_started_at: FIRST_RUN, run_attempt: 1, html_url: 'u', job: first.job }],
  });
  const during = decideStatus(facts(going));
  assert.equal(during.state, 'pending');
  assert.equal(during.underway, true);
  const after = decideStatus(facts(done(reviewOnlyWait)));
  assert.equal(after.state, 'success', after.reason);
  assert.equal(after.description, TEXT.approved);
});
