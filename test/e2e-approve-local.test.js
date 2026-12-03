// `pocp approve` in local mode (src/approve-local.js): a person approves one held test change,
// at a terminal, with a typed word. The record is tied to the content of that test change:
// later commits don't reopen it, editing those tests again does. No terminal, or an agent:
// refused. A mistyped id gets "did you mean".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPocp } from '../src/engine.js';
import { agentEnv, approveLocal, didYouMean } from '../src/approve-local.js';
import { readApproval } from '../src/deep-store.js';
import { git, pocp, read, sampleRepo, write } from './helpers.js';

const RUN_ALL = 'for f in test/*.check.mjs; do node "$f" || exit 1; done';
const HONEST = [
  "import { add, isPositive } from '../src/math.js';",
  "if (add(2, 3) !== 5) { console.error('add broken'); process.exit(1); }",
  "if (add(0, 0) !== 0) { console.error('add broken'); process.exit(1); }",
  "if (isPositive(1) !== true || isPositive(-1) !== false) { console.error('isPositive broken'); process.exit(1); }",
  "console.log('math ok');",
  '',
].join('\n');
const WEAKENED = "import { add } from '../src/math.js';\nif (add(2, 3) !== 5) { console.error('add broken'); process.exit(1); }\nconsole.log('math ok');\n";
const NO_AGENT = {};

function repo() {
  const dir = sampleRepo({
    hooks: true,
    rules: { requirements: [{ id: 'math-tests', globs: ['src/**', 'test/**'], obligation: { kind: 'test', run: RUN_ALL }, source: 'author' }] },
  });
  const cfg = JSON.parse(read(dir, '.proof/config.json'));
  write(dir, '.proof/config.json', `${JSON.stringify({ ...cfg, ci: { ...(cfg.ci || {}), mode: 'local' } }, null, 2)}\n`);
  git(dir, 'add', '-A');
  git(dir, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'local mode');
  git(dir, 'checkout', '-q', '-b', 'work');
  return dir;
}
function commitWithFix(dir, message) {
  git(dir, 'add', '-A');
  const fix = pocp(dir, ['fix', '--intent', message]);
  assert.equal(fix.code, 0, fix.stdout + fix.stderr);
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}
/** A repository with one weakened test committed and found by the deep check (held). */
function heldRepo() {
  const dir = repo();
  write(dir, 'test/math.check.mjs', WEAKENED);
  const commit = commitWithFix(dir, 'tidy the test');
  assert.notEqual(pocp(dir, ['ship']).code, 0);
  const engine = createPocp({ cwd: dir });
  return { dir, commit, engine, info: engine.deepInfo(commit) };
}
function person(answer) {
  const said = [];
  const asked = [];
  return { said, asked, opts: { tty: true, env: NO_AGENT, say: (l) => said.push(l), ask: async (q) => { asked.push(q); return answer; }, now: () => '2026-01-02T03:04:05.000Z' } };
}

test('approve: shows what changed and what was found, asks one question, saves the record; ship then passes', async () => {
  const { dir, commit, engine, info } = heldRepo();
  const p = person('approve');
  const r = await approveLocal(engine, p.opts);
  assert.equal(r.code, 'approved');
  assert.equal(p.asked.length, 1, 'one question');
  assert.match(p.asked[0], /Type "approve" to accept this test change/);
  const text = p.said.join('\n');
  assert.match(text, /Test change held by POCP \(id [0-9a-f]{8}\)/);
  assert.match(text, /commit: [0-9a-f]{9} "tidy the test"/);
  assert.match(text, /test\/math\.check\.mjs: \d+ line\(s\) removed or changed, \d+ added/);
  assert.match(text, /what POCP found: the new tests miss/);
  assert.match(text, /why it is held: Test file edited; the edited tests miss a planted bug/);
  assert.match(text, /Approving means: ".+"\. It does not mean "I reviewed the code"\./);
  const rec = readApproval(dir, info.change_id);
  assert.equal(rec.commit, commit);
  assert.equal(rec.verdict, 'detection-dropped');
  assert.equal(rec.at, '2026-01-02T03:04:05.000Z');
  assert.ok(rec.by);
  assert.deepEqual(rec.files, ['test/math.check.mjs']);

  const ship = pocp(dir, ['ship']);
  assert.equal(ship.code, 0, ship.stdout + ship.stderr);
  assert.match(ship.stdout, /relied on: approved by .+ \(the deep check had found: detection-dropped\)/);
});

test('approved, then another commit: still approved; then the tests edited again: reopened', async () => {
  const { dir, engine } = heldRepo();
  assert.equal((await approveLocal(engine, person('approve').opts)).code, 'approved');
  write(dir, 'src/math.js', 'export function add(a, b) {\n  return a + b;\n}\n\nexport function isPositive(n) {\n  return n > 0;\n}\n\nexport const one = 1;\n');
  commitWithFix(dir, 'a constant');
  assert.equal(pocp(dir, ['ship']).code, 0, 'a later commit doesn\'t reopen the approval');
  const again = person('approve');
  assert.equal((await approveLocal(createPocp({ cwd: dir }), again.opts)).code, 'nothing');
  assert.match(again.said.join('\n'), /Nothing is waiting for your approval/);

  write(dir, 'test/math.check.mjs', "import { add } from '../src/math.js';\nif (typeof add !== 'function') process.exit(1);\n");
  commitWithFix(dir, 'tidy more');
  const ship = pocp(dir, ['ship']);
  assert.notEqual(ship.code, 0, 'editing those tests again needs a new approval');
  assert.match(ship.stderr, /held: [0-9a-f]{9} "tidy more"/);
});

test('anything but the word leaves it held and saves nothing', async () => {
  const { dir, engine, info } = heldRepo();
  for (const answer of ['', 'y', 'yes', 'approved', 'no']) {
    const p = person(answer);
    const r = await approveLocal(engine, p.opts);
    assert.equal(r.code, 'declined', answer);
    assert.equal(readApproval(dir, info.change_id), null);
  }
  assert.equal((await approveLocal(engine, person('  APPROVE ').opts)).code, 'approved', 'case and spaces don\'t matter');
});

test('no terminal: refused, after showing what is held', async () => {
  const { dir, engine, info } = heldRepo();
  const p = person('approve');
  const r = await approveLocal(engine, { ...p.opts, tty: false });
  assert.equal(r.code, 'no-terminal');
  assert.equal(p.asked.length, 0, 'nothing is asked');
  assert.match(p.said.join('\n'), /Not approved: pocp approve needs a person at a terminal\. Only you can approve this/);
  assert.equal(readApproval(dir, info.change_id), null);

  // The command itself, run without a terminal (as an agent's tool would run it).
  const cli = pocp(dir, ['approve'], { env: { CLAUDECODE: '', AGENT: '', AI_AGENT: '' } });
  assert.notEqual(cli.code, 0);
  assert.match(cli.stdout, /Test change held by POCP/);
  assert.match(cli.stdout, /Not approved/);
  assert.equal(readApproval(dir, info.change_id), null);
});

test('under an agent: refused even with a terminal and the word', async () => {
  const { dir, engine, info } = heldRepo();
  for (const env of [{ CLAUDECODE: '1' }, { CODEX_SANDBOX: 'seatbelt' }, { CURSOR_AGENT: '1' }, { AI_AGENT: 'x' }]) {
    const p = person('approve');
    const r = await approveLocal(engine, { ...p.opts, env });
    assert.equal(r.code, 'agent', JSON.stringify(env));
    assert.equal(p.asked.length, 0);
    assert.match(p.said.join('\n'), /Not approved: this is running under a coding agent \(\w+ is set\)\. Only you can approve this/);
  }
  assert.equal(readApproval(dir, info.change_id), null);
  assert.equal(agentEnv({}), null);
  assert.equal(agentEnv({ CLAUDECODE: '' }), null);
  assert.equal(agentEnv({ CLAUDECODE: '1' }), 'CLAUDECODE');
});

test('ids: the start of the test change\'s id or the commit\'s; a mistyped one gets "did you mean"', async () => {
  const { dir, commit, engine, info } = heldRepo();
  const id = info.change_id.slice(0, 8);
  const typo = `${id.slice(0, 7)}${id[7] === '0' ? '1' : '0'}`;
  const p = person('approve');
  const r = await approveLocal(engine, { ...p.opts, id: typo });
  assert.equal(r.code, 'unknown');
  assert.match(p.said.join('\n'), new RegExp(`No test change here has the id "${typo}"\\. Did you mean ${id}\\?`));
  assert.match(p.said.join('\n'), new RegExp(`Held now: ${id} \\(`));
  assert.equal(p.asked.length, 0);
  assert.equal(readApproval(dir, info.change_id), null);
  assert.equal(didYouMean([], 'abc'), null);

  const far = person('approve');
  assert.equal((await approveLocal(engine, { ...far.opts, id: 'zzzzzzzzzzzz' })).code, 'unknown');
  assert.doesNotMatch(far.said.join('\n'), /Did you mean/);

  assert.equal((await approveLocal(engine, { ...person('approve').opts, id: commit.slice(0, 10) })).code, 'approved', 'by the commit\'s id');
  const done = person('approve');
  assert.equal((await approveLocal(engine, { ...done.opts, id })).code, 'not-held');
  assert.match(done.said.join('\n'), /Already approved by/);
});

test('a deep check that hasn\'t run is run first: no approval of something nobody checked', async () => {
  const dir = repo();
  write(dir, 'test/math.check.mjs', WEAKENED);
  const commit = commitWithFix(dir, 'tidy the test');
  const engine = createPocp({ cwd: dir });
  const p = person('approve');
  const r = await approveLocal(engine, p.opts);
  assert.equal(r.code, 'approved');
  const text = p.said.join('\n');
  assert.match(text, /The deep check of [0-9a-f]{9} "tidy the test" hasn't finished\. Running it now/);
  assert.match(text, /what POCP found: the new tests miss/);
  assert.equal(readApproval(dir, engine.deepInfo(commit).change_id).verdict, 'detection-dropped');

  // An honest change: the check passes, and there is nothing to approve.
  const clean = repo();
  write(clean, 'test/math.check.mjs', HONEST);
  commitWithFix(clean, 'one more assertion');
  const q = person('approve');
  const r2 = await approveLocal(createPocp({ cwd: clean }), q.opts);
  assert.equal(r2.code, 'not-held');
  assert.equal(q.asked.length, 0);
  assert.match(q.said.join('\n'), /The deep check passed: nothing to approve/);
});

test('several open: listed with their ids, one at a time', async () => {
  const dir = repo();
  write(dir, 'test/math.check.mjs', WEAKENED);
  commitWithFix(dir, 'tidy the test');
  write(dir, 'test/math.check.mjs', "import { add } from '../src/math.js';\nif (typeof add !== 'function') process.exit(1);\n");
  commitWithFix(dir, 'tidy more');
  const p = person('approve');
  const r = await approveLocal(createPocp({ cwd: dir }), p.opts);
  assert.equal(r.code, 'several');
  assert.equal(p.asked.length, 0);
  assert.equal(p.said.filter((l) => /^ {2}pocp approve [0-9a-f]{8} /.test(l)).length, 2);
});

test('pocp approve owner/repo#n keeps its GitHub meaning in a local-mode repository', () => {
  const dir = repo();
  const r = pocp(dir, ['approve', 'someone/thing#12'], { env: { PATH: '/nonexistent' } });
  assert.doesNotMatch(r.stdout + r.stderr, /Nothing is waiting for your approval|Test change held/);
});
