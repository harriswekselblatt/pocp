// pocp deep: the deep check's queue (src/deep-queue.js). `enqueue` is what the post-commit hook
// runs; `work` is the background worker it starts; `status` shows where each test change stands.
import { EXIT } from '../errors.js';
import { UsageError } from '../cli-args.js';
import { errWrite, out } from '../cli/shared.js';
import { deepNoteLines, deepStates, enqueueCommit, kickWorker, runWorker } from '../deep-queue.js';

export async function run({ engine, flags, json, rest }) {
  const sub = rest[0];
  if (sub === 'enqueue') {
    const { queued, info } = enqueueCommit(engine, flags.rev || 'HEAD');
    const started = kickWorker(engine.root);
    if (json) out(true, { ok: true, queued, started, commit: info.commit });
    else if (queued && !flags.quiet) errWrite(`pocp: deep check queued for ${info.commit.slice(0, 9)}${started ? '; it runs in the background' : ''}. pocp status shows the result; pocp ship (and git push) waits for it\n`);
    return EXIT.ok;
  }
  if (sub === 'work') {
    const r = await runWorker(engine, { write: (text) => process.stderr.write(text) });
    if (json) out(true, { ok: true, ...r });
    return EXIT.ok;
  }
  if (sub === 'status' || sub === undefined) {
    const states = deepStates(engine);
    kickWorker(engine.root);
    const lines = deepNoteLines(states);
    out(json, { ok: true, ...states }, lines.length ? lines.join('\n') : 'no test change is waiting for the deep check');
    return EXIT.ok;
  }
  throw new UsageError(`unknown deep subcommand "${sub}" (enqueue, work, status)`);
}
