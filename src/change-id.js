// Names for a test change that depend only on its content: the guarded files with their content
// before and after. The same change has the same names on every machine and in every commit
// that carries it; editing those tests again gives new ones.
import * as g from './git.js';
import { sha256Hex } from './hash.js';

const blobAt = (root, rev, file) => g.git(root, ['rev-parse', '--verify', '--quiet', `${rev}:${file}`], { allowFail: true }) || '-';

/** The id of a test change: the guarded files with their content before and after. Nothing else. */
export function changeId(root, { before, after, files }) {
  return sha256Hex(JSON.stringify(['pocp-test-change-v1', [...files].sort().map((f) => [f, blobAt(root, before, f), blobAt(root, after, f)])]));
}

/**
 * The seed for the planted-bug sample of a test change: the policy's seed and the change's
 * content. Not the commit ids: the same test change gets the same sample however often it is
 * committed, amended or rebased, and any edit to the tests gets a new sample, so a sample
 * can't be learned on one version of the tests and then answered by the next.
 */
export function contentGuardSeed(root, configSeed, change) {
  return Number.parseInt(sha256Hex(`pocp-guard-seed-v2\0${configSeed}\0${changeId(root, change)}`).slice(0, 8), 16) & 0x7fffffff;
}
