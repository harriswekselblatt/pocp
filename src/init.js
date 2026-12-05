import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContainer } from './contain.js';
import { configuredHooksPath, git, hooksDir, PROOF_DIR, repoRoot } from './git.js';
import { matchGlob } from './glob.js';
import { DEFAULT_EVAL_EXCLUDE } from './mutants.js';
import { DEFAULT_RULES } from './store.js';
import { DEFAULT_GUARD_MUTANTS } from './guard.js';

export const HOOK_BEGIN = '# >>> pocp >>>';
export const HOOK_END = '# <<< pocp <<<';

// Marks a hook that pocp wrote whole, chaining to the hook that was there before.
export const CHAIN_MARK = '# pocp: chained hook';
// Where a chained hook's original goes.
export const ORIGINAL_SUFFIX = '.pre-pocp';
// How to install pocp: from the repository at a pinned commit (the npm name isn't pocp's).
// Single-quoted so it can be copied into a shell as is, and stays intact inside the hooks' echo "...".
export const INSTALL_HINT = "npm i -D 'github:harriswekselblatt/pocp#COMMIT_SHA'";

// The pocp that is running now. Hooks remember it, so a commit still finds pocp when it isn't
// in the project's node_modules or on PATH (for example, run once with npx or from a checkout).
export const SELF_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'pocp.js');

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// pocp_run runs pocp, or calls pocp_missing (defined per hook) when it can't be found. The
// project's own pinned copy comes before one on PATH; the pocp that installed the hooks is last.
function runner(known) {
  const fallback = known ? `\n  elif [ -x ${shQuote(known)} ]; then ${shQuote(known)} "$@"` : '';
  return `pocp_run() {
  if [ -n "$POCP_BIN" ]; then $POCP_BIN "$@"
  elif [ -x ./node_modules/.bin/pocp ]; then ./node_modules/.bin/pocp "$@"
  elif command -v pocp >/dev/null 2>&1; then pocp "$@"${fallback}
  else pocp_missing
  fi
}`;
}

/** The pocp path a hook remembers from install time, or null. */
export function recordedBin(hookText) {
  const m = /elif \[ -x '((?:[^']|'\\'')+)' \]; then/.exec(String(hookText || ''));
  return m ? m[1].replace(/'\\''/g, "'") : null;
}

const NOT_FOUND = `pocp: not found (install it with ${INSTALL_HINT}, or set POCP_BIN)`;

// pre-commit is the gate, so it fails closed. prepare-commit-msg and post-commit also run
// under "git commit --no-verify"; they only add trailers and record landings, so without pocp
// they warn and let the commit through. "pocp verify --require-coverage" (in CI, or before a
// merge in local mode) still flags a commit that needed proof and has none.
export function hookBodies(known = SELF_BIN) {
  const RUNNER = runner(known);
  return {
    'pre-commit': `${RUNNER}\npocp_missing() { echo "${NOT_FOUND}; this commit can't be checked, so it is blocked. To commit without the check once: git commit --no-verify (pocp verify still flags it)" >&2; return 1; }\nexport POCP_GATE_SOURCE=hook\npocp_run gate || exit $?`,
    'prepare-commit-msg': `${RUNNER}\npocp_missing() { echo "${NOT_FOUND}; warning: committing without proof trailers. pocp verify will flag this commit if it needed proof" >&2; return 0; }\ncase "$2" in merge|squash) ;; *) pocp_run trailer "$1" "$2" || exit $? ;; esac`,
    'post-commit': `${RUNNER}\npocp_missing() { echo "${NOT_FOUND}; warning: this commit's landing was not recorded" >&2; return 0; }\npocp_run land --quiet || true\n# The deep check of a test change runs after the commit, in the background (pocp deep).\npocp_run deep enqueue --quiet 2>/dev/null || true`,
    // The gate the deep check moved to (src/ship.js). It fails closed, like pre-commit.
    'pre-push': `${RUNNER}\npocp_missing() { echo "${NOT_FOUND}; this push can't be checked, so it is blocked. To push without the check once: git push --no-verify" >&2; return 1; }\npocp_run ship --hook "$1" || exit $?`,
  };
}
export const HOOKS = hookBodies();

function block(body) {
  return `${HOOK_BEGIN}\n# Installed by pocp. Edit outside these markers; "pocp hooks uninstall" removes this block.\n${body}\n${HOOK_END}\n`;
}

/**
 * A hook pocp owns whole: it runs the original hook (moved to <name>.pre-pocp) first, so its
 * formatters and checks see the commit first and a failure still stops it, then pocp's step.
 * post-commit can't stop anything, so there both always run.
 */
function chainedHook(name, body) {
  const original = name === 'post-commit'
    ? 'if [ -x "$pocp_original" ]; then "$pocp_original" "$@"; fi'
    : 'if [ -x "$pocp_original" ]; then "$pocp_original" "$@" || exit $?; fi';
  return [
    '#!/bin/sh',
    HOOK_BEGIN,
    `# Installed by pocp. The hook that was here is now ${name}${ORIGINAL_SUFFIX}: it runs first, then pocp.`,
    '# "pocp hooks uninstall" puts it back.',
    CHAIN_MARK,
    `pocp_original="$(dirname "$0")/${name}${ORIGINAL_SUFFIX}"`,
    original,
    body,
    HOOK_END,
    '',
  ].join('\n');
}

const SH_SHEBANG = /^#!\s*(?:\/usr\/bin\/env\s+(?:-S\s+)?)?(?:\/\S*\/)?(?:sh|bash|dash|zsh|ksh)(?:\s|$)/;
const codeLines = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

/** The interpreter a hook's shebang names, or null for sh-compatible hooks (and no shebang). */
export function nonShellInterpreter(text) {
  const first = String(text || '').split('\n')[0];
  if (!first.startsWith('#!') || SH_SHEBANG.test(first)) return null;
  const words = first.slice(2).trim().split(/\s+/);
  const prog = words[0]?.endsWith('/env') ? words.find((w, i) => i > 0 && !w.startsWith('-')) : words[0];
  return (prog || first.slice(2).trim()).split('/').pop() || 'unknown';
}

/**
 * Why pocp's block, appended to this (sh) hook, would never run: an `exec` that replaces the
 * shell, or an unconditional top-level `exit`. Null when it would run. Redirections such as
 * `exec 1>&2` don't replace the shell.
 */
export function unreachableReason(text) {
  const code = codeLines(String(text || ''));
  const ex = /(?:^|[;&|]\s*|\b(?:then|else|do)\s+)exec\s+(?!\d*[<>])([^\s<>;&|]+)/m.exec(code);
  if (ex) return `it ends by running "exec ${ex[1]}"`;
  if (/^exit\b/m.test(code)) return 'it calls "exit" at the top level';
  return null;
}

/** Would appending pocp's block to this existing hook be unsafe? Then it is chained instead. */
function mustChain(text) {
  if (nonShellInterpreter(text)) return true;
  const code = codeLines(text);
  return /\bexec\b/.test(code) || /^\s*exit\b/m.test(code);
}

function stripBlock(text) {
  const start = text.indexOf(HOOK_BEGIN);
  if (start === -1) return text;
  const end = text.indexOf(HOOK_END, start);
  if (end === -1) return text;
  return text.slice(0, start) + text.slice(end + HOOK_END.length).replace(/^\n/, '');
}

// Ecosystems pocp init looks for: a marker file, and the extensions of its code.
const ECOSYSTEMS = [
  { lang: 'JavaScript/TypeScript', marker: /(^|\/)package\.json$/, ext: /\.(m?[jt]sx?|c[jt]s)$/ },
  { lang: 'Python', marker: /(^|\/)(pyproject\.toml|setup\.py|setup\.cfg|pytest\.ini|\.pytest\.ini|tox\.ini|requirements[^/]*\.txt)$/, ext: /\.py$/ },
  { lang: 'Ruby', marker: /(^|\/)(Gemfile|\.rspec|[^/]+\.gemspec)$/, ext: /\.rb$/ },
  { lang: 'Go', marker: /(^|\/)go\.mod$/, ext: /\.go$/ },
  { lang: 'Rust', marker: /(^|\/)Cargo\.toml$/, ext: /\.rs$/ },
  { lang: 'Java/Kotlin', marker: /(^|\/)(pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|build\.sbt)$/, ext: /\.(java|kt|kts|scala|groovy)$/ },
  { lang: 'C#', marker: /\.(csproj|sln|fsproj)$/, ext: /\.(cs|fs)$/ },
  { lang: 'PHP', marker: /(^|\/)composer\.json$/, ext: /\.php$/ },
];
// A file named like a test, in any language: a.test.js, test_a.py, AThing_spec.rb, FooTest.java.
const TEST_NAME = /(^|[._-])(tests?|specs?)([._-][^/]*)?\.\w+$|^(tests?|specs?)[._-]|(Tests?|Spec|IT|Suite)\.\w+$/;

const SOURCE_DIRS = /^(src|lib|app|apps|source|sources|pkg|packages|internal|cmd|main)$/;
const DOC_DIRS = /^(docs?|documentation)$/;
const TEST_DIR_SETUP = /^(__init__\.py|conftest\.py)$/;

/** Folders a runner config declares as where its tests live (pytest testpaths, jest roots, ...). */
function declaredTestDirs(root, files) {
  const out = new Map(); // dir → where it was declared
  const read = (rel) => {
    try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; }
  };
  const add = (dir, from, base = '') => {
    const clean = String(dir).replace(/^<rootDir>\/?/, '').replace(/^\.\//, '').replace(/\/+$/, '').replace(/\/\*.*$/, '');
    if (!clean || clean === '.' || clean.startsWith('/') || clean.split('/').includes('..') || /[*?{}[\]]/.test(clean)) return;
    const full = base ? `${base}/${clean}` : clean;
    // Runners also search source folders for co-located tests (jest roots: ["src"]); those
    // hold the code, so they are not test folders.
    if (SOURCE_DIRS.test(path.posix.basename(full))) return;
    if (files.some((f) => f.startsWith(`${full}/`))) out.set(full, from);
  };
  for (const rel of files) {
    const base = path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel);
    const name = path.posix.basename(rel);
    if (name === 'pyproject.toml' || name === 'pytest.ini' || name === '.pytest.ini' || name === 'setup.cfg' || name === 'tox.ini') {
      const m = /^\s*testpaths\s*=\s*(\[[^\]]*\]|[^\n]+(?:\n[ \t]+[^\n]+)*)/m.exec(read(rel));
      if (m) for (const d of m[1].replace(/[[\]"',]/g, ' ').split(/\s+/).filter(Boolean)) add(d, `${rel} testpaths`, base);
    } else if (name === 'package.json') {
      let pkg = {};
      try { pkg = JSON.parse(read(rel)); } catch { /* not JSON */ }
      for (const d of pkg.jest?.roots || []) add(d, `${rel} jest.roots`, base);
      const test = pkg.scripts?.test || '';
      for (const tok of test.split(/\s+/)) if (/^[\w.-]+\/?$/.test(tok) && !/^(node|npm|npx|jest|vitest|mocha|ava|tap|run|test)$/.test(tok) && fs.existsSync(path.join(root, base, tok)) && fs.statSync(path.join(root, base, tok)).isDirectory()) add(tok, `${rel} scripts.test`, base);
    } else if (/^\.mocharc\.(json|ya?ml|c?js)$/.test(name)) {
      const m = /["']?spec["']?\s*[:=]\s*\[?\s*["']([^"'*]+)/.exec(read(rel));
      if (m) add(path.posix.dirname(m[1]) === '.' ? m[1] : m[1].split('/')[0], `${rel} spec`, base);
    } else if (name === '.rspec') {
      const m = /--default-path[ =](\S+)/.exec(read(rel));
      if (m) add(m[1], `${rel} --default-path`, base);
    } else if (/^phpunit(\.dist)?\.xml(\.dist)?$/.test(name)) {
      for (const m of read(rel).matchAll(/<directory[^>]*>([^<]+)<\/directory>/g)) add(m[1].trim(), `${rel} testsuite`, base);
    } else if (name === 'pom.xml') {
      const m = /<testSourceDirectory>([^<]+)<\/testSourceDirectory>/.exec(read(rel));
      if (m) add(m[1].replace(/^\$\{(project\.)?basedir\}\//, ''), `${rel} testSourceDirectory`, base);
    } else if (name === 'Cargo.toml') {
      for (const m of read(rel).matchAll(/\[\[test\]\][^[]*?\bpath\s*=\s*"([^"]+)"/g)) add(path.posix.dirname(m[1]), `${rel} [[test]]`, base);
    }
  }
  return out;
}

/**
 * Where this repository's tests are, per ecosystem, and which of them the default test
 * patterns don't cover. Returns { ecosystems: [{ lang, globs: [{ glob, files }] }], extra,
 * uncovered } where `extra` are globs to add to guard.extra_test_globs and `uncovered` are
 * test-named files nothing covers (listed for a person to check).
 */
export function detectTestLayout(cwd) {
  const root = repoRoot(cwd);
  const files = (git(root, ['ls-files', '-co', '--exclude-standard', '-z'], { trim: false, allowFail: true }) || '')
    .split('\0').filter((f) => f && !f.startsWith(`${PROOF_DIR}/`) && !f.split('/').includes('node_modules'));
  const covered = (f, globs) => globs.some((gl) => matchGlob(f, gl));
  const declared = declaredTestDirs(root, files);
  const isCode = (f) => ECOSYSTEMS.some((e) => e.ext.test(f));
  const extra = [];
  const skipped = {}; // declared dir → why it is not added as a test folder
  for (const d of declared.keys()) {
    const inside = files.filter((f) => f.startsWith(`${d}/`));
    if (inside.every((f) => covered(f, DEFAULT_EVAL_EXCLUDE))) continue;
    // Runners also collect doctests from documentation folders (astropy: testpaths "docs");
    // those hold docs, config and changelog fragments, not tests.
    if (DOC_DIRS.test(path.posix.basename(d))) {
      skipped[d] = 'is a documentation folder';
      continue;
    }
    // A source package that keeps its tests in folders inside it (sympy, astropy: testpaths
    // naming the package): `<dir>/**` would make every source file a test. The defaults
    // already find the tests inside it, so leave it to them.
    const code = inside.filter(isCode);
    const found = code.find((f) => covered(f, DEFAULT_EVAL_EXCLUDE));
    // Package markers and pytest setup sit in test folders too (xarray: properties/ holds
    // __init__.py, conftest.py and test_*.py), so they are no sign of source code.
    const source = code.find((f) => !covered(f, DEFAULT_EVAL_EXCLUDE) && !TEST_NAME.test(path.posix.basename(f)) && !TEST_DIR_SETUP.test(path.posix.basename(f)));
    if (found && source) {
      skipped[d] = `holds source code (${source}) as well as tests the default patterns already find (${found})`;
      continue;
    }
    extra.push(`${d}/**`);
  }
  const all = [...DEFAULT_EVAL_EXCLUDE, ...extra];
  const ecosystems = [];
  for (const eco of ECOSYSTEMS) {
    const code = files.filter((f) => eco.ext.test(f));
    if (!code.length && !files.some((f) => eco.marker.test(f))) continue;
    const counts = new Map();
    for (const f of code) {
      const glob = [...extra, ...DEFAULT_EVAL_EXCLUDE].find((gl) => matchGlob(f, gl));
      if (glob) counts.set(glob, (counts.get(glob) || 0) + 1);
    }
    if (!code.length) continue;
    ecosystems.push({ lang: eco.lang, globs: [...counts].sort((a, b) => b[1] - a[1]).map(([glob, n]) => ({ glob, files: n })) });
  }
  const uncovered = files.filter((f) => ECOSYSTEMS.some((e) => e.ext.test(f)) && TEST_NAME.test(path.posix.basename(f)) && !covered(f, all));
  return { ecosystems, extra, declared: Object.fromEntries(declared), skipped, uncovered };
}

/** Human lines describing a detected layout. */
export function formatLayout(layout, { written = false } = {}) {
  const lines = [];
  if (!layout.ecosystems.length) lines.push('test layout: no tests found yet; the default test patterns apply (see guard.extra_test_globs to add your own)');
  for (const e of layout.ecosystems) {
    lines.push(`test layout: ${e.lang}: ${e.globs.length ? e.globs.slice(0, 4).map((x) => `${x.glob} (${x.files})`).join(', ') : 'no test files found'}`);
  }
  if (layout.extra.length) {
    lines.push(`${written ? 'added to' : 'not covered by the defaults; add to'} guard.extra_test_globs in .proof/config.json: ${layout.extra.join(', ')}`);
  }
  const skipped = Object.entries(layout.skipped || {});
  if (skipped.length) {
    lines.push(`not counted as test folders: ${skipped.map(([d, why]) => `${d}/ (${layout.declared[d]}) ${why}`).join('; ')}; only the test files inside them count as tests (add a folder to guard.extra_test_globs to count all of it)`);
  }
  if (layout.uncovered.length) {
    lines.push(`named like tests but not covered by any test pattern (add them to guard.extra_test_globs if they are tests): ${layout.uncovered.slice(0, 6).join(', ')}${layout.uncovered.length > 6 ? ' …' : ''}`);
  }
  return lines;
}

/** Create `.proof/` with default config and rules. Existing files are left alone. */
/**
 * Set up .proof/. New projects get the fast test guard: no planted bugs (guard.mutants 0),
 * written into config.json so the choice is explicit. `deep` writes the planted-bug check
 * instead (guard.mutants 10). Projects set up before this kept the built-in default of 10,
 * which still applies when guard.mutants is absent, so an upgrade never turns deep mode off.
 */
export function initProofDir(cwd, { deep = false, github = false, local = false, testRule = false } = {}) {
  const root = repoRoot(cwd);
  const layout = detectTestLayout(root);
  const dir = path.join(root, PROOF_DIR);
  const created = [];
  const own = createContainer(root, { links: false });
  own.mkdir(`${PROOF_DIR}/packets`);
  own.mkdir(`${PROOF_DIR}/misses`);
  const write = (rel, content) => {
    const full = path.join(dir, rel);
    if (!fs.existsSync(full)) {
      own.replace(`${PROOF_DIR}/${rel}`, content);
      created.push(`${PROOF_DIR}/${rel}`);
    }
  };
  const config = { pocp: 1, packet_ttl_days: 14, run: { mode: 'clean', timeout_ms: 600000, env: 'inherit' }, snapshot: { link: ['node_modules'] } };
  config.guard = { mutants: deep ? DEFAULT_GUARD_MUTANTS : 0 };
  // Written out so the choice is visible: GitHub then requires a pull request to include the
  // latest base before it merges (pocp ci required --apply), so what merges is what was verified.
  // A GitHub branch setting, so local mode leaves it out (the built-in default is the same).
  config.ci = local ? {} : { require_up_to_date: true };
  // With the GitHub workflows, the pocp status (not the verify job) is the check that must pass:
  // a wait for approval is then yellow, not a red failure (docs/STATUS.md).
  if (github) config.ci.required_checks = ['pocp'];
  // Local mode: the git hooks are the gate and no CI is expected (docs/QUICKSTART.md, "No CI").
  if (local) config.ci.mode = 'local';
  if (layout.extra.length) {
    Object.assign(config.guard, {
      extra_test_globs: layout.extra,
      _note: `pocp init found tests the default patterns miss (${Object.entries(layout.declared).filter(([d]) => layout.extra.includes(`${d}/**`)).map(([d, from]) => `${d}/ from ${from}`).join('; ')}). Edit extra_test_globs to adjust.`,
    });
  }
  const configWritten = !fs.existsSync(path.join(dir, 'config.json'));
  write('config.json', `${JSON.stringify(config, null, 2)}\n`);
  write('rules.json', `${JSON.stringify(DEFAULT_RULES, null, 2)}\n`);
  write('.gitignore', 'runs/\n');
  write('packets/.gitkeep', '');
  write('misses/.gitkeep', '');
  if (local && !configWritten) setCiMode(root, 'local');
  // The first rule is only ever offered: added on --test-rule (or a yes at the terminal), never silently.
  const first = firstRule(root, { add: testRule });
  return { root, created, layout, layout_written: configWritten && layout.extra.length > 0, config_created: configWritten, first_rule: first };
}

// What `npm init` writes when there are no tests: a test script that only fails.
const NPM_PLACEHOLDER_TEST = /no test specified/;
const JS_EXT = ['js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx'];

/**
 * The rule `pocp init` offers when the project has an npm test script: run `npm test` when the
 * source changes. Its globs are the top-level source folders (src/, lib/, ...) or, without any,
 * the JS/TS files tracked outside the test folders. Null when there is no usable test script.
 */
export function npmTestRule(cwd) {
  const root = repoRoot(cwd);
  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch { return null; }
  const script = pkg?.scripts?.test;
  if (typeof script !== 'string' || !script.trim() || NPM_PLACEHOLDER_TEST.test(script)) return null;
  const files = (git(root, ['ls-files', '-co', '--exclude-standard', '-z'], { trim: false, allowFail: true }) || '')
    .split('\0').filter((f) => f && !f.startsWith(`${PROOF_DIR}/`) && !f.split('/').includes('node_modules'));
  const dirs = [...new Set(files.filter((f) => f.includes('/')).map((f) => f.split('/')[0]))].filter((d) => SOURCE_DIRS.test(d)).sort();
  let globs = dirs.map((d) => `${d}/**`);
  if (!globs.length) {
    const code = files.filter((f) => JS_EXT.some((e) => f.endsWith(`.${e}`)) && !DEFAULT_EVAL_EXCLUDE.some((gl) => matchGlob(f, gl)));
    globs = JS_EXT.map((e) => `**/*.${e}`).filter((gl) => code.some((f) => matchGlob(f, gl)));
  }
  if (!globs.length) return null;
  return { id: 'tests', globs, obligation: { kind: 'test', run: 'npm test' } };
}

/**
 * The npm test rule as an offer: { rule, added, command } when rules.json has no requirements
 * yet (adding it when `add`), or { rule, added: false, reason } when it has some. Null when the
 * project has no npm test script.
 */
export function firstRule(cwd, { add = false } = {}) {
  const root = repoRoot(cwd);
  const rule = npmTestRule(root);
  if (!rule) return null;
  const file = path.join(root, PROOF_DIR, 'rules.json');
  let rules;
  try { rules = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (Array.isArray(rules.requirements) && rules.requirements.length) {
    return add ? { rule, added: false, reason: `.proof/rules.json already has ${rules.requirements.length} requirement(s); add it there by hand if you want it` } : null;
  }
  if (!add) return { rule, added: false, command: 'pocp init --test-rule' };
  rules.requirements = [{ ...rule, source: 'author' }];
  createContainer(root, { links: false }).replace(`${PROOF_DIR}/rules.json`, `${JSON.stringify(rules, null, 2)}\n`);
  return { rule, added: true };
}

/**
 * Set ci.mode in .proof/config.json: "local" writes it, "github" (the default) removes it.
 * Returns true when the file changed. The file is rewritten as formatted JSON.
 */
export function setCiMode(root, mode) {
  const file = path.join(root, PROOF_DIR, 'config.json');
  const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { pocp: 1 };
  const current = config.ci?.mode || 'github';
  if (current === mode) return false;
  if (mode === 'local') {
    config.ci = { ...config.ci, mode };
    // Local mode never hands checks to CI: the hooks are the only gate (src/handoff.js).
    delete config.ci.defer_heavy;
  }
  else delete config.ci.mode;
  createContainer(root, { links: false }).replace(`${PROOF_DIR}/config.json`, `${JSON.stringify(config, null, 2)}\n`);
  return true;
}

/**
 * Install the pre-commit, prepare-commit-msg and post-commit hooks. Existing hooks are kept.
 * A plain sh hook gets the pocp block appended (or replaced if already there). A hook in
 * another language (node, python), or one that uses `exec` or `exit` (so an appended block
 * might never run), is chained instead: it moves to <hook>.pre-pocp and a pocp hook runs it,
 * then pocp. Hooks installed by older versions that appended to such a hook are repaired.
 * Refuses when core.hooksPath is set, unless `force`, since that folder may be shared.
 */
export function installHooks(cwd, { force = false, bin = SELF_BIN } = {}) {
  const root = repoRoot(cwd);
  const custom = configuredHooksPath(root);
  if (custom && !force) {
    return { installed: [], refused: `core.hooksPath is set to "${custom}", which may be shared by other repos. Re-run with --force to install there anyway.` };
  }
  const dir = hooksDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const installed = [];
  const warnings = [];
  const chained = [];
  for (const [name, body] of Object.entries(hookBodies(bin))) {
    const file = path.join(dir, name);
    const original = `${file}${ORIGINAL_SUFFIX}`;
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (existing !== null && existing.includes(CHAIN_MARK)) {
      // Already chained: refresh pocp's part, leave the original where it is.
      fs.writeFileSync(file, chainedHook(name, body));
      fs.chmodSync(file, 0o755);
      installed.push(file);
      if (fs.existsSync(original)) chained.push(name);
      continue;
    }
    let text = existing === null ? '#!/bin/sh\n' : stripBlock(existing);
    if (existing !== null && text.trim() !== '' && mustChain(text)) {
      if (fs.existsSync(original)) {
        warnings.push(`${name}: not installed. The existing hook can't have pocp appended (${nonShellInterpreter(text) ? `it runs with ${nonShellInterpreter(text)}` : 'it uses exec or exit'}), and ${path.basename(original)} already exists, so it can't be moved aside. Move one of them, then run "pocp hooks install" again`);
        continue;
      }
      // Keep the original's mode: git skips a hook that isn't executable, and so does the chain.
      const mode = fs.statSync(file).mode;
      fs.writeFileSync(original, text);
      fs.chmodSync(original, mode & 0o777);
      fs.rmSync(file);
      fs.writeFileSync(file, chainedHook(name, body));
      fs.chmodSync(file, 0o755);
      installed.push(file);
      chained.push(name);
      continue;
    }
    if (!text.startsWith('#!')) text = `#!/bin/sh\n${text}`;
    if (!text.endsWith('\n')) text += '\n';
    text += block(body);
    fs.writeFileSync(file, text);
    fs.chmodSync(file, 0o755);
    installed.push(file);
  }
  return { installed, warnings, dir, chained };
}

/**
 * `pocp hooks on`: make git run pocp's hooks again, whatever turned them off. After
 * `hooks uninstall`, or a hook deleted or made not executable, it installs them as `install`
 * does. A core.hooksPath in this repository's own git settings that names a folder with no hooks
 * (or /dev/null) only stops git running any: it is removed and the hooks go in the usual folder.
 * A core.hooksPath folder that holds other hooks (husky) is refused as `install` refuses it,
 * unless `force`; one that already holds pocp's hooks is refreshed there. Hooks run by the
 * pre-commit framework are left to it. Returns installHooks' result plus { unset, health }.
 */
export function hooksOn(cwd, { force = false, bin = SELF_BIN } = {}) {
  const root = repoRoot(cwd);
  const before = hooksHealth(root);
  if (before.managedBy === 'pre-commit') return { installed: [], warnings: [], chained: [], dir: before.dir, managedBy: 'pre-commit', unset: null, health: before };
  const custom = configuredHooksPath(root);
  let unset = null;
  let ownFolder = false;
  if (custom) {
    const folder = path.resolve(root, custom);
    let names = [];
    try { names = fs.statSync(folder).isDirectory() ? fs.readdirSync(folder) : []; } catch { /* missing: no hooks */ }
    const hooks = names.filter((n) => !n.endsWith('.sample') && !n.startsWith('.'));
    ownFolder = hooks.some((n) => {
      let text = '';
      try { text = fs.readFileSync(path.join(folder, n), 'utf8'); } catch { /* a folder or unreadable: not pocp's */ }
      return text.includes(HOOK_BEGIN) || text.includes(CHAIN_MARK);
    });
    if (!hooks.length) {
      const here = git(root, ['config', '--local', '--get', 'core.hooksPath'], { allowFail: true });
      if (here !== custom) {
        return { installed: [], refused: `core.hooksPath is set to "${custom}" outside this repository (in your own git settings, so for every repository), and that folder holds no hooks, so git runs none. Remove it there (git config --global --unset core.hooksPath), then run "pocp hooks on" again` };
      }
      git(root, ['config', '--local', '--unset', 'core.hooksPath']);
      unset = custom;
    }
  }
  const r = installHooks(root, { force: force || ownFolder, bin });
  return { ...r, unset, health: r.refused ? null : hooksHealth(root) };
}

export function uninstallHooks(cwd) {
  const root = repoRoot(cwd);
  const dir = hooksDir(root);
  const removed = [];
  for (const name of Object.keys(HOOKS)) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes(CHAIN_MARK)) {
      // A chained hook: put the original back (or remove the hook if there was none).
      const original = `${file}${ORIGINAL_SUFFIX}`;
      if (fs.existsSync(original)) fs.renameSync(original, file);
      else fs.rmSync(file);
      removed.push(file);
      continue;
    }
    const next = stripBlock(text);
    if (next === text) continue;
    if (next.trim() === '#!/bin/sh' || next.trim() === '') fs.rmSync(file);
    else fs.writeFileSync(file, next);
    removed.push(file);
  }
  return { removed };
}

/** Are the pocp hooks installed and runnable? Git silently skips a hook that isn't executable. */
export function hooksHealth(cwd) {
  const root = repoRoot(cwd);
  const dir = hooksDir(root);
  const hooks = {};
  const problems = [];
  const preCommitConfig = path.join(root, '.pre-commit-config.yaml');
  const pcConfig = fs.existsSync(preCommitConfig) ? fs.readFileSync(preCommitConfig, 'utf8') : '';
  let managedBy = null;
  // pre-push is the gate only in local mode (with CI, CI is): elsewhere, and in setups made
  // before it existed, a pre-push hook without pocp is not a problem. "pocp hooks install" adds it.
  let localMode = false;
  try { localMode = JSON.parse(fs.readFileSync(path.join(root, PROOF_DIR, 'config.json'), 'utf8')).ci?.mode === 'local'; } catch { /* no config: not local mode */ }
  for (const name of Object.keys(HOOKS)) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) {
      hooks[name] = 'missing';
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    // Installed by the pre-commit framework (`pre-commit install`), which runs pocp from the
    // hook ids in .pre-commit-hooks.yaml instead of pocp's own block.
    if (text.includes(PRE_COMMIT_MARK)) {
      const ids = PRE_COMMIT_HOOK_IDS[name];
      const missing = ids.filter((id) => !new RegExp(`\\bid:\\s*["']?${id}\\b`).test(pcConfig));
      if (missing.length < ids.length) managedBy = 'pre-commit';
      if (!missing.length) hooks[name] = 'ok (pre-commit)';
      else {
        hooks[name] = missing.length === ids.length ? 'no pocp block' : `no ${missing.join(', ')} (pre-commit)`;
        if (name !== 'pre-push' || localMode) problems.push(`${name}: run by the pre-commit framework, but .pre-commit-config.yaml has no ${missing.map((id) => `"${id}"`).join(' or ')} hook${missing.includes('pocp-deep') ? ", so a test change's deep check waits for the push" : ''}${name === 'pre-push' ? ', so a push is not checked' : ''} (add it, then run pre-commit install)`);
      }
      continue;
    }
    const before = text.includes(CHAIN_MARK) ? '' : text.slice(0, Math.max(0, text.indexOf(HOOK_BEGIN)));
    const interp = before && nonShellInterpreter(before);
    const unreachable = before && !interp && unreachableReason(before);
    if (!text.includes(HOOK_BEGIN)) hooks[name] = 'no pocp block';
    else if (interp) {
      // Appended by an older pocp to a hook in another language: a syntax error there.
      hooks[name] = 'broken';
      problems.push(`${name}: pocp's sh block was appended to a ${interp} hook, so the hook fails and no commit can be made${name === 'pre-commit' ? '' : ' (not even with --no-verify)'}`);
    } else if (unreachable) {
      hooks[name] = 'never runs';
      problems.push(`${name}: the existing hook ${unreachable.replace(/^it /, '')} before pocp's block, so pocp never runs${name === 'pre-commit' ? ' and commits are not checked' : ''}`);
    } else if (!(fs.statSync(file).mode & 0o111)) {
      hooks[name] = 'not executable';
      problems.push(`${name} is not executable, so git skips it (run "pocp hooks install" or chmod +x ${file})`);
    } else hooks[name] = 'ok';
  }
  const installed = Object.values(hooks).some((v) => v !== 'missing' && v !== 'no pocp block');
  if (installed) {
    for (const [name, st] of Object.entries(hooks)) {
      if (name === 'pre-push' && (st === 'missing' || st === 'no pocp block')) {
        if (localMode && !problems.some((p) => p.startsWith('pre-push:'))) {
          problems.push(managedBy === 'pre-commit'
            ? 'pre-push: missing, so a push is not checked (add pre-push to default_install_hook_types and the "pocp-ship" hook to .pre-commit-config.yaml, then run pre-commit install)'
            : `pre-push: ${st}, so a push is not checked (run "pocp hooks on")`);
        }
        continue;
      }
      if (st === 'missing' && managedBy === 'pre-commit') problems.push(`${name}: missing (add ${name} to default_install_hook_types in .pre-commit-config.yaml, then run pre-commit install)`);
      else if ((st === 'missing' || st === 'no pocp block') && !problems.some((p) => p.startsWith(`${name}:`))) problems.push(`${name}: ${st}`);
    }
  }
  return { dir, hooks, installed, problems, managedBy };
}

// pre-commit (https://pre-commit.com) writes this line into every hook it installs.
const PRE_COMMIT_MARK = '# File generated by pre-commit';
// The hook ids in .pre-commit-hooks.yaml that do each git hook's job.
// post-commit takes two: pocp-land records the landing, pocp-deep queues the deep check.
export const PRE_COMMIT_HOOK_IDS = Object.freeze({ 'pre-commit': ['pocp-gate'], 'prepare-commit-msg': ['pocp-trailer'], 'post-commit': ['pocp-land', 'pocp-deep'], 'pre-push': ['pocp-ship'] });

// The GitHub workflows a project copies to run POCP in CI (examples/github), written by
// `pocp init --github` with the action pinned to this POCP's release.
export const GITHUB_WORKFLOWS = Object.freeze(['pocp.yml', 'pocp-status.yml']);
// Written by earlier releases, no longer: pocp-labels.yml (up to 1.3.0) ran on
// pull_request_target, which GitHub blocks by default in public repositories. `init --github
// --force` removes it; `ci off` / `on` and doctor still recognise it.
export const LEGACY_GITHUB_WORKFLOWS = Object.freeze(['pocp-labels.yml']);
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The newest POCP release that has a tag on GitHub. A development or pre-release build (a
// version like 1.1.0-dev.0, as on main between releases) has no tag of its own, so the
// workflows it writes pin this instead of a ref that doesn't exist. Update it with each release.
export const RELEASED_ACTION_REF = 'v1.6.0';

/** The release tag the workflows pin by default: "v<version>" for a release, else RELEASED_ACTION_REF. */
export function releaseRef() {
  const { version } = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
  return /^\d+\.\d+\.\d+$/.test(version) ? `v${version}` : RELEASED_ACTION_REF;
}

/**
 * Write .github/workflows/{pocp,pocp-status}.yml, with the POCP actions pinned to `ref` (a
 * release tag or a commit sha). Files that exist are left alone unless `force`, which also
 * removes the workflows earlier releases wrote and this one doesn't (LEGACY_GITHUB_WORKFLOWS).
 * Returns { written: [paths], skipped: [paths], removed: [paths], ref }.
 */
export function writeGithubWorkflows(cwd, { ref = releaseRef(), force = false } = {}) {
  if (!/^[\w.\-/]+$/.test(ref)) throw new Error(`not a usable ref for the POCP action: ${ref}`);
  const dir = path.join(cwd, '.github', 'workflows');
  fs.mkdirSync(dir, { recursive: true });
  const written = [];
  const skipped = [];
  for (const name of GITHUB_WORKFLOWS) {
    const target = path.join(dir, name);
    const rel = path.join('.github', 'workflows', name);
    if (fs.existsSync(target) && !force) {
      skipped.push(rel);
      continue;
    }
    const text = fs.readFileSync(path.join(PKG_ROOT, 'examples', 'github', name), 'utf8').replaceAll('POCP_REF', ref);
    fs.writeFileSync(target, text);
    written.push(rel);
  }
  const removed = [];
  for (const name of force ? LEGACY_GITHUB_WORKFLOWS : []) {
    if (!fs.existsSync(path.join(dir, name))) continue;
    fs.rmSync(path.join(dir, name));
    removed.push(path.join('.github', 'workflows', name));
  }
  return { written, skipped, removed, ref };
}
