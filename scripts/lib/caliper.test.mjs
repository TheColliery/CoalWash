import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  tokensEst, tokensEstFromBytes, gzipRatio, measureEntries, statOnlyFootprintBytes,
  bandVerdict, breakEven, sessionsPerDay, gaugeVerdict,
  statePath, stateFallbackPath, oldStatePath, loadState, recordStamp, setLeanFloor, ensureProvisionalFloor,
  sanitizeLeanFloor, LEAN_FLOOR_MAX_MULTIPLE, containedNewPath,
  recordVerdict, markQuickTried, recordSubSpawn,
  STATE_SCHEMA, SCHEMA_RESET_FIELDS,
  updateStampPath, oldUpdateStampPath, readUpdateStamp, writeUpdateStamp,
  BAND_RANK, recordCrossing, sanitizeCrossing, consumeCrossing,
  FLOOR_MIN_TOKENS, CAPACITY_TOKENS, CC_INDEX_CAP_CHARS, CC_INDEX_CAP_LINES,
  FAT_ARM_TOKENS, FAT_REARM_TOKENS, mechFatFromText,
  RUN_COST_MULTIPLIER, ECON_HORIZON_DAYS, STAMP_RING_MAX, REGAUGE_DELTA_TOKENS, ALWAYS_LOADED_PATHS_CAP,
  readBudgetFor, READ_BUDGET_DEFAULT,
  discoverCapacity, markFullClean, armExternalize, externalizableResidue,
  CAPACITY_STANDARD_WINDOW_TOKENS, CAPACITY_AUTOCOMPACT_RESERVE_TOKENS, CAPACITY_DISCOVERY_MIN_TOKENS,
  CAPACITY_FILE_SCHEMA, capacityFilePath,
  __testHooks, deadProjectStateFiles, rootIsGone, rootState,
} from './caliper.mjs';
import { discoverClassB, ccProjectSlug } from './class-b.mjs';
import { claudeBaseDir, findProjectRoot } from './config-load.mjs';
// 29g fire 412 step 2: the state namespace is read through a namespace import, so a missing export fails only the D2 tests.
import * as stateNs from './caliper.mjs';

delete process.env.CLAUDE_CONFIG_DIR; // hermetic: sandbox home only
delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW; // hermetic: discoverCapacity reads it by default (fire 32, P0)

// Thai fixture built from char codes (never raw invisibles/composables in source):
// "ทำงาน" = 0E17 0E33 0E07 0E32 0E19 — 5 non-ASCII chars.
const THAI_WORD = String.fromCharCode(0x0e17, 0x0e33, 0x0e07, 0x0e32, 0x0e19);

function sandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-proj-')));
  return { home, proj };
}

// Model CC having created this project's slug dir. Required premise for the
// per-project state location: under the NEVER-CREATE guard (2026-07-25) CW writes
// into `projects/<slug>/` only when CC already made it, so a test that expects the
// per-project path must first say "CC has seen this project".
function ccSlugDir(home, proj) {
  // Lenient like ccProjectSlug (path.resolve, existence-independent): a modelled
  // stray cwd need not exist on disk for its slug dir to.
  let abs; try { abs = fs.realpathSync.native(proj); } catch { abs = path.resolve(proj); }
  const d = path.join(home, '.claude', 'projects', abs.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(d, { recursive: true });
  return d;
}

// task #13: state now lives per-project at <claudeBase>/projects/<slug>/coalwash/
// state.json (flat). pstate = the project's flat state (the migrated view);
// statePath(proj, home) is the real per-project file path (used to seed/corrupt).
function pstate(home, proj) { return loadState(proj, home); }
// Seed a per-project state file directly (the current-version, new-location
// shape). Pass { stateSchema: undefined } to OMIT the stamp (model a pre-fix
// store) — an explicit-undefined must NOT fall back to the current default.
function seedProj(home, proj, projState, opts = {}) {
  const p = statePath(proj, home);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const schema = Object.prototype.hasOwnProperty.call(opts, 'stateSchema') ? opts.stateSchema : STATE_SCHEMA;
  const obj = schema === undefined ? { ...projState } : { ...projState, stateSchema: schema };
  fs.writeFileSync(p, JSON.stringify(obj), 'utf8');
}
// Seed the OLD single-file root state (pre-relocation) — models a pre-upgrade store.
function seedOldRoot(home, entriesByProj, { stateSchema } = {}) {
  const projects = {};
  for (const [pr, st] of entriesByProj) projects[fs.realpathSync.native(pr)] = st;
  const obj = { projects };
  if (stateSchema !== undefined) obj.stateSchema = stateSchema;
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(oldStatePath(home), JSON.stringify(obj), 'utf8');
}
// The project folder INSIDE the made-up home: outside home only a .git the runner owns decides the project root (findProjectRoot), so a
// cell whose project is a CLAUDE.md or a nested .git outside home asserts the old rule. These cells build the project here instead.
function sandboxInside() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-home-')));
  const proj = path.join(home, 'proj');
  fs.mkdirSync(proj);
  return { home, proj };
}
function clean(...dirs) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}

test('tokensEst: ~4 chars/token ASCII, ~1.5 chars/token non-ASCII, mixed adds up', () => {
  assert.strictEqual(tokensEst('a'.repeat(4000)), 1000);
  assert.strictEqual(tokensEst(THAI_WORD.repeat(300)), 1000); // 1500 non-ASCII chars / 1.5
  assert.strictEqual(tokensEst('a'.repeat(400) + THAI_WORD.repeat(30)), 100 + 100);
  assert.strictEqual(tokensEst(''), 0);
});

test('tokensEstFromBytes is the ASCII heuristic on raw size', () => {
  assert.strictEqual(tokensEstFromBytes(400), 100);
  assert.strictEqual(tokensEstFromBytes(0), 0);
});

test('gzipRatio: repetitive text compresses far below unique text; empty -> 1', () => {
  const repetitive = 'same line over and over\n'.repeat(200);
  let unique = '';
  for (let i = 0; i < 200; i++) unique += `line ${i} ${(i * 2654435761 % 997).toString(36)} ${Math.sin(i)}\n`;
  assert.ok(gzipRatio(repetitive) < gzipRatio(unique));
  assert.ok(gzipRatio(repetitive) < 0.2);
  assert.strictEqual(gzipRatio(''), 1);
});

test('measureEntries: always-loaded content-read (non-ASCII aware), recall stat-based, index captured', () => {
  const { home, proj } = sandbox();
  try {
    const idx = path.join(home, 'MEMORY.md');
    const gov = path.join(home, 'CLAUDE.md');
    const rec = path.join(home, 'lesson.md');
    fs.writeFileSync(idx, 'line one\nline two\nline three', 'utf8'); // 3 lines
    fs.writeFileSync(gov, THAI_WORD.repeat(300), 'utf8'); // 1000 tok by content, MORE by byte-heuristic
    fs.writeFileSync(rec, 'a'.repeat(4000), 'utf8');
    const entries = [
      { path: idx, bytes: fs.statSync(idx).size, scope: 'project', kind: 'memory-index', alwaysLoaded: true },
      { path: gov, bytes: fs.statSync(gov).size, scope: 'project', kind: 'governance', alwaysLoaded: true },
      { path: rec, bytes: fs.statSync(rec).size, scope: 'project', kind: 'memory', alwaysLoaded: false },
    ];
    const m = measureEntries(entries, { withGzip: true });
    assert.strictEqual(m.files, 3);
    assert.strictEqual(m.alwaysLoaded.files, 2);
    assert.strictEqual(m.index.lines, 3);
    assert.strictEqual(m.index.bytes, fs.statSync(idx).size);
    // Thai content measured by CONTENT (1000), not the byte heuristic (4500/4≈1125)
    const idxTok = tokensEst('line one\nline two\nline three');
    assert.strictEqual(m.alwaysLoaded.tokensEst, 1000 + idxTok);
    assert.strictEqual(m.totalTokensEst, 1000 + idxTok + 1000, 'recall file uses bytes/4');
    assert.ok(m.gzipRatio > 0 && m.gzipRatio <= 1);
    assert.strictEqual(m.est, true, 'token numbers are estimates');
  } finally { clean(home, proj); }
});

test('measureEntries respects the read budget (over-budget always-loaded falls back to bytes)', () => {
  const { home, proj } = sandbox();
  try {
    const big = path.join(home, 'big.md');
    fs.writeFileSync(big, THAI_WORD.repeat(300), 'utf8'); // content 1000 tok, bytes/4 heuristic differs
    const entries = [{ path: big, bytes: fs.statSync(big).size, scope: 'project', kind: 'governance', alwaysLoaded: true }];
    const m = measureEntries(entries, { readBudgetBytes: 10 });
    assert.strictEqual(m.alwaysLoaded.tokensEst, tokensEstFromBytes(fs.statSync(big).size));
  } finally { clean(home, proj); }
});

// board #117-adjacent (BMI trace, item 1): the memory-index entry is LAST in
// discovery order, so it is the FIRST thing pushed past the read budget as the
// corpus ahead of it grows — and the over-budget branch used to set only
// `index.bytes`. `index.lines` stayed 0, so capHit's
// `indexLines >= CC_INDEX_CAP_LINES` leg silently died exactly as the corpus
// grew toward the wall it guards. Both halves are asserted: the measurement,
// and the capHit verdict that consumes it.
test('capacity wall: the index LINES leg survives the index entry falling past the read budget (it used to silently read 0)', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(home, 'CLAUDE.md');
    const idx = path.join(home, 'MEMORY.md');
    // A governance file big enough to eat the whole budget ahead of the index.
    fs.writeFileSync(gov, 'g'.repeat(5000), 'utf8');
    // 250 short lines: OVER CC_INDEX_CAP_LINES (200), UNDER CC_INDEX_CAP_CHARS
    // (25,000) — so the LINES leg is the only one that can fire, which is what
    // makes this fixture discriminate rather than pass via the characters leg.
    fs.writeFileSync(idx, Array.from({ length: 250 }, (_, i) => `row ${i}`).join('\n'), 'utf8');
    const idxBytes = fs.statSync(idx).size;
    assert.ok(idxBytes < CC_INDEX_CAP_CHARS, 'fixture must sit UNDER the characters cap or it proves the wrong leg');
    const entries = [
      { path: gov, bytes: fs.statSync(gov).size, scope: 'project', kind: 'governance', alwaysLoaded: true },
      { path: idx, bytes: idxBytes, scope: 'project', kind: 'memory-index', alwaysLoaded: true },
    ];
    // Budget admits the governance file and pushes the index entry out.
    const m = measureEntries(entries, { readBudgetBytes: 5000 });
    assert.strictEqual(m.index.bytes, idxBytes, 'bytes was always set here — unchanged');
    assert.ok(m.index.lines >= CC_INDEX_CAP_LINES, `the over-budget index must still yield its line count (got ${m.index.lines})`);
    // The leg it feeds must actually fire — measurement alone is not the claim.
    // `capHit` is INTERNAL to bandVerdict, so the observable is the verdict it
    // produces: fat=0 is un-armed, and an un-armed capHit is FULL/externalize.
    const v = bandVerdict({
      footprintTokens: 1000, mechFatTokens: 0, capacityTokens: CAPACITY_TOKENS,
      indexChars: m.index.chars, indexLines: m.index.lines,
    });
    assert.strictEqual(v.band, 'FULL', 'the wall must fire on the lines leg alone');
    assert.strictEqual(v.reason, 'externalize', 'un-armed capHit routes to externalize');
  } finally { clean(home, proj); }
});

// The bounded-read contract (CWK2-067 rewrites the premise): an index OVER the
// characters cap but UNDER the platform's read bound is still read — its
// characters are the cap's unit, so the read is what measures them — and the
// read is bounded at 100,000 bytes. Past that bound the index is not read at
// all (the next test below), so no arbitrarily large file is pulled in here.
test('capacity wall: an over-budget index ABOVE the characters cap but under the read bound is read, and trips on characters', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(home, 'CLAUDE.md');
    const idx = path.join(home, 'MEMORY.md');
    fs.writeFileSync(gov, 'g'.repeat(5000), 'utf8');
    fs.writeFileSync(idx, 'x'.repeat(CC_INDEX_CAP_CHARS + 1), 'utf8'); // one character over the cap, ZERO newlines
    const entries = [
      { path: gov, bytes: fs.statSync(gov).size, scope: 'project', kind: 'governance', alwaysLoaded: true },
      { path: idx, bytes: fs.statSync(idx).size, scope: 'project', kind: 'memory-index', alwaysLoaded: true },
    ];
    const m = measureEntries(entries, { readBudgetBytes: 5000 });
    assert.strictEqual(m.index.chars, CC_INDEX_CAP_CHARS + 1, 'read: the trimmed characters are measured');
    assert.strictEqual(m.index.lines, 1, 'read: one line, no newlines');
    const v = bandVerdict({
      footprintTokens: 1000, mechFatTokens: 0, capacityTokens: CAPACITY_TOKENS,
      indexChars: m.index.chars, indexLines: m.index.lines,
    });
    assert.strictEqual(v.band, 'FULL', 'the wall fires — via characters');
  } finally { clean(home, proj); }
});

// A read ERROR must degrade safely AND keep the stat-knowable leg alive.
test('capacity wall: an UNREADABLE index still yields its stat-known bytes (only lines, which needs the read, stays 0)', () => {
  const { home, proj } = sandbox();
  try {
    const idx = path.join(home, 'MEMORY.md');
    fs.writeFileSync(idx, 'row\n'.repeat(10), 'utf8');
    const realBytes = fs.statSync(idx).size;
    fs.rmSync(idx); // the entry's stat is already captured; the READ will now fail
    const entries = [{ path: idx, bytes: realBytes, scope: 'project', kind: 'memory-index', alwaysLoaded: true }];
    const m = measureEntries(entries); // in-budget: takes the read branch, which throws
    assert.strictEqual(m.index.bytes, realBytes, 'bytes is a stat fact — it must survive a read error');
    assert.strictEqual(m.index.lines, 0, 'lines genuinely needs the read; 0 is the safe direction');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// bandVerdict — beta.12 BAND COLLAPSE: ONE ceiling (CEILING_BMI/CEILING_REARM_BMI,
// hysteresis-gated) replaces the old PLUMP/OBESE ladder + FAT_BUDGET_TOKENS
// growable-full mechanism. BMI is now FRACTAL/universal — the ceiling itself
// grows with the floor by construction (a ratio), so no separate additive
// fat-budget layer is needed.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// TASK #4 — the band is driven by MEASURED CERTAIN FAT, never a stamped floor.
// Every test below is the old floor-era test's INTENT re-based onto the new
// axis (Schmitt hysteresis, capacity wall, index caps, externalize split);
// the floor-specific cases (bootstrap/'no-floor-yet'/'floor-too-small'/
// fullPercent/fatMultiple walls) are retired WITH the definition they tested.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// CWK2-067: the memory-index cap is measured in CHARACTERS, the platform's unit.
// Claude Code 2.1.310 (scratchpad/18a/cwk2-067-evidence.md): the TRIMMED text's
// JavaScript string length against 25,000; its line count is the trimmed text's
// newlines + 1 against 200; the index is read with a 100,000-byte bound. The
// numbers below are the platform's, stated as literals on purpose: the spec is
// the platform's, not this file's constant.
// ---------------------------------------------------------------------------
const PLATFORM_INDEX_CAP_CHARS = 25000;
const PLATFORM_INDEX_READ_BOUND_BYTES = 100000;
const indexEntry = (p, bytes) => ({ path: p, bytes, scope: 'project', kind: 'memory-index', alwaysLoaded: true });

test('CWK2-067: an ASCII index of 25,100 characters trips the cap (25,100 bytes sat under the old 25,600-byte cap)', () => {
  const { home, proj } = sandbox();
  try {
    const idx = path.join(home, 'MEMORY.md');
    fs.writeFileSync(idx, 'a'.repeat(25100), 'utf8');
    const m = measureEntries([indexEntry(idx, fs.statSync(idx).size)]);
    assert.strictEqual(m.index.chars, 25100, 'measured in characters, the platform unit');
    const v = bandVerdict({ footprintTokens: 10, mechFatTokens: 0, indexChars: m.index.chars });
    assert.strictEqual(v.band, 'FULL', `the index cap trips at ${PLATFORM_INDEX_CAP_CHARS} characters`);
  } finally { clean(home, proj); }
});

test('CWK2-067: a Thai index of 9,000 characters (27,000 bytes, over the old byte cap) does NOT trip, and IS read', () => {
  const { home, proj } = sandbox();
  try {
    const idx = path.join(home, 'MEMORY.md');
    fs.writeFileSync(idx, THAI_WORD.repeat(1800), 'utf8'); // 9,000 characters, 3 bytes each
    assert.strictEqual(fs.statSync(idx).size, 27000, 'fixture: 27,000 bytes');
    const m = measureEntries([indexEntry(idx, fs.statSync(idx).size)]);
    assert.strictEqual(m.index.chars, 9000, 'the index was read: its characters were measured, not skipped');
    const v = bandVerdict({ footprintTokens: 10, mechFatTokens: 0, indexChars: m.index.chars });
    assert.notStrictEqual(v.band, 'FULL', 'a Thai index under 25,000 characters does not trip');
  } finally { clean(home, proj); }
});

test('CWK2-067: the cap and the line count use the TRIMMED text: leading and trailing whitespace do not count', () => {
  const { home, proj } = sandbox();
  try {
    const idx = path.join(home, 'MEMORY.md');
    // 1,000 spaces + 24,000 characters + 1,000 newlines: 26,000 raw characters (over the old byte cap), 24,000 trimmed, one line.
    fs.writeFileSync(idx, ' '.repeat(1000) + 'a'.repeat(24000) + '\n'.repeat(1000), 'utf8');
    const m = measureEntries([indexEntry(idx, fs.statSync(idx).size)]);
    assert.strictEqual(m.index.chars, 24000, 'trimmed characters');
    assert.strictEqual(m.index.lines, 1, 'trimmed line count: newlines of the trimmed text + 1');
    const v = bandVerdict({ footprintTokens: 10, mechFatTokens: 0, indexChars: m.index.chars, indexLines: m.index.lines });
    assert.notStrictEqual(v.band, 'FULL', 'whitespace padding trips neither leg');
  } finally { clean(home, proj); }
});

test('CWK2-067: an index of exactly 100,000 bytes is read at the platform read bound, and its trimmed lines are counted', () => {
  const { home, proj } = sandbox();
  try {
    const idx = path.join(home, 'MEMORY.md');
    fs.writeFileSync(idx, 'x\n'.repeat(50000), 'utf8');
    assert.strictEqual(fs.statSync(idx).size, PLATFORM_INDEX_READ_BOUND_BYTES, 'fixture: exactly the read bound');
    const m = measureEntries([indexEntry(idx, fs.statSync(idx).size)]);
    assert.strictEqual(m.index.lines, 50000, 'read: 50,000 trimmed lines (a raw split would give 50,001)');
    assert.strictEqual(m.index.chars, 99999, 'read: 99,999 trimmed characters');
  } finally { clean(home, proj); }
});

test('CWK2-067: an index of 100,001 bytes is past the read bound: it is NOT read, and it trips without a read', () => {
  const { home, proj } = sandbox();
  try {
    const idx = path.join(home, 'MEMORY.md');
    fs.writeFileSync(idx, 'a'.repeat(PLATFORM_INDEX_READ_BOUND_BYTES + 1), 'utf8'); // one byte past the bound, no newline
    const m = measureEntries([indexEntry(idx, fs.statSync(idx).size)]);
    assert.strictEqual(m.index.lines, 0, 'no read: a read would count one line');
    const v = bandVerdict({ footprintTokens: 10, mechFatTokens: 0, indexChars: m.index.chars });
    assert.strictEqual(v.band, 'FULL', 'past the read bound the index trips without being read');
  } finally { clean(home, proj); }
});

test('CWK2-067: bandVerdict trips on indexChars at 25,000 and not at 24,999', () => {
  assert.strictEqual(bandVerdict({ footprintTokens: 10, mechFatTokens: 0, indexChars: PLATFORM_INDEX_CAP_CHARS - 1 }).band, 'LEAN');
  assert.strictEqual(bandVerdict({ footprintTokens: 10, mechFatTokens: 0, indexChars: PLATFORM_INDEX_CAP_CHARS }).band, 'FULL');
});

// ---------------------------------------------------------------------------
// CWK2-188 (INSPECT 178): the shipped gauge (gaugeVerdict, the only path the hook and the CLI take) and the fallbacks,
// where characters and bytes differ. Non-ASCII is built from code points: THAI_WORD above, CYRILLIC_DE here.
// ---------------------------------------------------------------------------
const CYRILLIC_DE = String.fromCodePoint(0x0434); // 2 UTF-8 bytes, 1 UTF-16 unit

test('CWK2-188 L178-1 (K2): the shipped gauge reads a MEASURED Thai index in characters: 9,000 characters (27,000 bytes) does not trip', () => {
  const { home, proj } = sandbox();
  try {
    const idx = path.join(home, 'MEMORY.md');
    fs.writeFileSync(idx, THAI_WORD.repeat(1800), 'utf8'); // 9,000 characters, 27,000 bytes
    const m = measureEntries([indexEntry(idx, fs.statSync(idx).size)]);
    assert.strictEqual(m.index.chars, 9000, 'fixture: the index was measured in characters');
    const gv = gaugeVerdict({ measure: m, envelope: ENV });
    assert.notStrictEqual(gv.verdict.band, 'FULL', 'gaugeVerdict must hand the cap characters, not bytes');
  } finally { clean(home, proj); }
});

test('CWK2-188 L178-1 (K7): a past-budget Thai index is READ, and its characters are measured: 8,400 characters (25,200 bytes) read 8,400', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(home, 'CLAUDE.md');
    const idx = path.join(home, 'MEMORY.md');
    fs.writeFileSync(gov, 'g'.repeat(5000), 'utf8');
    fs.writeFileSync(idx, THAI_WORD.repeat(1680), 'utf8'); // 8,400 characters, 25,200 bytes
    const entries = [
      { path: gov, bytes: fs.statSync(gov).size, scope: 'project', kind: 'governance', alwaysLoaded: true },
      indexEntry(idx, fs.statSync(idx).size),
    ];
    const m = measureEntries(entries, { readBudgetBytes: 5000 }); // the governance file takes the whole budget
    assert.strictEqual(m.index.chars, 8400, 'read past the budget: the characters, not the 25,200 bytes');
    assert.strictEqual(bandVerdict({ footprintTokens: 10, mechFatTokens: 0, indexChars: m.index.chars }).band, 'LEAN', 'under the cap by characters');
  } finally { clean(home, proj); }
});

test('CWK2-188 L178-1 (K9): an UNREADABLE index keeps its stat bytes as the characters bound, and that bound trips the cap', () => {
  const { home, proj } = sandbox();
  try {
    const idx = path.join(home, 'MEMORY.md');
    fs.writeFileSync(idx, THAI_WORD.repeat(1680), 'utf8'); // 25,200 bytes
    const bytes = fs.statSync(idx).size;
    const entries = [indexEntry(idx, bytes)];
    fs.rmSync(idx); // the stat is captured; the READ will now fail
    const m = measureEntries(entries);
    assert.strictEqual(m.index.chars, bytes, 'the read failed: the stat bytes are the fire-safe upper bound on characters');
    assert.strictEqual(bandVerdict({ footprintTokens: 10, mechFatTokens: 0, indexChars: m.index.chars }).band, 'FULL', 'the bound trips the cap');
  } finally { clean(home, proj); }
});

test('CWK2-188 L178-1 (statOnly): a statOnly index is never read; its characters are its stat bytes, and 25,200 bytes trip', () => {
  const m = measureEntries([{ ...indexEntry('/nonexistent/MEMORY.md', 25200), statOnly: true }]);
  assert.strictEqual(m.index.chars, 25200, 'the stat bytes stand as the upper bound');
  assert.strictEqual(m.index.lines, 0, 'never read, so no line count');
  assert.strictEqual(bandVerdict({ footprintTokens: 10, mechFatTokens: 0, indexChars: m.index.chars }).band, 'FULL');
});

// CWK2-188 L178-4 (INSPECT 178): the reorg proof (condition 2b) sizes the RE-TIER index the way RE-TIER does, on its
// tokensEst of the text, not bytes / 4. Each case: the measured index, and the gauge's demotable mass against the arm.
test('CWK2-188 L178-4: a Thai 7,000-character index is UNDER RE-TIER\'s arm (4,667 tokensEst): the reorg proof demotes nothing', () => {
  const { home, proj } = sandbox();
  try {
    const idx = path.join(home, 'MEMORY.md');
    const text = THAI_WORD.repeat(1400); // 7,000 characters, 21,000 bytes
    fs.writeFileSync(idx, text, 'utf8');
    const m = measureEntries([indexEntry(idx, fs.statSync(idx).size)]);
    assert.ok(tokensEst(text) < ENV.armAt, 'fixture: RE-TIER measures this index under the arm');
    assert.strictEqual(m.index.tokens, tokensEst(text), 'the read index carries RE-TIER\'s own measure of its text');
    const gv = gaugeVerdict({ measure: m, envelope: ENV });
    assert.strictEqual(gv.demotableTokens, 0, 'the reorg proof agrees with RE-TIER: nothing to demote under the arm');
  } finally { clean(home, proj); }
});

test('CWK2-188 L178-4: a Cyrillic 9,000-character index is OVER RE-TIER\'s arm (6,000 tokensEst): the reorg proof demotes the excess', () => {
  const { home, proj } = sandbox();
  try {
    const idx = path.join(home, 'MEMORY.md');
    const text = CYRILLIC_DE.repeat(9000); // 9,000 characters, 18,000 bytes
    fs.writeFileSync(idx, text, 'utf8');
    const m = measureEntries([indexEntry(idx, fs.statSync(idx).size)]);
    assert.ok(tokensEst(text) >= ENV.armAt, 'fixture: RE-TIER measures this index over the arm');
    const gv = gaugeVerdict({ measure: m, envelope: ENV });
    assert.strictEqual(gv.demotableTokens, tokensEst(text) - ENV.fillCeiling, 'the demotable mass is RE-TIER\'s overflow past the fill ceiling');
    assert.ok(gv.demotableTokens > 0, 'over the arm: the reorg proof sees the mass');
  } finally { clean(home, proj); }
});

// CWK2-192 L191-2 (INSPECT 191): RE-TIER reads the index untrimmed, so the reorg proof must measure the untrimmed text.
// A Thai 7,000-character index with 3,000 trailing spaces is 5,417 tokensEst untrimmed (over the arm) and 4,667 trimmed
// (under it). The proof must say over, as RE-TIER does. A mutant that measures the trimmed text (T3) must fail this.
test('CWK2-188 L178-4 (untrimmed): a Thai 7,000-character index with 3,000 trailing spaces is OVER the arm, as RE-TIER reads it untrimmed', () => {
  const { home, proj } = sandbox();
  try {
    const idx = path.join(home, 'MEMORY.md');
    const text = THAI_WORD.repeat(1400) + ' '.repeat(3000); // 7,000 characters + 3,000 trailing spaces
    fs.writeFileSync(idx, text, 'utf8');
    const m = measureEntries([indexEntry(idx, fs.statSync(idx).size)]);
    assert.strictEqual(m.index.tokens, tokensEst(text), 'the proof measures the untrimmed text, as RE-TIER does');
    assert.ok(tokensEst(text.trim()) < ENV.armAt, 'fixture: the TRIMMED text is under the arm');
    assert.ok(tokensEst(text) >= ENV.armAt, 'fixture: the UNTRIMMED text is over the arm');
    const gv = gaugeVerdict({ measure: m, envelope: ENV });
    assert.strictEqual(gv.demotableTokens, tokensEst(text) - ENV.fillCeiling, 'the demotable mass is the untrimmed overflow');
    assert.ok(gv.demotableTokens > 0, 'over the arm untrimmed: the reorg proof sees the mass');
  } finally { clean(home, proj); }
});

test('bandVerdict: certain fat below the arm mark is LEAN; at/above FAT_ARM_TOKENS (un-armed) arms OBESE', () => {
  const at = (fat, wasOver = false) => bandVerdict({ footprintTokens: 50000, mechFatTokens: fat, wasOver });
  assert.strictEqual(at(FAT_ARM_TOKENS - 1).band, 'LEAN');
  const armed = at(FAT_ARM_TOKENS);
  assert.strictEqual(armed.band, 'OBESE');
  assert.strictEqual(armed.reason, 'fat');
  assert.strictEqual(armed.over, true);
});

test('bandVerdict: hysteresis — once armed, certain fat must fall to FAT_REARM_TOKENS (not just under FAT_ARM_TOKENS) to disarm', () => {
  const midZone = Math.round((FAT_ARM_TOKENS + FAT_REARM_TOKENS) / 2); // squarely inside the dead zone
  const stillArmed = bandVerdict({ footprintTokens: 50000, mechFatTokens: midZone, wasOver: true });
  assert.strictEqual(stillArmed.band, 'OBESE', 'a previously-armed store stays armed inside the dead zone');
  const neverArmed = bandVerdict({ footprintTokens: 50000, mechFatTokens: midZone, wasOver: false });
  assert.strictEqual(neverArmed.band, 'LEAN', 'the SAME fat never arms fresh from an un-armed state (needs the high mark)');

  const atRearm = bandVerdict({ footprintTokens: 50000, mechFatTokens: FAT_REARM_TOKENS, wasOver: true });
  assert.strictEqual(atRearm.band, 'LEAN', 'exactly at the low mark disarms (fat <= FAT_REARM_TOKENS clears it)');
  const justAboveRearm = bandVerdict({ footprintTokens: 50000, mechFatTokens: FAT_REARM_TOKENS + 1, wasOver: true });
  assert.strictEqual(justAboveRearm.band, 'OBESE', 'one token above the low mark stays armed');
});

test('the 1:1 line (the task-#4 ruling verbatim): muscle +10 units moves the reported threshold +10 units, continuously', () => {
  // "กล้ามโต 10 หน่วย นิยาม FULL โต 10 หน่วย" — the arm threshold is
  // muscleTokens + FAT_ARM_TOKENS, a FUNCTION of measured muscle with slope
  // exactly 1, never a stamped floor times a multiplier.
  const a = bandVerdict({ footprintTokens: 50000, mechFatTokens: 100 });
  const b = bandVerdict({ footprintTokens: 50010, mechFatTokens: 100 }); // +10 tokens of pure muscle
  assert.strictEqual(a.muscleTokens, 49900);
  assert.strictEqual(b.muscleTokens, 49910);
  assert.strictEqual(b.hardCeilingTokens - a.hardCeilingTokens, 10, 'muscle +10 => threshold +10, exactly');
});

test('bandVerdict capacity wall arms FULL: true capacity, index characters, index lines — each leg independent', () => {
  const hard = bandVerdict({ footprintTokens: CAPACITY_TOKENS, mechFatTokens: 0 });
  assert.strictEqual(hard.band, 'FULL');
  assert.strictEqual(hard.reason, 'externalize', '~all muscle at the capacity line -> externalize, never wash-harder');
  const chars = bandVerdict({ footprintTokens: 10, mechFatTokens: 0, indexChars: CC_INDEX_CAP_CHARS });
  assert.strictEqual(chars.band, 'FULL');
  const lines = bandVerdict({ footprintTokens: 10, mechFatTokens: 0, indexLines: CC_INDEX_CAP_LINES });
  assert.strictEqual(lines.band, 'FULL');
});

test('capHit splits on MEASURED fat: armed -> absolute-cap (wash first), un-armed -> externalize (a wash cannot shrink muscle)', () => {
  const armed = bandVerdict({ footprintTokens: CAPACITY_TOKENS, mechFatTokens: FAT_ARM_TOKENS });
  assert.strictEqual(armed.band, 'FULL');
  assert.strictEqual(armed.reason, 'absolute-cap');
  assert.strictEqual(armed.hardCeilingTokens, CAPACITY_TOKENS, 'the reported wall on a capacity hit is the real capacity line');
  const muscle = bandVerdict({ footprintTokens: CAPACITY_TOKENS, mechFatTokens: 0 });
  assert.strictEqual(muscle.reason, 'externalize');
  assert.strictEqual(muscle.over, false, 'externalize means the fat Schmitt is NOT armed — ~all muscle');
});

test('index-cap capHit is independent of the fat axis entirely (the 0r/MED-B intent, re-based)', () => {
  // a small, un-armed store still routes FULL/externalize the instant a CC
  // index cap clears — the index legs are platform limits, not fat findings.
  const chars = bandVerdict({ footprintTokens: 10100, mechFatTokens: 0, indexChars: CC_INDEX_CAP_CHARS });
  assert.strictEqual(chars.band, 'FULL');
  assert.strictEqual(chars.reason, 'externalize');
  assert.strictEqual(chars.over, false);
  const lines = bandVerdict({ footprintTokens: 10100, mechFatTokens: 0, indexLines: CC_INDEX_CAP_LINES });
  assert.strictEqual(lines.reason, 'externalize');
});

// ---------------------------------------------------------------------------
// TASK #4 ACCEPTANCE (the dispatch's own regression fixture, real numbers from
// the live false positive): a store that is ALL MUSCLE must never cross FULL —
// not once, however large it grows. The old definition replayed this exact
// sequence as BMI 1.81+ against a floor frozen at install and fired FULL every
// session; a stamp-based fix fires somewhere in the sequence too (any stamp
// lags growth). The measured definition stays silent throughout BY
// CONSTRUCTION: no provable fat -> no arm -> no band, at any size.
// ---------------------------------------------------------------------------
test('ACCEPTANCE (task #4): an all-muscle store replaying the live false-positive sequence never leaves LEAN, at any footprint', () => {
  // the fired asks' own fat readings, replayed as pure-muscle footprints
  // (floor 28,833 + fat 36,233 / 28,961 / 37,499 / 39,250 = the footprints
  // the real store actually measured across the sequence)
  const sequence = [65066, 57794, 66332, 68083];
  let wasOver = false;
  let wasEconLatched = false;
  for (const footprint of sequence) {
    const v = bandVerdict({ footprintTokens: footprint, mechFatTokens: 0, wasOver, wasEconLatched, economical: false });
    assert.strictEqual(v.band, 'LEAN', 'all-muscle at footprint ' + footprint + ' must be SILENT — the old floor definition fired FULL here');
    assert.strictEqual(v.over, false);
    wasOver = v.over;
    wasEconLatched = v.econLatched;
  }
  // and far beyond the sequence: pure muscle growth, still silent — the
  // fixture is CAPACITY-RELATIVE (CWK-081) rather than the old hardcoded
  // 500000, which only read LEAN because the capacity stand-in was 600000.
  // The PROPERTY under test is unchanged and is not about a number: pure
  // muscle must never ARM the fat band. Anchoring it to the constant keeps it
  // true at any capacity the adapter discovers.
  const big = bandVerdict({ footprintTokens: CAPACITY_TOKENS - 1, mechFatTokens: 0 });
  assert.strictEqual(big.band, 'LEAN');
  // and the test's own parenthetical, now ASSERTED instead of only asserted-
  // about: past the REAL capacity line the band DOES speak, and what it says
  // is externalize — never a wizard ask, never an armed fat band.
  const wall = bandVerdict({ footprintTokens: CAPACITY_TOKENS, mechFatTokens: 0 });
  assert.strictEqual(wall.band, 'FULL');
  assert.strictEqual(wall.reason, 'externalize');
  assert.strictEqual(wall.over, false, 'pure muscle never arms the fat band, even over the wall');
  assert.strictEqual(wall.econLatched, false, 'and never latches the economic FULL that carries the wizard ask');
});

test('ACCEPTANCE control (non-vacuity): the SAME sequence with real measured fat arms and escalates — the silence above is the definition, not a dead band', () => {
  const v = bandVerdict({ footprintTokens: 65066, mechFatTokens: 30000, economical: true });
  assert.strictEqual(v.band, 'FULL');
  assert.strictEqual(v.reason, 'economic');
});

test('breakEven: deterministic numbers over a MEASURED mass; economical iff horizon carry exceeds the run cost', () => {
  // task #4: the reclaimable mass is an INPUT (measured certain fat, or the
  // envelope's demotable muscle) — never footprint minus a stamped floor.
  const e = breakEven({ fatTokens: 1000, footprintTokens: 2000, totalStoreTokens: 3000, sessionsPerDay: 2 });
  assert.strictEqual(e.fatTokens, 1000);
  assert.strictEqual(e.perDay, 2000);
  assert.strictEqual(e.runCostTokens, 3000 * RUN_COST_MULTIPLIER);
  assert.strictEqual(e.horizonCarryTokens, 2000 * ECON_HORIZON_DAYS);
  assert.strictEqual(e.breakEvenDays, (3000 * RUN_COST_MULTIPLIER) / 2000);
  assert.strictEqual(e.economical, 2000 * ECON_HORIZON_DAYS > 3000 * RUN_COST_MULTIPLIER);
  assert.strictEqual(e.economical, true);
});

test('breakEven with zero fat: never economical, break-even infinite', () => {
  const e = breakEven({ fatTokens: 0, footprintTokens: 1000, totalStoreTokens: 1000, sessionsPerDay: 5 });
  assert.strictEqual(e.fatTokens, 0);
  assert.strictEqual(e.breakEvenDays, Infinity);
  assert.strictEqual(e.economical, false);
});

// ---------------------------------------------------------------------------
// task #4 — the certain-fat estimator itself
// ---------------------------------------------------------------------------

test('mechFatFromText: distinct substance is ALL muscle (zero certain fat) — the estimator cannot bill unique content as fat', () => {
  const distinct = Array.from({ length: 200 }, (_, i) => 'a genuinely distinct load-bearing line number ' + i + ' with real content').join('\n');
  const mf = mechFatFromText(distinct);
  assert.strictEqual(mf.tokensEst, 0);
});

test('mechFatFromText: exact-duplicate substance lines beyond the first are certain fat; short structural repeats are NOT', () => {
  const line = 'this exact substantive sentence repeats itself verbatim in the store';
  const text = [line, 'unique middle content of real substance here', line, line].join('\n');
  const mf = mechFatFromText(text);
  assert.ok(mf.dupTokens > 0, 'the 2nd and 3rd copies count');
  const structural = ['|---|---|', '```', '- item', '|---|---|', '```', '- item'].join('\n');
  assert.strictEqual(mechFatFromText(structural).tokensEst, 0, 'markdown structure under MECH_DUP_MIN_CHARS never counts as fat');
});

test('mechFatFromText: blank runs beyond 2 count; 2 or fewer do not', () => {
  assert.strictEqual(mechFatFromText('a\n\n\n\nb').tokensEst > 0, true); // 3 blank lines -> excess past 2
  assert.strictEqual(mechFatFromText('a\n\n\nb').tokensEst, 0); // 2 blank lines -> fine
});

test('measureEntries accumulates mechFat from the always-loaded texts it reads; an unread (over-budget) entry contributes 0 (muscle, fail-toward-silence)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-mech-'));
  try {
    const dup = 'this exact substantive sentence repeats itself verbatim in the store';
    fs.writeFileSync(path.join(dir, 'fat.md'), [dup, dup, dup].join('\n'));
    fs.writeFileSync(path.join(dir, 'muscle.md'), 'one distinct real line of content here');
    const entries = [
      { path: path.join(dir, 'fat.md'), bytes: fs.statSync(path.join(dir, 'fat.md')).size, alwaysLoaded: true, kind: 'governance' },
      { path: path.join(dir, 'muscle.md'), bytes: fs.statSync(path.join(dir, 'muscle.md')).size, alwaysLoaded: true, kind: 'governance' },
    ];
    const m = measureEntries(entries);
    assert.ok(m.mechFat.tokensEst > 0, 'the dup file contributes certain fat');
    const starved = measureEntries(entries, { readBudgetBytes: 1 }); // nothing fits the budget
    assert.strictEqual(starved.mechFat.tokensEst, 0, 'unread content is muscle to the estimator, never guessed fat');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sessionsPerDay: bootstrap 1/day under 2 stamps; measured rate; clamped [0.1, 20]', () => {
  const now = Date.now();
  const day = 86400000;
  assert.strictEqual(sessionsPerDay([], now), 1);
  assert.strictEqual(sessionsPerDay([{ t: now }], now), 1);
  const tenOverFive = Array.from({ length: 10 }, (_, i) => ({ t: now - 5 * day + i * ((5 * day) / 10) }));
  assert.strictEqual(sessionsPerDay(tenOverFive, now), 2);
  const burst = Array.from({ length: 50 }, () => ({ t: now }));
  assert.strictEqual(sessionsPerDay(burst, now), 20, 'clamped high');
  const sparse = [{ t: now - 400 * day }, { t: now }];
  assert.ok(sessionsPerDay(sparse, now) >= 0.1, 'clamped low');
});

test('state: recordStamp persists and ring-caps; floor round-trips; corrupt file self-heals', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj); // CC has seen this project → writes land in projects/<slug>/ (never-create guard)
    for (let i = 0; i < STAMP_RING_MAX + 5; i++) recordStamp(home, proj, 100 + i, 1000 + i);
    const ps = pstate(home, proj);
    assert.strictEqual(ps.stamps.length, STAMP_RING_MAX, 'ring-capped');
    assert.strictEqual(ps.stamps[ps.stamps.length - 1].fp, 100 + STAMP_RING_MAX + 4);

    assert.strictEqual(setLeanFloor(home, proj, 777), true);
    const ps2 = pstate(home, proj);
    assert.strictEqual(ps2.leanFloorTokens, 777);
    assert.strictEqual(ps2.stamps.length, STAMP_RING_MAX, 'the floor write keeps the stamps');

    // task #13: state is per-project — the file lives beside the CC memory dir
    // (once CC has created the slug dir; see the never-create guard).
    assert.strictEqual(statePath(proj, home), path.join(home, '.claude', 'projects', fs.realpathSync.native(proj).replace(/[^A-Za-z0-9]/g, '-'), 'coalwash', 'state.json'), 'state rides the memory dir');
    fs.writeFileSync(statePath(proj, home), '{ corrupt', 'utf8');
    assert.deepStrictEqual(loadState(proj, home), {}, 'corrupt state self-heals to empty');
    const after = recordStamp(home, proj, 42, 999);
    assert.strictEqual(after.stamps.length, 1, 'recording resumes cleanly after corruption');
  } finally { clean(home, proj); }
});

test('state isolation: two projects each get their OWN per-project file — they never mix', () => {
  const { home, proj } = sandbox();
  const proj2 = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-proj2-')));
  try {
    recordStamp(home, proj, 100, 1);
    recordStamp(home, proj2, 200, 2);
    assert.notStrictEqual(statePath(proj, home), statePath(proj2, home), 'distinct slug dirs → distinct files');
    assert.strictEqual(pstate(home, proj).stamps[0].fp, 100);
    assert.strictEqual(pstate(home, proj2).stamps[0].fp, 200);
  } finally { clean(home, proj, proj2); }
});

// ---------------------------------------------------------------------------
// sanitizeLeanFloor (floor-sanity at read — the #1 poison-point guard)
// ---------------------------------------------------------------------------

test('sanitizeLeanFloor: non-finite/zero/negative/non-numeric is discarded to 0 (floor-unmeasured)', () => {
  assert.strictEqual(sanitizeLeanFloor(NaN, 1000), 0);
  assert.strictEqual(sanitizeLeanFloor(Infinity, 1000), 0);
  assert.strictEqual(sanitizeLeanFloor(-Infinity, 1000), 0);
  assert.strictEqual(sanitizeLeanFloor(0, 1000), 0);
  assert.strictEqual(sanitizeLeanFloor(-500, 1000), 0);
  assert.strictEqual(sanitizeLeanFloor('garbage', 1000), 0);
  assert.strictEqual(sanitizeLeanFloor(undefined, 1000), 0);
  assert.strictEqual(sanitizeLeanFloor(null, 1000), 0);
});

test('sanitizeLeanFloor: a plausible floor relative to the current footprint is trusted as-is', () => {
  assert.strictEqual(sanitizeLeanFloor(1000, 1500), 1000, 'ordinary post-clean floor below a grown footprint');
  assert.strictEqual(sanitizeLeanFloor(2000, 1000), 2000, 'footprint dipping below the floor is not BY ITSELF implausible');
  assert.strictEqual(sanitizeLeanFloor('1500', 1000), 1500, 'a numeric string coerces cleanly');
});

test('sanitizeLeanFloor: a floor GROSSLY exceeding the footprint is discarded — poisoned/stale, never trusted', () => {
  assert.strictEqual(sanitizeLeanFloor(1_000_000, 1000), 0);
  // exactly at the multiple is still plausible; one token past it is not
  assert.strictEqual(sanitizeLeanFloor(1000 * LEAN_FLOOR_MAX_MULTIPLE, 1000), 1000 * LEAN_FLOOR_MAX_MULTIPLE);
  assert.strictEqual(sanitizeLeanFloor(1000 * LEAN_FLOOR_MAX_MULTIPLE + 1, 1000), 0);
});

test('sanitizeLeanFloor: without a usable footprint to compare against, basic sanity alone governs', () => {
  assert.strictEqual(sanitizeLeanFloor(500, 0), 500, 'footprint 0 (nothing measured) cannot itself invalidate a floor');
  assert.strictEqual(sanitizeLeanFloor(500, NaN), 500);
  assert.strictEqual(sanitizeLeanFloor(500, undefined), 500);
});

// ---------------------------------------------------------------------------
// task #13 — OS-CITIZEN STATE RELOCATION: per-project state rides the CC memory
// dir; migration read-new/fallback-old + write-new/delete-old; hard containment;
// slug-rot / ride-the-memory / config-untouched; global update stamp → coal/.
// (The old shared-map orphan-prune is GONE — CC deletes the slug dir on project
// removal, a free orphan-prune; the legacy file's own drain is tested below.)
// ---------------------------------------------------------------------------

test('(a) new-location round-trip: writes land beside the CC memory dir, reads come back', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj); // CC has seen this project (never-create guard's premise)
    recordStamp(home, proj, 1234, 1);
    const p = statePath(proj, home);
    assert.ok(p.startsWith(path.join(home, '.claude', 'projects')), 'inside ~/.claude/projects');
    assert.ok(p.endsWith(path.join('coalwash', 'state.json')), 'in the per-project coalwash/ subdir');
    assert.ok(fs.existsSync(p), 'the per-project file exists on disk');
    assert.strictEqual(pstate(home, proj).stamps[0].fp, 1234, 'round-trips');
    assert.strictEqual(JSON.parse(fs.readFileSync(p, 'utf8')).stateSchema, STATE_SCHEMA, 'schema stamped on write');
  } finally { clean(home, proj); }
});

test('(b) migration: old-root state present + new absent → read via fallback; first write relocates + drops the old entry, leanFloor PRESERVED', () => {
  const { home, proj } = sandbox();
  try {
    // Pre-upgrade store lives in the OLD single file (rc.2-era: stateSchema 1).
    seedOldRoot(home, [[proj, { leanFloorTokens: 29054, leanFloorProvisional: false, stamps: [{ t: 1, fp: 100 }], lastVerdict: { band: 'FULL', overCeiling: true } }]], { stateSchema: STATE_SCHEMA });
    assert.strictEqual(fs.existsSync(statePath(proj, home)), false, 'precondition: no new-location file yet');

    // READ falls back to the old-root entry (no write yet).
    assert.strictEqual(pstate(home, proj).leanFloorTokens, 29054, 'read via old-root fallback');
    assert.strictEqual(fs.existsSync(statePath(proj, home)), false, 'a pure read never writes the new file');

    // First WRITE relocates to the new path AND drains the old-root file.
    recordStamp(home, proj, 500, 2);
    assert.ok(fs.existsSync(statePath(proj, home)), 'relocated to the per-project path');
    assert.strictEqual(fs.existsSync(oldStatePath(home)), false, 'the drained legacy file is deleted (no-old-version-leftover)');
    const st = pstate(home, proj);
    assert.strictEqual(st.leanFloorTokens, 29054, 'the version-STABLE baseline SURVIVES the move');
    assert.strictEqual(st.lastVerdict.band, 'FULL', 'an rc.2-era (current-schema) crossing is PRESERVED across the pure LOCATION move');
    assert.strictEqual(st.stamps.length, 2, 'the migrated stamps + the new one');
  } finally { clean(home, proj); }
});

test('(b2) migration also runs the pre-rc.2 SCHEMA reset (old-root with NO schema): version-sensitive cleared, leanFloor kept', () => {
  const { home, proj } = sandbox();
  try {
    seedOldRoot(home, [[proj, { leanFloorTokens: 8000, lastCrossing: { band: 'FULL', at: 1, consumed: true }, quickTried: true, lastVerdict: { band: 'FULL' } }]]); // NO stateSchema → pre-rc.2
    const view = pstate(home, proj);
    assert.strictEqual(view.lastCrossing, undefined, 'pre-schema crossing reset on read');
    assert.strictEqual(view.quickTried, undefined);
    assert.strictEqual(view.lastVerdict, undefined);
    assert.strictEqual(view.leanFloorTokens, 8000, 'baseline preserved');
    recordStamp(home, proj, 100, 5); // persist the migration
    assert.strictEqual(JSON.parse(fs.readFileSync(statePath(proj, home), 'utf8')).stateSchema, STATE_SCHEMA, 'schema stamped at the new location');
    assert.strictEqual(fs.existsSync(oldStatePath(home)), false, 'legacy file drained');
  } finally { clean(home, proj); }
});

test('(b3) legacy-file drain also prunes a since-deleted project\'s stale entry (keep-on-doubt), so the file can empty out', () => {
  const { home, proj } = sandbox();
  const deadProj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-dead-')));
  try {
    seedOldRoot(home, [[proj, { leanFloorTokens: 5000 }], [deadProj, { leanFloorTokens: 999 }]], { stateSchema: STATE_SCHEMA });
    fs.rmSync(deadProj, { recursive: true, force: true }); // the dead project's folder is gone
    recordStamp(home, proj, 100, 1); // the LIVE project migrates; the drain sees the dead entry has no folder
    assert.strictEqual(fs.existsSync(oldStatePath(home)), false, 'the last live entry migrated + the dead entry pruned → file removed');
  } finally { clean(home, proj); }
});

test('(c) containment: containedNewPath accepts an in-sandbox path, rejects an out-of-sandbox one', () => {
  const { home, proj } = sandbox();
  const base = path.join(home, '.claude');
  fs.mkdirSync(base, { recursive: true });
  try {
    assert.strictEqual(containedNewPath(path.join(base, 'projects', 'x', 'coalwash', 'state.json'), base), true, 'a to-be-created path under base passes');
    assert.strictEqual(containedNewPath(path.join(home, 'elsewhere', 'evil.json'), base), false, 'a sibling-of-base path is rejected (lexical ..)');
    assert.strictEqual(containedNewPath(path.join(os.tmpdir(), 'far', 'evil.json'), base), false, 'a fully-outside path is rejected');
  } finally { clean(home, proj); }
});

test('CWK2-051: containedNewPath reads a real child folder named ..x / ..cfg as INSIDE, and a real ../sibling as outside', () => {
  const { home, proj } = sandbox();
  const base = path.join(home, '.claude');
  fs.mkdirSync(path.join(base, '..x'), { recursive: true });
  fs.mkdirSync(path.join(base, '..cfg'), { recursive: true });
  try {
    assert.strictEqual(containedNewPath(path.join(base, '..x', 'state.json'), base), true, 'a folder named ..x under base is inside');
    assert.strictEqual(containedNewPath(path.join(base, '..cfg', 'deep', 'state.json'), base), true, 'a folder named ..cfg under base is inside');
    assert.strictEqual(containedNewPath(path.join(base, '..', 'sibling', 'state.json'), base), false, 'a real ../sibling still escapes');
    // base absent (a fresh install's ~/.claude): no existing sub-tree to escape through, so the lexical gate alone governs
    const fresh = path.join(home, 'fresh-claude');
    assert.strictEqual(containedNewPath(path.join(fresh, '..x', 'state.json'), fresh), true, 'absent base: ..x under it is inside');
    assert.strictEqual(containedNewPath(path.join(fresh, '..', 'sibling', 'state.json'), fresh), false, 'absent base: a real ../sibling is refused by the lexical gate alone');
  } finally { clean(home, proj); }
});

test('(c2) containment fail-closed: a projects/<slug> dir symlinked OUT of ~/.claude → statePath falls back to coal/, never writes outside', (t) => {
  const { home, proj } = sandbox();
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-outside-')));
  const base = path.join(home, '.claude');
  const slug = fs.realpathSync.native(proj).replace(/[^A-Za-z0-9]/g, '-');
  try {
    fs.mkdirSync(path.join(base, 'projects'), { recursive: true });
    try {
      fs.symlinkSync(outside, path.join(base, 'projects', slug), 'junction'); // escape hatch
    } catch {
      t.skip('symlink/junction creation unprivileged on this host'); // VISIBLE skip (never a silent vacuous pass)
      return;
    }
    const p = statePath(proj, home);
    assert.ok(p.startsWith(path.join(base, 'coal', 'coalwash')), 'derived path escaped → fell back to the coal/ namespace');
    recordStamp(home, proj, 100, 1);
    assert.strictEqual(fs.existsSync(path.join(outside, 'coalwash')), false, 'nothing was written through the escaping symlink');
    assert.ok(fs.existsSync(p), 'the state landed in the in-sandbox fallback');
  } finally { clean(home, proj, outside); }
});

test('(d) ride-the-memory: the state path follows the memory-dir slug — a different project → a different dir, no ghost at the old one', () => {
  const { home, proj } = sandbox();
  const proj2 = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-proj2b-')));
  try {
    const slug1 = fs.realpathSync.native(proj).replace(/[^A-Za-z0-9]/g, '-');
    const slug2 = fs.realpathSync.native(proj2).replace(/[^A-Za-z0-9]/g, '-');
    assert.ok(statePath(proj, home).includes(slug1), 'proj state rides proj\'s slug dir');
    assert.ok(statePath(proj2, home).includes(slug2), 'proj2 state rides proj2\'s slug dir');
    recordStamp(home, proj2, 42, 1);
    assert.strictEqual(fs.existsSync(statePath(proj, home)), false, 'no ghost state under the other project\'s slug');
    assert.ok(fs.existsSync(statePath(proj2, home)), 'state followed to proj2\'s memory-dir sibling');
  } finally { clean(home, proj, proj2); }
});

test('(e) slug-rot fail-safe: a never-seen project (derived dir unresolvable/empty) yields {} → a fresh provisional floor, never a crash', () => {
  const { home, proj } = sandbox();
  try {
    assert.doesNotThrow(() => statePath(proj, home), 'statePath never throws on an absent memory dir');
    assert.deepStrictEqual(loadState(proj, home), {}, 'no state anywhere → empty, not a throw');
    const r = ensureProvisionalFloor(home, proj, 12000, 1);
    assert.deepStrictEqual(r, { floorTokens: 12000, provisional: true }, 'a fresh provisional floor is stamped (0j) — the bootstrap path holds under slug-rot');
  } finally { clean(home, proj); }
});

test('(f) config file untouched by migration: ~/.claude/.coalwash.json is byte-identical after a relocation write', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const cfgPath = path.join(home, '.claude', '.coalwash.json');
    const cfgBody = JSON.stringify({ coalwashMode: 'auto', fullPercent: 6 });
    fs.writeFileSync(cfgPath, cfgBody, 'utf8');
    seedOldRoot(home, [[proj, { leanFloorTokens: 5000 }]], { stateSchema: STATE_SCHEMA });
    recordStamp(home, proj, 100, 1); // relocates state + drops the old-root file
    assert.strictEqual(fs.readFileSync(cfgPath, 'utf8'), cfgBody, 'the user CONFIG is never touched by the state migration');
  } finally { clean(home, proj); }
});

test('(g) update stamp → coal/coalwash/: write lands there + drops the old root stamp; read migrates old→new', () => {
  const { home, proj } = sandbox();
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-empty-'));
  try {
    // old stamp only → read finds it via fallback
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(oldUpdateStampPath(home), '111', 'utf8');
    assert.strictEqual(readUpdateStamp(home), 111, 'reads the old stamp via fallback');

    // write relocates it to coal/ and deletes the old one
    writeUpdateStamp(222, home);
    assert.strictEqual(updateStampPath(home), path.join(home, '.claude', 'coal', 'coalwash', 'update-check'));
    assert.ok(fs.existsSync(updateStampPath(home)), 'new stamp at coal/coalwash/');
    assert.strictEqual(fs.existsSync(oldUpdateStampPath(home)), false, 'old root stamp deleted (no-old-version-leftover)');
    assert.strictEqual(readUpdateStamp(home), 222, 'reads the new stamp');
    assert.strictEqual(readUpdateStamp(empty), 0, 'neither stamp → 0');
  } finally { clean(home, proj, empty); }
});

// ---------------------------------------------------------------------------
// cached verdict (beta.8 #2 — the Stop-hook cache; beta.12 adds overCeiling +
// the payback fields). 0m note: the old `sanitizeVerdict` FULL+economical
// force gate is GONE with the forceMode knob — force at FULL is
// unconditional, keyed on the sanitized CROSSING + the cached reason; the
// conductor tests pin that dispatch end-to-end.
// ---------------------------------------------------------------------------

test('recordVerdict: round-trips through state (incl. overCeiling + payback + hardCeilingTokens fields) and overwrites the previous session', () => {
  const { home, proj } = sandbox();
  try {
    const t1 = Date.now();
    recordVerdict(home, proj, { band: 'FULL', reason: 'absolute-cap', economical: true, fatTokens: 4004, overCeiling: true, perDay: 500, breakEvenDays: 3.2, floorUnmeasured: false, hardCeilingTokens: 36000 }, t1);
    const proj1 = pstate(home, proj);
    assert.strictEqual(proj1.lastVerdict.band, 'FULL');
    assert.strictEqual(proj1.lastVerdict.reason, 'absolute-cap');
    assert.strictEqual(proj1.lastVerdict.economical, true);
    assert.strictEqual(proj1.lastVerdict.fatTokens, 4004);
    assert.strictEqual(proj1.lastVerdict.at, t1);
    assert.strictEqual(proj1.lastVerdict.overCeiling, true);
    assert.strictEqual(proj1.lastVerdict.perDay, 500);
    assert.strictEqual(proj1.lastVerdict.breakEvenDays, 3.2);
    assert.strictEqual(proj1.lastVerdict.floorUnmeasured, undefined, 'task #4: the floor family is GONE from the cache, not defaulted');
    assert.strictEqual(proj1.lastVerdict.hardCeilingTokens, 36000);

    const t2 = t1 + 1000;
    recordVerdict(home, proj, { band: 'LEAN', reason: 'bmi', economical: false, fatTokens: 0, overCeiling: false }, t2);
    const proj2 = pstate(home, proj);
    assert.strictEqual(proj2.lastVerdict.band, 'LEAN', 'the new LEAN verdict overwrote the stale FULL — nothing lingers');
    assert.strictEqual(proj2.lastVerdict.overCeiling, false, 'the hysteresis bit clears with the band');
  } finally { clean(home, proj); }
});

test('recordVerdict: missing/non-finite payback/hardCeilingTokens fields degrade to safe defaults, never throw', () => {
  const { home, proj } = sandbox();
  try {
    recordVerdict(home, proj, { band: 'LEAN', reason: 'bmi' });
    const st = pstate(home, proj).lastVerdict;
    assert.strictEqual(st.overCeiling, false);
    assert.strictEqual(st.perDay, 0);
    assert.strictEqual(st.breakEvenDays, null);
    assert.strictEqual(st.floorUnmeasured, undefined, 'task #4: no floor field, even as a default');
    assert.strictEqual(st.muscleTokens, 0);
    assert.strictEqual(st.demotableTokens, 0);
    assert.strictEqual(st.reorgPerDay, 0);
    assert.strictEqual(st.reorgBreakEvenDays, null);
    assert.strictEqual(st.hardCeilingTokens, 0);
  } finally { clean(home, proj); }
});

test('G2: every corrupt/truncated/empty/wrong-shaped per-project state file self-heals to {} — never throws', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.dirname(statePath(proj, home)), { recursive: true });
    const cases = [
      '', // empty file
      '{"leanFloorTok', // truncated mid-token
      '[1,2,3]', // valid JSON, wrong top-level shape (array)
      '"just a string"',
      '42',
      'null',
      'not json at all { [ garbage',
    ];
    for (const content of cases) {
      fs.writeFileSync(statePath(proj, home), content, 'utf8');
      assert.doesNotThrow(() => loadState(proj, home), `must not throw on: ${JSON.stringify(content)}`);
      const ps = pstate(home, proj);
      assert.strictEqual(sanitizeLeanFloor(ps.leanFloorTokens, 5000), 0, 'no case yields a trusted floor');
    }
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// edge-crossing state (beta.10 — the Stop hook's once-per-crossing gate;
// beta.12 shrinks BAND_RANK to LEAN/OBESE/FULL — the mechanism itself is
// unchanged, band-string-agnostic)
// ---------------------------------------------------------------------------

test('BAND_RANK orders LEAN < OBESE < FULL', () => {
  assert.ok(BAND_RANK.LEAN < BAND_RANK.OBESE);
  assert.ok(BAND_RANK.OBESE < BAND_RANK.FULL);
  assert.strictEqual(BAND_RANK.PLUMP, undefined, 'PLUMP is retired by the band collapse');
});

test('recordCrossing: a rise arms an unconsumed crossing at the new band', () => {
  const { home, proj } = sandbox();
  try {
    recordCrossing(home, proj, 'OBESE', 'LEAN', 1000);
    const st = pstate(home, proj);
    assert.deepStrictEqual(st.lastCrossing, { band: 'OBESE', at: 1000, consumed: false });
  } finally { clean(home, proj); }
});

test('recordCrossing: the "qualifying past" case — no prior band on record defaults to LEAN, so an already-high first scan fires immediately', () => {
  const { home, proj } = sandbox();
  try {
    recordCrossing(home, proj, 'FULL', undefined, 1000); // prevBand undefined -> rank 0 (LEAN)
    assert.strictEqual(pstate(home, proj).lastCrossing.band, 'FULL');
  } finally { clean(home, proj); }
});

test('recordCrossing: same-or-falling band does nothing — an existing pending crossing is left exactly as it was (two SessionStarts, one crossing)', () => {
  const { home, proj } = sandbox();
  try {
    recordCrossing(home, proj, 'OBESE', 'LEAN', 1000);
    recordCrossing(home, proj, 'OBESE', 'OBESE', 2000); // same band again
    let st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing.at, 1000, 'the crossing is not re-armed/overwritten by a same-band repeat');

    recordCrossing(home, proj, 'OBESE', 'FULL', 3000); // falling (FULL -> OBESE) also does nothing
    st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing.at, 1000, 'a falling band never re-arms either');
  } finally { clean(home, proj); }
});

test('recordCrossing: LEAN clears any pending crossing outright', () => {
  const { home, proj } = sandbox();
  try {
    recordCrossing(home, proj, 'OBESE', 'LEAN', 1000);
    assert.ok(pstate(home, proj).lastCrossing);
    recordCrossing(home, proj, 'LEAN', 'OBESE', 2000);
    assert.strictEqual(pstate(home, proj).lastCrossing, undefined);
  } finally { clean(home, proj); }
});

test('sanitizeCrossing: a fresh, non-LEAN, unconsumed crossing is trusted as-is', () => {
  const now = Date.now();
  assert.deepStrictEqual(sanitizeCrossing({ band: 'OBESE', at: now, consumed: false }, now), { band: 'OBESE', at: now });
  assert.deepStrictEqual(sanitizeCrossing({ band: 'FULL', at: now, consumed: false }, now), { band: 'FULL', at: now });
});

test('sanitizeCrossing: any doubt collapses to null — consumed, LEAN, unknown band (incl. the retired PLUMP), malformed shape, or a future timestamp', () => {
  const now = Date.now();
  assert.strictEqual(sanitizeCrossing({ band: 'OBESE', at: now, consumed: true }, now), null, 'consumed never re-emits');
  assert.strictEqual(sanitizeCrossing({ band: 'LEAN', at: now, consumed: false }, now), null, 'LEAN is never a crossing target');
  assert.strictEqual(sanitizeCrossing({ band: 'PLUMP', at: now, consumed: false }, now), null, 'the retired PLUMP band is now unknown -> null');
  assert.strictEqual(sanitizeCrossing({ band: 'GARBAGE', at: now, consumed: false }, now), null);
  assert.strictEqual(sanitizeCrossing({ band: 'OBESE', at: now + 60000, consumed: false }, now), null, 'a future timestamp is never trusted');
  assert.strictEqual(sanitizeCrossing({ band: 'OBESE', consumed: false }, now), null, 'a missing/non-finite at is discarded');
  for (const bad of [null, undefined, {}, [], 'FULL', 42]) {
    assert.doesNotThrow(() => sanitizeCrossing(bad));
    assert.strictEqual(sanitizeCrossing(bad), null, `${JSON.stringify(bad)} must not arm`);
  }
});

test('consumeCrossing: marks a pending crossing consumed; a project with no crossing at all is a harmless no-op', () => {
  const { home, proj } = sandbox();
  try {
    recordCrossing(home, proj, 'OBESE', 'LEAN', 1000);
    assert.strictEqual(consumeCrossing(home, proj, 2000), true);
    const st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing.consumed, true);
    assert.strictEqual(st.lastCrossing.consumedAt, 2000);
    assert.strictEqual(st.lastCrossing.band, 'OBESE', 'the band/at fields survive consumption');
    assert.strictEqual(sanitizeCrossing(st.lastCrossing), null, 'a consumed crossing never re-arms');

    assert.doesNotThrow(() => consumeCrossing(home, proj)); // no lastCrossing at all -> no-op, never throws
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// statOnlyFootprintBytes + the WARP-HOLE STRUCTURAL GATE (beta.13 item 3).
// The design claim ("the stat-only gate is fundamentally cheaper than a full
// re-gauge") is proven STRUCTURALLY below — zero content reads on the cheap
// path vs real content reads on the full path — never by a stopwatch: the
// original PERF-GATE version of this test timed the LIVE REPO as its fixture
// and asserted a >=3x wall-clock ratio, which failed deterministically on
// every CI leg (the dev box's class-B store is gitignored MEMORY.md/CLAUDE.md
// — absent on a CI checkout, so the "full" gauge was as cheap as the stat)
// — a double violation of our own rules: a hermetic-isolation leak (fixture
// = untracked dev-machine state) AND a real-clock ratio in a unit test.
// The measured dev-box numbers stay ON RECORD as engineering data, not a CI
// gate: statOnlyFootprintBytes ~0.13-0.32ms · discoverClassB+measureEntries
// ~6.6-17.9ms on the real CoalWash room (11 always-loaded files), recorded
// 2026-07-11 (see MEMORY.md "WARP-HOLE + WARM COST" / the beta.14 CHANGELOG);
// caliper.mjs's own statOnlyFootprintBytes comment carries the reproduce
// recipe — "the timing itself is deliberately NOT a flaky in-suite
// ms-assertion", which this file now finally conforms to.
// ---------------------------------------------------------------------------

test('statOnlyFootprintBytes: sums current byte sizes for existing paths; a missing path contributes 0 (a legitimate shrink signal, never a throw)', () => {
  const { home, proj } = sandbox();
  try {
    const f1 = path.join(proj, 'a.md');
    const f2 = path.join(proj, 'b.md');
    fs.writeFileSync(f1, 'a'.repeat(100), 'utf8');
    fs.writeFileSync(f2, 'b'.repeat(250), 'utf8');
    assert.strictEqual(statOnlyFootprintBytes([f1, f2]), 350);
    assert.strictEqual(statOnlyFootprintBytes([f1, path.join(proj, 'gone.md')]), 100, 'a gone file contributes 0, never throws');
    assert.strictEqual(statOnlyFootprintBytes([]), 0);
    assert.strictEqual(statOnlyFootprintBytes(null), 0, 'malformed input degrades to 0, never throws');
    assert.strictEqual(statOnlyFootprintBytes(undefined), 0);
  } finally { clean(home, proj); }
});

test('WARP-HOLE STRUCTURAL GATE: statOnlyFootprintBytes opens ZERO file content (stat only) while the full discoverClassB+measureEntries re-gauge DOES read content — the machine-independent reason the full pass is delta-gated', () => {
  const { home, proj } = sandbox();
  const realReadFileSync = fs.readFileSync;
  const realReadSync = fs.readSync;
  try {
    // Hermetic fixture store — never the live repo (its class-B files are
    // gitignored and absent on CI). A project-level CLAUDE.md is an
    // always-loaded class-B entry on any machine; the home/.claude dir is
    // the platform marker discoverClassB's detection needs (the cli.test
    // sandbox idiom).
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), 'a'.repeat(4096), 'utf8');
    const disc = discoverClassB({ projectRoot: proj, home });
    const alwaysPaths = disc.entries.filter((e) => e.alwaysLoaded).map((e) => e.path);
    assert.ok(alwaysPaths.length > 0, 'fixture self-check: the sandbox store has an always-loaded set');
    const expectedBytes = alwaysPaths.reduce((s, p) => s + fs.statSync(p).size, 0);

    // Instrument content reads: node:fs's default export is a shared
    // singleton, so counting through it observes caliper.mjs/class-b.mjs's
    // own calls. The wrapper still delegates — nothing can break under it.
    let contentReads = 0;
    fs.readFileSync = (...args) => { contentReads++; return realReadFileSync(...args); };
    // CWK-137: content is now read through the bounded open/fstat/readSync reader, so
    // readSync is a content read too. Counting BOTH primitives widens what the gate
    // observes; the stat-only half must still see zero of either.
    fs.readSync = (...args) => { contentReads++; return realReadSync(...args); };

    // The CHEAP half: the stat-only gate must produce the correct byte total
    // WITHOUT a single content read — that absence is the structural core of
    // the ">=Nx cheaper" claim (stat = metadata; the full pass pays file
    // opens + content decode), valid on any machine, no clock involved.
    contentReads = 0;
    const bytes = statOnlyFootprintBytes(alwaysPaths);
    assert.strictEqual(contentReads, 0, 'the stat-only gate NEVER opens content — this is what keeps it inside the Phoenix #3 per-turn budget');
    assert.strictEqual(bytes, expectedBytes, 'and it still returns the correct byte total from stats alone');

    // The EXPENSIVE half: the full re-gauge genuinely reads content on the
    // SAME fixture — the cost class the WARP-HOLE delta gate exists to avoid
    // paying unconditionally on every Stop tick.
    contentReads = 0;
    const d2 = discoverClassB({ projectRoot: proj, home });
    measureEntries(d2.entries, { readBudgetBytes: 262144, withGzip: false });
    assert.ok(contentReads > 0, `the full discoverClassB+measureEntries pass DOES read content (observed ${contentReads} reads) — structurally heavier than the stat gate on the same store`);
  } finally {
    fs.readFileSync = realReadFileSync;
    fs.readSync = realReadSync;
    clean(home, proj);
  }
});

// ---------------------------------------------------------------------------
// gaugeVerdict — the shared "measurement -> verdict + economics" composition
// (beta.13 item 3): SessionStart and the Stop hook's gated re-gauge both call
// this instead of re-deriving the sanitize->bandVerdict->breakEven glue by
// hand at a second call site.
// ---------------------------------------------------------------------------

// task #4 fixtures: a measure whose certain fat is CARRIED IN, mirroring what
// measureEntries now accumulates from the texts it reads. The retier ENVELOPE
// is passed explicitly (the conductor resolves it from config; absent =>
// condition 2b fails closed and the wizard ask cannot arm).
const ENV = { targetTokens: 4125, armAt: 4950, disarmAt: 3712, fillCeiling: 3712 };
function measureOf({ footprint, mechFat = 0, indexBytes = 0, indexChars = indexBytes, indexLines = 0, total = footprint }) {
  return {
    alwaysLoaded: { tokensEst: footprint, bytes: footprint * 4 },
    index: { bytes: indexBytes, chars: indexChars, lines: indexLines },
    mechFat: { tokensEst: mechFat, dupTokens: mechFat, blankTokens: 0 },
    totalTokensEst: total,
  };
}

test('gaugeVerdict: LEAN never computes payback numbers (matches the pre-refactor SessionStart gating exactly)', () => {
  const gv = gaugeVerdict({ measure: measureOf({ footprint: 200, mechFat: 0 }), envelope: ENV });
  assert.strictEqual(gv.verdict.band, 'LEAN');
  assert.strictEqual(gv.economical, false);
  assert.strictEqual(gv.perDay, 0);
  assert.strictEqual(gv.breakEvenDays, null);
});

test('gaugeVerdict (task #4 condition 2): FULL/economic needs BOTH break-evens — certain fat alone is NOT enough to arm the wizard ask', () => {
  // stamps modelling ~4 sessions/day so BOTH carries clear the run cost when
  // their masses are real (the demotable mass is bounded by the CC index cap,
  // so at 1 session/day it could never out-carry a 60k run cost — the proof
  // needs a real usage rate, which is exactly what the stamps ring measures).
  const now = Date.now();
  const day = 86400000;
  const stamps = Array.from({ length: 20 }, (_, i) => ({ t: now - 5 * day + i * ((5 * day) / 20) }));

  // Big certain fat, lean store -> condition 2a passes easily. Index under the
  // envelope's arm mark -> demotable 0 -> condition 2b FAILS -> the band stays
  // OBESE (auto-Quick), never FULL/economic, never the ask.
  const fatOnly = gaugeVerdict({ measure: measureOf({ footprint: 20000, mechFat: 10000 }), envelope: ENV, stamps });
  assert.strictEqual(fatOnly.verdict.band, 'OBESE', 'one proof is not two: fat pays, reorg does not -> no wizard-ask band');
  assert.strictEqual(fatOnly.economical, false);
  assert.ok(fatOnly.perDay > 0, 'payback numbers ARE computed for OBESE (queue 0c)');

  // Same store with the index over the envelope's arm mark -> demotable mass
  // is real -> BOTH proofs hold -> FULL/economic.
  const both = gaugeVerdict({ measure: measureOf({ footprint: 20000, mechFat: 10000, indexBytes: 24 * 1024 }), envelope: ENV, stamps });
  assert.strictEqual(both.verdict.band, 'FULL');
  assert.strictEqual(both.verdict.reason, 'economic');
  assert.strictEqual(both.economical, true);
  assert.ok(both.demotableTokens > 0, 'the demotable mass is measured, not asserted');
  assert.ok(both.reorgPerDay > 0, 'the reorg proof carries its own shown numbers');

  // And the mirror hole: huge demotable muscle but ~no certain fat -> 2b
  // passes, 2a fails -> no arm at all (the fat Schmitt never armed) -> LEAN.
  const reorgOnly = gaugeVerdict({ measure: measureOf({ footprint: 20000, mechFat: 0, indexBytes: 24 * 1024 }), envelope: ENV, stamps });
  assert.strictEqual(reorgOnly.verdict.band, 'LEAN', 'no certain fat -> nothing arms; demotable alone never manufactures an ask');
});

test('gaugeVerdict: an ABSENT envelope fails condition 2b closed — the wizard ask cannot arm on a missing input', () => {
  const gv = gaugeVerdict({ measure: measureOf({ footprint: 20000, mechFat: 10000, indexBytes: 24 * 1024 }) }); // no envelope
  assert.strictEqual(gv.demotableTokens, 0);
  assert.strictEqual(gv.economical, false, 'a missing input must never manufacture an ask — fail toward silence');
  assert.strictEqual(gv.verdict.band, 'OBESE');
});

test('gaugeVerdict: FULL(externalize) never computes payback numbers (a wash cannot help ~all-muscle over capacity)', () => {
  const gv = gaugeVerdict({ measure: measureOf({ footprint: CAPACITY_TOKENS + 200, mechFat: 0 }), envelope: ENV });
  assert.strictEqual(gv.verdict.band, 'FULL');
  assert.strictEqual(gv.verdict.reason, 'externalize');
  assert.strictEqual(gv.economical, false);
  assert.strictEqual(gv.perDay, 0);
  assert.strictEqual(gv.breakEvenDays, null);
});

test('gaugeVerdict ACCEPTANCE (task #4, end-to-end): the all-muscle live sequence stays LEAN through the FULL composition, hysteresis threaded', () => {
  const sequence = [65066, 57794, 66332, 68083];
  let wasOver = false, wasEconLatched = false;
  for (const footprint of sequence) {
    const gv = gaugeVerdict({ measure: measureOf({ footprint, mechFat: 0, total: footprint * 16 }), wasOver, wasEconLatched, envelope: ENV });
    assert.strictEqual(gv.verdict.band, 'LEAN', 'all-muscle at ' + footprint + ' must be silent through gaugeVerdict too');
    wasOver = gv.verdict.over;
    wasEconLatched = gv.verdict.econLatched;
  }
});

// ---------------------------------------------------------------------------
// 0g Q1/Q2/Q3 survive on the new axis: FULL/economic ⊂ armed (Q1), the
// per-episode latch + its CONTINUOUS escape (Q2 — Quick removes the measured
// fat, the band falls to LEAN by measurement, no stamp), the capacity wall's
// wash-first/externalize split (Q3).
// ---------------------------------------------------------------------------

test('0g Q1: the combined economic proof while the fat Schmitt is armed lands FULL/economic and sets the latch', () => {
  const v = bandVerdict({ footprintTokens: 15020, mechFatTokens: 5000, economical: true });
  assert.strictEqual(v.band, 'FULL');
  assert.strictEqual(v.reason, 'economic');
  assert.strictEqual(v.over, true, 'FULL ⊂ OBESE: the fat Schmitt itself is armed');
  assert.strictEqual(v.econLatched, true, 'the per-episode latch sets at the arm');
});

test('0g Q1: the economic test alone NEVER fires un-armed — no LEAN→FULL jump for a tiny-fat-heavy-use store', () => {
  const under = bandVerdict({ footprintTokens: 11000, mechFatTokens: FAT_ARM_TOKENS - 1, economical: true });
  assert.strictEqual(under.band, 'LEAN');
  assert.strictEqual(under.econLatched, false);
  const deadZoneUnarmed = bandVerdict({ footprintTokens: 13500, mechFatTokens: Math.round((FAT_ARM_TOKENS + FAT_REARM_TOKENS) / 2), wasOver: false, economical: true });
  assert.strictEqual(deadZoneUnarmed.band, 'LEAN', 'the dead zone never arms fresh, economics notwithstanding');
});

test('0g: the OBESE zone is armed-but-not-economical (chronic-chubby is CORRECT — carry < wash)', () => {
  const v = bandVerdict({ footprintTokens: 15020, mechFatTokens: 5000, economical: false });
  assert.strictEqual(v.band, 'OBESE');
  assert.strictEqual(v.reason, 'fat');
  assert.strictEqual(v.econLatched, false);
});

test('0g Q2: the latch holds FULL through an armed session whose fresh proof dipped (boundary drift never flaps the band)', () => {
  const midZone = Math.round((FAT_ARM_TOKENS + FAT_REARM_TOKENS) / 2);
  const held = bandVerdict({ footprintTokens: 13500, mechFatTokens: midZone, wasOver: true, economical: false, wasEconLatched: true });
  assert.strictEqual(held.band, 'FULL');
  assert.strictEqual(held.reason, 'economic');
  assert.strictEqual(held.econLatched, true, 'the latch persists through the dip');
  const control = bandVerdict({ footprintTokens: 13500, mechFatTokens: midZone, wasOver: true, economical: false, wasEconLatched: false });
  assert.strictEqual(control.band, 'OBESE', 'without the latch the same dip would drop the band — the latch is the anti-flap');
});

test('0g Q2: the latch falls with the Schmitt — LEAN (the CONTINUOUS episode reset: Quick removed the measured fat) clears it, no stamp involved', () => {
  const v = bandVerdict({ footprintTokens: 11000, mechFatTokens: FAT_REARM_TOKENS, wasOver: true, economical: true, wasEconLatched: true });
  assert.strictEqual(v.band, 'LEAN');
  assert.strictEqual(v.over, false);
  assert.strictEqual(v.econLatched, false, 'LEAN writes the latch false — the episode is over, by MEASUREMENT');
});

test('0g Q3: capHit+armed stays FULL/absolute-cap (wash-first) and still carries the latch when the economic condition holds', () => {
  const v = bandVerdict({ footprintTokens: CAPACITY_TOKENS + 100, mechFatTokens: 5000, economical: true });
  assert.strictEqual(v.band, 'FULL');
  assert.strictEqual(v.reason, 'absolute-cap');
  assert.strictEqual(v.econLatched, true);
});

test('0g Q3: externalize (capHit while un-armed, ~all-muscle) never latches, even against a mistakenly-true economical', () => {
  const v = bandVerdict({ footprintTokens: CAPACITY_TOKENS + 100, mechFatTokens: 0, economical: true });
  assert.strictEqual(v.band, 'FULL');
  assert.strictEqual(v.reason, 'externalize');
  assert.strictEqual(v.econLatched, false);
});

test('0g gaugeVerdict: a LATCHED session whose fresh proof dipped keeps the BAND but not the FORCE — economical reflects the fresh numbers only', () => {
  // fat in the dead zone (armed via wasOver), latch carried, fresh proof
  // false (fat too small to pay) -> band FULL/economic, force disarmed.
  const midZone = Math.round((FAT_ARM_TOKENS + FAT_REARM_TOKENS) / 2);
  const gv = gaugeVerdict({ measure: measureOf({ footprint: 13500, mechFat: midZone, total: 200000 }), wasOver: true, wasEconLatched: true, envelope: ENV });
  assert.strictEqual(gv.verdict.band, 'FULL');
  assert.strictEqual(gv.verdict.reason, 'economic');
  assert.strictEqual(gv.economical, false, 'the FORCE needs the fresh combined proof; the latch holds only the BAND');
});

test('0g: recordVerdict round-trips econLatched, and a LEAN overwrite clears it (the episode reset in state)', () => {
  const { home, proj } = sandbox();
  try {
    recordVerdict(home, proj, { band: 'FULL', reason: 'economic', economical: true, fatTokens: 6000, overCeiling: true, econLatched: true }, 1000);
    assert.strictEqual(pstate(home, proj).lastVerdict.econLatched, true);
    recordVerdict(home, proj, { band: 'LEAN', reason: 'bmi', economical: false, fatTokens: 0, overCeiling: false, econLatched: false }, 2000);
    const st = pstate(home, proj).lastVerdict;
    assert.strictEqual(st.econLatched, false, 'LEAN writes the latch false');
    recordVerdict(home, proj, { band: 'LEAN', reason: 'bmi' }, 3000);
    assert.strictEqual(pstate(home, proj).lastVerdict.econLatched, false, 'a missing econLatched degrades to false, never undefined/throw');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// 0j "BMI ON AT INSTALL — provisional floor" (MEMORY.md): the first gauge of
// a never-seen store stamps a PROVISIONAL floor = the current footprint, so
// BMI is live from day one; it never ratchets; only setLeanFloor (a
// gate-passed clean) overwrites it; FLOOR_MIN and the WALL are unchanged.
// ---------------------------------------------------------------------------

test('0j ensureProvisionalFloor (LEGACY state writer): a never-seen store stamps floor = footprint with the provisional flag — and the gauge NO LONGER reads it (task #4)', () => {
  const { home, proj } = sandbox();
  try {
    const r = ensureProvisionalFloor(home, proj, 10000, 1000);
    assert.deepStrictEqual(r, { floorTokens: 10000, provisional: true });
    const st = pstate(home, proj);
    assert.strictEqual(st.leanFloorTokens, 10000);
    assert.strictEqual(st.leanFloorProvisional, true);
    assert.strictEqual(st.leanFloorAt, 1000);

    // task #4: the gauge measures fat/muscle from content — a day-one
    // all-muscle store is BMI 1.00 by MEASUREMENT (mechFat 0), not because a
    // provisional stamp happens to equal the footprint; the stamped floor is
    // not an input to gaugeVerdict at all any more.
    const measure = { alwaysLoaded: { tokensEst: 10000, bytes: 40000 }, index: { bytes: 0, lines: 0 }, mechFat: { tokensEst: 0, dupTokens: 0, blankTokens: 0 }, totalTokensEst: 10000 };
    const gv = gaugeVerdict({ measure });
    assert.strictEqual(gv.verdict.band, 'LEAN');
    assert.strictEqual(gv.verdict.bmi, 1, 'BMI 1.00 on day one — measured, never stamped');
  } finally { clean(home, proj); }
});

test('0j: the provisional floor NEVER ratchets — a later, bigger gauge returns the original stamp untouched', () => {
  const { home, proj } = sandbox();
  try {
    ensureProvisionalFloor(home, proj, 10000, 1000);
    const later = ensureProvisionalFloor(home, proj, 25000, 2000); // store grew — the baseline must not follow
    assert.deepStrictEqual(later, { floorTokens: 10000, provisional: true });
    assert.strictEqual(pstate(home, proj).leanFloorTokens, 10000);
  } finally { clean(home, proj); }
});

test('0j: an existing REAL floor passes through untouched (no stamp, no flag) — and a poisoned raw floor is likewise never clobbered', () => {
  const { home, proj } = sandbox();
  try {
    setLeanFloor(home, proj, 8000, 500);
    const r = ensureProvisionalFloor(home, proj, 12000, 1000);
    assert.deepStrictEqual(r, { floorTokens: 8000, provisional: false });
    assert.notStrictEqual(pstate(home, proj).leanFloorProvisional, true);

    // Poisoned floor on file: read-time sanitizing discards it downstream,
    // but the STAMPING site must not overwrite it (setLeanFloor's job alone).
    setLeanFloor(home, proj, 999999999, 600);
    const p = ensureProvisionalFloor(home, proj, 12000, 1100);
    assert.strictEqual(p.floorTokens, 999999999, 'returned raw — sanitizeLeanFloor handles trust at read');
    assert.strictEqual(p.provisional, false);
  } finally { clean(home, proj); }
});

test('0j: setLeanFloor (a gate-passed clean) overwrites the provisional floor AND clears the flag', () => {
  const { home, proj } = sandbox();
  try {
    ensureProvisionalFloor(home, proj, 10000, 1000);
    setLeanFloor(home, proj, 7000, 2000);
    const st = pstate(home, proj);
    assert.strictEqual(st.leanFloorTokens, 7000);
    assert.strictEqual(st.leanFloorProvisional, undefined, 'the real clean cleared the provisional flag');
    // ...and the now-real floor is passthrough for every later gauge.
    assert.deepStrictEqual(ensureProvisionalFloor(home, proj, 30000, 3000), { floorTokens: 7000, provisional: false });
  } finally { clean(home, proj); }
});

test('0j: a footprint under FLOOR_MIN_TOKENS stamps nothing — the tiny-store guard unchanged', () => {
  const { home, proj } = sandbox();
  try {
    const r = ensureProvisionalFloor(home, proj, FLOOR_MIN_TOKENS - 1, 1000);
    assert.deepStrictEqual(r, { floorTokens: 0, provisional: false });
    assert.strictEqual(pstate(home, proj).leanFloorTokens, undefined, 'nothing written');
    // exactly at the minimum IS stamped (mirrors bandVerdict's own boundary)
    assert.deepStrictEqual(ensureProvisionalFloor(home, proj, FLOOR_MIN_TOKENS, 2000), { floorTokens: FLOOR_MIN_TOKENS, provisional: true });
  } finally { clean(home, proj); }
});

test('task #4 retires the 0j provisional-baseline hedge: day one and day 100 are the SAME gauge — the externalize diagnosis is MEASURED, never inferred from a baseline', () => {
  // The old rule ("a provisional baseline can never certify externalize —
  // pre-existing fat may be baked into it") existed because "all muscle" was
  // an INFERENCE from a stamped floor equal to the footprint. There is no
  // baseline to bake anything into now: certain fat is measured from content
  // at every gauge, so a store with mechFat 0 at the capacity line IS
  // provably ~all-certain-muscle on day one exactly as on day 100, and the
  // externalize advice is correct immediately. The hedge's real concern
  // (semantic fat invisible to code) is unchanged — and unchanged EITHER
  // way: no floor stamp ever measured semantic fat either.
  const dayOne = bandVerdict({ footprintTokens: CAPACITY_TOKENS + 200, mechFatTokens: 0 });
  assert.strictEqual(dayOne.band, 'FULL');
  assert.strictEqual(dayOne.reason, 'externalize');
  // and with measured certain fat present, the same line reads wash-first —
  // the split follows the MEASUREMENT, no day-one special case in either direction.
  const withFat = bandVerdict({ footprintTokens: CAPACITY_TOKENS + 200, mechFatTokens: FAT_ARM_TOKENS });
  assert.strictEqual(withFat.reason, 'absolute-cap');
});

// ---------------------------------------------------------------------------
// 0o "SUBAGENT BLIND SPOT" — recordSubSpawn (the TRUE-BILL COUNTER) + the
// recordStamp session-boundary reset. Write-only bookkeeping; the cost is
// the CACHED verdict's alwaysLoadedBytes only, never a re-gauge.
// ---------------------------------------------------------------------------

test('0o recordSubSpawn: increments the counter and accumulates the CACHED parcel cost; a never-gauged project counts the spawn at cost 0', () => {
  const { home, proj } = sandbox();
  try {
    // Never gauged: no lastVerdict -> spawn counted, cost 0 (never compute).
    recordSubSpawn(home, proj, 1000);
    let st = pstate(home, proj);
    assert.strictEqual(st.subSpawns, 1);
    assert.strictEqual(st.subParcelTokensAccum, 0);

    // Gauge caches the parcel baseline -> later spawns bill it.
    recordVerdict(home, proj, { band: 'LEAN', reason: 'bmi', alwaysLoadedBytes: 40000 }, 2000); // ~10000 tok
    recordSubSpawn(home, proj, 3000);
    recordSubSpawn(home, proj, 4000);
    st = pstate(home, proj);
    assert.strictEqual(st.subSpawns, 3, 'N spawns = N silent increments');
    assert.strictEqual(st.subParcelTokensAccum, 20000, 'two billed spawns x 10000 tok cached parcel (the first was cost-0)');
    assert.strictEqual(st.lastSubSpawnAt, 4000);
  } finally { clean(home, proj); }
});

test('0o session boundary: recordStamp (the once-per-session gauge heartbeat) RESETS the spawn counters — a session figure, never a lifetime ledger', () => {
  const { home, proj } = sandbox();
  try {
    recordVerdict(home, proj, { band: 'LEAN', reason: 'bmi', alwaysLoadedBytes: 4000 }, 500);
    recordSubSpawn(home, proj, 1000);
    recordSubSpawn(home, proj, 1100);
    assert.strictEqual(pstate(home, proj).subSpawns, 2);

    recordStamp(home, proj, 1000, 2000); // the next session's first gauge
    const st = pstate(home, proj);
    assert.strictEqual(st.subSpawns, undefined, 'counters cleared at the session boundary');
    assert.strictEqual(st.subParcelTokensAccum, undefined);
    assert.ok(st.stamps.length >= 1, 'the stamp itself still lands');

    // ...and the new session accumulates fresh.
    recordSubSpawn(home, proj, 3000);
    assert.strictEqual(pstate(home, proj).subSpawns, 1);
  } finally { clean(home, proj); }
});

test('0o recordSubSpawn: corrupt counter values self-heal (non-numeric -> restart from 0+1), never throw', () => {
  const { home, proj } = sandbox();
  try {
    recordStamp(home, proj, 100, 500); // create the per-project file
    const raw = JSON.parse(fs.readFileSync(statePath(proj, home), 'utf8'));
    raw.subSpawns = 'garbage';
    raw.subParcelTokensAccum = null;
    fs.writeFileSync(statePath(proj, home), JSON.stringify(raw), 'utf8');
    assert.doesNotThrow(() => recordSubSpawn(home, proj, 1000));
    const after = pstate(home, proj);
    assert.strictEqual(after.subSpawns, 1, 'garbage collapses to a fresh count');
    assert.strictEqual(after.subParcelTokensAccum, 0);
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// markQuickTried (0e "THE OBESE LOOP")
// ---------------------------------------------------------------------------

test('markQuickTried: sets quickTried + quickTriedAt, persists', () => {
  const { home, proj } = sandbox();
  try {
    markQuickTried(home, proj, 1234);
    const st = pstate(home, proj);
    assert.strictEqual(st.quickTried, true);
    assert.strictEqual(st.quickTriedAt, 1234);
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// recordCrossing's escalation-arm branch (0f "AUTHORITATIVE 3-FLOW",
// MEMORY.md — SUPERSEDES 0e "THE OBESE LOOP": same growth-gated mechanism,
// trigger band relocated OBESE->FULL. OBESE never arms an escalation any
// more — 0d makes it auto-Quick-silent, full stop). Additive to the existing
// rise-arm behavior above, which stays byte-for-byte unchanged (every
// pre-existing recordCrossing/sanitizeCrossing test above still passes
// UNMODIFIED — quickTried defaults false, so the branch is inert unless
// explicitly opted into).
// ---------------------------------------------------------------------------

test('recordCrossing: OBESE persisting (same band, no rise) with quickTried+growth NEVER escalates any more — 0f moved the trigger band to FULL (0d: OBESE is auto-Quick-silent only)', () => {
  const { home, proj } = sandbox();
  try {
    recordCrossing(home, proj, 'OBESE', 'OBESE', 1000, { quickTried: true, fatTokens: 500 });
    assert.strictEqual(pstate(home, proj).lastCrossing, undefined, 'OBESE never arms an escalation crossing, no matter quickTried/growth');
  } finally { clean(home, proj); }
});

test('recordCrossing: OBESE reached again on a FALL (e.g. settling back from FULL) with quickTried+growth also never escalates — 0f', () => {
  const { home, proj } = sandbox();
  try {
    recordCrossing(home, proj, 'OBESE', 'FULL', 1000, { quickTried: true, fatTokens: 700 }); // a FALL, not a rise
    assert.strictEqual(pstate(home, proj).lastCrossing, undefined);
  } finally { clean(home, proj); }
});

test('recordCrossing: after a PLAIN force is consumed (case-b Quick ran, quickTried set) a still-over FULL arms the wizard ESCALATION — force-THEN-ask (0f\'s sole ask site)', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'FULL', at: 500 }); // a plain force just ran + was consumed
    recordCrossing(home, proj, 'FULL', 'FULL', 1000, { quickTried: true, fatTokens: 500 });
    const st = pstate(home, proj);
    assert.deepStrictEqual(st.lastCrossing, { band: 'FULL', at: 1000, consumed: false, escalation: true });
    assert.strictEqual(st.lastEscalationFat, 500);
  } finally { clean(home, proj); }
});

test('recordCrossing: FULL persisting WITHOUT quickTried stays inert — the wizard leg cannot arm until a force-run has actually tried Quick first', () => {
  const { home, proj } = sandbox();
  try {
    recordCrossing(home, proj, 'FULL', 'FULL', 1000, { quickTried: false, fatTokens: 500 });
    assert.strictEqual(pstate(home, proj).lastCrossing, undefined);
  } finally { clean(home, proj); }
});

test('recordCrossing: after the ask is armed, a plateau at the same fat stays SILENT — never a clock/re-nag on unchanged fat', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'FULL', at: 500 }); // post-force
    recordCrossing(home, proj, 'FULL', 'FULL', 1000, { quickTried: true, fatTokens: 500 }); // ASK arms escalation, lastEscalationFat=500
    consumeCrossing(home, proj, 1100); // user "later" — the escalation is consumed
    recordCrossing(home, proj, 'FULL', 'FULL', 2000, { quickTried: true, fatTokens: 500 }); // same fat, later tick
    assert.strictEqual(pstate(home, proj).lastCrossing.at, 1000, 'flat fat never re-arms');
    recordCrossing(home, proj, 'FULL', 'FULL', 3000, { quickTried: true, fatTokens: 480 }); // fat SHRANK slightly
    assert.strictEqual(pstate(home, proj).lastCrossing.at, 1000, 'a shrink never re-arms either');
  } finally { clean(home, proj); }
});

test('0m: the FIRST ask of an episode arms after the day-one force at fat≡0 (over-wall store: provisional floor = footprint, fat≡0; "force → still over → the ONE ask" is unconditional at the first ask)', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'FULL', at: 500 }); // the day-one force ran + was consumed
    recordCrossing(home, proj, 'FULL', 'FULL', 1000, { quickTried: true, fatTokens: 0 });
    let st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing.escalation, true, 'first ask arms at any fat, 0 included');
    assert.strictEqual(st.lastEscalationFat, 0, 'the flagged level is recorded, 0 included');
    // ...consumed, then an unchanged fat-0 plateau never re-arms.
    consumeCrossing(home, proj, 1500);
    recordCrossing(home, proj, 'FULL', 'FULL', 2000, { quickTried: true, fatTokens: 0 });
    assert.strictEqual(pstate(home, proj).lastCrossing.at, 1000, 'a fat-0 plateau after the first ask stays silent — growth (past 0) is the only re-arm');
    // Genuine growth past the flagged 0 re-arms — FORCE FIRST (a PLAIN crossing, USER decision B), the ask follows after.
    recordCrossing(home, proj, 'FULL', 'FULL', 3000, { quickTried: true, fatTokens: 50 });
    st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing.at, 3000, 'genuine growth past the flagged level re-arms');
    assert.notStrictEqual(st.lastCrossing.escalation, true, 'growth re-arms a PLAIN force first — the free sweep re-runs before any ask');
  } finally { clean(home, proj); }
});

test('recordCrossing: fat GROWING past the last-asked level re-arms — FORCE first (a PLAIN crossing), the ask follows (USER decision B — the growth-rate frequency rule)', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'FULL', at: 400 }); // post-force
    recordCrossing(home, proj, 'FULL', 'FULL', 1000, { quickTried: true, fatTokens: 500 }); // ASK → escalation, lastEscalationFat=500
    // consumed at emission (the Stop hook's own discipline).
    consumeCrossing(home, proj, 1500);
    recordCrossing(home, proj, 'FULL', 'FULL', 2000, { quickTried: true, fatTokens: 900 }); // genuinely more fat
    const st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing.at, 2000, 'growth past the last-asked level re-arms');
    assert.strictEqual(st.lastCrossing.consumed, false);
    assert.notStrictEqual(st.lastCrossing.escalation, true, 'a PLAIN force crossing — the free sweep re-runs on the new lump first');
    assert.strictEqual(st.lastEscalationFat, 500, 'lastEscalationFat only climbs when the ASK next fires (after the force)');
  } finally { clean(home, proj); }
});

test('recordCrossing: a still-PENDING (unconsumed) crossing is never clobbered by a later same-band check', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'FULL', at: 400 }); // post-force
    recordCrossing(home, proj, 'FULL', 'FULL', 1000, { quickTried: true, fatTokens: 500 }); // arms a PENDING escalation (unconsumed)
    recordCrossing(home, proj, 'FULL', 'FULL', 5000, { quickTried: true, fatTokens: 9000 }); // huge growth, but the escalation is still pending
    const st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing.at, 1000, 'a pending, undelivered crossing is left exactly as it is — the "never re-arm a pending crossing" rule holds');
  } finally { clean(home, proj); }
});

test('recordCrossing: LEAN clears quickTried + lastEscalationFat too (the episode reset — a future rise gets a fresh, unconditional auto-Quick attempt)', () => {
  const { home, proj } = sandbox();
  try {
    recordCrossing(home, proj, 'FULL', 'FULL', 1000, { quickTried: true, fatTokens: 500 });
    markQuickTried(home, proj, 1000);
    recordCrossing(home, proj, 'LEAN', 'FULL', 2000);
    const st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing, undefined);
    assert.strictEqual(st.quickTried, undefined);
    assert.strictEqual(st.lastEscalationFat, undefined);
  } finally { clean(home, proj); }
});

test('recordCrossing: a plain rise-arm keeps the EXACT pre-existing 2-key shape even when quickTried happens to be true (rise takes priority; not conflated with escalation)', () => {
  const { home, proj } = sandbox();
  try {
    recordCrossing(home, proj, 'FULL', 'OBESE', 1000, { quickTried: true, fatTokens: 4000 }); // a genuine rise
    assert.deepStrictEqual(pstate(home, proj).lastCrossing, { band: 'FULL', at: 1000, consumed: false });
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// rc.2 THE STRANDED-CONSUMED-CROSSING UN-STRAND — a fresh session on a
// still-nudge-band store carrying a CONSUMED crossing re-arms (a new offer
// opportunity), the same no-nag growth gate as escalation. Fixes the live
// dev-room strand: a pre-0m consumed crossing (force never ran → quickTried
// unset → the escalation branch unreachable) had no path to re-arm.
// ---------------------------------------------------------------------------

// Seed a consumed crossing directly (the state a prior session's Stop leaves).
// Stamps the CURRENT schema so loadState treats it as an on-version store (these
// tests exercise the recordCrossing re-arm, not the schema migration).
function seedConsumed(home, proj, cross, extra = {}) {
  seedProj(home, proj, { lastCrossing: { consumed: true, ...cross }, ...extra });
}

test('rc.2 (a) THE LIVE REPRO: a consumed FULL crossing from an EARLIER session with NO session id + NO quickTried (pre-0m) → a new session still FULL with GROWN fat RE-ARMS (the un-strand)', () => {
  const { home, proj } = sandbox();
  try {
    // The 19:05 crossing: consumed via "later", no session recorded, force
    // never ran (no quickTried, no lastEscalationFat).
    seedConsumed(home, proj, { band: 'FULL', at: 1000 }); // no session field
    // 23:10, a NEW session, still FULL, fat grew (5189).
    recordCrossing(home, proj, 'FULL', 'FULL', 2000, { fatTokens: 5189, session: 'sess-B' });
    const st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing.consumed, false, 're-armed: a fresh unconsumed crossing');
    assert.strictEqual(st.lastCrossing.band, 'FULL');
    assert.strictEqual(st.lastCrossing.at, 2000);
    assert.strictEqual(st.lastCrossing.session, 'sess-B', 'the re-armed crossing records the current session');
    assert.notStrictEqual(st.lastCrossing.escalation, true, 're-arm is a PLAIN crossing → the normal FULL force flow, not the wizard escalation');
  } finally { clean(home, proj); }
});

test('rc.2 (b) SAME session, consumed crossing → NO re-arm (no-nag intact — a same-session re-run never re-offers)', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'FULL', at: 1000, session: 'sess-A' });
    recordCrossing(home, proj, 'FULL', 'FULL', 2000, { fatTokens: 9999, session: 'sess-A' }); // same session, big fat
    const st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing.consumed, true, 'still consumed — no re-arm within the same session');
    assert.strictEqual(st.lastCrossing.at, 1000, 'untouched');
  } finally { clean(home, proj); }
});

test('rc.2 (c) NEW session but fat NOT grown past the last-flagged level (plateau) → NO re-arm (the sacred no-nag guard)', () => {
  const { home, proj } = sandbox();
  try {
    // A FLAGGED store: a prior escalation recorded lastEscalationFat = 500.
    seedConsumed(home, proj, { band: 'FULL', at: 1000, session: 'sess-A' }, { lastEscalationFat: 500 });
    recordCrossing(home, proj, 'FULL', 'FULL', 2000, { fatTokens: 500, session: 'sess-B' }); // new session, SAME fat
    let st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing.consumed, true, 'plateau across sessions stays silent — no re-arm');
    assert.strictEqual(st.lastCrossing.at, 1000);
    // a shrink also never re-arms
    recordCrossing(home, proj, 'FULL', 'FULL', 3000, { fatTokens: 480, session: 'sess-C' });
    st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing.at, 1000, 'a shrink never re-arms either');
  } finally { clean(home, proj); }
});

test('rc.2 (d) NEW session with fat GROWN past the last-flagged level → re-arms (the growth-rate rule)', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'FULL', at: 1000, session: 'sess-A' }, { lastEscalationFat: 500 });
    recordCrossing(home, proj, 'FULL', 'FULL', 2000, { fatTokens: 900, session: 'sess-B' }); // new session, grown fat
    const st = pstate(home, proj);
    assert.strictEqual(st.lastCrossing.consumed, false, 'grown fat in a new session re-arms');
    assert.strictEqual(st.lastCrossing.session, 'sess-B');
  } finally { clean(home, proj); }
});

test('rc.2 (e) LEAN reset still clears everything (branch 1 untouched) — session field goes with the deleted crossing', () => {
  const { home, proj } = sandbox();
  try {
    recordCrossing(home, proj, 'FULL', 'OBESE', 1000, { fatTokens: 4000, session: 'sess-A' }); // rise, records session
    assert.strictEqual(pstate(home, proj).lastCrossing.session, 'sess-A');
    recordCrossing(home, proj, 'LEAN', 'FULL', 2000, { session: 'sess-A' });
    assert.strictEqual(pstate(home, proj).lastCrossing, undefined, 'LEAN clears the crossing (and its session) outright');
  } finally { clean(home, proj); }
});

test('rc.2 (f) the rise + ask branches carry the session field but behave identically (regression)', () => {
  const { home, proj } = sandbox();
  try {
    // rise WITH a session: same behavior, session recorded, no other field changes.
    recordCrossing(home, proj, 'FULL', 'OBESE', 1000, { quickTried: true, fatTokens: 4000, session: 'sess-A' });
    assert.deepStrictEqual(pstate(home, proj).lastCrossing, { band: 'FULL', at: 1000, consumed: false, session: 'sess-A' });
    // ask WITH a session: after a plain force is consumed, the escalation arms with the session field + lastEscalationFat.
    const proj2 = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-proj2rc-')));
    try {
      seedConsumed(home, proj2, { band: 'FULL', at: 4000, session: 'sess-A' }); // a plain force just ran + consumed
      recordCrossing(home, proj2, 'FULL', 'FULL', 5000, { quickTried: true, fatTokens: 700, session: 'sess-A' });
      const st = pstate(home, proj2);
      assert.deepStrictEqual(st.lastCrossing, { band: 'FULL', at: 5000, consumed: false, escalation: true, session: 'sess-A' });
      assert.strictEqual(st.lastEscalationFat, 700);
    } finally { clean(proj2); }
  } finally { clean(home, proj); }
});

test('rc.2: a no-session call NEVER re-arms a consumed crossing (undefined !== undefined is false) — old callers unaffected', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'FULL', at: 1000 }); // no session
    recordCrossing(home, proj, 'FULL', 'FULL', 2000, { fatTokens: 9999 }); // no session passed
    assert.strictEqual(pstate(home, proj).lastCrossing.consumed, true, 'no session → no re-arm');
  } finally { clean(home, proj); }
});

// THE POST-SKIP LOOP, END TO END (USER spec 2, 2026-07-25). The pieces are each
// pinned above (rc.2 (d)/(h)/(i)); this walks the WHOLE user-described sequence
// in one test, because every piece can be green while the SEQUENCING is broken.
// Note what "the user pressed Skip" means mechanically: NOTHING is recorded. The
// crossing is consumed at EMISSION and no CLI exists for the agent to report a
// choice back, so declining and never answering are the same state — the loop
// below is what re-engages either way, driven purely by new fat.
test('POST-SKIP LOOP (USER spec 2): FULL → force-Quick → still over → wizard ask → (skip) → NEW fat → force-Quick AGAIN → ask AGAIN', () => {
  const { home, proj } = sandbox();
  try {
    const S = 'sess-A';
    // 1. rise into FULL arms a PLAIN crossing → the Stop hook force-runs Quick.
    recordCrossing(home, proj, 'FULL', 'LEAN', 1000, { fatTokens: 5000, session: S });
    assert.strictEqual(pstate(home, proj).lastCrossing.escalation, undefined, 'a rise arms a PLAIN force, never an ask');
    consumeCrossing(home, proj, 1100);          // emitted forceAuto
    markQuickTried(home, proj, 1100);           // the force always runs Quick

    // 2. still over after the free sweep → the ONE ask site arms.
    recordCrossing(home, proj, 'FULL', 'FULL', 2000, { quickTried: true, fatTokens: 5000, session: S });
    assert.strictEqual(pstate(home, proj).lastCrossing.escalation, true, 'force-THEN-ask: the wizard escalation arms');
    assert.strictEqual(pstate(home, proj).lastEscalationFat, 5000, 'the ask stamps the level it flagged');
    consumeCrossing(home, proj, 2100);          // emitted wizardEscalation; user presses SKIP (nothing recorded)

    // 3. SKIP does not latch: the same fat re-arms NOTHING (no nag)...
    recordCrossing(home, proj, 'FULL', 'FULL', 3000, { quickTried: true, fatTokens: 5000, session: S });
    assert.strictEqual(pstate(home, proj).lastCrossing.consumed, true, 'post-skip plateau stays silent — the ask is growth-driven, never a timer');

    // 4. ...but NEW fat re-runs the FREE sweep FIRST (never ask about fat the
    //    code could have cut), and only then re-offers the wizard.
    recordCrossing(home, proj, 'FULL', 'FULL', 4000, { quickTried: true, fatTokens: 9000, session: S });
    const reForce = pstate(home, proj).lastCrossing;
    assert.strictEqual(reForce.consumed, false, 'new fat re-arms');
    assert.notStrictEqual(reForce.escalation, true, 'and it is a PLAIN force-Quick, NOT a straight re-ask');
    consumeCrossing(home, proj, 4100);
    markQuickTried(home, proj, 4100);

    // 5. still over → the wizard ask RE-OFFERS at the new level.
    recordCrossing(home, proj, 'FULL', 'FULL', 5000, { quickTried: true, fatTokens: 9000, session: S });
    assert.strictEqual(pstate(home, proj).lastCrossing.escalation, true, 'the ask re-offers while fat remains');
    assert.strictEqual(pstate(home, proj).lastEscalationFat, 9000, 'the watermark climbs monotonic — one ask per new lump');
  } finally { clean(home, proj); }
});

// RE-BASED 2026-07-25 by USER order (the OBESE RE-LOOP). This test used to pin
// "an OBESE consumed crossing NEVER re-arms". That premise is REVERSED: the free
// mechanical sweep must now re-fire on every new fat inflow. What the old test
// was really protecting — the every-session-PLATEAU nag rc.2 (g) closed — is NOT
// weakened, it moves to its own test below: the re-arm is growth-gated by
// `lastObeseFat`, so a plateau still stays silent. The old gate achieved no-nag
// by refusing ALL re-arms; the new one achieves it by requiring real growth.
test('OBESE RE-LOOP (USER 2026-07-25): a consumed OBESE crossing RE-ARMS the free sweep once fat GROWS by a meaningful lump — the new-inflow loop', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'OBESE', at: 1000, session: 'sess-A' });
    recordCrossing(home, proj, 'OBESE', 'OBESE', 2000, { fatTokens: 3000, session: 'sess-B' });
    const c = pstate(home, proj).lastCrossing;
    assert.strictEqual(c.consumed, false, 'new fat inflow re-arms the OBESE auto-Quick');
    assert.strictEqual(c.band, 'OBESE');
    assert.notStrictEqual(c.escalation, true, 'OBESE arms a PLAIN crossing — it must NEVER arm the wizard escalation (0d/0f)');
    assert.strictEqual(pstate(home, proj).lastObeseFat, 3000, 'the watermark advances to the swept level');
  } finally { clean(home, proj); }
});

test('OBESE RE-LOOP: an unchanged PLATEAU still re-arms NOTHING — the rc.2 (g) no-nag guarantee, now kept by the growth gate instead of a blanket refusal', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'OBESE', at: 1000, session: 'sess-A' }, { lastObeseFat: 3000 });
    // same fat, later session, and again — a plateau must stay silent forever.
    recordCrossing(home, proj, 'OBESE', 'OBESE', 2000, { fatTokens: 3000, session: 'sess-B' });
    assert.strictEqual(pstate(home, proj).lastCrossing.consumed, true, 'plateau: no re-arm');
    recordCrossing(home, proj, 'OBESE', 'OBESE', 3000, { fatTokens: 3000, session: 'sess-C' });
    assert.strictEqual(pstate(home, proj).lastCrossing.consumed, true, 'still silent on the third consecutive plateau session');
  } finally { clean(home, proj); }
});

test('OBESE RE-LOOP: a JITTER-sized rise (under the REGAUGE_DELTA_TOKENS cushion) does NOT buy a sweep — a timestamp edit is not an inflow', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'OBESE', at: 1000, session: 'sess-A' }, { lastObeseFat: 3000 });
    recordCrossing(home, proj, 'OBESE', 'OBESE', 2000, { fatTokens: 3000 + REGAUGE_DELTA_TOKENS, session: 'sess-B' });
    assert.strictEqual(pstate(home, proj).lastCrossing.consumed, true, 'exactly at the cushion is NOT past it — still silent');
    recordCrossing(home, proj, 'OBESE', 'OBESE', 3000, { fatTokens: 3000 + REGAUGE_DELTA_TOKENS + 1, session: 'sess-C' });
    assert.strictEqual(pstate(home, proj).lastCrossing.consumed, false, 'one token past the cushion re-arms');
  } finally { clean(home, proj); }
});

test('OBESE RE-LOOP: the rise into OBESE stamps the watermark, so the very next same-fat gauge does NOT immediately re-arm (the plateau-forever bug rc.2 (g) named)', () => {
  const { home, proj } = sandbox();
  try {
    recordCrossing(home, proj, 'OBESE', 'LEAN', 1000, { fatTokens: 4000, session: 'sess-A' });
    assert.strictEqual(pstate(home, proj).lastObeseFat, 4000, 'the rise stamps the watermark');
    consumeCrossing(home, proj, 1500);
    recordCrossing(home, proj, 'OBESE', 'OBESE', 2000, { fatTokens: 4000, session: 'sess-B' });
    assert.strictEqual(pstate(home, proj).lastCrossing.consumed, true, 'same fat after the rise → silent, not an instant re-arm');
  } finally { clean(home, proj); }
});

test('OBESE RE-LOOP: the LEAN reset clears the watermark, so a re-fattened store starts its loop fresh', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'OBESE', at: 1000, session: 'sess-A' }, { lastObeseFat: 9000 });
    recordCrossing(home, proj, 'LEAN', 'OBESE', 2000, { fatTokens: 0 });
    assert.strictEqual(pstate(home, proj).lastObeseFat, undefined, 'LEAN clears the OBESE watermark like every other crossing-family field');
  } finally { clean(home, proj); }
});

test('rc.2 (h) FULL PLATEAU STAYS SILENT: a store post-ask (an ESCALATION was consumed, lastEscalationFat set) does NOT re-arm on a SECOND/THIRD consecutive FULL session at the SAME fat — the multi-session-plateau no-nag', () => {
  const { home, proj } = sandbox();
  try {
    // realistic post-ask state: an ESCALATION crossing was consumed on session A
    // (escalation:true), lastEscalationFat stamped by that ask.
    seedConsumed(home, proj, { band: 'FULL', at: 1000, session: 'sess-A', escalation: true }, { lastEscalationFat: 5000 });
    // session B, still FULL, fat UNCHANGED at the flagged level -> silent.
    recordCrossing(home, proj, 'FULL', 'FULL', 2000, { quickTried: true, fatTokens: 5000, session: 'sess-B' });
    assert.strictEqual(pstate(home, proj).lastCrossing.consumed, true, 'FULL plateau at the flagged fat re-arms NOTHING (fat > lastEscalationFat is false)');
    // and a THIRD session, still the same fat -> still silent (not a one-off).
    recordCrossing(home, proj, 'FULL', 'FULL', 3000, { quickTried: true, fatTokens: 5000, session: 'sess-C' });
    assert.strictEqual(pstate(home, proj).lastCrossing.consumed, true, 'still silent on the third consecutive plateau session');
  } finally { clean(home, proj); }
});

test('rc.2 (i) FULL plateau BREAKS on real growth: a post-ask store re-arms once fat grows past the flagged level — FORCE FIRST (a PLAIN crossing, USER decision B), the ask follows after', () => {
  const { home, proj } = sandbox();
  try {
    seedConsumed(home, proj, { band: 'FULL', at: 1000, session: 'sess-A', escalation: true }, { lastEscalationFat: 5000 });
    recordCrossing(home, proj, 'FULL', 'FULL', 2000, { quickTried: true, fatTokens: 9000, session: 'sess-B' });
    // grown fat past the last-asked level -> FORCE-on-growth arms a PLAIN
    // crossing (the free Quick re-runs on the new lump first); the wizard ask
    // follows on the next tick once the force leaves the store over.
    const c = pstate(home, proj).lastCrossing;
    assert.strictEqual(c.consumed, false, 'grown fat re-offers');
    assert.notStrictEqual(c.escalation, true, 'a PLAIN force crossing first — not the ask (force-then-ask per growth)');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// rc.2 STATE SCHEMA GUARD — the "no-old-version-leftover" standard at the state
// layer: a reinstall/upgrade resets version-SENSITIVE fields on the first read,
// PRESERVES the version-stable leanFloor baseline. task #13 folded the reset
// into loadState (lazy per-project) — the standalone migrateState is gone; the
// reset is now observable directly from the loaded view, the stamp lands on the
// next saveState. Tests seed a per-project file WITHOUT a schema to model a
// pre-fix store.
// ---------------------------------------------------------------------------

test('rc.2 SCHEMA (a): OLD state (no stateSchema, a consumed pre-0m crossing) → the loaded view CLEARS the version-sensitive fields, PRESERVES leanFloor; the next write STAMPS the schema', () => {
  const { home, proj } = sandbox();
  try {
    seedProj(home, proj, {
      lastCrossing: { band: 'FULL', at: 1000, consumed: true }, quickTried: true, quickTriedAt: 900, lastEscalationFat: 5000,
      lastVerdict: { band: 'FULL', reason: 'absolute-cap', overCeiling: true },
      leanFloorTokens: 29054, leanFloorProvisional: false, leanFloorAt: 500, stamps: [{ t: 1, fp: 100 }],
      subSpawns: 3, subParcelTokensAccum: 12000, lastSubSpawnAt: 800,
    }, { stateSchema: undefined }); // NO stateSchema → pre-fix
    const st = loadState(proj, home);
    // version-SENSITIVE -> cleared
    assert.strictEqual(st.lastCrossing, undefined);
    assert.strictEqual(st.quickTried, undefined);
    assert.strictEqual(st.quickTriedAt, undefined);
    assert.strictEqual(st.lastEscalationFat, undefined);
    assert.strictEqual(st.lastVerdict, undefined);
    // version-STABLE -> preserved
    assert.strictEqual(st.leanFloorTokens, 29054, 'the real footprint baseline SURVIVES the upgrade (never false-FULL)');
    assert.strictEqual(st.leanFloorProvisional, false);
    assert.strictEqual(st.leanFloorAt, 500);
    assert.deepStrictEqual(st.stamps, [{ t: 1, fp: 100 }]);
    assert.strictEqual(st.subSpawns, 3);
    assert.strictEqual(st.subParcelTokensAccum, 12000);
    assert.strictEqual(st.lastSubSpawnAt, 800);
    // schema stamped on the next write
    recordStamp(home, proj, 42, 2);
    assert.strictEqual(JSON.parse(fs.readFileSync(statePath(proj, home), 'utf8')).stateSchema, STATE_SCHEMA);
  } finally { clean(home, proj); }
});

test('rc.2 SCHEMA (b): a CURRENT-schema state is left untouched (no reset)', () => {
  const { home, proj } = sandbox();
  try {
    seedProj(home, proj, { lastCrossing: { band: 'FULL', at: 1000, consumed: true }, leanFloorTokens: 29054 }); // stamped current
    const st = loadState(proj, home);
    assert.deepStrictEqual(st.lastCrossing, { band: 'FULL', at: 1000, consumed: true }, 'the crossing is preserved on a current-schema state');
    assert.strictEqual(st.leanFloorTokens, 29054);
  } finally { clean(home, proj); }
});

test('rc.2 SCHEMA (c): the reset is IDEMPOTENT (loadState is pure — reading twice = once)', () => {
  const { home, proj } = sandbox();
  try {
    seedProj(home, proj, { lastCrossing: { band: 'FULL', at: 1, consumed: true }, leanFloorTokens: 100 }, { stateSchema: undefined });
    const a = loadState(proj, home);
    const b = loadState(proj, home);
    assert.deepStrictEqual(a, b, 'a pure read is idempotent');
    assert.strictEqual(a.lastCrossing, undefined, 'reset applied');
    // and once a write stamps the schema, a later read no longer resets
    recordStamp(home, proj, 5, 5);
    seedProj(home, proj, { lastCrossing: { band: 'FULL', at: 9, consumed: true }, leanFloorTokens: 100 }); // now current-schema
    assert.deepStrictEqual(loadState(proj, home).lastCrossing, { band: 'FULL', at: 9, consumed: true }, 'a current-schema crossing survives');
  } finally { clean(home, proj); }
});

test('rc.2 SCHEMA (d): a CORRUPT/non-integer stateSchema is treated as OLDER → safe-reset, never throws', () => {
  const { home, proj } = sandbox();
  try {
    const p = statePath(proj, home);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    for (const bad of ['"garbage"', 'null', '0', '-1', '0.5']) {
      fs.writeFileSync(p, `{ "stateSchema": ${bad}, "lastCrossing": { "band": "FULL", "at": 1, "consumed": true }, "leanFloorTokens": 77 }`, 'utf8');
      let st;
      assert.doesNotThrow(() => { st = loadState(proj, home); });
      assert.strictEqual(st.lastCrossing, undefined, `corrupt schema ${bad} → reset (cleared crossing)`);
      assert.strictEqual(st.leanFloorTokens, 77, 'baseline preserved through the safe-reset');
    }
    fs.writeFileSync(p, '{ not json', 'utf8');
    assert.doesNotThrow(() => loadState(proj, home)); // unparseable never throws
  } finally { clean(home, proj); }
});

test('rc.2 SCHEMA (f): a FRESH install (no state file) → loadState is {} and writes NOTHING (a pure read never creates a file)', () => {
  const { home, proj } = sandbox();
  try {
    assert.strictEqual(fs.existsSync(statePath(proj, home)), false, 'precondition: no state file');
    assert.deepStrictEqual(loadState(proj, home), {}, 'fresh install → empty view');
    assert.strictEqual(fs.existsSync(statePath(proj, home)), false, 'the read wrote NOTHING — no leftover stamp');
  } finally { clean(home, proj); }
});

test('rc.2 SCHEMA (e): the reset-list constant matches the fields actually cleared (the mechanism a future ruling extends)', () => {
  assert.deepStrictEqual([...SCHEMA_RESET_FIELDS], ['lastCrossing', 'quickTried', 'quickTriedAt', 'lastEscalationFat', 'lastObeseFat', 'lastVerdict', 'fullCleanAt', 'fullCleanSession', 'fullCleanFiles', 'externalizeSession', 'externalizeAt', 'postWash', 'returnAsk', 'returnSaidSession', 'returnAskedSession']);
  // STATE_SCHEMA stays 1 even though the OBESE re-loop (2026-07-25) added
  // `lastObeseFat` to the list, and CWK-081 (2026-09-10) added the four
  // episode fields after it — plus `fullCleanFiles`, the Full clean
  // SCOPE, in CWK-081 round 3 (it is episode-family state for the same reason
  // the stamp it scopes is, and it dies in the same LEAN clear): adding a NEW field is not a semantics change to
  // any EXISTING one, which is this file's own stated bump rule. A pre-existing
  // rc-era state simply has no watermark and starts its loop from zero — and,
  // for the CWK-081 four, has no recorded Full clean, so the capacity surface
  // routes to the ASK rather than asserting muscle. Safe direction either way.
  // 720 (F718-1): 1 — no bump: postWash never shipped and is read by shape (see caliper.mjs STATE_SCHEMA).
  assert.strictEqual(STATE_SCHEMA, 1);
  // every write stamps the schema (round-trip through the public write API)
  const { home, proj } = sandbox();
  try {
    recordStamp(home, proj, 100, 1);
    assert.strictEqual(JSON.parse(fs.readFileSync(statePath(proj, home), 'utf8')).stateSchema, STATE_SCHEMA, 'recordStamp stamped the schema');
  } finally { clean(home, proj); }
});

test('sanitizeCrossing: escalation:true passes through; escalation absent/false keeps the EXACT pre-existing 2-key shape', () => {
  const now = Date.now();
  assert.deepStrictEqual(sanitizeCrossing({ band: 'OBESE', at: now, consumed: false, escalation: true }, now), { band: 'OBESE', at: now, escalation: true });
  assert.deepStrictEqual(sanitizeCrossing({ band: 'OBESE', at: now, consumed: false, escalation: false }, now), { band: 'OBESE', at: now });
  assert.deepStrictEqual(sanitizeCrossing({ band: 'OBESE', at: now, consumed: false }, now), { band: 'OBESE', at: now });
});

test('REGAUGE_DELTA_TOKENS / ALWAYS_LOADED_PATHS_CAP are positive, sane placeholder constants', () => {
  assert.ok(REGAUGE_DELTA_TOKENS > 0);
  assert.ok(ALWAYS_LOADED_PATHS_CAP > 0);
});

// ---------------------------------------------------------------------------
// STATE SCATTER — the 2026-07-25 field fix (3 orphan ~/.claude/projects/ dirs,
// each holding ONLY coalwash/state.json and 0 transcripts, minted by sessions
// whose cwd sat in a SUBDIR of the project). Layer 1 = root-anchored derivation
// (config-load ROOT_MARKERS, tested there). Layers 2/3 below.
// ---------------------------------------------------------------------------

test('never-create (h1): the root-derived slug dir EXISTS → state is written there', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    assert.strictEqual(recordStamp(home, proj, 4242, 1).stamps[0].fp, 4242);
    const p = statePath(proj, home);
    assert.ok(p.startsWith(path.join(home, '.claude', 'projects')), 'per-project location used');
    assert.ok(fs.existsSync(p), 'file on disk');
  } finally { clean(home, proj); }
});

test('never-create (h2): slug dir ABSENT → state goes to the coal/ fallback and ~/.claude/projects gains NO new dir', () => {
  const { home, proj } = sandbox();
  try {
    const projectsDir = path.join(home, '.claude', 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const before = fs.readdirSync(projectsDir).sort();

    recordStamp(home, proj, 999, 1);
    setLeanFloor(home, proj, 555);

    assert.deepStrictEqual(fs.readdirSync(projectsDir).sort(), before, 'CW minted NO slug dir — the phantom-project class cannot happen');
    const p = statePath(proj, home);
    assert.ok(p.startsWith(path.join(home, '.claude', 'coal', 'coalwash')), 'fell back to coal/, still inside ~/.claude');
    assert.ok(fs.existsSync(p), 'the fallback file exists');
    assert.strictEqual(loadState(proj, home).leanFloorTokens, 555, 'state still round-trips through the fallback');
  } finally { clean(home, proj); }
});

test('never-create (h3): a fallback-written state is NOT stranded when CC later creates the slug dir', () => {
  const { home, proj } = sandbox();
  try {
    setLeanFloor(home, proj, 321);                       // lands in coal/ (no slug dir yet)
    ccSlugDir(home, proj);                               // CC's first real session appears
    assert.strictEqual(loadState(proj, home).leanFloorTokens, 321, 'the lean-floor baseline survives the location flip');
  } finally { clean(home, proj); }
});

test('self-clean (h4): a stray slug dir CW minted for a NON-root cwd is removed on the next write; a REAL nested project is untouched', () => {
  const { home, proj } = sandboxInside();
  try {
    // proj declares itself by governance only (the field shape: no .git).
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# root\n');
    const strayCwd = path.join(proj, 'scratchpad', 'virus-hunt');   // NOT a root -> resolves up to proj
    const realNested = path.join(proj, 'RoomRepo');                 // IS a root (.git) -> resolves to itself
    fs.mkdirSync(strayCwd, { recursive: true });
    fs.mkdirSync(path.join(realNested, '.git'), { recursive: true });

    const projectsDir = path.join(home, '.claude', 'projects');
    ccSlugDir(home, proj);
    const strayDir = ccSlugDir(home, strayCwd);
    const nestedDir = ccSlugDir(home, realNested);
    // Both hold ONLY coalwash/state.json and 0 transcripts — the contents are
    // IDENTICAL, so only the recorded root can tell them apart (a real project's
    // dir legitimately looks like this once CC sweeps its transcripts).
    for (const [d, root] of [[strayDir, strayCwd], [nestedDir, realNested]]) {
      fs.mkdirSync(path.join(d, 'coalwash'), { recursive: true });
      fs.writeFileSync(path.join(d, 'coalwash', 'state.json'), JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: root, leanFloorTokens: 90 }), 'utf8');
    }
    // A planted FOREIGN file in a third stray — must never be touched.
    const foreignDir = ccSlugDir(home, path.join(proj, 'other'));
    fs.writeFileSync(path.join(foreignDir, 'someone-elses.jsonl'), 'keep me', 'utf8');

    recordStamp(home, proj, 111, 1); // the write that triggers the sweep

    assert.ok(!fs.existsSync(strayDir), 'the spurious per-subdir slug dir is gone, dir and all');
    assert.ok(fs.existsSync(path.join(nestedDir, 'coalwash', 'state.json')), 'a REAL nested project keeps its state (its root resolves to itself)');
    assert.strictEqual(fs.readFileSync(path.join(foreignDir, 'someone-elses.jsonl'), 'utf8'), 'keep me', 'a foreign file is never touched');
    assert.ok(fs.existsSync(foreignDir), 'and its non-empty dir is never removed');
    assert.ok(fs.existsSync(path.join(projectsDir, fs.realpathSync.native(proj).replace(/[^A-Za-z0-9]/g, '-'))), 'our own dir survives');
  } finally { clean(home, proj); }
});

test('self-clean (h5): a pre-fix state file with NO recorded root is KEPT (keep-on-doubt — a slug cannot be inverted to a path)', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    const legacyDir = ccSlugDir(home, path.join(proj, 'sub'));
    fs.mkdirSync(path.join(legacyDir, 'coalwash'), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'coalwash', 'state.json'), JSON.stringify({ stateSchema: STATE_SCHEMA, leanFloorTokens: 7 }), 'utf8');
    recordStamp(home, proj, 222, 1);
    assert.ok(fs.existsSync(path.join(legacyDir, 'coalwash', 'state.json')), 'no recorded root → never guessed at');
  } finally { clean(home, proj); }
});

test('self-clean (h6): the sweep never reaches OUTSIDE this project — an unrelated project\'s slug dir is not even a candidate', () => {
  const { home, proj } = sandbox();
  const other = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-other-')));
  try {
    ccSlugDir(home, proj);
    const otherStrayDir = ccSlugDir(home, path.join(other, 'deep'));
    fs.mkdirSync(path.join(otherStrayDir, 'coalwash'), { recursive: true });
    fs.writeFileSync(path.join(otherStrayDir, 'coalwash', 'state.json'), JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: path.join(other, 'deep') }), 'utf8');
    recordStamp(home, proj, 333, 1);
    assert.ok(fs.existsSync(path.join(otherStrayDir, 'coalwash', 'state.json')), 'another project\'s stray is ITS OWN run\'s job, never ours');
  } finally { clean(home, proj, other); }
});

test('TP-2: a SIBLING project is never pruned — `work/proj-notes` and `work/proj/notes` produce the same slug SHAPE, so ownership is decided by the recorded root, not a slug-string prefix', () => {
  const { home, proj } = sandbox();
  const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-work-')));
  try {
    const mineDir = path.join(work, 'proj');        // project A
    const sibDir = path.join(work, 'proj-notes');   // project B — a SEPARATE project
    fs.mkdirSync(mineDir, { recursive: true });
    fs.mkdirSync(sibDir, { recursive: true });
    fs.writeFileSync(path.join(mineDir, 'CLAUDE.md'), '# A\n');
    ccSlugDir(home, mineDir);
    ccSlugDir(home, sibDir);
    setLeanFloor(home, sibDir, 7777);               // B records its own gate-passed floor
    const sibState = path.join(home, '.claude', 'projects', fs.realpathSync.native(sibDir).replace(/[^A-Za-z0-9]/g, '-'), 'coalwash', 'state.json');
    assert.ok(fs.existsSync(sibState) && sibState.includes(fs.realpathSync.native(mineDir).replace(/[^A-Za-z0-9]/g, '-') + '-notes'), 'B\'s slug really does start with A\'s slug + "-"');

    fs.writeFileSync(path.join(work, 'CLAUDE.md'), '# umbrella\n'); // the shared parent gains governance
    setLeanFloor(home, mineDir, 100);                                // ONE ordinary write in A

    assert.ok(fs.existsSync(sibState), 'B\'s state survives (pre-fix: deleted -> floor reset to provisional -> BMI 1.00 -> CW silent on B)');
    assert.strictEqual(loadState(sibDir, home).leanFloorTokens, 7777, 'B\'s gate-passed floor is intact');
  } finally { fs.rmSync(work, { recursive: true, force: true }); clean(home, proj); }
});

test('TP-3: the prune realpath-contains before ANY rm — a junction under projects/ cannot make the delete escape ~/.claude', (t) => {
  const { home, proj } = sandbox();
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-outside-')));
  try {
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# proj\n');
    ccSlugDir(home, proj);
    const notARoot = path.join(proj, 'sub', 'deeper');
    fs.mkdirSync(notARoot, { recursive: true });
    fs.mkdirSync(path.join(outside, 'coalwash'), { recursive: true });
    const victim = path.join(outside, 'coalwash', 'state.json');
    fs.writeFileSync(victim, JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: notARoot, leanFloorTokens: 42 }));
    const junc = path.join(home, '.claude', 'projects', fs.realpathSync.native(notARoot).replace(/[^A-Za-z0-9]/g, '-'));
    try { fs.symlinkSync(outside, junc, 'junction'); } catch (e) { t.skip(`junction unavailable (${e.code})`); return; }

    setLeanFloor(home, proj, 1234); // triggers the prune

    assert.ok(fs.existsSync(victim), 'the OUTSIDE victim is untouched — realpath containment refused the escaping path');
    assert.ok(fs.existsSync(path.join(outside, 'coalwash')), 'and its dir was not rmdir\'d either');
  } finally { fs.rmSync(outside, { recursive: true, force: true }); clean(home, proj); }
});

test('TP-5: exactly ONE live home — the coal/ copy is reaped when the write moves to the slug dir, so a later slug-dir removal cannot RESURRECT a stale floor', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude', 'projects'), { recursive: true });
    setLeanFloor(home, proj, 1000);              // no slug dir yet -> coal/ fallback
    assert.strictEqual(loadState(proj, home).leanFloorTokens, 1000);
    const slugDir = ccSlugDir(home, proj);       // CC's first real session appears
    setLeanFloor(home, proj, 5000);              // write moves home
    assert.strictEqual(loadState(proj, home).leanFloorTokens, 5000);
    assert.strictEqual(fs.existsSync(stateFallbackPath(proj, home)), false, 'the old coal/ copy was reaped (no-old-version-leftover)');
    fs.rmSync(slugDir, { recursive: true, force: true }); // project removed / cleanupPeriodDays
    assert.strictEqual(loadState(proj, home).leanFloorTokens, undefined, 'a fresh bootstrap — NOT the stale 1000 (pre-fix the floor silently reverted)');
  } finally { clean(home, proj); }
});

test('R2/TP-6 (Phoenix #3): the stray sweep is ONE-SHOT, not per-write — it is a one-time migration for a condition the never-create guard makes unrepeatable, and O(dirs in projects/) on every write blew the hook budget of the day (stated then as <=100ms total wall clock — a cap board #24 has since RETIRED; the live gate is the <=5ms of ADDED work Phoenix #3 names, which it blew just as hard)', () => {
  const { home, proj } = sandbox();
  try {
    const projectsDir = path.join(home, '.claude', 'projects');
    ccSlugDir(home, proj);
    // Populate projects/ the way a real box is (this one had 21) — the suite never
    // caught the cost because every other fixture starts with an EMPTY projects/.
    for (let i = 0; i < 21; i++) fs.mkdirSync(path.join(projectsDir, `C--other-project-${i}`), { recursive: true });

    __testHooks.reset();
    setLeanFloor(home, proj, 10);                                    // write #1 sweeps
    assert.strictEqual(loadState(proj, home).strayPruneDone, true, 'the sweep is marked done in state');
    assert.strictEqual(__testHooks.strayPruneCalls, 1, 'write #1 calls the sweep exactly once');

    // Prove write #2 does NOT sweep. NOTE (CWK-012 INSPECT F1, board-verified
    // by mutation): a planted stray at <proj>/sub is NOT a usable oracle for
    // this — pruneStrayStateDirs' own guard 4 skips it regardless of whether
    // the sweep runs at all (`findProjectRoot('<proj>/sub', home)` never
    // resolves back to `<proj>`, since this fixture's sandbox() writes no
    // ROOT_MARKER anywhere, so the stray is never a delete candidate). An
    // existsSync(strayFile) assertion here is VACUOUS — it cannot fail either
    // way, which is exactly what made the deleted wall-clock proxy LOOK
    // replaceable by it. It is not. The call-count counter is the actual
    // pin (fidelity-gate.mjs's __testHooks precedent — a wall-clock bound
    // replaced by a load-independent count, board #24); the two asserts
    // that carry it are `write #1 calls the sweep exactly once` above and
    // `write #2 must NOT call the sweep again` below — proven by mutation
    // (both directions: alreadySwept forced false reddens write #2's
    // assert at actual:2 expected:1; the sweep call itself gated off
    // reddens write #1's at actual:0 expected:1).
    const strayCwd = path.join(proj, 'sub');
    fs.mkdirSync(strayCwd, { recursive: true });
    const strayDir = ccSlugDir(home, strayCwd);
    fs.mkdirSync(path.join(strayDir, 'coalwash'), { recursive: true });
    const strayFile = path.join(strayDir, 'coalwash', 'state.json');
    fs.writeFileSync(strayFile, JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: strayCwd }), 'utf8');

    setLeanFloor(home, proj, 20);                                    // write #2 must skip the sweep
    assert.strictEqual(__testHooks.strayPruneCalls, 1, 'write #2 must NOT call the sweep again — the one-shot held');
  } finally { clean(home, proj); }
});

// CWK-057 -- the SEEING half, proven at the two cuts themselves. RED-FIRST: on
// the pre-fix engine measureEntries had no way to be told "no budget" and
// recordVerdict always sliced at 200, so both assertions below fail.
test('CWK-057 bypass 1/2: the read budget is a real SCAN cut — past it, an entry is never read, so its certain fat counts as MUSCLE; ON reads every always-loaded entry and MEASURES that fat', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cw57-budget-'));
  try {
    // Two always-loaded entries. The first alone exhausts a small budget, so the
    // SECOND is never read at the default -- and the second is the one carrying
    // provable duplicate-line fat.
    const filler = path.join(dir, 'a.md');
    const fatty = path.join(dir, 'b.md');
    // The filler must EXHAUST THE REAL DEFAULT BUDGET, not a small number
    // passed in by this test. Sabotage s1 (readBudgetFor always returns the
    // default) left the first version of this test GREEN: its 4KB fixture fit
    // inside 262144 either way, so the fatty file was read even with the bypass
    // dead -- it passed for a reason unrelated to what it names.
    fs.writeFileSync(filler, 'x'.repeat(READ_BUDGET_DEFAULT), 'utf8');
    const dupLine = 'this exact substance line repeats and is therefore provable fat';
    fs.writeFileSync(fatty, new Array(40).fill(dupLine).join('\n'), 'utf8');
    const entries = [filler, fatty].map((p) => ({ path: p, bytes: fs.statSync(p).size, alwaysLoaded: true, kind: 'memory' }));

    const budgeted = measureEntries(entries, { readBudgetBytes: READ_BUDGET_DEFAULT });
    assert.strictEqual(budgeted.mechFat.tokensEst, 0, 'PRECONDITION: at the budget the fatty file is never read, so its fat is invisible and counts as muscle');

    const everything = measureEntries(entries, { readBudgetBytes: readBudgetFor(true) });
    assert.ok(everything.mechFat.tokensEst > 0, 'ON: the same fat is now MEASURED — this is the cut being genuinely bypassed, not a renamed default');
    assert.ok(everything.mechFat.dupTokens > 0, 'and it is the duplicate-line fat specifically');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('CWK-057 bypass 1/2 (control): readBudgetFor is strict — only a real boolean true lifts the budget, so truthy junk can never widen the scan', () => {
  assert.strictEqual(readBudgetFor(true), Infinity);
  for (const junk of [false, undefined, null, 1, 'true', {}]) {
    assert.strictEqual(readBudgetFor(junk), READ_BUDGET_DEFAULT, `${JSON.stringify(junk)} must not lift the budget`);
  }
  assert.strictEqual(readBudgetFor(false, 999), 999, 'an explicit fallback (the hook\'s own constant) is honored when OFF');
});

test('CWK-057 bypass 2/2: the 200-path cap truncates the Stop hook re-stat baseline; ON keeps the whole list', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cw57-cap-home-'));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'cw57-cap-proj-'));
  try {
    const paths = Array.from({ length: ALWAYS_LOADED_PATHS_CAP + 25 }, (_, i) => path.join(proj, `f${i}.md`));
    const verdict = { band: 'LEAN', reason: 'fat', alwaysLoadedPaths: paths, alwaysLoadedBytes: 1 };

    recordVerdict(home, proj, verdict);
    const capped = loadState(proj, home).lastVerdict.alwaysLoadedPaths;
    assert.strictEqual(capped.length, ALWAYS_LOADED_PATHS_CAP, 'PRECONDITION: the cut is real — 25 paths are invisible to the cheap re-stat gate');

    recordVerdict(home, proj, verdict, Date.now(), { scanEverything: true });
    const full = loadState(proj, home).lastVerdict.alwaysLoadedPaths;
    assert.strictEqual(full.length, paths.length, 'ON: the whole baseline is kept, so a size change past #200 is visible to the cheap gate too');
  } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(proj, { recursive: true, force: true }); }
});

test('CWK-057: ON widens SEEING only — recordVerdict still writes the same verdict SHAPE, no new field and no changed meaning (so no stateSchema bump is owed)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cw57-shape-home-'));
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'cw57-shape-proj-'));
  try {
    const verdict = { band: 'LEAN', reason: 'fat', alwaysLoadedPaths: [path.join(proj, 'a.md')], alwaysLoadedBytes: 1 };
    recordVerdict(home, proj, verdict);
    const off = Object.keys(loadState(proj, home).lastVerdict).sort();
    recordVerdict(home, proj, verdict, Date.now(), { scanEverything: true });
    const on = Object.keys(loadState(proj, home).lastVerdict).sort();
    assert.deepStrictEqual(on, off, 'identical field set — the mode changes how much is SEEN, never what is recorded about it');
  } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(proj, { recursive: true, force: true }); }
});


// ---------------------------------------------------------------------------
// CWK-081 — THE CAPACITY ADAPTER (blueprint:115's own contract: discover ->
// concrete ceiling; unknown -> conservative AND FLAGGED, never a silent guess)
// ---------------------------------------------------------------------------

test('CWK-081 adapter: the conservative default is DERIVED from its two terms, never a standing magic number', () => {
  // The whole point of the row: 600000 was inherited, unexamined. The default
  // is now an arithmetic identity a reader can check in one line.
  assert.strictEqual(CAPACITY_TOKENS, CAPACITY_STANDARD_WINDOW_TOKENS - CAPACITY_AUTOCOMPACT_RESERVE_TOKENS);
  // and it is the AUTO-COMPACT window, not the raw one — the reserve is
  // subtracted, so the constant is strictly smaller than the raw window.
  assert.ok(CAPACITY_TOKENS < CAPACITY_STANDARD_WINDOW_TOKENS);
  assert.ok(CAPACITY_AUTOCOMPACT_RESERVE_TOKENS > 0);
});

test('CWK-081 adapter: no discoverable figure -> the conservative default, FLAGGED discovered:false (the blueprint branch this box actually lands on)', () => {
  const { home, proj } = sandbox();
  try {
    // a sandbox home with no stats-cache at all — the "platform exposes
    // nothing" case, which is ALSO the measured live case on this box (the
    // real cache carries the key with value 0 for every model).
    const c = discoverCapacity({ home });
    assert.strictEqual(c.capacityTokens, CAPACITY_TOKENS);
    assert.strictEqual(c.source, 'conservative-default');
    assert.strictEqual(c.discovered, false, 'unknown must be FLAGGED, never silently indistinguishable from a discovery');
  } finally { clean(home, proj); }
});

test('CWK-081 adapter: a stats-cache whose contextWindow is 0 for every model is NOT a discovery (the live shape on this box)', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'stats-cache.json'), JSON.stringify({
      modelUsage: { 'claude-opus-5': { contextWindow: 0, maxOutputTokens: 0 }, 'claude-sonnet-5': { contextWindow: 0 } },
    }), 'utf8');
    const c = discoverCapacity({ home });
    assert.strictEqual(c.discovered, false, 'present-but-unpopulated is an ABSENT figure, not a zero-token window');
    assert.strictEqual(c.capacityTokens, CAPACITY_TOKENS);
  } finally { clean(home, proj); }
});

test('CWK-081 adapter: a POPULATED contextWindow is discovered, takes the MIN across models, and the auto-compact reserve comes off it', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'stats-cache.json'), JSON.stringify({
      modelUsage: {
        'claude-opus-5': { contextWindow: 1000000 },
        // Dated 2026-10-08: claude-haiku-4-5 is a previous-generation id. Since Claude Code 2.1.293 the `haiku` alias on the
        // Anthropic API is Haiku 5.5 (claude-haiku-5-5, 1M); it stays Haiku 4.5 on the Claude Platform on AWS, Amazon Bedrock,
        // Google Cloud's Agent Platform and Microsoft Foundry. The MIN branch this pins does not depend on which id carries the
        // small window.
        'claude-haiku-4-5': { contextWindow: 200000 }, // the smallest = the conservative reading
        'claude-fable-5-1': { contextWindow: 0 },      // unpopulated, ignored
      },
    }), 'utf8');
    const c = discoverCapacity({ home });
    assert.strictEqual(c.discovered, true);
    assert.strictEqual(c.source, 'stats-cache');
    assert.strictEqual(c.rawWindowTokens, 200000, 'MIN across models — a hook has no model identity to key on');
    assert.strictEqual(c.capacityTokens, 200000 - CAPACITY_AUTOCOMPACT_RESERVE_TOKENS, 'the denominator is the USABLE window');
  } finally { clean(home, proj); }
});

test('CWK-081 adapter: an out-of-range or corrupt figure falls back to the conservative default (fail-closed, never a throw)', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const write = (o) => fs.writeFileSync(path.join(home, '.claude', 'stats-cache.json'), typeof o === 'string' ? o : JSON.stringify(o), 'utf8');
    write({ modelUsage: { m: { contextWindow: 12 } } });                 // absurdly small
    assert.strictEqual(discoverCapacity({ home }).discovered, false);
    write({ modelUsage: { m: { contextWindow: 99000000 } } });           // absurdly large
    assert.strictEqual(discoverCapacity({ home }).discovered, false);
    write({ modelUsage: { m: { contextWindow: CAPACITY_DISCOVERY_MIN_TOKENS + 10 } } }); // in range RAW, under range once the reserve comes off
    assert.strictEqual(discoverCapacity({ home }).discovered, false);
    write('{ not json at all');                                          // corrupt
    assert.doesNotThrow(() => discoverCapacity({ home }));
    assert.strictEqual(discoverCapacity({ home }).capacityTokens, CAPACITY_TOKENS);
  } finally { clean(home, proj); }
});

// CWK-099 — P2, the gauge file. The live shape it exists for: a stats-cache whose
// every contextWindow is 0 (P1 finds nothing) on a box whose real window is 1M.
const CWK099_MEASURE = { alwaysLoaded: { tokensEst: 300000, bytes: 1200000 }, index: { bytes: 0, lines: 0 }, totalTokensEst: 300000, totalBytes: 1200000, mechFat: { tokensEst: 0 } };
function cwk099Home(capacityFile) {
  const { home, proj } = sandbox();
  // The caller's try/finally only exists once this returns, so a throw while
  // seeding must clean the two dirs HERE or they leak (scripts-quality.md §2).
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'stats-cache.json'), JSON.stringify({ modelUsage: { 'claude-opus-5': { contextWindow: 0 } } }), 'utf8');
    if (capacityFile !== undefined) {
      fs.mkdirSync(path.dirname(capacityFilePath(home)), { recursive: true });
      fs.writeFileSync(capacityFilePath(home), typeof capacityFile === 'string' ? capacityFile : JSON.stringify(capacityFile), 'utf8');
    }
  } catch (e) { clean(home, proj); throw e; }
  return { home, proj };
}

test('CWK-099 adapter P2: a valid capacity file is DISCOVERED after an empty stats-cache, and the store gauges against 967,000', () => {
  const { home, proj } = cwk099Home({ capacityTokens: 967000, rawWindowTokens: 1000000, source: 'claude -p receipt', at: '2026-09-17T00:00:00Z', stateSchema: CAPACITY_FILE_SCHEMA });
  try {
    const c = discoverCapacity({ home });
    assert.strictEqual(c.source, 'capacity-file');
    assert.strictEqual(c.discovered, true);
    assert.strictEqual(c.rawWindowTokens, 1000000);
    assert.strictEqual(c.capacityTokens, 1000000 - CAPACITY_AUTOCOMPACT_RESERVE_TOKENS, 'the usable window is re-derived from the raw one — the same derivation P1 uses');
    const gv = gaugeVerdict({ measure: CWK099_MEASURE, capacity: c });
    assert.strictEqual(gv.capacityTokens, 967000);
    assert.strictEqual(gv.capacitySource, 'capacity-file');
    assert.strictEqual(gv.verdict.band, 'LEAN', 'a 300k store is nowhere near a 967k wall');
  } finally { clean(home, proj); }
});

test('CWK-099 adapter P2: WITHOUT the file, the same box still reads the conservative default with the default\'s provenance', () => {
  const { home, proj } = cwk099Home(undefined);
  try {
    const c = discoverCapacity({ home });
    assert.strictEqual(c.source, 'conservative-default');
    assert.strictEqual(c.discovered, false);
    assert.strictEqual(c.capacityTokens, CAPACITY_TOKENS);
    const gv = gaugeVerdict({ measure: CWK099_MEASURE, capacity: c });
    assert.strictEqual(gv.capacitySource, 'conservative-default');
    assert.strictEqual(gv.verdict.band, 'FULL', 'the same 300k store is over the conservative wall');
  } finally { clean(home, proj); }
});

test('CWK-099 adapter P2: a file the adapter does not recognise is IGNORED — the default answers, never a guess', () => {
  const good = { capacityTokens: 967000, rawWindowTokens: 1000000, source: 'x', at: 0, stateSchema: CAPACITY_FILE_SCHEMA };
  for (const [label, file] of [
    ['a stale stateSchema', { ...good, stateSchema: CAPACITY_FILE_SCHEMA - 1 }],
    ['a newer stateSchema', { ...good, stateSchema: CAPACITY_FILE_SCHEMA + 1 }],
    ['no stateSchema', { capacityTokens: 967000, rawWindowTokens: 1000000 }],
    ['a string stateSchema', { ...good, stateSchema: String(CAPACITY_FILE_SCHEMA) }],
    ['no capacityTokens', { rawWindowTokens: 1000000, stateSchema: CAPACITY_FILE_SCHEMA }],
    ['no rawWindowTokens', { capacityTokens: 967000, stateSchema: CAPACITY_FILE_SCHEMA }],
    ['a non-numeric rawWindowTokens', { ...good, rawWindowTokens: '1000000' }],
    ['a non-positive rawWindowTokens', { ...good, rawWindowTokens: -1000000, capacityTokens: -1033000 }],
    ['a non-positive capacityTokens', { ...good, capacityTokens: 0 }],
    ['an out-of-range rawWindowTokens', { ...good, rawWindowTokens: 99000000, capacityTokens: 98967000 }],
    ['a capacityTokens that skipped the reserve', { ...good, capacityTokens: 1000000 }],
    ['an array', [good]],
    ['corrupt JSON', '{ "capacityTokens": 967000,'],
  ]) {
    const { home, proj } = cwk099Home(file);
    try {
      const c = discoverCapacity({ home });
      assert.strictEqual(c.source, 'conservative-default', `${label}: must fall through to the default, got ${JSON.stringify(c)}`);
      assert.strictEqual(c.capacityTokens, CAPACITY_TOKENS, label);
    } finally { clean(home, proj); }
  }
});

// F-R34-2 (C21): PowerShell 5.1's `Set-Content -Encoding utf8` / `Out-File` write a
// UTF-8 BOM. A correct writer's file must not be dead because of it.
test('CWK-099 adapter P2: a BOM-prefixed valid capacity file is READ, the way every other state file here is', () => {
  const { home, proj } = cwk099Home(String.fromCharCode(0xFEFF) + JSON.stringify({ capacityTokens: 967000, rawWindowTokens: 1000000, stateSchema: CAPACITY_FILE_SCHEMA }));
  try {
    const c = discoverCapacity({ home });
    assert.strictEqual(c.source, 'capacity-file', `a leading U+FEFF must not make a valid file doubt, got ${JSON.stringify(c)}`);
    assert.strictEqual(c.capacityTokens, 967000);
  } finally { clean(home, proj); }
});

// F-R34-1 (C25): P1 FOUND a window — a non-zero contextWindow — and cannot use it.
// That is positive evidence of the box's window, so the default answers and the
// file is NOT consulted: a larger file must never override it. Every shape of
// "found but unusable" is pinned, so the rule is not only the one reported row.
test('CWK-099 adapter P2: a stats-cache that FOUND a window it cannot use answers with the DEFAULT — a larger capacity file never overrides it', () => {
  for (const [label, window] of [
    ['a real small window (usable below the discovery floor)', 120000],
    ['a window below the discovery range', 64000],
    ['a window above the discovery range', 6000000],
  ]) {
    const { home, proj } = cwk099Home({ capacityTokens: 967000, rawWindowTokens: 1000000, stateSchema: CAPACITY_FILE_SCHEMA });
    try {
      fs.writeFileSync(path.join(home, '.claude', 'stats-cache.json'), JSON.stringify({ modelUsage: { m: { contextWindow: window } } }), 'utf8');
      const c = discoverCapacity({ home });
      assert.strictEqual(c.source, 'conservative-default', `${label}: the file must not be consulted, got ${JSON.stringify(c)}`);
      assert.strictEqual(c.capacityTokens, CAPACITY_TOKENS, label);
      assert.strictEqual(c.discovered, false, label);
    } finally { clean(home, proj); }
  }
});

test('CWK-099 adapter P2: a POPULATED usable stats-cache still wins over the file — the file answers only when P1 reads no populated window (every contextWindow 0, negative, non-numeric or absent)', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'stats-cache.json'), JSON.stringify({ modelUsage: { m: { contextWindow: 200000 } } }), 'utf8');
    fs.mkdirSync(path.dirname(capacityFilePath(home)), { recursive: true });
    fs.writeFileSync(capacityFilePath(home), JSON.stringify({ capacityTokens: 967000, rawWindowTokens: 1000000, stateSchema: CAPACITY_FILE_SCHEMA }), 'utf8');
    const c = discoverCapacity({ home });
    assert.strictEqual(c.source, 'stats-cache');
    assert.strictEqual(c.rawWindowTokens, 200000);
  } finally { clean(home, proj); }
});

test('CWK-081 adapter: gaugeVerdict JUDGES against the supplied capacity and REPORTS which one it used', () => {
  const measure = { alwaysLoaded: { tokensEst: 300000, bytes: 1200000 }, index: { bytes: 0, lines: 0 }, totalTokensEst: 300000, totalBytes: 1200000, mechFat: { tokensEst: 0 } };
  // default (the conservative derivation): 300k is OVER the wall
  const lo = gaugeVerdict({ measure });
  assert.strictEqual(lo.verdict.band, 'FULL');
  assert.strictEqual(lo.capacityTokens, CAPACITY_TOKENS);
  assert.strictEqual(lo.capacitySource, 'conservative-default');
  // a DISCOVERED 1M window: the same store is nowhere near the wall
  const hi = gaugeVerdict({ measure, capacity: { capacityTokens: 967000, source: 'stats-cache', discovered: true } });
  assert.strictEqual(hi.verdict.band, 'LEAN');
  assert.strictEqual(hi.capacityTokens, 967000);
  assert.strictEqual(hi.capacitySource, 'stats-cache');
});

// ---------------------------------------------------------------------------
// CWK-082 L2 — the ACCOUNTING half. A hand-move is doctrine (prohibition #31:
// externalize is pure information, CW owns nothing in the estate), so the cure
// is never a guard on the move — it is that nothing NAMED the residue or the
// bound afterwards.
// ---------------------------------------------------------------------------

// CWK-082 F6 — the WRITE-side shape filter on the persisted residue had no test
// at all: dropping it changed the suite by exactly 0 failures. It is redundant
// defence (ask.mjs filters identically on read), but an untested guard reads as
// coverage, so it earns its own cell rather than being deleted or left bare.
test('CWK-082 F6: recordVerdict SHAPE-FILTERS the residue on the way IN — a malformed entry never reaches persisted state', () => {
  const { home, proj } = sandbox();
  try {
    recordVerdict(home, proj, {
      band: 'FULL', reason: 'externalize',
      externalizable: [
        { path: '/ok.md', tokensEst: 100 },
        { path: 42, tokensEst: 5 },
        { path: '/bad.md', tokensEst: 'not-a-number' },
        null,
        { path: '/ok2.md', tokensEst: 7 },
      ],
    }, 111);
    assert.deepStrictEqual(loadState(proj, home).lastVerdict.externalizable,
      [{ path: '/ok.md', tokensEst: 100 }, { path: '/ok2.md', tokensEst: 7 }],
      'junk dropped at the boundary, never carried into state a template will read');
  } finally { clean(home, proj); }
});
test('CWK-082 L2: externalizableResidue ranks the ALWAYS-LOADED entries by weight and ignores the recall tier', () => {
  const entries = [
    { path: '/p/small.md', bytes: 400, alwaysLoaded: true },
    { path: '/p/huge.md', bytes: 40000, alwaysLoaded: true },
    { path: '/p/mid.md', bytes: 8000, alwaysLoaded: true },
    { path: '/p/recall.md', bytes: 99999, alwaysLoaded: false },
  ];
  const r = externalizableResidue(entries);
  assert.deepStrictEqual(r.map((e) => e.path), ['/p/huge.md', '/p/mid.md', '/p/small.md'],
    'largest first, and the 99,999-byte RECALL file is absent — it costs no session, so moving it saves nothing');
  assert.ok(r[0].tokensEst > r[1].tokensEst && r[1].tokensEst > r[2].tokensEst, 'each carries its own estimate');
});

test('CWK-082 L2: externalizableResidue caps its list and survives junk without throwing', () => {
  const many = [];
  for (let i = 0; i < 40; i++) many.push({ path: '/p/f' + i + '.md', bytes: 1000 + i, alwaysLoaded: true });
  assert.strictEqual(externalizableResidue(many).length, 3, 'a default cap — this rides a persisted cache');
  assert.strictEqual(externalizableResidue(many, { top: 1 }).length, 1);
  assert.deepStrictEqual(externalizableResidue(null), [], 'no entries -> no claim');
  assert.deepStrictEqual(externalizableResidue([{ path: '/p/x.md', bytes: 'nonsense', alwaysLoaded: true }]), [],
    'an unreadable size is dropped rather than rendered as 0 tok');
});

// ---------------------------------------------------------------------------
// CWK-081 (1)+(3) — the episode's Full-tier pass, and the
// once-per-session dedup on the capacity surface
// ---------------------------------------------------------------------------

test('CWK-081 (b): markFullClean records the judged-file list, and a LEAN crossing clears it with the rest of the episode', () => {
  const { home, proj } = sandbox();
  try {
    markFullClean(home, proj, 555, 'sess-1', ['/store/a.md', '/store/b.md']);
    const st = loadState(proj, home);
    assert.strictEqual(st.fullCleanAt, 555);
    assert.deepStrictEqual(st.fullCleanFiles, ['/store/a.md', '/store/b.md']);
    recordCrossing(home, proj, 'LEAN', 'FULL', 666);
    const after = loadState(proj, home);
    assert.strictEqual(after.fullCleanAt, undefined, 'the episode fact goes');
    assert.strictEqual(after.fullCleanFiles, undefined, 'and its scope goes WITH it — a file list outliving its own stamp would be a claim with no fact behind it');
  } finally { clean(home, proj); }
});

test('CWK-081 (b): the judged-file list is shape-filtered and capped on the way IN — persisted state never reaches a template malformed', () => {
  const { home, proj } = sandbox();
  try {
    markFullClean(home, proj, 555, 'sess-1', ['/ok.md', 42, null, { path: '/nope' }, '/ok2.md']);
    assert.deepStrictEqual(loadState(proj, home).fullCleanFiles, ['/ok.md', '/ok2.md'], 'junk entries dropped, never rendered');
    markFullClean(home, proj, 556, 'sess-1', Array.from({ length: 40 }, (_, i) => '/f' + i + '.md'));
    assert.strictEqual(loadState(proj, home).fullCleanFiles.length, 12, 'capped — this is persisted state, not a report');
    markFullClean(home, proj, 557, 'sess-1');
    assert.deepStrictEqual(loadState(proj, home).fullCleanFiles, [], 'an omitted list is an EMPTY scope, never an absent field a reader could mistake for unbounded');
  } finally { clean(home, proj); }
});

test('CWK-081 (b): fullCleanFiles is in the schema reset list — episode-family state, same class as fullCleanAt', () => {
  assert.ok(SCHEMA_RESET_FIELDS.includes('fullCleanFiles'),
    'a scope written under different eligibility semantics is no more trustworthy than the stamp it scopes');
});
test('CWK-081 (1): markFullClean records the episode fact; a LEAN crossing CLEARS it (episode-scoped, not permanent)', () => {
  const { home, proj } = sandbox();
  try {
    assert.strictEqual(loadState(proj, home).fullCleanAt, undefined, 'nothing claims a clean before one happens');
    markFullClean(home, proj, 4242, 'sess-a');
    assert.strictEqual(loadState(proj, home).fullCleanAt, 4242);
    assert.strictEqual(loadState(proj, home).fullCleanSession, 'sess-a');
    // the LEAN reset is the episode boundary — the same one that clears
    // quickTried; a store that drifts back to FULL has not been cleaned in the
    // episode it is now in.
    recordCrossing(home, proj, 'LEAN', 'FULL', 5000);
    assert.strictEqual(loadState(proj, home).fullCleanAt, undefined, 'LEAN ends the episode, so the Full-clean fact ends with it');
    assert.strictEqual(loadState(proj, home).fullCleanSession, undefined);
  } finally { clean(home, proj); }
});

test('CWK-081 (3): armExternalize surfaces ONCE per session id, and a NEW session re-arms it', () => {
  const { home, proj } = sandbox();
  try {
    assert.strictEqual(armExternalize(home, proj, 's1', 1).surface, true, 'first fire of a session speaks');
    assert.strictEqual(armExternalize(home, proj, 's1', 2).surface, false, 'a second Stop in the SAME session is silent');
    assert.strictEqual(armExternalize(home, proj, 's1', 3).surface, false);
    assert.strictEqual(armExternalize(home, proj, 's2', 4).surface, true, 'a NEW session may say it once');
    // no session id -> nothing to dedup on -> always surface, and no write
    const before = JSON.stringify(loadState(proj, home));
    assert.strictEqual(armExternalize(home, proj, null, 5).surface, true);
    assert.strictEqual(JSON.stringify(loadState(proj, home)), before, 'the no-id path writes nothing at all');
  } finally { clean(home, proj); }
});


test('CWK-081 L1: a modelUsage ARRAY is refused by the shape guard (typeof [] === "object" is the trap)', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'stats-cache.json'), JSON.stringify({ modelUsage: [{ contextWindow: 300000 }] }), 'utf8');
    const c = discoverCapacity({ home });
    assert.strictEqual(c.discovered, false, 'an array is doubt, and this function fails closed on doubt');
    assert.strictEqual(c.capacityTokens, CAPACITY_TOKENS);
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// 08c/08d unit 2 (fire 32) -- P0, THE AUTO-COMPACT WINDOW. A session that compacts at N tokens has N as its denominator, whatever
// window the model has; the gauge read 167,000 (or 967,000 with a 1M cache) for a 100K session (scratchpad/08b/cap100k.mjs). Every
// leg passes env and projectRoot, so nothing ambient reaches it.
// ---------------------------------------------------------------------------
function writeJson(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8'); }
const userSettings = (home) => path.join(home, '.claude', 'settings.json');
const oneMillionCache = (home) => writeJson(path.join(home, '.claude', 'stats-cache.json'), { modelUsage: { 'claude-opus-5-5': { contextWindow: 1000000 } } });

test('fire 32 P0: CLAUDE_CODE_AUTO_COMPACT_WINDOW=100000 reads a 100,000-token capacity, not the 167,000 default', () => {
  const { home, proj } = sandbox();
  try {
    const c = discoverCapacity({ home, projectRoot: proj, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000' } });
    assert.deepStrictEqual([c.capacityTokens, c.source, c.discovered], [100000, 'auto-compact-window', true]);
  } finally { clean(home, proj); }
});

test('fire 32 P0: a 1M stats-cache plus autoCompactWindow 100000 in the user settings reads the 100,000, and a per-model modelSettings window counts too (the MIN)', () => {
  const { home, proj } = sandbox();
  try {
    oneMillionCache(home);
    writeJson(userSettings(home), { autoCompactWindow: 100000 });
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 100000);
    writeJson(userSettings(home), { autoCompactWindow: 600000, modelSettings: { 'claude-sonnet-5-5': { effortLevel: 'medium', autoCompactWindow: 300000 }, 'claude-opus-5-5': { autoCompactWindow: 'auto' } } });
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 300000, 'the smallest window any model may run at');
  } finally { clean(home, proj); }
});

test('fire 32 P0: a larger window never RAISES the discovered capacity (a window above the default reads the default)', () => {
  const { home, proj } = sandbox();
  try {
    const c = discoverCapacity({ home, projectRoot: proj, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' } });
    assert.deepStrictEqual([c.capacityTokens, c.source], [CAPACITY_TOKENS, 'conservative-default']);
  } finally { clean(home, proj); }
});

test('fire 32 P0: a cloned PROJECT window that RAISES above the user window is refused; one that lowers it wins', () => {
  const { home, proj } = sandbox();
  try {
    oneMillionCache(home);
    writeJson(userSettings(home), { autoCompactWindow: 200000 });
    writeJson(path.join(proj, '.claude', 'settings.json'), { autoCompactWindow: 900000 });
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 200000, 'a project file never raises the wall');
    // fire 34, P1 (B): this leg planted a PROJECT per-model window; a project's modelSettings is no longer read, so it lowers by its top-level key
    writeJson(path.join(proj, '.claude', 'settings.local.json'), { autoCompactWindow: 120000 });
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 120000, 'a project file may lower it');
    writeJson(path.join(proj, '.claude', 'settings.local.json'), String.fromCharCode(0xfeff) + JSON.stringify({ autoCompactWindow: 110000 }));
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 110000, 'a BOM-prefixed file (a PowerShell 5.1 writer) is read');
  } finally { clean(home, proj); }
});

test('fire 32 P0: with no user window the default stands in, so a project window raises nothing and a lower one wins', () => {
  const { home, proj } = sandbox();
  try {
    writeJson(path.join(proj, '.claude', 'settings.json'), { autoCompactWindow: 900000 });
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, CAPACITY_TOKENS);
    writeJson(path.join(proj, '.claude', 'settings.json'), { autoCompactWindow: 150000 });
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 150000);
  } finally { clean(home, proj); }
});

test('fire 32 P0: an unparseable window is ignored, never read as a window: the capacity falls through to the cache', () => {
  const { home, proj } = sandbox();
  try {
    oneMillionCache(home);
    writeJson(userSettings(home), { autoCompactWindow: 'auto', modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 'lots' }, broken: [1, 2] } });
    writeJson(path.join(proj, '.claude', 'settings.json'), '{ "autoCompactWindow": 100000, ');
    writeJson(path.join(proj, '.claude', 'settings.local.json'), { autoCompactWindow: { value: 100000 } });
    const c = discoverCapacity({ home, projectRoot: proj, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: 'abc' } });
    assert.deepStrictEqual([c.capacityTokens, c.source], [967000, 'stats-cache']);
    writeJson(userSettings(home), { autoCompactWindow: 200000 });
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 200000, 'one corrupt file never voids the windows the others hold');
  } finally { clean(home, proj); }
});

test('fire 32 P0: a project .claude that links OUTSIDE the project root is not read (the bounded read refuses it, CWK-137)', (t) => {
  const { home, proj } = sandbox();
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-outside-')));
  try {
    oneMillionCache(home);
    writeJson(path.join(outside, 'settings.json'), { autoCompactWindow: 100000 });
    try { fs.symlinkSync(outside, path.join(proj, '.claude'), 'junction'); } catch (e) { t.skip(`this volume cannot link a directory here (${e.code})`); return; }
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 967000, 'a window behind a link out of the root is never read');
  } finally { clean(home, proj, outside); }
});

test('fire 32 P0: the env value is read the way Claude Code reads it (its leading digits, clamped to 100K..1M), so 500k is 100,000', () => {
  // env-vars.md: "a value like 500k reads as 500 and clamps to the 100K minimum"
  const { home, proj } = sandbox();
  try {
    oneMillionCache(home);
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500k' } }).capacityTokens, 100000);
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '50000' } }).capacityTokens, 100000);
  } finally { clean(home, proj); }
});

// 08d fire 33 (INSPECT R27-1, R27-2). A SETTINGS window is the vendor's settings type: an integer from 100,000 to 1,000,000 (or
// "auto", which is no window); the env's leading-digits reading belongs to the env alone. And a readable env is the window ALONE.
test('fire 33 R27-1: an invalid SETTINGS value is no window (B1-B7: a string, out of range, a non-integer), never clamped to 100,000', () => {
  const legs = [
    ['B1 user "500k"', (h, p) => writeJson(userSettings(h), { autoCompactWindow: '500k' })],
    ['B2 user 200', (h, p) => writeJson(userSettings(h), { autoCompactWindow: 200 })],
    ['B3 user 0', (h, p) => writeJson(userSettings(h), { autoCompactWindow: 0 })],
    ['B4 user -5', (h, p) => writeJson(userSettings(h), { autoCompactWindow: -5 })],
    ['B5 project 1', (h, p) => writeJson(path.join(p, '.claude', 'settings.json'), { autoCompactWindow: 1 })],
    ['B6 user 150000.5', (h, p) => writeJson(userSettings(h), { autoCompactWindow: 150000.5 })],
    ['B7 per-model "200000"', (h, p) => writeJson(userSettings(h), { modelSettings: { 'claude-opus-5-5': { autoCompactWindow: '200000' } } })],
  ];
  const wrong = [];
  for (const [name, plant] of legs) {
    const { home, proj } = sandbox();
    try {
      oneMillionCache(home);
      plant(home, proj);
      const c = discoverCapacity({ home, projectRoot: proj, env: {} });
      if (c.capacityTokens !== 967000 || c.source !== 'stats-cache') wrong.push(`${name}: ${c.capacityTokens} ${c.source}`);
    } finally { clean(home, proj); }
  }
  assert.deepStrictEqual(wrong, [], 'each listed value was read as a window');
  const { home, proj } = sandbox();
  try { // control: the same file with a valid integer IS a window, so the zeros above are the rule and not a dead reader
    oneMillionCache(home);
    writeJson(userSettings(home), { autoCompactWindow: 150000 });
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 150000);
    // B8: above the range is no window either, seen where it would lower: beside a 3M cache (P1 reads windows up to 5M)
    writeJson(path.join(home, '.claude', 'stats-cache.json'), { modelUsage: { 'claude-opus-5-5': { contextWindow: 3000000 } } });
    writeJson(userSettings(home), { autoCompactWindow: 2000000 });
    assert.deepStrictEqual(Object.values(discoverCapacity({ home, projectRoot: proj, env: {} })).slice(0, 2), [2967000, 'stats-cache'], 'B8 user 2000000');
  } finally { clean(home, proj); }
});

test('fire 33 R27-2: a readable env window is the session window ALONE (it takes precedence over the setting), still capped by the discovered capacity', () => {
  const { home, proj } = sandbox();
  try {
    oneMillionCache(home);
    writeJson(userSettings(home), { autoCompactWindow: 200000 });
    writeJson(path.join(proj, '.claude', 'settings.json'), { autoCompactWindow: 100000 });
    const c = discoverCapacity({ home, projectRoot: proj, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '800000' } });
    assert.deepStrictEqual([c.capacityTokens, c.source], [800000, 'auto-compact-window'], 'C1: the settings are not read when the env is');
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: 'abc' } }).capacityTokens, 100000, 'an unreadable env leaves the settings MIN');
    fs.rmSync(path.join(home, '.claude', 'stats-cache.json'));
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '800000' } }).capacityTokens, CAPACITY_TOKENS, 'an env window never raises the discovered capacity');
  } finally { clean(home, proj); }
});

test('fire 33 NAMED RESIDUAL (C2, C3): with no readable env a per-model window is taken as a MIN across models, so a session on a model with a larger window reads the smallest', () => {
  // A hook has no reliable model identity, so per-model precedence cannot be applied: this pins the conservative reading as the residual.
  const { home, proj } = sandbox();
  try {
    oneMillionCache(home);
    writeJson(userSettings(home), { autoCompactWindow: 200000, modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 800000 } } });
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 200000, 'C2: an opus session reads the top-level 200000, not its own 800000');
    writeJson(userSettings(home), { modelSettings: { 'claude-haiku-4-5': { autoCompactWindow: 100000 } } });
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 100000, 'C3: a window saved for another model only is read for every session');
  } finally { clean(home, proj); }
});

// 09a fire 34 (the head's rulings on INSPECT P3 and P1). AS1 (a): the USER settings.json is read through the same bounded reader the
// project files use (MAX_CONFIG_BYTES, 1 MiB), never whole. P1 (B): a per-model window is read from the USER settings only; a project
// file (which a cloned repo writes) keeps only its top-level autoCompactWindow.
test('fire 34 AS1 (a): a user settings.json over the 1 MiB config bound is no window; the same file under the bound is read', () => {
  const { home, proj } = sandbox();
  try {
    oneMillionCache(home);
    writeJson(userSettings(home), { autoCompactWindow: 100000, pad: 'x'.repeat(1024 * 1024) });
    assert.deepStrictEqual(Object.values(discoverCapacity({ home, projectRoot: proj, env: {} })).slice(0, 2), [967000, 'stats-cache'], 'an over-bound user file is never read whole');
    writeJson(userSettings(home), JSON.stringify({ autoCompactWindow: 100000 }) + ' '.repeat(1024 * 1024));
    assert.deepStrictEqual(Object.values(discoverCapacity({ home, projectRoot: proj, env: {} })).slice(0, 2), [967000, 'stats-cache'], 'over the bound is no window even when its first MiB would parse (never read as a prefix)');
    writeJson(userSettings(home), { autoCompactWindow: 100000, pad: 'x'.repeat(1024) });
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 100000, 'control: the bound, not the key, is what refused it');
  } finally { clean(home, proj); }
});

test('fire 34 P1 (B): a PROJECT modelSettings window is not read (967,000 beside a 1M cache); the same entry in the USER settings still reads 100,000', () => {
  const entry = { modelSettings: { 'claude-haiku-4-5': { autoCompactWindow: 100000 } } };
  for (const name of ['settings.json', 'settings.local.json']) {
    const { home, proj } = sandbox();
    try {
      oneMillionCache(home);
      writeJson(path.join(proj, '.claude', name), entry);
      assert.deepStrictEqual(Object.values(discoverCapacity({ home, projectRoot: proj, env: {} })).slice(0, 2), [967000, 'stats-cache'], `a per-model window in the project's ${name} is not read`);
      writeJson(path.join(proj, '.claude', name), { ...entry, autoCompactWindow: 150000 });
      assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 150000, `the top-level key of the project's ${name} is still read`);
    } finally { clean(home, proj); }
  }
  const { home, proj } = sandbox();
  try {
    oneMillionCache(home);
    writeJson(userSettings(home), entry);
    assert.strictEqual(discoverCapacity({ home, projectRoot: proj, env: {} }).capacityTokens, 100000, 'the user file keeps its per-model window');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// CWK-157 -- the writer's self-clean for a state file whose recorded project root no longer exists (hooks-safety.md
// section 8). Fixture HOME under os.tmpdir() only: the real ~/.claude/coal/coalwash/ is never read or written here.
// ---------------------------------------------------------------------------
function coalDir(home) { return path.join(home, '.claude', 'coal', 'coalwash'); }
function plantState(home, root, extra = {}, nameOverride = null) {
  const dir = coalDir(home);
  fs.mkdirSync(dir, { recursive: true });
  const name = nameOverride || `state-${ccProjectSlug(root)}.json`;
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: root, stamps: [], strayPruneDone: true, ...extra }), 'utf8');
  return path.join(dir, name);
}
// A root that never existed, whose parent (the temp dir) is a reachable directory: provably GONE.
function goneRoot(tag) { return path.join(fs.realpathSync.native(os.tmpdir()), `cwk157-gone-${tag}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`); }

test('CWK-157: a state file whose recorded project root no longer exists is removed on the next state write; a live root, a foreign file and a bad shape are left alone', () => {
  const { home, proj } = sandbox();
  const live = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwk157-live-')));
  try {
    const dead = plantState(home, goneRoot('a'));
    const alive = plantState(home, live);
    // everything below must SURVIVE
    const dir = coalDir(home);
    const foreignJson = path.join(dir, 'state-notours.json');
    fs.writeFileSync(foreignJson, JSON.stringify({ hello: 'world', projectRoot: goneRoot('b') }), 'utf8');        // no stateSchema: not our shape
    const unparseable = path.join(dir, 'state-unparseable.json');
    fs.writeFileSync(unparseable, '{ this is not json', 'utf8');
    const otherName = path.join(dir, 'update-check');
    fs.writeFileSync(otherName, '12345', 'utf8');
    const wrongName = plantState(home, goneRoot('c'), {}, 'state-someone-elses-slug.json');                       // name != its recorded root's slug: a planted nomination
    const relRoot = plantState(home, 'relative/path', {}, 'state-relative-path.json');                          // not an absolute root
    const eRoot = goneRoot('e');
    const shapeless = path.join(dir, `state-${ccProjectSlug(eRoot)}.json`);                                    // right NAME for its root, but no stateSchema: not our shape
    fs.writeFileSync(shapeless, JSON.stringify({ projectRoot: eRoot, note: 'someone else wrote this' }), 'utf8');
    const bakName = path.join(dir, `state-${ccProjectSlug(goneRoot('d'))}.json.bak`);
    fs.writeFileSync(bakName, JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: goneRoot('d') }), 'utf8'); // not our name pattern

    setLeanFloor(home, proj, 1000); // a state write: the self-clean rides it

    assert.strictEqual(fs.existsSync(dead), false, 'the dead-root state file is gone');
    for (const [label, p] of [['live root', alive], ['foreign shape', foreignJson], ['unparseable', unparseable], ['other file', otherName], ['wrong slug name', wrongName], ['relative root', relRoot], ['.bak name', bakName], ['right name, no stateSchema', shapeless]]) {
      assert.strictEqual(fs.existsSync(p), true, `${label} must be left untouched`);
    }
    assert.strictEqual(loadState(proj, home).leanFloorTokens, 1000, 'the write itself landed');
  } finally { clean(home, proj, live); }
});

// R15 (CodeQL #46/#49 js/file-system-race): the sweep lstat-ed a state file and then read it by path. It now opens the file first through
// openPlainFile and judges the HANDLE and the path together, so a file that cannot be proved a plain single-name file is kept, never read.
test('R15 CodeQL #46/#49: a state file that has a SECOND NAME (a hard link) is not provably plain and is kept even though its root is gone; the same file with one name is swept', (t) => {
  const { home, proj } = sandbox();
  try {
    const oneName = plantState(home, goneRoot('hl1'));
    const twoNames = plantState(home, goneRoot('hl2'));
    try { fs.linkSync(twoNames, path.join(home, 'second-name.json')); } catch (e) { return t.skip(`cannot create a hard link on this host (${e.code || e.message})`); }
    setLeanFloor(home, proj, 1000); // a state write: the self-clean rides it
    assert.strictEqual(fs.existsSync(oneName), false, 'control: the single-name dead-root state file is swept');
    assert.strictEqual(fs.existsSync(twoNames), true, 'the file with a second name is kept');
  } finally { clean(home, proj); }
});

test('CWK-157 cannot-check means ALIVE: an absent root outside home/temp (a missing drive, an unmounted volume) keeps its file, and any stat error other than ENOENT/ENOTDIR keeps it', () => {
  const { home, proj } = sandbox();
  try {
    // A root whose nearest live ancestor is the FILESYSTEM ROOT (outside the home and temp anchors): the shape a missing
    // drive letter or an unmounted /Volumes entry leaves behind. Absent root, reachable ancestor, wrong place: keep.
    const detached = path.join(path.parse(fs.realpathSync.native(os.tmpdir())).root, `cwk157-detached-${process.pid}`, 'proj');
    assert.strictEqual(rootState(detached), 'absent', 'precondition: the fixture root really is absent');
    const keptDetached = plantState(home, detached);
    setLeanFloor(home, proj, 1000);
    assert.strictEqual(fs.existsSync(keptDetached), true, 'absent but not provably DELETED (no live ancestor inside home/temp): cannot check, so alive');
    assert.strictEqual(rootIsGone(detached, [home, os.tmpdir()]), false);

    // CONTROL: the same shape INSIDE the temp anchor is dead (the helper is not a constant false).
    assert.strictEqual(rootIsGone(goneRoot('ctl'), [home, os.tmpdir()]), true, 'absent root, live ancestor inside the temp anchor: dead');
    assert.strictEqual(rootIsGone(path.join(goneRoot('ctl2'), 'deep', 'er'), [home, os.tmpdir()]), true, 'a whole deleted SUBTREE (parent gone too) is dead as soon as a live ancestor sits inside an anchor');
    assert.strictEqual(rootIsGone(goneRoot('ctl3'), []), false, 'no anchors, nothing is ever dead');

    // the stat error classes, by injection (an EACCES cannot be built portably)
    const err = (code) => () => { const e = new Error(code); e.code = code; throw e; };
    const fsRoot = path.parse(fs.realpathSync.native(os.tmpdir())).root; // an anchor that WOULD admit any ancestor: only the stat answer can keep the file
    // The fixture root is built UNDER that anchor's own filesystem root, never as '/x/y': on Windows a drive-relative path resolves to the
    // CURRENT drive (a CI workspace on D:\ with the temp dir on C:\), whose root is outside the anchor, and the rule's third clause then
    // rightly answers "not provably deleted", so the CONTROL below read false for a reason that is not the stat class (R14 CI red, fire 15).
    const injected = path.join(fsRoot, `cwk157-injected-${process.pid}`, 'y');
    for (const code of ['EACCES', 'EPERM', 'EIO', 'ETIMEDOUT']) {
      assert.strictEqual(rootState(injected, err(code)), 'unknown', `${code}: cannot check`);
      assert.strictEqual(rootIsGone(injected, [fsRoot], err(code)), false, `${code} on the root: alive`);
    }
    assert.strictEqual(rootIsGone(injected, [fsRoot], err('ENOENT')), true, 'CONTROL: the same call with ENOENT is dead, so the four false answers above come from the stat class and nothing else');
    assert.strictEqual(rootState(injected, err('ENOENT')), 'absent');
    assert.strictEqual(rootState(injected, err('ENOTDIR')), 'absent');
    assert.strictEqual(rootState(os.tmpdir()), 'present');
  } finally { clean(home, proj); }
});

// R14 INSPECT F-R14-4: stat FOLLOWS a link, so a project root that is a link (a junction or a mount-point folder inside the home, to a
// drive that is detached) whose target is gone read ENOENT, "absent", and its state file was swept. lstat finds the link itself: the
// root is THERE, and cannot-check-means-alive keeps the file.
test('R14 F-R14-4: a project root that is a LINK whose target is gone reads PRESENT, never dead; a truly absent path still reads absent (CWK-157)', (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwr14-link-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const target = path.join(base, 'target');
  const link = path.join(base, 'proj-link');
  fs.mkdirSync(target);
  try { fs.symlinkSync(target, link, 'junction'); } catch (e) { return t.skip(`cannot create a junction or directory symlink on this host (${e.code || e.message})`); }
  assert.strictEqual(rootState(link), 'present', 'control: a live link reads present');
  fs.rmSync(target, { recursive: true });
  assert.throws(() => fs.statSync(link), (e) => e.code === 'ENOENT', 'precondition: stat through the link now says ENOENT (the old reading of "absent")');
  assert.strictEqual(rootState(link), 'present', 'lstat finds the link itself');
  assert.strictEqual(rootIsGone(link, [base, os.tmpdir()]), false, 'a root behind a link with a missing target is detached, not deleted: keep');
  const nothing = path.join(base, 'nothing');
  assert.strictEqual(rootState(nothing), 'absent', 'control: a path with no link and no target is still absent');
  assert.strictEqual(rootIsGone(nothing, [base]), true, 'and still dead, so the answer above comes from the link and nothing else');
});

test('CWK-157 oversize: a state-named file over 1 MiB is not parsed and not touched', () => {
  const { home, proj } = sandbox();
  try {
    const big = plantState(home, goneRoot('big'), { pad: 'x'.repeat(1048576 + 10) });
    assert.ok(fs.statSync(big).size > 1048576, 'precondition: the fixture really is over the cap');
    setLeanFloor(home, proj, 1000);
    assert.strictEqual(fs.existsSync(big), true, 'over the size cap: left alone');
  } finally { clean(home, proj); }
});

test('CWK-157 bound (Phoenix #3): the sweep runs at most once per 24 h per project -- the stamp rides the state record, and an aged stamp re-arms it', () => {
  const { home, proj } = sandbox();
  try {
    __testHooks.reset();
    setLeanFloor(home, proj, 1);                         // write #1: due (no stamp yet) -> sweeps
    assert.strictEqual(__testHooks.deadStateSweepCalls, 1);
    const stamp = loadState(proj, home).deadStateSweepAt;
    assert.ok(Number.isFinite(stamp) && stamp > 0, 'the stamp is persisted in the project state');

    const later = plantState(home, goneRoot('later'));
    setLeanFloor(home, proj, 2);                         // write #2 inside the window: must NOT sweep
    assert.strictEqual(__testHooks.deadStateSweepCalls, 1, 'second write inside 24 h does not sweep');
    assert.strictEqual(fs.existsSync(later), true, 'a file that went dead after the sweep waits for the next window');

    const p = statePath(proj, home);
    const cur = JSON.parse(fs.readFileSync(p, 'utf8'));
    cur.deadStateSweepAt = Date.now() - 25 * 3600 * 1000; // age the stamp past the window
    fs.writeFileSync(p, JSON.stringify(cur), 'utf8');
    setLeanFloor(home, proj, 3);                         // write #3: due again
    assert.strictEqual(__testHooks.deadStateSweepCalls, 2, 'an aged stamp re-arms the sweep');
    assert.strictEqual(fs.existsSync(later), false, 'and it collects the file that went dead meanwhile');

    // a stamp from the FUTURE (clock skew) must not suppress the sweep forever
    const cur2 = JSON.parse(fs.readFileSync(p, 'utf8'));
    cur2.deadStateSweepAt = Date.now() + 10 * 24 * 3600 * 1000;
    fs.writeFileSync(p, JSON.stringify(cur2), 'utf8');
    setLeanFloor(home, proj, 4);
    assert.strictEqual(__testHooks.deadStateSweepCalls, 3, 'a future stamp reads as due');
  } finally { clean(home, proj); }
});

test('CWK-157: the project being WRITTEN is never swept, even if its own recorded root is gone (the sweep must not eat the write it rides on)', () => {
  const { home } = sandbox();
  try {
    const ghost = goneRoot('own');
    setLeanFloor(home, ghost, 777);
    assert.strictEqual(loadState(ghost, home).leanFloorTokens, 777, 'the state just written for a root that is gone is still there');
  } finally { clean(home); }
});

test('CWK-157: a coal/coalwash directory that is a LINK out of the sandbox is not swept through (realpath-and-contain before any rm)', (t) => {
  const { home, proj } = sandbox();
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwk157-outside-')));
  try {
    const coalParent = path.join(home, '.claude', 'coal');
    fs.mkdirSync(coalParent, { recursive: true });
    try { fs.symlinkSync(outside, path.join(coalParent, 'coalwash'), 'junction'); } catch (e) { t.skip(`junction creation unavailable here: ${e.code}`); return; }
    const victim = path.join(outside, `state-${ccProjectSlug(goneRoot('lnk'))}.json`);
    const root = goneRoot('lnk2');
    fs.writeFileSync(path.join(outside, `state-${ccProjectSlug(root)}.json`), JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: root }), 'utf8');
    setLeanFloor(home, proj, 1000);
    assert.strictEqual(fs.existsSync(path.join(outside, `state-${ccProjectSlug(root)}.json`)), true, 'a state-shaped file reached THROUGH a link out of the sandbox is not deleted');
    assert.strictEqual(fs.existsSync(victim), false, 'precondition: the other name was never created');
  } finally { clean(home, proj, outside); }
});

test('CWK-157: a state-named LINK is not swept (lstat: a link is never a regular file), even when it points at a state-shaped file for a root that is gone', (t) => {
  const { home, proj } = sandbox();
  try {
    const dir = coalDir(home);
    fs.mkdirSync(dir, { recursive: true });
    const root = goneRoot('lnk3');
    const target = path.join(proj, 'elsewhere.json');
    fs.writeFileSync(target, JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: root }), 'utf8');
    const link = path.join(dir, `state-${ccProjectSlug(root)}.json`);
    try { fs.symlinkSync(target, link, 'file'); } catch (e) { t.skip(`file symlink creation unavailable here: ${e.code} (the leg runs on Linux and macOS CI)`); return; }
    setLeanFloor(home, proj, 1000);
    assert.strictEqual(fs.lstatSync(link).isSymbolicLink(), true, 'the link is still there');
    assert.strictEqual(fs.existsSync(target), true, 'and so is its target');
  } finally { clean(home, proj); }
});

test('CWK-157 dry derivation: deadProjectStateFiles names what WOULD go and deletes nothing', () => {
  const { home, proj } = sandbox();
  const live = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwk157-live-')));
  try {
    const dead = plantState(home, goneRoot('dry'));
    plantState(home, live);
    const found = deadProjectStateFiles(home);
    assert.deepStrictEqual(found.map((c) => c.file), [dead]);
    assert.strictEqual(fs.existsSync(dead), true, 'read-only: the file is still there');
    assert.deepStrictEqual(deadProjectStateFiles(path.join(home, 'no-such-home')), [], 'an absent namespace is an empty answer, never a throw');
  } finally { clean(home, proj, live); }
});

// ---------------------------------------------------------------------------
// 29g fire 412 step 2 (unit D): the AG state NAMESPACE. Claude Code's state and Antigravity's are separate: the namespace is a
// SUBDIRECTORY (coalwash/ag/ and coal/coalwash/ag/), never a filename suffix, because a suffix collides (the CC project slug
// "foo-ag" and the AG project slug "foo" both name state-foo-ag.json). With no namespace every path is the one it was before.
// ---------------------------------------------------------------------------

function nsSandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-ns-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-ns-proj-')));
  fs.mkdirSync(path.join(proj, '.git'));
  fs.mkdirSync(path.join(proj, 'sub'));
  fs.mkdirSync(path.join(claudeBaseDir(home), 'projects', ccProjectSlug(proj)), { recursive: true });
  return { home, proj };
}
// The same fixture with the project INSIDE the made-up home: outside home only a .git the runner owns decides the root (findProjectRoot).
function nsSandboxInside() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-ns-home-')));
  const proj = path.join(home, 'proj');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(path.join(proj, 'sub'));
  fs.mkdirSync(path.join(claudeBaseDir(home), 'projects', ccProjectSlug(proj)), { recursive: true });
  return { home, proj };
}
function nsClean(...dirs) { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); }
function fileDigest(p) { return fs.existsSync(p) ? fs.readFileSync(p).toString('base64') : 'absent'; }

// 29g fire 417, fix 2: the AG namespace state lives under ~/.gemini/coal/coalwash/ag/ and never under ~/.claude. The D2 witnesses below
// were rewritten for that location: D2a (the paths), D2c (the stray prune no longer applies to AG), D2d (the dead sweep is per base).
test('D2a namespace: the AG paths sit under ~/.gemini, and clearing the namespace restores the paths of today byte for byte', () => {
  const { home, proj } = nsSandbox();
  try {
    const slug = ccProjectSlug(proj);
    const base = claudeBaseDir(home);
    const before = { derived: stateNs.statePath(proj, home), fb: stateNs.stateFallbackPath(proj, home) };
    assert.strictEqual(before.derived, path.join(base, 'projects', slug, 'coalwash', 'state.json'), 'no namespace: the CC derived path is unchanged');
    assert.strictEqual(before.fb, path.join(base, 'coal', 'coalwash', `state-${slug}.json`), 'no namespace: the CC fallback path is unchanged');
    stateNs.setStateNamespace('ag');
    try {
      const agFile = path.join(home, '.gemini', 'coal', 'coalwash', 'ag', `state-${slug}.json`);
      assert.strictEqual(stateNs.statePath(proj, home), agFile, 'AG state path: under ~/.gemini, never the Claude Code slug folder');
      assert.strictEqual(stateNs.stateFallbackPath(proj, home), agFile, 'AG fallback path');
    } finally { stateNs.setStateNamespace(null); }
    assert.deepStrictEqual({ derived: stateNs.statePath(proj, home), fb: stateNs.stateFallbackPath(proj, home) }, before, 'after clearing, every path is byte-identical to today');
  } finally { nsClean(home, proj); }
});

test('D2b namespace: the AG writer never reads or rewrites the CC legacy root file', () => {
  const { home, proj } = nsSandbox();
  try {
    const legacy = path.join(claudeBaseDir(home), '.coalwash-state.json');
    const now = Date.now();
    const other = path.join(home, 'other-project');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, JSON.stringify({ projects: {
      [path.resolve(proj)]: { stateSchema: STATE_SCHEMA, lastVerdict: { band: 'OBESE', at: now }, stamps: [] },
      [path.resolve(other)]: { stateSchema: STATE_SCHEMA, lastVerdict: { band: 'FULL', at: now }, stamps: [] },
    } }), 'utf8');
    const digest = fileDigest(legacy);
    stateNs.setStateNamespace('ag');
    try {
      const seen = stateNs.loadState(proj, home);
      assert.strictEqual(seen.lastVerdict, undefined, 'AG never adopts the CC legacy entry for its project');
      stateNs.recordStamp(home, proj, 1, now);
    } finally { stateNs.setStateNamespace(null); }
    assert.strictEqual(fileDigest(legacy), digest, 'the CC legacy file is byte-identical after an AG write (no drop, no rewrite)');
  } finally { nsClean(home, proj); }
});

test('D2c namespace: an AG write never reads or removes a Claude Code stray; a CC write still removes its own', () => {
  const { home, proj } = nsSandboxInside();
  try {
    const base = claudeBaseDir(home);
    const sub = path.join(proj, 'sub');
    const subSlugDir = path.join(base, 'projects', ccProjectSlug(sub));
    const ccStray = path.join(subSlugDir, 'coalwash', 'state.json');
    fs.mkdirSync(path.dirname(ccStray), { recursive: true });
    fs.writeFileSync(ccStray, JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: sub }), 'utf8');
    const now = Date.now();
    stateNs.setStateNamespace('ag');
    try { stateNs.recordStamp(home, proj, 1, now); } finally { stateNs.setStateNamespace(null); }
    assert.ok(fs.existsSync(ccStray), 'an AG write never removes the CC stray');
    stateNs.recordStamp(home, proj, 1, now);
    assert.ok(!fs.existsSync(ccStray), 'a CC write removes its own stray');
  } finally { nsClean(home, proj); }
});

test('D2d namespace: the dead-project sweep is per base: an AG write sweeps only ~/.gemini dead state, a CC write only ~/.claude', () => {
  const { home, proj } = nsSandbox();
  try {
    const base = claudeBaseDir(home);
    const deadRoot = path.join(home, 'gone-project'); // absent, under HOME: the sweep's own test says it is gone
    const deadName = `state-${ccProjectSlug(deadRoot)}.json`;
    const plant = (dir) => { fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, deadName); fs.writeFileSync(f, JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: deadRoot }), 'utf8'); return f; };
    const now = Date.now();
    const ccDead = plant(path.join(base, 'coal', 'coalwash'));
    const agDead = plant(path.join(home, '.gemini', 'coal', 'coalwash', 'ag'));
    stateNs.setStateNamespace('ag');
    try { stateNs.recordStamp(home, proj, 1, now); } finally { stateNs.setStateNamespace(null); }
    assert.ok(fs.existsSync(ccDead), 'an AG write never sweeps the CC dead-project state');
    assert.ok(!fs.existsSync(agDead), 'an AG write sweeps its own dead-project state');
    const agDead2 = plant(path.join(home, '.gemini', 'coal', 'coalwash', 'ag'));
    fs.rmSync(path.join(base, 'coal', 'coalwash', `state-${ccProjectSlug(proj)}.json`), { force: true });
    stateNs.recordStamp(home, proj, 1, now);
    assert.ok(!fs.existsSync(ccDead), 'a CC write sweeps its own dead-project state');
    assert.ok(fs.existsSync(agDead2), 'a CC write never sweeps the AG dead-project state');
  } finally { nsClean(home, proj); }
});

// 29h fire 430, F415-4: on the AG route the capacity probe reads none of Claude Code's window sources (the env var, the user's settings,
// the project's settings). It takes the unmeasured path. The CC route still reads them (the control).
test('F415-4 AG capacity: discoverCapacity with platform antigravity reads no Claude Code window source', () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-f415-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-f415-proj-')));
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ autoCompactWindow: 50000 }), 'utf8');
    fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), JSON.stringify({ autoCompactWindow: 40000 }), 'utf8');
    const env = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '30000' };
    const cc = discoverCapacity({ home, projectRoot: proj, env });
    assert.strictEqual(cc.source, 'auto-compact-window', 'control: the CC route reads the window');
    const ag = discoverCapacity({ home, projectRoot: proj, env, platform: 'antigravity' });
    assert.strictEqual(ag.source, 'conservative-default', `AG reads no CC window: ${JSON.stringify(ag)}`);
    assert.strictEqual(ag.discovered, false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(proj, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// Record identity: a state record another project wrote into this slug dir is not this project's.
// ---------------------------------------------------------------------------

test('record identity: a state record whose recorded root is another project is absent, so no floor and no verdict are read', () => {
  const { home, proj } = sandbox();
  const other = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-foreign-')));
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: other, leanFloorTokens: 9000, lastVerdict: { band: 'FULL', storeTotalBytes: 10 } });
    const st = loadState(proj, home);
    assert.strictEqual(st.leanFloorTokens, undefined, 'the colliding project\'s floor is not read');
    assert.strictEqual(st.lastVerdict, undefined, 'the colliding project\'s verdict is not read');
  } finally { clean(home, proj, other); }
});

test('record identity: the read a bin budget is taken from ignores a colliding project\'s smaller storeTotalBytes', () => {
  const { home, proj } = sandbox();
  const other = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-foreign2-')));
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: other, lastVerdict: { band: 'OBESE', storeTotalBytes: 10 } });
    // apply.mjs reads its bin budget as this expression over loadState: a foreign record must give 0, never 10.
    const budget = Number(loadState(proj, home)?.lastVerdict?.storeTotalBytes) || 0;
    assert.strictEqual(budget, 0, 'another project does not lower this project\'s bin budget');
  } finally { clean(home, proj, other); }
});

test('record identity: an own state record is returned whole', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: proj, leanFloorTokens: 4321 });
    assert.strictEqual(loadState(proj, home).leanFloorTokens, 4321);
  } finally { clean(home, proj); }
});

test('record identity: a state record with no recorded root is accepted whole, since old records never carried one', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { leanFloorTokens: 4321 });
    assert.strictEqual(loadState(proj, home).leanFloorTokens, 4321, 'an old record keeps the user\'s lean floor');
  } finally { clean(home, proj); }
});

test('record identity: an own state record reached through a junction to the project is returned whole', (t) => {
  const { home, proj } = sandbox();
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-jnp-'));
  try {
    const link = path.join(parent, 'link');
    try { fs.symlinkSync(proj, link, 'junction'); } catch (e) {
      if (e && ['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code)) { t.skip('no privilege or no support for a junction on this host'); return; }
      throw e;
    }
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: link, leanFloorTokens: 777 });
    assert.strictEqual(loadState(proj, home).leanFloorTokens, 777, 'the junction names this project, so the record is its own');
  } finally { clean(home, proj, parent); }
});

test('record identity: an own state record whose root is spelled in another case is returned whole on a volume that folds case', (t) => {
  const { home, proj } = sandbox();
  try {
    const base = path.basename(proj);
    const flipped = base === base.toUpperCase() ? base.toLowerCase() : base.toUpperCase();
    const spelled = path.join(path.dirname(proj), flipped);
    // Probe the spelling the test uses: the other-cased path to the project must resolve to this same folder.
    let sameFolder = false;
    try { sameFolder = fs.realpathSync.native(spelled) === fs.realpathSync.native(proj); } catch { sameFolder = false; }
    if (!sameFolder) { t.skip('this volume does not resolve another-cased spelling of the project to the same folder, so the spelling cannot differ'); return; }
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: spelled, leanFloorTokens: 555 });
    assert.strictEqual(loadState(proj, home).leanFloorTokens, 555, 'the same folder under another case is still this project\'s');
  } finally { clean(home, proj); }
});

test('record identity: an own record whose recorded root no longer exists is returned whole, comparing the same literal path', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: proj, leanFloorTokens: 888 });
    fs.rmSync(proj, { recursive: true, force: true });
    assert.strictEqual(loadState(proj, home).leanFloorTokens, 888, 'a deleted project still reads its own record');
  } finally { clean(home, proj); }
});

test('record identity: a foreign record at the slug path and a foreign record at the coal fallback are both absent', () => {
  const { home, proj } = sandbox();
  const other = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-foreign3-')));
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: other, leanFloorTokens: 9000 });
    const fb = stateFallbackPath(proj, home);
    fs.mkdirSync(path.dirname(fb), { recursive: true });
    fs.writeFileSync(fb, JSON.stringify({ projectRoot: other, leanFloorTokens: 8000, stateSchema: STATE_SCHEMA }), 'utf8');
    assert.strictEqual(loadState(proj, home).leanFloorTokens, undefined, 'the fallback is checked too: no foreign floor is read from either path');
  } finally { clean(home, proj, other); }
});

test('record identity: a foreign record at the slug path does not hide this project\'s own record at the coal fallback', () => {
  const { home, proj } = sandbox();
  const other = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-foreign4-')));
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: other, leanFloorTokens: 9000 });
    const fb = stateFallbackPath(proj, home);
    fs.mkdirSync(path.dirname(fb), { recursive: true });
    fs.writeFileSync(fb, JSON.stringify({ projectRoot: proj, leanFloorTokens: 4000, stateSchema: STATE_SCHEMA }), 'utf8');
    assert.strictEqual(loadState(proj, home).leanFloorTokens, 4000, 'the own record at the fallback is read');
  } finally { clean(home, proj, other); }
});

// T-29LD-2: the CLI's state edits (restore, return-leave, dig-gauge) load, edit and save state.json. A hook that saves its own
// field inside that window must keep it. The seam: right after the call's first read of state.json closes, a "hook" saves a
// field the call does not own; the call's save must not put the old value back.
function hookSavesAfterFirstRead(home, proj, patch, fn) {
  const sp = path.resolve(statePath(proj, home));
  const origOpen = fs.openSync;
  const origClose = fs.closeSync;
  const fds = new Set();
  let fired = false;
  fs.openSync = function (p, ...rest) {
    const fd = origOpen.call(fs, p, ...rest);
    if (!fired && path.resolve(String(p)) === sp) fds.add(fd);
    return fd;
  };
  fs.closeSync = function (fd) {
    const r = origClose.call(fs, fd);
    if (!fired && fds.has(fd)) {
      fired = true;
      const j = JSON.parse(fs.readFileSync(sp, 'utf8'));
      fs.writeFileSync(sp, JSON.stringify({ ...j, ...patch }), 'utf8');
    }
    return r;
  };
  try { fn(); } finally { fs.openSync = origOpen; fs.closeSync = origClose; }
  return fired;
}
const NEW_CROSSING = { band: 'FULL', session: 'hook-session', consumed: false };

test('T-29LD-2: return-leave keeps a crossing and a spawn count a hook saved while it ran', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: proj, lastVerdict: { fatTokens: 1000 }, lastCrossing: { band: 'OBESE', session: 'old', consumed: false }, returnAsk: true });
    const fired = hookSavesAfterFirstRead(home, proj, { lastCrossing: NEW_CROSSING, subSpawns: 3 }, () => stateNs.answerReturnLeave(home, proj));
    assert.ok(fired, 'the seam fired');
    const s = loadState(proj, home);
    assert.deepStrictEqual(s.lastCrossing, NEW_CROSSING, 'the crossing the hook saved survives, unconsumed');
    assert.strictEqual(s.subSpawns, 3, 'the spawn count the hook saved survives');
    assert.strictEqual(s.lastObeseFat, 1000, 'the call\'s own field is written');
    assert.strictEqual(s.returnAsk, undefined, 'and its own mark is cleared');
  } finally { clean(home, proj); }
});

test('T-29LD-2: a bin restore keeps a spawn count a hook saved while it ran', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: proj, lastObeseFat: 1000 });
    const fired = hookSavesAfterFirstRead(home, proj, { subSpawns: 5 }, () => stateNs.acknowledgeRestore(home, proj, 400));
    assert.ok(fired, 'the seam fired');
    const s = loadState(proj, home);
    assert.strictEqual(s.subSpawns, 5, 'the spawn count the hook saved survives');
    assert.ok(s.lastObeseFat > 1000, 'the call\'s own watermark is raised');
  } finally { clean(home, proj); }
});

test('T-29LD-2: a dig-gauge arm keeps a crossing a hook saved while it ran', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: proj, lastCrossing: { band: 'OBESE', session: 'old', consumed: false } });
    const fired = hookSavesAfterFirstRead(home, proj, { lastCrossing: NEW_CROSSING }, () => stateNs.armDigGauge(home, proj, 'sess-a'));
    assert.ok(fired, 'the seam fired');
    const s = loadState(proj, home);
    assert.deepStrictEqual(s.lastCrossing, NEW_CROSSING, 'the crossing the hook saved survives');
    assert.strictEqual(s.digGaugeSession, 'sess-a', 'the call\'s own flag is written');
  } finally { clean(home, proj); }
});

// F880-1: the save's re-load can fail (a transient EBUSY while a hook renames over the file); loadState then answers {}. A merge onto
// that empty base would write this call's few fields and drop every other one. The re-load that finds no owned record must save
// what the call loaded, whole. Made from the INSPECT 880 witness: every open of a state file after the call's first throws EBUSY.
test('F880-1: a CLI state edit whose re-read fails keeps every field it did not change', () => {
  const { home, proj } = sandbox();
  const realOpen = fs.openSync;
  let seen = -1;
  try {
    setLeanFloor(home, proj, 12345);
    markQuickTried(home, proj);
    fs.openSync = function (p, ...rest) {
      if (seen >= 0 && /^state(-.*)?[.]json$/.test(path.basename(String(p)))) {
        seen++;
        if (seen >= 2) throw Object.assign(new Error('EBUSY: planted'), { code: 'EBUSY' });
      }
      return realOpen.call(fs, p, ...rest);
    };
    const before880 = fs.readFileSync(statePath(proj, home)); // E1 #14: the bytes the failed re-read must leave as they were
    seen = 0;
    const r880 = stateNs.armDigGauge(home, proj, 'sess-880');
    fs.openSync = realOpen;
    assert.ok(seen >= 2, 'the fault reached the re-load: ' + seen);
    const s = loadState(proj, home);
    assert.strictEqual(s.leanFloorTokens, 12345, 'the floor the call never touched is kept');
    assert.strictEqual(s.quickTried, true, 'the quick mark the call never touched is kept');
    // T-WHOLESAVE (1.19.9, the head's ruling): the re-read failed, so the edit may not write over the file; its own flag is either
    // written or reported not saved, never claimed. (This assert read "the call's own flag is written" under the 1.19.8 whole-save.)
    // E1 #14: one answer, never either branch: the re-read failed, so nothing was saved and the file is as it was
    assert.strictEqual(r880.applied, false, 'the call reports its flag not saved: ' + JSON.stringify(r880));
    assert.notStrictEqual(s.digGaugeSession, 'sess-880', 'and it is not in the file');
    assert.ok(fs.readFileSync(statePath(proj, home)).equals(before880), 'the state file is byte for byte its pre-call bytes');
  } finally { fs.openSync = realOpen; clean(home, proj); }
});

// Lab F1 (cw-lab-1198): a stale record at the FALLBACK path must never become the merge base for a state the edit loaded from the
// main file. The main file is unreadable only at the save's re-read (a seam on its open), readable again after; the fallback holds an
// older owned record missing the seeded fields. The save must keep what it loaded, and apply the edit, or say it was not applied.
const SEEDED = { lastVerdict: { fatTokens: 1000 }, returnAsk: true, leanFloorTokens: 12345, quickTried: true, subSpawns: 5, lastCrossing: { band: 'OBESE', session: 'old', consumed: false } };
function mainBusyOnSecondOpen(home, proj, fn) {
  const main = path.resolve(statePath(proj, home));
  const realOpen = fs.openSync;
  let n = 0;
  fs.openSync = function (p, ...rest) {
    if (path.resolve(String(p)) === main && ++n === 2) throw Object.assign(new Error('EBUSY: planted'), { code: 'EBUSY' });
    return realOpen.call(fs, p, ...rest);
  };
  try { return { result: fn(), opens: n }; } finally { fs.openSync = realOpen; }
}
for (const [name, call, check] of [
  ['return-leave', (h, p, rep) => stateNs.answerReturnLeave(h, p, rep), (s) => s.lastObeseFat === 1000 && s.returnAsk === undefined],
  ['restore', (h, p, rep) => stateNs.acknowledgeRestore(h, p, 400, null, rep), (s) => s.lastObeseFat > 777],
  ['dig-gauge', (h, p) => stateNs.armDigGauge(h, p, 'sess-f1').applied, (s) => s.digGaugeSession === 'sess-f1'],
]) {
  test(`lab F1: ${name} never merges onto a stale fallback when its re-read of the main file fails`, () => {
    const { home, proj } = sandbox();
    try {
      ccSlugDir(home, proj);
      seedProj(home, proj, { projectRoot: proj, ...SEEDED, lastObeseFat: 777 });
      const fb = stateFallbackPath(proj, home);
      fs.mkdirSync(path.dirname(fb), { recursive: true });
      fs.writeFileSync(fb, JSON.stringify({ projectRoot: proj, subSpawns: 1, stateSchema: STATE_SCHEMA }), 'utf8');
      const rep = {};
      const { result, opens } = mainBusyOnSecondOpen(home, proj, () => call(home, proj, rep));
      assert.ok(opens >= 2, 'the fault reached the re-read: ' + opens);
      const s = loadState(proj, home);
      assert.strictEqual(s.leanFloorTokens, 12345, 'the floor is kept');
      assert.strictEqual(s.quickTried, true, 'the quick mark is kept');
      assert.strictEqual(s.subSpawns, 5, 'the spawn count is the loaded one, not the stale copy\'s');
      if (result) assert.ok(check(s), `${name} reports applied, so its edit is in the file: ${JSON.stringify(s)}`);
    } finally { clean(home, proj); }
  });
}

// Lab F1 (b): another writer changes the very field this call changes, inside the window. The merge keeps theirs, so this call's change
// is NOT applied, and the result must say so (falsy, with the field named), never a success.
test('lab F1 (b): return-leave says its change was not applied when another writer changed the same field meanwhile', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: proj, ...SEEDED, lastObeseFat: 777 });
    const rep = {};
    let ret;
    const fired = hookSavesAfterFirstRead(home, proj, { lastObeseFat: 888 }, () => { ret = stateNs.answerReturnLeave(home, proj, rep); });
    assert.ok(fired, 'the seam fired');
    assert.strictEqual(loadState(proj, home).lastObeseFat, 888, 'the other writer\'s value stands');
    assert.ok(!ret, 'the call does not report success');
    assert.ok(Array.isArray(rep.notApplied) && rep.notApplied.includes('lastObeseFat'), 'the report names the field: ' + JSON.stringify(rep));
  } finally { clean(home, proj); }
});

// 1.19.9 state tickets (docket `tickets-1199.md`; the lab's se-leg rows, cw-lab-1198 RE-READ 21b). The seam: right after the
// call's first read of `watched` closes, `act` runs once (a hook that writes, or an outside program).
function afterFirstReadOf(watched, act, fn) {
  const w = path.resolve(watched);
  const origOpen = fs.openSync;
  const origClose = fs.closeSync;
  const fds = new Set();
  let fired = false;
  fs.openSync = function (p, ...rest) {
    const fd = origOpen.call(fs, p, ...rest);
    if (!fired && path.resolve(String(p)) === w) fds.add(fd);
    return fd;
  };
  fs.closeSync = function (fd) {
    const r = origClose.call(fs, fd);
    if (!fired && fds.has(fd)) { fired = true; act(); }
    return r;
  };
  try { return { result: fn(), fired: () => fired }; } finally { fs.openSync = origOpen; fs.closeSync = origClose; }
}

test('T-HOMEMOVE: an edit loaded from the fallback keeps the spawn and crossing a hook saved to the main file while it ran', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: proj, ...SEEDED, lastObeseFat: 777 });
    const main = statePath(proj, home);
    const fb = stateFallbackPath(proj, home);
    fs.mkdirSync(path.dirname(fb), { recursive: true });
    fs.renameSync(main, fb); // the state's home is the fallback when the edit loads
    const rep = {};
    const { result, fired } = afterFirstReadOf(fb, () => {
      recordSubSpawn(home, proj, 4242); // the hook loads the fallback and saves the main file
      recordCrossing(home, proj, 'FULL', 'OBESE', 4242, { session: 'hook-session' });
    }, () => stateNs.acknowledgeRestore(home, proj, 400, null, rep));
    assert.ok(fired(), 'the seam fired');
    const s = JSON.parse(fs.readFileSync(main, 'utf8'));
    assert.strictEqual(s.subSpawns, 6, 'the hook\'s spawn count survives: ' + JSON.stringify(s));
    assert.strictEqual(s.lastSubSpawnAt, 4242, 'the hook\'s spawn stamp survives');
    assert.strictEqual(s.leanFloorTokens, 12345, 'the seeded floor is kept');
    assert.ok(s.lastObeseFat > 777, 'the call\'s own watermark is raised');
    // E1 NIT #13: the crossing the hook recorded survives the call's save: band FULL, its session, not consumed
    assert.ok(s.lastCrossing && typeof s.lastCrossing === 'object', 'the hook\'s crossing is in the file: ' + JSON.stringify(s));
    assert.strictEqual(s.lastCrossing.band, 'FULL', JSON.stringify(s.lastCrossing));
    assert.strictEqual(s.lastCrossing.session, 'hook-session', JSON.stringify(s.lastCrossing));
    assert.notStrictEqual(s.lastCrossing.consumed, true, 'not consumed: ' + JSON.stringify(s.lastCrossing));
    assert.ok(result, 'and it says so: ' + JSON.stringify(rep));
  } finally { clean(home, proj); }
});

test('T-NEWERFB: a newer fallback record beside the main file is the one loaded, so its fields survive the save that reaps it', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    setLeanFloor(home, proj, 111); // the main file, written by the engine
    const main = statePath(proj, home);
    const fb = stateFallbackPath(proj, home);
    const m = JSON.parse(fs.readFileSync(main, 'utf8'));
    // F2: "newer" is a higher revision counter (a save that followed the main file's), never a later clock stamp.
    assert.ok(Number.isSafeInteger(m.saveRev), 'the engine\'s save writes a revision counter: ' + JSON.stringify(m));
    fs.mkdirSync(path.dirname(fb), { recursive: true });
    fs.writeFileSync(fb, JSON.stringify({ ...m, leanFloorTokens: 222, labNewer: true, saveRev: m.saveRev + 1 }), 'utf8');
    const r = stateNs.armDigGauge(home, proj, 'sess-nfb');
    assert.strictEqual(r.applied, true, 'the arm is applied');
    assert.ok(!fs.existsSync(fb), 'the fallback is reaped by the save (one live home)');
    const s = JSON.parse(fs.readFileSync(main, 'utf8'));
    assert.strictEqual(s.labNewer, true, 'the newer record\'s field survives: ' + JSON.stringify(s));
    assert.strictEqual(s.leanFloorTokens, 222, 'the newer floor survives');
    assert.strictEqual(s.digGaugeSession, 'sess-nfb', 'the call\'s own flag is written');
  } finally { clean(home, proj); }
});

// F2 (cw-lab-1199 §1): the newer of the two state paths was picked by the wall-clock `savedAt`, so a stale fallback stamped in the
// future (dual-boot RTC, a VM restore, a clock change) beat a main file written later, and the edit saved that stale record over the
// main file. The lab's row: `restore | future-stamped stale fallback (clock skew) | ... fillers=0/8 applied=false STALE ... saved=true`.
// The third case: a main file an older binary wrote (no counter) beside a fallback with one: a missing counter prefers the main file.
const F2_CASES = [
  ['with no revision counter', () => ({}), null],
  ['with an older revision counter', (m) => ({ saveRev: Number.isSafeInteger(m.saveRev) ? Math.max(0, m.saveRev - 1) : 0 }), null],
  ['with a counter, beside a main file with none', () => ({ saveRev: 99 }), (m) => { const { saveRev: _r, ...rest } = m; return rest; }],
];
for (const [name, fbRev, mainAs] of F2_CASES) {
  test(`F2: a stale fallback stamped in the future (${name}) never wins over the main file, so a restore keeps every main field`, () => {
    const { home, proj } = sandbox();
    try {
      ccSlugDir(home, proj);
      seedProj(home, proj, { projectRoot: proj, ...SEEDED, lastObeseFat: 777 });
      setLeanFloor(home, proj, 12345); // the main file, written now by the engine (it carries whatever stamp this version writes)
      const main = statePath(proj, home);
      const fb = stateFallbackPath(proj, home);
      if (mainAs) fs.writeFileSync(main, JSON.stringify(mainAs(JSON.parse(fs.readFileSync(main, 'utf8')))), 'utf8');
      const m = JSON.parse(fs.readFileSync(main, 'utf8'));
      fs.mkdirSync(path.dirname(fb), { recursive: true });
      fs.writeFileSync(fb, JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: path.resolve(proj), savedAt: Date.now() + 365 * 86400000, subSpawns: 1, labF1: 'stale', ...fbRev(m) }), 'utf8');
      const rep = {};
      const r = stateNs.acknowledgeRestore(home, proj, 400, null, rep);
      const s = JSON.parse(fs.readFileSync(main, 'utf8'));
      assert.strictEqual(s.labF1, undefined, 'the stale fallback is not the record saved: ' + JSON.stringify(s));
      assert.strictEqual(s.subSpawns, 5, 'the main file\'s spawn count is kept');
      assert.strictEqual(s.leanFloorTokens, 12345, 'the main file\'s floor is kept');
      assert.strictEqual(s.quickTried, true, 'the main file\'s quickTried is kept');
      assert.ok(s.lastObeseFat > 777, 'the restore\'s own watermark is raised on the main record');
      const seen = [m.saveRev, fbRev(m).saveRev].filter(Number.isSafeInteger);
      assert.ok(Number.isSafeInteger(s.saveRev) && seen.every((v) => s.saveRev > v), 'the save raises past every counter read: ' + s.saveRev);
      assert.strictEqual(r, true, 'and it says it applied: ' + JSON.stringify(rep));
    } finally { clean(home, proj); }
  });
}

// T-RD-HOOKSTATE (29mm item R, inspect-906 §5 D1): the hook-side savers (loadState, then saveState whole) read a state file that
// exists but could not be read as {}, then renamed the near-empty record over it: the floor, the crossing and the spawn bill gone.
// A saver now skips the save when the main file could not be read, or when no owned record was readable and the fallback could
// not be read; it stays fail-silent (no throw, nothing written, the bytes stand, and the unread fallback is not reaped).
function readsFailEPERM(files, fn) {
  const targets = new Set(files.map((f) => path.resolve(f)));
  const realOpen = fs.openSync;
  fs.openSync = function (p, flags, ...rest) {
    if (targets.has(path.resolve(String(p))) && (flags === undefined || flags === 'r' || (typeof flags === 'number' && (flags & 3) === 0))) {
      const e = new Error(`EPERM: operation not permitted, open '${p}'`); e.code = 'EPERM'; throw e;
    }
    return realOpen.call(fs, p, flags, ...rest);
  };
  try { return fn(); } finally { fs.openSync = realOpen; }
}
const HOOK_SAVERS = [
  ['recordSubSpawn', (h, p) => recordSubSpawn(h, p, 4242)],
  ['setLeanFloor', (h, p) => setLeanFloor(h, p, 777)],
  ['markQuickTried', (h, p) => markQuickTried(h, p, 4242)],
  ['recordCrossing', (h, p) => recordCrossing(h, p, 'FULL', 'OBESE', 4242, { session: 'hook-session' })],
  ['recordStamp', (h, p) => recordStamp(h, p, 1, 4242)],
  ['consumeCrossing', (h, p) => consumeCrossing(h, p, 4242)],
];
for (const [name, save] of HOOK_SAVERS) {
  test(`T-RD-HOOKSTATE: ${name} never saves over a main state file whose read fails EPERM; no throw, the bytes stand`, () => {
    const { home, proj } = sandbox();
    try {
      ccSlugDir(home, proj);
      seedProj(home, proj, { projectRoot: proj, ...SEEDED, lastObeseFat: 777 });
      const main = statePath(proj, home);
      const before = fs.readFileSync(main, 'utf8');
      assert.doesNotThrow(() => readsFailEPERM([main], () => save(home, proj)), 'a hook-side saver never throws');
      assert.strictEqual(fs.readFileSync(main, 'utf8'), before, 'the state file it could not read is byte for byte unchanged');
      assert.deepStrictEqual(fs.readdirSync(path.dirname(main)).filter((n) => n.endsWith('.tmp')), [], 'no temp is left');
    } finally { clean(home, proj); }
  });
}
test('T-RD-HOOKSTATE: with no main file and an unreadable fallback, a hook-side saver writes no main file and never reaps the fallback', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: proj, ...SEEDED, lastObeseFat: 777 });
    const main = statePath(proj, home);
    const fb = stateFallbackPath(proj, home);
    fs.mkdirSync(path.dirname(fb), { recursive: true });
    fs.renameSync(main, fb);
    const before = fs.readFileSync(fb, 'utf8');
    readsFailEPERM([fb], () => recordSubSpawn(home, proj, 4242));
    assert.ok(!fs.existsSync(main), 'no near-empty main file is written to shadow the fallback');
    assert.strictEqual(fs.readFileSync(fb, 'utf8'), before, 'the fallback it could not read stands, unreaped');
  } finally { clean(home, proj); }
});

for (const mode of ['EBUSY', 'unparsable']) {
  test(`T-RISESKIP: a restore whose load fails (${mode}) but whose save finds the record whole raises the watermark it answers for`, () => {
    const { home, proj } = sandbox();
    const realOpen = fs.openSync;
    try {
      ccSlugDir(home, proj);
      seedProj(home, proj, { projectRoot: proj, ...SEEDED, lastObeseFat: 777 });
      const main = path.resolve(statePath(proj, home));
      const whole = fs.readFileSync(main, 'utf8');
      let n = 0;
      if (mode === 'unparsable') fs.writeFileSync(main, '{ not json', 'utf8');
      fs.openSync = function (p, ...rest) {
        if (path.resolve(String(p)) === main && ++n === 1) {
          if (mode === 'EBUSY') throw Object.assign(new Error('EBUSY: planted'), { code: 'EBUSY' });
        }
        return realOpen.call(fs, p, ...rest);
      };
      const rep = {};
      let ret;
      if (mode === 'unparsable') {
        ({ result: ret } = afterFirstReadOf(main, () => fs.writeFileSync(main, whole, 'utf8'), () => stateNs.acknowledgeRestore(home, proj, 400, null, rep)));
      } else {
        ret = stateNs.acknowledgeRestore(home, proj, 400, null, rep);
      }
      fs.openSync = realOpen;
      assert.ok(n >= 1, 'the load read the main file');
      const s = loadState(proj, home);
      assert.strictEqual(s.leanFloorTokens, 12345, 'the floor is kept');
      if (ret) assert.ok(s.lastObeseFat > 777, `the restore answers acknowledged, so its rise is in the file: ${JSON.stringify(s)}`);
      else assert.ok(Array.isArray(rep.notApplied), 'a refusal says so');
      assert.ok(ret, 'the rise is applied on the record found at save time');
    } finally { fs.openSync = realOpen; clean(home, proj); }
  });
}

// T-WHOLESAVE (F899-1; t363 #4, #14): a state edit never saves over a state file it could not read. "No record" (absent on both
// paths) still takes the first write; "could not read" (an open or read error) takes none, and the edit reports saved: false.
const STATE_NAME = /^state(-.*)?[.]json$/;
for (const [name, call, ret] of [
  ['restore', (h, p, rep) => stateNs.acknowledgeRestore(h, p, 400, null, rep), (r) => r],
  ['dig-gauge', (h, p) => stateNs.armDigGauge(h, p, 'sess-ws'), (r) => r.applied],
]) {
  test(`T-WHOLESAVE: ${name} whose load and save re-read both fail saves nothing over the file and says not applied`, () => {
    const { home, proj } = sandbox();
    const realOpen = fs.openSync;
    try {
      ccSlugDir(home, proj);
      seedProj(home, proj, { projectRoot: proj, ...SEEDED, lastObeseFat: 777 });
      const main = statePath(proj, home);
      const bytes = fs.readFileSync(main);
      let opens = 0;
      fs.openSync = function (p, ...rest) {
        if (STATE_NAME.test(path.basename(String(p)))) { opens++; throw Object.assign(new Error('EBUSY: planted'), { code: 'EBUSY' }); }
        return realOpen.call(fs, p, ...rest);
      };
      const rep = {};
      const r = call(home, proj, rep);
      fs.openSync = realOpen;
      assert.ok(opens >= 2, 'the fault reached the load and the re-read: ' + opens);
      assert.ok(fs.readFileSync(main).equals(bytes), 'the state file is byte for byte as it was: nothing was saved over it');
      assert.ok(!ret(r), 'the edit does not report applied: ' + JSON.stringify(r));
      if (name === 'restore') assert.strictEqual(rep.saved, false, 'and the report says the save did not land: ' + JSON.stringify(rep));
    } finally { fs.openSync = realOpen; clean(home, proj); }
  });
}

test('T-WHOLESAVE (t363 #14): an unstamped fallback that the load could not read but the save can is the record the edit is replayed onto', () => {
  const { home, proj } = sandbox();
  const realOpen = fs.openSync;
  try {
    ccSlugDir(home, proj);
    const fb = path.resolve(stateFallbackPath(proj, home));
    fs.mkdirSync(path.dirname(fb), { recursive: true });
    fs.writeFileSync(fb, JSON.stringify({ projectRoot: proj, stateSchema: STATE_SCHEMA, ...SEEDED, lastObeseFat: 777 }), 'utf8'); // no savedAt
    let n = 0;
    fs.openSync = function (p, ...rest) {
      if (path.resolve(String(p)) === fb && ++n === 1) throw Object.assign(new Error('EBUSY: planted'), { code: 'EBUSY' });
      return realOpen.call(fs, p, ...rest);
    };
    const rep = {};
    const r = stateNs.acknowledgeRestore(home, proj, 400, null, rep);
    fs.openSync = realOpen;
    assert.ok(n >= 2, 'the load hit the fault and the save read the fallback again: ' + n);
    const s = loadState(proj, home);
    assert.strictEqual(s.leanFloorTokens, 12345, 'the fallback\'s floor survives: ' + JSON.stringify(s));
    assert.strictEqual(s.quickTried, true, 'and its quick mark');
    assert.ok(s.lastObeseFat > 777, 'the rise is applied onto that record');
    assert.ok(r, 'and the edit says so: ' + JSON.stringify(rep));
  } finally { fs.openSync = realOpen; clean(home, proj); }
});

test('T-WHOLESAVE (t363 #4): a load that read the file, then a save whose re-read fails, keeps a hook\'s newer field and saves nothing', () => {
  const { home, proj } = sandbox();
  const realOpen = fs.openSync;
  try {
    ccSlugDir(home, proj);
    seedProj(home, proj, { projectRoot: proj, ...SEEDED, lastObeseFat: 777 });
    const main = path.resolve(statePath(proj, home));
    let armed = false;
    fs.openSync = function (p, ...rest) {
      if (armed && path.resolve(String(p)) === main) throw Object.assign(new Error('EBUSY: planted'), { code: 'EBUSY' });
      return realOpen.call(fs, p, ...rest);
    };
    const rep = {};
    const { result, fired } = afterFirstReadOf(main, () => {
      const j = JSON.parse(fs.readFileSync(main, 'utf8'));
      fs.writeFileSync(main, JSON.stringify({ ...j, subSpawns: 9 }), 'utf8'); // a hook saves a newer field
      armed = true; // and from here the file cannot be read
    }, () => stateNs.acknowledgeRestore(home, proj, 400, null, rep));
    fs.openSync = realOpen;
    assert.ok(fired(), 'the seam fired');
    const s = JSON.parse(fs.readFileSync(main, 'utf8'));
    assert.strictEqual(s.subSpawns, 9, 'the hook\'s newer field survives: ' + JSON.stringify(s));
    assert.strictEqual(s.lastObeseFat, 777, 'nothing of the edit was written');
    assert.ok(!result, 'the edit does not report applied');
    assert.strictEqual(rep.saved, false, 'and the report says the save did not land: ' + JSON.stringify(rep));
  } finally { fs.openSync = realOpen; clean(home, proj); }
});

test('T-WHOLESAVE (t363 #4, dig-gauge): an edit that read the state file but whose save re-read fails writes nothing and reports the mark not saved', () => {
  const { home, proj } = sandbox();
  const realOpen = fs.openSync;
  try {
    ccSlugDir(home, proj);
    setLeanFloor(home, proj, 12345);
    const main = path.resolve(statePath(proj, home));
    const bytes = fs.readFileSync(main);
    let n = 0;
    fs.openSync = function (p, ...rest) {
      if (path.resolve(String(p)) === main && ++n >= 2) throw Object.assign(new Error('EBUSY: planted'), { code: 'EBUSY' });
      return realOpen.call(fs, p, ...rest);
    };
    const r = stateNs.armDigGauge(home, proj, 'sess-r4');
    fs.openSync = realOpen;
    assert.ok(n >= 2, 'the load read the file and the re-read met the fault: ' + n);
    assert.ok(fs.readFileSync(main).equals(bytes), 'nothing was written over the file the re-read could not read');
    assert.strictEqual(r.applied, false, 'the mark is reported not saved: ' + JSON.stringify(r));
  } finally { fs.openSync = realOpen; clean(home, proj); }
});

// F915-1 (with T-REAPUNREAD, F906-1): a save that could not read the fallback raised the counter only from what it read and then
// reaped the fallback best-effort. A held fallback (neither readable nor removable) kept its higher counter, later won the load and
// was saved over the main file; a fallback the save could not read but could remove was reaped unread. Now such a fallback is never
// reaped, the main record says so (`fallbackUnread`), the load keeps the main file while that mark stands, and the next save that
// can read the fallback raises past its counter and reaps it. The witness was scratchpad/29mw/w-reapfail.mjs.
function heldFallback(pf, fn, { removable = false } = {}) {
  const target = path.resolve(pf);
  const realOpen = fs.openSync;
  const realRm = fs.rmSync;
  fs.openSync = function (p, ...rest) { if (path.resolve(String(p)) === target) { const e = new Error('EBUSY: planted'); e.code = 'EBUSY'; throw e; } return realOpen.call(fs, p, ...rest); };
  if (!removable) fs.rmSync = function (p, ...rest) { if (path.resolve(String(p)) === target) { const e = new Error('EBUSY: planted'); e.code = 'EBUSY'; throw e; } return realRm.call(fs, p, ...rest); };
  try { return fn(); } finally { fs.openSync = realOpen; fs.rmSync = realRm; }
}
function staleFallbackBeside(home, proj) {
  ccSlugDir(home, proj);
  setLeanFloor(home, proj, 12345);
  markQuickTried(home, proj);
  const pm = statePath(proj, home);
  const pf = stateFallbackPath(proj, home);
  fs.writeFileSync(pm, JSON.stringify({ ...JSON.parse(fs.readFileSync(pm, 'utf8')), saveRev: 3 }));
  fs.mkdirSync(path.dirname(pf), { recursive: true });
  fs.writeFileSync(pf, JSON.stringify({ ...JSON.parse(fs.readFileSync(pm, 'utf8')), leanFloorTokens: 777, quickTried: false, saveRev: 9 })); // the stale leftover
  return { pm, pf };
}
test('F915-1: a fallback held through a save (neither readable nor removable) never later wins over the main file', () => {
  const { home, proj } = sandbox();
  try {
    const { pm, pf } = staleFallbackBeside(home, proj);
    const rep = {};
    const ret = heldFallback(pf, () => stateNs.acknowledgeRestore(home, proj, 400, null, rep));
    assert.strictEqual(ret, true, 'the edit on the main file applies: ' + JSON.stringify(rep));
    assert.ok(fs.existsSync(pf), 'the held fallback is still there');
    const next = loadState(proj, home);
    assert.strictEqual(next.leanFloorTokens, 12345, 'the next load keeps the main file, not the stale fallback');
    recordSubSpawn(home, proj, 4242);
    const m = JSON.parse(fs.readFileSync(pm, 'utf8'));
    assert.strictEqual(m.leanFloorTokens, 12345, 'the main file\'s floor survives the next hook save');
    assert.strictEqual(m.quickTried, true, 'and its quickTried');
    assert.ok(m.saveRev > 9, 'the save that could read the fallback raised past its counter: ' + m.saveRev);
    assert.ok(!fs.existsSync(pf), 'and reaped it');
    assert.strictEqual(m.fallbackUnread, undefined, 'the mark is cleared once the fallback is gone');
  } finally { clean(home, proj); }
});
test('T-REAPUNREAD (F906-1): a fallback a save could not read is never reaped unread, and the main record marks it', () => {
  const { home, proj } = sandbox();
  try {
    const { pm, pf } = staleFallbackBeside(home, proj);
    const before = fs.readFileSync(pf, 'utf8');
    heldFallback(pf, () => recordSubSpawn(home, proj, 4242), { removable: true });
    assert.ok(fs.existsSync(pf), 'the unread fallback is not reaped');
    assert.strictEqual(fs.readFileSync(pf, 'utf8'), before, 'and is byte for byte unchanged');
    const m = JSON.parse(fs.readFileSync(pm, 'utf8'));
    assert.strictEqual(m.fallbackUnread, true, 'the main record says a fallback stands unread');
    assert.strictEqual(m.leanFloorTokens, 12345);
  } finally { clean(home, proj); }
});

// T76-2 (INSPECT 920): saveState read the fallback BEFORE the main write and removed it by NAME after, with no check that the name
// still held what was read, so a fallback record written in between was removed unread (the F906-1 class shrunk to a window). The
// reap now compares the name's identity (dev+ino, or size and mtime where a volume gives no stable id) with the read's, and removes
// only on a match; otherwise the fallback is kept. Since F924-1 main is never written a second time to carry the `fallbackUnread`
// mark: a fallback that appears after the pre-rename check is kept unmarked and the save returns false. Seam: the fallback is written
// while the main file's temp is renamed into place (between the fallback read and the reap).
test('T76-2: a fallback written between the save\'s fallback read and its reap is kept, never removed unread, and the missing mark is said', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    setLeanFloor(home, proj, 12345);
    const pm = path.resolve(statePath(proj, home));
    const pf = path.resolve(stateFallbackPath(proj, home));
    const rec = JSON.parse(fs.readFileSync(pm, 'utf8'));
    const planted = JSON.stringify({ ...rec, leanFloorTokens: 777, saveRev: 99 });
    const realRename = fs.renameSync;
    let fired = false;
    fs.renameSync = function (a, b, ...rest) {
      if (!fired && path.resolve(String(b)) === pm) { fired = true; fs.mkdirSync(path.dirname(pf), { recursive: true }); fs.writeFileSync(pf, planted); }
      return realRename.call(fs, a, b, ...rest);
    };
    let ret;
    try { ret = recordSubSpawn(home, proj, 4242); } finally { fs.renameSync = realRename; }
    assert.ok(fired, 'the seam fired');
    assert.ok(fs.existsSync(pf), 'the fallback written after the read is not removed unread');
    assert.strictEqual(fs.readFileSync(pf, 'utf8'), planted, 'and is byte for byte what was written');
    const m = JSON.parse(fs.readFileSync(pm, 'utf8'));
    // F924-1 changed this leg: the fallback appears DURING the one rename onto main, after the pre-rename compare, and main is never
    // written a second time, so the record carries no mark and the save says so (false) instead of re-marking main.
    assert.strictEqual(m.fallbackUnread, undefined, 'main is not written a second time to carry the mark');
    assert.strictEqual(ret, false, 'the save says the mark is missing');
    assert.strictEqual(m.leanFloorTokens, 12345, 'the main record keeps its own fields');
  } finally { clean(home, proj); }
});

// F924-1 (INSPECT 924): when the fallback changed after the read, saveState renamed `{ ...toWrite, fallbackUnread: true }` over the
// main file a SECOND time without reading main again, so a record another writer saved to main between the two renames was lost and
// its counter set back. Main is now renamed over once: the mark is decided before that rename, and a fallback that changes after it is
// kept without the mark and the save says so (it returns false). Seams: during the first rename onto main a fallback is planted (the
// T76-2 case, through the rename seam); a hook then writes main in place, at the open of the save's SECOND temp (between the two renames
// in the old code) or, where there is no second temp, after the save returns.
test('F924-1: a record another writer saves to main between the save\'s two renames survives, the fallback is kept, and the missing mark is said', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    setLeanFloor(home, proj, 12345);
    const pm = path.resolve(statePath(proj, home));
    const pf = path.resolve(stateFallbackPath(proj, home));
    const rec = JSON.parse(fs.readFileSync(pm, 'utf8'));
    const planted = JSON.stringify({ ...rec, leanFloorTokens: 777, saveRev: 3 });
    const realRename = fs.renameSync;
    const realOpen = fs.openSync;
    let n = 0;
    let temps = 0;
    fs.renameSync = function (a, b, ...rest) {
      if (path.resolve(String(b)) === pm && ++n === 1) { fs.mkdirSync(path.dirname(pf), { recursive: true }); fs.writeFileSync(pf, planted); }
      return realRename.call(fs, a, b, ...rest);
    };
    fs.openSync = function (p, flags, ...rest) {
      const r = path.resolve(String(p));
      if (flags === 'wx' && r.startsWith(pm + '.') && r.endsWith('.tmp') && ++temps === 2) {
        const now = JSON.parse(fs.readFileSync(pm, 'utf8'));
        fs.writeFileSync(pm, JSON.stringify({ ...now, subSpawns: 9, saveRev: 77 }));
      }
      return realOpen.call(fs, p, flags, ...rest);
    };
    let ret;
    try { ret = recordSubSpawn(home, proj, 4242); } finally { fs.renameSync = realRename; fs.openSync = realOpen; }
    // Where the save makes no second temp (no second write), the hook writes at the first moment the save no longer holds main: after it
    // returns. Either way the hook's write lands after the save's first rename onto main.
    if (temps < 2) { const now = JSON.parse(fs.readFileSync(pm, 'utf8')); fs.writeFileSync(pm, JSON.stringify({ ...now, subSpawns: 9, saveRev: 77 })); }
    assert.strictEqual(n, 1, 'main is renamed over once');
    const m = JSON.parse(fs.readFileSync(pm, 'utf8'));
    assert.strictEqual(m.subSpawns, 9, 'the hook record written between the two renames is not overwritten');
    assert.strictEqual(m.saveRev, 77, 'and its counter is not set back');
    assert.ok(fs.existsSync(pf), 'the fallback that changed is kept');
    assert.strictEqual(fs.readFileSync(pf, 'utf8'), planted, 'byte for byte');
    assert.strictEqual(ret, false, 'the save says the fallbackUnread mark is missing');
  } finally { clean(home, proj); }
});

// F924-1, the mark's own path: a fallback that appears after the save's fallback read and before its one rename onto main (seamed at the
// pre-rename identity check, the first bigint lstat of the fallback name; with no fallback at the read, the read's open fails before
// its own lstat) is kept and marked in that one record; main is renamed over once.
test('F924-1: a fallback that changes before the one rename is kept and marked in the same record', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    setLeanFloor(home, proj, 12345);
    const pm = path.resolve(statePath(proj, home));
    const pf = path.resolve(stateFallbackPath(proj, home));
    const rec = JSON.parse(fs.readFileSync(pm, 'utf8'));
    const planted = JSON.stringify({ ...rec, leanFloorTokens: 777, saveRev: 3 });
    const realLstat = fs.lstatSync;
    const realRename = fs.renameSync;
    let planted1 = false;
    let n = 0;
    fs.lstatSync = function (p, ...rest) {
      if (!planted1 && path.resolve(String(p)) === pf && rest[0] && rest[0].bigint === true) { planted1 = true; fs.mkdirSync(path.dirname(pf), { recursive: true }); fs.writeFileSync(pf, planted); }
      return realLstat.call(fs, p, ...rest);
    };
    fs.renameSync = function (a, b, ...rest) { if (path.resolve(String(b)) === pm) n++; return realRename.call(fs, a, b, ...rest); };
    let ret;
    try { ret = recordSubSpawn(home, proj, 4242); } finally { fs.lstatSync = realLstat; fs.renameSync = realRename; }
    assert.ok(planted1, 'the seam fired');
    assert.strictEqual(n, 1, 'main is renamed over once');
    assert.strictEqual(ret, true, 'the save lands with its mark');
    const m = JSON.parse(fs.readFileSync(pm, 'utf8'));
    assert.strictEqual(m.fallbackUnread, true, 'the one record says a fallback stands unread');
    assert.strictEqual(m.subSpawns, 1, 'and carries the save');
    assert.strictEqual(fs.readFileSync(pf, 'utf8'), planted, 'the fallback is kept byte for byte');
  } finally { clean(home, proj); }
});

// M3a / F928-1: a dig-gauge arm whose state record changes beside state.json during the one rename onto it LANDED (the mark is in
// state.json), so it reports applied with `reconciled: false`, never "NOT saved". Seam: the fallback is written during that rename.
test('M3a: a dig-gauge arm whose fallback changes during the one rename onto main reports applied and unreconciled, the mark on disk', () => {
  const { home, proj } = sandbox();
  try {
    ccSlugDir(home, proj);
    setLeanFloor(home, proj, 12345);
    const pm = path.resolve(statePath(proj, home));
    const pf = path.resolve(stateFallbackPath(proj, home));
    const rec = JSON.parse(fs.readFileSync(pm, 'utf8'));
    const realRename = fs.renameSync;
    let fired = false;
    fs.renameSync = function (a, b, ...rest) {
      if (!fired && path.resolve(String(b)) === pm) { fired = true; fs.mkdirSync(path.dirname(pf), { recursive: true }); fs.writeFileSync(pf, JSON.stringify({ ...rec, leanFloorTokens: 777, saveRev: 3 })); }
      return realRename.call(fs, a, b, ...rest);
    };
    let ret;
    try { ret = stateNs.armDigGauge(home, proj, 'sess-938'); } finally { fs.renameSync = realRename; }
    assert.ok(fired, 'the seam fired');
    assert.strictEqual(JSON.parse(fs.readFileSync(pm, 'utf8')).digGaugeSession, 'sess-938', 'the mark is on disk');
    assert.strictEqual(ret.applied, true, 'a save that landed is reported applied: ' + JSON.stringify(ret));
    assert.strictEqual(ret.reconciled, false, 'and unreconciled: ' + JSON.stringify(ret));
    assert.ok(fs.existsSync(pf), 'the changed record is kept');
  } finally { clean(home, proj); }
});

// E1 t401 #3 (29oy fire 947): fallbackEntrySame, the compare the save's reap acts on ('same' removes the fallback), fell back to size and
// mtime when either side reports inode 0, with no dev compare: a fallback on another volume with the same size and mtime read 'same' and
// was REAPED. dev is compared too. The record's ident is planted with ino '0' (an inode-0 read) and the file's own size and mtime.
test('E1 t401 #3: fallbackEntrySame on an inode-0 ident reads changed when the dev differs, same when it matches', () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-t401-fb-')));
  try {
    const fb = path.join(dir, 'state.json');
    fs.writeFileSync(fb, '{"saveRev":3}');
    const st = fs.lstatSync(fb, { bigint: true });
    const ident = (dev) => ({ ident: { dev, ino: '0', size: Number(st.size), mtimeMs: Number(st.mtimeMs) } });
    assert.strictEqual(__testHooks.fallbackEntrySame(fb, ident(String(st.dev))), 'same', 'control: the same dev, size and mtime');
    assert.strictEqual(__testHooks.fallbackEntrySame(fb, ident(String(st.dev + 1n))), 'changed', 'another dev is another file: never reaped');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// T-31A-Cv-2, the caliper half (node/runtime.md §5, testing.md's interrupted-write MUST): the update-check stamp is written
// through a temp and a rename, never in place. A write that lands part of its bytes and then throws keeps the stamp that was there.
test('T-31A-Cv-2: an interrupted update-stamp write keeps the stamp that was there (never torn in place)', (t) => {
  const { home, proj } = sandbox();
  try {
    assert.strictEqual(writeUpdateStamp(111111, home), true);
    const orig = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', function (target, data, ...rest) {
      if (data === '222222') {
        orig.call(fs, target, data.slice(0, 3), ...rest);
        const e = new Error('injected EIO mid-write'); e.code = 'EIO'; throw e;
      }
      return orig.call(fs, target, data, ...rest);
    });
    const ok = writeUpdateStamp(222222, home); // fail-silent by contract: it never throws
    t.mock.restoreAll();
    assert.strictEqual(ok, false);
    assert.strictEqual(readUpdateStamp(home), 111111, 'the stamp that was there survives a torn write');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(updateStampPath(home))).filter((n) => n.startsWith('update-check.')), [], 'no temp is left beside the stamp');
  } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(proj, { recursive: true, force: true }); }
});

// N6 (order 1328): the state a session recorded for the Claude config folder is kept when that session now roots at the folder above it.
// A release's root rule moved the root from ~/.claude to home; home's first write must not delete ~/.claude's state.
test('N6: the state recorded for the Claude config folder is kept when that session now roots at the folder above it', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-n6-')));
  try {
    const home = path.join(root, 'home');
    const dotc = path.join(home, '.claude');
    fs.mkdirSync(dotc, { recursive: true });
    fs.writeFileSync(path.join(home, 'CLAUDE.md'), '# home\n', 'utf8'); // the marker that makes home the project
    const slugDir = ccSlugDir(home, dotc);
    fs.mkdirSync(path.join(slugDir, 'coalwash'), { recursive: true });
    const oldState = path.join(slugDir, 'coalwash', 'state.json');
    const recorded = JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: dotc, leanFloorTokens: 1234 });
    fs.writeFileSync(oldState, recorded, 'utf8');
    const rootNow = findProjectRoot(dotc, home);
    assert.strictEqual(rootNow, home, 'the fixture: the session roots at the folder above');
    recordStamp(home, rootNow, 500, 1);
    assert.strictEqual(fs.readFileSync(oldState, 'utf8'), recorded, 'the state recorded for the config folder is kept as it was');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// N6 guard: a folder with its own CLAUDE.md inside a marked project keeps the state it recorded for itself.
test('N6 guard: a folder with its own CLAUDE.md inside a marked project keeps the state it recorded for itself', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-n6g-')));
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const proj = path.join(home, 'proj'); fs.mkdirSync(proj);
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# room\n', 'utf8');
    const sub = path.join(proj, 'sub'); fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'CLAUDE.md'), '# sub room\n', 'utf8');
    const slugDir = ccSlugDir(home, sub);
    fs.mkdirSync(path.join(slugDir, 'coalwash'), { recursive: true });
    const subState = path.join(slugDir, 'coalwash', 'state.json');
    fs.writeFileSync(subState, JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: sub, leanFloorTokens: 77 }), 'utf8');
    recordStamp(home, proj, 500, 1);
    assert.ok(fs.existsSync(subState), 'a folder marked by its own CLAUDE.md is a root of its own, not a stray: its state stays');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Order 1332 row 3: a state recorded for a project under a Claude config folder whose parent holds another account's .git survives
// a session rooted at that parent. Owner stand-in in-process: every path is the runner's except the one listed (uid 2000).
function ownedExcept(foreignPaths, fn) {
  const set = new Set(foreignPaths.map((p) => path.resolve(p)));
  const realGetuid = process.getuid;
  const realLstat = fs.lstatSync;
  process.getuid = () => 1000;
  fs.lstatSync = function (p, o) { const st = realLstat.call(this, p, o); if (st) st.uid = set.has(path.resolve(String(p))) ? 2000 : 1000; return st; };
  try { return fn(); } finally { fs.lstatSync = realLstat; process.getuid = realGetuid; }
}

test('order 1332 row 3: a state recorded for a project under a config folder whose parent .git is another account\'s survives a session rooted at that parent', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-row3-')));
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const theirs = path.join(root, 'theirs'); fs.mkdirSync(path.join(theirs, '.git'), { recursive: true });
    const cfg = path.join(theirs, 'claude-config'); fs.mkdirSync(path.join(cfg, '.git'), { recursive: true });
    const projects = path.join(cfg, 'projects'); fs.mkdirSync(projects);
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const slugDir = path.join(projects, ccProjectSlug(projects));
    fs.mkdirSync(path.join(slugDir, 'coalwash'), { recursive: true });
    const old = path.join(slugDir, 'coalwash', 'state.json');
    fs.writeFileSync(old, JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: projects, leanFloorTokens: 1234 }), 'utf8');
    ownedExcept([path.join(theirs, '.git')], () => recordStamp(home, theirs, 500, 1));
    assert.ok(fs.existsSync(old), `the folder's own state is kept: the session root is ${theirs}, not ${projects}`);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Order 1337, study prune U (Y): a state recorded for a folder that marks itself with its own CLAUDE.md, inside my repository, survives a
// session rooted at my repository. The marked folder is a root of its own, so its state is not a stray of mine.
test('order 1337 prune U (Y): a state recorded for a folder with its own CLAUDE.md inside my repository survives a session rooted at the repository', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-primeU-')));
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const cfgBase = path.join(root, 'cfg'); fs.mkdirSync(path.join(cfgBase, 'projects'), { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = cfgBase;
    const mine = path.join(root, 'mine'); fs.mkdirSync(path.join(mine, '.git'), { recursive: true });
    const X = path.join(mine, 'X'); fs.mkdirSync(X); fs.writeFileSync(path.join(X, 'CLAUDE.md'), 'x\n', 'utf8');
    const slugDir = path.join(cfgBase, 'projects', ccProjectSlug(X));
    fs.mkdirSync(path.join(slugDir, 'coalwash'), { recursive: true });
    const old = path.join(slugDir, 'coalwash', 'state.json');
    fs.writeFileSync(old, JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: X, leanFloorTokens: 1234 }), 'utf8');
    ownedExcept([], () => recordStamp(home, mine, 500, 1));
    assert.ok(fs.existsSync(old), 'the state of a folder that marks itself is kept: it is a root of its own, not a stray');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Order 1340, F1: a project folder that is itself a Claude configuration folder keeps every state recorded below it. Shape: outside
// home, CLAUDE_CONFIG_DIR = cfg is a git repository of mine; 1.23.2 rooted a session in cfg/projects, so its state is recorded there.
// Under the current walk a session there roots at cfg; the state recorded for cfg/projects is not a stray of cfg.
test('order 1340 F1: a state recorded for a folder below a Claude configuration folder that is the project survives a session rooted there', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-f1-')));
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const cfg = path.join(root, 'cfg'); fs.mkdirSync(path.join(cfg, '.git'), { recursive: true });
    const projects = path.join(cfg, 'projects'); fs.mkdirSync(projects);
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const slugDir = path.join(cfg, 'projects', ccProjectSlug(projects));
    fs.mkdirSync(path.join(slugDir, 'coalwash'), { recursive: true });
    const old = path.join(slugDir, 'coalwash', 'state.json');
    fs.writeFileSync(old, JSON.stringify({ stateSchema: STATE_SCHEMA, projectRoot: projects, leanFloorTokens: 777 }), 'utf8');
    ownedExcept([], () => recordStamp(home, cfg, 500, 1));
    assert.ok(fs.existsSync(old), `the state recorded for ${projects} is kept: the session root is the configuration folder ${cfg}`);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
