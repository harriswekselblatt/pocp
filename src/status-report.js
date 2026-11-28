// `pocp status-report`: the trusted reporter (docs/STATUS.md). It runs in a privileged workflow
// (workflow_run) from the default branch's code, never the pull request's, and sets one commit
// status, `pocp`, on a pull request's current head. It removes the approval labels it finds stale.
//
// It never takes a run's word for anything it could have been made to say. A pull_request
// workflow runs the pull request's own copy of the workflow file, so a run's step results are
// trusted only when the pull request's diff changes no CI file. Everything is fetched fresh from
// GitHub's API on each call, so the order events arrive in doesn't matter.

import { ciProtects, DEFAULT_CI_FILES } from './store.js';
import { APPROVE_WORKFLOW_LABEL, sortLabels } from './explain.js';
import { approvedByWriter, CARRYABLE, carriedOver, COMPARE_FILES_CAP, gatherCarry, gatherLabelEvents, labelFreshness, listAll, MARKER_PREFIX } from './label-freshness.js';
import { HOLD_VERDICTS, holdStatus } from './hold.js';
import { commentEnabled, holdComment, upsertHoldComment } from './hold-comment.js';
import { gatherSticky, RECORD_PREFIXES, REVIEW_ONLY, STICKY } from './sticky-approval.js';

// The label rule lives in label-freshness.js, shared with verify.
export { CARRYABLE, carriedOver, COMPARE_FILES_CAP };

export const STATUS_CONTEXT = 'pocp';
export const WORKFLOW_PATH = '.github/workflows/pocp.yml';
export const VERIFY_JOB = 'verify';
// The label that approves a change to the CI files (explain.js names what it means).
export { APPROVE_WORKFLOW_LABEL };
// Marker steps the trusted workflow runs only when it passed that approval to verify.
export const APPROVAL_MARKERS = Object.freeze({
  'approval-tests': 'pocp-approve-tests',
  'approval-policy': 'pocp-approve-policy',
  'approval-inconclusive': 'pocp-approve-inconclusive',
  'approval-coverage': 'pocp-approve-coverage',
});
// Steps the trusted workflow runs for each label verify says it waits for (verify's `needs`
// output). On their own they choose the pending text only, never the state: without isolation a
// check can write the step's outputs, and a wrong list only names the wrong labels on a status
// that stays pending. With the approvable step (below) they also say which labels, all given,
// turn the wait green. A workflow without them gets the generic text.
export const NEEDS_MARKERS = Object.freeze({
  'needs-tests': 'pocp-approve-tests',
  'needs-policy': 'pocp-approve-policy',
  'needs-inconclusive': 'pocp-approve-inconclusive',
});
// The step the trusted workflow runs when verify said the wait is for approvals only, and its
// needs-* steps list every one (verify's `approvable` output), in a run whose checks were
// isolated. Isolation is what makes those outputs verify's own: an isolated check can't reach
// the runner's output files (src/isolate.js probes for it, and verify fails rather than run
// unisolated), and the workflow decides on isolation before any of the pull request's code
// runs. Only with this step do the needs-* steps count for more than the pending text: the
// labels they name, all given, turn the wait green without running verify again
// (approvedWait). A run without it is judged as before.
export const APPROVABLE_STEP = 'approvable';
// The step pocp.yml runs, instead of verify, when its prediction (status-report
// --predict-approval) found verify needn't run. Such a run evaluated nothing: set aside like a
// skipped run, so the run already waiting decides (approvedWait).
// The approvals a wait may turn green on without a new run. pocp-approve-tests accepts exactly
// the test-change findings the waiting run listed; nothing else about the run changes.
export const FAST_PATH_LABELS = new Set(['pocp-approve-tests']);
export const APPROVED_WITHOUT_RUN_STEP = 'approved-without-run';
export function approvedWithoutRun(run) {
  const job = run?.job;
  return Boolean(run && run.status === 'completed' && job && job.status === 'completed'
    && stepOf(job, APPROVED_WITHOUT_RUN_STEP)?.conclusion === 'success' && stepOf(job, 'verify')?.conclusion === 'skipped');
}
// GitHub's "list pull request files" returns at most this many files. A list that reaches it may
// be missing the rest, so it never shows that no CI file changed.
export const FILES_CAP = 3000;

/**
 * The name of the step the trusted workflow runs first, saying which pull request and base the
 * run evaluated. A head commit can belong to several pull requests, each judged by its own base's
 * rules, so a run counts only for the pull request and base it names.
 */
export const runMarker = (number, baseSha) => `pocp-run pr-${number} base-${baseSha}`;

export const TEXT = Object.freeze({
  verified: 'Verified: required checks passed on this code.',
  approved: 'Verified: required checks passed on this code, and a maintainer approved what it waited for.',
  waiting: "Waiting for a maintainer's approval. See the verify run for what's needed.",
  inconclusive: "Inconclusive: a check didn't finish. Re-run it, or a maintainer approves.",
  failed: 'Not verified: see the verify run.',
  pending: 'Waiting for verify.',
  approvalGone: 'An approval this result relied on was removed: approve again.',
  incomplete: "Not verified: GitHub's data for this pull request was incomplete. Re-run, or split a very large pull request.",
  sharedHead: 'Another open pull request has this same head commit, and a status is per commit: close all but one.',
  unidentified: "The newest verify run doesn't say which pull request it checked: re-run it.",
  outdated: 'pocp.yml is older than this reporter: update it (pocp init --github --force) and re-run.',
  stale: 'The pull request changed while its status was decided: deciding again.',
  approvalUnverified: 'An approval label was added before this commit, or by someone without write access: re-apply it after reviewing the new commits.',
  foreignHead: "Another pull request, open or closed, had this head commit, so its runs can't be told from this one's: push a new commit.",
});


/**
 * The pending text for a pull request that waits only for labels: why, in a few fixed words, and
 * the one command that adds them all, within GitHub's 140 characters (hold.js holdStatus).
 */
export function waitingText(labels, { number, repository, verdict = null } = {}) {
  return (labels?.length && holdStatus(labels, { number, repository, verdict })) || TEXT.waiting;
}

/** The verdict-* steps (pocp.yml): what the test guard found, from verify's approval file. */
export const VERDICT_STEPS = Object.freeze(Object.fromEntries(HOLD_VERDICTS.map((v) => [`verdict-${v}`, v])));

/**
 * What the test guard found, as the run's verdict-* steps say, or null. Trusted only with the
 * approvable step (the same file, which isolated checks can't reach) and exactly one verdict
 * step: otherwise a check could have set it. Words only: it never changes a state.
 */
export function runVerdict(job) {
  if (stepOf(job, APPROVABLE_STEP)?.conclusion !== 'success') return null;
  const hit = Object.keys(VERDICT_STEPS).filter((step) => stepOf(job, step)?.conclusion === 'success');
  return hit.length === 1 ? VERDICT_STEPS[hit[0]] : null;
}

/** Whether a status description is a wait for labels (either wording). */
export const isWaitingText = (d) => d === TEXT.waiting || String(d || '').startsWith('Waiting for approval');

/** The labels a run's needs-* steps say verify waits for. */
export function runNeeds(job) {
  return Object.entries(NEEDS_MARKERS).filter(([step]) => stepOf(job, step)?.conclusion === 'success').map(([, label]) => label);
}

/** The CI files a pull request may not change without a maintainer (the base's ci.files, defaults always included). */
export function workflowFiles(baseConfig) {
  return [...new Set([...DEFAULT_CI_FILES, ...(baseConfig?.ci?.files || [])])];
}

/**
 * Changed paths (including the old path of a rename) that are CI files: they match `globs` and
 * no `except` glob (the base's ci.files_except), which never exempts a CI definition (ciProtects).
 */
export function changedWorkflowFiles(files, globs, except = []) {
  const hit = new Set();
  const ci = { files: globs, files_except: except };
  for (const f of files || []) for (const p of [f.filename, f.previous_filename]) if (p && ciProtects(p, ci, { withDefaults: true })) hit.add(p);
  return [...hit].sort();
}

const stepOf = (job, name) => (job?.steps || []).find((s) => s.name === name);
const ran = (step) => Boolean(step && step.conclusion && step.conclusion !== 'skipped');

/** The verify job's key steps as "name=conclusion", for the log. */
export function stepSummary(job) {
  if (!job) return 'no verify job';
  const names = ['verify', 'verified', 'waiting', 'inconclusive', 'failed'];
  return `job ${job.status || '?'}/${job.conclusion || '?'}: ${names.map((n) => `${n}=${stepOf(job, n)?.conclusion ?? 'missing'}`).join(' ')}`;
}

/**
 * What one completed run of the trusted workflow says, from its verify job's steps alone.
 * Returns { outcome: verified|waiting|inconclusive|failed|unreadable|outdated, approvals: [labels] }.
 * "unreadable": GitHub hasn't returned complete step data (no job, the job not completed, a key
 * step missing or without a result). Seen live: the run was reported completed while its job's
 * steps weren't readable yet. That's a wait (pending), never a success and never a failure.
 * Complete data that matches no known pattern is "failed": unknown never reads as success.
 */
export function readRun(job) {
  const verify = stepOf(job, 'verify');
  const failed = stepOf(job, 'failed');
  const waiting = stepOf(job, 'waiting');
  const inconclusive = stepOf(job, 'inconclusive');
  const approvals = Object.entries(APPROVAL_MARKERS).filter(([step]) => stepOf(job, step)?.conclusion === 'success').map(([, label]) => label);
  // verify keeps going on failure (continue-on-error), and `verified` runs only when its exit
  // status was 0. That exit status is the only part of the run the pull request's checks can't
  // write, so green comes from `verified` alone; the other three steps only choose between
  // waiting, inconclusive and failed. A run without every one of these steps is from a workflow
  // older than this reporter (or GitHub left a step out): never green, never guessed.
  const verified = stepOf(job, 'verified');
  if (job && job.status === 'completed' && Array.isArray(job.steps) && job.steps.length && [verify, verified, failed, waiting, inconclusive].some((st) => !st)) return { outcome: 'outdated', approvals };
  const keySteps = [verify, verified, failed, waiting, inconclusive];
  if (!job || (job.status && job.status !== 'completed') || !job.conclusion || keySteps.some((st) => !st || !st.conclusion)) return { outcome: 'unreadable', approvals };
  const others = [failed, waiting, inconclusive].filter(ran).length;
  if (ran(verified)) return { outcome: others === 0 && verified.conclusion === 'success' && job.conclusion === 'success' ? 'verified' : 'failed', approvals };
  if (ran(failed) || others !== 1) return { outcome: 'failed', approvals };
  return { outcome: ran(waiting) ? 'waiting' : 'inconclusive', approvals };
}

/**
 * Which pull request and base a run says it evaluated:
 * - "other": its one marker names another pull request or base. Only this lets an older run
 *   speak instead: the newer run was about something else.
 * - "match": its one marker names this pull request and base, and succeeded.
 * - "unknown": anything else. No steps yet, no marker (a workflow older than the marker, or a
 *   run that failed or was cancelled before reaching it), a marker without a result, a failed
 *   marker, more than one marker. A newer run that might be this pull request's evaluation is
 *   never skipped in favour of an older success: unknown is a wait, never a match.
 */
export function runIdentity(job, number, baseSha) {
  if (!job || !Array.isArray(job.steps) || !job.steps.length) return 'unknown';
  const markers = job.steps.filter((s) => String(s.name || '').startsWith(MARKER_PREFIX));
  if (markers.length !== 1) return 'unknown';
  if (markers[0].name !== runMarker(number, baseSha)) return 'other';
  return markers[0].conclusion === 'success' ? 'match' : 'unknown';
}

/**
 * Whether a run of the trusted workflow on this head can be this pull request's own run, from
 * GitHub's records rather than its steps. The marker is a step name, and a pull_request run
 * executes the workflow file of its merge with the base: another pull request with the same head
 * commit, against a branch whose pocp.yml someone with write access edited, gets a run with the
 * same workflow id, path and head that names this pull request in its steps. So:
 * - "other": the run is for another branch or repository (another pull request opened from its
 *   own branch at this commit), or its pull_requests list names other pull requests and not this
 *   one. Set aside, like a marker naming another pull request.
 * - "unattributed" (with why): it can't be told apart. Its pull_requests list names this pull
 *   request against another base, or other pull requests too; it doesn't say its branch;
 *   another pull request, open, closed or merged, has this head commit, or was open from the same
 *   branch when the run was created (`link.others`, from headPulls); or those lists couldn't be
 *   read whole (`link.complete`). GitHub's pull_requests lists the open pull
 *   requests that match the run now, not the one that started it (a closed pull request's runs
 *   list none), so it never vouches on its own: the head's own list of pull requests is needed
 *   for every run.
 * - "this": none of the above.
 */
export function runAttribution(run, { number, baseRef = null, headRef = null, headRepo = null, link = null }) {
  const no = (why, foreign = false) => ({ kind: 'unattributed', why, foreign });
  if (headRef) {
    if (!headRepo) return no("GitHub didn't say the pull request's head repository");
    if (!run.head_branch || !run.head_repository) return no(`run ${run.id} doesn't say which branch it ran for`);
    if (run.head_branch !== headRef || run.head_repository !== headRepo) return { kind: 'other' };
  }
  const listed = run.pull_requests || [];
  if (listed.length) {
    const mine = listed.filter((p) => p.number === number);
    if (!mine.length) return { kind: 'other' };
    const others = listed.filter((p) => p.number !== number).map((p) => `#${p.number}`);
    if (others.length) return no(`run ${run.id} is also tied to ${others.join(', ')}`);
    if (baseRef && mine.some((p) => p.base_ref !== baseRef)) return no(`run ${run.id} names #${number} against ${mine.map((p) => p.base_ref || '(no base)').join(', ')}, not ${baseRef}`);
  }
  if (!link || !link.complete) return no(`couldn't list every pull request with head ${short(run.head_sha)}${link?.reason ? ` (${link.reason})` : ''}`);
  // A rival: another pull request with this head, or one from the same branch that was open when
  // the run was created (a re-run keeps its run's creation time). A missing time is a rival.
  const at = String(run.created_at || '');
  const openAt = (p) => !at || !p.created_at || (String(p.created_at) <= at && (p.state === 'open' || !p.closed_at || String(p.closed_at) >= at));
  const rivals = (link.others || []).filter((p) => p.head_sha === run.head_sha || (p.same_branch && openAt(p)));
  if (rivals.length) return no(`${rivals.map((p) => `#${p.number} (${p.state}) ${p.head_sha === run.head_sha ? `also had head ${short(run.head_sha)}` : `was open from the same branch when run ${run.id} was created`}`).join('; ')}, so the run may be ${rivals.length > 1 ? 'theirs' : 'that pull request\'s'}`, true);
  return { kind: 'this' };
}

// Every step the trusted workflow runs to evaluate a pull request.
const POCP_STEPS = new Set(['verify', 'verified', 'waiting', 'inconclusive', 'failed', APPROVABLE_STEP, ...Object.keys(APPROVAL_MARKERS), ...Object.keys(NEEDS_MARKERS), ...HOLD_VERDICTS.map((v) => `verdict-${v}`)]);

/**
 * Whether a run that waits only for approvals now has every one, so the wait is as good as a
 * re-run with those labels (which would pass: verify's `approvable` means nothing else blocks).
 * Each label the run waits for, and each it already relied on, must be on the pull request and
 * have been given by a writer after this head's first run (labelFreshness), exactly as for a
 * run verified with labels. Returns { ok, labels } or { ok: false, why }.
 */
export function approvedWait(facts, run, sha) {
  const job = run?.job;
  if (stepOf(job, APPROVABLE_STEP)?.conclusion !== 'success') return { ok: false, why: 'the run does not say it waits for approvals only (no approvable step)' };
  const needed = runNeeds(job);
  if (!needed.length) return { ok: false, why: 'the run names no approval it waits for' };
  // Only test-change approvals: a policy approval changes which rules judge the run, and an
  // inconclusive one is for a check that didn't finish, so both are decided by a new run.
  const other = needed.filter((l) => !FAST_PATH_LABELS.has(l));
  if (other.length) return { ok: false, why: `${other.join(', ')} is decided by a new run` };
  // Only a review-only hold (the old tests still pass on the new code): a behaviour change, or
  // a run that doesn't say (an older workflow), is decided by a new run with the label.
  const verdict = runVerdict(job);
  if (needed.includes('pocp-approve-tests') && verdict !== REVIEW_ONLY) return { ok: false, why: `the test guard found ${verdict || 'no verdict this reporter can read'}, so a new run with the label decides` };
  const labels = sortLabels([...new Set([...needed, ...readRun(job).approvals])]);
  const missing = labels.filter((l) => !facts.pr.labels.includes(l));
  if (missing.length) return { ok: false, why: `${missing.join(', ')} not given` };
  const unauthorized = labels.filter((l) => !labelFreshness(facts, l, sha).ok);
  if (unauthorized.length) return { ok: false, why: `${unauthorized.join(', ')} last applied by someone without write access, before this head's first run, before a force-push, or not readable` };
  return { ok: true, labels };
}
const isPocpStep = (s) => POCP_STEPS.has(s.name) || [MARKER_PREFIX, ...RECORD_PREFIXES].some((p) => String(s.name || '').startsWith(p));

/**
 * Whether a run was cancelled before its verify job evaluated anything: the run and its verify
 * job both finished cancelled, and none of the workflow's own steps has a result other than
 * skipped (a job cancelled while queued has no steps at all). Seen live: adding several approval
 * labels at once starts a run per label, and the concurrency group cancels all but one. Such a
 * run says nothing, like a skipped one. A run whose marker or verify step has any result (even
 * cancelled, or none yet) may have been this pull request's evaluation, so it still counts, and
 * a run with no verify job (not created, or the job list unreadable) is never called silent.
 */
export function cancelledBeforeVerify(run) {
  const job = run?.job;
  if (!run || run.status !== 'completed' || run.conclusion !== 'cancelled') return false;
  if (!job || job.status !== 'completed' || job.conclusion !== 'cancelled' || !Array.isArray(job.steps)) return false;
  return job.steps.filter(isPocpStep).every((s) => s.conclusion === 'skipped');
}

/** Why the pull request's file list can't show which files changed, or null when it's complete. */
export function filesIncomplete(files, changedFiles) {
  const n = (files || []).length;
  if (!Number.isInteger(changedFiles) || changedFiles < 0) return "GitHub didn't say how many files the pull request changes";
  if (n >= FILES_CAP) return `the file list reached GitHub's limit of ${FILES_CAP} files`;
  if (n !== changedFiles) return `the file list has ${n} files, but the pull request changes ${changedFiles}`;
  if (new Set(files.map((f) => f.filename)).size !== n) return 'the file list repeats a file';
  return null;
}

/**
 * The status for a pull request's current head. Pure: everything comes from `facts`, which
 * gather() fetches. Returns { write: false, reason } when nothing should be written, else
 * { write: true, sha, state, description, target_url, reason }.
 *
 * facts: {
 *   event_sha,                     the head the triggering event was about
 *   pr: { number, state, head_sha, labels: [names], author } | null,
 *   base_sha,                      the pull request's current base commit
 *   changed_files,                 how many files GitHub says the pull request changes
 *   head_prs: [numbers],           every open pull request whose head is this commit
 *   incomplete: [reasons],         API lists that may be missing items (cut short, errored)
 *   workflow_approver,             "independent" (default: not the author) or "any-writer"
 *   workflow: { id, path },        the trusted workflow, by path on the default branch
 *   repository,                    "owner/name"
 *   files: [{ filename, previous_filename }],  the pull request's diff from its merge base
 *   ci_globs,                      workflowFiles(base config)
 *   ci_except,                     the base's ci.files_except (never exempts a CI definition)
 *   runs: [{ id, workflow_id, path, event, head_sha, repository, status, conclusion, created_at, run_started_at, run_attempt, html_url, job }],
 *                                  only runs gather() tied to this pull request (runAttribution)
 *   unattributed: [{ id, why, foreign }],  runs on this head it couldn't tie to it: pending
 *   label_events: [{ label, actor, permission, created_at }],  "labeled" events of approval labels
 *   label_events_complete,         whether every event was read (approvals need it)
 * }
 */
export function decideStatus(facts) {
  const { pr } = facts;
  const incomplete = [...(facts.incomplete || [])];
  if (!pr) {
    // The open pull requests couldn't all be read, so one with this head may be missing: hold
    // the commit at pending rather than leave an older status standing.
    if (incomplete.length && facts.event_sha) return { write: true, sha: facts.event_sha, state: 'pending', description: TEXT.incomplete, target_url: null, reason: `couldn't find the pull request: ${incomplete.join('; ')}` };
    return { write: false, reason: `no open pull request has head ${short(facts.event_sha)}` };
  }
  if (pr.state !== 'open') return { write: false, reason: `pull request #${pr.number} is ${pr.state}` };
  if (facts.event_sha && pr.head_sha !== facts.event_sha) {
    return { write: false, reason: `pull request #${pr.number} moved to ${short(pr.head_sha)}; ${short(facts.event_sha)} is no longer its head` };
  }
  const sha = pr.head_sha;
  const status = (state, description, reason, run) => ({ write: true, sha, state, description, target_url: run?.html_url || null, reason });

  // Everything below needs complete data. Anything missing, cut short or inconsistent is
  // pending, whatever labels are on: an approval can't stand in for data nobody has seen.
  if (!facts.base_sha) incomplete.push("GitHub didn't say what the pull request's base is");
  const filesGap = filesIncomplete(facts.files, facts.changed_files);
  if (filesGap) incomplete.push(filesGap);
  if (!(facts.head_prs || []).includes(pr.number)) incomplete.push(`the list of open pull requests doesn't show #${pr.number} with head ${short(sha)}`);
  if (incomplete.length) return status('pending', TEXT.incomplete, `incomplete data: ${incomplete.join('; ')}`, null);
  // A commit status belongs to the commit, so every pull request with this head shows it. Green
  // for one would be green for all, each judged by a different base: never green while shared.
  const others = facts.head_prs.filter((n) => n !== pr.number);
  if (others.length) return status('pending', TEXT.sharedHead, `open pull requests ${[pr.number, ...others].map((n) => `#${n}`).join(', ')} share head ${short(sha)}`, null);

  // Only runs of the trusted workflow, for this repository's pull_request event, on this head.
  const ofHead = (facts.runs || [])
    .filter((r) => r.workflow_id === facts.workflow.id && r.path === facts.workflow.path)
    .filter((r) => r.event === 'pull_request' && r.repository === facts.repository && r.head_sha === sha)
    // A run whose verify job was skipped (a label event the workflow ignores) says nothing.
    .filter((r) => r.conclusion !== 'skipped' && !(r.job && r.job.conclusion === 'skipped'))
    // Nor does a run cancelled before its verify job evaluated anything (cancelledBeforeVerify),
    // or one whose prediction found verify needn't run (approvedWithoutRun).
    .filter((r) => !cancelledBeforeVerify(r) && !approvedWithoutRun(r));
  // A run still queued or running (a new run, or a re-run attempt of an older one) may replace
  // what finished before it: wait for it. Which pull request it is for isn't readable yet.
  const underway = ofHead.filter((r) => r.status !== 'completed');
  // The newest attempt decides: a re-run's attempt starts after its run was created.
  const at = (r) => String(r.run_started_at || r.created_at);
  const runs = ofHead.filter((r) => r.status === 'completed')
    .sort((a, b) => at(a).localeCompare(at(b)) || String(a.created_at).localeCompare(String(b.created_at)) || (a.run_attempt || 1) - (b.run_attempt || 1) || a.id - b.id);
  // From the newest back: skip runs that say they evaluated another pull request or base; stop
  // at the first that evaluated this one, or at one that doesn't say (runIdentity).
  let newest = null;
  let unknown = null;
  for (const r of [...runs].reverse()) {
    const id = runIdentity(r.job, pr.number, facts.base_sha);
    if (id === 'other') continue;
    if (id === 'unknown') unknown = r;
    else newest = r;
    break;
  }

  const changed = changedWorkflowFiles(facts.files, facts.ci_globs || workflowFiles(null), facts.ci_except || []);
  let via = '';
  if (changed.length) {
    // The run's steps come from the pull request's own workflow: not evidence until a
    // maintainer has reviewed that workflow. pocp-approve-workflow approves only the workflow
    // change: after it, the run is judged by every rule below, exactly like any other run, so
    // anything else it still waits for (tests, policy, a check that didn't finish) stays pending.
    const independent = (facts.workflow_approver || 'independent') === 'independent';
    const lastWorkflowLabel = (facts.label_events || []).filter((e) => e.label === APPROVE_WORKFLOW_LABEL).sort((x, y) => String(x.created_at).localeCompare(String(y.created_at))).at(-1);
    const approved = pr.labels.includes(APPROVE_WORKFLOW_LABEL) && approvedByWriter(facts, APPROVE_WORKFLOW_LABEL, sha)
      && (!independent || (lastWorkflowLabel?.actor && pr.author && lastWorkflowLabel.actor !== pr.author));
    if (!approved) {
      // Every label at once: the workflow label, and whatever the newest run says verify waits
      // for (text only: this run's steps aren't trusted, and the status stays pending).
      const also = newest || unknown ? runNeeds((newest || unknown).job) : [];
      const labels = sortLabels([APPROVE_WORKFLOW_LABEL, ...also]);
      return { ...status('pending', waitingText(labels, { number: pr.number, repository: facts.repository }), `CI files changed (${changed.join(', ')}), so the run's results aren't trusted until ${independent ? 'a writer other than the author' : 'a writer'} adds ${APPROVE_WORKFLOW_LABEL} after this head's first run`, newest), hold: { labels, workflow_files: changed } };
    }
    via = `; CI files changed (${changed.join(', ')}), workflow approved with ${APPROVE_WORKFLOW_LABEL}`;
  }

  // A run gather() couldn't tie to this pull request (runAttribution) may be another's, made to
  // name this one: never evidence, and never set aside for an older run either.
  const unattributed = facts.unattributed || [];
  if (unattributed.length) {
    const why = [...new Set(unattributed.map((u) => u.why))].join('; ');
    return status('pending', unattributed.some((u) => u.foreign) ? TEXT.foreignHead : TEXT.incomplete, `run ${unattributed.map((u) => u.id).join(', ')} can't be tied to #${pr.number}: ${why}${via}`, null);
  }
  if (underway.length) return { ...status('pending', TEXT.pending, `run ${underway.map((r) => r.id).join(', ')} of ${facts.workflow.path} for ${short(sha)} is still ${underway[0].status || 'running'}${via}`, underway[0]), underway: true };
  if (unknown) {
    // Steps not returned yet may still come: fetch again. Complete steps without a usable marker
    // (an older workflow, or a run that stopped before the marker) won't change: re-run or update.
    const settled = unknown.job?.status === 'completed' && Array.isArray(unknown.job.steps) && unknown.job.steps.length > 0;
    if (settled) return status('pending', TEXT.unidentified, `run ${unknown.id} doesn't say which pull request and base it evaluated (${stepSummary(unknown.job)})${via}`, unknown);
    return { ...status('pending', TEXT.pending, `run ${unknown.id}'s steps aren't readable yet (${stepSummary(unknown.job)})${via}`, unknown), unreadable: true };
  }
  if (!newest) return status('pending', TEXT.pending, `no completed run of ${facts.workflow.path} for #${pr.number} on base ${short(facts.base_sha)} at ${short(sha)} yet`, null);
  // The newest evaluation was cancelled: what finished before it is no longer the latest word.
  if (newest.conclusion === 'cancelled' || newest.job?.conclusion === 'cancelled') return status('pending', TEXT.pending, `run ${newest.id} was cancelled${via}`, newest);
  const { outcome, approvals } = readRun(newest.job);
  if (outcome === 'outdated') return status('pending', TEXT.outdated, `run ${newest.id} lacks a step this reporter needs (${stepSummary(newest.job)})${via}`, newest);
  if (outcome === 'unreadable') return { ...status('pending', TEXT.pending, `run ${newest.id}'s steps aren't readable yet (${stepSummary(newest.job)})${via}`, newest), unreadable: true };
  if (outcome === 'verified') {
    const gone = approvals.filter((l) => !pr.labels.includes(l));
    if (gone.length) return status('pending', TEXT.approvalGone, `run ${newest.id} relied on ${gone.join(', ')}, which is no longer on the pull request${via}`, newest);
    // A label is only as good as who put it there: GitHub lets roles without write access
    // (triage) manage labels. Each approval the run used must have been applied last by a
    // writer, after this head's first run (so it was given for this code).
    const unauthorized = approvals.filter((l) => !labelFreshness(facts, l, sha).ok);
    if (unauthorized.length) return status('pending', TEXT.approvalUnverified, `run ${newest.id} relied on ${unauthorized.join(', ')}, last applied by someone without write access, before this head's first run, before a force-push, or not readable${via}`, newest);
    const carried = approvals.filter((l) => labelFreshness(facts, l, sha).how === 'carried');
    const sticky = approvals.filter((l) => labelFreshness(facts, l, sha).how === 'sticky');
    const how = `${carried.length ? `; ${carried.join(', ')} carried over from ${short(facts.carry.from_sha)} (a clean merge of the base into it)` : ''}${stickyText(facts, sticky)}`;
    return status('success', TEXT.verified, `run ${newest.id} verified${approvals.length ? ` with ${approvals.join(', ')}` : ''}${how}${via}`, newest);
  }
  if (outcome === 'failed') return status('failure', TEXT.failed, `run ${newest.id} failed (${stepSummary(newest.job)})${via}`, newest);
  // A wait for approvals only, now given: green from this run, without running verify again.
  // Only a wait (code 4); an inconclusive run is decided by a run that finishes.
  const given = outcome === 'waiting' ? approvedWait(facts, newest, sha) : { ok: false };
  if (given.ok) return status('success', TEXT.approved, `run ${newest.id} waited only for ${given.labels.join(', ')}, now given by a writer after this head's first run${stickyText(facts, given.labels.filter((l) => labelFreshness(facts, l, sha).how === 'sticky'))}${via}`, newest);
  if (outcome === 'waiting') {
    const labels = runNeeds(newest.job);
    // A run from an unapproved CI change returned above, so this run's own steps are the base's.
    const verdict = runVerdict(newest.job);
    return { ...status('pending', waitingText(labels, { number: pr.number, repository: facts.repository, verdict }), `run ${newest.id} is waiting${via}${verdict ? `; test guard: ${verdict}` : ''}`, newest), ...(labels.length ? { hold: { labels: sortLabels(labels), workflow_files: [], verdict } } : {}) };
  }
  return status('pending', TEXT[outcome], `run ${newest.id} is ${outcome}${via}`, newest);
}

const short = (sha) => (sha ? String(sha).slice(0, 12) : '(none)');
// For the reason: which approvals were given for an earlier head with the same own changes.
const stickyText = (facts, labels) => labels.map((l) => `; ${l} given for ${short(facts.sticky?.[l]?.head)}, and this head is that head plus base content only`).join('');

/** A minimal GitHub REST client over fetch. */
export function githubClient({ token, api = 'https://api.github.com', fetchImpl = globalThis.fetch } = {}) {
  if (!token) throw new Error('status-report needs a GitHub token (GH_TOKEN or GITHUB_TOKEN)');
  async function call(method, url, body) {
    const res = await fetchImpl(url.startsWith('http') ? url : `${api}${url}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GitHub API ${method} ${url}: ${res.status} ${text.slice(0, 200)}`);
    return { data: text ? JSON.parse(text) : null, link: res.headers.get('link') || '' };
  }
  const nextLink = (link) => /<([^>]+)>;\s*rel="next"/.exec(link)?.[1] || null;
  return {
    get: async (url) => (await call('GET', url)).data,
    post: async (url, body) => (await call('POST', url, body)).data,
    patch: async (url, body) => (await call('PATCH', url, body)).data,
    delete: async (url) => (await call('DELETE', url)).data,
    /**
     * Every page of a list endpoint (an array, or the array under `key`), and whether that is
     * all of it: { items, complete, reason }. Never throws; an error, a page that isn't a list,
     * a next page past `max`, or a total_count that doesn't match is incomplete.
     */
    async list(url, key, max = 30) {
      const items = [];
      let next = url;
      let total = null;
      try {
        for (let i = 0; next && i < max; i++) {
          const { data, link } = await call('GET', next);
          const page = key ? data?.[key] : data;
          if (!Array.isArray(page)) return { items, complete: false, reason: `${url}: a page wasn't a list` };
          if (key && Number.isInteger(data.total_count)) total = data.total_count;
          items.push(...page);
          next = nextLink(link);
        }
      } catch (e) {
        return { items, complete: false, reason: e.message };
      }
      if (next) return { items, complete: false, reason: `${url}: more than ${max} pages` };
      if (total !== null && total !== items.length) return { items, complete: false, reason: `${url}: ${items.length} of ${total} items` };
      return { items, complete: true, reason: null };
    },
    /** Every page of a list endpoint (an array, or the array under `key`). */
    async all(url, key, max = 30) {
      const out = [];
      let next = url;
      for (let i = 0; next && i < max; i++) {
        const { data, link } = await call('GET', next);
        out.push(...(key ? data[key] : data));
        next = nextLink(link);
      }
      return out;
    },
  };
}

/**
 * Every other pull request, open, closed or merged, whose head is `head`: { complete, reason,
 * others: [{ number, state }] }. Two lists, since neither has them all: the commit's pull
 * requests (open and merged ones only) and every pull request from the head's branch, closed
 * ones included (by `label`, "owner:branch"; every pull request when GitHub didn't say it).
 * Never throws: an error or a list cut short is incomplete, so no run is tied.
 */
export async function headPulls(gh, repo, { number, head, label }) {
  const out = { complete: true, reason: null, others: [] };
  const read = async (url) => {
    try {
      const r = await listAll(gh, url, undefined, 10);
      if (!r.complete) { out.complete = false; out.reason = r.reason || 'a list was cut short'; }
      return Array.isArray(r.items) ? r.items : [];
    } catch (e) {
      out.complete = false;
      out.reason = e.message;
      return [];
    }
  };
  const ofCommit = await read(`${repo}/commits/${head}/pulls?per_page=100`);
  const ofBranch = await read(`${repo}/pulls?state=all${label ? `&head=${encodeURIComponent(label)}` : ''}&per_page=100`);
  const seen = new Set([number]);
  // Every pull request from the head branch (a closed one's head may since have moved: a branch
  // force-pushed away and back), and any other with this head. Without the branch, only the head.
  for (const [p, sameBranch] of [...ofBranch.map((p) => [p, Boolean(label)]), ...ofCommit.map((p) => [p, false])]) {
    if (!p || seen.has(p.number) || (!sameBranch && p.head?.sha !== head)) continue;
    seen.add(p.number);
    out.others.push({ number: p.number, state: p.merged_at ? 'merged' : p.state || 'unknown', head_sha: p.head?.sha ?? null, created_at: p.created_at ?? null, closed_at: p.closed_at ?? null, same_branch: sameBranch });
  }
  out.others.sort((a, b) => a.number - b.number);
  return out;
}

/** Fetch every fact decideStatus needs, fresh. */
export async function gather(gh, { repository, sha, prNumber, baseConfig, workflowPath = WORKFLOW_PATH, excludeRunId = null }) {
  const repo = `/repos/${repository}`;
  const facts = { event_sha: sha, repository, ci_globs: workflowFiles(baseConfig), ci_except: baseConfig?.ci?.files_except || [], workflow_approver: baseConfig?.ci?.workflow_approver || 'independent', pr: null, base_sha: null, changed_files: null, head_prs: [], incomplete: [], files: [], runs: [], label_events: [], force_pushes: [] };
  const need = (r) => {
    if (!r.complete) facts.incomplete.push(r.reason || 'a list was cut short');
    return r.items;
  };
  // Every open pull request, to find the one with this head (workflow_run's pull_requests is
  // empty for forks) and to see whether more than one has it.
  const open = need(await listAll(gh, `${repo}/pulls?state=open&per_page=100`));
  let number = prNumber;
  if (!number) number = open.filter((p) => p.head?.sha === sha).map((p) => p.number).sort((a, b) => a - b)[0] || null;
  if (!number) return facts;
  const pr = await gh.get(`${repo}/pulls/${number}`);
  facts.pr = { number: pr.number, state: pr.state, head_sha: pr.head.sha, labels: (pr.labels || []).map((l) => l.name), author: pr.user?.login || null };
  facts.base_sha = pr.base?.sha || null;
  facts.changed_files = pr.changed_files ?? null;
  const head = pr.head.sha;
  facts.head_prs = open.filter((p) => p.state !== 'closed' && p.head?.sha === head).map((p) => p.number);
  const wf = await gh.get(`${repo}/actions/workflows/${encodeURIComponent(workflowPath.split('/').pop())}`);
  if (wf.path !== workflowPath) throw new Error(`the workflow ${workflowPath} was not found (GitHub has ${wf.path})`);
  facts.workflow = { id: wf.id, path: wf.path };
  // status, counts and patch only say which lines the hold comment points at (hold-comment.js).
  facts.files = need(await listAll(gh, `${repo}/pulls/${pr.number}/files?per_page=100`)).map((f) => ({ filename: f.filename, previous_filename: f.previous_filename, status: f.status, additions: f.additions, deletions: f.deletions, patch: typeof f.patch === 'string' ? f.patch : null }));
  const runs = need(await listAll(gh, `${repo}/actions/workflows/${wf.id}/runs?head_sha=${head}&per_page=100`, 'workflow_runs', 5));
  // Which pull requests had this head, to tie each run to this one (runAttribution).
  const link = runs.length ? await headPulls(gh, repo, { number: pr.number, head, label: pr.head.label || null }) : null;
  const tie = { number: pr.number, baseRef: pr.base?.ref ?? null, headRef: pr.head.ref ?? null, headRepo: pr.head.repo?.full_name ?? null, link };
  facts.unattributed = [];
  for (const r of runs) {
    // predictApproval's own run: it is underway and evaluates nothing.
    if (excludeRunId && String(r.id) === String(excludeRunId)) continue;
    const run = { id: r.id, workflow_id: r.workflow_id, path: r.path, event: r.event, head_sha: r.head_sha, repository: r.repository?.full_name, status: r.status, conclusion: r.conclusion, created_at: r.created_at, run_started_at: r.run_started_at, run_attempt: r.run_attempt, html_url: r.html_url, job: null };
    // Only the trusted workflow's pull_request runs on this head are candidates (decideStatus);
    // other runs are left as they were, since nothing reads them as this pull request's.
    if (r.workflow_id === wf.id && r.path === wf.path && r.event === 'pull_request' && r.head_sha === head) {
      run.head_branch = r.head_branch ?? null;
      run.head_repository = r.head_repository?.full_name ?? null;
      run.pull_requests = (Array.isArray(r.pull_requests) ? r.pull_requests : []).map((p) => ({ number: p?.number, base_ref: p?.base?.ref ?? null }));
      const tied = runAttribution(run, tie);
      if (tied.kind === 'other') continue;
      if (tied.kind === 'unattributed') {
        facts.unattributed.push({ id: run.id, why: tied.why, foreign: tied.foreign });
        continue;
      }
    }
    // Jobs of runs still underway too: a verify job already skipped (an ignored label event)
    // shows the run says nothing. A job list cut short leaves the job unknown, never guessed.
    const jobs = await listAll(gh, `${repo}/actions/runs/${r.id}/jobs?per_page=100`, 'jobs', 3);
    const job = jobs.complete ? jobs.items.find((j) => j.name === VERIFY_JOB) : null;
    run.job = job ? { status: job.status, conclusion: job.conclusion, steps: (job.steps || []).map((s) => ({ name: s.name, conclusion: s.conclusion })) } : null;
    facts.runs.push(run);
  }
  // Who applied each approval label now on the pull request (approvals are checked by who gave
  // them, decideStatus). Only fetched when one is on.
  const approvalLabels = new Set([APPROVE_WORKFLOW_LABEL, ...Object.values(APPROVAL_MARKERS)]);
  facts.label_events_complete = true;
  if (facts.pr.labels.some((l) => approvalLabels.has(l))) {
    Object.assign(facts, await gatherLabelEvents(gh, repo, pr.number, approvalLabels));
  }
  if (facts.pr.labels.some((l) => CARRYABLE.includes(l))) facts.carry = await gatherCarry(gh, repo, head, facts.workflow, VERIFY_JOB);
  // The head each sticky approval was given for, and its run's records (sticky-approval.js).
  if (facts.pr.labels.some((l) => STICKY[l])) facts.sticky = await gatherSticky(gh, repo, { number: pr.number, headRef: pr.head.ref || null, headRepo: pr.head.repo?.full_name ?? null, workflow: facts.workflow, labels: facts.pr.labels, labelEvents: facts.label_events, verifyJob: VERIFY_JOB });
  return facts;
}

/**
 * For the workflow's run on an approval label event: does verify need to run? Not when the
 * trusted reporter would now turn the status green from a run that already finished, with this
 * run left out: a wait for approvals now given (approvedWait), or a run that verified (with the
 * labels it relied on still on and fresh, and pocp-approve-workflow given when CI files changed:
 * the reporter's own rules for a verified run). Two labels added at once, say, where the other
 * label's run already verified with both. Nor when the pull request has
 * already moved past the event's head: the new head's own run decides, and a verify for the old
 * head, started late, would only cancel it. A prediction only: it decides whether verify runs,
 * never the status, which the reporter decides on its own after this run completes. Any doubt
 * (an error, data incomplete) means verify runs, as before.
 *
 * A pocp-approve-tests or -workflow label added while the head's run is still going waits in the concurrency
 * group for that run to finish (pocp.yml), then asks here. That run may still read as underway,
 * or its steps not yet be readable, for a few seconds after its job ends: with `attempts` > 1 it
 * asks again, `delayMs` apart, rather than re-run verify for a run about to be readable.
 */
export async function predictApproval(gh, { repository, sha, prNumber, baseConfig, workflowPath = WORKFLOW_PATH, runId, asAction = false, actionRef = null, attempts = 1, delayMs = 10_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  try {
    let decision;
    for (let i = 0; ; i++) {
      const facts = await gather(gh, { repository, sha, prNumber, baseConfig, workflowPath, excludeRunId: runId });
      if (facts.pr && sha && facts.pr.head_sha !== sha) return { skip: true, reason: `the pull request moved to ${short(facts.pr.head_sha)}; its own run decides` };
      decision = decideStatus(facts);
      if (!(decision.underway || decision.unreadable) || i + 1 >= attempts) break;
      await sleep(delayMs);
    }
    const green = decision.write === true && decision.state === 'success' && (decision.description === TEXT.approved || decision.description === TEXT.verified);
    if (!green) return { skip: false, reason: decision.reason };
    // Run as the status action (an adopter's pocp.yml): the reporter must be this same code, or
    // an older one could never turn the wait green and the status would stay pending.
    if (asAction) {
      if (!actionRef) return { skip: false, reason: "this action's ref is unknown, so the reporter's can't be matched" };
      const refs = await reporterActionRefs(gh, repository);
      if (refs.size !== 1 || !refs.has(actionRef)) return { skip: false, reason: `the reporter's status action is at ${[...refs].join(', ') || 'no ref found'}, not ${actionRef}` };
    }
    return { skip: true, reason: decision.reason };
  } catch (e) {
    return { skip: false, reason: `couldn't predict: ${e.message}` };
  }
}

/** The refs of the status action in the default branch's workflows that run on workflow_run (the reporter). */
export async function reporterActionRefs(gh, repository) {
  const repo = await gh.get(`/repos/${repository}`);
  const ref = encodeURIComponent(repo.default_branch);
  const dir = await gh.get(`/repos/${repository}/contents/.github/workflows?ref=${ref}`);
  const refs = new Set();
  for (const f of (Array.isArray(dir) ? dir : []).filter((x) => x.type === 'file' && /\.ya?ml$/.test(x.name))) {
    const file = await gh.get(`/repos/${repository}/contents/${f.path.split('/').map(encodeURIComponent).join('/')}?ref=${ref}`);
    const text = Buffer.from(String(file?.content || ''), 'base64').toString('utf8');
    if (!/^\s*workflow_run:/m.test(text)) continue;
    for (const m of text.matchAll(/^\s*-?\s*uses:\s*['"]?[\w.-]+\/[\w.-]*pocp[\w.-]*\/status@([^\s'"#]+)/gim)) refs.add(m[1]);
  }
  return refs;
}

/**
 * Decide, re-check the head right before writing, then write the status (unless dryRun). When
 * the newest run's steps aren't readable yet, fetch again a few times before settling on pending.
 */
export async function reportStatus(gh, { repository, sha, prNumber, baseConfig, workflowPath = WORKFLOW_PATH, dryRun = false, retries = 3, waitMs = 10_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), labelGh = null }) {
  let facts;
  let decision;
  try {
    facts = await gather(gh, { repository, sha, prNumber, baseConfig, workflowPath });
    decision = decideStatus(facts);
    for (let i = 0; i < retries && decision.unreadable; i++) {
      await sleep(waitMs);
      facts = await gather(gh, { repository, sha, prNumber, baseConfig, workflowPath });
      decision = decideStatus(facts);
    }
  } catch (e) {
    // GitHub failed us (an error, a rate limit): an older status may now be wrong, so try to
    // hold the commit at pending, then fail the job so the error is seen.
    if (!dryRun && sha) {
      try {
        await gh.post(`/repos/${repository}/statuses/${sha}`, { state: 'pending', context: STATUS_CONTEXT, description: TEXT.incomplete.slice(0, 140) });
      } catch { /* the original error is the one to report */ }
    }
    throw e;
  }
  if (!decision.write || dryRun) return { decision, written: false, removed: [], ...(dryRun && decision.write && commentEnabled(baseConfig) ? { comment: { action: 'dry-run', body: holdComment(decision, facts, { baseConfig, stillWaiting: stillWaiting(decision) })?.body ?? null } } : {}) };
  // The pull request can change while this runs. A moved head: the old head's status no longer
  // matters, write nothing. Anything else this decision rested on (base, labels, another open
  // pull request on the same head): never write green, and replace whatever is there with
  // pending, so an older green can't stand on stale evidence. The event that changed it runs
  // the reporter again, after this one (same concurrency group).
  if (facts.pr) {
    const now = await gh.get(`/repos/${repository}/pulls/${facts.pr.number}`);
    if (now.head?.sha !== decision.sha || now.state !== 'open') return { decision: { write: false, reason: `pull request #${facts.pr.number} changed while deciding` }, written: false, removed: [] };
    // Only approval labels decide anything; another label changing doesn't make this stale (and
    // the workflow skips the reporter for such label events, so nothing would correct it).
    const approvalLabels = new Set([APPROVE_WORKFLOW_LABEL, ...Object.values(APPROVAL_MARKERS)]);
    const labelsNow = (now.labels || []).map((l) => l.name).filter((l) => approvalLabels.has(l)).sort().join('\n');
    const changed = [];
    if ((now.base?.sha || null) !== facts.base_sha) changed.push('its base moved');
    if (labelsNow !== facts.pr.labels.filter((l) => approvalLabels.has(l)).sort().join('\n')) changed.push('its approval labels changed');
    if (decision.state === 'success' && !changed.length) {
      const open = await listAll(gh, `/repos/${repository}/pulls?state=open&per_page=100`);
      const sharing = open.items.filter((p) => p.head?.sha === decision.sha).map((p) => p.number);
      if (!open.complete || sharing.length !== 1 || sharing[0] !== facts.pr.number) changed.push('another open pull request may share its head');
    }
    if (changed.length) {
      decision = { write: true, sha: decision.sha, state: 'pending', description: TEXT.stale, target_url: null, reason: `pull request #${facts.pr.number} changed while deciding: ${changed.join('; ')}` };
    }
  }
  await gh.post(`/repos/${repository}/statuses/${decision.sha}`, {
    state: decision.state, context: STATUS_CONTEXT, description: decision.description.slice(0, 140), ...(decision.target_url ? { target_url: decision.target_url } : {}),
  });
  const removed = await removeStale(labelGh, repository, facts, decision);
  return { decision, written: true, removed, comment: await reportComment(labelGh, facts, decision, baseConfig) };
}

/**
 * Whether a status still waits for a person without naming labels: an older workflow's generic
 * wait, an approval to apply again or given back, an inconclusive run. The comment then says it
 * is still waiting, never "nothing waiting".
 */
export const stillWaiting = (decision) => decision.state === 'pending' && (isWaitingText(decision.description) || [TEXT.approvalUnverified, TEXT.approvalGone, TEXT.inconclusive].includes(decision.description));

/**
 * After the status is written: keep the one hold comment (hold-comment.js) in step with it, with
 * github.token (labelGh, pull-requests: write, already given for stale labels). Off with
 * `"ci": { "pr_comment": false }` in the default branch's config. Never written while the pull
 * request changed under the decision, and a failure here never changes or fails the status.
 */
async function reportComment(labelGh, facts, decision, baseConfig) {
  if (!commentEnabled(baseConfig)) return { action: 'skipped', reason: 'ci.pr_comment is false' };
  if (!facts?.pr || decision.sha !== facts.pr.head_sha || decision.description === TEXT.stale) return { action: 'skipped', reason: 'the pull request changed while deciding' };
  return upsertHoldComment(labelGh, { repository: facts.repository, number: facts.pr.number, comment: holdComment(decision, facts, { baseConfig, stillWaiting: stillWaiting(decision) }) });
}

/**
 * After the status is written: remove the approval labels GitHub's data shows don't count for
 * this head (labelFreshness: stale), so a maintainer sees they need to approve again. Never one
 * the data can't settle, and never when the pull request changed while deciding (a label may
 * have just been re-applied). With github.token (labelGh), whose removal starts no new run: the
 * status just written already refuses the label.
 */
async function removeStale(labelGh, repository, facts, decision) {
  if (!labelGh || !facts?.pr || decision.sha !== facts.pr.head_sha || decision.description === TEXT.stale) return [];
  const approvalLabels = new Set([APPROVE_WORKFLOW_LABEL, ...Object.values(APPROVAL_MARKERS)]);
  const removed = [];
  for (const label of facts.pr.labels.filter((l) => approvalLabels.has(l))) {
    if (labelFreshness(facts, label, facts.pr.head_sha).stale !== true) continue;
    try {
      await labelGh.delete(`/repos/${repository}/issues/${facts.pr.number}/labels/${encodeURIComponent(label)}`);
      removed.push(label);
    } catch { /* already gone, or no permission: the status still refuses it */ }
  }
  return removed;
}
