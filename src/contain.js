// Writing inside one folder. Every write, delete, link and chmod POCP makes at a path that came
// from a commit, a record or a rule goes through here (test/contain.test.js checks that no other
// module calls fs for one). A path in a commit can lead anywhere: a folder in it may be a link,
// and a record can name "../". So a path is followed here one folder at a time, and refused when
// it ends outside the folder it belongs to. Links that stay inside are fine: projects have them.
// A link at the path itself is never written through: it is replaced, or the write is refused.
//
// Nothing here guards against another process swapping a folder for a link between the check and
// the write (Node has no openat). POCP writes to a copy before it starts a check there or after the
// check's processes have ended; docs/THREAT-MODEL.md says what that leaves.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as g from './git.js';
import { PocpBaseError } from './errors.js';

/** A path POCP won't write to. Exit 1: refused, never a pass. */
export class UnsafePathError extends PocpBaseError {
  static category = 'blocked';

  constructor(message) {
    super(message, { code: 'unsafe_path' });
  }
}

const isGitName = (s) => s.toLowerCase() === '.git';

/** What is wrong with `rel` as a path inside a project, or null. */
export function relProblem(rel) {
  if (typeof rel !== 'string' || rel === '' || rel.includes('\0')) return 'not a path';
  if (path.isAbsolute(rel)) return 'an absolute path';
  const parts = rel.split('/');
  if (parts.includes('..')) return 'a path with ".."';
  if (parts.some(isGitName)) return 'a path into .git';
  if (parts.every((s) => s === '' || s === '.')) return 'not a path';
  return null;
}

const lstat = (p) => {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
};

const within = (dir, p) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/** Where `target` leads from the real folder `from`, links followed as a reader would. Null: a link to nothing, or a loop. */
function leadsTo(from, target) {
  let at = from;
  for (const part of target.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      at = path.dirname(at);
      continue;
    }
    at = path.join(at, part);
    if (!lstat(at)?.isSymbolicLink()) continue;
    try {
      at = fs.realpathSync(at);
    } catch {
      return null;
    }
  }
  return at;
}

/**
 * The writes POCP may make inside `dir`. Paths are relative to it, with "/".
 * `links: false` also refuses folders that are links inside it (.proof/ has none).
 */
export function createContainer(dir, { links = true } = {}) {
  let real;
  const base = () => (real ||= fs.realpathSync(dir));

  /** The absolute path of `rel`, its folders followed and found inside. `missing`: folders not there yet. */
  function locate(rel) {
    const problem = relProblem(rel);
    if (problem) throw new UnsafePathError(`refused to write to ${JSON.stringify(rel)}: ${problem}`);
    const parts = rel.split('/').filter((s) => s !== '' && s !== '.');
    const name = parts.pop();
    let at = base();
    for (let i = 0; i < parts.length; i++) {
      const next = path.join(at, parts[i]);
      const st = lstat(next);
      if (!st) return { full: path.join(at, ...parts.slice(i), name), parent: path.join(at, ...parts.slice(i)), missing: true };
      const shown = parts.slice(0, i + 1).join('/');
      if (st.isSymbolicLink()) {
        let target = null;
        try {
          target = fs.realpathSync(next);
        } catch { /* a link to nothing, or a loop */ }
        if (!links || !target || !within(base(), target) || path.relative(base(), target).split(path.sep).some(isGitName)) {
          throw new UnsafePathError(`refused to write to ${rel}: ${shown} is a link${links ? ' that leads out of the project' : ''}`);
        }
        if (!fs.statSync(target).isDirectory()) throw new UnsafePathError(`refused to write to ${rel}: ${shown} is not a folder`);
        at = target;
      } else if (st.isDirectory()) at = next;
      else throw new UnsafePathError(`refused to write to ${rel}: ${shown} is not a folder`);
    }
    return { full: path.join(at, name), parent: at, missing: false };
  }

  const makeParents = (at) => {
    if (at.missing) fs.mkdirSync(at.parent, { recursive: true });
  };

  /** 'file', 'dir', 'link', 'other' or null for what is at `rel` itself (a link is not followed). */
  function kind(rel) {
    const at = locate(rel);
    const st = at.missing ? null : lstat(at.full);
    return !st ? null : st.isSymbolicLink() ? 'link' : st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
  }

  /** Write a plain file, replacing a file or link at `rel`. Keeps an existing file's mode unless `mode` is given. */
  function write(rel, data, { mode } = {}) {
    const at = locate(rel);
    makeParents(at);
    const was = lstat(at.full);
    if (was?.isDirectory()) throw new UnsafePathError(`refused to write to ${rel}: it is a folder`);
    const keep = mode ?? (was?.isFile() ? was.mode & 0o777 : undefined);
    fs.rmSync(at.full, { force: true });
    const fd = fs.openSync(at.full, 'wx');
    try {
      fs.writeFileSync(fd, data);
      if (keep !== undefined) fs.fchmodSync(fd, keep);
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Remove the file or link at `rel` (with `folder`, a folder too). Nothing there is fine. */
  function remove(rel, { folder = false } = {}) {
    const at = locate(rel);
    if (at.missing) return;
    const st = lstat(at.full);
    if (!st) return;
    if (st.isDirectory() && !folder) throw new UnsafePathError(`refused to remove ${rel}: it is a folder`);
    fs.rmSync(at.full, { force: true, recursive: folder });
  }

  return {
    locate,
    kind,
    write,
    remove,

    /** Make a folder, or leave the one there. Returns its absolute path. */
    mkdir(rel) {
      const at = locate(rel);
      const st = at.missing ? null : lstat(at.full);
      if (st?.isSymbolicLink()) throw new UnsafePathError(`refused to write to ${rel}: it is a link`);
      if (st && !st.isDirectory()) throw new UnsafePathError(`refused to write to ${rel}: it is not a folder`);
      if (!st) fs.mkdirSync(at.full, { recursive: true });
      return at.full;
    },

    /** A plain file's bytes, or null: a link, a folder or nothing is not read. */
    readPlain(rel) {
      const at = locate(rel);
      return !at.missing && lstat(at.full)?.isFile() ? fs.readFileSync(at.full) : null;
    },

    /** The target text of a link at `rel`, or null. */
    readLink(rel) {
      const at = locate(rel);
      return !at.missing && lstat(at.full)?.isSymbolicLink() ? fs.readlinkSync(at.full) : null;
    },

    /** Put a commit's link back at `rel`. Refused when it leads out of the folder. */
    link(rel, target) {
      const at = locate(rel);
      const resolved = path.isAbsolute(target) ? null : leadsTo(at.parent, target);
      if (!resolved || !within(base(), resolved)) throw new UnsafePathError(`refused to put back the link ${rel}: it leads out of the project (${target})`);
      makeParents(at);
      if (lstat(at.full)?.isDirectory()) throw new UnsafePathError(`refused to write to ${rel}: it is a folder`);
      fs.rmSync(at.full, { force: true });
      fs.symlinkSync(target, at.full);
    },

    /** Write a link as a commit holds it, target unchecked: POCP never writes through it. Nothing may be there. */
    linkAsCommitted(rel, target) {
      const at = locate(rel);
      makeParents(at);
      fs.symlinkSync(target, at.full);
    },

    /** Link a folder of the machine's (dependencies) at `rel`, unless something is there already. */
    linkTo(rel, target) {
      const at = locate(rel);
      makeParents(at);
      if (!lstat(at.full)) fs.symlinkSync(target, at.full);
    },

    chmod(rel, mode) {
      const at = locate(rel);
      if (!at.missing && lstat(at.full)?.isFile()) fs.chmodSync(at.full, mode);
    },

    /** Add to a plain file (made when missing). */
    append(rel, text) {
      const at = locate(rel);
      makeParents(at);
      appendPlain(at.full, text, rel);
    },

    /** Replace a file's content in one step, so a reader never sees half of it. */
    replace(rel, text) {
      const at = locate(rel);
      makeParents(at);
      const temp = `${at.full}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
      fs.writeFileSync(temp, text, { flag: 'wx' });
      try {
        fs.renameSync(temp, at.full);
      } catch (err) {
        fs.rmSync(temp, { force: true });
        throw err;
      }
    },

    /**
     * Make every folder of `rel` a real one, replacing links and files in the way: the layout a
     * commit with a file at `rel` has. Only for POCP's own copies.
     */
    makeRealParents(rel) {
      const problem = relProblem(rel);
      if (problem) throw new UnsafePathError(`refused to write to ${JSON.stringify(rel)}: ${problem}`);
      const parts = rel.split('/').filter((s) => s !== '' && s !== '.').slice(0, -1);
      let at = base();
      for (const part of parts) {
        at = path.join(at, part);
        const st = lstat(at);
        if (st?.isDirectory()) continue;
        if (st) fs.rmSync(at, { force: true });
        fs.mkdirSync(at);
      }
    },
  };
}

/** Append to a file that must not be a link. */
function appendPlain(full, text, shown) {
  let fd;
  try {
    fd = fs.openSync(full, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o666);
  } catch (err) {
    if (err.code === 'ELOOP') throw new UnsafePathError(`refused to write to ${shown}: it is a link`);
    throw err;
  }
  try {
    fs.writeSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
}

/** Open a fresh log file for writing. A file or link already at its name is removed, never written to. */
export function openLog(file) {
  const st = lstat(file);
  if (st && !st.isFile() && !st.isSymbolicLink()) return fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW); // a device a caller chose
  fs.rmSync(file, { force: true });
  return fs.openSync(file, 'wx');
}

/**
 * A log's file name: as given when it is a plain name, else cleaned, with a hash that keeps
 * different names apart (check ids are text from the rules).
 */
export function logFileName(name, sha) {
  const text = String(name);
  if (/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,150}$/.test(text)) return `${text}.log`;
  const clean = text.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 100) || 'check';
  return `${clean}-${sha(text).slice(0, 12)}.log`;
}

/**
 * Put `rel` in a copy back to what it was at `rev`: its content, or gone when it didn't exist
 * there. Returns whether anything changed. The copy's folders are followed as they are.
 */
export function rollBackFile(copy, root, rev, rel) {
  const problem = relProblem(rel);
  if (problem) throw new UnsafePathError(`refused to roll back ${JSON.stringify(rel)}: ${problem}`);
  const file = path.posix.normalize(rel);
  const mode = g.treeEntries(root, rev).find((e) => e.path === file)?.mode;
  const old = mode && mode !== '160000' ? g.showFileBuffer(root, rev, file) : null;
  const now = copy.kind(file);
  if (old === null) {
    if (now === null) return false;
    copy.remove(file);
    return true;
  }
  if (mode === '120000') {
    if (copy.readLink(file) === old.toString('utf8')) return false;
    copy.link(file, old.toString('utf8'));
    return true;
  }
  if (now === 'file' && Buffer.compare(copy.readPlain(file), old) === 0) return false;
  copy.write(file, old, mode === '100755' ? { mode: 0o755 } : {});
  return true;
}

/**
 * What makes a commit's (or the index's) .proof/ unsafe to write in, or null. `entries` are
 * [{ mode, path }]. POCP writes records and logs there, so nothing in it may be a link or a
 * submodule, and `.proof/runs/` (its own, git-ignored) may hold nothing tracked. Letter case is
 * ignored: on a Mac `.PROOF` is the same folder.
 */
export function proofDirProblem(entries) {
  const hits = entries.filter((e) => /^\.proof(\/|$)/i.test(e.path));
  const linked = hits.filter((e) => e.mode === '120000' || e.mode === '160000').map((e) => e.path);
  const runs = hits.filter((e) => /^\.proof\/runs(\/|$)/i.test(e.path)).map((e) => e.path);
  const files = [...new Set([...linked, ...runs])];
  if (!files.length) return null;
  const quote = (f) => (/^[A-Za-z0-9_./-]+$/.test(f) ? f : `'${f.replace(/'/g, "'\\''")}'`);
  const shown = `${files.slice(0, 5).join(', ')}${files.length > 5 ? `, and ${files.length - 5} more` : ''}`;
  const what = linked.length ? 'a link or submodule in .proof/' : 'tracked files in .proof/runs/, where POCP keeps its own logs';
  return `refused: ${what} (${shown}). POCP writes there, so it must hold only plain files, and no tracked logs. Remove them from the commit: git rm -r --cached ${linked.length ? files.slice(0, 5).map(quote).join(' ') : [...new Set(runs.map((f) => f.slice(0, '.proof/runs'.length)))].map(quote).join(' ')}`;
}

/** Throws when `entries` make .proof/ unsafe to write in (proofDirProblem). */
export function refuseUnsafeProofDir(entries) {
  const problem = proofDirProblem(entries);
  if (problem) throw new UnsafePathError(problem);
}
