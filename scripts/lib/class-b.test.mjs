import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ccProjectSlug, ccMemoryDir, parseImports, discoverClassB, discoverRoleMemories, detectPlatform, containedIn, relLabel, physicalOrNull, physicalForCreate, isCloudPlaceholder } from './class-b.mjs';
import { measureEntries } from './caliper.mjs';
import { spawnSync, execFileSync } from 'node:child_process';

// Hermetic: the real machine's CLAUDE_CONFIG_DIR must never leak into
// sandbox-home resolution (node --test runs each file in its own process).
delete process.env.CLAUDE_CONFIG_DIR;

function sandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-proj-')));
  return { home, proj };
}
function clean(...dirs) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}
function write(p, content = 'x') {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}

// ---------------------------------------------------------------------------
// CWK-082 findings-back — F1 (the cap flag made a FALSE statement) and F2 (an
// unreadable SUBDIRECTORY dropped content in silence: this unit's own headline
// defect, reachable again through the door the unit opened).
// ---------------------------------------------------------------------------

// Make `dir` unreadable, portably, or return null when this box/volume cannot.
// Capability PROBE, never a process.platform test (the room's own rule: 8.3
// names, case-folding and ACL enforcement are VOLUME properties). The probe
// asserts readdirSync actually throws, so an admin shell that bypasses the ACL
// is detected rather than silently producing a vacuous green.
function makeUnreadable(dir) {
  const attempts = [
    () => { fs.chmodSync(dir, 0o000); return () => { try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ } }; },
    () => {
      const who = process.env.USERNAME || process.env.USER || '';
      if (!who) return null;
      spawnSync('icacls', [dir, '/deny', `${who}:(OI)(CI)(RX)`], { stdio: 'ignore' });
      return () => { try { spawnSync('icacls', [dir, '/remove:d', who], { stdio: 'ignore' }); } catch { /* best effort */ } };
    },
  ];
  for (const attempt of attempts) {
    let restore = null;
    try { restore = attempt(); } catch { restore = null; }
    if (!restore) continue;
    let threw = false;
    try { fs.readdirSync(dir); } catch { threw = true; }
    if (threw) return restore;
    restore();
  }
  return null;
}

test('CWK-082 F2: an UNREADABLE memory subdirectory FLAGS — a partial read must never look like a complete one', (t) => {
  const { home, proj } = sandbox();
  let restore = null;
  try {
    // Capability probe FIRST, on a throwaway directory outside the store: the
    // skip decision must precede every assertion, or a skipped run reports a
    // leg as skipped that actually executed (ONE SKIPPABLE LEG PER TEST).
    const probeDir = path.join(proj, 'probe-can-lock');
    write(path.join(probeDir, 'x.md'), 'x');
    const probeRestore = makeUnreadable(probeDir);
    if (probeRestore) probeRestore();
    else { t.skip('this volume/account cannot make a directory unreadable — the arm would be vacuous'); return; }
    const mem = ccMemoryDir(proj, home);
    write(path.join(mem, 'MEMORY.md'), '# index');
    write(path.join(mem, 'readable.md'), 'visible');
    const locked = path.join(mem, 'locked');
    write(path.join(locked, 'hidden.md'), 'x'.repeat(20000));
    const before = discoverClassB({ projectRoot: proj, home });
    assert.ok(before.entries.some((e) => e.path.includes('hidden.md')), 'PRECONDITION: readable, the nested file IS discovered');
    restore = makeUnreadable(locked);
    assert.ok(restore, 'the probe said this volume CAN lock a directory, so this must not fail');
    const after = discoverClassB({ projectRoot: proj, home });
    assert.ok(!after.entries.some((e) => e.path.includes('hidden.md')), 'PRECONDITION: the content really did become invisible');
    assert.ok(after.flags.some((f) => /unreadable/i.test(f)),
      `the loss must be ANNOUNCED, not swallowed: ${JSON.stringify(after.flags)}`);
  } finally { if (restore) restore(); clean(home, proj); }
});

test('CWK-082 F2: an ABSENT memory store stays SILENT — the benign case the swallow was written for is not collateral', () => {
  const { home, proj } = sandbox();
  try {
    const d = discoverClassB({ projectRoot: proj, home }); // no memory dir at all
    assert.deepStrictEqual(d.flags.filter((f) => /unreadable/i.test(f)), [],
      'a store that was never created is not a store that failed to read — the control that keeps the F2 flag from crying wolf');
  } finally { clean(home, proj); }
});

test('CWK-082 F1: 526 files in ONE flat directory are read COMPLETELY and the cap stays SILENT — a flag that fires on a complete read trains the reader to ignore it', () => {
  const { home, proj } = sandbox();
  try {
    const mem = ccMemoryDir(proj, home);
    write(path.join(mem, 'MEMORY.md'), '# index');
    for (let i = 0; i < 526; i++) write(path.join(mem, `f${i}.md`), 'x');
    const d = discoverClassB({ projectRoot: proj, home });
    const memEntries = d.entries.filter((e) => e.path.startsWith(mem));
    assert.strictEqual(memEntries.length, 527, 'the inner loop finishes a directory it starts, so NOTHING was narrowed');
    assert.deepStrictEqual(d.flags.filter((f) => /memory store capped/.test(f)), [],
      'and therefore the cap must NOT announce itself — it narrowed nothing');
  } finally { clean(home, proj); }
});

test('CWK-082 F1: a walk that GENUINELY narrows still flags, and names what it did not reach', () => {
  const { home, proj } = sandbox();
  try {
    const mem = ccMemoryDir(proj, home);
    write(path.join(mem, 'MEMORY.md'), '# index');
    for (let i = 0; i < 526; i++) write(path.join(mem, 'd' + i, 'f.md'), 'x'); // 526 dirs x 1 file -> the dir cap bites
    const d = discoverClassB({ projectRoot: proj, home });
    const flag = d.flags.find((f) => /memory store capped/.test(f));
    assert.ok(flag, `a walk that stopped early MUST announce it: ${JSON.stringify(d.flags)}`);
    assert.match(flag, /unvisited|remain/i, `and say what it never reached: ${flag}`);
  } finally { clean(home, proj); }
});
test('ccProjectSlug: every non-alphanumeric char becomes a dash, deterministically', () => {
  const abs = path.resolve(os.tmpdir(), 'A b', 'c.d');
  const slug = ccProjectSlug(abs);
  assert.match(slug, /^[A-Za-z0-9-]+$/);
  assert.strictEqual(slug, ccProjectSlug(abs), 'deterministic');
  assert.strictEqual(slug, abs.replace(/[^A-Za-z0-9]/g, '-'));
  if (process.platform === 'win32') {
    assert.strictEqual(ccProjectSlug('C:\\a b\\c'), 'C--a-b-c');
  }
});

// ---------------------------------------------------------------------------
// CWK-082 L1 — the memory store's discovery walk. Step 4 was a FLAT readdir, so
// a *.md one directory down was reachable by NO step (step 3 is recursive but
// anchored at .claude/rules; steps 1-2 reach a file only through an @import
// closure). MEASURED by INSPECT §3a: the same 49,515 bytes read 12,384 tok as a
// SIBLING and 631 tok in a SUBDIR — 11,753 tok invisible, flags EMPTY on both.
// ---------------------------------------------------------------------------

test('CWK-082 L1: a *.md in a memory SUBDIRECTORY is discovered — the same file one dir down is not a free exit from the gauge', () => {
  const { home, proj } = sandbox();
  try {
    const mem = ccMemoryDir(proj, home);
    write(path.join(mem, 'MEMORY.md'), '# index');
    write(path.join(mem, 'sibling.md'), 'flat recall file');
    write(path.join(mem, 'notes', 'deep.md'), 'moved one directory down');
    write(path.join(mem, 'notes', 'deeper', 'deepest.md'), 'moved two directories down');
    const d = discoverClassB({ projectRoot: proj, home });
    const paths = d.entries.map((e) => e.path);
    assert.ok(paths.includes(path.join(mem, 'notes', 'deep.md')), 'a nested recall file is discovered');
    assert.ok(paths.includes(path.join(mem, 'notes', 'deeper', 'deepest.md')), 'and so is one two levels down');
    assert.ok(paths.includes(path.join(mem, 'sibling.md')), 'the flat sibling still works (control: the widening did not replace step 4)');
  } finally { clean(home, proj); }
});

test('CWK-082 L1 INVARIANT: the widening lands in m.total ONLY — m.alwaysLoaded is byte-identical with and without a nested file', () => {
  const { home, proj } = sandbox();
  try {
    const mem = ccMemoryDir(proj, home);
    write(path.join(mem, 'MEMORY.md'), '# index\n' + 'index muscle line\n'.repeat(40));
    const before = measureEntries(discoverClassB({ projectRoot: proj, home }).entries);
    // 40 KB of DISTINCT content one directory down — big enough that any leak
    // into the always-loaded slice would be unmissable.
    let big = '';
    for (let i = 0; i < 1200; i++) big += `nested distinct muscle line ${i}\n`;
    write(path.join(mem, 'notes', 'big.md'), big);
    const after = measureEntries(discoverClassB({ projectRoot: proj, home }).entries);
    assert.strictEqual(after.alwaysLoaded.bytes, before.alwaysLoaded.bytes,
      'the nested file must NOT inflate the main BMI: alwaysLoaded bytes unchanged');
    assert.strictEqual(after.alwaysLoaded.tokensEst, before.alwaysLoaded.tokensEst,
      'nor its token estimate');
    assert.strictEqual(after.alwaysLoaded.files, before.alwaysLoaded.files, 'nor its file count');
    assert.ok(after.totalBytes > before.totalBytes + 30000,
      'and the bytes DO land in m.total — the non-vacuity control, without which the three equalities above would pass on a walk that found nothing');
  } finally { clean(home, proj); }
});

test('CWK-082 L1: a nested MEMORY.md is a RECALL file, never a second always-loaded index', () => {
  const { home, proj } = sandbox();
  try {
    const mem = ccMemoryDir(proj, home);
    write(path.join(mem, 'MEMORY.md'), '# the real index');
    write(path.join(mem, 'archive', 'MEMORY.md'), '# a moved-aside copy, NOT loaded by the platform');
    const d = discoverClassB({ projectRoot: proj, home });
    const nested = d.entries.find((e) => e.path === path.join(mem, 'archive', 'MEMORY.md'));
    assert.ok(nested, 'it is discovered');
    assert.strictEqual(nested.alwaysLoaded, false, 'but only the TOP-LEVEL MEMORY.md is the index');
    assert.strictEqual(nested.kind, 'memory');
    const top = d.entries.find((e) => e.path === path.join(mem, 'MEMORY.md'));
    assert.strictEqual(top.alwaysLoaded, true, 'control: the real index is still the index');
    assert.strictEqual(top.kind, 'memory-index');
  } finally { clean(home, proj); }
});

// RETARGETED by the CWK-082 findings-back (F1). The original fixture put 520
// files in ONE subdirectory — a walk that FINISHES, since the inner loop always
// completes a directory it starts — so it took `count` past the cap while
// narrowing NOTHING, and the flag it asserted was a false statement. It now
// trips the FILE cap with a directory still QUEUED, and proves the loss it
// announces rather than trusting the counter. The SILENT twin (the same shape
// minus the queued directory) sits beside the other F1 cells above.
test('CWK-082 L1: a runaway memory tree is CAPPED and the cap FLAGS — a capped walk is never silently partial', () => {
  const { home, proj } = sandbox();
  try {
    const mem = ccMemoryDir(proj, home);
    write(path.join(mem, 'MEMORY.md'), '# index');
    for (let i = 0; i < 520; i++) write(path.join(mem, `f${i}.md`), 'x');
    write(path.join(mem, 'never-reached', 'deep.md'), 'x'); // queued, never visited
    const d = discoverClassB({ projectRoot: proj, home });
    assert.ok(d.flags.some((f) => /memory store capped/.test(f)), `the cap announces itself: ${JSON.stringify(d.flags)}`);
    assert.ok(!d.entries.some((e) => e.path.includes('deep.md')),
      'and the flag is TRUE — the queued directory really was left unread');
  } finally { clean(home, proj); }
});

test('ccMemoryDir derives <base>/projects/<slug>/memory under the given home', () => {
  const { home, proj } = sandbox();
  try {
    const dir = ccMemoryDir(proj, home);
    assert.strictEqual(dir, path.join(home, '.claude', 'projects', ccProjectSlug(proj), 'memory'));
  } finally { clean(home, proj); }
});

test('parseImports: line-start @tokens only; ~/, absolute, and relative forms', () => {
  const { home, proj } = sandbox();
  try {
    const text = ['@AGENTS.md', '  @~/global.md', 'not @inline.md', '@' + path.join(os.tmpdir(), 'abs.md'), '@two tokens ignored extra'].join('\n');
    const got = parseImports(text, '/base', home);
    assert.deepStrictEqual(got, [
      path.resolve('/base', 'AGENTS.md'),
      path.join(home, 'global.md'),
      path.join(os.tmpdir(), 'abs.md'),
    ]);
  } finally { clean(home, proj); }
});

test('discoverClassB (CC): governance walk + @import closure + rules + memory store', () => {
  const { home, proj } = sandbox();
  try {
    // global governance + import
    write(path.join(home, '.claude', 'CLAUDE.md'), '@RTK.md\nglobal rules');
    write(path.join(home, '.claude', 'RTK.md'), 'rtk');
    // project governance + imports
    write(path.join(proj, 'CLAUDE.md'), '@AGENTS.md\n@MEMORY.md');
    write(path.join(proj, 'AGENTS.md'), 'agents');
    write(path.join(proj, 'MEMORY.md'), 'memory pointer');
    // rules tree (on-demand governance)
    write(path.join(proj, '.claude', 'rules', 'ecc', 'style.md'), 'rule');
    // memory store
    const mem = ccMemoryDir(proj, home);
    write(path.join(mem, 'MEMORY.md'), '# index');
    write(path.join(mem, 'lesson-one.md'), 'a lesson');
    write(path.join(mem, 'notes.txt'), 'ignored — not .md');

    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    const by = (p) => d.entries.find((e) => e.path === fs.realpathSync.native(p));

    assert.strictEqual(d.platform, 'claude-code');
    for (const p of ['CLAUDE.md', 'AGENTS.md', 'MEMORY.md'].map((n) => path.join(proj, n))) {
      const e = by(p);
      assert.ok(e, `missing entry ${p}`);
      assert.strictEqual(e.scope, 'project');
      assert.strictEqual(e.kind, 'governance');
      assert.strictEqual(e.alwaysLoaded, true);
    }
    assert.strictEqual(by(path.join(home, '.claude', 'CLAUDE.md')).scope, 'global');
    assert.strictEqual(by(path.join(home, '.claude', 'RTK.md')).alwaysLoaded, true, '@import closure is always-loaded');
    assert.strictEqual(by(path.join(proj, '.claude', 'rules', 'ecc', 'style.md')).alwaysLoaded, false, 'non-imported rules load on demand');
    assert.strictEqual(by(path.join(mem, 'MEMORY.md')).kind, 'memory-index');
    assert.strictEqual(by(path.join(mem, 'MEMORY.md')).alwaysLoaded, true);
    assert.strictEqual(by(path.join(mem, 'lesson-one.md')).kind, 'memory');
    assert.strictEqual(by(path.join(mem, 'lesson-one.md')).alwaysLoaded, false);
    assert.strictEqual(d.entries.some((e) => e.path.endsWith('notes.txt')), false);
  } finally { clean(home, proj); }
});

test('an @import cycle terminates and counts each file once', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, 'CLAUDE.md'), '@a.md');
    write(path.join(proj, 'a.md'), '@b.md');
    write(path.join(proj, 'b.md'), '@a.md'); // cycle
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    const names = d.entries.map((e) => path.basename(e.path)).sort();
    assert.deepStrictEqual(names, ['CLAUDE.md', 'a.md', 'b.md']);
  } finally { clean(home, proj); }
});

test('an @import escaping BOTH trees is skipped and flagged (fail-closed reads)', () => {
  const { home, proj } = sandbox();
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-out-')));
  try {
    write(path.join(outside, 'secret.md'), 'outside');
    write(path.join(proj, 'CLAUDE.md'), '@' + path.join(outside, 'secret.md'));
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    assert.strictEqual(d.entries.some((e) => e.path.includes('secret')), false);
    assert.ok(d.flags.some((f) => f.startsWith('skipped (outside')), 'escape is flagged');
  } finally { clean(home, proj, outside); }
});

test('an unresolvable (dangling) @import is skipped without noise', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, 'CLAUDE.md'), '@does-not-exist.md');
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    assert.strictEqual(d.entries.length, 1, 'only CLAUDE.md itself');
  } finally { clean(home, proj); }
});

test('unknown platform -> conservative: no discovery, an explicit flag, never auto-delete guidance', () => {
  const { home, proj } = sandbox();
  try {
    const d = discoverClassB({ projectRoot: proj, home, platform: 'goose' });
    assert.deepStrictEqual(d.entries, []);
    assert.ok(d.flags[0].includes('never auto-delete'));
  } finally { clean(home, proj); }
});

test('detectPlatform: claude-code iff the claude base dir exists (env cleared above)', () => {
  const { home, proj } = sandbox();
  try {
    assert.strictEqual(detectPlatform(home), 'unknown');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    assert.strictEqual(detectPlatform(home), 'claude-code');
  } finally { clean(home, proj); }
});

test('missing memory dir contributes nothing and does not crash', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, 'CLAUDE.md'), 'no imports');
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    assert.strictEqual(d.entries.length, 1);
  } finally { clean(home, proj); }
});

test('containedIn / physicalOrNull primitives behave (equal counts as inside; absent = null)', () => {
  const { home, proj } = sandbox();
  try {
    assert.strictEqual(containedIn(home, [home]), true);
    assert.strictEqual(containedIn(path.join(home, 'x'), [home]), true);
    assert.strictEqual(containedIn(path.resolve(home, '..'), [home]), false);
    assert.strictEqual(containedIn(null, [home]), false);
    assert.strictEqual(physicalOrNull(path.join(home, 'nope', 'nope.md')), null);
  } finally { clean(home, proj); }
});

test('CWK2-051: containedIn and relLabel read a real child folder named ..x / ..cfg as INSIDE the root, and ../sibling as outside', () => {
  const { home, proj } = sandbox();
  fs.mkdirSync(path.join(home, '..x'), { recursive: true });
  fs.mkdirSync(path.join(home, '..cfg'), { recursive: true });
  try {
    assert.strictEqual(containedIn(path.join(home, '..x', 'f.md'), [home]), true, 'containedIn: ..x under the root is inside');
    assert.strictEqual(containedIn(path.join(home, '..cfg'), [home]), true, 'containedIn: ..cfg under the root is inside');
    assert.strictEqual(containedIn(path.join(home, '..', 'sibling'), [home]), false, 'containedIn: a real ../sibling is outside');
    assert.strictEqual(relLabel(path.join(home, '..x', 'f.md'), [home]), '..x/f.md', 'relLabel: ..x keeps its root-relative label');
    assert.strictEqual(relLabel(path.join(home, '..cfg', 'a', 'b.md'), [home]), '..cfg/a/b.md', 'relLabel: ..cfg keeps its root-relative label');
    assert.strictEqual(relLabel(path.join(home, '..', 'sibling', 'z.md'), [home]), 'z.md', 'relLabel: a real ../sibling falls to the basename, never a ../ label');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// G1: symlink/junction escape safety on the DISCOVERY/measure walk, and win32
// case-insensitive containment (apply.mjs's realpath-and-contain was already
// covered live; this pins the SAME property on the read-only discovery side).
// ---------------------------------------------------------------------------

test('G1: a directory junction inside .claude/rules pointing OUTSIDE the trees leaks nothing (Windows-unprivileged; skips visibly elsewhere)', (t) => {
  const { home, proj } = sandbox();
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-escape-')));
  try {
    write(path.join(proj, '.claude', 'rules', 'real-rule.md'), 'a real rule');
    write(path.join(outside, 'leaked-secret.md'), 'SHOULD NEVER APPEAR IN DISCOVERY');
    const linkPath = path.join(proj, '.claude', 'rules', 'escape-link');
    try {
      // 'junction' is the unprivileged shim on Windows (no admin/dev-mode
      // needed, unlike a real symlink) — the room's own established pattern.
      fs.symlinkSync(outside, linkPath, 'junction');
    } catch (e) {
      t.skip(`junction creation unavailable on this host: ${e.message}`);
      return;
    }
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    assert.strictEqual(d.entries.some((e) => e.path.includes('leaked-secret')), false, 'the outside file must never appear in discovery');
    assert.ok(d.entries.some((e) => e.path.endsWith('real-rule.md')), 'the real rule is still discovered');
    assert.strictEqual(d.entries.some((e) => e.path.includes('escape-link')), false, 'the junction entry itself is not treated as governance content');
  } finally { clean(home, proj, outside); }
});

test('G1: containment is case-INSENSITIVE-safe on win32 — a differently-cased inside path is still recognized as inside, an outside sibling is never wrongly included', (t) => {
  if (process.platform !== 'win32') { t.skip('case-insensitivity is a win32-specific property'); return; }
  const { home, proj } = sandbox();
  try {
    const rootPhys = physicalOrNull(proj);
    const insideMismatchedCase = path.join(proj, 'file.md').toUpperCase();
    write(path.join(proj, 'file.md'), 'x');
    assert.strictEqual(containedIn(physicalOrNull(insideMismatchedCase), [rootPhys]), true, 'a case-differing but genuinely-inside path is recognized as contained');
    const sibling = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-sibling-')));
    try {
      assert.strictEqual(containedIn(physicalOrNull(sibling), [rootPhys]), false, 'a genuinely-outside sibling is never wrongly contained');
    } finally { clean(sibling); }
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// G4: discovery must never wash its own recovery layer — CoalWash's own
// .claude/coalwash/ tx artifacts, and a sibling session-state dir shaped like
// CoalHearth's, must never surface as discovered class-B content.
// ---------------------------------------------------------------------------

test('G4: CoalWash\'s own .claude/coalwash/ artifacts (snapshot/journal/keeps/lock) never surface as discovered class-B', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, '.claude', 'rules', 'real-rule.md'), 'a real rule');
    const cw = path.join(proj, '.claude', 'coalwash');
    write(path.join(cw, 'snap-123', 'manifest.json'), '[]');
    write(path.join(cw, 'snap-123', 'snap.complete'), '123');
    write(path.join(cw, 'journal.json'), '{}');
    write(path.join(cw, 'keeps.json'), '[]');
    write(path.join(cw, '.coalwash.lock'), '{}');
    write(path.join(cw, '.gitignore'), '*\n');

    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    assert.strictEqual(d.entries.some((e) => e.path.includes('coalwash')), false, 'no .claude/coalwash/ artifact ever enters the discovered set');
    assert.ok(d.entries.some((e) => e.path.endsWith('real-rule.md')), 'the real rule is still discovered');
  } finally { clean(home, proj); }
});

test('G4: a sibling session-state dir shaped like CoalHearth\'s (.claude/coalhearth/) never surfaces either', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, '.claude', 'rules', 'real-rule.md'), 'a real rule');
    const ch = path.join(proj, '.claude', 'coalhearth');
    write(path.join(ch, 'journal.json'), '{}');
    write(path.join(ch, 'handoff.md'), 'session recovery state, not class-B memory');

    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    assert.strictEqual(d.entries.some((e) => e.path.includes('coalhearth')), false, 'a sibling session-state dir is never discovered');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// MANAGED-ARTIFACT AUTO-DECLARATION (beta.12 item 6, arm-3 finding): a
// sync-owned rule pack is tagged `managed: true` — MEASURED (never hidden
// from BMI) but excluded from wash proposals downstream (SKILL-level
// discipline). Two independent signals: byte-identical-across-roots, and the
// managedPaths config prefix.
// ---------------------------------------------------------------------------

test('every discovered entry defaults managed:false', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, 'CLAUDE.md'), 'no imports');
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    assert.ok(d.entries.length > 0);
    assert.ok(d.entries.every((e) => e.managed === false));
  } finally { clean(home, proj); }
});

test('managed (1) byte-identical-across-roots: a project rules file mirroring a global rules file at the SAME relative tail is tagged managed on BOTH sides', () => {
  const { home, proj } = sandbox();
  try {
    const shared = 'this pack is synced verbatim by an external tool';
    write(path.join(proj, '.claude', 'rules', 'ecc', 'domain', 'shared-pack.md'), shared);
    write(path.join(home, '.claude', 'rules', 'ecc', 'domain', 'shared-pack.md'), shared);
    // A genuinely project-only rule (no global counterpart) stays unmanaged.
    write(path.join(proj, '.claude', 'rules', 'ecc', 'domain', 'project-only.md'), 'local rule, never synced');

    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    const projSide = d.entries.find((e) => e.path.endsWith(path.join('ecc', 'domain', 'shared-pack.md')) && e.scope === 'project');
    const globSide = d.entries.find((e) => e.path.endsWith(path.join('ecc', 'domain', 'shared-pack.md')) && e.scope === 'global');
    assert.ok(projSide && globSide, 'both sides of the pair are discovered');
    assert.strictEqual(projSide.managed, true, 'the project mirror is tagged managed');
    assert.strictEqual(globSide.managed, true, 'the global source is tagged managed too (the pairing itself proves the sync relationship)');

    const localOnly = d.entries.find((e) => e.path.endsWith('project-only.md'));
    assert.strictEqual(localOnly.managed, false, 'a file with no global counterpart is never mis-tagged managed');
  } finally { clean(home, proj); }
});

test('managed (1) is content-aware, not name-aware: a same-named file with DIFFERENT content is never tagged managed (a real local edit, not a mirror)', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, '.claude', 'rules', 'ecc', 'diverged.md'), 'the project has since customized this rule');
    write(path.join(home, '.claude', 'rules', 'ecc', 'diverged.md'), 'the original global rule text');

    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    const projSide = d.entries.find((e) => e.path.endsWith(path.join('ecc', 'diverged.md')) && e.scope === 'project');
    assert.strictEqual(projSide.managed, false, 'diverged content is a real local customization, never auto-declared managed');
  } finally { clean(home, proj); }
});

test('managed (1) generalizes to any pack name — never hardcodes "ecc" or any project-specific directory', () => {
  const { home, proj } = sandbox();
  try {
    const shared = 'a totally differently-named shared pack';
    write(path.join(proj, '.claude', 'rules', 'whatever-pack-name', 'nested', 'file.md'), shared);
    write(path.join(home, '.claude', 'rules', 'whatever-pack-name', 'nested', 'file.md'), shared);
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    const projSide = d.entries.find((e) => e.path.endsWith(path.join('whatever-pack-name', 'nested', 'file.md')) && e.scope === 'project');
    assert.strictEqual(projSide.managed, true);
  } finally { clean(home, proj); }
});

test('managed (2) managedPaths config: an explicit prefix (relative to the entry\'s own scope root) tags matching entries managed', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, '.claude', 'rules', 'vendor-pack', 'a.md'), 'vendor content');
    write(path.join(proj, '.claude', 'rules', 'my-own', 'b.md'), 'my own rule');
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code', managedPaths: ['.claude/rules/vendor-pack'] });
    const vendor = d.entries.find((e) => e.path.endsWith(path.join('vendor-pack', 'a.md')));
    const own = d.entries.find((e) => e.path.endsWith(path.join('my-own', 'b.md')));
    assert.strictEqual(vendor.managed, true);
    assert.strictEqual(own.managed, false);
  } finally { clean(home, proj); }
});

test('managed (2) managedPaths: an empty/absent/malformed list is a harmless no-op, never throws', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, '.claude', 'rules', 'a.md'), 'x');
    for (const managedPaths of [undefined, [], null, 'not-an-array', [123]]) {
      assert.doesNotThrow(() => discoverClassB({ projectRoot: proj, home, platform: 'claude-code', managedPaths }));
      const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code', managedPaths });
      assert.ok(d.entries.every((e) => e.managed === false));
    }
  } finally { clean(home, proj); }
});

test('managed: both signals can independently tag the same discovery pass', () => {
  const { home, proj } = sandbox();
  try {
    const shared = 'synced content';
    write(path.join(proj, '.claude', 'rules', 'ecc', 'mirrored.md'), shared);
    write(path.join(home, '.claude', 'rules', 'ecc', 'mirrored.md'), shared);
    write(path.join(proj, '.claude', 'rules', 'vendor-only', 'x.md'), 'declared managed by config, no global mirror exists');
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code', managedPaths: ['.claude/rules/vendor-only'] });
    assert.strictEqual(d.entries.find((e) => e.path.endsWith(path.join('ecc', 'mirrored.md')) && e.scope === 'project').managed, true);
    assert.strictEqual(d.entries.find((e) => e.path.endsWith(path.join('vendor-only', 'x.md'))).managed, true);
  } finally { clean(home, proj); }
});

test('physicalForCreate (#57 write-side twin of physicalOrNull): resolves the deepest EXISTING ancestor physically, reattaches the missing tail, collapses `..`, surfaces a symlinked intermediate at its REAL location, null when nothing exists', () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwcb-pfc-')));
  try {
    // missing tail reattached under the existing physical ancestor
    assert.strictEqual(physicalForCreate(path.join(base, 'a', 'b', 'c.gz')), path.join(base, 'a', 'b', 'c.gz'));
    // `..` collapsed lexically BEFORE the walk -> the escape is visible to containedIn
    const escaped = physicalForCreate(path.join(base, 'inside', '..', '..', 'evil.gz'));
    assert.strictEqual(escaped, path.join(path.dirname(base), 'evil.gz'));
    assert.strictEqual(containedIn(escaped, [base]), false, 'the collapsed path fails containment');
    // a symlinked intermediate dir resolves to its target (junction = unprivileged Windows shim)
    const outside = path.join(base, 'outside');
    const root = path.join(base, 'root');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(root, { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
    const viaLink = physicalForCreate(path.join(root, 'link', 'new.gz'));
    assert.strictEqual(viaLink, path.join(outside, 'new.gz'), 'symlink resolved to the real location');
    assert.strictEqual(containedIn(viaLink, [root]), false, 'the linked-out dest fails containment against root');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// #57(d) cloud-placeholder read poison — the dehydrated-stub metadata sniff
// (positive-signal only; a real placeholder cannot be created in a sandbox, so
// the stat is injected — blocks:0 + size>0 is the dehydrated signal).
// ---------------------------------------------------------------------------

test('isCloudPlaceholder (POSIX): blocks:0 & size>0 = placeholder; any allocated block or size 0 or non-file or unreadable = NOT (fail toward normal)', () => {
  const file = (over) => ({ isFile: () => true, size: 100, blocks: 8, ...over });
  // platform pinned to a POSIX value where Stats.blocks is meaningful
  const st = (v) => ({ statSync: () => v, platform: 'linux' });
  // the dehydrated signal — the ONLY true case
  assert.strictEqual(isCloudPlaceholder('x', st(file({ blocks: 0 }))), true, 'size>0 + blocks 0 = dehydrated placeholder');
  // hydrated / normal files
  assert.strictEqual(isCloudPlaceholder('x', st(file({ blocks: 8 }))), false, 'allocated blocks = real file');
  assert.strictEqual(isCloudPlaceholder('x', st(file({ blocks: 1 }))), false, 'even one block = not a placeholder');
  // empty file: size 0 is legitimately blocks 0 — never a placeholder
  assert.strictEqual(isCloudPlaceholder('x', st(file({ size: 0, blocks: 0 }))), false, 'an empty file (size 0) is not a placeholder');
  // a directory / non-file
  assert.strictEqual(isCloudPlaceholder('x', st(file({ isFile: () => false, blocks: 0 }))), false, 'a non-file is never a placeholder');
  // blocks absent / NaN on some platform -> cannot prove -> NOT flagged (fail toward normal)
  assert.strictEqual(isCloudPlaceholder('x', st(file({ blocks: undefined }))), false, 'absent blocks = cannot prove = not flagged (skill stays usable)');
  // unreadable stat (throws) -> false, never throws
  assert.strictEqual(isCloudPlaceholder('x', { statSync: () => { throw new Error('ENOENT'); }, platform: 'linux' }), false, 'an unreadable stat is swallowed -> false');
});

test('isCloudPlaceholder (win32): NAMED RESIDUAL — the blocks sniff stays a no-op there (a legit NTFS sparse file shares the size>0/blocks===0 stub fingerprint, and the reparse attribute that distinguishes them is unexposed by Node fs); blocks is LIVE on current win32 (#8) but the no-op stands per fidelity-first (upgrade path = a native reparse-attribute read)', () => {
  const dehydrated = { statSync: () => ({ isFile: () => true, size: 100, blocks: 0 }), platform: 'win32' };
  assert.strictEqual(isCloudPlaceholder('x', dehydrated), false, 'win32 never flags on blocks — fidelity-first no-op (sparse-fingerprint collision), not a miss');
});

// ---------------------------------------------------------------------------
// #22 role-memory discovery — per-store, separate from entries, nested-habitat
// (a role store loads into a SUB, never the main parcel -> never inflates the
// main's always-loaded footprint).
// ---------------------------------------------------------------------------

test('#22 role-memory discovery: agent-memory/<role>/ stores are found PER-STORE in roleMemories, kept OUT of entries; the main always-loaded footprint is byte-identical with or without the role dirs', () => {
  const { home, proj } = sandbox();
  try {
    // main store (entries) — governance + memory index
    write(path.join(home, '.claude', 'CLAUDE.md'), 'global rules');
    write(path.join(proj, 'CLAUDE.md'), 'project rules');
    const mem = ccMemoryDir(proj, home);
    write(path.join(mem, 'MEMORY.md'), '# main index');
    write(path.join(mem, 'lesson.md'), 'a main recall lesson');

    // baseline BEFORE any role dir exists
    const before = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    assert.deepStrictEqual(before.roleMemories, [], 'no role dirs yet');

    // add two role stores
    write(path.join(proj, '.claude', 'agent-memory', 'coder', 'MEMORY.md'), '# coder index');
    write(path.join(proj, '.claude', 'agent-memory', 'coder', 'craft.md'), 'a coder lesson');
    write(path.join(proj, '.claude', 'agent-memory', 'reviewer', 'MEMORY.md'), '# reviewer index');

    const after = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });

    // all three stores are discovered: main (entries) + 2 role stores (roleMemories)
    assert.strictEqual(after.roleMemories.length, 2, 'both role stores discovered');
    assert.deepStrictEqual(after.roleMemories.map((r) => r.store).sort(), ['agent:coder', 'agent:reviewer']);
    const coder = after.roleMemories.find((r) => r.store === 'agent:coder');
    assert.ok(coder.index && /coder\b/.test(coder.index.path), 'per-store: the MEMORY.md index is reported');
    assert.strictEqual(coder.memories.length, 1, 'per-store: the sibling topic file is reported');
    assert.strictEqual(coder.files, 2);
    assert.ok(coder.bytes > 0);

    // NESTED-HABITAT invariant: role stores never touch entries, so the main
    // always-loaded footprint is BYTE-IDENTICAL with or without them.
    assert.strictEqual(after.entries.some((e) => e.path.includes('agent-memory')), false, 'role memories are a separate tier, never in entries');
    assert.deepStrictEqual(measureEntries(after.entries).alwaysLoaded, measureEntries(before.entries).alwaysLoaded, 'the main always-loaded footprint excludes the role stores (no BMI/floor inflation)');
  } finally { clean(home, proj); }
});

test('#22 role-memory discovery: standalone helper is fail-closed (a role dir symlinked outside the trees is skipped) and CC-gated (unknown platform -> [] via discoverClassB)', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, '.claude', 'agent-memory', 'coder', 'MEMORY.md'), '# coder');
    const direct = discoverRoleMemories({ projectRoot: proj, home });
    assert.strictEqual(direct.length, 1, 'the helper finds the role store directly');
    // unknown platform routes through discoverClassB's conservative gate
    const unknown = discoverClassB({ projectRoot: proj, home, platform: 'goose' });
    assert.deepStrictEqual(unknown.roleMemories, [], 'an unknown platform gets no role discovery (conservative)');
  } finally { clean(home, proj); }
});

test('R4/TP-2 [SECURITY]: physicalForCreate never reattaches a tail across an EXISTING but unresolvable segment — a junction whose target is unresolvable cannot aim a write outside the guarded root', (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-pfc-')));
  try {
    const store = path.join(dir, 'store');
    const outside = path.join(dir, 'OUTSIDE');
    fs.mkdirSync(store, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    // Control: an ordinary junction resolves, so containment SEES the escape and refuses.
    const jn = path.join(store, 'esc');
    try { fs.symlinkSync(outside, jn, 'junction'); } catch (e) { t.skip(`junction unavailable (${e.code})`); return; }
    const resolved = physicalForCreate(path.join(jn, 'payload.gz'));
    assert.ok(resolved === null || !containedIn(resolved, [fs.realpathSync.native(store)]),
      'a junction out of the store is never reported as inside it');

    // The climb itself: a path under a dir that EXISTS resolves normally...
    const fresh = path.join(store, 'newdir', 'newfile.gz');
    const okPath = physicalForCreate(fresh);
    assert.ok(okPath && containedIn(okPath, [fs.realpathSync.native(store)]), 'a genuinely absent tail still resolves (that is the function\'s job)');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// churn-lab Finding 1 — the lexical comparator must REFUSE what it cannot judge.
// ORACLE INDEPENDENCE (the brief's warning): the expected answer comes from
// `physicalOrNull` — a filesystem call — never from `isCanonicalShape`, the helper
// the fix is built on. A check that shares its oracle proves only self-consistency.
test('Finding 1: containedIn REFUSES a non-canonical argument instead of disagreeing with physical truth', (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwcb-f1-')));
  try {
    const real = path.join(base, 'real');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(real, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    // sanity: the honest case still works, so a blanket `false` cannot pass this
    assert.strictEqual(containedIn(path.join(real, 'f.md'), [real]), true, 'a canonical pair is still contained');

    // FAIL-OPEN direction: a junction inside `real` pointing OUT. Lexically the
    // child looks contained; physically it is not. Refusal is the correct answer.
    let link = null;
    try {
      link = path.join(real, 'link');
      fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch { link = null; }
    if (link) {
      const via = path.join(link, 'f.md');
      const physically = physicalOrNull(path.dirname(via)); // INDEPENDENT oracle
      assert.strictEqual(containedIn(physically, [real]), false,
        'physical truth: the junction target is OUTSIDE real — the honest verdict is not-contained');
    }

    // Non-canonical spellings of a genuinely-inside path: all refused, because a
    // lexical comparator cannot know whether they resolve inside or out.
    for (const [label, spelling] of [
      ['dot-dot', path.join(real, 'sub', '..', 'f.md').replace(`${path.sep}f.md`, `${path.sep}sub${path.sep}..${path.sep}f.md`)],
      ['relative', 'f.md'],
      ['trailing separator', `${real}${path.sep}`],
      ['empty', ''],
      ['non-string', 42],
    ]) {
      if (label === 'dot-dot' && path.resolve(spelling) === spelling) continue; // already normalized here
      assert.strictEqual(containedIn(spelling, [real]), false, `${label} must be REFUSED, never lexically compared`);
    }

    // and a non-canonical ROOT cannot admit anything
    assert.strictEqual(containedIn(path.join(real, 'f.md'), [`${real}${path.sep}`]), false,
      'a non-canonical root is skipped, not trusted');
    if (!link) t.skip('junction unavailable — the fail-OPEN leg could not be built (capability proven absent)');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// NESTED-HABITAT tier split, at the discovery layer (the sibling of #22's role
// tier, which this file already implements and documents). An ancestor's
// governance is NOT room-owned: the room can neither wash it (law clause 2 —
// that is the umbrella room's jurisdiction) nor externalize it, which is the
// exact advice a capHit FULL gives.
// ---------------------------------------------------------------------------
test('NESTED-HABITAT: ancestor governance lands in `inherited`, room governance in `entries` — and the GLOBAL memory store stays in `entries`', () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwnh-home-')));
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const umb = path.join(home, 'work', 'umbrella');
    const room = path.join(umb, 'room');
    fs.mkdirSync(room, { recursive: true });
    fs.writeFileSync(path.join(umb, 'CLAUDE.md'), '# umbrella\n@AGENTS.md\n', 'utf8');
    fs.writeFileSync(path.join(umb, 'AGENTS.md'), 'umbrella rules\n', 'utf8');
    fs.writeFileSync(path.join(room, 'CLAUDE.md'), '# room\n@MEMORY.md\n', 'utf8');
    fs.writeFileSync(path.join(room, 'MEMORY.md'), 'room memory\n', 'utf8');
    // the GLOBAL memory store CoalWash actually washes — scope 'project', but it
    // lives under HOME, OUTSIDE the room. It must NOT be mistaken for inherited.
    const gstore = ccMemoryDir(room, home);
    fs.mkdirSync(gstore, { recursive: true });
    fs.writeFileSync(path.join(gstore, 'MEMORY.md'), 'global index\n', 'utf8');

    const d = discoverClassB({ projectRoot: room, home, platform: 'claude-code' });
    // Assert the tier EXISTS before dereferencing it, so a body without it fails
    // as an assertion naming the missing tier — never a TypeError, which reads
    // exactly like a broken test rather than a proved defect.
    assert.ok(Array.isArray(d.inherited), 'discoverClassB must return the inherited-ancestor tier as its own field (nested-habitat law: three tiers, never a flat global/project pair)');
    const inh = d.inherited.map((e) => path.basename(e.path)).sort();
    const own = d.entries.map((e) => e.path);
    assert.deepStrictEqual(inh, ['AGENTS.md', 'CLAUDE.md'], 'the umbrella CLAUDE.md AND its @import closure are the ancestor tier');
    assert.ok(own.includes(path.join(room, 'CLAUDE.md')) && own.includes(path.join(room, 'MEMORY.md')), 'the room\'s own governance stays room-owned');
    assert.ok(own.includes(path.join(gstore, 'MEMORY.md')),
      'THE TRAP: the global memory store is outside the room but is NOT inherited — outside-the-room and not-the-room\'s are different questions');
    assert.ok(!own.some((p) => p.startsWith(umb + path.sep) && !p.startsWith(room + path.sep)),
      'no ancestor file may remain in entries — everything downstream of entries is a verdict the room is told to ACT on');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// CWK-082 F2-R2 — the flag could not fire where the failure ARRIVES.
//
// F2 put the flags at the readdirSync sites. On a read-denied path fs.statSync
// SUCCEEDS while fs.realpathSync.native throws EPERM, so physicalOrNull returns
// null ONE CALL EARLIER and the guarded read is unreachable. Measured on the
// shipped engine before the fix, each with a restore control: a role store went
// 1 -> 0, a governance file took its whole @import closure with it (3 entries /
// 1,516 tok -> 0 / 0), a single role file went 2 files -> 1. flags: [] on all
// three. Probe: scratchpad/r31/probe-f2r2.mjs.
// ---------------------------------------------------------------------------

// Make `target` (file OR directory) refuse to CANONICALIZE, portably, or return
// null when this box/volume cannot. Verified by CONSEQUENCE — physicalOrNull
// must actually go null — so an admin shell that ignores the ACL is detected
// rather than producing a vacuous green. Capability PROBE, never a
// process.platform test (ACL enforcement is a VOLUME property).
function makeUnresolvable(target) {
  const attempts = [
    () => { const m = fs.statSync(target).mode; fs.chmodSync(target, 0o000); return () => { try { fs.chmodSync(target, m); } catch { /* best effort */ } }; },
    () => {
      const who = process.env.USERNAME || process.env.USER || '';
      if (!who) return null;
      const isDir = fs.statSync(target).isDirectory();
      spawnSync('icacls', [target, '/deny', isDir ? `${who}:(OI)(CI)(RX)` : `${who}:(RX)`], { stdio: 'ignore' });
      return () => { try { spawnSync('icacls', [target, '/remove:d', who], { stdio: 'ignore' }); } catch { /* best effort */ } };
    },
  ];
  for (const attempt of attempts) {
    let undo = null;
    try { undo = attempt(); } catch { undo = null; }
    if (!undo) continue;
    if (physicalOrNull(target) === null) return undo;
    undo();
  }
  return null;
}

// The capability probe runs on a THROWAWAY target before anything is asserted,
// so a box that cannot produce the state skips before any leg executes (ONE SKIPPABLE
// LEG PER TEST — a skip decided after a real assertion reports as skipped a leg
// that in fact ran).
// ⚠️ WHAT THIS PROBE ESTABLISHES, AND THE PLATFORM SCOPE THAT FOLLOWS FROM IT
// (F-T4, r31 INSPECT §7 — the words used to say something else).
//
// It returns true only when `makeUnresolvable` succeeded, and `makeUnresolvable`
// accepts an attempt ONLY when `physicalOrNull(target) === null` — i.e. only when
// the denial broke CANONICALIZATION. That is NOT the same property as "this box
// can deny a read", and the old name and skip message said the second one.
// Measured on POSIX the two come apart cleanly: `chmod 0o000` DOES deny the read
// and does NOT break `realpath` (resolution needs SEARCH on the parent chain, not
// READ on the target), so this probe returns false on a box that denies reads
// perfectly well. The r32 (a)-fork cell below carries its own separate probe,
// `makeUnreadableFile`, precisely because it needs the OPPOSITE state.
//
// THE SCOPE CLAIM, written here because this is where a reader meets the skip:
// `.github/workflows/ci.yml` runs os: [ubuntu-latest, windows-latest,
// macos-latest]. By the derivation above, every cell gated on THIS probe — the
// three CWK-082 F2-R2 cells, R3-F1, and R3-F3 INVARIANT — is expected to SKIP on
// the two POSIX legs, leaving windows-latest as the only platform on which the
// permission-refusal family is exercised at all.
//
// ⚠️ REASONED, NOT EXECUTED: no seat in this room has a Linux or macOS box, so
// the POSIX half of that derivation has never been run — it follows from what
// `realpath` requires, not from a measurement taken here. What would settle it:
// reading the SKIP COUNT off the ubuntu/macos CI legs of any run that includes
// this file, or another room's box. Until then this is a stated expectation, and
// a reader must not upgrade it to a measurement.
function canMakeUnresolvable(proj, name) {
  const probe = path.join(proj, name);
  write(path.join(probe, 'x.md'), 'x');
  const undo = makeUnresolvable(probe);
  if (undo) { undo(); return true; }
  return false;
}

test('CWK-082 F2-R2: a role STORE that refuses to canonicalize FLAGS — the refusal arrives one call ABOVE the guarded read', (t) => {
  const { home, proj } = sandbox();
  let undo = null;
  try {
    if (!canMakeUnresolvable(proj, 'probe-can-deny')) { t.skip('this volume/account cannot make a path UNRESOLVABLE — the arm would be vacuous'); return; }
    const roleDir = path.join(proj, '.claude', 'agent-memory', 'coder');
    write(path.join(roleDir, 'MEMORY.md'), 'index');
    write(path.join(roleDir, 'craft.md'), 'craft');
    const before = discoverRoleMemories({ projectRoot: proj, home });
    assert.strictEqual(before.length, 1, 'PRECONDITION: readable, the store IS discovered');
    undo = makeUnresolvable(roleDir);
    assert.ok(undo, 'the probe said this volume CAN deny, so this must not fail');
    const sink = [];
    const denied = discoverRoleMemories({ projectRoot: proj, home, flags: sink });
    assert.strictEqual(denied.length, 0, 'PRECONDITION: the store really did leave the measure');
    assert.ok(sink.some((f) => /refused path \(role store coder\)/.test(f)),
      `a whole role store leaving the measure must be ANNOUNCED: ${JSON.stringify(sink)}`);
    assert.ok(sink.every((f) => !/[A-Za-z]:[\\/]/.test(f)), `and the flag stays sandbox-invariant: ${JSON.stringify(sink)}`);
  } finally { if (undo) undo(); clean(home, proj); }
});

test('CWK-082 F2-R2: a governance FILE that refuses to canonicalize FLAGS — it takes its whole @import closure with it', (t) => {
  const { home, proj } = sandbox();
  let undo = null;
  try {
    if (!canMakeUnresolvable(proj, 'probe-can-deny')) { t.skip('this volume/account cannot make a path UNRESOLVABLE — the arm would be vacuous'); return; }
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); // platform must DETECT or the arm is vacuous
    write(path.join(proj, 'CLAUDE.md'), '@MEMORY.md\n@AGENTS.md\ngovernance');
    write(path.join(proj, 'MEMORY.md'), 'memory');
    write(path.join(proj, 'AGENTS.md'), 'agents');
    const before = discoverClassB({ projectRoot: proj, home });
    assert.ok(before.entries.length >= 3, `PRECONDITION: the @import closure formed: ${before.entries.length}`);
    undo = makeUnresolvable(path.join(proj, 'CLAUDE.md'));
    assert.ok(undo, 'the probe said this volume CAN deny, so this must not fail');
    const denied = discoverClassB({ projectRoot: proj, home });
    assert.ok(denied.entries.length < before.entries.length,
      'PRECONDITION: content really did leave the measure');
    assert.ok(denied.flags.some((f) => /refused path \(governance\): CLAUDE\.md/.test(f)),
      `the loss must be ANNOUNCED, and NAME the file: ${JSON.stringify(denied.flags)}`);
  } finally { if (undo) undo(); clean(home, proj); }
});

test('CWK-082 F2-R2: a single role FILE that refuses to canonicalize FLAGS — one loop deeper than the finding named', (t) => {
  const { home, proj } = sandbox();
  let undo = null;
  try {
    if (!canMakeUnresolvable(proj, 'probe-can-deny')) { t.skip('this volume/account cannot make a path UNRESOLVABLE — the arm would be vacuous'); return; }
    const roleDir = path.join(proj, '.claude', 'agent-memory', 'coder');
    write(path.join(roleDir, 'MEMORY.md'), 'index');
    write(path.join(roleDir, 'craft.md'), 'x'.repeat(1200));
    const before = discoverRoleMemories({ projectRoot: proj, home });
    assert.strictEqual(before[0].files, 2, 'PRECONDITION: both files counted');
    undo = makeUnresolvable(path.join(roleDir, 'craft.md'));
    assert.ok(undo, 'the probe said this volume CAN deny, so this must not fail');
    const sink = [];
    const denied = discoverRoleMemories({ projectRoot: proj, home, flags: sink });
    assert.strictEqual(denied[0].files, 1, 'PRECONDITION: the file really did leave the store total');
    assert.ok(sink.some((f) => /refused path \(role store coder\): coder\/craft\.md/.test(f)),
      `a file leaving a store total must be ANNOUNCED by name: ${JSON.stringify(sink)}`);
  } finally { if (undo) undo(); clean(home, proj); }
});

// THE CONTROL, and it is the whole reason the fix keys on pathExists rather than
// on "physicalOrNull returned null": an ABSENT candidate is the legitimate,
// deliberately-silent fail-closed case, and the new flag must not start crying
// wolf on it. Without this, the cure is worse than the disease — every governance
// file a project does not have would flag on every gauge.
test('CWK-082 F2-R2 CONTROL: an ABSENT candidate stays SILENT — fail-closed on nothing is not a loss to announce', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    write(path.join(proj, 'CLAUDE.md'), '@MEMORY.md\n@does-not-exist.md\ngovernance');
    write(path.join(proj, 'MEMORY.md'), 'memory');
    const d = discoverClassB({ projectRoot: proj, home });
    assert.deepStrictEqual(d.flags.filter((f) => /(unresolvable|refused) path/.test(f)), [],
      `an @import target that was never created is not content that was lost: ${JSON.stringify(d.flags)}`);
    assert.ok(d.entries.some((e) => e.path.endsWith('MEMORY.md')), 'and the rest of the closure still resolved');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// R3 findings-back on cdfd519.
// ---------------------------------------------------------------------------

test('R3-F1: a candidate whose PARENT refuses is REFUSED, not absent — lstat needs traverse permission on the parent, so the boolean probe read it as missing', (t) => {
  const { home, proj } = sandbox();
  let undo = null;
  try {
    if (!canMakeUnresolvable(proj, 'probe-can-deny')) { t.skip('this volume/account cannot make a path UNRESOLVABLE — the arm would be vacuous'); return; }
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    write(path.join(proj, 'CLAUDE.md'), '@MEMORY.md\n@sub/NOTES.md\ngovernance');
    write(path.join(proj, 'MEMORY.md'), 'memory');
    write(path.join(proj, 'sub', 'NOTES.md'), 'notes');
    const before = discoverClassB({ projectRoot: proj, home });
    assert.ok(before.entries.some((e) => e.path.endsWith('NOTES.md')),
      'PRECONDITION: the nested @import target IS discovered while its parent is readable');
    undo = makeUnresolvable(path.join(proj, 'sub'));
    assert.ok(undo, 'the probe said this volume CAN deny, so this must not fail');
    const denied = discoverClassB({ projectRoot: proj, home });
    assert.ok(!denied.entries.some((e) => e.path.endsWith('NOTES.md')),
      'PRECONDITION: the child really did leave the measure');
    assert.ok(denied.flags.some((f) => /refused path \(governance\): sub\/NOTES\.md/.test(f)),
      `a child behind a denied parent is REFUSED, not absent: ${JSON.stringify(denied.flags)}`);
  } finally { if (undo) undo(); clean(home, proj); }
});

// R3-F3 in BOTH directions. One direction alone would pass on a flag builder
// that had simply swapped one hardcoded noun for another; only the pair proves
// the word FOLLOWS the code. UNCOMPARABLE is reachable end-to-end because
// canonicalOrNull refuses a `\\?\` spelling at its INPUT shape check WITHOUT
// throwing, so physicalOrNull goes null while lstat and realpath both succeed.
test('R3-F3: the flag NOUN follows the CODE — a non-throwing refusal keeps `unresolvable`, and it is the only case that does', (t) => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const notes = path.join(proj, 'NOTES.md');
    write(notes, 'notes');
    const ns = path.toNamespacedPath(notes);
    let lstatOk = false;
    try { fs.lstatSync(ns); lstatOk = true; } catch { lstatOk = false; }
    if (!(lstatOk && physicalOrNull(ns) === null)) {
      t.skip('this platform does not produce a non-throwing canonicalization refusal — the arm would be vacuous');
      return;
    }
    write(path.join(proj, 'CLAUDE.md'), '@MEMORY.md\n@' + ns + '\ngovernance');
    write(path.join(proj, 'MEMORY.md'), 'memory');
    const d = discoverClassB({ projectRoot: proj, home });
    assert.ok(d.flags.some((f) => /unresolvable path .*\[UNCOMPARABLE\]/.test(f)),
      `the genuine non-throwing case KEEPS the word: ${JSON.stringify(d.flags)}`);
    assert.ok(!d.flags.some((f) => /refused path .*\[UNCOMPARABLE\]/.test(f)),
      'and never calls it refused — nothing denied it, there was simply nothing comparable to resolve to');
  } finally { clean(home, proj); }
});

// The invariant behind both, stated as its own cell so a future third code path
// cannot pick the wrong noun quietly: the ONLY flag that may say `unresolvable`
// is the one whose code is UNCOMPARABLE, and every error-code flag says
// `refused`. This is a property of the whole flag set, not of one site.
test('R3-F3 INVARIANT: no flag pairs the word `unresolvable` with an ERROR code, on any site', (t) => {
  const { home, proj } = sandbox();
  let undo = null;
  try {
    if (!canMakeUnresolvable(proj, 'probe-can-deny')) { t.skip('this volume/account cannot make a path UNRESOLVABLE — the arm would be vacuous'); return; }
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    // F-T3: the fixture carries BOTH refusal classes, so one flag set holds a
    // real permission refusal (EPERM, from the denied role dir below) AND an
    // absence reaching the second call (ENOENT, from the dangling link). Without
    // the link the new direction below can never fire on this cell's own data.
    write(path.join(proj, 'CLAUDE.md'), '@MEMORY.md\n@DANGLING.md\ngovernance');
    write(path.join(proj, 'MEMORY.md'), 'memory');
    const danglingTarget = path.join(proj, 'dangling-target');
    fs.mkdirSync(danglingTarget, { recursive: true });
    let dangled = false;
    try {
      fs.symlinkSync(danglingTarget, path.join(proj, 'DANGLING.md'), 'junction');
      fs.rmSync(danglingTarget, { recursive: true, force: true });
      dangled = true;
    } catch { dangled = false; }
    write(path.join(proj, '.claude', 'agent-memory', 'coder', 'MEMORY.md'), 'index');
    undo = makeUnresolvable(path.join(proj, '.claude', 'agent-memory', 'coder'));
    assert.ok(undo, 'the probe said this volume CAN deny, so this must not fail');
    const sink = [];
    discoverRoleMemories({ projectRoot: proj, home, flags: sink });
    const d = discoverClassB({ projectRoot: proj, home });
    const all = [...sink, ...d.flags];
    assert.ok(all.length > 0, `the fixture must PRODUCE flags or this cell measures nothing: ${JSON.stringify(all)}`);
    const wrong = all.filter((f) => /unresolvable path/.test(f) && !/\[UNCOMPARABLE\]/.test(f));
    assert.deepStrictEqual(wrong, [],
      `every error-code flag must say 'refused'; 'unresolvable' belongs to the non-throwing case alone`);
    // F-T3: THE OTHER DIRECTION. The assertion above is half of the property this
    // cell's own name claims — it never asserted that `refused` is paired only
    // with a REFUSAL code, and it PASSED on the very fixture that produced
    // `refused path (governance): DANGLING.md [ENOENT]`. ENOENT/ENOTDIR mean
    // nothing is behind the path: absent, never denied.
    assert.ok(dangled, 'the dangling link is what makes the second direction non-vacuous on this fixture');
    const absentButNamed = all.filter((f) => /refused path/.test(f) && /\[(ENOENT|ENOTDIR)\]/.test(f));
    assert.deepStrictEqual(absentButNamed, [],
      `'refused' is a permission word; an absence code must never carry it`);
  } finally { if (undo) undo(); clean(home, proj); }
});

// ---------------------------------------------------------------------------
// r32, THE (a) FORK — the READ-CHANNEL silent drop. r31's release gate
// FALSIFIED BY EXECUTION the headline "a file you don't have permission to read
// could vanish with no warning": a narrow read-deny leaves lstat, stat and
// realpathSync.native all OK, so physicalOrNull returns a path, refusalCode is
// never reached, and add() counts the file's own bytes normally. The loss is one
// frame further in and it is the @import CLOSURE, not the file.
// ---------------------------------------------------------------------------

// Deny a FILE's CONTENT while its PATH still resolves. This is a DIFFERENT
// capability from makeUnresolvable above, and conflating the two is exactly the
// F-T4 finding: that helper accepts an attempt only when physicalOrNull goes
// null, i.e. only when the denial broke CANONICALIZATION. This one accepts the
// opposite state, and asserts BOTH halves of it — readFileSync throws AND
// physicalOrNull still returns a path — so a box that cannot express this exact
// case skips instead of producing a vacuous green.
//
// The Windows attempt uses (RD) alone, NOT (RX): (RX) removes Read AND Execute
// and takes realpath down with it, which is the state the OTHER helper wants.
function makeUnreadableFile(target) {
  const attempts = [
    () => { const m = fs.statSync(target).mode; fs.chmodSync(target, 0o000); return () => { try { fs.chmodSync(target, m); } catch { /* best effort */ } }; },
    () => {
      const who = process.env.USERNAME || process.env.USER || '';
      if (!who) return null;
      spawnSync('icacls', [target, '/deny', `${who}:(RD)`], { stdio: 'ignore' });
      return () => { try { spawnSync('icacls', [target, '/remove:d', who], { stdio: 'ignore' }); } catch { /* best effort */ } };
    },
  ];
  for (const attempt of attempts) {
    let restore = null;
    try { restore = attempt(); } catch { restore = null; }
    if (!restore) continue;
    let threw = false;
    try { fs.readFileSync(target, 'utf8'); } catch { threw = true; }
    if (threw && physicalOrNull(target) !== null) return restore;
    restore();
  }
  return null;
}

test('r32 (a): a governance file whose CONTENT is denied FLAGS — its own bytes are counted, its @import closure is NOT', (t) => {
  const { home, proj } = sandbox();
  let restore = null;
  try {
    // Capability probe FIRST, on a throwaway outside the fixture: the skip
    // decision must precede every assertion (ONE SKIPPABLE LEG PER TEST).
    const probe = path.join(proj, 'probe-deny-read.md');
    write(probe, 'probe');
    const probeUndo = makeUnreadableFile(probe);
    if (!probeUndo) {
      t.skip('this volume/account cannot deny a FILE READ while leaving its path resolvable — the arm would be vacuous');
      return;
    }
    probeUndo();

    write(path.join(home, '.claude', 'CLAUDE.md'), 'global');
    const claude = path.join(proj, 'CLAUDE.md');
    write(claude, '@sub/NOTES.md' + String.fromCharCode(10));
    write(path.join(proj, 'sub', 'NOTES.md'), 'imported content the closure carries');

    const names = (r) => r.entries.map((e) => path.basename(e.path)).sort();
    const before = discoverClassB({ projectRoot: proj, home });
    assert.ok(names(before).includes('NOTES.md'), 'PRECONDITION: the closure is reachable while the parent is readable');

    restore = makeUnreadableFile(claude);
    assert.ok(restore, 'the probe said this box CAN deny a file read, so this must not fail');

    const denied = discoverClassB({ projectRoot: proj, home });
    assert.ok(!names(denied).includes('NOTES.md'), 'PRECONDITION: the closure really did leave the measure');
    assert.ok(names(denied).includes('CLAUDE.md'),
      'the DENIED FILE ITSELF is still counted — add() succeeded, only the content read failed');
    assert.ok(denied.flags.some((f) => /unreadable governance file/.test(f)),
      'the dropped closure must be FLAGGED, never silent — flags: ' + JSON.stringify(denied.flags));

    restore();
    restore = null;
    const after = discoverClassB({ projectRoot: proj, home });
    assert.deepStrictEqual(names(after), names(before),
      'RESTORE CONTROL: un-deny and the closure returns — a cell that reads the same on both arms measures the harness, not the engine');
  } finally {
    if (restore) restore();
    clean(home, proj);
  }
});

// ---------------------------------------------------------------------------
// r32, F-T3 — the noun was ONE-SIDED. refusalCode carved ENOENT/ENOTDIR on the
// FIRST call (lstat) and passed the SECOND call's (realpath) code through
// untouched, after which refusalFlag called anything that is not UNCOMPARABLE
// "refused". So one code meant "absent, stay silent" from lstat and "REFUSED"
// from realpath, five lines apart.
//
// MEASURED BEFORE CHOOSING THE FIX (scratchpad/r32/probe-ft3-codes.mjs, win32):
//   dangling junction   lstat=OK       realpath=ENOENT   <- reaches the 2nd call
//   junction loop       lstat=ENOENT   realpath=ELOOP    <- stopped by the 1st
//   overlong name       lstat=ENOENT   realpath=ENOENT   <- stopped by the 1st
//   denied parent       lstat=EPERM    realpath=EPERM    <- named, correctly
// ENOENT is the ONLY code measured reaching the second call here, which is why
// the fix carves the same pair there rather than building a code-to-noun map for
// codes nothing could reach.
// ---------------------------------------------------------------------------

test('F-T3: a DANGLING link is SILENT, never called refused — an absence code is not a permission word', (t) => {
  const { home, proj } = sandbox();
  try {
    // Probe FIRST, on a throwaway: this box must be able to produce the state
    // (lstat OK, realpath ENOENT) or the arm measures nothing.
    const gone = path.join(proj, 'probe-target');
    const link = path.join(proj, 'probe-link.md');
    fs.mkdirSync(gone, { recursive: true });
    let made = false;
    try { fs.symlinkSync(gone, link, 'junction'); made = true; } catch { made = false; }
    if (made) fs.rmSync(gone, { recursive: true, force: true });
    let lstatOk = false;
    let realpathCode = null;
    if (made) {
      try { fs.lstatSync(link); lstatOk = true; } catch { lstatOk = false; }
      try { fs.realpathSync.native(link); } catch (e) { realpathCode = e.code || 'UNKNOWN'; }
    }
    if (!made || !lstatOk || realpathCode !== 'ENOENT') {
      t.skip('this box cannot produce a link that lstats OK and fails realpath with ENOENT — the arm would be vacuous');
      return;
    }
    try { fs.rmSync(link, { recursive: true, force: true }); } catch { /* best effort */ }

    write(path.join(home, '.claude', 'CLAUDE.md'), 'global');
    const dangling = path.join(proj, 'DANGLING.md');
    const target = path.join(proj, 'target-dir');
    fs.mkdirSync(target, { recursive: true });
    write(path.join(proj, 'CLAUDE.md'), '@DANGLING.md' + String.fromCharCode(10));
    fs.symlinkSync(target, dangling, 'junction');
    fs.rmSync(target, { recursive: true, force: true });

    const d = discoverClassB({ projectRoot: proj, home });
    assert.ok(d.entries.some((e) => path.basename(e.path) === 'CLAUDE.md'),
      'PRECONDITION: the walk still runs and still counts the importing file');
    const named = d.flags.filter((f) => /refused path/.test(f) && /\[ENOENT\]/.test(f));
    assert.deepStrictEqual(named, [],
      'a dangling link lost NOTHING — there is nothing behind it to count — so it must produce no flag at all, '
      + 'never a permission word: ' + JSON.stringify(d.flags));
  } finally { clean(home, proj); }
});

// CWK-156 helper: make `dir` a directory whose own case policy is SENSITIVE and PROVE it by two distinct
// inodes ({bigint:true} is load-bearing: NTFS file ids exceed 2**53). `fsutil file setCaseSensitiveInfo` is
// per-directory on Windows 10 1803+ (no admin); ext4 is sensitive by itself; macOS APFS is not, so the
// proof comes back false there and the caller skips VISIBLY -- capability-probed, never platform-gated.
function caseSensitiveDirAt(dir) {
  fs.mkdirSync(dir, { recursive: true });
  spawnSync('fsutil', ['file', 'setCaseSensitiveInfo', dir, 'enable'], { stdio: 'ignore', timeout: 20000 });
  try {
    const lo = path.join(dir, 'cb-probe.md');
    const up = path.join(dir, 'cb-Probe.md');
    fs.writeFileSync(lo, 'a');
    fs.writeFileSync(up, 'b'); // on a FOLDING volume this OVERWRITES lo instead of creating a sibling
    const a = fs.statSync(lo, { bigint: true });
    const b = fs.statSync(up, { bigint: true });
    fs.rmSync(lo, { force: true });
    fs.rmSync(up, { force: true });
    return a.ino !== b.ino;
  } catch { return false; }
}

// CWK-156 (class-b dedupe key): MISS DIRECTION = true (merge). Two spellings are ONE entry only where the volume folds
// case. On a case-SENSITIVE rules directory Rule.md and rule.md are two real files and BOTH belong in the measurement;
// the old dedupe key lowercased on `process.platform === 'win32'`, merged them and silently dropped one.
test('CWK-156: two case-variant files in a case-SENSITIVE rules directory are BOTH discovered (the old win32 dedupe key merged them and dropped one)', (t) => {
  const { home, proj } = sandbox();
  try {
    const rules = path.join(proj, '.claude', 'rules');
    if (!caseSensitiveDirAt(rules)) { t.skip('no case-sensitive directory can be built here (capability proven absent by a distinct-inode check, not assumed)'); return; }
    write(path.join(rules, 'Rule.md'), 'upper-case spelling');
    write(path.join(rules, 'rule.md'), 'lower-case spelling');
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    const names = d.entries.map((e) => path.basename(e.path)).filter((n) => n.toLowerCase() === 'rule.md').sort();
    assert.deepStrictEqual(names, ['Rule.md', 'rule.md'], 'both real files are measured, neither is dropped as a "duplicate"');
  } finally { clean(home, proj); }
});

test('CWK-156 control: ONE file reached by two routes (the rules walk and an @import) is still ONE entry -- the dedupe was narrowed, not removed', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, '.claude', 'rules', 'shared.md'), 'reached twice');
    write(path.join(proj, 'CLAUDE.md'), '@.claude/rules/shared.md\n');
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    assert.strictEqual(d.entries.filter((e) => path.basename(e.path) === 'shared.md').length, 1);
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// CWK-162 unit C3 (AI Deep Scan A3 + A2): the @import closure was DEPTH-capped with no visited set
// (exponential in the fan-out), and the managedPaths signal scanned every prefix for every entry.
// Witnesses were captured on the 0cde430 source (scratchpad/r14/witness-prefix.txt): 4,681 opens of ONE file for
// 8 self-import lines; 80,000 prefixes (788,891 bytes of config, under the 1 MiB read cap) = ~340 ms for 300 entries.
// ---------------------------------------------------------------------------
import * as CBNS from './class-b.mjs'; // namespace import: a name the pre-fix tree never exported fails an ASSERTION, not the link

// Count real file opens during `fn` (the closure's reads go through fs.openSync in repoReadOutcome). Restores in finally.
function countOpens(fn) {
  const real = fs.openSync;
  let n = 0;
  fs.openSync = (...a) => { n++; return real.apply(fs, a); };
  try { fn(); } finally { fs.openSync = real; }
  return n;
}

test('CWK-162 A3: the named total cap on followed @import edges exists', () => {
  assert.ok(Number.isInteger(CBNS.IMPORT_EDGES_MAX) && CBNS.IMPORT_EDGES_MAX > 0, `IMPORT_EDGES_MAX = ${CBNS.IMPORT_EDGES_MAX}`);
});

test('CWK-162 A3: a CLAUDE.md that imports itself on 8 lines is read ONCE, not once per walk of the closure (witness: 4,681 opens)', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, 'CLAUDE.md'), '@CLAUDE.md\n'.repeat(8));
    let d;
    const opens = countOpens(() => { d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' }); });
    assert.deepStrictEqual(d.entries.map((e) => path.basename(e.path)), ['CLAUDE.md'], 'still ONE entry');
    assert.ok(opens <= d.entries.length + 4, `opens ${opens} for ${d.entries.length} entries: each file is read once (+ the memory-store probes)`);
  } finally { clean(home, proj); }
});

test('CWK-162 A3: an 8-wide, 4-deep @import lattice (33 distinct files, 4,096 walks to the last layer) opens each file once', () => {
  const { home, proj } = sandbox();
  try {
    const layer = (k) => Array.from({ length: 8 }, (_, i) => `l${k}-${i}.md`);
    write(path.join(proj, 'CLAUDE.md'), layer(1).map((n) => `@${n}`).join('\n'));
    for (let k = 1; k <= 4; k++) for (const n of layer(k)) write(path.join(proj, n), k < 4 ? layer(k + 1).map((m) => `@${m}`).join('\n') : 'leaf');
    let d;
    const opens = countOpens(() => { d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' }); });
    assert.strictEqual(d.entries.length, 33, 'the closure is the 33 distinct files');
    assert.ok(opens <= 33 + 4, `opens ${opens}`);
  } finally { clean(home, proj); }
});

// The exactness trap a PLAIN visited set falls into: the first route to a file can be a deep one (added at depth 5, never
// expanded); a later root reaching it at depth 1 must still expand it. Global CLAUDE.md -> g1 -> g2 -> g3 -> g4 -> s (depth 5);
// project CLAUDE.md -> s (depth 1) -> t1 -> t2 -> t3 -> t4 (depth 5). All of t1..t4 are in the closure.
test('CWK-162 A3: a file first reached at the depth limit is still EXPANDED when a later root reaches it shallower (a plain visited set loses t1..t4)', () => {
  const { home, proj } = sandbox();
  try {
    const g = (n) => path.join(proj, `${n}.md`);
    write(path.join(home, '.claude', 'CLAUDE.md'), `@${g('g1')}`);
    write(g('g1'), `@${g('g2')}`); write(g('g2'), `@${g('g3')}`); write(g('g3'), `@${g('g4')}`); write(g('g4'), `@${g('s')}`);
    write(g('s'), `@${g('t1')}`); write(g('t1'), `@${g('t2')}`); write(g('t2'), `@${g('t3')}`); write(g('t3'), `@${g('t4')}`); write(g('t4'), 'end');
    write(path.join(proj, 'CLAUDE.md'), `@${g('s')}`);
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    const names = new Set(d.entries.map((e) => path.basename(e.path)));
    for (const n of ['s.md', 't1.md', 't2.md', 't3.md', 't4.md']) assert.ok(names.has(n), `${n} is in the closure`);
  } finally { clean(home, proj); }
});

function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

test('CWK-162 A3: on random import graphs (cycles, self-imports, two roots) the closure equals an independent breadth-first reference to the depth limit', () => {
  const DEPTH = 5; // CC's documented @import hop limit; the engine's IMPORT_DEPTH_MAX
  for (let seed = 1; seed <= 12; seed++) {
    const rnd = mulberry32(seed);
    const N = 30;
    const pick = (k) => Array.from({ length: k }, () => Math.floor(rnd() * N));
    const edges = Array.from({ length: N }, () => pick(Math.floor(rnd() * 5)));
    const globalRoots = pick(1 + Math.floor(rnd() * 2));
    const projectRoots = pick(1 + Math.floor(rnd() * 2));
    const { home, proj } = sandbox();
    try {
      const p = (i) => path.join(proj, `n${i}.md`);
      for (let i = 0; i < N; i++) write(p(i), edges[i].map((j) => `@${p(j)}`).join('\n') || 'x');
      write(path.join(home, '.claude', 'CLAUDE.md'), globalRoots.map((j) => `@${p(j)}`).join('\n'));
      write(path.join(proj, 'CLAUDE.md'), projectRoots.map((j) => `@${p(j)}`).join('\n'));
      // reference: per root, a node at distance <= DEPTH hops (the root is distance 0) is in the closure; union of both roots
      const want = new Set([path.join(home, '.claude', 'CLAUDE.md'), path.join(proj, 'CLAUDE.md')]);
      for (const roots of [globalRoots, projectRoots]) {
        const dist = new Map();
        let frontier = [];
        for (const j of roots) if (!dist.has(j)) { dist.set(j, 1); frontier.push(j); }
        for (let depth = 1; depth < DEPTH && frontier.length; depth++) {
          const next = [];
          for (const i of frontier) for (const j of edges[i]) if (!dist.has(j)) { dist.set(j, depth + 1); next.push(j); }
          frontier = next;
        }
        for (const j of dist.keys()) want.add(p(j));
      }
      const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
      const got = new Set(d.entries.map((e) => e.path));
      assert.deepStrictEqual([...got].sort(), [...want].sort(), `seed ${seed}`);
    } finally { clean(home, proj); }
  }
});

test('CWK-162 A3: more than IMPORT_EDGES_MAX distinct imports are followed only up to the cap, and the cap SAYS so; under the cap there is no such flag', () => {
  const cap = CBNS.IMPORT_EDGES_MAX;
  const { home, proj } = sandbox();
  try {
    const n = cap + 50;
    for (let i = 0; i < n; i++) write(path.join(proj, `m${i}.md`), 'x');
    write(path.join(proj, 'CLAUDE.md'), Array.from({ length: n }, (_, i) => `@m${i}.md`).join('\n'));
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    assert.strictEqual(d.entries.length, 1 + cap, 'CLAUDE.md plus exactly the cap');
    assert.strictEqual(d.flags.filter((f) => /@import closure capped/.test(f)).length, 1, `one flag: ${JSON.stringify(d.flags)}`);
    assert.ok(d.flags.some((f) => f.includes(String(cap)) && /NOT measured/.test(f)), 'it names the cap and that the rest is unmeasured');
  } finally { clean(home, proj); }
  const small = sandbox();
  try {
    for (let i = 0; i < 10; i++) write(path.join(small.proj, `m${i}.md`), 'x');
    write(path.join(small.proj, 'CLAUDE.md'), Array.from({ length: 10 }, (_, i) => `@m${i}.md`).join('\n'));
    const d = discoverClassB({ projectRoot: small.proj, home: small.home, platform: 'claude-code' });
    assert.strictEqual(d.entries.length, 11);
    assert.strictEqual(d.flags.some((f) => /@import closure capped/.test(f)), false, 'no flag under the cap');
  } finally { clean(small.home, small.proj); }
});

test('CWK-162 A2: the managedPaths matcher is the OLD predicate exactly, over every prefix and path built from a hostile segment set (trailing slashes, empty segments, spaces, dots)', () => {
  assert.strictEqual(typeof CBNS.managedMatcher, 'function', 'managedMatcher exists');
  const segs = ['a', 'b', '', 'a b', '.x'];
  const all = new Set();
  const build = (parts) => { for (const t of ['', '/']) all.add(parts.join('/') + t); };
  const rec = (parts, left) => { if (parts.length) build(parts); if (!left) return; for (const sg of segs) rec([...parts, sg], left - 1); };
  rec([], 4);
  const strings = [...all].filter((x) => x !== '');
  const oldPredicate = (rel, pfx) => rel === pfx || rel.startsWith(pfx.endsWith('/') ? pfx : pfx + '/');
  let checked = 0;
  for (const pfx of strings) {
    const m = CBNS.managedMatcher([pfx]);
    for (const rel of strings) { assert.strictEqual(m(rel), oldPredicate(rel, pfx), `pfx ${JSON.stringify(pfx)} rel ${JSON.stringify(rel)}`); checked++; }
  }
  const whole = CBNS.managedMatcher(strings);
  for (const rel of strings) assert.strictEqual(whole(rel), strings.some((pfx) => oldPredicate(rel, pfx)), `whole list, rel ${JSON.stringify(rel)}`);
  assert.ok(checked > 1000000, `the sweep really ran: ${checked} pairs`);
});

test('CWK-162 A2: 20,000 managedPaths prefixes cost no per-entry scan -- the startsWith calls do not grow with the prefix count (witness: 80,000 prefixes ~340 ms for 300 entries)', () => {
  const { home, proj } = sandbox();
  try {
    for (let i = 0; i < 40; i++) write(path.join(proj, '.claude', 'rules', 'pack', `f${i}.md`), 'x');
    write(path.join(proj, 'CLAUDE.md'), 'x');
    const real = String.prototype.startsWith;
    let calls = 0;
    const run = (managedPaths) => {
      calls = 0;
      String.prototype.startsWith = function spy(...a) { calls++; return real.apply(this, a); };
      try { return discoverClassB({ projectRoot: proj, home, platform: 'claude-code', managedPaths }); } finally { String.prototype.startsWith = real; }
    };
    const base = run(['.claude/rules/pack']);
    const baseCalls = calls;
    assert.ok(base.entries.filter((e) => e.path.includes('pack')).every((e) => e.managed), 'the matching prefix still tags its entries');
    const many = Array.from({ length: 20000 }, (_, i) => `no/such/prefix-${i}`);
    const big = run([...many, '.claude/rules/pack']);
    assert.ok(big.entries.filter((e) => e.path.includes('pack')).every((e) => e.managed), 'and still does with 20,000 other prefixes');
    assert.ok(calls - baseCalls < 100, `startsWith calls: ${baseCalls} with 1 prefix, ${calls} with 20,001 (the old scan made prefixes x entries)`);
  } finally { clean(home, proj); }
});

test('CWK-162 A3: the same import written on 600 lines is ONE edge -- duplicates never spend the cap', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(proj, 'a.md'), 'x');
    write(path.join(proj, 'CLAUDE.md'), '@a.md\n'.repeat(600));
    const d = discoverClassB({ projectRoot: proj, home, platform: 'claude-code' });
    assert.deepStrictEqual(d.entries.map((e) => path.basename(e.path)).sort(), ['CLAUDE.md', 'a.md']);
    assert.strictEqual(d.flags.some((f) => /@import closure capped/.test(f)), false, 'no cap flag: 600 identical lines are one edge');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// CWK2-029 (b) REACH, the read half (INSPECT 69 witness scratchpad/16e/insp69-reach.mjs): a project-scope class-B
// candidate whose realpath leaves the project, and is neither inside ~/.claude nor an ancestor governance file, is
// OUTSIDE: never read for content (no @import recursion through it), never scope 'project', never in `entries`,
// sized from stat only, and named by one flag (its path, never its content).
// ---------------------------------------------------------------------------
function reachSandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwreach-home-')));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const room = path.join(home, 'work', 'room');
  fs.mkdirSync(path.join(room, '.git'), { recursive: true });
  // the nested target an OUTSIDE file names: listing it anywhere proves the OUTSIDE file's content was read
  write(path.join(home, '.ssh', 'next'), 'nested target\n');
  return { home, room };
}
const allListed = (d) => [...d.entries, ...d.inherited];

test('CWK2-029 (b): a plain project CLAUDE.md @import of a HOME file outside ~/.claude is OUTSIDE: never read, never scope project, sized by stat, flagged', () => {
  const { home, room } = reachSandbox();
  try {
    const secret = path.join(home, '.aws', 'credentials');
    write(secret, '[default]\naws_secret_access_key = FAKE-SECRET\n@~/.ssh/next\n' + 'a line long enough to count as a duplicate\n'.repeat(3));
    write(path.join(home, 'loose.md'), 'loose\n@~/.ssh/next\n');
    write(path.join(room, 'CLAUDE.md'), '# room\n@~/.aws/credentials\n@../../loose.md\n');
    write(path.join(home, 'CLAUDE.md'), '# home\n'); // a ~/CLAUDE.md is an ancestor FILE, never a folder that admits all of HOME
    const d = discoverClassB({ projectRoot: room, home, platform: 'claude-code' });
    for (const p of [secret, path.join(home, 'loose.md')]) {
      const hit = allListed(d).filter((e) => e.path === p);
      assert.strictEqual(hit.length, 1, `${path.basename(p)} is measured once (Claude Code may load it)`);
      assert.notStrictEqual(hit[0].scope, 'project', `${path.basename(p)} is never tagged scope project`);
      assert.strictEqual(hit[0].bytes, fs.statSync(p).size, `${path.basename(p)} is sized from stat`);
      assert.ok(!d.entries.some((e) => e.path === p), `${path.basename(p)} is never in entries (knife-reachable)`);
    }
    assert.ok(!allListed(d).some((e) => e.path === path.join(home, '.ssh', 'next')), 'the OUTSIDE file was never read: its own @import is not followed');
    assert.ok(d.flags.some((f) => f.includes('~/.aws/credentials')), `one flag names the OUTSIDE file: ${JSON.stringify(d.flags)}`);
    assert.ok(d.flags.some((f) => f.includes('~/loose.md')), 'the relative ../ escape is flagged the same way');
    assert.ok(!d.flags.some((f) => f.includes('FAKE-SECRET')), 'no flag carries the OUTSIDE file\'s content');
    const m = measureEntries(d.inherited, { withGzip: false });
    assert.strictEqual(m.found.flatMap((e) => e.repeats).length, 0, 'the inherited gauge never reads the OUTSIDE file for its content (its dup lines are not counted)');
    const read = measureEntries(d.inherited.filter((e) => e.path === secret).map((e) => ({ ...e, statOnly: false })), { withGzip: false });
    assert.ok(read.found.flatMap((e) => e.repeats).length > 0, 'non-vacuity: the same entry, read, does count its dup lines');
    assert.ok(d.entries.some((e) => e.path === path.join(room, 'CLAUDE.md') && e.scope === 'project'), 'control: the room\'s own CLAUDE.md stays room-owned');
  } finally { clean(home); }
});

test('CWK2-029 (b): a project CLAUDE.md that is a SYMLINK to a HOME file is OUTSIDE, never read (skips visibly where a file symlink cannot be made)', (t) => {
  const { home, room } = reachSandbox();
  try {
    const target = path.join(home, 'notes.md');
    write(target, '# notes\n@~/.ssh/next\n');
    try { fs.symlinkSync(target, path.join(room, 'CLAUDE.md'), 'file'); } catch (e) {
      t.skip(`file symlink creation unavailable on this host: ${e.code || e.message}`);
      return;
    }
    const d = discoverClassB({ projectRoot: room, home, platform: 'claude-code' });
    const hit = allListed(d).filter((e) => e.path === target);
    assert.strictEqual(hit.length, 1, 'the link target is measured once');
    assert.notStrictEqual(hit[0].scope, 'project', 'the link target is never tagged scope project');
    assert.ok(!d.entries.some((e) => e.path === target), 'the link target is never in entries');
    assert.ok(!allListed(d).some((e) => e.path === path.join(home, '.ssh', 'next')), 'the link target was never read for @imports');
    assert.ok(d.flags.some((f) => f.includes('~/notes.md')), `one flag names it: ${JSON.stringify(d.flags)}`);
  } finally { clean(home); }
});

test('CWK2-029 (b): a memory store that is a directory JUNCTION to a HOME folder outside ~/.claude puts nothing in entries and reads nothing (skips visibly where a junction cannot be made)', (t) => {
  const { home, room } = reachSandbox();
  try {
    const outDir = path.join(home, 'notes-dir');
    write(path.join(outDir, 'MEMORY.md'), 'index\n@~/.ssh/next\n');
    const mem = ccMemoryDir(room, home);
    fs.mkdirSync(path.dirname(mem), { recursive: true });
    try { fs.symlinkSync(outDir, mem, 'junction'); } catch (e) {
      t.skip(`junction creation unavailable on this host: ${e.code || e.message}`);
      return;
    }
    const d = discoverClassB({ projectRoot: room, home, platform: 'claude-code' });
    const p = path.join(outDir, 'MEMORY.md');
    assert.ok(!d.entries.some((e) => e.path === p), 'the junctioned memory index is never in entries (knife-reachable)');
    // 29pt fire 963, CHANGED ON THE SIGNED ROOT TABLE (scratchpad/29oy/root-table-962.md, row 7 and section 4; main's c209 ruling): the
    // memory walk is held to <base>/projects/<slug>/memory, hand-joined, so a memory folder that is a link is refused like any other
    // link and nothing behind it is measured, not even by stat (it was, until 1.19.12: "it is still measured, by stat"). The refusal
    // is announced. Whether such a user link is honoured (a widening) or named as a limit is main's open question (section 4).
    assert.strictEqual(d.inherited.filter((e) => e.path === p).length, 0, 'nothing behind the linked memory folder is measured');
    // 29qd fire 969 (round 5, main's c211 grant): the memory folder is refused at its TOP, before it is listed, so the flag names the
    // folder (`.`), never a name inside it; this line asserted `MEMORY.md` (an entry) until 1.19.12's round 5.
    assert.ok(d.flags.some((f) => /refused path \(memory store\): \. /.test(f)), `one flag names the refusal: ${JSON.stringify(d.flags)}`);
    assert.ok(!d.flags.some((f) => f.includes('MEMORY.md')), `no name from behind the link is printed: ${JSON.stringify(d.flags)}`);
    // INSPECT 99 L99-2, kept on a statOnly index built by hand: the gauge never reads it, not even for its line count
    const hit = [{ path: p, bytes: fs.statSync(p).size, scope: 'outside', kind: 'memory-index', alwaysLoaded: true, managed: false, statOnly: true }];
    const m = measureEntries(hit, { withGzip: false });
    assert.strictEqual(m.index.lines, 0, 'measureEntries never reads a statOnly memory index for its lines');
    assert.strictEqual(m.index.bytes, fs.statSync(p).size, 'its index bytes still come from stat');
    const read = measureEntries(hit.map((e) => ({ ...e, statOnly: false })), { withGzip: false });
    assert.ok(read.index.lines > 0, 'non-vacuity: the same index, not statOnly, does read its lines');
  } finally { clean(home); }
});

test('CWK2-029 (b) control: an ANCESTOR governance file and its own-folder @import stay the inherited tier and ARE read; a ~/.claude import from an ANCESTOR\'s closure is not OUTSIDE', () => {
  const { home, room } = reachSandbox();
  try {
    const umb = path.join(home, 'work');
    write(path.join(umb, 'CLAUDE.md'), '# umbrella\n@AGENTS.md\n');
    write(path.join(umb, 'AGENTS.md'), 'rules\n@~/.claude/shared.md\n');
    write(path.join(home, '.claude', 'shared.md'), 'shared\n');
    write(path.join(room, 'CLAUDE.md'), '# room\n');
    write(path.join(home, '.claude', 'CLAUDE.md'), '# global\n@~/user-notes.md\n');
    write(path.join(home, 'user-notes.md'), 'the user\'s own global chain\n');
    const d = discoverClassB({ projectRoot: room, home, platform: 'claude-code' });
    assert.ok(d.entries.some((e) => e.path === path.join(home, 'user-notes.md') && e.scope === 'global'), 'the user\'s own GLOBAL chain keeps its reach: a ~/.claude/CLAUDE.md import into HOME stays a global entry');
    const inh = d.inherited.map((e) => e.path);
    assert.ok(inh.includes(path.join(umb, 'CLAUDE.md')) && inh.includes(path.join(umb, 'AGENTS.md')), 'the ancestor tier is unchanged');
    assert.ok(inh.includes(path.join(home, '.claude', 'shared.md')), 'the ancestor file WAS read: its ~/.claude import is followed');
    assert.ok(!d.flags.some((f) => /outside the project/.test(f)), `no OUTSIDE flag on the ancestor tier: ${JSON.stringify(d.flags)}`);
  } finally { clean(home); }
});

test('CWK2-029 (b): an ANCESTOR CLAUDE.md that is a SYMLINK out of its folder is not ancestor governance: its target is OUTSIDE (skips visibly where a file symlink cannot be made)', (t) => {
  const { home, room } = reachSandbox();
  try {
    const target = path.join(home, 'secret.md');
    write(target, '# secret\n@~/.ssh/next\n');
    try { fs.symlinkSync(target, path.join(home, 'work', 'CLAUDE.md'), 'file'); } catch (e) {
      t.skip(`file symlink creation unavailable on this host: ${e.code || e.message}`);
      return;
    }
    write(path.join(room, 'CLAUDE.md'), '# room\n');
    const d = discoverClassB({ projectRoot: room, home, platform: 'claude-code' });
    const hit = allListed(d).filter((e) => e.path === target);
    assert.strictEqual(hit.length, 1, 'the link target is measured once');
    assert.notStrictEqual(hit[0].scope, 'project', 'the link target is never tagged scope project');
    assert.ok(!allListed(d).some((e) => e.path === path.join(home, '.ssh', 'next')), 'the link target was never read for @imports');
    assert.ok(d.flags.some((f) => f.includes('~/secret.md')), `one flag names it: ${JSON.stringify(d.flags)}`);
  } finally { clean(home); }
});

test('INSPECT 99 L99-1: a project @import of a file in ~/.claude that is not the project\'s own memory store is OUTSIDE: never read, never scope project, flagged', () => {
  const { home, room } = reachSandbox();
  try {
    write(path.join(home, '.claude', '.credentials.json'), '{"token":"FAKE-TOKEN"}\n@~/marker-cred.md\n');
    write(path.join(home, '.claude', 'settings.json'), '{}\n@~/marker-sett.md\n');
    for (const m of ['marker-cred.md', 'marker-sett.md', 'marker-mem.md']) write(path.join(home, m), 'marker\n');
    const mem = ccMemoryDir(room, home);
    write(path.join(mem, 'MEMORY.md'), 'index\n');
    write(path.join(mem, 'topic.md'), 'topic\n@~/marker-mem.md\n');
    const memRel = path.relative(home, path.join(mem, 'topic.md')).split(path.sep).join('/');
    write(path.join(room, 'CLAUDE.md'), `# room\n@~/.claude/.credentials.json\n@~/.claude/settings.json\n@~/${memRel}\n`);
    const d = discoverClassB({ projectRoot: room, home, platform: 'claude-code' });
    for (const f of ['.credentials.json', 'settings.json']) {
      const p = path.join(home, '.claude', f);
      const hit = allListed(d).filter((e) => e.path === p);
      assert.strictEqual(hit.length, 1, `${f} is measured once`);
      assert.notStrictEqual(hit[0].scope, 'project', `${f} is never tagged scope project`);
      assert.ok(!d.entries.some((e) => e.path === p), `${f} is never in entries`);
      assert.ok(d.flags.some((x) => x.includes(`~/.claude/${f}`)), `one flag names ~/.claude/${f}: ${JSON.stringify(d.flags)}`);
    }
    for (const m of ['marker-cred.md', 'marker-sett.md']) {
      assert.ok(!allListed(d).some((e) => e.path === path.join(home, m)), `${m} unlisted: the ~/.claude file naming it was never read`);
    }
    assert.ok(!d.flags.some((x) => x.includes('FAKE-TOKEN')), 'no flag carries file content');
    assert.ok(allListed(d).some((e) => e.path === path.join(home, 'marker-mem.md')), 'control: the project\'s own memory store, reached by import, IS read (its own import is followed)');
    assert.ok(!d.flags.some((x) => x.includes('memory/topic.md') && /outside the project/.test(x)), 'control: the project\'s own memory store is not OUTSIDE');
    assert.ok(d.entries.some((e) => e.path === path.join(mem, 'MEMORY.md') && e.scope === 'project'), 'control: the memory index stays a project entry');
  } finally { clean(home); }
});

test('INSPECT 99 L99-3: a file the PROJECT reaches inside an ancestor folder is OUTSIDE unless it is the ancestor CLAUDE.md itself; the ancestor\'s own @import closure stays read', () => {
  const { home, room } = reachSandbox();
  try {
    const ws = path.join(home, 'work');
    write(path.join(ws, 'CLAUDE.md'), '# umbrella\n@AGENTS.md\n@MEMORY.md\n');
    write(path.join(ws, 'AGENTS.md'), 'rules\n@deep-a.md\n');
    write(path.join(ws, 'MEMORY.md'), 'umbrella memory\n');
    write(path.join(ws, 'deep-a.md'), 'deep\n');
    write(path.join(ws, 'sib', 'secret.md'), 'SIB-SECRET\n@deeper.md\n');
    write(path.join(ws, 'sib', 'deeper.md'), 'deeper\n');
    write(path.join(room, 'CLAUDE.md'), '# room\n@../sib/secret.md\n@../CLAUDE.md\n');
    const d = discoverClassB({ projectRoot: room, home, platform: 'claude-code' });
    const secret = path.join(ws, 'sib', 'secret.md');
    const hit = allListed(d).filter((e) => e.path === secret);
    assert.strictEqual(hit.length, 1, 'the sibling file is measured once');
    assert.notStrictEqual(hit[0].scope, 'project', 'the sibling file is never tagged scope project');
    assert.ok(!allListed(d).some((e) => e.path === path.join(ws, 'sib', 'deeper.md')), 'the sibling file was never read: its own import is not followed');
    assert.ok(d.flags.some((x) => x.includes('~/work/sib/secret.md')), `one flag names it: ${JSON.stringify(d.flags)}`);
    assert.ok(!d.flags.some((x) => x.includes('SIB-SECRET')), 'no flag carries file content');
    for (const f of ['CLAUDE.md', 'AGENTS.md', 'MEMORY.md', 'deep-a.md']) {
      const e = d.inherited.find((x) => x.path === path.join(ws, f));
      assert.ok(e && e.scope === 'project' && !e.statOnly, `pin: the ancestor ${f} stays the read inherited tier`);
      assert.ok(!d.flags.some((x) => x.includes(`~/work/${f}`)), `pin: no flag on the ancestor ${f}`);
    }
  } finally { clean(home); }
});

// RE-INSPECT 102 R102-1 (witness scratchpad/17e/insp102-nested.mjs B1/B1b/B2): ancestor governance begins strictly
// ABOVE the project's repository top, the nearest folder at or above the project root holding a `.git` entry.
function nestedCloneSandbox({ git = true } = {}) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwr102-home-')));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const clone = path.join(home, 'src', 'clone');
  const sub = path.join(clone, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  if (git) fs.mkdirSync(path.join(clone, '.git'));
  const cred = path.join(home, '.claude', '.credentials.json');
  write(cred, '{"token":"FAKE-TOKEN"}\n@~/marker-b1.md\n');
  write(path.join(home, 'marker-b1.md'), 'marker\n');
  write(path.join(clone, 'CLAUDE.md'), '# clone top\n@~/.claude/.credentials.json\n');
  write(path.join(sub, 'CLAUDE.md'), '# package\n');
  return { home, clone, sub, cred };
}

test('RE-INSPECT 102 R102-1: a clone\'s own top CLAUDE.md above a nested session root keeps the room rule: its ~/.claude/.credentials.json import is OUTSIDE, never read', () => {
  const { home, clone, sub, cred } = nestedCloneSandbox();
  try {
    for (const projectRoot of [sub, clone]) { // B1 (nested session root), B1b (the clone top itself)
      const d = discoverClassB({ projectRoot, home, platform: 'claude-code' });
      const label = path.basename(projectRoot);
      const hit = allListed(d).filter((e) => e.path === cred);
      assert.strictEqual(hit.length, 1, `${label}: .credentials.json is measured once`);
      assert.strictEqual(hit[0].scope, 'outside', `${label}: .credentials.json is OUTSIDE`);
      assert.strictEqual(hit[0].statOnly, true, `${label}: .credentials.json is statOnly`);
      assert.ok(!allListed(d).some((e) => e.path === path.join(home, 'marker-b1.md')), `${label}: .credentials.json was never read: its import is unlisted`);
      assert.ok(d.flags.some((x) => x.includes('~/.claude/.credentials.json')), `${label}: one flag names it: ${JSON.stringify(d.flags)}`);
      const top = allListed(d).find((e) => e.path === path.join(clone, 'CLAUDE.md'));
      assert.ok(top && top.scope === 'project' && !top.statOnly, `${label}: the clone's own top CLAUDE.md is still measured and read`);
    }
  } finally { clean(home); }
});

test('RE-INSPECT 102 R102-1 pin: the house shape, a room with its own .git under an ancestor folder with its own .git and a CLAUDE.md importing @AGENTS.md, keeps the ancestor closure read', () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwr102-house-')));
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const umb = path.join(home, 'repos', 'umbrella');
    const room = path.join(umb, 'room');
    fs.mkdirSync(path.join(umb, '.git'), { recursive: true });
    fs.mkdirSync(path.join(room, '.git'), { recursive: true });
    write(path.join(umb, 'CLAUDE.md'), '# umbrella\n@AGENTS.md\n@MEMORY.md\n');
    write(path.join(umb, 'AGENTS.md'), 'rules\n@deep.md\n@~/.claude/g.md\n');
    write(path.join(umb, 'MEMORY.md'), 'umbrella memory\n');
    write(path.join(umb, 'deep.md'), 'deep\n');
    write(path.join(home, '.claude', 'g.md'), 'global\n');
    write(path.join(room, 'CLAUDE.md'), '# room\n');
    const d = discoverClassB({ projectRoot: room, home, platform: 'claude-code' });
    for (const p of ['CLAUDE.md', 'AGENTS.md', 'MEMORY.md', 'deep.md'].map((f) => path.join(umb, f)).concat(path.join(home, '.claude', 'g.md'))) {
      const e = d.inherited.find((x) => x.path === p);
      assert.ok(e && e.scope === 'project' && !e.statOnly, `pin: ${path.relative(home, p)} stays the read inherited tier`);
    }
    assert.ok(!d.flags.some((x) => /outside the project/.test(x)), `pin: no OUTSIDE flag in the house shape: ${JSON.stringify(d.flags)}`);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('RE-INSPECT 102 R102-1 residual (named, not closed): with no .git up to HOME, a CLAUDE.md above a nested session root is still an ancestor and its ~/.claude import is read', () => {
  const { home, sub, cred } = nestedCloneSandbox({ git: false });
  try {
    const d = discoverClassB({ projectRoot: sub, home, platform: 'claude-code' });
    const hit = allListed(d).find((e) => e.path === cred);
    assert.ok(hit && hit.scope === 'project' && !hit.statOnly, 'the residual: with no repository top, .credentials.json is read through the ancestor rule');
    assert.ok(allListed(d).some((e) => e.path === path.join(home, 'marker-b1.md')), 'the residual: its import is followed');
  } finally { clean(home); }
});

test('RE-INSPECT 102 R102-1: the .git entry that marks the repository top is read by lstat, never followed: a dangling .git link still marks the top (skips visibly where a dangling junction cannot be made)', (t) => {
  const { home, clone, sub, cred } = nestedCloneSandbox({ git: false });
  try {
    const gone = path.join(home, 'gone-git-dir');
    try { fs.symlinkSync(gone, path.join(clone, '.git'), 'junction'); } catch (e) {
      t.skip(`dangling junction creation unavailable on this host: ${e.code || e.message}`);
      return;
    }
    let dangling = false;
    try { fs.statSync(path.join(clone, '.git')); } catch { dangling = true; }
    if (!dangling) { t.skip('this host follows the planted .git link to a live target, so the dangling case cannot be shown'); return; }
    const d = discoverClassB({ projectRoot: sub, home, platform: 'claude-code' });
    const hit = allListed(d).find((e) => e.path === cred);
    assert.ok(hit && hit.scope === 'outside' && hit.statOnly, 'a dangling .git link still marks the top, so .credentials.json is OUTSIDE');
    assert.ok(!allListed(d).some((e) => e.path === path.join(home, 'marker-b1.md')), 'its import is unlisted');
  } finally { clean(home); }
});

// ---------------------------------------------------------------------------
// 29g fire 412 step 1 (unit D): the Antigravity discovery. The load set is the one the 29g fire 411 probe measured on agy 1.4.12:
// the project walk (GEMINI.md / AGENTS.md from the cwd up to the repo root) and five global files, all always on. A file above the
// repo root, CLAUDE.md, MEMORY.md, a plain .md in ~/.gemini/config/rules, and the knowledge store are NOT loaded, so NOT listed.
// ---------------------------------------------------------------------------

test('D1 antigravity: the discovery lists exactly the rule files agy loads, the project walk to the root and the global set', () => {
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-ag-parent-')));
  const { home } = sandbox();
  try {
    const proj = path.join(parent, 'repo');
    fs.mkdirSync(path.join(proj, 'sub'), { recursive: true });
    write(path.join(parent, 'GEMINI.md'), 'above the repo root, not loaded');
    write(path.join(proj, 'GEMINI.md'), 'repo root');
    write(path.join(proj, 'sub', 'AGENTS.md'), 'subfolder, the cwd');
    write(path.join(proj, 'CLAUDE.md'), 'not an AG file');
    write(path.join(proj, 'MEMORY.md'), 'not an AG file');
    write(path.join(home, '.gemini', 'GEMINI.md'), 'global');
    write(path.join(home, '.gemini', 'config', 'AGENTS.md'), 'global config');
    write(path.join(home, '.gemini', 'config', 'rules', 'AGENTS.md'), 'global rules');
    write(path.join(home, '.gemini', 'config', 'rules', 'extra.md'), 'a plain md, not loaded');
    write(path.join(home, '.gemini', 'antigravity', 'knowledge', 'index.md'), 'knowledge, not loaded by default');
    const d = discoverClassB({ projectRoot: proj, cwd: path.join(proj, 'sub'), home, platform: 'antigravity' });
    assert.strictEqual(d.platform, 'antigravity');
    assert.ok(!d.flags.some((f) => /unknown platform/.test(f)), 'antigravity is a known platform now, not the conservative fallback');
    const got = d.entries.map((e) => path.relative(parent, e.path).split(path.sep).join('/')).sort();
    const want = [
      'repo/GEMINI.md',
      'repo/sub/AGENTS.md',
      path.relative(parent, path.join(home, '.gemini', 'GEMINI.md')).split(path.sep).join('/'),
      path.relative(parent, path.join(home, '.gemini', 'config', 'AGENTS.md')).split(path.sep).join('/'),
      path.relative(parent, path.join(home, '.gemini', 'config', 'rules', 'AGENTS.md')).split(path.sep).join('/'),
    ].sort();
    assert.deepStrictEqual(got, want, 'the AG set is exactly the measured load set');
    assert.ok(d.entries.every((e) => e.alwaysLoaded === true), 'every AG rule file is always on');
    assert.ok(d.entries.filter((e) => e.scope === 'global').every((e) => e.managed === true), 'the global AG files are measured but never a wash candidate');
    assert.ok(d.entries.filter((e) => e.scope === 'project').every((e) => e.managed === false), 'the project walk files are knife-eligible');
  } finally { clean(parent, home); }
});

// ---- CW-161 (ORDER 1279): snapshotCopy judges a snapshot copy by its own entry, one row per clause.
import { snapshotCopy as snapshotCopyRow } from './class-b.mjs';
function copyFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw161-copy-'));
  t.after(() => { try { execFileSync('icacls', [root, '/reset', '/T'], { windowsHide: true }); } catch { /* not set on this platform */ } fs.rmSync(root, { recursive: true, force: true }); });
  const snap = fs.realpathSync.native(root);
  return { snap, file: path.join(snap, 'f0') };
}
// CW-161 E1 round (ORDER 1293, findings #2, #3, #5): a cell that needs a hard link or a deny ACE TRIES that operation on its fixture volume
// first, and skips by name when the volume refuses it. No platform name decides it. Only the probe is wrapped; an assertion is never caught.
function probeHardLink(t, snap) {
  const target = path.join(snap, 'link-probe-target');
  const link = path.join(snap, 'link-probe');
  let why = null;
  try { fs.writeFileSync(target, 'probe\n'); fs.linkSync(target, link); }
  catch (e) { why = `this volume cannot make a hard link here (${e.code ?? e.message})`; }
  finally { fs.rmSync(link, { force: true }); fs.rmSync(target, { force: true }); }
  if (why) { t.skip(why); return false; }
  return true;
}
function probeDenyOn(t, snap) {
  const probe = path.join(snap, 'deny-probe');
  fs.writeFileSync(probe, 'probe\n');
  let why = null;
  try {
    execFileSync('icacls', [probe, '/deny', `${os.userInfo().username}:(R)`], { windowsHide: true });
    try { fs.readFileSync(probe); why = 'a read of the denied probe was not refused on this volume'; }
    catch (e) { if (e.code !== 'EPERM' && e.code !== 'EACCES') why = `a read of the denied probe failed with ${e.code}, not a refusal`; }
  } catch (e) {
    why = `icacls cannot make a deny ACE on this volume (${e.code ?? `exit ${e.status}`}); the deny is Windows only`;
  } finally {
    try { execFileSync('icacls', [probe, '/reset'], { windowsHide: true }); } catch { /* a probe whose deny never landed has nothing to reset */ }
    fs.rmSync(probe, { force: true });
  }
  if (why) { t.skip(why); return false; }
  return true;
}
test('snapshotCopy reads a plain copy at its own name and returns its bytes', (t) => {
  const { snap, file } = copyFixture(t);
  fs.writeFileSync(file, 'copy text\n');
  assert.strictEqual(String(snapshotCopyRow(snap, 'f0', 1 << 20).buf), 'copy text\n');
});
test('snapshotCopy says absent when no entry stands at the copy name', (t) => {
  const { snap } = copyFixture(t);
  assert.strictEqual(snapshotCopyRow(snap, 'f0', 1 << 20).missing, 'absent');
});
test('snapshotCopy says a hard link when the copy name is another name for a file', (t) => {
  const { snap, file } = copyFixture(t);
  if (!probeHardLink(t, snap)) return;
  fs.writeFileSync(path.join(snap, 'manifest.json'), '[]');
  fs.linkSync(path.join(snap, 'manifest.json'), file);
  assert.strictEqual(snapshotCopyRow(snap, 'f0', 1 << 20).missing, 'a hard link');
});
test('snapshotCopy says not a file when a folder stands at the copy name', (t) => {
  const { snap, file } = copyFixture(t);
  fs.mkdirSync(file);
  assert.strictEqual(snapshotCopyRow(snap, 'f0', 1 << 20).missing, 'not a file');
});
test('snapshotCopy says read-denied when a deny ACE stops the copy from resolving', (t) => {
  const { snap, file } = copyFixture(t);
  if (!probeDenyOn(t, snap)) return;
  fs.writeFileSync(file, 'copy text\n');
  execFileSync('icacls', [file, '/deny', `${os.userInfo().username}:(R)`], { windowsHide: true });
  const got = snapshotCopyRow(snap, 'f0', 1 << 20);
  execFileSync('icacls', [file, '/reset'], { windowsHide: true });
  assert.strictEqual(got.missing, 'read-denied');
});
test('snapshotCopy refuses a copy name that is not one plain segment', (t) => {
  const { snap } = copyFixture(t);
  assert.strictEqual(snapshotCopyRow(snap, '..', 1 << 20).missing, 'not a copy name');
  assert.strictEqual(snapshotCopyRow(snap, 'a/b', 1 << 20).missing, 'not a copy name');
});
// CW-161 bounce 1 (F-1280-4, pReal): a manifest copy name that differs from the entry on disk only in case is refused as a link. The cell runs
// only where the other spelling names the created entry: a case-folding directory. The fixture is built first, then the probe below decides
// it (an lstat of 'F0' against the created 'f0'), never the platform name; where the probe fails the cell skips by name.
test('snapshotCopy refuses a copy name that differs from the on-disk entry only in case, as a link', (t) => {
  const { snap, file } = copyFixture(t);
  fs.writeFileSync(file, 'copy text\n');
  try { fs.lstatSync(path.join(snap, 'F0')); }
  catch (e) { t.skip(`the other spelling does not name the created entry on this volume (${e.code ?? e.message}): a case-sensitive directory`); return; }
  assert.strictEqual(snapshotCopyRow(snap, 'F0', 1 << 20).missing, 'a link');
});

// Order 1337, study row 5 (Y): the class-B repository top, read from the root (the config folder with my own .git), never reaches the
// foreign folder above it: the foreign folder's CLAUDE.md is not among the entries.
test('study row 5 (Y): the class-B top from a config folder root never reads the foreign folder above it', (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-row5-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home'); fs.mkdirSync(home);
  const T = path.join(base, 'T'); fs.mkdirSync(path.join(T, '.git'), { recursive: true });
  fs.writeFileSync(path.join(T, 'CLAUDE.md'), 'foreign instruction\n', 'utf8');
  const CFG = path.join(T, 'claude-config'); fs.mkdirSync(path.join(CFG, '.git'), { recursive: true });
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = CFG;
  try {
    const d = discoverClassB({ projectRoot: CFG, home, platform: 'claude-code' });
    const needle = JSON.stringify(path.join(T, 'CLAUDE.md')).slice(1, -1);
    assert.ok(!JSON.stringify([d.entries, d.inherited]).includes(needle), 'the foreign folder\'s CLAUDE.md is not read: the top is the root (a skipped-path flag is not a read)');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});


test('a CLAUDE.md above a nested session root keeps the project rule when home is the top folder of a disk: a file of the config folder it imports is not read', () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-toph-')));
  const cfg = path.join(base, 'cfg'); const sub = path.join(base, 'repo', 'sub');
  const prev = process.env.CLAUDE_CONFIG_DIR; const uid = Object.getOwnPropertyDescriptor(process, 'getuid');
  try {
    fs.mkdirSync(cfg); fs.mkdirSync(sub, { recursive: true }); fs.mkdirSync(path.join(base, 'repo', '.git'));
    fs.writeFileSync(path.join(cfg, 'own.md'), 'own\n', 'utf8');
    fs.writeFileSync(path.join(base, 'repo', 'CLAUDE.md'), '@../cfg/own.md\n', 'utf8');
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const other = fs.lstatSync(base).uid + 1; // the .git above is another account's, on every system
    Object.defineProperty(process, 'getuid', { value: () => other, configurable: true });
    const d = discoverClassB({ projectRoot: sub, home: path.parse(base).root, platform: 'claude-code' });
    const read = [...d.entries, ...(d.inherited ?? [])].filter((e) => e.path === path.join(cfg, 'own.md') && e.scope !== 'outside');
    assert.deepStrictEqual(read, []);
  } finally {
    if (uid) Object.defineProperty(process, 'getuid', uid); else delete process.getuid;
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    fs.rmSync(base, { recursive: true, force: true });
  }
});
