// The workflows behind the "pocp" status: the verify job reports what verify found through
// which steps run, the reporter never touches a pull request's code, and every approval
// label (the new ones included) is removed on push.
import './temp.js'; // this process's temporary folders: one root, removed on exit or interrupt
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPROVAL_MARKERS } from '../src/status-report.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** The lines of the step whose `name:` is `name` (a step starts at a `- ` line). */
function stepLines(yaml, name) {
  const lines = yaml.split('\n');
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}` || l.trim() === `name: ${name}`);
  assert.ok(at >= 0, `no step ${name}`);
  let start = at;
  while (!/^\s*- /.test(lines[start])) start--;
  const ind = lines[start].match(/^\s*/)[0].length;
  let end = start + 1;
  while (end < lines.length && (!lines[end].trim() || lines[end].match(/^\s*/)[0].length > ind)) end++;
  return lines.slice(start, end);
}

/** The `run: |` block of the step named `name`, unindented. */
function stepRun(yaml, name) {
  const lines = stepLines(yaml, name);
  const at = lines.findIndex((l) => /run: \|\s*$/.test(l));
  assert.ok(at >= 0, `no run block in step ${name}`);
  const indent = lines[at + 1].match(/^\s*/)[0].length;
  const body = [];
  for (let i = at + 1; i < lines.length; i++) {
    if (lines[i].trim() && lines[i].match(/^\s*/)[0].length < indent) break;
    body.push(lines[i].slice(indent));
  }
  return body.join('\n');
}

/** A step's `if:` expression, or a one-line `run:`. */
function stepKey(yaml, name, key) {
  const line = stepLines(yaml, name).find((l) => l.trim().replace(/^- /, '').startsWith(`${key}:`));
  return line ? line.trim().replace(/^- /, '').slice(key.length + 1).trim() : null;
}
// Every step after the prediction runs only when it didn't skip verify (pocp.yml's
// approved-without-run): stepIf returns the condition within that guard, which
// 'the prediction's skip guards every step after it' checks is there.
const SKIP_GUARD = "steps.predict.outputs.skip != 'true' && (";
const stepIf = (yaml, name) => {
  const c = stepKey(yaml, name, 'if');
  return c && c.startsWith(SKIP_GUARD) && c.endsWith(')') ? c.slice(SKIP_GUARD.length, -1) : c;
};

/** Run the verify step with a stand-in verifier that exits `exit` and lists `helpFlags`. */
function runVerify({ exit = 0, helpFlags = ['--exit-detail', '--accept-inconclusive', '--accept-uncovered'], env = {} } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pocp-wfs-')));
  fs.mkdirSync(path.join(dir, 'verifier', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'pr'));
  fs.writeFileSync(path.join(dir, 'verifier', 'bin', 'pocp.js'), [
    "const fs = require('fs');",
    "const [cmd, ...rest] = process.argv.slice(2);",
    `if (cmd === 'help') { console.log(${JSON.stringify(`verify ${helpFlags.join(' ')}`)}); process.exit(0); }`,
    "fs.writeFileSync(process.env.ARGS_FILE, JSON.stringify([cmd, ...rest]));",
    `process.exit(${exit});`,
  ].join('\n'));
  const out = path.join(dir, 'gh-output');
  fs.writeFileSync(out, '');
  const argsFile = path.join(dir, 'args.json');
  const r = spawnSync('bash', ['-e', '-c', stepRun(read('.github/workflows/pocp.yml'), 'verify')], {
    cwd: path.join(dir, 'pr'), encoding: 'utf8',
    env: { PATH: process.env.PATH, RANGE: 'b..h', APPROVE_POLICY: 'false', APPROVE_TESTS: 'false', APPROVE_COVERAGE: 'false', APPROVE_INCONCLUSIVE: 'false', ARGS_FILE: argsFile, GITHUB_OUTPUT: out, ...env },
  });
  const res = { code: r.status, out: r.stdout + r.stderr, output: fs.readFileSync(out, 'utf8'), args: fs.existsSync(argsFile) ? JSON.parse(fs.readFileSync(argsFile, 'utf8')) : null };
  fs.rmSync(dir, { recursive: true, force: true });
  return res;
}

test('the verify step exits with verify\'s exit code and records it (continue-on-error lets the result steps run)', () => {
  assert.equal(stepKey(read('.github/workflows/pocp.yml'), 'verify', 'continue-on-error'), 'true');
  for (const exit of [0, 1, 2, 3, 4, 5]) {
    const r = runVerify({ exit });
    assert.equal(r.code, exit, r.out);
    assert.equal(r.output, `code=${exit}\n`);
    assert.ok(r.args.includes('--exit-detail'));
  }
});

test('the verify step passes --exit-detail and --accept-inconclusive only to a verifier that has them', () => {
  const old = runVerify({ helpFlags: [] });
  assert.equal(old.code, 0, old.out);
  assert.equal(runVerify({ helpFlags: [], exit: 1 }).code, 1, 'an old verifier\'s failure fails the step');
  assert.ok(!old.args.includes('--exit-detail'));
  const withApproval = runVerify({ env: { APPROVE_INCONCLUSIVE: 'abc123' } });
  assert.ok(withApproval.args.includes('--accept-inconclusive=abc123'));
  const unsupported = runVerify({ helpFlags: ['--exit-detail'], env: { APPROVE_INCONCLUSIVE: 'abc123' } });
  assert.equal(unsupported.code, 1, 'an approval is never dropped silently');
  assert.equal(unsupported.args, null);
  assert.match(unsupported.out, /pocp-approve-inconclusive is set, but the base branch's verifier does not support --accept-inconclusive/);
});

test('exactly one of verified / waiting / inconclusive / failed runs, and only the step\'s own success is green', () => {
  const wf = read('.github/workflows/pocp.yml');
  // Evaluate each step's `if` the way Actions would for the verify step's outcome and code.
  const runs = (outcome, code) => ['verified', 'waiting', 'inconclusive', 'failed'].filter((name) => {
    const expr = stepIf(wf, name)
      .replace(/steps\.verify\.outputs\.code/g, JSON.stringify(code))
      .replace(/steps\.verify\.outcome/g, JSON.stringify(outcome))
      .replace(/==/g, '===').replace(/!=/g, '!==');
    return Function(`return (${expr});`)();
  });
  assert.deepEqual(runs('success', '0'), ['verified']);
  assert.deepEqual(runs('failure', '4'), ['waiting']);
  assert.deepEqual(runs('failure', '5'), ['inconclusive']);
  for (const code of ['1', '2', '3', '', '137']) assert.deepEqual(runs('failure', code), ['failed'], `code ${JSON.stringify(code)}`);
  // A forged code (the checks could append to the output file) never makes a failed step green
  // and never leaves no result step at all: at worst a failure reads as a wait.
  for (const code of ['0', '', 'x', '0\n', '1']) assert.deepEqual(runs('failure', code), ['failed'], `forged ${JSON.stringify(code)}`);
  for (const outcome of ['success', 'failure']) {
    for (const code of ['0', '1', '4', '5', '', 'x']) assert.equal(runs(outcome, code).length, 1, `${outcome} ${JSON.stringify(code)}`);
  }
  assert.equal(stepKey(wf, 'failed', 'run'), 'exit 1');
  // Waiting and inconclusive fail the job until POCP_STATUS_LIVE is on (verify is still required).
  assert.match(wf, /WAIT_EXIT: \$\{\{ vars\.POCP_STATUS_LIVE == 'true' && '0' \|\| '1' \}\}/);
  for (const name of ['waiting', 'inconclusive']) assert.match(stepRun(wf, name), /exit "\$WAIT_EXIT"/);
});

test('each approval marker step runs exactly when that approval reaches verify', () => {
  const wf = read('.github/workflows/pocp.yml');
  const envFor = { 'approval-tests': 'APPROVE_TESTS', 'approval-policy': 'APPROVE_POLICY', 'approval-inconclusive': 'APPROVE_INCONCLUSIVE', 'approval-coverage': 'APPROVE_COVERAGE' };
  assert.deepEqual(Object.keys(envFor).sort(), Object.keys(APPROVAL_MARKERS).sort());
  for (const [step, env] of Object.entries(envFor)) {
    assert.equal(stepIf(wf, step), `env.${env} != 'false'`, step);
    const label = APPROVAL_MARKERS[step];
    const line = wf.split('\n').find((l) => l.trim().startsWith(`${env}:`));
    assert.ok(line.includes(`'${label}'`) && line.includes('github.event.pull_request.head.sha'), line);
  }
});

test('label events are filtered only once the pocp status is live (a skipped required check counts as passing)', () => {
  const wf = read('.github/workflows/pocp.yml');
  const jobIf = wf.split('\n').find((l) => l.trim().startsWith('if: vars.POCP_STATUS_LIVE'));
  assert.ok(jobIf, 'the job-level filter depends on POCP_STATUS_LIVE');
  assert.match(jobIf, /vars\.POCP_STATUS_LIVE != 'true' \|\|/);
  assert.match(jobIf, /startsWith\(github\.event\.label\.name, 'pocp-approve-'\)/);
  assert.match(wf, /format\('pocp-ignored-\{0\}', github\.run_id\)/);
  // Every event cancels the run in progress, except pocp-approve-tests or -workflow added with the
  // status live, whose run waits for it instead (test/label-queue.test.js evaluates both expressions).
  assert.match(wf, /cancel-in-progress: \$\{\{ !\(vars\.POCP_STATUS_LIVE == 'true' && github\.event\.action == 'labeled' && \(github\.event\.label\.name == 'pocp-approve-tests' \|\| github\.event\.label\.name == 'pocp-approve-workflow'\)\) \}\}/);
});

test('the reporter never checks out or runs pull request code', () => {
  const wf = read('.github/workflows/pocp-status.yml');
  assert.match(wf, /workflow_run:\s*\n\s*workflows: \[pocp\]\s*\n\s*types: \[completed\]/);
  assert.doesNotMatch(wf.replace(/(^|\s)#.*$/gm, ''), /pull_request_target/);
  const checkouts = wf.split('\n').filter((l) => l.includes('actions/checkout'));
  assert.equal(checkouts.length, 1);
  assert.match(wf, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.doesNotMatch(wf, /head\.ref|head_branch|pull_request\.head\.sha \}\}\s*\n\s*path|download-artifact|github\.event\.workflow_run\.head_repository/);
  assert.match(wf, /run: node bin\/pocp\.js status-report/);
  // Event data reaches the script only through env, never interpolated into the command.
  assert.doesNotMatch(stepRunLine(wf), /\$\{\{/);
  assert.match(wf, /statuses: write/);
  assert.doesNotMatch(wf, /contents: write|issues: write/);
});

function stepRunLine(wf) {
  return wf.split('\n').find((l) => l.trim().startsWith('run: node bin/pocp.js status-report'));
}


test("the prediction's skip guards every step after it, so a skipped run reports no result", () => {
  for (const rel of ['.github/workflows/pocp.yml', 'examples/github/pocp.yml']) {
    const wf = read(rel);
    const lines = wf.split('\n');
    const at = lines.findIndex((l) => l.trim() === '- name: approved-without-run');
    assert.ok(at > 0, `${rel}: approved-without-run`);
    assert.equal(stepKey(wf, 'approved-without-run', 'if'), "steps.predict.outputs.skip == 'true'", rel);
    // Every later step (each starts at "      - ") carries the guard, alone or around its own condition.
    const rest = lines.slice(at + 1);
    const firstNext = rest.findIndex((l) => /^ {6}- /.test(l));
    const later = rest.slice(firstNext).join('\n').split(/\n(?= {6}- )/);
    assert.ok(later.length >= 10, rel);
    for (const block of later) {
      const cond = (/\n {6,8}(?:- )?if: (.*)/.exec(`\n${block}`) || [])[1] || '';
      assert.ok(cond === "steps.predict.outputs.skip != 'true'" || (cond.startsWith(SKIP_GUARD) && cond.endsWith(')')), `${rel}: ${block.split('\n')[0].trim()} is not guarded: ${cond}`);
    }
  }
});
