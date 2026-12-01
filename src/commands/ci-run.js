// pocp ci-run: moved from src/cli.js unchanged; main() dispatches here.
import fs from 'node:fs';
import path from 'node:path';
import { EXIT } from '../errors.js';
import { UsageError } from '../cli-args.js';
import { createContainer } from '../contain.js';
import { out, shellJoin } from '../cli/shared.js';

export async function run({ engine, flags, json, rest }) {
  const command = shellJoin(rest).trim();
  if (!command) throw new UsageError('usage: pocp ci-run [--results <file>] -- <command…>');
  const rec = await engine.ciRun(command, { cwd: flags.dir });
  const file = flags.results || path.join(engine.store.runsDir?.() || '.proof/runs', 'ci-results.jsonl');
  // Inside the checkout, its folders may be links the commit brought: only a place that is
  // really inside is written to. A file elsewhere is the caller's own choice.
  const real = fs.realpathSync(engine.root);
  const inside = [engine.root, real].map((r) => path.relative(r, path.resolve(file))).find((r) => r && !r.startsWith('..') && !path.isAbsolute(r) && !r.split(path.sep).includes('.git'));
  const line = `${JSON.stringify(rec)}\n`;
  if (inside) createContainer(real).append(inside, line);
  else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, line);
  }
  out(json, { result: rec, file }, `ci-run: ${rec.passed ? 'passed' : 'FAILED'} (exit ${rec.exit}) for ${rec.commit.slice(0, 12)} · recorded in ${file}`);
  return rec.passed ? EXIT.ok : (Number.isInteger(rec.exit) && rec.exit > 0 ? rec.exit : EXIT.blocked);
}
