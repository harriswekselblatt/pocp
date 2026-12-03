// The deep check on a commit already made: the test guard's planted-bug half, which `pocp fix`
// leaves for after the commit (guard-check.js DEEP_PENDING). deepInfo says whether a commit
// needs one and under which names its result and approval are saved (by content, so the same
// change always has the same names); deepCheck runs it and returns the record to save.
import * as g from '../git.js';
import { sha256Hex } from '../hash.js';
import { detectTestChanges, effectiveGuardGlobs, guardBudget } from '../guard.js';
import { matchGlob } from '../glob.js';
import { requirementCommands } from '../test-setup.js';
import { heldResult } from './verify.js';
import { changeId, contentGuardSeed } from '../change-id.js';
import { POLICY_FILES } from '../policy.js';
import { SWITCHED_FROM_LOCAL } from '../store.js';

const blobAt = (root, rev, file) => g.git(root, ['rev-parse', '--verify', '--quiet', `${rev}:${file}`], { allowFail: true }) || '-';
const parentsOf = (root, commit) => (g.git(root, ['rev-list', '--parents', '-n', '1', commit]) || '').split(/\s+/).filter(Boolean).slice(1);

export { changeId };

/** Deep checks for one engine, given the policy reader and the (isolated) single-commit verify. */
export function createDeep({ root, VERSION, policyInForce, notEnrolled, verify }) {
  /**
   * What the deep check has to say about `rev`:
   * { commit, parent, applies, files, mode, mutants, key, change_id, seed, merge? }.
   * - applies: the commit changed existing tests or test setup and the guard mode in force is
   *   "block". Otherwise nothing is pending for it. In fast mode (no planted bugs) the check is
   *   the fast one, which sends nearly every test change to a person: the same gate and the
   *   same sticky approval apply.
   * - key: names the deep result. It covers everything that decides the result: the code
   *   before and after (tests included) and the policy files on both sides.
   * - seed: picks the planted-bug sample. Like change_id it follows only the test change (and
   *   guard.seed), so the same change always gets the same sample and an edited test a new one.
   * - change_id: names a person's approval. It covers only the test change itself, so later
   *   commits don't reopen an approval and editing those tests again does.
   * A merge commit is judged on what it changed itself (files that differ from every parent):
   * POCP can't run the check on that, so guarded files there always go to a person.
   */
  function deepInfo(rev) {
    const commit = g.resolveRev(root, rev);
    const parents = parentsOf(root, commit);
    const parent = parents[0] || null;
    if (!parent) return { commit, parent: null, applies: false, files: [] };
    const pol = policyInForce(commit, parent);
    const { mutants } = guardBudget(pol.cfgAt);
    if (parents.length > 1) {
      const own = (g.git(root, ['diff-tree', '-c', '-r', '--name-only', '--no-commit-id', '-z', commit], { trim: false }) || '').split('\0').filter(Boolean);
      const globs = effectiveGuardGlobs(pol.cfgAt);
      const mode = pol.cfgAt.guard?.tests || 'block';
      const files = mode === 'off' ? [] : own.filter((f) => [...globs.test, ...globs.runner].some((gl) => matchGlob(f, gl))).sort();
      const id = files.length ? sha256Hex(JSON.stringify(['pocp-test-change-v1', 'merge', files.map((f) => [f, ...parents.map((p) => blobAt(root, p, f)), blobAt(root, commit, f)])])) : null;
      return { commit, parent, merge: true, applies: files.length > 0 && mode === 'block', files, mode, mutants, key: null, change_id: id };
    }
    const guard = detectTestChanges(root, { to: commit, config: pol.cfgAt, commands: requirementCommands(pol.rulesAt) });
    const files = guard.files;
    const applies = files.length > 0 && guard.mode === 'block';
    if (!files.length) return { commit, parent, applies, files, mode: guard.mode, mutants };
    const policy = ['.proof/rules.json', '.proof/config.json'].flatMap((f) => [blobAt(root, parent, f), blobAt(root, commit, f)]);
    const key = sha256Hex(JSON.stringify(['pocp-deep-v1', g.subjectHashRev(root, parent), g.subjectHashRev(root, commit), policy, mutants]));
    const change = { before: parent, after: commit, files };
    return { commit, parent, applies, files, mode: guard.mode, mutants, key, change_id: changeId(root, change), seed: contentGuardSeed(root, guardBudget(pol.cfgAt).seed, change) };
  }

  /**
   * The mode the settings committed at `rev` choose: 'local', 'github', or null when POCP's
   * policy files aren't there. The push gate reads its mode from commits, never from disk.
   */
  function modeAt(rev) {
    const commit = g.resolveRev(root, rev);
    if (notEnrolled(commit)) return null;
    return policyInForce(commit, null).cfgAt.ci?.mode === 'local' ? 'local' : 'github';
  }

  /**
   * What `rev` itself loosens in POCP's policy, against the commit before it:
   * { commit, loosened: [plain lines], files, change_id }. A later commit is judged by the
   * policy this one leaves behind, so in local mode the push gate holds a loosening for a
   * person (deep-queue.js policyState); with CI, verify's policy_loosened finding does.
   * Leaving local mode counts here (and only here): it is what stops this gate refusing.
   * A merge counts only what is looser than every branch merged. change_id names a person's
   * approval: the policy files before and after, so the same edit is asked about once.
   */
  function policyChangeInfo(rev) {
    const commit = g.resolveRev(root, rev);
    const parents = parentsOf(root, commit);
    if (!parents.length) return { commit, loosened: [], files: [], change_id: null };
    const gone = notEnrolled(commit);
    const mode = modeAt(commit);
    const lists = parents.map((p) => [...(gone && !notEnrolled(p) ? ["POCP's policy files were removed"] : []), ...(mode !== 'local' && modeAt(p) === 'local' ? [SWITCHED_FROM_LOCAL] : []), ...policyInForce(commit, p).weakened]);
    const loosened = [...new Set(lists[0])].filter((w) => lists.every((l) => l.includes(w)));
    if (!loosened.length) return { commit, loosened, files: [], change_id: null };
    const blobs = POLICY_FILES.map((f) => [f, ...parents.map((p) => blobAt(root, p, f)), blobAt(root, commit, f)]);
    const files = blobs.filter(([, ...ids]) => new Set(ids).size > 1).map(([f]) => f);
    return { commit, loosened, files, change_id: sha256Hex(JSON.stringify(['pocp-policy-change-v1', blobs])) };
  }

  /**
   * A commit with no parent that arrives beside history POCP already knows (an unrelated
   * branch, shipped as it is or merged in): its tests have nothing before them to compare
   * with, so the ones the guard watches go to a person. `floors`: the commits the range starts
   * from; their guard settings count too, so the newcomer can't narrow what is watched.
   * { commit, parent: null, root: true, applies, files, change_id }.
   */
  function rootInfo(rev, floors = []) {
    const commit = g.resolveRev(root, rev);
    const cfgs = [commit, ...floors].map((r) => policyInForce(r, null).cfgAt);
    const globs = cfgs.flatMap((c) => { const e = effectiveGuardGlobs(c); return [...e.test, ...e.runner]; });
    const tree = (g.git(root, ['ls-tree', '-r', '--name-only', '-z', commit], { trim: false }) || '').split('\0').filter(Boolean);
    const files = tree.filter((f) => globs.some((gl) => matchGlob(f, gl))).sort();
    // The settings already in force decide whether tests are guarded at all; with none, they are.
    const guarded = cfgs.length > 1 ? cfgs.slice(1).some((c) => (c.guard?.tests || 'block') === 'block') : true;
    const id = files.length ? sha256Hex(JSON.stringify(['pocp-test-change-v1', 'root', files.map((f) => [f, blobAt(root, commit, f)])])) : null;
    return { commit, parent: null, root: true, applies: files.length > 0 && guarded, files, key: null, change_id: id, mutants: guardBudget(cfgs[0]).mutants };
  }

  /**
   * Run the deep check on `rev`: the whole test guard, on the commit and its parent, by the
   * policy at the parent, with nothing taken from the packet's recorded results (verify's own
   * re-run). Returns the record to save (deep-store.js), or null when the commit needs none.
   * passed: no test change is left for a person. unfinished: it didn't pass only because a run
   * didn't finish, which says nothing about the tests (run it again).
   */
  async function deepCheck(rev, { jobs, now = () => new Date().toISOString() } = {}) {
    const info = deepInfo(rev);
    if (!info.applies || info.merge) return null;
    const started = Date.now();
    // The sample follows the test change's content (info.seed), so checking the same change
    // again plants the same bugs and an edited test gets new ones.
    const out = await verify(info.commit, { rerun: false, guardRerun: 'all', rulesGuardFallback: true, guardSeed: info.seed, jobs });
    const held = out.findings.filter((f) => f.code === 'test_change' || f.code === 'test_inconclusive');
    const mechanical = out.test_guard?.mechanical || [];
    const worst = heldResult(mechanical);
    const passed = held.length === 0;
    const unfinished = !passed && held.every((f) => f.code === 'test_inconclusive');
    return {
      pocp: 1,
      key: info.key,
      change_id: info.change_id,
      commit: info.commit,
      files: info.files,
      passed,
      unfinished,
      verdict: passed ? 'passed' : worst?.verdict || 'inconclusive',
      summary: passed ? (mechanical.find((m) => m.passed)?.summary || 'the test change passed the deep check') : (worst?.summary || held[0].detail),
      mutants: info.mutants,
      seed: info.seed,
      duration_ms: Date.now() - started,
      at: now(),
      version: VERSION,
    };
  }

  return { deepInfo, deepCheck, policyChangeInfo, rootInfo, modeAt };
}
