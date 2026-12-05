// pocp fix: moved from src/cli.js unchanged; main() dispatches here.
import { EXIT } from '../errors.js';
import { formatFix, runFix } from '../fix.js';
import { localizeCommands, out } from '../cli/shared.js';
import { deepNoteLines, deepStates, kickWorker } from '../deep-queue.js';

export async function run({ engine, flags, json, obligations }) {
  // Run every check here, including any the rules hand to CI (src/handoff.js).
  if (flags['no-defer']) process.env.POCP_DEFER = 'off';
  const r = await runFix(engine, { intent: flags.intent, test: obligations.find((o) => o.kind === 'test')?.run, mode: flags.mode, actor: engine.actor });
  // Earlier commits' deep checks: what a background check found is said at the next pocp fix.
  // Only what needs attention (a passed or approved one is in pocp status).
  let deep = [];
  try {
    const states = deepStates(engine);
    kickWorker(engine.root);
    deep = deepNoteLines({ ...states, items: states.items.filter((it) => it.state === 'held' || it.state === 'unfinished') });
  } catch { /* fix never fails for this */ }
  if (json) out(true, { ...r, ...(deep.length ? { deep_notes: deep } : {}), gate: { decision: r.gate.decision, subject: r.gate.subject } });
  else process[r.ok ? 'stdout' : 'stderr'].write(`${localizeCommands([formatFix(r), ...deep.map((l) => `  earlier commit: ${l}`)].join('\n'))}\n`);
  return r.ok ? EXIT.ok : EXIT.blocked;
}
