// ROOT-PROVENANCE CONFORMANCE GATE (R5, USER 2026-07-25).
//
// THE RULE IT ENFORCES: a containment ROOT must be provenance-TRUSTED —
// caller-derived, or a fixed home/project anchor — NEVER data-derived.
// Canonicalizing a data-derived root does not launder it.
//
// WHY A TEST AND NOT A TYPE. The threat here is a DEVELOPER writing a new bad
// site, not an attacker supplying a bad value at runtime — F1 shipped because a
// human review missed it, and the next one would ship the same way. A developer
// mistake belongs to BUILD time. A runtime minted-root type was costed at ~21
// root-birth sites plus an exemption mechanism to catch two sites already known
// and accepted; this file buys the same "the next person cannot do it silently"
// property for one file and zero production change. Adding a name to the
// allowlist below is a visible diff IN A SECURITY TEST — that visibility is the
// actual control, not the string matching.
//
// HONEST LIMIT, stated so nobody mistakes this for a proof: it is a static
// source check. It is defeated by aliasing (`const r = jroots; containedIn(x, r)`)
// exactly as a minted type is defeated by laundering (`trustedRoot(journal.snapDir)`).
// Neither is a proof; both make the next mistake VISIBLE. That is the whole claim.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB = path.dirname(fileURLToPath(import.meta.url));

// Every root expression permitted as the OUTER GATE of a containment check.
// Each entry states WHY it is trusted. A new name here must be justified in the
// same diff — that review is the point of the gate.
const TRUSTED_ROOTS = new Map([
  ['[held]', 'hand-joined (29pt fire 963, main\'s c209, the signed root table 962): class-b.mjs heldPath joins a trusted root its CALLER resolved once (the Claude base, the archive root from the global config, the project root, home for the AG state folder) with literal names, a listed name among them, each one segment (no separator, `.` or `..`); the joined folder is never resolved (node/runtime.md section 4). It only NARROWS: a candidate is accepted only when its realpath lies inside that folder, so it grants nothing the trusted root did not'],
  ['roots', 'caller-derived: [home, projectRoot] (+ the Claude base dir in writeguard), built from function parameters'],
  ['[physRoot]', 'caller-derived: physicalOrNull(projectRoot) — anchor-diff'],
  ['[ownPrefix]', 'caller-derived: the folder the caller named, joined down to a prefix of its own real path (apply.mjs listedUnder); only ever ANDed with [listedPrefix] on the same line'],
  ['[anchorPhys]', 'caller-derived: the resolved project anchor (opts.projectRoot or findProjectRoot(cwd))'],
  ['trustedRoots', 'caller-derived: resolved projectRoot + ccMemoryDir — never plan/journal-supplied'],
  ['[txPhys]', 'caller-derived: opts.txDir or txDirFor(projectRoot)'],
  ['[projPhys]', 'caller-derived: physicalOrNull(discoverClassB\'s projectRoot parameter, itself findProjectRoot(cwd) at every call site) — class-b.mjs nested-habitat TIER classification (room-owned vs inherited-ancestor), not an authorization: both outcomes are measured and reported, neither grants a write. Listed anyway because the gate rightly does not care what a containment answer is USED for'],
  ['[basePhys]', 'home-anchored: the Claude base dir'],
  ['[homePhys]', 'caller-derived: physicalOrNull(discoverClassB\'s home parameter) — class-b.mjs CWK2-029 (b): whether the room sits under HOME (bounds the ancestor walk) and the ~/ form of an OUTSIDE flag; neither answer grants a read or a write'],
  ['ancestorDirs', 'caller-derived: the physical folders strictly above the room\'s repository top (the nearest folder at or above [projPhys], up to [homePhys], holding a .git entry read by lstat; [projPhys] itself when none is found) and strictly below [homePhys], whose own CLAUDE.md realpath stays inside them (class-b.mjs CWK2-029 (b), RE-INSPECT 102 R102-1); a folder above the repository top is outside any clone it holds, and a CLAUDE.md between the room and that top is the clone\'s own (ownFiles), never an ancestor. It grants a READ, only to an ancestor CLAUDE.md\'s own @import closure (INSPECT 99 L99-3: a room-queued file inside it is OUTSIDE); it never grants a write'],
  ['[memPhys]', 'caller-derived: physicalOrNull(ccMemoryDir(projectRoot, home)), kept only while it is inside [basePhys] (class-b.mjs INSPECT 99 L99-1): the one place under ~/.claude a room-queued candidate may be read; it never grants a write'],
  ['[tx]', 'caller-derived: txDir(projectRoot)'],
  ['trees', 'caller-derived: the Claude base dir + projectRoot/.claude'],
  ['[walkPhys]', 'a walk root, never the realpath of a name the walk itself just listed (29pr fire 953, F950-1, INSPECT 950 corrected the 947 text): in estate-archive.mjs (rootWithin, withinWalkRoot) it is physicalOrNull of a folder the CALLER built from trusted parts: the archive root, from the global config estate.archiveDir only (the [rootPhys] trust class); a slug folder joined from that root and the project slug (archiveSession, reconcileIndex, the run passing listAsides the archive root); base, ~/.claude/projects/<slug>, for pruneEmptyDirs; or the realpath of a folder a walk listed ONLY after rootWithin found it inside such a root (restoreSessionInner: each slug folder against the archive root, then that slug realpath for the session level). Every entry a walk lists, the session and slug folders and the top-level copies included, is checked against that root before the walk acts on it or descends, and pruneEmptyDirs checks its folder before listing it. In apply.mjs collectMdFiles: a dead-link scan root from physRoots (validated before use) or the physical folder a parent walk handed down. It only NARROWS a walk: a false answer skips a path the walk would otherwise have followed, a true answer does what the walk did before; it never grants a read or a write the walk did not already reach'],
]);

// Data-derived root sets that are LEGAL because they only ever NARROW a trusted
// gate — they are the SECOND term of `containedIn(x, trusted) && containedIn(x, N)`,
// never the outer gate. The rule is "the OUTER gate must be trusted", NOT "data may
// never appear in a root position"; refusing these would break a real control.
const LEGAL_NARROWINGS = new Map([
  ['[listedPrefix]', 'a listed path, resolved - only ever ANDed with [ownPrefix] on the same line (apply.mjs listedUnder): the two together say "the same folder"'],
  ['jroots', 'journal.roots — only ever ANDed with trustedRoots on the same call (apply.mjs recoverDangling)'],
  ['[physSnap]', 'the journal\'s snapDir (journal-derived) — only ever ANDed with [txPhys], the caller-derived tx dir, on the same line (apply.mjs gitTrackedRecoveryInputs, R14 D3): it narrows which tracked paths count as the snapshot, and the snapDir binding in recoverDangling still refuses one outside the tx dir'],
]);

// The THIRD legal pattern, which the first cut of this gate wrongly folded into
// the second: a data-derived set that is VALIDATED ELEMENT-BY-ELEMENT against a
// trusted gate BEFORE it is used, rather than ANDed at each use. `physRoots` is
// this — `apply.mjs` rejects the whole plan if any declared root escapes
// trustedRoots, so by the time it gates an action every element is already proven
// ⊆ trusted. Requiring a same-line AND here would be wrong, and deleting the
// validation loop would be catastrophic — so the guard is that the loop must still
// exist in the same file, keyed on the source line that performs it.
const VALIDATED_BEFORE_USE = new Map([
  ['physRoots', {
    why: 'plan.roots — every entry validated ⊆ trustedRoots up-front (apply.mjs), so the set is proven trusted before any use',
    validatorMustExist: 'containedIn(r, trustedRoots)',
  }],
]);

// REVIEWED EXEMPTIONS — data-derived outer gates that are ACCEPTED, each with the
// reason it is a different trust class. Adding to this list is the visible diff.
const REVIEWED_EXEMPTIONS = new Map([
  ['[rootPhys]', 'estate-archive.mjs: estate.archiveDir from the user\'s GLOBAL config only (a project value is dropped at the merge, CWK-137 D3) — documented, wizard-only, named on the consent bill before the press'],
  ['[archiveRootPhys]', 'retier.mjs: the same estate.archiveDir config value, same trust class'],
]);

// Split a call's argument list at TOP-LEVEL commas only (so `[a, b]` stays one arg).
function splitArgs(s) {
  const out = [];
  let depth = 0, cur = '';
  for (const ch of s) {
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Every `containedIn(...)` CALL in the engine, with its root argument.
//
// TOCTOU note (2026-08-03): this is a readdir-then-read walk over a live
// directory another test FILE writes real per-pid temp fixtures into
// (config-load.test.mjs's re-export-hop test needs its hop file to sit
// beside config-load.mjs for a realistic relative specifier). node --test
// runs different test files as concurrent processes, so a name this walk
// enumerates can vanish (the other file's own `finally` cleanup) before this
// walk reads it — a real cross-process race, not a hypothetical one (forced
// deterministically and confirmed before this fix landed). Two guards, for
// two different futures: (1) a dot-prefixed name is this repo's own
// established convention for a non-product per-pid temp fixture (see
// `.cw-reqfold-probe-*`, `.cw-reexport-hop-*`) — excluded from the scan
// outright, so the common case never reaches the race window at all; (2) a
// vanished-between-readdir-and-read entry (any name, not just a dotfile —
// the class this walk must survive even if a future fixture breaks the
// naming convention) is skipped, never a crash — a file that disappeared
// mid-scan was never a stable product source to begin with.
// CWK-120 row 3: the ONE guarded walk of the class-B lib's product sources, shared by EVERY walk in this file. It used to be
// inlined in collectCallSites alone, so the "ONE definition" walk further down read the same live directory with neither guard
// and could abort the whole file on the race above (a concurrent config-load.test.mjs cleanup makes `readFileSync` throw
// ENOENT outside any handler, and every cell in the file stops counting). `dir` and `read` are parameters so the guards can be
// pinned directly, on a fixture directory and an injected reader, without racing a real process.
function libProductSources(dir = LIB, read = fs.readFileSync) {
  const out = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.mjs') && !n.endsWith('.test.mjs') && !n.startsWith('.'))) {
    let src;
    try {
      src = read(path.join(dir, f), 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') continue; // vanished between readdir and read — not a stable source, skip it
      throw e;
    }
    out.push({ f, src });
  }
  return out;
}

function collectCallSites() {
  const sites = [];
  for (const { f, src } of libProductSources()) {
    const lines = src.split(/\r?\n/);
    lines.forEach((line, i) => {
      if (/function\s+(is)?[cC]ontainedIn\s*\(/.test(line)) return; // the definition itself
      let idx = 0;
      for (;;) {
        const m = /\bcontainedIn\s*\(/.exec(line.slice(idx));
        if (!m) break;
        const open = idx + m.index + m[0].length;
        let depth = 1, j = open;
        while (j < line.length && depth > 0) { const c = line[j]; if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--; j++; }
        const args = splitArgs(line.slice(open, j - 1));
        if (args.length >= 2) sites.push({ file: f, line: i + 1, root: args[1], text: line.trim() });
        idx = open;
      }
    });
  }
  return sites;
}

test('CONFORMANCE: every containment root in the engine is provenance-trusted, a reviewed exemption, or a legal narrowing', () => {
  const sites = collectCallSites();
  assert.ok(sites.length >= 20, `the collector found only ${sites.length} call sites — it is broken, and a broken collector passes vacuously`);
  const bad = [];
  for (const s of sites) {
    if (TRUSTED_ROOTS.has(s.root) || REVIEWED_EXEMPTIONS.has(s.root)) continue;
    if (VALIDATED_BEFORE_USE.has(s.root)) {
      // Legal ONLY while the up-front validation it depends on is still there.
      const { validatorMustExist } = VALIDATED_BEFORE_USE.get(s.root);
      const src = fs.readFileSync(path.join(LIB, s.file), 'utf8');
      if (src.includes(validatorMustExist)) continue;
      bad.push(`${s.file}:${s.line} — '${s.root}' is only trusted because of an up-front validation that is GONE (expected \`${validatorMustExist}\` in this file)`);
      continue;
    }
    if (LEGAL_NARROWINGS.has(s.root)) {
      // A narrowing is legal ONLY as the second term beside a trusted gate on the
      // same line. Standing alone it IS the outer gate, which is the F1 defect.
      //
      // Compare PARSED SIBLING CALLS, never a substring of the source line: the
      // first cut of this check did `text.includes('roots')`, which is satisfied by
      // the substring inside `jroots` itself — so a narrowing promoted to sole gate
      // stayed GREEN. Caught only by running the mutation. Same substring-FP class
      // this whole campaign keeps producing.
      const alsoTrusted = sites.some((o) => o.file === s.file && o.line === s.line && TRUSTED_ROOTS.has(o.root));
      if (alsoTrusted) continue;
      bad.push(`${s.file}:${s.line} — narrowing '${s.root}' is the SOLE gate (must be ANDed with a trusted root): ${s.text.slice(0, 90)}`);
      continue;
    }
    bad.push(`${s.file}:${s.line} — root '${s.root}' is not a named trusted root: ${s.text.slice(0, 90)}`);
  }
  assert.deepStrictEqual(bad, [], `UNTRUSTED CONTAINMENT ROOT(S).\nA root must be caller-derived or a fixed home/project anchor. If this is genuinely trusted, add it to TRUSTED_ROOTS with its provenance — that diff is the review.\n  ${bad.join('\n  ')}`);
});

test('CONFORMANCE: the allowlist has no dead entries — a name nobody uses is stale review debt', () => {
  const used = new Set(collectCallSites().map((s) => s.root));
  const dead = [...TRUSTED_ROOTS.keys(), ...LEGAL_NARROWINGS.keys(), ...VALIDATED_BEFORE_USE.keys(), ...REVIEWED_EXEMPTIONS.keys()].filter((k) => !used.has(k));
  assert.deepStrictEqual(dead, [], `allowlist entries no longer used by any call site — remove them so the list keeps meaning something: ${dead.join(', ')}`);
});

test('CONFORMANCE: both archiveDir exemptions are still exactly two, and still where review accepted them', () => {
  const sites = collectCallSites().filter((s) => REVIEWED_EXEMPTIONS.has(s.root));
  assert.strictEqual(sites.length, 2, `expected exactly 2 reviewed data-derived gates, found ${sites.length} — a NEW one appeared and needs a ruling, not a quiet pass`);
  assert.deepStrictEqual(sites.map((s) => s.file).sort(), ['estate-archive.mjs', 'retier.mjs']);
});

test('CONFORMANCE: containedIn has ONE definition in the class-B engine (the apply.mjs duplicate stays deleted)', () => {
  const defs = [];
  for (const { f, src } of libProductSources()) {
    if (/^\s*(export\s+)?function\s+containedIn\s*\(/m.test(src)) defs.push(f);
  }
  // explode.mjs's `isContainedIn` is the class-A twin — a NAMED divergence (it may
  // not import this chain) pinned BEHAVIOURALLY by twin-pin.test.mjs, so it is
  // deliberately not counted here and needs no shared primitive.
  assert.deepStrictEqual(defs, ['class-b.mjs'], `containedIn must have exactly one definition; found in: ${defs.join(', ')}`);
});

// CWK-120 row 3: the shared walk's two guards, pinned on a fixture directory and an injected reader (no real race needed).
test('CWK-120 row 3: libProductSources skips test files and dot-prefixed per-pid fixtures, and reads only the product sources', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-rootprov-'));
  try {
    for (const n of ['a.mjs', 'b.mjs', 'b.test.mjs', '.cw-reexport-hop-123.mjs', 'notes.md']) fs.writeFileSync(path.join(dir, n), `// ${n}`);
    assert.deepStrictEqual(libProductSources(dir).map((s) => s.f).sort(), ['a.mjs', 'b.mjs']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('CWK-120 row 3: a source that VANISHES between readdir and read is skipped, never a crash -- any other read error still propagates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-rootprov-'));
  try {
    for (const n of ['a.mjs', 'gone.mjs', 'z.mjs']) fs.writeFileSync(path.join(dir, n), `// ${n}`);
    const vanishing = (p, enc) => {
      if (path.basename(p) === 'gone.mjs') { const e = new Error('ENOENT: vanished'); e.code = 'ENOENT'; throw e; }
      return fs.readFileSync(p, enc);
    };
    assert.deepStrictEqual(libProductSources(dir, vanishing).map((s) => s.f).sort(), ['a.mjs', 'z.mjs'], 'the vanished entry is skipped, its neighbours are still read');
    const denied = () => { const e = new Error('EACCES: denied'); e.code = 'EACCES'; throw e; };
    assert.throws(() => libProductSources(dir, denied), (e) => e.code === 'EACCES', 'only ENOENT is forgiven: a real read failure is a real failure');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
