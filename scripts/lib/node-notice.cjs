'use strict';
// CVE-2026-143945 notice for the Node.js runtime this hook runs on. Pure: no I/O, no require.
// Copied by bytes into other rooms, so it carries no name of this room. Telling the user is the whole behaviour;
// nothing here switches a hook off or changes an exit code.

const AFFECTED_MAJOR = 26;
const AFFECTED_MAX_MINOR = 15; // 26.0.0 .. 26.15.0 inclusive, judged by the numbers
const FIXED_IN_26_PATCH = 1; // 26.15.1 and later are fixed
const ALPHA_27_BEFORE = [0, 4, 0]; // 27.0.0-alpha.N... affected when the numbers after "alpha." sort below this
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function cmpNumbers(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = i < a.length ? a[i] : -1; // a shorter run is lower, as in semver
    const y = i < b.length ? b[i] : -1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function isAffectedNode(version) {
  if (typeof version !== 'string') return false;
  const m = VERSION_RE.exec(version);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const pre = m[4];
  if (major === AFFECTED_MAJOR) {
    if (minor === 0 && patch === 0 && pre !== undefined) return false; // 26.0.0-<x> sorts below 26.0.0
    if (minor < AFFECTED_MAX_MINOR) return true;
    return minor === AFFECTED_MAX_MINOR && patch < FIXED_IN_26_PATCH;
  }
  if (major === 27 && minor === 0 && patch === 0 && pre !== undefined) {
    if (pre === 'alpha') return true; // bare alpha sorts below alpha.0.4.0 in semver order
    const alpha = /^alpha\.(\d+(?:\.\d+)*)$/.exec(pre);
    if (!alpha) return false; // any other pre-release name is not affected
    const nums = alpha[1].split('.').map(Number);
    return cmpNumbers(nums, ALPHA_27_BEFORE) < 0;
  }
  return false;
}

function nodeNotice(product, version = process.versions.node) {
  if (process.versions.bun || process.versions.deno) return null; // another runtime's compatibility number, not a Node build
  if (!isAffectedNode(version)) return null;
  return `[${product}] This version of Node.js has a flaw that Node.js has fixed (CVE-2026-143945). Tell the user to update Node.js: 22, 24, or 26.15.1 and later in the 26 line.`;
}

module.exports = { nodeNotice, isAffectedNode };
