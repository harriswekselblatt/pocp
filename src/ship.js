// `pocp ship` and the pre-push hook: the gate "commits don't wait" moves the deep check to.
// Every commit about to leave this machine whose test change was committed as "deep check
// pending" must have a clean deep result or a person's approval of that exact test change.
// Whatever is still pending runs here, in the foreground, so nothing waits on the background
// queue forever. It checks; it never pushes.
//
// Local mode (ci.mode "local") refuses. With CI, the pull request's verify --rerun is the gate
// and a maintainer's label is the approval, which needs the push first: here it only says what
// it knows, and never refuses.
//
// The saved results and approvals it reads are files on this machine (deep-store.js): anything
// running as the same user can write one. So it lists every record it relied on, each time.
import * as g from './git.js';
import { commitsBetween, deepState, deepStates, liveWorker, markShipped, unshippedCommits } from './deep-queue.js';
import { dequeue, queued, readResult, writeResult } from './deep-store.js';
import { holdReason, LOCAL_WHO_TEXT, terminalSafe } from './hold.js';
import { APPROVE_TESTS_LABEL } from './remedies.js';

const short = (c) => c.slice(0, 9);
const fileList = (files) => (files.length > 3 ? `${files.slice(0, 3).join(', ')} and ${files.length - 3} more` : files.join(', '));
const when = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) : 'unknown time');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WAIT_POLL_MS = 1000;

/** The ranges a pre-push hook is asked about: git's stdin lines, for the remote named `remote`. */
export function prePushRanges(stdin, remote) {
  const out = [];
  for (const line of String(stdin || '').split('\n')) {
    const [, localSha, remoteRef, remoteSha] = line.trim().split(/\s+/);
    if (!localSha || /^0+$/.test(localSha)) continue; // nothing, or a branch being deleted
    // A new branch has nothing on the remote yet: everything none of the remote's branches has.
    const since = remoteSha && !/^0+$/.test(remoteSha) ? [remoteSha] : remote ? [`--remotes=${remote}`] : [];
    out.push({ head: localSha, since, ref: remoteRef || null });
  }
  return out;
}

/**
 * Check what is about to ship. `ranges`: [{ head, since }] (the pre-push hook's), or none for
 * "everything on HEAD nothing shows was shipped". `run` false only reports.
 * Returns { ok, enforcing, items, relied, held, open, commits, since, capped, ran }:
 *   items: every test change in range with its state (deep-queue.js deepState);
 *   relied: the saved results and approvals a "ready" rests on;
 *   held: what a person must decide; open: what didn't finish or wasn't run.
 */
export async function runShip(engine, { ranges = null, run = true, jobs, write = () => {}, mark = true } = {}) {
  const root = engine.root;
  const enforcing = engine.config().ci?.mode === 'local';
  let commits = [];
  let since = [];
  let capped = false;
  if (ranges) {
    for (const r of ranges) {
      const b = commitsBetween(root, (r.since || []).filter((s) => s.startsWith('--') || g.git(root, ['rev-parse', '--verify', '--quiet', `${s}^{commit}`], { allowFail: true })), r.head);
      commits.push(...b.commits.filter((c) => !commits.includes(c)));
      since.push(...b.since.filter((s) => !since.includes(s)));
      capped ||= b.capped;
    }
  } else ({ commits, since, capped } = unshippedCommits(engine));

  const ran = [];
  let states = deepStates(engine, { commits, since });
  if (run && enforcing) {
    for (const first of states.items) {
      let it = first;
      // The background worker is on this very commit: wait for it rather than run it twice.
      while (it.state === 'running') {
        write(`pocp ship: waiting for the background deep check of ${short(it.commit)}\n`);
        while (liveWorker(root) && !readResult(root, it.key) && queued(root).some((e) => e.commit === it.commit)) await sleep(WAIT_POLL_MS);
        it = deepState(engine, it.commit);
      }
      if (!['pending', 'queued', 'unfinished'].includes(it.state)) continue;
      write(`pocp ship: running the deep check of ${short(it.commit)} "${terminalSafe(it.subject, 72)}" now (${fileList(it.files)})\n`);
      let record;
      try {
        record = await engine.deepCheck(it.commit, { jobs });
      } catch (err) {
        record = { pocp: 1, key: it.key, change_id: it.change_id, commit: it.commit, files: it.files, passed: false, unfinished: true, verdict: 'inconclusive', summary: `the deep check could not run: ${err?.message || err}`, at: new Date().toISOString() };
      }
      if (record) {
        writeResult(root, record);
        dequeue(root, it.commit);
        ran.push({ commit: it.commit, outcome: record.passed ? 'passed' : record.unfinished ? 'unfinished' : record.verdict });
      }
    }
    states = deepStates(engine, { commits, since });
  }
  const items = states.items;
  const relied = items.filter((it) => it.state === 'clean' || it.state === 'approved');
  const held = items.filter((it) => it.state === 'held');
  const open = items.filter((it) => !['clean', 'approved', 'held'].includes(it.state));
  const ok = !enforcing || (held.length === 0 && open.length === 0);
  if (ok && enforcing && mark && !ranges) {
    const branch = g.git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true });
    if (branch) markShipped(root, branch, g.resolveRev(root, 'HEAD'));
  }
  return { ok, enforcing, items, relied, held, open, commits: commits.length, since, capped, ran };
}

const what = (it) => `${short(it.commit)} "${terminalSafe(it.subject, 72)}" (${fileList(it.files)})`;

/** Human output for a ship result. Every record a "ready" rests on is listed. */
export function formatShip(r) {
  const lines = [];
  const name = (s) => (/^[0-9a-f]{40,}$/.test(s) ? short(s) : s.replace(/^--remotes=/, 'the remote '));
  const scope = `${r.commits} commit(s)${r.since.length ? ` since ${r.since.map(name).join(', ')}` : ''}${r.capped ? ' (the newest only: nothing says where the unshipped ones start)' : ''}`;
  if (!r.enforcing) {
    lines.push(r.items.length ? `pocp ship: ${scope}; CI decides (its verify re-runs every check), so nothing is refused here` : `pocp ship: ${scope}; no test change is waiting`);
  } else if (r.ok) {
    lines.push(r.items.length ? `pocp ship: ready to push or merge: ${scope}, ${r.relied.length} test change(s) cleared` : `pocp ship: ready to push or merge: ${scope}, no test change among them`);
  } else {
    const parts = [r.held.length ? `${r.held.length} test change(s) need your decision` : '', r.open.length ? `${r.open.length} deep check(s) didn't finish` : ''].filter(Boolean);
    lines.push(`pocp ship: NOT ready: ${parts.join(', ')} (${scope})`);
  }
  for (const it of r.held) {
    lines.push(`  held: ${what(it)}`);
    lines.push(`    found: ${terminalSafe(it.result.summary, 600)}`);
    const why = holdReason(APPROVE_TESTS_LABEL, { verdict: it.result.verdict });
    if (why && it.result.verdict !== 'merge-edit') lines.push(`    why: ${why}`);
    lines.push(r.enforcing
      ? `    the one action: read the test change (git show ${short(it.commit)}), then either fix the tests in a new commit, or approve it yourself: pocp approve ${it.change_id.slice(0, 8)}`
      : '    CI will ask a maintainer to approve it');
  }
  if (r.held.length && r.enforcing) lines.push(`  ${LOCAL_WHO_TEXT}`);
  for (const it of r.open) {
    if (it.state === 'unfinished') lines.push(`  didn't finish: ${what(it)}: ${terminalSafe(it.result.summary, 400)}`, r.enforcing ? '    next: run pocp ship again when the machine is less busy; if it still can\'t finish, fix the hang or the check\'s time limit' : '    CI runs it again');
    else lines.push(`  ${it.state === 'running' ? 'running in the background' : it.state === 'queued' ? 'queued' : 'not checked yet'}: ${what(it)}${r.enforcing ? '' : ' (CI checks it)'}`);
  }
  for (const it of r.relied) {
    if (it.state === 'clean') lines.push(`  relied on: deep check passed, saved ${when(it.result.at)}: ${what(it)}`);
    else lines.push(`  relied on: approved by ${terminalSafe(it.approval.by || 'a person', 60)}, ${when(it.approval.at)}${it.approval.verdict ? ` (the deep check had found: ${it.approval.verdict})` : ''}: ${what(it)}`);
  }
  if (r.relied.length) lines.push('  These are records on this machine; if one surprises you, look before you push.');
  return lines.join('\n');
}
