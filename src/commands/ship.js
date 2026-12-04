// pocp ship: is everything about to leave this machine checked? (src/ship.js) Also what the
// pre-push hook runs (`--hook <remote>`, with git's list of refs on stdin).
import fs from 'node:fs';
import { EXIT } from '../errors.js';
import { UsageError } from '../cli-args.js';
import { errWrite, localizeCommands, out } from '../cli/shared.js';
import { formatShip, prePushRanges, runShip } from '../ship.js';

export async function run({ engine, flags, json, rest }) {
  let ranges = null;
  if (flags.hook && process.env.PRE_COMMIT === '1') {
    // Run by the pre-commit framework (the pocp-ship hook id): it has read git's list of refs
    // itself and passes the push in its environment. Without a range there (a push that
    // includes a root commit), everything on HEAD not yet shipped is checked.
    ranges = preCommitPushRanges(process.env);
  } else if (flags.hook) {
    let stdin = '';
    try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* no stdin: nothing is being pushed */ }
    ranges = prePushRanges(stdin, rest[0] || null);
  } else if (rest[0]) {
    if (!rest[0].includes('..')) throw new UsageError('pocp ship takes a range (<base>..<head>), or nothing for everything not yet shipped');
    const [base, head] = rest[0].split(/\.\.\.?/);
    ranges = [{ since: [base], head: head || 'HEAD' }];
  }
  const r = await runShip(engine, { ranges, run: !flags['no-run'], jobs: flags.jobs, write: (t) => errWrite(t) });
  if (json) out(true, r);
  else if (flags.hook) {
    // In a hook: quiet unless there is something to say.
    if (!r.ok || r.items.length) errWrite(`${formatShip(r)}\n${r.ok ? '' : 'pocp: push refused. To push anyway once: git push --no-verify (pocp ship still says what is open)\n'}`);
  } else process[r.ok ? 'stdout' : 'stderr'].write(`${localizeCommands(formatShip(r))}\n`);
  return r.ok ? EXIT.ok : EXIT.blocked;
}

/**
 * The push the pre-commit framework is checking, from its environment: PRE_COMMIT_FROM_REF..
 * PRE_COMMIT_TO_REF, or for a new branch whose history reaches a root commit (no refs given)
 * PRE_COMMIT_LOCAL_BRANCH since what PRE_COMMIT_REMOTE_NAME has. Null when neither is there:
 * check everything not yet shipped. pre-commit itself checks only the first ref of a push.
 */
export function preCommitPushRanges(env) {
  const ref = env.PRE_COMMIT_REMOTE_BRANCH || null;
  const remote = env.PRE_COMMIT_REMOTE_NAME ? [`--remotes=${env.PRE_COMMIT_REMOTE_NAME}`] : [];
  if (env.PRE_COMMIT_TO_REF) return [{ head: env.PRE_COMMIT_TO_REF, since: env.PRE_COMMIT_FROM_REF ? [env.PRE_COMMIT_FROM_REF] : remote, ref }];
  if (env.PRE_COMMIT_LOCAL_BRANCH) return [{ head: env.PRE_COMMIT_LOCAL_BRANCH, since: remote, ref }];
  return null;
}
