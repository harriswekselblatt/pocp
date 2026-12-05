// What the deep check leaves on this machine: its saved results, a person's approvals of test
// changes, and the queue of commits still to check. All of it lives in the repository's git
// folder (`<git common dir>/pocp/`), so every worktree of the repository sees the same records,
// nothing is ever committed, and a checkout of someone's branch can't bring records with it.
//
// These are plain files. Anything that can write to this machine as the same user (an agent
// included) can write one: local mode stops quiet weakening, not a determined cheat on the same
// machine (docs/THREAT-MODEL.md). `pocp ship` lists every record it relied on, so a forged one
// is at least in plain sight.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { git } from './git.js';

const HEX64 = /^[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** The folder the records live in for the repository at `root`. */
export function deepDir(root) {
  const common = git(root, ['rev-parse', '--git-common-dir']);
  return path.join(path.resolve(root, common), 'pocp');
}

function readJson(file) {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch {
    return null;
  }
}

/** Written whole or not at all: a reader never sees half a record. */
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
}

function names(dir) {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

// ------------------------------------------------------------------ deep results, by content

const resultFile = (root, key) => path.join(deepDir(root), 'deep', `${key}.json`);

/** The saved deep result under `key` (engine/deep.js deepInfo), or null. */
export function readResult(root, key) {
  if (!HEX64.test(String(key))) return null;
  const r = readJson(resultFile(root, key));
  return r && r.key === key && typeof r.passed === 'boolean' ? r : null;
}

/**
 * How many times a deep check that doesn't finish (its runs time out or hang, so too few planted
 * bugs are measured) is tried before it goes to a person. Until then it runs again later: the
 * background worker queues it again, and `pocp ship` runs it again. Each try counts once,
 * whoever ran it. After the last, it is held like any other finding (`pocp approve`).
 */
export const UNFINISHED_TRIES = 3;

/** True when an unfinished result has had its last try: a person decides now. */
export const triesUsed = (r) => Boolean(r?.unfinished) && (Number(r.tries) || 1) >= UNFINISHED_TRIES;

export function writeResult(root, record) {
  if (!HEX64.test(String(record?.key))) throw new Error('a deep result needs its key');
  // An unfinished result counts its tries: the one before it, if that didn't finish either, plus this.
  if (record.unfinished) {
    const prev = readResult(root, record.key);
    record = { ...record, tries: (prev?.unfinished ? Number(prev.tries) || 1 : 0) + 1 };
  }
  writeJson(resultFile(root, record.key), record);
  return record;
}

// ------------------------------------------------------------------ approvals, by content

const approvalFile = (root, id) => path.join(deepDir(root), 'approvals', `${id}.json`);

/** A person's approval of the test change with this id (engine/deep.js deepInfo), or null. */
export function readApproval(root, id) {
  if (!HEX64.test(String(id))) return null;
  const a = readJson(approvalFile(root, id));
  return a && a.change_id === id ? a : null;
}

export function writeApproval(root, record) {
  if (!HEX64.test(String(record?.change_id))) throw new Error('an approval needs the id of the test change it approves');
  writeJson(approvalFile(root, record.change_id), record);
  return record;
}

// ------------------------------------------------------------------ the queue

const queueDir = (root) => path.join(deepDir(root), 'deep-queue');

/** Queue `commit` for the deep check. False when it was already queued. */
export function enqueue(root, commit, { now = new Date().toISOString() } = {}) {
  if (!SHA.test(String(commit))) throw new Error(`not a commit id: ${commit}`);
  const file = path.join(queueDir(root), `${commit}.json`);
  if (fs.existsSync(file)) return false;
  writeJson(file, { commit, queued_at: now });
  return true;
}

/** The queued commits, oldest first: [{ commit, queued_at, started_at?, pid? }]. */
export function queued(root) {
  return names(queueDir(root))
    .map((n) => readJson(path.join(queueDir(root), n)))
    .filter((e) => e && SHA.test(String(e.commit)))
    .sort((a, b) => String(a.queued_at).localeCompare(String(b.queued_at)) || a.commit.localeCompare(b.commit));
}

/** Note on a queued commit that a worker has started on it (for `pocp status`). */
export function markStarted(root, commit, { pid = process.pid, now = new Date().toISOString() } = {}) {
  const file = path.join(queueDir(root), `${commit}.json`);
  const e = readJson(file);
  if (e) writeJson(file, { ...e, started_at: now, pid });
}

export function dequeue(root, commit) {
  if (!SHA.test(String(commit))) return;
  fs.rmSync(path.join(queueDir(root), `${commit}.json`), { force: true });
}
