// `pocp approve` in local mode (ci.mode "local"): a person approves one held test change.
// It shows what changed and what the deep check found, asks one question, and saves a record
// tied to the content of that test change (engine/deep.js change_id): later commits don't
// reopen it, editing those tests again does. `pocp ship` lists every approval it relies on.
//
// It needs a real terminal and a typed word, and refuses when it can tell an agent is running
// it. That is a seat belt, not a lock: an agent on the same machine can get round it on
// purpose, or write the record itself (docs/THREAT-MODEL.md). The list in `pocp ship` is the
// backstop.
import os from 'node:os';
import * as g from './git.js';
import { deepState, deepStates } from './deep-queue.js';
import { dequeue, writeApproval, writeResult } from './deep-store.js';
import { LABEL_MEANS } from './explain.js';
import { holdReason, LOCAL_WHO_TEXT, terminalSafe } from './hold.js';
import { APPROVE_POLICY_LABEL, APPROVE_TESTS_LABEL } from './remedies.js';

/** The word a person types. */
export const APPROVE_WORD = 'approve';

// Variables coding agents set in the shells they run commands in.
const AGENT_VARS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_SANDBOX', 'CODEX_CI', 'CURSOR_AGENT', 'GEMINI_CLI', 'OPENCODE', 'CLINE_ACTIVE', 'AI_AGENT', 'AGENT'];
/** The variable that shows an agent is running this, or null. */
export function agentEnv(env = process.env) {
  return AGENT_VARS.find((k) => env[k] !== undefined && env[k] !== '' && env[k] !== '0') || null;
}

const short = (c) => c.slice(0, 9);
const idOf = (it) => it.change_id.slice(0, 8);

function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** The items `text` names: by the start of a test change's id, or of its commit's id. */
export function matchItems(items, text) {
  const t = String(text).toLowerCase();
  return items.filter((it) => it.change_id.startsWith(t) || it.commit.startsWith(t));
}

/** The closest id to a mistyped one, or null when nothing is close. */
export function didYouMean(items, text) {
  const t = String(text).toLowerCase();
  const scored = items.flatMap((it) => [[idOf(it), distance(t, idOf(it))], [short(it.commit), distance(t, short(it.commit).slice(0, Math.max(t.length, 1)))]]).sort((a, b) => a[1] - b[1]);
  return scored.length && scored[0][1] <= 3 ? scored[0][0] : null;
}

/** What changed in each file of a test change, in plain words. */
export function changeLines(root, it) {
  const parent = g.parentOf(root, it.commit);
  if (!parent) return it.files.map((f) => `${terminalSafe(f, 200)}: arrives with this commit, which has no parent`);
  const out = g.git(root, ['diff', '--numstat', '--no-renames', parent, it.commit, '--', ...it.files], { allowFail: true }) || '';
  const byFile = new Map(out.split('\n').filter(Boolean).map((l) => {
    const [added, removed, ...file] = l.split('\t');
    return [file.join('\t'), { added, removed }];
  }));
  const exists = (rev, f) => g.git(root, ['cat-file', '-e', `${rev}:${f}`], { allowFail: true }) !== null;
  return it.files.map((f) => {
    const n = byFile.get(f);
    const name = terminalSafe(f, 200);
    if (!n) return `${name}: changed`;
    if (!exists(parent, f)) return `${name}: a new file (${n.added} lines)`;
    if (!exists(it.commit, f)) return `${name}: deleted (${n.removed} lines)`;
    if (n.added === '-') return `${name}: changed (not text)`;
    return `${name}: ${n.removed} line(s) removed or changed, ${n.added} added`;
  });
}

/** What a person reads before the question. */
export function describeHeld(root, it) {
  if (it.policy) {
    return [
      `Change to POCP's settings held by POCP (id ${idOf(it)})`,
      `  commit: ${short(it.commit)} "${terminalSafe(it.subject, 72)}"`,
      `  what POCP found: ${terminalSafe(it.result.summary, 800)}`,
      `  to read it yourself: git show ${short(it.commit)} -- ${it.files.slice(0, 4).join(' ')}`,
      `Approving means: "${LABEL_MEANS[APPROVE_POLICY_LABEL]}". It does not mean "I reviewed the code".`,
    ];
  }
  const why = ['merge-edit', 'unrelated-history'].includes(it.result.verdict) ? null : holdReason(APPROVE_TESTS_LABEL, { verdict: it.result.verdict });
  return [
    `Test change held by POCP (id ${idOf(it)})`,
    `  commit: ${short(it.commit)} "${terminalSafe(it.subject, 72)}"`,
    '  what changed:',
    ...changeLines(root, it).map((l) => `    ${l}`),
    `  what POCP found: ${terminalSafe(it.result.summary, 800)}`,
    ...(why ? [`  why it is held: ${why}`] : []),
    `  to read it yourself: git show ${short(it.commit)} -- ${it.files.slice(0, 3).join(' ')}`,
    `Approving means: "${LABEL_MEANS[APPROVE_TESTS_LABEL]}". It does not mean "I reviewed the code".`,
  ];
}

/**
 * Approve one held test change. `id`: the start of its id or of its commit's (optional when
 * exactly one is held). `tty`: a person is at a terminal. `ask(question)` resolves to what they
 * typed. Returns { ok, approved?, code } where code says what happened: 'approved', 'declined',
 * 'nothing', 'several', 'unknown', 'not-held', 'no-terminal', 'agent', 'unfinished'.
 */
export async function approveLocal(engine, { id = null, tty = false, env = process.env, ask, say = () => {}, jobs, now = () => new Date().toISOString() } = {}) {
  const root = engine.root;
  const states = deepStates(engine);
  let target;
  if (id) {
    const hits = matchItems(states.items, id);
    if (hits.length > 1) {
      say(`"${terminalSafe(id, 40)}" matches ${hits.length} test changes: ${hits.map(idOf).join(', ')}. Give more of the id.`);
      return { ok: false, code: 'several' };
    }
    if (!hits.length) {
      const guess = didYouMean(states.items.filter((it) => it.state !== 'clean' && it.state !== 'approved'), id) || didYouMean(states.items, id);
      say(`No test change here has the id "${terminalSafe(id, 40)}".${guess ? ` Did you mean ${guess}?` : ''}`);
      const open = states.items.filter((it) => it.state === 'held');
      if (open.length) say(`Held now: ${open.map((it) => `${idOf(it)} (${short(it.commit)} "${terminalSafe(it.subject, 50)}")`).join(', ')}`);
      return { ok: false, code: 'unknown' };
    }
    [target] = hits;
  } else {
    const open = states.items.filter((it) => !['clean', 'approved'].includes(it.state));
    if (!open.length) {
      say('Nothing is waiting for your approval.');
      return { ok: true, code: 'nothing' };
    }
    if (open.length > 1) {
      say(`${open.length} test changes are open. Approve one at a time:`);
      for (const it of open) say(`  pocp approve ${idOf(it)}   ${short(it.commit)} "${terminalSafe(it.subject, 60)}" (${it.state === 'held' ? 'held' : `${it.check} not finished`})`);
      return { ok: false, code: 'several' };
    }
    [target] = open;
  }
  if (target.state === 'approved') {
    say(`Already approved by ${terminalSafe(target.approval.by || 'a person', 60)}: ${short(target.commit)} "${terminalSafe(target.subject, 60)}".`);
    return { ok: true, code: 'not-held' };
  }
  if (target.state === 'clean') {
    say(`Nothing to approve: the ${target.check} passed for ${short(target.commit)} "${terminalSafe(target.subject, 60)}".`);
    return { ok: true, code: 'not-held' };
  }
  // Never an approval of something nobody has checked: finish the deep check first.
  if (target.state !== 'held') {
    say(`The ${target.check} of ${short(target.commit)} "${terminalSafe(target.subject, 60)}" hasn't finished. Running it now, so you see what it finds before you decide...`);
    let record = null;
    try {
      record = await engine.deepCheck(target.commit, { jobs });
    } catch (err) {
      say(`It could not run: ${err?.message || err}`);
    }
    if (record) {
      writeResult(root, record);
      dequeue(root, target.commit);
    }
    target = deepState(engine, target.commit);
    if (target?.state === 'clean') {
      say('The check passed: nothing to approve.');
      return { ok: true, code: 'not-held' };
    }
    if (!target || target.state !== 'held') {
      say(`The check didn't finish${target?.result?.summary ? `: ${terminalSafe(target.result.summary, 400)}` : ''}. Nothing is known about the tests yet, so there is nothing to approve: run pocp ship again when the machine is less busy.`);
      return { ok: false, code: 'unfinished' };
    }
  }
  for (const line of describeHeld(root, target)) say(line);
  const agent = agentEnv(env);
  if (agent) {
    say(`Not approved: this is running under a coding agent (${agent} is set). ${LOCAL_WHO_TEXT}`);
    return { ok: false, code: 'agent' };
  }
  if (!tty || typeof ask !== 'function') {
    say(`Not approved: pocp approve needs a person at a terminal. ${LOCAL_WHO_TEXT}`);
    return { ok: false, code: 'no-terminal' };
  }
  const answer = String(await ask(`Type "${APPROVE_WORD}" to accept this ${target.policy ? 'change to the settings' : 'test change'}, or anything else to leave it held: `) ?? '').trim().toLowerCase();
  if (answer !== APPROVE_WORD) {
    say('Left held. Nothing was saved.');
    return { ok: false, code: 'declined' };
  }
  const by = g.git(root, ['config', '--get', 'user.name'], { allowFail: true }) || os.userInfo().username;
  const approved = writeApproval(root, { pocp: 1, change_id: target.change_id, commit: target.commit, files: target.files, verdict: target.result.verdict, summary: target.result.summary, by, at: now() });
  say(`Approved. pocp ship lists this approval every time it relies on it. ${target.policy ? 'Loosening the settings' : `Editing ${target.files.length > 1 ? 'these tests' : 'this test'}`} again will need a new one.`);
  return { ok: true, code: 'approved', approved };
}
