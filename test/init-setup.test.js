// pocp init, for a first setup: local mode gets no GitHub-only advice or settings, and a project
// with an npm test script is offered "npm test" as its first rule (added only when asked).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { npmTestRule } from '../src/init.js';
import { pocp, read, tmpRepo, write } from './helpers.js';

const config = (dir) => JSON.parse(read(dir, '.proof/config.json'));
const rules = (dir) => JSON.parse(read(dir, '.proof/rules.json'));

function npmProject(test = 'node --test') {
  const dir = tmpRepo();
  write(dir, 'package.json', `${JSON.stringify({ name: 'sample', scripts: { test } }, null, 2)}\n`);
  write(dir, 'src/math.js', 'export const add = (a, b) => a + b;\n');
  write(dir, 'test/math.test.js', "import '../src/math.js';\n");
  return dir;
}

test('init --local writes no GitHub branch setting and prints no GitHub advice', () => {
  const dir = tmpRepo();
  const r = pocp(dir, ['init', '--local']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(config(dir).ci, { mode: 'local' }, 'ci.require_up_to_date is a GitHub setting: not written in local mode');
  assert.doesNotMatch(r.stdout, /github|label|workflow|pull request/i);
  // With CI, the setting is still written out so the choice is visible.
  const gh = tmpRepo();
  assert.equal(pocp(gh, ['init']).code, 0);
  assert.equal(config(gh).ci.require_up_to_date, true);
});

test('init offers "npm test" as the first rule, and does not add it on its own', () => {
  const dir = npmProject();
  const r = pocp(dir, ['init', '--local']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /first rule \(offered, not added\): package\.json has a test script, so a first rule could run "npm test" whenever a file in src\/\*\* changes\. To add it: pocp init --test-rule/);
  assert.deepEqual(rules(dir).requirements, [], 'an offer, not a silent change');
  const json = pocp(dir, ['init', '--json']);
  assert.deepEqual(json.json.first_rule, { rule: { id: 'tests', globs: ['src/**'], obligation: { kind: 'test', run: 'npm test' } }, added: false, command: 'pocp init --test-rule' });
});

test('init --test-rule adds the rule, which rules check accepts; with rules already there it adds nothing', () => {
  const dir = npmProject();
  const r = pocp(dir, ['init', '--local', '--test-rule']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /first rule added \(\.proof\/rules\.json, "tests"\): run "npm test" whenever a file in src\/\*\* changes/);
  assert.deepEqual(rules(dir).requirements, [{ id: 'tests', globs: ['src/**'], obligation: { kind: 'test', run: 'npm test' }, source: 'author' }]);
  assert.equal(pocp(dir, ['rules', 'check']).code, 0);
  // Again: the project has a rule now, so nothing is offered or added twice.
  const again = pocp(dir, ['init', '--test-rule']);
  assert.match(again.stdout, /first rule not added: \.proof\/rules\.json already has 1 requirement/);
  assert.equal(rules(dir).requirements.length, 1);
  assert.doesNotMatch(pocp(dir, ['init']).stdout, /first rule/);
});

test('no offer for npm\'s placeholder test script or a project without package.json; JS files outside src/ get extension globs', () => {
  const placeholder = npmProject('echo "Error: no test specified" && exit 1');
  assert.equal(npmTestRule(placeholder), null);
  assert.doesNotMatch(pocp(placeholder, ['init']).stdout, /first rule/);
  const none = tmpRepo();
  write(none, 'main.py', 'print(1)\n');
  assert.doesNotMatch(pocp(none, ['init']).stdout, /first rule/);
  const flat = tmpRepo();
  write(flat, 'package.json', '{"scripts":{"test":"node test.js"}}\n');
  write(flat, 'index.js', 'module.exports = 1;\n');
  write(flat, 'index.test.js', "require('./index.js');\n");
  assert.deepEqual(npmTestRule(flat).globs, ['**/*.js']);
});
