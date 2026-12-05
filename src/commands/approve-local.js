// pocp approve in a local-mode repository (src/approve-local.js): one held test change, shown,
// asked about once, approved by a person at a terminal.
import { EXIT } from '../errors.js';
import { UsageError } from '../cli-args.js';
import { localizeCommands } from '../cli/shared.js';
import { approveLocal } from '../approve-local.js';

export async function run({ engine, flags, json, rest }) {
  if (json) throw new UsageError('pocp approve is interactive and has no --json form');
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env.CI;
  const rl = tty ? (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout }) : null;
  try {
    const r = await approveLocal(engine, {
      id: rest[0] || null,
      tty,
      ask: (q) => rl.question(q),
      say: (line) => process.stdout.write(`${localizeCommands(line)}\n`),
      jobs: flags.jobs,
    });
    return r.ok ? EXIT.ok : EXIT.blocked;
  } finally {
    rl?.close();
  }
}
