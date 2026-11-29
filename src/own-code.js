import fs from 'node:fs';
import path from 'node:path';
import { ranAndFailed } from './run-result.js';

/**
 * Does a copy run its own code? (docs/HOW-IT-WORKS.md, "Install modes")
 *
 * The test guard judges a change by running checks in copies of the project: the new code with
 * the old tests, the base, and copies with planted bugs. That only means something if each
 * copy runs the code in the copy. Some setups make every copy load the code from the
 * repository's own checkout instead, wherever the check runs:
 *
 * - Python editable installs (`pip install -e .`): a `.pth` file or an import hook in the
 *   environment points at the checkout's folder (with a `src/` layout nothing in the copy comes
 *   first; with a flat layout, only when the copy's folder isn't on `sys.path`);
 * - a linked dependency folder (`snapshot.link`, node_modules by default) whose entries are
 *   symlinks into the checkout itself: npm/pnpm/yarn workspaces, `npm link`, Composer path
 *   repositories;
 * - an environment variable holding a checkout path (PYTHONPATH, NODE_PATH, RUBYLIB,
 *   BUNDLE_GEMFILE, CLASSPATH, ...);
 * - an absolute path committed in the project (a Go `replace`, a Cargo path dependency, a
 *   Gradle included build) or an artifact installed from the checkout (~/.m2).
 *
 * Then the guard compares nothing: the "base" run tests the checkout's code (a cheat reads as
 * `baseline-red`, without proof) and planted bugs are never loaded (an honest change reads as
 * `inconclusive`, caught 0 of N).
 *
 * The check: in a copy of the new code, where the checks just passed, every guarded source file
 * is replaced by a line no compiler or interpreter accepts. A copy that runs its own code must
 * now fail. If every check still passes, the checks don't run this copy's code.
 */

// A syntax error in every language POCP plants bugs in (a PHP file outside <?php prints it, and
// its classes are gone). It names itself, for anyone reading a check's log.
export const CANARY = ')( pocp own-code check: this file was replaced on purpose; a check that still passes does not run this copy\'s code\n';

/** Replaces each file (repository-relative) in `dir` with the canary. Returns how many it wrote. */
export function plantCanary(dir, files) {
  let n = 0;
  for (const f of files) {
    const full = path.join(dir, f);
    try {
      if (fs.lstatSync(full).isSymbolicLink()) continue;
      fs.chmodSync(full, 0o644);
      fs.writeFileSync(full, CANARY);
      n++;
    } catch { /* not in this copy */ }
  }
  return n;
}

/**
 * The verdict of one canary run: 'own' (a check ran to the end and failed: it loads the copy),
 * 'not-own' (every check passed with the copy's guarded source gone), or 'unknown' (a check
 * didn't finish, so nothing can be read from it; the guard's verdict then stands).
 */
export function canaryOutcome(runs) {
  if (runs.some((r) => ranAndFailed(r))) return 'own';
  if (runs.length && runs.every((r) => r.passed)) return 'not-own';
  return 'unknown';
}

/**
 * The folders a Python import of the guarded `.py` files starts from, repository-relative
 * ('.' for the top): for a file inside packages (folders with __init__.py), the folder above
 * the outermost one; for a module outside any package, its own folder. `src/pkg/a.py` with
 * `src/pkg/__init__.py` gives 'src'; `pkg/a.py` gives '.'. Namespace packages (no
 * __init__.py) resolve one level too deep; the canary run after the redirect then says so.
 */
export function pythonRoots(files, known) {
  const has = known instanceof Set ? (p) => known.has(p) : () => false;
  const roots = new Set();
  for (const f of files) {
    if (path.extname(f) !== '.py') continue;
    let dir = path.posix.dirname(f);
    let top = null;
    while (dir !== '.' && has(`${dir}/__init__.py`)) {
      top = dir;
      dir = path.posix.dirname(dir);
    }
    roots.add(top ? path.posix.dirname(top) : path.posix.dirname(f));
  }
  // Only names a shell can take unquoted inside double quotes.
  return [...roots].filter((r) => /^[A-Za-z0-9_./-]+$/.test(r)).sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/**
 * What Python could import directly from `root` (repository-relative, '.' for the top) in a
 * tree given as its paths: a folder with an identifier's name (a package, or part of a namespace
 * package) or a module file (.py, a compiled .pyc, an extension module). `name -> path`.
 */
const PY_MODULE_EXT = new Set(['.py', '.pyc', '.pyw', '.so', '.pyd']);
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
export function pythonNamesUnder(paths, root) {
  const names = new Map();
  const prefix = root === '.' ? '' : `${root}/`;
  for (const p of paths) {
    if (prefix && !p.startsWith(prefix)) continue;
    const rest = p.slice(prefix.length);
    const slash = rest.indexOf('/');
    const first = slash === -1 ? rest : rest.slice(0, slash);
    let name = null;
    if (slash !== -1) name = IDENT.test(first) ? first : null;
    else if (PY_MODULE_EXT.has(path.posix.extname(first))) {
      const stem = first.split('.')[0];
      name = IDENT.test(stem) ? stem : null;
    }
    if (name && !names.has(name)) names.set(name, prefix + first);
  }
  return names;
}

/**
 * Why putting `roots` first on Python's path could make a copy run code other than its own
 * version of the base's packages, or null when it can't. The roots come from the base, so the
 * change can't choose them; what the change can do is put something in them:
 * - a new name directly in a root (a decoy package, or a module named like one from the standard
 *   library or an installed package) would be found there first in the copy, but not where the
 *   project is installed;
 * - a name directly in two roots: the earlier root wins in the copy;
 * - sitecustomize.py or usercustomize.py in a root runs at Python's start, before any test.
 * `basePaths` and `newPaths` are every path in the base and new trees (links included).
 */
export function pythonRootsRisk(roots, basePaths, newPaths) {
  const seen = new Map();
  for (const root of roots) {
    const before = pythonNamesUnder(basePaths, root);
    const after = pythonNamesUnder(newPaths, root);
    for (const [name, at] of after) {
      if (name === 'sitecustomize' || name === 'usercustomize') return `${at} runs whenever Python starts`;
      if (!before.has(name)) return `this change adds ${at}, which Python would find there first`;
      if (seen.has(name)) return `${seen.get(name)} and ${at} have the same name, so one would hide the other`;
      seen.set(name, at);
    }
  }
  return null;
}

/**
 * The check's command with the copy's own Python import folders put first on PYTHONPATH, ahead
 * of anything an editable install adds. Built in the shell at run time from the folder the check
 * runs in, so it points at the right copy under every runner (the isolated runner runs a check
 * in a copy of its own). `cwd` is the check's folder inside the copy, if any.
 */
export function withPythonRoots(run, roots, cwd = null) {
  if (!roots.length) return run;
  const up = cwd ? path.posix.relative(cwd, '.') || '.' : '.';
  const entries = roots.map((r) => {
    const rel = path.posix.normalize(path.posix.join(up, r));
    return rel === '.' ? '$POCP_COPY' : `$POCP_COPY/${rel}`;
  });
  return `POCP_COPY=$(pwd); PYTHONPATH="${entries.join(':')}\${PYTHONPATH:+:$PYTHONPATH}"; export PYTHONPATH; unset POCP_COPY; ${run}`;
}

/**
 * The environment with checkout paths pointed at the copy: each entry of a variable (split on
 * ':') that is the checkout or inside it becomes the same place in `copy`, but only when that
 * place exists in the copy (a virtualenv or build folder inside the checkout isn't copied, and
 * pointing at nothing would break the check). Returns the names it changed.
 */
export function pointEnvAtCopy(env, roots, copy) {
  const from = [...new Set(roots.filter(Boolean).map((r) => r.replace(/\/+$/, '')))].sort((a, b) => b.length - a.length);
  const changed = [];
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string' || !from.some((r) => v.includes(r))) continue;
    const next = v.split(':').map((entry) => {
      const r = from.find((x) => entry === x || entry.startsWith(`${x}/`));
      if (!r) return entry;
      const mapped = copy + entry.slice(r.length);
      return fs.existsSync(mapped) ? mapped : entry;
    }).join(':');
    if (next !== v) {
      env[k] = next;
      changed.push(k);
    }
  }
  return changed;
}

/** Is `p` the folder `dir` or inside it? */
const within = (dir, p) => p === dir || p.startsWith(`${dir}${path.sep}`);

const realpath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

/**
 * Entries of a linked dependency folder (top level and @scope/ level) that are symlinks into the
 * repository's own files, outside the folder itself: workspace packages, `npm link`, Composer
 * path repositories. Each is { entry, target }, both relative (entry to the folder, target to
 * the repository).
 */
export function inRepoLinks(root, rel) {
  const realRoot = realpath(root);
  const folder = realpath(path.join(root, rel));
  if (!realRoot || !folder || !fs.statSync(folder).isDirectory()) return [];
  const out = [];
  const visit = (sub) => {
    let ents;
    try {
      ents = fs.readdirSync(path.join(folder, sub), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const entry = sub ? `${sub}/${e.name}` : e.name;
      if (e.isSymbolicLink()) {
        const target = realpath(path.join(folder, entry));
        if (target && within(realRoot, target) && !within(folder, target)) out.push({ entry, target: path.relative(realRoot, target) });
      } else if (e.isDirectory() && !sub && e.name.startsWith('@')) visit(e.name);
    }
  };
  visit('');
  return out;
}

/**
 * Link `rel` (a dependency folder) into the copy `dir` entry by entry instead of as one link,
 * so that its links into the repository resolve inside the copy: those become relative links to
 * the copy's own files; every other entry links to the repository's, as before.
 */
export function linkOwnEntries(root, dir, rel, links) {
  const src = path.join(root, rel);
  const dest = path.join(dir, rel);
  const byEntry = new Map(links.map((l) => [l.entry, l.target]));
  const scopes = new Set(links.map((l) => l.entry.split('/')).filter((p) => p.length === 2).map((p) => p[0]));
  const fill = (sub) => {
    const to = path.join(dest, sub);
    fs.mkdirSync(to, { recursive: true });
    for (const name of fs.readdirSync(path.join(src, sub))) {
      const entry = sub ? `${sub}/${name}` : name;
      const at = path.join(dest, entry);
      if (byEntry.has(entry)) fs.symlinkSync(path.relative(path.dirname(at), path.join(dir, byEntry.get(entry))), at);
      else if (!sub && scopes.has(name)) fill(name);
      else fs.symlinkSync(path.join(src, entry), at);
    }
  };
  fill('');
}
