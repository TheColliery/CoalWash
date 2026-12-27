#!/usr/bin/env node
// CoalWash dist build — assemble a CLEAN `plugin/` from source so the Claude
// Code marketplace serves ONLY the plugin (manifest + hooks + the engine
// under scripts/lib), never the repo's gate scripts, docs, or design files.
// Mirrors the CoalHearth build-plugin shape; marketplace.json `source` points
// at ./plugin. Run after editing hooks/scripts-lib/plugin.json — verify.mjs
// FAILs on drift. Node built-ins only.
//
// Named divergence from the hook-only siblings (one-flock rule: name it where
// it lives): CoalWash ships `scripts/lib/` in the dist because the ENGINE is
// cross-agent scripts (blueprint §7b code-core — any agent runs `node
// scripts/lib/... `), and the hooks/ conductor imports the same modules so hook
// and engine can never diverge. Tests are filtered out of the dist, and so is the
// UNWIRED class-A engine (see UNWIRED_ENGINE below).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(repo, 'plugin');

// 733 (29ft fix unit b): buildDist deletes distRoot, so distRoot must be the real plugin/ dir or a test copy under the real temp
// folder. Both roots come from this file (the repo path and os.tmpdir() at load), never from the argument.
const realOrJoined = (p) => {
  try { return fs.realpathSync.native(p); } catch (e) {
    if (e && e.code === 'ENOENT') return path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p));
    throw e;
  }
};
const TEMP_ROOT = fs.realpathSync.native(os.tmpdir());
export function assertDistRoot(distRoot) {
  const real = realOrJoined(path.resolve(distRoot));
  if (real === realOrJoined(dist)) return;
  const rel = path.relative(TEMP_ROOT, real);
  if (rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) return;
  throw Object.assign(new Error(`buildDist refuses ${distRoot}: it is neither plugin/ nor under the temp root ${TEMP_ROOT}`), { code: 'EREFUSED' });
}

// EXACTLY what a plugin loads, on either route — nothing the marketplace clone
// carries that a user does not need. The root plugin.json, hooks.json and
// assets/ are the Antigravity route's manifest, its hook table and its logo
// (AG reads the root plugin.json only, and its hooks from the root hooks.json);
// the Claude Code route never reads them.
export const DIST_ITEMS = [
  path.join('.claude-plugin', 'plugin.json'),
  'icon.png', // the directory-listing icon `plugin.json`'s `icon` names (`./icon.png`, at the plugin root; Claude Code does not read it)
  'plugin.json',
  'hooks.json',
  'assets',
  'commands',
  'hooks',
  'skills',
  path.join('scripts', 'lib'),
];

// 29ax: the plugin's README is WRITTEN in plugin-src/ and copied to the dist root. A DIST_ITEM copies a path to the SAME path, so a
// file whose source and dist names differ gets its own mapping here, and every check below reads this list too.
export const DIST_DOCS = [{ src: path.join('plugin-src', 'README.md'), dst: 'README.md' }];

const isTest = (p) => /\.test\.[cm]?js$/.test(p);

// LANDED IN SOURCE, DELIBERATELY NOT SHIPPED — the class-A ULTRA at-rest reduce engine.
// explode.mjs/detonate.mjs landed on main with the class-A graduation (A1-A5), so source is the SSoT
// and the suite gates them like any other lib. But NOTHING in the shipped SKILL surface invokes them
// yet: shipping an engine no shipped code path can call would put unreachable code — and a live
// destructive reducer — in every user's plugin. So they are excluded from the build AND from both
// directions of the dist check, which is why verify.mjs PASSES with them present in scripts/lib/.
// This is a NAMED, deliberate divergence from "the dist carries all of scripts/lib", not an oversight.
// REVISIT at the class-A skill-wiring release: wire the SKILL surface, delete this block, rebuild —
// the engine then ships together with the caller that makes it reachable.
//
// LANDING PRECONDITION (rung-2 F2 — the full boundary + the 7-fix kill-list live TODAY in
// scripts/lib/explode.mjs, restoreFromSnapshot's STEP 2 header comment, now in SECURITY.md under
// "The class-A engine (not in the plugin)", the F2 subsection):
// explode.mjs may leave this list ONLY once EITHER per-tenant manifests exist (F2 closed in code) OR
// that boundary is COPIED into shipped SECURITY.md (F2 closed by disclosure, now written there) — a
// co-tenant who can READ a victim's blob bytes or manifest and WRITE a directory of its own can forge
// ownership of a blob in a shared snapshotDir today,
// and nothing here enforces isolation.
const UNWIRED_ENGINE = [
  path.join('scripts', 'lib', 'explode.mjs'),
  path.join('scripts', 'lib', 'detonate.mjs'),
];
const isUnwiredEngine = (rel) => UNWIRED_ENGINE.includes(rel);

// DEV TOOLING IN scripts/lib/, DELIBERATELY NOT SHIPPED (CWK-174, widened at 09a): the house secret scan (byte-equal in every room,
// U/scripts/scanner-parity.mjs keeps the copies equal; it serves the commit and push gate, scripts/secret-gate.mjs), the release-notes
// deriver, the canon git-spawn census with its witness vectors and this room's pins, the canon wave runner with its machine reading and
// stdout preload, and this room's test numbers. Nothing the installed skill runs imports any of them. So each is excluded from the build
// AND from both directions of the dist check, with its absence asserted, the same explicit-absence belt UNWIRED_ENGINE uses. They stay
// in the suite and in source; verify.mjs's lib roster exempts them by name for the same reason.
export const DEV_ONLY_LIBS = [ // exported (PR #18, build-plugin.test.mjs:65) so the test loops over every entry, never a hand-copied two
  path.join('scripts', 'lib', 'secret-scan.mjs'),
  path.join('scripts', 'lib', 'release-shape.mjs'), // the create-release workflow's CHANGELOG deriver (scripts/release-notes.mjs): CI tooling, never imported by shipped code
  // 09a: the canon git-spawn census (its witness vectors and this room's pins) and the canon test runner in waves (with the machine
  // reading and the stdout preload it uses): verify.mjs and scripts/test.mjs import them, shipped code never does.
  path.join('scripts', 'lib', 'git-env-census.mjs'),
  path.join('scripts', 'lib', 'git-env-census.vectors.mjs'),
  path.join('scripts', 'lib', 'git-env-pins.mjs'),
  path.join('scripts', 'lib', 'wave-run.mjs'),
  path.join('scripts', 'lib', 'machine-reading.mjs'),
  path.join('scripts', 'lib', 'stdout-sync.mjs'),
  path.join('scripts', 'lib', 'test-plan.mjs'), // the room's numbers for the wave runner and its declared count
  path.join('scripts', 'lib', 'front-door-links.mjs'), // 16f: the canon front-door link check's engine (its CLI and workflow run it in CI, shipped code never does)
  path.join('scripts', 'lib', 'agy-probe.mjs'), // 29e: the agy CLI probe the AG validate test uses (scripts/agy-validate.test.mjs), never shipped code
  path.join('scripts', 'lib', 'link-check.mjs'),
  path.join('scripts', 'lib', 'link-hosts.mjs'),
  path.join('scripts', 'lib', 'read-text.cjs'),
  path.join('scripts', 'lib', 'test-teardown.mjs'),
];
const isDevOnlyLib = (rel) => DEV_ONLY_LIBS.includes(rel);
const isNotShipped = (rel) => isUnwiredEngine(rel) || isDevOnlyLib(rel);

// THE DIST WALK IS A DENYLIST, SO ANY STRAY UNDER A DIST_ITEM RIDES ALONG. A
// CoalHearth journal written by a command whose cwd happened to be scripts/lib
// left `scripts/lib/.claude/coalhearth/session_handoff.json` in the tree; the
// build copied it into plugin/ and checkDist cleared it as "has a source", so
// verify still printed "nothing leaked" (blind wave R1 / TP-6). It is gitignored,
// so a git install is safe — but the ZIP and `--plugin-dir` surfaces ship the
// directory as-is, SESSION CONTENT included. A dot-dir is never plugin payload:
// exclude it from the build AND assert its absence, the same explicit-absence
// belt UNWIRED_ENGINE uses (skipping a path in both walks is otherwise a blind
// spot). The stray FILE itself is CoalHearth's cwd-anchoring class, fixed in the
// CH room — this makes the dist immune to it and to any future stray dot-dir.
//
// Scoped BELOW the DIST_ITEM, never across it: `.claude-plugin/plugin.json` is
// itself a DIST_ITEM that legitimately starts with a dot, so a whole-path test
// silently dropped the plugin manifest from the dist — and, because the same test
// skipped it in both checkDist walks, verify still printed PASS. Caught here
// before commit; it is the identical exclusion-becomes-blind-spot shape this
// very fix exists to close, which is why `sub` is measured from the item root.
// EXPORTED so a test that WRITES a transient into a DIST_ITEM can assert its own
// name is excluded by the real predicate rather than by a hand-copied rule. A
// constant-true `name.startsWith('.')` check proves nothing; asserting against
// this function fails loud if either side moves (CWK-066 F2).
export const hasStrayDotDir = (sub) => sub.split(/[\\/]/).some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..');

// 29d CWK2-079: ported from CoalLedger d36c2ea and 4e61638 (scripts/build-plugin.mjs), copied as they are. A link or junction in a source
// the build copies is refused by name, never copied as a link and never followed. Walks with lstat; a source that is absent is left to the
// copy below, which fails on its own. Runs BEFORE the dist is removed, so a refused build leaves plugin/ as it was.
// The first link on the path from `root` down to `rel`, component by component with lstat. `root` itself is not walked, and a link at a
// PARENT component is found as well as the entry's own (29d c2, r34 M1). Null when there is none, or when the path is absent.
function firstLinkAbove(root, rel) {
  let cur = '';
  for (const part of rel.split(path.sep)) {
    cur = cur ? path.join(cur, part) : part;
    let st;
    try { st = fs.lstatSync(path.join(root, cur)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    if (st.isSymbolicLink()) return cur;
  }
  return null;
}

function assertNoLinks(root, rel) {
  const link = firstLinkAbove(root, rel);
  if (link !== null) throw new Error(`${link}: a link or junction in the source tree is refused (the build copies files, never links)`);
  let st;
  try { st = fs.lstatSync(path.join(root, rel)); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (st.isDirectory()) for (const n of fs.readdirSync(path.join(root, rel))) assertNoLinks(root, path.join(rel, n));
}

// srcRoot is the seam the witnesses use: a fixture copy of the sources, never the real repo (a link planted in the real tree is the bug).
export function buildDist(distRoot = dist, srcRoot = repo) {
  assertDistRoot(distRoot); // before any read or delete

  for (const rel of DIST_ITEMS) assertNoLinks(srcRoot, rel);
  for (const d of DIST_DOCS) assertNoLinks(srcRoot, d.src); // before the old dist is removed: a refused build leaves plugin/ as it was
  for (const d of DIST_DOCS) { // 29ax F512-9: refuse BEFORE the old dist is removed, and name the file
    if (!fs.existsSync(path.join(srcRoot, d.src))) throw new Error(d.src + ": the plugin document is missing from the source tree; the build refuses and leaves plugin/ as it was");
  }
  fs.rmSync(distRoot, { recursive: true, force: true });
  for (const d of DIST_DOCS) { // the copy: never a dist without its README
    fs.mkdirSync(distRoot, { recursive: true });
    fs.copyFileSync(path.join(srcRoot, d.src), path.join(distRoot, d.dst));
  }
  for (const rel of DIST_ITEMS) {
    const src = path.join(srcRoot, rel);
    const dst = path.join(distRoot, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true, filter: (s) => !isTest(s) && !isNotShipped(path.relative(srcRoot, s)) && !hasStrayDotDir(path.relative(src, s)) }); // recursive always; EXCLUDE *.test.* (dev-only, clean-clone) + the unwired class-A engine + every DEV_ONLY_LIBS entry + any stray dot-dir BELOW the item
  }
}

// Content parity ignores LINE-ENDING representation, not just bytes — a CRLF
// checkout and an LF checkout of the identical git blob must compare EQUAL.
// `.gitattributes`'s `* text=auto eol=lf` (board #47, one-flock shape shared
// across the sibling rooms) normalizes ON COMMIT, not on every checkout of an
// already-checked-out working tree, so two checkouts of the SAME commit can
// legitimately carry different EOL bytes on disk while holding the same
// content (board #56 — a real false-stale, measured: `caliper.mjs` source
// 80,723 B / 1,323 CR bytes vs its `plugin/` twin 79,400 B / 0 CR bytes,
// while `git hash-object` on BOTH sides and `git show HEAD:` on both paths
// all agree on one identical blob). The gate's actual contract is CONTENT
// parity, not byte parity — a raw `Buffer.compare` is the wrong instrument
// for it and manufactures a false stale on a clean Windows checkout.
// Normalize CRLF -> LF on both sides before comparing; a REAL content
// difference (anything beyond the choice of line ending) still differs
// after normalization and is still caught. Safe here specifically because
// every DIST_ITEM is text (.json/.md/.mjs/.js) — never a binary asset.
// 29bs fire 590 §4: one bounded, kind-gated read for every compare and every checkout read the gate makes. It is LOCAL, not config-load's
// repoReadOutcome, on purpose: this file is loaded by the gate (verify.mjs), and a static lib import here would put that lib on the gate's
// linking path (node/runtime.md §1). The bound is a copy of config-load's MAX_DOC_BYTES (4 MiB); no test pins the two equal, so a change to one must be made to both by hand. A link, a non-regular entry (a FIFO
// would block a plain read; a device reads forever) and an over-bound file are REFUSED with a reason; an absent file is { absent: true }.
export const DIST_READ_MAX = 4 * 1024 * 1024;
// Open FIRST (non-blocking, and no-follow where the platform has it), then judge the HANDLE by fstat and the PATH by lstat after the open;
// the two must be the same dev+ino, so a path swapped between the judgement and the read is refused. Shape: link-check.mjs readDocBounded.
const DIST_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);
export function readDistFile(file) {
  let fd;
  try { fd = fs.openSync(file, DIST_READ_FLAGS); } catch (e) {
    const code = e && e.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { absent: true };
    if (code === 'ELOOP') return { why: 'link' }; // O_NOFOLLOW refused a link at the open (POSIX)
    let kind = null;
    try { const l = fs.lstatSync(file); kind = l.isSymbolicLink() ? 'link' : (!l.isFile() ? 'not-regular' : null); } catch { kind = null; }
    return { why: kind || 'unreadable' };
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { why: 'not-regular' };
    const onPath = fs.lstatSync(file, { bigint: true });
    if (onPath.isSymbolicLink()) return { why: 'link' };
    if (!onPath.isFile()) return { why: 'not-regular' };
    if (st.dev !== onPath.dev || st.ino !== onPath.ino) return { why: 'changed' };
    if (st.size > BigInt(DIST_READ_MAX)) return { why: `over the ${DIST_READ_MAX}-byte bound` };
    const want = Number(st.size);
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const n = fs.readSync(fd, buf, got, want - got, got);
      if (n === 0) break;
      got += n;
    }
    if (got !== want) return { why: 'changed' }; // the file shrank under the read: a short byte string is never compared as a match
    return { buf };
  } catch { return { why: 'unreadable' }; } finally { fs.closeSync(fd); }
}

// { same } | { refused: <reason>, side: 'a' | 'b' } | { absent: true }. A refusal is never a match and never a stale verdict.
// side 'a' is pathA (the source), 'b' is pathB (the plugin/ copy).
function contentEquals(pathA, pathB) {
  const a = readDistFile(pathA);
  const b = readDistFile(pathB);
  if (a.why) return { refused: a.why, side: 'a' };
  if (b.why) return { refused: b.why, side: 'b' };
  if (a.absent || b.absent) return { absent: true };
  const norm = (buf) => buf.toString('utf8').replace(/\r\n/g, '\n');
  return { same: norm(a.buf) === norm(b.buf) };
}

// Every source file under DIST_ITEMS must exist in distRoot AND match in
// CONTENT (line-ending-agnostic — see contentEquals above), distRoot must
// hold nothing under those items without a source (orphan), and no
// top-level entry may exist that no DIST_ITEM accounts for. Returns [] when
// in sync.
export function checkDist(distRoot = dist, srcRoot = repo) {
  const out = [];
  // 29d CWK2-079: a link is NAMED and never followed. A dangling link would pass as absent under existsSync, and a link to a parent would recurse without end.
  const whereOf = (root) => (root === srcRoot ? 'source' : 'plugin/');
  const namedLink = (root, rel) => { const line = `link in ${whereOf(root)}: ${rel}`; if (!out.includes(line)) out.push(line); };
  const filesUnder = (root, rel, item = rel) => {
    if (isTest(rel) || isNotShipped(rel) || hasStrayDotDir(path.relative(item, rel))) return []; // excluded from the dist -> excluded here too, both directions
    const abs = path.join(root, rel);
    let st;
    try { st = fs.lstatSync(abs); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } // absent is nothing to compare; any other failure is loud
    if (st.isSymbolicLink()) { namedLink(root, rel); return []; }
    if (st.isDirectory()) return fs.readdirSync(abs).flatMap((n) => filesUnder(root, path.join(rel, n), item));
    return [rel];
  };
  // A link at a PARENT folder of an item (29d c2, r34 M1): named in its tree, and that item is skipped there instead of compared or walked through.
  const linkAboveItem = (root, item) => {
    const link = firstLinkAbove(root, item);
    if (link === null) return false;
    namedLink(root, link);
    return true;
  };
  for (const d of DIST_DOCS) {
    const src = path.join(srcRoot, d.src);
    const dst = path.join(distRoot, d.dst);
    if (!fs.existsSync(src)) out.push(`missing in source: ${d.src}`);
    else if (!fs.existsSync(dst)) out.push(`missing in plugin/: ${d.dst}`);
    else {
      const c = contentEquals(src, dst);
      if (c.refused) out.push(`cannot compare ${d.dst}: ${c.refused} on the ${c.side === 'a' ? 'source' : 'plugin/'} side (a refused read is never a match)`);
      else if (c.absent) out.push(`cannot compare ${d.dst}: a side went absent during the check`);
      else if (!c.same) out.push(`stale in plugin/: ${d.dst}`);
    }
  }
  for (const item of DIST_ITEMS) {
    const srcLinked = linkAboveItem(srcRoot, item);
    for (const rel of srcLinked ? [] : filesUnder(srcRoot, item)) {
      const d = path.join(distRoot, rel);
      if (!fs.existsSync(d)) out.push(`missing in plugin/: ${rel}`);
      else {
        const c = contentEquals(path.join(srcRoot, rel), d);
        if (c.refused) out.push(`cannot compare ${rel}: ${c.refused} on the ${c.side === 'a' ? 'source' : 'plugin/'} side (a refused read is never a match)`);
        else if (c.absent) out.push(`cannot compare ${rel}: a side went absent during the check`);
        else if (!c.same) out.push(`stale in plugin/: ${rel}`);
      }
    }
    const distLinked = linkAboveItem(distRoot, item);
    for (const rel of distLinked ? [] : filesUnder(distRoot, item)) {
      if (!fs.existsSync(path.join(srcRoot, rel))) out.push(`orphan in plugin/ (no source): ${rel}`);
    }
  }
  // The exclusion above must not become a BLIND SPOT: skipping these paths in both walks means a
  // hand-copied engine file in the dist would otherwise pass unnoticed (it has a source, so the
  // orphan check clears it). Assert absence explicitly instead.
  for (const rel of UNWIRED_ENGINE) {
    if (fs.existsSync(path.join(distRoot, rel))) out.push(`unwired class-A engine present in plugin/ (must not ship until the SKILL surface wires it): ${rel}`);
  }
  for (const rel of DEV_ONLY_LIBS) {
    if (fs.existsSync(path.join(distRoot, rel))) out.push(`dev-only lib present in plugin/ (dev tooling in DEV_ONLY_LIBS, which the installed skill never imports: never plugin payload): ${rel}`);
  }
  // ASSERT ABSENCE OVER EXACTLY THE SET THE EXCLUSION REMOVES — no wider, no
  // NARROWER. The exclusion drops any dot-named SEGMENT, files included; the first
  // version of this assert enumerated DIRECTORIES only, so a dist-only dot-FILE
  // orphan that the pre-exclusion gate used to catch became invisible (blind wave R2
  // / TP-4). One notch short of the set is the same blind spot in miniature.
  const strayDotEntriesIn = (root, rel) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return [];
    return fs.readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
      const r = path.join(rel, e.name);
      if (e.name.startsWith('.')) return [r];           // dot FILE or dot DIR — both excluded, both asserted
      return e.isDirectory() ? strayDotEntriesIn(root, r) : [];
    });
  };
  for (const item of DIST_ITEMS) {
    // from the item ROOT down — a DIST_ITEM that is itself dot-named is legitimate.
    for (const rel of strayDotEntriesIn(distRoot, item)) out.push(`stray dot-entry in plugin/ (never plugin payload — it rode the dist walk): ${rel}`);
  }
  // NOTHING IN THE DIST IS UNACCOUNTED FOR, AT ANY DEPTH. Three waves running, this
  // gate was blind one level away from wherever it had just been taught to look: a
  // top-level allowlist admitted `scripts`, and the per-parent check only covered
  // FILE-shaped items — so `scripts/lib` being a DIRECTORY item at depth 2 meant
  // `plugin/scripts/` itself was NEVER walked. Proven blind: `plugin/scripts/leak.mjs`,
  // `plugin/scripts/junk/deep/x.mjs`, and `plugin/scripts/.claude/coalhearth/…` — the
  // literal R1 incident file, one directory up (R3 / TP-2).
  // So state the invariant GENERALLY instead of enumerating cases: every entry in the
  // dist is either covered by a DIST_ITEM (filesUnder already byte-checks those) or an
  // ANCESTOR directory on the way to one. Anything else is an orphan, whatever its depth.
  const underItem = (rel) => DIST_ITEMS.some((it) => rel === it || rel.startsWith(it + path.sep)) || DIST_DOCS.some((d) => rel === d.dst);
  const ancestorOfItem = (rel) => DIST_ITEMS.some((it) => it.startsWith(rel + path.sep));
  const sweepUnaccounted = (rel) => {
    const abs = path.join(distRoot, rel);
    if (!fs.existsSync(abs)) return;
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? path.join(rel, e.name) : e.name;
      if (e.isSymbolicLink()) { namedLink(distRoot, r); continue; } // 29d CWK2-079: named, never followed; a link inside an item is named by filesUnder, and namedLink de-duplicates
      if (underItem(r)) continue;                                   // a DIST_ITEM's own subtree
      if (e.isDirectory() && ancestorOfItem(r)) { sweepUnaccounted(r); continue; } // on the way to one
      out.push(`orphan in plugin/ (no DIST_ITEM accounts for it): ${r}`);
    }
  };
  if (fs.existsSync(distRoot)) sweepUnaccounted('');
  // THE RULE, so a FOURTH exclusion inherits it by construction: EVERY exclusion
  // sharing the filesUnder walks owns an absence-assert over exactly what it removes.
  // UNWIRED_ENGINE had one, the dot-entry exclusion gained one, and `isTest` — the
  // third — had none, so anything named *.test.* INSIDE a DIST_ITEM was invisible in
  // both directions (sweepUnaccounted skips it too: it IS under a DIST_ITEM). Proven
  // blind for plugin/scripts/lib/pwned.test.mjs, plugin/hooks/pwned.test.js, and an
  // `x.test.mjs/` DIRECTORY — an unlimited unchecked subtree. Fourth wave for this
  // shape; adding the assert is not enough, the invariant has to be the thing stated.
  const testEntriesIn = (rel) => {
    const abs = path.join(distRoot, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return [];
    return fs.readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
      const r = path.join(rel, e.name);
      if (isTest(e.name)) return [r];                       // file OR directory
      return e.isDirectory() ? testEntriesIn(r) : [];
    });
  };
  for (const item of DIST_ITEMS) {
    for (const rel of testEntriesIn(item)) out.push(`test artifact present in plugin/ (dev-only, never ships — clean-clone): ${rel}`);
  }
  return out;
}

// Run only as the entry point (verify.mjs and the tests import this file). Node resolves
// import.meta.url to the entry file's REALPATH, but argv[1] keeps the path it was invoked by:
// through a symlink or a junction a plain compare never matched, and neither the build nor
// --check ran (exit 0, no output). node/runtime.md §4: both sides through realpathSync.native.
// An argv[1] that cannot be resolved cannot be the file Node just loaded, so it is not this module.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isEntryPoint()) {
  if (process.argv.includes('--check')) {
    const f = checkDist();
    // CWK-071 (node/runtime.md §7): exitCode + natural exit. The ELSE is
    // load-bearing, not style — process.exit(1) used to be what stopped the
    // success line below from also printing, so dropping the exit without it
    // would report "in sync" on an out-of-sync tree.
    if (f.length) {
      console.error('plugin/ dist OUT OF SYNC:\n' + f.map((x) => '  ' + x).join('\n') + '\n-> run: node scripts/build-plugin.mjs');
      process.exitCode = 1;
    } else {
      console.log('plugin/ dist in sync with source.');
    }
  } else {
    buildDist();
    console.log('plugin/ dist built (plugin.json + commands + hooks + skills + scripts/lib) from source.');
  }
}
