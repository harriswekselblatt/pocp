// pocp ship: is everything about to leave this machine checked? (src/ship.js) Also what the
// pre-push hook runs (`--hook <remote>`, with git's list of refs on stdin).
import fs from 'node:fs';
import { EXIT } from '../errors.js';
import { UsageError } from '../cli-args.js';
import { errWrite, localizeCommands, out } from '../cli/shared.js';
import { formatShip, prePushRanges, runShip } from '../ship.js';

export async function run({ engine, flags, json, rest }) {
  let ranges = null;
  if (flags.hook !== undefined) {
    let stdin = '';
    try { stdin = fs.readFileSync(0, 'utf8'); } catch { /* no stdin: nothing is being pushed */ }
    ranges = prePushRanges(stdin, typeof flags.hook === 'string' ? flags.hook : rest[0] || null);
  } else if (rest[0]) {
    if (!rest[0].includes('..')) throw new UsageError('pocp ship takes a range (<base>..<head>), or nothing for everything not yet shipped');
    const [base, head] = rest[0].split(/\.\.\.?/);
    ranges = [{ since: [base], head: head || 'HEAD' }];
  }
  const r = await runShip(engine, { ranges, run: !flags['no-run'], jobs: flags.jobs, write: (t) => errWrite(t) });
  if (json) out(true, r);
  else if (flags.hook !== undefined) {
    // In a hook: quiet unless there is something to say.
    if (!r.ok || r.items.length) errWrite(`${formatShip(r)}\n${r.ok ? '' : 'pocp: push refused. To push anyway once: git push --no-verify (pocp ship still says what is open)\n'}`);
  } else process[r.ok ? 'stdout' : 'stderr'].write(`${localizeCommands(formatShip(r))}\n`);
  return r.ok ? EXIT.ok : EXIT.blocked;
}
