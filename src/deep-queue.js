// The deep check's queue and its one background worker per repository.
//
// After a commit that left a test change "deep check pending" (guard-check.js DEEP_PENDING), the
// post-commit hook queues the commit and starts a worker if none is running. The worker takes
// commits oldest first, runs each one's deep check (engine/deep.js) one test suite at a time,
// and saves the result by content (deep-store.js). Across the machine, the check slot
// (machine-slots.js) already lets one pocp process run checks at a time; the worker gives its
// slot back after every suite, so a `pocp fix` in any session waits for one suite at most.
//
// Scheduling only: nothing here decides what a result means. A worker that dies leaves its
// commits queued; the next `pocp status`, `pocp fix` or commit starts another. Nothing waits on
// the queue forever: `pocp ship` runs whatever is still pending itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as g from './git.js';
import { deepDir, dequeue, enqueue, markStarted, queued, readApproval, readResult, writeResult } from './deep-store.js';
import { pidAlive, publishExclusive } from './store.js';
import { SLOT_ENV, yieldMachineSlot } from './machine-slots.js';
import { verifyBase } from './ci-github.js';

/** "off": never start a worker (the queue still fills; `pocp ship` runs it). "on": always. */
export const WORKER_ENV = 'POCP_DEEP_WORKER';
const BIN = fileURLToPath(new URL('../bin/pocp.js', import.meta.url));
// A worker touches its lock this often; one silent this long is taken for dead.
const HEARTBEAT_MS = 10_000;
const STALE_MS = 120_000;
/** At most this many commits are looked at when nothing says where the unshipped ones start. */
export const MAX_COMMITS = 200;

const lockFile = (root) => path.join(deepDir(root), 'deep-worker.json');
export const workerLog = (root) => path.join(deepDir(root), 'deep-worker.log');

/**
 * May a background worker start from here? Not inside a check (a test suite that commits must
 * not leave workers behind), not under a test runner or CI, and not when switched off.
 */
export function mayStartWorker(env = process.env) {
  const v = String(env[WORKER_ENV] || '').toLowerCase();
  if (v === 'off' || v === '0' || v === 'false') return false;
  if (v === 'on' || v === '1' || v === 'true') return true;
  if (env[SLOT_ENV] || env.NODE_TEST_CONTEXT) return false;
  return !(env.CI && env.CI !== '0' && String(env.CI).toLowerCase() !== 'false');
}

/** The live worker for this repository: { pid, since }, or null. */
export function liveWorker(root) {
  const file = lockFile(root);
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    const age = Date.now() - fs.statSync(file).mtimeMs;
    return pidAlive(Number(o.pid)) && age < STALE_MS ? { pid: Number(o.pid), since: o.since || null } : null;
  } catch {
    return null;
  }
}

function takeLock(root) {
  const file = lockFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const content = `${JSON.stringify({ pid: process.pid, since: new Date().toISOString() })}\n`;
  if (!publishExclusive(file, content)) {
    if (liveWorker(root)) return null;
    // Left by a worker that died: take it over.
    fs.rmSync(file, { force: true });
    if (!publishExclusive(file, content)) return null;
  }
  const beat = setInterval(() => {
    try {
      const now = new Date();
      fs.utimesSync(file, now, now);
    } catch { /* best effort */ }
  }, HEARTBEAT_MS);
  beat.unref?.();
  return {
    release() {
      clearInterval(beat);
      try {
        if (fs.readFileSync(file, 'utf8') === content) fs.rmSync(file, { force: true });
      } catch { /* already gone */ }
    },
  };
}

/**
 * Queue `rev` if its deep check is still to run: it has a pending test change, no saved result
 * and no approval. Returns { queued, info }.
 */
export function enqueueCommit(engine, rev = 'HEAD') {
  const info = engine.deepInfo(rev);
  if (!info.applies || info.merge) return { queued: false, info };
  if (readResult(engine.root, info.key) || readApproval(engine.root, info.change_id)) return { queued: false, info };
  return { queued: enqueue(engine.root, info.commit), info };
}

/**
 * Start a detached worker for this repository if commits are queued, none is running, and one
 * may start here. Returns true when it started one. Never throws: the queue is still there for
 * the next caller, and for `pocp ship`.
 */
export function kickWorker(root, { env = process.env } = {}) {
  try {
    if (!mayStartWorker(env) || !queued(root).length || liveWorker(root)) return false;
    fs.mkdirSync(deepDir(root), { recursive: true, mode: 0o700 });
    const log = fs.openSync(workerLog(root), 'a', 0o600);
    try {
      const child = spawn(process.execPath, [BIN, 'deep', 'work'], { cwd: root, detached: true, stdio: ['ignore', log, log], env: { ...env, [WORKER_ENV]: 'off' } });
      child.unref();
    } finally {
      fs.closeSync(log);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The worker: check every queued commit, oldest first, then exit. One per repository (a second
 * one finds the lock and returns { busy: true }). `jobs` 1: one test suite at a time.
 */
export async function runWorker(engine, { jobs = 1, write = () => {}, nice = true } = {}) {
  const root = engine.root;
  const lock = takeLock(root);
  if (!lock) return { busy: true, done: [] };
  const done = [];
  try {
    if (nice) {
      try { os.setPriority(10); } catch { /* not allowed here: run as is */ }
    }
    yieldMachineSlot();
    for (;;) {
      const next = queued(root).find((e) => !done.some((d) => d.commit === e.commit));
      if (!next) break;
      const { commit } = next;
      let outcome = 'skipped';
      try {
        const exists = g.git(root, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], { allowFail: true });
        const info = exists ? engine.deepInfo(commit) : null;
        if (info?.applies && !info.merge && !readResult(root, info.key)) {
          markStarted(root, commit);
          write(`${new Date().toISOString()} deep check ${commit.slice(0, 12)} started\n`);
          let record;
          try {
            record = await engine.deepCheck(commit, { jobs });
          } catch (err) {
            // Nothing is known about the tests: saved as not finished, so ship runs it again.
            record = { pocp: 1, key: info.key, change_id: info.change_id, commit, files: info.files, passed: false, unfinished: true, verdict: 'inconclusive', summary: `the deep check could not run: ${err?.message || err}`, at: new Date().toISOString() };
          }
          if (record) {
            writeResult(root, record);
            outcome = record.passed ? 'passed' : record.unfinished ? 'unfinished' : record.verdict;
          }
          write(`${new Date().toISOString()} deep check ${commit.slice(0, 12)} ${outcome}\n`);
        }
      } finally {
        dequeue(root, commit);
        done.push({ commit, outcome });
      }
    }
  } finally {
    lock.release();
  }
  return { busy: false, done };
}

// ------------------------------------------------------------------ what is still unshipped

const resolves = (root, rev) => g.git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { allowFail: true });
const shippedFile = (root, branch) => path.join(deepDir(root), 'shipped', `${encodeURIComponent(branch)}.json`);

/** The commit `pocp ship` last passed on this branch, or null. */
export function lastShipped(root, branch) {
  if (!branch) return null;
  try {
    const sha = JSON.parse(fs.readFileSync(shippedFile(root, branch), 'utf8')).commit;
    return resolves(root, sha);
  } catch {
    return null;
  }
}

export function markShipped(root, branch, commit) {
  if (!branch) return;
  fs.mkdirSync(path.dirname(shippedFile(root, branch)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(shippedFile(root, branch), `${JSON.stringify({ commit, at: new Date().toISOString() })}\n`, { mode: 0o600 });
}

/**
 * The commits on HEAD that nothing shows were shipped: not on the branch's upstream and not on
 * the base branch; on the base branch itself with no upstream, after the last commit `pocp ship`
 * passed there.
 * Oldest first, merges included: { commits, since: [what bounded it], capped }.
 */
export function unshippedCommits(engine, { head = 'HEAD' } = {}) {
  const root = engine.root;
  const branch = g.git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true }) || null;
  const cfg = engine.config();
  const since = [];
  const upstream = head === 'HEAD' ? g.git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { allowFail: true }) : null;
  if (upstream && resolves(root, upstream)) since.push(upstream);
  let base = null;
  try { base = verifyBase(root, cfg.ci?.branch || undefined); } catch { /* no default branch known */ }
  if (base && base !== branch && resolves(root, base) && !since.includes(base)) since.push(base);
  // Only when nothing else says where they start (the base branch itself, with no remote):
  // on a branch, everything since the base is looked at every time (saved results make it cheap).
  const shipped = head === 'HEAD' && !since.length ? lastShipped(root, branch) : null;
  if (shipped) since.push(shipped);
  return commitsBetween(root, since, head);
}

/** Commits reachable from `head` and from none of `since`, oldest first, at most MAX_COMMITS. */
export function commitsBetween(root, since, head = 'HEAD') {
  if (!resolves(root, head)) return { commits: [], since, capped: false };
  const out = g.git(root, ['rev-list', '--topo-order', `--max-count=${MAX_COMMITS + 1}`, head, '--not', ...since]) || '';
  const all = out.split('\n').filter(Boolean);
  return { commits: all.slice(0, MAX_COMMITS).reverse(), since, capped: all.length > MAX_COMMITS };
}

/**
 * Where one commit's test change stands. null when it has none that needs the deep check.
 * state: 'approved' (a person approved this exact test change), 'clean' (the deep check
 * passed), 'held' (it found something: a person decides), 'unfinished' (a run didn't finish:
 * it runs again), 'running', 'queued', or 'pending' (not checked and not queued).
 */
export function deepState(engine, commit, { queue = queued(engine.root), worker = liveWorker(engine.root) } = {}) {
  const root = engine.root;
  const info = engine.deepInfo(commit);
  if (!info.applies) return null;
  const subject = (g.git(root, ['log', '-1', '--format=%s', info.commit], { allowFail: true }) || '').slice(0, 72);
  // What to call the check: with planted bugs it is the deep check; in fast mode, the test check.
  const check = info.mutants > 0 ? 'deep check' : 'test check';
  const base = { commit: info.commit, subject, files: info.files, change_id: info.change_id, key: info.key, check, ...(info.merge ? { merge: true } : {}) };
  const approval = readApproval(root, info.change_id);
  if (approval) return { ...base, state: 'approved', approval };
  // A merge that edits tests itself: POCP can't run the check on it, so a person decides.
  if (info.merge) return { ...base, state: 'held', result: { passed: false, unfinished: false, verdict: 'merge-edit', summary: 'a merge commit changed these test files itself (they differ from every branch merged), which POCP can\'t check on its own' } };
  const result = readResult(root, info.key);
  if (result) return { ...base, state: result.passed ? 'clean' : result.unfinished ? 'unfinished' : 'held', result };
  const entry = queue.find((e) => e.commit === info.commit);
  if (entry) return { ...base, state: entry.started_at && worker && worker.pid === entry.pid ? 'running' : 'queued', queued_at: entry.queued_at };
  return { ...base, state: 'pending' };
}

/** deepState for every unshipped commit that has one: { items, since, capped }. */
export function deepStates(engine, opts = {}) {
  const { commits, since, capped } = opts.commits ? { commits: opts.commits, since: opts.since || [], capped: false } : unshippedCommits(engine, opts);
  const queue = queued(engine.root);
  const worker = liveWorker(engine.root);
  const items = commits.map((c) => deepState(engine, c, { queue, worker })).filter(Boolean);
  return { items, since, capped, worker };
}

const short = (c) => c.slice(0, 9);
const fileList = (files) => (files.length > 3 ? `${files.slice(0, 3).join(', ')} and ${files.length - 3} more` : files.join(', '));

/** One plain line per test change still open or decided, for `pocp status` and `pocp fix`. */
export function deepNoteLines(states) {
  const lines = [];
  for (const it of states.items) {
    const what = `${short(it.commit)} "${it.subject}" (${fileList(it.files)})`;
    if (it.state === 'clean') lines.push(`${it.check} passed: ${what}`);
    else if (it.state === 'approved') lines.push(`approved by ${it.approval.by || 'a person'}: ${what}`);
    else if (it.state === 'held') lines.push(`${it.check} HELD, needs your decision: ${what}: ${it.result.summary}. Read it, then approve or fix it: pocp approve ${it.change_id.slice(0, 8)}`);
    else if (it.state === 'unfinished') lines.push(`${it.check} didn't finish: ${what}: ${it.result.summary}. pocp ship runs it again`);
    else if (it.state === 'running') lines.push(`${it.check} running in the background: ${what}`);
    else if (it.state === 'queued') lines.push(`${it.check} queued: ${what}${states.worker ? '' : ' (no worker is running; pocp ship runs it now)'}`);
    else lines.push(`${it.check} pending: ${what} (pocp ship runs it now)`);
  }
  return lines;
}
