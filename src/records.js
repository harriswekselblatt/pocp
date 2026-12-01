// Shape checks for records POCP reads back (SPEC §4.1): a record that parses as JSON but isn't
// the shape the code relies on is reported as malformed where it is read, never left to fail
// later with a TypeError. These check structure only; what the values mean is judged elsewhere.

import { relProblem } from './contain.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.length > 0;

/**
 * What makes parsed rules unusable by their shape alone (SPEC §6): the code that reads rules
 * relies on these being objects and lists. What the values mean is checked by validateRules.
 */
export function rulesShapeProblems(rules) {
  if (!isObject(rules)) return ['the rules must be a JSON object'];
  const out = [];
  const t = rules.triggers;
  if (t !== undefined && !isObject(t)) out.push('triggers must be an object');
  else if (t) {
    if (t.globs != null && !Array.isArray(t.globs)) out.push('triggers.globs must be a list');
    for (const [i, x] of (Array.isArray(t.globs) ? t.globs : []).entries()) if (!isObject(x)) out.push(`triggers.globs[${i}] needs a "glob"`);
    if (t.cross_area != null && !isObject(t.cross_area)) out.push('triggers.cross_area must be an object');
  }
  if (rules.requirements != null && !Array.isArray(rules.requirements)) out.push('requirements must be a list');
  for (const [i, r] of (Array.isArray(rules.requirements) ? rules.requirements : []).entries()) {
    if (!isObject(r)) out.push(`requirements[${i}] must be an object`);
    else if (r.obligation != null && !isObject(r.obligation)) out.push(`requirements[${i}]: obligation must be an object`);
    else if (r.id !== null && typeof r.id === 'object') out.push(`requirements[${i}]: id must be a string`);
    else if (Array.isArray(r.globs) && !r.globs.every((x) => typeof x === 'string')) out.push(`requirements[${i}]: globs must be a list of strings`);
  }
  if (Array.isArray(rules.count_exempt) && !rules.count_exempt.every((x) => typeof x === 'string')) out.push('count_exempt must be a list of globs');
  return out;
}

/** The same for parsed config: its sections are objects, and its lists of paths hold strings. */
export function configShapeProblems(config) {
  if (!isObject(config)) return ['the config must be a JSON object'];
  const out = [];
  for (const k of ['run', 'snapshot', 'sign', 'guard', 'verify', 'ci', 'eval']) {
    if (config[k] !== undefined && !(k === 'eval' && config[k] === null) && !isObject(config[k])) out.push(`${k} must be an object`);
  }
  const lists = { snapshot: ['link'], guard: ['test_globs', 'runner_globs', 'extra_test_globs', 'extra_runner_globs'], ci: ['files', 'files_except'], eval: ['exclude'] };
  for (const [k, names] of Object.entries(lists)) {
    for (const n of names) {
      const v = isObject(config[k]) ? config[k][n] : undefined;
      if (Array.isArray(v) && !v.every((x) => typeof x === 'string')) out.push(`${k}.${n} must be a list of strings`);
    }
  }
  return out;
}

/**
 * What is wrong with a miss's shape, or null. `id` is the id its file name says it has: a miss is
 * written back to the file its id names, so the two must agree.
 */
export function missProblem(miss, { id } = {}) {
  if (!isObject(miss)) return 'not a JSON object';
  if (!isText(miss.id)) return '"id" must be a non-empty string';
  if (id !== undefined && miss.id !== id) return `its "id" is ${JSON.stringify(miss.id)}, but its file name says ${JSON.stringify(id)}`;
  if (miss.files !== undefined && (!Array.isArray(miss.files) || !miss.files.every(isText))) return '"files" must be a list of paths';
  return null;
}

/** What is wrong with a miss's files as paths to roll back, or null. */
export function missFilesProblem(files) {
  if (!Array.isArray(files) || !files.length) return 'a miss needs at least one file it involved';
  const bad = files.find((f) => relProblem(f));
  return bad === undefined ? null : `${JSON.stringify(bad)} is not a plain path inside the project (${relProblem(bad)})`;
}

/**
 * What is wrong with a packet's shape, or null when it is usable. `id`, when given, is the id
 * its file name says it has (packets are stored as `.proof/packets/<id>.json`).
 */
export function packetProblem(packet, { id } = {}) {
  if (!isObject(packet)) return 'not a JSON object';
  if (!isText(packet.id)) return '"id" must be a non-empty string';
  if (id !== undefined && packet.id !== id) return `its "id" is ${JSON.stringify(packet.id)}, but its file name says ${JSON.stringify(id)}`;
  if (!isText(packet.state)) return '"state" must be a non-empty string';
  if (!Array.isArray(packet.touches) || !packet.touches.every(isText)) return '"touches" must be a list of paths';
  if (!Array.isArray(packet.obligations)) return '"obligations" must be a list';
  const bad = packet.obligations.findIndex((o) => !isObject(o) || !isText(o.id) || !isText(o.kind));
  if (bad !== -1) return `obligations[${bad}] needs a string "id" and "kind"`;
  for (const key of ['proofs', 'attestations', 'history']) {
    if (!Array.isArray(packet[key])) return `"${key}" must be a list`;
  }
  if (packet.deferrals !== undefined && !Array.isArray(packet.deferrals)) return '"deferrals" must be a list';
  if (packet.policy != null && typeof packet.policy !== 'string') return '"policy" must be a string or null';
  return null;
}
