// pocp status: moved from src/cli.js unchanged; main() dispatches here.
import { EXIT } from '../errors.js';
import { evalLine, out } from '../cli/shared.js';
import { hooksHealth } from '../init.js';
import { shortDigest } from '../hash.js';
import { deepNoteLines, deepStates, kickWorker } from '../deep-queue.js';

export async function run({ engine, json }) {
  const s = await engine.status();
  s.hooks = hooksHealth(process.cwd());
  // Test changes committed as "deep check pending": where each one stands. Looking also
  // restarts the background worker if it died with commits still queued.
  let deep = null;
  try {
    deep = deepStates(engine);
    kickWorker(engine.root);
  } catch { /* status never fails for this */ }
  if (deep?.items.length) s.deep = deep.items;
  const human = [
    ...s.hooks.problems.map((p) => `warning: ${p}`),
    `subject ${shortDigest(s.subject)} · ${s.staged.length} staged file(s)`,
    ...s.packets.map((p) => `${p.id} ${p.state}: ${p.intent}\n  ${evalLine(p.evaluation)}`),
    s.packets.length ? null : 'no active packets',
    ...s.rules_problems.map((p) => `rules: ${p}`),
    ...(deep ? deepNoteLines(deep) : []),
  ].filter(Boolean).join('\n');
  out(json, s, human);
  return EXIT.ok;
}
