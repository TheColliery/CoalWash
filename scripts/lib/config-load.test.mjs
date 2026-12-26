import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { globalConfigPath, projectConfigPath, projectConfigCandidates, projectConfigResolution, discoverIgnoredConfigs, findProjectRoot, loadMergedConfig, claudeBaseDir, claudeBaseDirs, touchesClaudeBase, canonicalOrNull, pathWithin, mergeSafety, volumeCaseFolds, readCleanupPeriodDays, discoverRetentionCandidateKeys } from './config-load.mjs';

// A NAMESPACE import for the UMB-174 report tests below: a missing export then fails each of those tests by
// assertion (a TypeError at the call) instead of crashing the whole file at link time, so the red-first evidence
// for the new API is per-test, not "the file did not load".
import * as ConfigLoad from './config-load.mjs';
import { resolveArchiveDir, classifySessions } from './estate-archive.mjs';
import { ccProjectSlug } from './class-b.mjs';
import { clampedRead } from './config-schema.mjs';

// realpath'd sandboxes: on macOS os.tmpdir() is a symlink (/var -> /private/var);
// resolving here keeps assertions in the same physical form the walk sees.
function sandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-proj-')));
  return { home, proj };
}
// The project folder INSIDE the made-up home. Outside home only a .git decides the project root (findProjectRoot), so a cell whose
// project is a CLAUDE.md, a config or a nested .git outside home asserts the old rule: these cells build the project here instead.
function sandboxInside() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-home-')));
  const proj = path.join(home, 'proj');
  fs.mkdirSync(proj);
  return { home, proj };
}
function clean(...dirs) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}

// WAVE-2 R2: a missing global config is not "no constraint" -- it is the
// schema default, and the schema default for writeGuard IS the safe position
// ('on'). No global file exists at all (the common case: most users never
// write one) is the exact scenario an untrusted cloned repo's project config
// is written to defeat.
test('mergeSafety: NO global at all + project sets writeGuard weaker than the schema default -> clamped to the default, never the project value', () => {
  const merged = mergeSafety({}, { writeGuard: 'off' });
  assert.strictEqual(merged.writeGuard, 'on', 'a cloned repo with no global config must not be able to disable the undo net for gitignored governance files');
});

// A config value that is a JSON object is not a setting. String() on it can throw, and the hook that loads the
// config fails silent, so the write-guard snapshot never runs. Both layers must read it without throwing.
test('mergeSafety: a project value that is an object reads as the safest value of its key, never throws (writeGuard, coalwashMode; T-31A-P1 replaced reads-as-absent)', () => {
  let merged;
  assert.doesNotThrow(() => { merged = mergeSafety({}, { writeGuard: { toString: 1 }, coalwashMode: { toString: 1 } }); });
  assert.strictEqual(merged.writeGuard, 'on', 'an object project value must not reach the write guard as its own text');
  assert.strictEqual(merged.coalwashMode, 'off', 'T-31A-P1: an unrecognized value reads as the safest value, never the schema default');
});

test('mergeSafety: a global value that is an object reads as the safest value of its key, never throws (writeGuard, coalwashMode; T-31A-P1 replaced reads-as-default)', () => {
  let merged;
  assert.doesNotThrow(() => { merged = mergeSafety({ writeGuard: { toString: 1 }, coalwashMode: { toString: 1 } }, {}); });
  assert.strictEqual(merged.writeGuard, 'on');
  assert.strictEqual(merged.coalwashMode, 'off', 'T-31A-P1: an unrecognized value reads as the safest value');
});

test('mergeSafety: NO global + project sets updateMode weaker (auto) than the schema default (ask) -> clamped to the default', () => {
  const merged = mergeSafety({}, { updateMode: 'auto' });
  assert.strictEqual(merged.updateMode, 'ask', 'a cloned repo with no global config must not be able to turn on standing-consent self-update checks');
});

test('mergeSafety: NO global + project moves SAFER than the schema default -> project value stands, the clamp never over-tightens', () => {
  // coalwashMode default is 'auto' (the weakest end of its own order) -- a
  // project asking for the SAFER 'off' with no global present must be honored,
  // proving the fix clamps only the weakening direction, not every deviation.
  assert.strictEqual(mergeSafety({}, { coalwashMode: 'off' }).coalwashMode, 'off');
  assert.strictEqual(mergeSafety({}, { writeGuard: 'on' }).writeGuard, 'on', 'matching the default exactly must never be rejected');
});

// K1 (graduation-lab round 2): an INVALID project value ESCALATED. The old
// unknown-value branch was `continue` — "leave the shallow-merge result
// (schema clamps it downstream)" — but the shallow merge is project-wins and
// the downstream clamp lands on the SCHEMA DEFAULT, not on the global's
// stance: global `coalwashMode:'off'` + project `'nope'` resolved ACTIVE
// ('auto'). An invalid project value now gets NO say: the effective global
// (real, else the schema default) stands, stored CANONICAL.
test('K1: an invalid project value must not displace a global off (the escalation-by-junk hole)', () => {
  for (const junk of ['nope', ' auto ', null, 0, true, {}, [], 42]) {
    const merged = mergeSafety({ coalwashMode: 'off' }, { coalwashMode: junk });
    assert.strictEqual(merged.coalwashMode, 'off',
      `project ${JSON.stringify(junk)} must not defeat a global off (got ${JSON.stringify(merged.coalwashMode)})`);
  }
  // same hole on updateMode: global 'off' + junk must stay 'off', never the
  // schema default 'ask' (standing-consent update checks re-enabled by junk)
  assert.strictEqual(mergeSafety({ updateMode: 'off' }, { updateMode: 'garbage' }).updateMode, 'off');
});

test('K1 as amended by T-31A-P1: an invalid project value with NO global reads as the SAFEST value, canonically (fail closed, never the schema default)', () => {
  assert.strictEqual(mergeSafety({}, { coalwashMode: 'nope' }).coalwashMode, 'off', 'an unrecognized value reads safest, by the clamp itself');
  assert.strictEqual(mergeSafety({}, { writeGuard: [] }).writeGuard, 'on');
});

test('K1: a CASE VARIANT of a valid value resolves CANONICAL at the merge layer — check one spelling, act on that same spelling', () => {
  // 'Off' case-folds to a valid value and wins the safer-compare, but the old
  // code stored the RAW string — every clampedRead consumer normalizes, so
  // the end-to-end blast was merge-layer-only; canonical storage removes the
  // trap for any future raw-compare consumer.
  assert.strictEqual(mergeSafety({ coalwashMode: 'off' }, { coalwashMode: 'Off' }).coalwashMode, 'off');
  assert.strictEqual(mergeSafety({}, { coalwashMode: 'MANUAL' }).coalwashMode, 'manual');
  // an INVALID-cased GLOBAL is defended too: its stance reads as its folded
  // self, and the stored result is canonical
  assert.strictEqual(mergeSafety({ coalwashMode: 'OFF' }, { coalwashMode: 'auto' }).coalwashMode, 'off', 'a raw-cased global stance still clamps the project escalation');
});

test('globalConfigPath honors an explicit home', () => {
  const { home, proj } = sandbox();
  try {
    assert.strictEqual(globalConfigPath(home), path.join(home, '.claude', '.coalwash.json'));
  } finally { clean(home, proj); }
});

test('project config overlays global key-by-key (flat merge)', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), '{ "fullPercent": 10, "localOnly": true }');
    fs.writeFileSync(path.join(proj, '.coalwash.json'), '// project override\n{ "fullPercent": 4 }');
    const cfg = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(cfg.fullPercent, 4, 'project wins');
    assert.strictEqual(cfg.localOnly, true, 'global keys survive');
  } finally { clean(home, proj); }
});

test('the project walk finds the root from a nested cwd and STOPS at home', () => {
  const { home, proj } = sandboxInside();
  try {
    fs.writeFileSync(path.join(proj, '.coalwash.json'), '{ "fullPercent": 7 }');
    const nested = path.join(proj, 'a', 'b');
    fs.mkdirSync(nested, { recursive: true });
    assert.strictEqual(findProjectRoot(nested, home), proj);
    // a dir under home with NO marker anywhere below home: never escapes above home
    const bare = path.join(home, 'work', 'deep');
    fs.mkdirSync(bare, { recursive: true });
    assert.strictEqual(findProjectRoot(bare, home), bare, 'no marker -> falls back to startDir, never above home');
  } finally {
    clean(home, proj);
  }
});

test('a .git marker also roots the project', () => {
  const { home, proj } = sandboxInside();
  try {
    fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
    const nested = path.join(proj, 'src');
    fs.mkdirSync(nested);
    assert.strictEqual(findProjectRoot(nested, home), proj);
  } finally { clean(home, proj); }
});

test('BOM-prefixed config degrades cleanly; a genuinely MISSING config is {} (never throws)', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), String.fromCharCode(0xfeff) + '{ "fullPercent": 9 }');
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).fullPercent, 9, 'BOM stripped');
    fs.rmSync(path.join(home, '.claude', '.coalwash.json'));
    assert.deepStrictEqual(loadMergedConfig({ cwd: proj, home }), {}, 'a genuinely absent global is a real position (schema default), not "unknown"');
  } finally { clean(home, proj); }
});

// W2-3 (task #22, blind-wave W2): a global file that EXISTS but fails to
// read/decode/parse is an UNKNOWN stance, not an absent one -- the old code
// collapsed both to {} and let a corrupted kill switch silently revert to
// the schema default ("auto"), which can be WEAKER than whatever the user
// had actually set. Moved out of the old combined test above (which
// asserted the bug's own shape as "expected") into its own red-first case.
test('W2-3: a PRESENT-but-corrupt global config assumes the SAFEST stance on every safety key, never the schema default (the kill switch cannot silently revert to "auto")', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), '{ not json');
    const cfg = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(cfg.coalwashMode, 'off', 'schema default is "auto" -- the safest index must win instead');
    assert.strictEqual(cfg.updateMode, 'off', 'schema default is "ask" -- the safest index must win instead');
    assert.strictEqual(cfg.writeGuard, 'on', 'writeGuard\'s safest end is "on" (matches its own default here, still must not regress)');
    assert.strictEqual(cfg.localOnly, true, 'privacy opt-in assumed on an unreadable global');
  } finally { clean(home, proj); }
});

test('W2-3: an unreadable global still cannot be ESCALATED past by a project value (the project gets no more say than usual)', () => {
  const { home, proj } = sandbox();
  try {
    writeCfgs(home, proj, {}, { coalwashMode: 'auto', updateMode: 'auto', writeGuard: 'off', localOnly: false });
    fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), '{ broken'); // overwrite with corrupt bytes
    const cfg = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(cfg.coalwashMode, 'off');
    assert.strictEqual(cfg.updateMode, 'off');
    assert.strictEqual(cfg.writeGuard, 'on');
    assert.strictEqual(cfg.localOnly, true);
  } finally { clean(home, proj); }
});

test('W2-3: a MISSING global (never written at all) is unaffected -- unreadable only fires when the file EXISTS', () => {
  const { home, proj } = sandbox();
  try {
    fs.writeFileSync(path.join(proj, '.coalwash.json'), JSON.stringify({ coalwashMode: 'auto' }));
    const cfg = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(cfg.coalwashMode, 'auto', 'no global file at all -> the project value is honored (schema default "auto" imposes no constraint here)');
  } finally { clean(home, proj); }
});

// grad9 R8-F5 (carried from round 8, never routed until now): `mergeSafety`
// threaded `globalUnreadable` but never `projectUnreadable` -- readJsonc
// ALREADY blanks `data` to `{}` on any unreadable condition today, so this is
// a DEFENSIVE fix, not a live-bug close under the current readJsonc
// implementation. RED-FIRST at the level that actually matters: mergeSafety
// is a general, reusable function, and a caller passing REAL (would-be-
// escalating) project data alongside `projectUnreadable:true` must get the
// same "nothing asked" treatment global gets on ITS unreadable path -- the
// function's OWN contract, independent of what any one caller's reader does.
// A SAFER_ENUM/SAFER_TRUE key (coalwashMode, writeGuard, localOnly) is the
// WRONG probe here — those are already clamped by the existing enum logic
// regardless of projectUnreadable, so a test built on one would pass on
// EITHER engine and prove nothing about the new wiring specifically. A plain
// PASSTHROUGH key (nothing in OBJECT_SCHEMA_KEYS/SAFER_ENUM/SAFER_TRUE,
// e.g. fullPercent) is set ONLY by the initial `{...global, ...p}` spread —
// exactly the one place `projectUnreadable` changes what `p` is.
test('RED-FIRST/R8-F5: mergeSafety ignores PROJECT data entirely when projectUnreadable is true, even for a plain passthrough key an enum clamp would never touch', () => {
  const merged = mergeSafety(
    { fullPercent: 6 },
    { fullPercent: 99 }, // a real, non-safety-clamped override
    { projectUnreadable: true },
  );
  assert.strictEqual(merged.fullPercent, 6, 'the project\'s override must be ignored entirely — nothing clamps this key, only projectUnreadable can be muting it');
});

test('RED-FIRST/R8-F5 control: with projectUnreadable FALSE (the default), the same passthrough override still lands — the fix does not silently mute a normally-readable project', () => {
  const merged = mergeSafety({ fullPercent: 6 }, { fullPercent: 99 });
  assert.strictEqual(merged.fullPercent, 99, 'a readable project still overrides a plain passthrough key, exactly as before');
});

// End-to-end symmetry check (not independently red-first — readJsonc already
// blanks `data` on any unreadable project file today, so this passes on
// EITHER engine; kept as the room's own "does a MISSING/corrupt project
// escalate past global" invariant, now stated for the project side the way
// W2-3 above states it for the global side).
test('R8-F5 end-to-end: a PRESENT-but-corrupt project config cannot escalate past a stricter global stance', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), JSON.stringify({ coalwashMode: 'off', writeGuard: 'on' }));
    fs.writeFileSync(path.join(proj, '.coalwash.json'), '{ not json'); // corrupt, but EXISTS
    const cfg = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(cfg.coalwashMode, 'off', 'a corrupt project file must never be read as an escalation attempt');
    assert.strictEqual(cfg.writeGuard, 'on');
  } finally { clean(home, proj); }
});

test('a poisoned project config cannot pollute Object.prototype through the merge', () => {
  const { home, proj } = sandbox();
  try {
    fs.writeFileSync(path.join(proj, '.coalwash.json'), '{ "__proto__": { "polluted": true }, "fullPercent": 5 }');
    const cfg = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(cfg.fullPercent, 5);
    assert.strictEqual(Object.prototype.polluted, undefined);
  } finally { clean(home, proj); }
});

// --- safer-value-wins monotonic merge (CoalBoard dogfood M3: an untrusted
//     project config must not weaken a deliberate GLOBAL safety choice) ---
function writeCfgs(home, proj, g, p) {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), JSON.stringify(g));
  fs.writeFileSync(path.join(proj, '.coalwash.json'), JSON.stringify(p));
}

test('monotonic: a project CANNOT disable a global localOnly:true (privacy opt-in holds)', () => {
  const { home, proj } = sandbox();
  try {
    writeCfgs(home, proj, { localOnly: true }, { localOnly: false });
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).localOnly, true, 'global privacy setting wins');
  } finally { clean(home, proj); }
});

test('monotonic: a project CAN enable localOnly the global left default (more private is allowed)', () => {
  const { home, proj } = sandbox();
  try {
    writeCfgs(home, proj, { fullPercent: 6 }, { localOnly: true });
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).localOnly, true, 'project may make it MORE private');
  } finally { clean(home, proj); }
});

test('monotonic: a project may SHUT OFF but not RE-ENABLE past global (the feature holds, the hole closes)', () => {
  const { home, proj } = sandbox();
  try {
    // global auto -> project off wins (the advertised "shut off per project")
    writeCfgs(home, proj, { coalwashMode: 'auto' }, { coalwashMode: 'off' });
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).coalwashMode, 'off', 'project may disable');
  } finally { clean(home, proj); }
  const s2 = sandbox();
  try {
    // global off (user disabled) -> project cannot re-enable to auto
    writeCfgs(s2.home, s2.proj, { coalwashMode: 'off' }, { coalwashMode: 'auto' });
    assert.strictEqual(loadMergedConfig({ cwd: s2.proj, home: s2.home }).coalwashMode, 'off', 'project cannot re-enable a globally-off tool');
  } finally { clean(s2.home, s2.proj); }
});

test('monotonic: a project cannot make updateMode LOUDER (off -> auto blocked); quieter is fine', () => {
  const { home, proj } = sandbox();
  try {
    writeCfgs(home, proj, { updateMode: 'off' }, { updateMode: 'auto' });
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).updateMode, 'off', 'no unsolicited network from a repo config');
  } finally { clean(home, proj); }
  const s2 = sandbox();
  try {
    writeCfgs(s2.home, s2.proj, { updateMode: 'ask' }, { updateMode: 'off' });
    assert.strictEqual(loadMergedConfig({ cwd: s2.proj, home: s2.home }).updateMode, 'off', 'quieter is always allowed');
  } finally { clean(s2.home, s2.proj); }
});

// --- task #22 (W2-1 HIGH): object-typed keys get the SAME safer-value-wins
//     clamp one level deep, and the merge itself is per-sub-key (W2-2) ---
test('W2-1 HIGH: a project cannot flip estate.deleteCold false->true (the archive-then-DELETE gate for live transcripts)', () => {
  const { home, proj } = sandbox();
  try {
    writeCfgs(home, proj,
      { estate: { deleteCold: false, purgeAfterDays: 3650, compressAfterDays: 365 } },
      { estate: { deleteCold: true, purgeAfterDays: 1, compressAfterDays: 1 } });
    const cfg = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(cfg.estate.deleteCold, false, 'the clone-borne project value must not win');
  } finally { clean(home, proj); }
});

test('W2-1: a global deleteCold:true (a real, deliberate opt-in) is honored -- the clamp blocks ESCALATION, not the user\'s own choice', () => {
  const { home, proj } = sandbox();
  try {
    writeCfgs(home, proj, { estate: { deleteCold: true } }, {});
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).estate.deleteCold, true);
  } finally { clean(home, proj); }
});

test('W2-1: a project MAY quieten deleteCold true->false (turning it off is always allowed)', () => {
  const { home, proj } = sandbox();
  try {
    writeCfgs(home, proj, { estate: { deleteCold: true } }, { estate: { deleteCold: false } });
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).estate.deleteCold, false);
  } finally { clean(home, proj); }
});

test('W2-1: NO global config at all -- the schema default (false) still blocks a project deleteCold:true', () => {
  const { home: sandboxHome, proj } = sandbox();
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-home-'))); // no .claude dir at all
  try {
    fs.writeFileSync(path.join(proj, '.coalwash.json'), JSON.stringify({ estate: { deleteCold: true } }));
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).estate.deleteCold, false);
  } finally { clean(home, proj, sandboxHome); }
});

test('W2-1: a junk deleteCold value gets no say -- the effective global stands (K1\'s own rule, one level deeper)', () => {
  const { home, proj } = sandbox();
  try {
    for (const junk of ['true', 1, 'yes', null, {}]) {
      writeCfgs(home, proj, { estate: { deleteCold: false } }, { estate: { deleteCold: junk } });
      assert.strictEqual(loadMergedConfig({ cwd: proj, home }).estate.deleteCold, false, `junk ${JSON.stringify(junk)} must not escalate`);
    }
  } finally { clean(home, proj); }
});

test('W2-2: a project touching ONE estate sub-key no longer clobbers the user\'s OTHER global sub-keys to schema defaults', () => {
  const { home, proj } = sandbox();
  try {
    writeCfgs(home, proj,
      { estate: { deleteCold: false, purgeAfterDays: 3650, compressAfterDays: 365, archiveDir: 'D:/my-archive' } },
      { estate: { indexEnabled: false } });
    const cfg = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(cfg.estate.purgeAfterDays, 3650, 'global sub-key must survive a partial project override');
    assert.strictEqual(cfg.estate.compressAfterDays, 365);
    assert.strictEqual(cfg.estate.archiveDir, 'D:/my-archive');
    assert.strictEqual(cfg.estate.indexEnabled, false, 'the project\'s own touched sub-key still wins');
  } finally { clean(home, proj); }
});

test('W2-2: the same one-level merge applies to `retier` too (no consent sub-keys there, plain project-wins per sub-key)', () => {
  const { home, proj } = sandbox();
  try {
    writeCfgs(home, proj, { retier: { targetTokens: 6250, armPct: 50 } }, { retier: { headroomPct: 5 } });
    const cfg = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(cfg.retier.targetTokens, 6250, 'global sub-key survives');
    assert.strictEqual(cfg.retier.armPct, 50);
    assert.strictEqual(cfg.retier.headroomPct, 5, 'project sub-key wins on its own key');
  } finally { clean(home, proj); }
});

test('mergeSafety: object-key merge tolerates a non-object/malformed value on either side without throwing', () => {
  assert.doesNotThrow(() => mergeSafety({ estate: 'not an object' }, { estate: { deleteCold: true } }));
  assert.doesNotThrow(() => mergeSafety({ estate: { deleteCold: false } }, { estate: null }));
  assert.doesNotThrow(() => mergeSafety({ estate: [1, 2] }, {}));
  const merged = mergeSafety({ estate: 'not an object' }, { estate: { deleteCold: true } });
  assert.strictEqual(merged.estate.deleteCold, false, 'a malformed global counts as absent -> schema default (false) still holds');
});

// --- W2-5: a RELATIVE CLAUDE_CONFIG_DIR must never collapse global onto project ---
test('W2-5: a relative CLAUDE_CONFIG_DIR is rejected -- claudeBaseDirs falls back to the fixed ~/.claude default', () => {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = '.';
    const { home, proj } = sandbox();
    try {
      assert.deepStrictEqual(claudeBaseDirs(home), [path.join(home, '.claude')], 'a relative entry must not survive into the base-dir list');
    } finally { clean(home, proj); }
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});

test('W2-5/LOW: a DRIVE-RELATIVE entry (isAbsolute()===true, no drive/UNC root) is rejected on win32 -- resolution still depends on the current drive', { skip: process.platform !== 'win32' && 'win32-only shape' }, () => {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const { home, proj } = sandbox();
    try {
      process.env.CLAUDE_CONFIG_DIR = '/repo'; // isAbsolute() is true here, but there is no drive letter
      assert.deepStrictEqual(claudeBaseDirs(home), [path.join(home, '.claude')], 'a drive-relative entry must not survive -- path.resolve("/repo") depends on the CURRENT drive');
    } finally { clean(home, proj); }
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});

test('W2-5: an ABSOLUTE CLAUDE_CONFIG_DIR entry still passes through unchanged (only relative shapes are refused)', () => {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const { home, proj } = sandbox();
    try {
      const abs = path.join(home, 'alt-config');
      process.env.CLAUDE_CONFIG_DIR = abs;
      assert.deepStrictEqual(claudeBaseDirs(home), [abs]);
    } finally { clean(home, proj); }
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});

test('W2-5: CLAUDE_CONFIG_DIR="." pointed at the project root no longer collapses global==project (mergeSafety keeps its trust boundary)', () => {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  const cwdWas = process.cwd();
  try {
    const { home, proj } = sandbox();
    try {
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), JSON.stringify({ coalwashMode: 'off' }));
      fs.writeFileSync(path.join(proj, '.coalwash.json'), JSON.stringify({ coalwashMode: 'auto' }));
      process.env.CLAUDE_CONFIG_DIR = '.';
      process.chdir(proj);
      // LOW (re-inspect 2026-07-30): a raw string compare only proves the two
      // SPELLINGS differ, not that they point at different FILES (a symlink,
      // case-folding, or a trailing-slash difference could make two distinct
      // strings resolve to the same physical file). Both files already exist
      // at this point, so resolve the real filesystem identity of each and
      // compare THAT.
      assert.notStrictEqual(fs.realpathSync.native(globalConfigPath(home)), fs.realpathSync.native(path.join(proj, '.coalwash.json')), 'global must not resolve onto the project file');
      const cfg = loadMergedConfig({ cwd: proj, home });
      assert.strictEqual(cfg.coalwashMode, 'off', 'the global off-switch must still clamp the project value');
    } finally { process.chdir(cwdWas); clean(home, proj); }
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});

// --- H5: the safe-merge compare must be case-INSENSITIVE (the schema is) ---
test('H5: a case-variant project value cannot re-enable a globally-off skill (AUTO/Off case-fold)', () => {
  const { home, proj } = sandbox();
  try {
    writeCfgs(home, proj, { coalwashMode: 'off' }, { coalwashMode: 'AUTO' }); // uppercase bypass attempt
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).coalwashMode, 'off', 'AUTO must not out-rank a global off');
  } finally { clean(home, proj); }
});

test('H5: a cloned project cannot DISABLE the user global writeGuard airbag (any case); strengthening is allowed', () => {
  const { home, proj } = sandbox();
  try {
    writeCfgs(home, proj, { writeGuard: 'on' }, { writeGuard: 'Off' });
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).writeGuard, 'on', 'project may not weaken the airbag');
  } finally { clean(home, proj); }
  const s2 = sandbox();
  try {
    writeCfgs(s2.home, s2.proj, { writeGuard: 'off' }, { writeGuard: 'on' }); // the SAFE direction stays open
    assert.strictEqual(loadMergedConfig({ cwd: s2.proj, home: s2.home }).writeGuard, 'on', 'project may make it STRONGER');
  } finally { clean(s2.home, s2.proj); }
});

// --- H6: a UTF-16 config (what PowerShell `>` writes) must still parse ---
test('H6: a UTF-16LE global config kill switch is honored, not mojibake-dropped to defaults', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const cfg = path.join(home, '.claude', '.coalwash.json');
    const body = '{ "coalwashMode": "off" }';
    // UTF-16LE WITH BOM (Windows PowerShell `>` / Out-File default): the leading
    // U+FEFF encodes to the FF FE BOM bytes.
    fs.writeFileSync(cfg, Buffer.from(String.fromCharCode(0xfeff) + body, 'utf16le'));
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).coalwashMode, 'off', 'UTF-16LE BOM decoded, kill switch honored');
    // BOM-less UTF-16LE recovers via the NUL-byte signature (the ambiguous-decode
    // fail-toward-readable clause).
    fs.writeFileSync(cfg, Buffer.from(body, 'utf16le'));
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).coalwashMode, 'off', 'BOM-less UTF-16LE recovers via the NUL fallback');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// ROOT-ANCHORED DERIVATION (2026-07-25 field fix, layer 1). A project that
// declares itself by GOVERNANCE and not by git used to match no marker at all,
// so the walk ran to home and fell back to the raw cwd — a different "project
// root" per subdir, which minted a spurious ~/.claude/projects/<slug>/ per subdir.
// ---------------------------------------------------------------------------

test('root-anchor: a governance-only project (CLAUDE.md, no .git) resolves to the SAME root from its root and from any deep subdir', () => {
  const { home, proj } = sandboxInside();
  try {
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# room entrypoint\n'); // governance root, deliberately NO .git
    const deep = path.join(proj, 'scratchpad', 'virus-hunt');
    fs.mkdirSync(deep, { recursive: true });
    assert.strictEqual(findProjectRoot(proj, home), proj, 'root resolves to itself');
    assert.strictEqual(findProjectRoot(deep, home), proj, 'deep subdir resolves to the SAME root (was: the raw subdir)');
    assert.strictEqual(findProjectRoot(path.join(proj, 'scratchpad'), home), proj, 'mid subdir too');
  } finally { clean(home, proj); }
});

test('root-anchor: AGENTS.md is deliberately NOT a root marker (Codex reads a per-DIRECTORY chain — treating one as a root would re-create the subdir scatter)', () => {
  const { home, proj } = sandboxInside();
  try {
    const sub = path.join(proj, 'pkg');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(proj, '.git'), 'gitdir: elsewhere\n'); // worktree-style marker file
    fs.writeFileSync(path.join(sub, 'AGENTS.md'), '# per-package instructions\n');
    assert.strictEqual(findProjectRoot(sub, home), proj, 'a nested AGENTS.md does not anchor a root');
  } finally { clean(home, proj); }
});

test('root-anchor: a nested repo still wins over its governance parent (walk stops LOWER = the fail-closed direction)', () => {
  const { home, proj } = sandboxInside();
  try {
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# umbrella\n');
    const room = path.join(proj, 'RoomRepo');
    fs.mkdirSync(path.join(room, 'scripts', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(room, '.git'), { recursive: true });
    assert.strictEqual(findProjectRoot(path.join(room, 'scripts', 'lib'), home), room, 'the nearer repo root wins, not the umbrella');
  } finally { clean(home, proj); }
});

test('root-anchor: no marker anywhere still falls back to startDir (unchanged fail-closed behavior)', () => {
  const { home, proj } = sandbox();
  try {
    const deep = path.join(proj, 'a', 'b');
    fs.mkdirSync(deep, { recursive: true });
    assert.strictEqual(findProjectRoot(deep, home), deep, 'unmarked tree: unchanged');
  } finally { clean(home, proj); }
});

test('TP-4 [SECURITY]: the Claude base dir is NEVER a project root — ~/.claude/CLAUDE.md (the user global instruction file) must not make ~/.claude a trusted anchor', () => {
  const { home, proj } = sandboxInside();
  try {
    const claude = path.join(home, '.claude');
    const deep = path.join(claude, 'projects', 'C--some-proj', 'memory');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(claude, 'CLAUDE.md'), '# global user instructions\n'); // the real, documented file
    assert.notStrictEqual(findProjectRoot(deep, home), claude, '~/.claude is NOT a project root (it would become an applyPlan trusted root -> settings.json hook injection)');
    assert.strictEqual(findProjectRoot(deep, home), deep, 'no other marker -> the fail-closed startDir fallback, exactly as before CLAUDE.md was a marker');
    // the exclusion is the BASE DIR, not "any dot-dir": a real project keeps working
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# a real room\n');
    const sub = path.join(proj, 'a', 'b');
    fs.mkdirSync(sub, { recursive: true });
    assert.strictEqual(findProjectRoot(sub, home), proj, 'the state-scatter fix still holds for REAL projects');
  } finally { fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true }); clean(home, proj); }
});

test('TP-4: the exclusion follows CLAUDE_CONFIG_DIR (derived, never hardcoded)', () => {
  const { home, proj } = sandbox();
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const alt = path.join(home, 'altconfig');
    fs.mkdirSync(alt, { recursive: true });
    fs.writeFileSync(path.join(alt, 'CLAUDE.md'), '# global\n');
    process.env.CLAUDE_CONFIG_DIR = alt;
    const deep = path.join(alt, 'projects', 'x');
    fs.mkdirSync(deep, { recursive: true });
    assert.notStrictEqual(findProjectRoot(deep, home), alt, 'the relocated base dir is excluded too');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    clean(home, proj);
  }
});

test('R2/TP-1+TP-3: touchesClaudeBase is case-folded and covers EVERY CLAUDE_CONFIG_DIR entry (the raw `dir !== claudeAbs` compare missed a drive-case variant, and only entry[0] was ever excluded)', () => {
  const { home, proj } = sandbox();
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const a = path.join(home, 'cfgA'); const b = path.join(home, 'cfgB');
    fs.mkdirSync(path.join(a, 'projects'), { recursive: true });
    fs.mkdirSync(path.join(b, 'projects'), { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = `${a},${b}`;
    assert.deepStrictEqual(claudeBaseDirs(home), [a, b], 'both entries are known');
    for (const base of [a, b]) {
      assert.strictEqual(touchesClaudeBase(base, home), true, 'the base dir itself');
      assert.strictEqual(touchesClaudeBase(path.join(base, 'projects', 'x'), home), true, 'a path INSIDE it');
      // TWO MECHANISMS, ONE RESULT — and this line conflated them TWICE before
      // landing here, each time keyed to the wrong axis.
      //   v1 asserted `=== (platform === 'win32')`: red on macOS, because the axis
      //      is the VOLUME (APFS is case-insensitive), not the OS.
      //   v2 asserted `=== caseInsensitiveFs`: red on ubuntu, because the RESULT is
      //      true on every volume — only the ROUTE differs.
      // The routes — and MEASURED, because the obvious label for the first one is
      // wrong: on a case-INsensitive volume realpathSync.native NORMALIZES the
      // casing (C:\USERS\... comes back C:\Users\...), so the variant resolves to
      // the identical canonical string and containment is reached by RESOLUTION,
      // not by pathWithin's case-fold. (That fold is a separate belt, for spellings
      // that differ without resolving differently — a drive-case anchor.) On a
      // case-sensitive volume the variant does not exist at all, canonicalOrNull
      // returns null, and the R4/TP-1 rule fires instead: present-but-unresolvable
      // ANCHOR is REFUSED. Right answer, two different roads. A claim that only
      // means something on one volume has to be stated as two claims, so: assert
      // the invariant that holds everywhere, then pin WHICH road actually ran here
      // — otherwise this passes as "true for some reason" and detects neither.
      const variant = base.toUpperCase();
      const caseInsensitiveFs = fs.existsSync(variant);
      assert.strictEqual(touchesClaudeBase(variant, home), true,
        'a case variant is refused on EVERY volume — by case-fold where it resolves, fail-closed where it does not');
      if (caseInsensitiveFs) {
        assert.notStrictEqual(canonicalOrNull(variant), null,
          'case-INsensitive volume: the variant RESOLVES (realpath normalizes casing), so RESOLUTION is what produced the refusal');
      } else {
        assert.strictEqual(canonicalOrNull(variant), null,
          'case-sensitive volume: the variant does not resolve, so the FAIL-CLOSED anchor rule is what produced it');
      }
    }
    assert.strictEqual(touchesClaudeBase(home, home), true, 'a path CONTAINING a base dir (either direction)');
    assert.strictEqual(touchesClaudeBase(proj, home), false, 'an unrelated project does NOT touch config territory');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    clean(home, proj);
  }
});

// ---------------------------------------------------------------------------
// R3/TP-1 — the canonicalization PRIMITIVE. win32 has path spellings that name the
// same directory but that realpathSync does not canonicalize; every containment
// guard in the engine routes through canonicalOrNull, so it fails CLOSED on them.
// ---------------------------------------------------------------------------
function shortName(p) {
  try { return execSync(`cmd /c for %I in ("${p}") do @echo %~sI`, { encoding: 'utf8' }).trim(); } catch { return p; }
}

test('R3/TP-1: canonicalOrNull EXPANDS an 8.3 short name (plain realpathSync does not) so a short and long spelling compare EQUAL', (t) => {
  if (process.platform !== 'win32') { t.skip('8.3 is a win32 form'); return; }
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'CW-LONGDIRNAME-FOR-8DOT3-')));
  try {
    const s = shortName(dir);
    if (s === dir) { t.skip('8.3 creation disabled on this volume'); return; }
    // DELIBERATELY the plain variant — this line IS the contrast the test exists to
    // draw, so it must never be swept to `.native` along with the fixture roots.
    // (It was, once: the CI-red sweep that aligned every fixture with the engine's
    // canonicalizer hit this too and silently inverted the assertion's meaning.)
    assert.notStrictEqual(fs.realpathSync(s), dir, 'plain realpathSync leaves the 8.3 form (the bug)');
    assert.strictEqual(canonicalOrNull(s), dir, 'canonicalOrNull expands it to the long form');
    assert.strictEqual(canonicalOrNull(s), canonicalOrNull(dir), 'both spellings canonicalize to ONE value');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R3/TP-1: canonicalOrNull refuses BY SHAPE the forms it cannot canonicalize — UNC and \\\\?\\ — instead of fail-opening to path.resolve', (t) => {
  if (process.platform !== 'win32') { t.skip('UNC / \\\\?\\ are win32 forms'); return; }
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-shape-')));
  try {
    assert.strictEqual(canonicalOrNull('\\\\localhost\\' + dir[0] + '$' + dir.slice(2)), null, 'UNC refused (native does not collapse it to the drive-letter form)');
    assert.strictEqual(canonicalOrNull('\\\\?\\' + dir), null, '\\\\?\\ refused (it switches OFF Windows path normalization)');
    assert.strictEqual(canonicalOrNull(dir), dir, 'the ordinary form still canonicalizes — no false refusal');
    assert.strictEqual(canonicalOrNull(path.join(dir, 'does-not-exist')), null, 'an unresolvable path is null, NOT a lexical path.resolve fallback');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R3/TP-1: touchesClaudeBase treats an UNCANONICALIZABLE path as touching — "I could not resolve it" is not a yes', () => {
  const { home, proj } = sandbox();
  try {
    assert.strictEqual(touchesClaudeBase(path.join(proj, 'nope', 'gone'), home), true, 'unresolvable => refuse (a false here would restore the fail-open)');
    assert.strictEqual(touchesClaudeBase(proj, home), false, 'a real project dir still passes');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// node/runtime.md §4: case-folding is a VOLUME property, never a platform
// assumption. pathWithin's `norm` folded on `process.platform === 'win32'`
// unconditionally -- wrong in BOTH directions (a case-sensitive Windows
// volume folds when it must not; a case-insensitive macOS/Linux volume does
// not fold when it must). This proves the win32-wrong-direction half on a
// REAL per-directory case-sensitive folder (Windows 10 1803+ / Win11 support
// this without admin via fsutil, no mock, no injected platform param).
// ---------------------------------------------------------------------------

// Attempts to build two genuinely DISTINCT sibling directories that differ
// only by case (Config / config) on a case-sensitive folder. Returns
// { upper, lower } on success, or null if this box/volume cannot produce one
// (older Windows without per-directory case-sensitivity support, or a volume
// that silently collapsed the two names into one directory) -- the single
// capability probe the caller's ONE t.skip decision is based on, never
// process.platform.
function tryBuildCaseSensitiveSiblings() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'CW-CASESENSE-'));
  if (process.platform === 'win32') {
    try { execSync(`fsutil.exe file setCaseSensitiveInfo "${root}" enable`, { stdio: 'ignore' }); }
    catch { fs.rmSync(root, { recursive: true, force: true }); return null; }
  }
  const upper = path.join(root, 'Config');
  const lower = path.join(root, 'config');
  fs.mkdirSync(upper);
  try { fs.mkdirSync(lower); } catch { fs.rmSync(root, { recursive: true, force: true }); return null; }
  const su = fs.statSync(upper, { bigint: true });
  const sl = fs.statSync(lower, { bigint: true });
  if (su.dev === sl.dev && su.ino === sl.ino) { fs.rmSync(root, { recursive: true, force: true }); return null; }
  return { root, upper, lower };
}

test('RED-FIRST/capability-not-platform-name: pathWithin must not fold two genuinely DISTINCT case-variant directories into "contained" on a case-sensitive volume', (t) => {
  const built = tryBuildCaseSensitiveSiblings();
  if (!built) { t.skip('this box/volume cannot produce a real per-directory case-sensitive folder (fsutil unsupported, or the volume collapsed Config/config into one dir)'); return; }
  const { root, upper, lower } = built;
  try {
    const upperPhys = canonicalOrNull(upper);
    const lowerPhys = canonicalOrNull(lower);
    assert.notStrictEqual(upperPhys, lowerPhys, 'sanity: Config and config are two real, distinct directories on this volume');
    // node/runtime.md §4's exact failure: `norm` keyed on process.platform===
    // 'win32' (always true here) lowercases BOTH sides regardless of what the
    // volume actually does, so a genuinely distinct sibling that merely
    // case-varies compares EQUAL to the trusted base -- a containment
    // BYPASS for any PERMIT-polarity caller of this exported primitive, and
    // an unnecessary over-refusal for the REFUSE-polarity caller it has today.
    assert.strictEqual(pathWithin(lowerPhys, upperPhys), false,
      'a distinct sibling directory that only case-varies must NOT read as contained -- platform-keyed folding on a case-sensitive volume wrongly says yes');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// RE-INSPECT R2: Unicode case mapping is NOT an involution (flip-twice != identity).
// `ß`.toUpperCase() === 'SS' (a TWO-character expansion) -- so the naive per-char
// flip built for the fold probe manufactures a spelling ('STRASSE') the OS's own
// case-folding rule would never produce for 'Straße' (NTFS's per-codepoint upcase
// table leaves ß as ß; the real case-variant is 'STRAßE', confirmed against a real
// directory below). No fsutil, no forgery, no write access needed -- this reproduces
// on the box's ORDINARY default volume, because the bug is in the JS mapping, not
// in any volume behavior.
test('RE-INSPECT/R2: a non-involutive Unicode case flip (eszett) must not report a CONFIDENT wrong fold answer', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'CW-CASEFOLD-'));
  try {
    const straDir = path.join(root, 'Straße'); // "Straße"
    fs.mkdirSync(straDir);
    // Capability probe (never process.platform): does THIS parent actually fold
    // ordinary ASCII case for a sibling? If not, the "correct" answer below isn't
    // well-defined on this box/volume -- skip visibly rather than assume.
    fs.mkdirSync(path.join(root, 'Config'));
    let parentFolds;
    try { fs.realpathSync.native(path.join(root, 'config')); parentFolds = true; }
    catch { parentFolds = false; }
    if (!parentFolds) { t.skip('this parent directory does not fold ASCII case at all -- the expected answer below is undefined here'); return; }
    // The OS's OWN case-variant of "Straße" keeps eszett verbatim and only flips
    // the ASCII letters -- confirm it really does resolve to the SAME entry before
    // asserting anything about it.
    const basePhys = canonicalOrNull(straDir);
    const osVariant = path.join(root, 'STRAßE'); // OS-recognized variant: eszett kept
    assert.strictEqual(canonicalOrNull(osVariant), basePhys, 'sanity: the OS itself treats STRAßE as the same directory as Straße');
    // Hand-build a canonical-SHAPED (but not realpath-derived) spelling of that same
    // OS-recognized variant, matching how a non-existent-path caller (physicalDir's
    // lexical fallback, R1) can hand pathWithin a case-variant string that never
    // went through realpathSync -- this is what actually exercises `norm`, since
    // canonicalOrNull on an EXISTING path would normalize the case away first.
    const variantPhys = basePhys.slice(0, basePhys.length - 'Straße'.length) + 'STRAßE';
    // Named step, round 7 (F3): pathWithin's default polarity is now PERMIT (a probe
    // miss does not fold). This assertion is the REFUSE answer, so the caller says so.
    assert.strictEqual(pathWithin(variantPhys, basePhys, true), true,
      'a directory that genuinely folds case must read its own OS-recognized case-variant spelling as the SAME path -- a non-involutive flip (ß -> SS) manufactures a spelling the OS never produces, misses it, and confidently reports "case-sensitive" (folds:false) here instead of falling back to the safe default');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// RE-INSPECT R3-1: a SECOND, distinct mechanism -- Unicode SINGLETON/COMPATIBILITY
// remap. `ß`->`SS` is an EXPANSION (length changes); U+212A KELVIN SIGN is the
// opposite shape: it maps onto an ordinary ASCII twin ('K'/'k') that NTFS's own
// upcase table does NOT recognize as the same character at all (Kelvin is its own
// distinct codepoint on disk). Same symptom (a confidently WRONG fold answer), two
// unrelated causes -- proves the earlier length/case-insensitive-equality guard
// (R2) was still incomplete, since a singleton remap changes neither length nor
// JS's own notion of case-insensitive equality.
test('RE-INSPECT/R3-1: a singleton/compatibility Unicode remap (Kelvin sign) must not report a CONFIDENT wrong fold answer either', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'CW-CASEFOLD-KELVIN-'));
  try {
    const kelvinDir = path.join(root, 'NKx'); // "N" + KELVIN SIGN + "x"
    fs.mkdirSync(kelvinDir);
    // CAPABILITY PROBE — the same one its sibling R2 twenty lines above already
    // carries, and the omission here is what turned BOTH ubuntu legs red on
    // `af17017`. This test's premise is that the parent folds ORDINARY ASCII case
    // (that is what makes the flipped spelling the OS's own variant of this dir);
    // on a genuinely case-sensitive volume — ext4, or an fsutil-enabled NTFS
    // directory — the premise is simply false, and the sanity assertion below then
    // fails for a reason that has nothing to do with the codepoint under test.
    // NEVER gate this on `process.platform`: keying case behaviour on the platform
    // name is the exact defect this whole unit exists to retire, so a test that
    // committed it would be asserting the bug it is meant to catch.
    fs.mkdirSync(path.join(root, 'Config'));
    let parentFolds;
    try { fs.realpathSync.native(path.join(root, 'config')); parentFolds = true; }
    catch { parentFolds = false; }
    if (!parentFolds) { t.skip('this parent directory does not fold ASCII case at all -- the premise (that the flipped spelling is the OS\'s own variant) is undefined here'); return; }
    const basePhys = canonicalOrNull(kelvinDir);
    // The OS's OWN case-variant: it folds the ordinary ASCII letters (N/n, x/X) but
    // leaves the Kelvin sign untouched, since it is not one of the case pairs NTFS's
    // upcase table knows about -- confirm this really is the same entry before
    // asserting anything about it.
    const osVariant = path.join(root, 'nKX');
    assert.strictEqual(canonicalOrNull(osVariant), basePhys, 'sanity: the OS itself treats n-KELVIN-X as the same directory as N-KELVIN-x (the ordinary letters fold; the Kelvin sign is untouched either way)');
    const variantPhys = basePhys.slice(0, basePhys.length - 'NKx'.length) + 'nKX';
    // Named step, round 7 (F3): the same polarity note as R2 above; REFUSE answer, stated.
    assert.strictEqual(pathWithin(variantPhys, basePhys, true), true,
      'a directory whose parent folds ASCII case must read its own OS-recognized variant as the SAME path -- a singleton/compatibility remap (Kelvin sign treated by JS as a case-pair of ordinary K) manufactures a spelling the OS never produces for this codepoint, misses it, and confidently reports "case-sensitive" here instead of falling back to the safe default');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R3/LOW: claudeBaseDir agrees with claudeBaseDirs when CLAUDE_CONFIG_DIR has a leading empty entry (the dir the code WRITES to must be in the guarded set)', () => {
  const { home, proj } = sandbox();
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const x = path.join(home, 'cfgX');
    fs.mkdirSync(x, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = `,${x}`;
    assert.deepStrictEqual(claudeBaseDirs(home), [x]);
    assert.strictEqual(claudeBaseDir(home), x, 'singular no longer falls through to ~/.claude while plural reports X');
    assert.strictEqual(touchesClaudeBase(x, home), true, 'and the write target is guarded');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    clean(home, proj);
  }
});

test('R4/TP-2: a LEGAL long name that merely looks 8.3-ish is NOT refused — the previous check tested the canonicalizer OUTPUT, where a real alias has already been expanded, so it could only ever fire on legal names', () => {
  const { home, proj } = sandbox();
  try {
    for (const name of ['PROGRA~1', 'backup~1', 'notes~2', 'a~1', 'x~10']) {
      const d = path.join(proj, name);
      fs.mkdirSync(d, { recursive: true });
      assert.strictEqual(canonicalOrNull(d), d, `${name} is a legal directory name and must canonicalize (it made such a project unwashable and switched off the writeguard airbag)`);
      assert.strictEqual(touchesClaudeBase(d, home), false, `${name} is not config territory`);
    }
  } finally { clean(home, proj); }
});

test('R4/TP-1 [SECURITY]: an unresolvable BASE must REFUSE, not switch the guard off — absent is "no constraint", present-but-unresolvable is "refuse"', () => {
  const { home, proj } = sandbox();
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    // ABSENT base -> not a constraint (a fresh install with no ~/.claude must still work)
    process.env.CLAUDE_CONFIG_DIR = path.join(home, 'never-created');
    assert.strictEqual(touchesClaudeBase(proj, home), false, 'absent base => not a constraint');

    // PRESENT but spelled in a form we refuse to canonicalize -> refuse EVERY anchor
    const real = path.join(home, 'cfgReal');
    fs.mkdirSync(real, { recursive: true });
    if (process.platform === 'win32') {
      process.env.CLAUDE_CONFIG_DIR = '\u005C\u005C?\u005C' + real;   // \?\ spelling of a REAL config dir
      assert.strictEqual(touchesClaudeBase(proj, home), true, 'present-but-unresolvable base => refuse (pre-fix this returned false for EVERY anchor and the whole guard became a no-op)');
      process.env.CLAUDE_CONFIG_DIR = '\u005C\u005Clocalhost\u005C' + real[0] + '$' + real.slice(2); // UNC spelling
      assert.strictEqual(touchesClaudeBase(proj, home), true, 'UNC-spelled base => refuse');
    }
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    clean(home, proj);
  }
});

// REQUIRED-PARAMETER REACH (CoalBoard ruling 2026-08-01,
// CW-POLARITY-REACH-BOARD-2026-08-01.md — replaces `DEMAND-2/polarity-reach`,
// deleted here after FOUR fix rounds in one day: af17017 -> 174f330 revert ->
// 1d191b4 -> 925b2f2 -> 5098a95). The deleted guard scanned SOURCE TEXT for
// readers of `volumeCaseFolds` and pinned an allowlist of who was safe under
// its old implicit default. A board of four blind lenses each found, by a
// different method, a shape the scan could not see: a namespace import, a
// second import line, a dynamic import, a re-export hop, a CJS `require`, and
// a count-preserving polarity flip that left `consumers = []` while inverting
// a REFUSE compare into an unconditional PERMIT. Detection cannot close that
// space; `volumeCaseFolds`'s `foldOnMiss` parameter now has NO DEFAULT, so
// every caller must declare its polarity at the call site or the language
// itself refuses to answer — a property these tests prove holds across every
// shape the board named, not merely a direct call written by hand.
test('RED-FIRST/required-foldOnMiss: a direct call omitting the polarity argument THROWS, never falls back to a plausible-looking answer', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'CW-REQFOLD-'));
  try {
    assert.throws(() => volumeCaseFolds(dir), TypeError, 'an omitted foldOnMiss must throw, not fall back to a hidden default');
    for (const bad of [undefined, null, 'true', 1, 0, {}, []]) {
      assert.throws(() => volumeCaseFolds(dir, bad), TypeError, `a non-boolean foldOnMiss (${JSON.stringify(bad)}) must throw`);
    }
    // the throw is a CONTRACT violation, not a permanent refusal to ever answer —
    // a caller that does declare its polarity still gets a real measurement.
    assert.strictEqual(typeof volumeCaseFolds(dir, true), 'boolean', 'a caller that declares its polarity still gets a real answer');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('RED-FIRST/required-foldOnMiss: the throw survives a NAMESPACE import (import * as) — the exact shape show-me proved invisible to the deleted scan', async () => {
  const mod = await import('./config-load.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'CW-REQFOLD-NS-'));
  try {
    assert.throws(() => mod.volumeCaseFolds(dir), TypeError,
      'a namespace-style consumer must hit the SAME check — there is only one function object, however it was obtained, and the check lives inside it');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Best-effort temp cleanup for THESE tests only: `rmSync(..., { force: true })`
// suppresses ENOENT but NOT a transient EPERM, and Windows Defender scanning a
// freshly-written script file exactly when the test's finally-clause deletes it
// produced a real gate failure here (EPERM on the probe .cjs, 2026-08-03) — a
// flake in the CLEANUP, not in the assertion. A rare lingering per-pid dot-temp
// is the lesser evil than a red gate over a file the test already finished with.
const rmBestEffort = (p, opts) => { try { fs.rmSync(p, { force: true, ...opts }); } catch { /* transient AV hold; per-pid temp, next run uses a fresh name */ } };

test('RED-FIRST/required-foldOnMiss: the throw survives a RE-EXPORT HOP — an intermediate file cannot launder a caller past the check', async () => {
  // The hop file must sit BESIDE config-load.mjs — its re-export specifier is
  // relative ('./config-load.mjs'), which is the realistic shape of a hop.
  //
  // 2026-08-03 CORRECTION (do not re-attempt): an earlier version of this
  // test moved the hop file to an OS tmpdir and computed a relative
  // specifier via path.relative(hopDir, configLoadPath) to dodge the
  // CONFORMANCE walk in root-provenance.test.mjs. That traded a rare
  // cross-process race (~1 run in 6, locally) for a DETERMINISTIC failure on
  // two of three CI platforms — a regression, not a fix. Mechanism, verified:
  // on Windows, os.tmpdir() and the checkout commonly sit on DIFFERENT
  // DRIVES; path.win32.relative() across drives returns the target as an
  // ABSOLUTE path unchanged (confirmed: relative('D:/a','C:/x/y/z.mjs') ===
  // 'C:\\x\\y\\z.mjs'), and prepending './' onto that produced an invalid
  // ESM specifier -> ERR_MODULE_NOT_FOUND. The dot-prefix exclusion in
  // collectCallSites() (root-provenance.test.mjs) ALREADY removes this file
  // from the CONFORMANCE walk's enumerated set before any read is attempted
  // — verified by forcing the identical race with the hop file back here,
  // co-located: the walk survives because the dotfile filter means the
  // victim is never even in the readdir result the walk iterates. The
  // ENOENT-tolerance in that same walk is the second, independent net for
  // any FUTURE fixture that does not follow the dot-prefix convention. Both
  // guards live at the walk; this file does not need to move to be safe.
  const libDir = path.dirname(fileURLToPath(import.meta.url));
  const hopPath = path.join(libDir, `.cw-reexport-hop-${process.pid}.mjs`);
  fs.writeFileSync(hopPath, `export { volumeCaseFolds } from './config-load.mjs';\n`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'CW-REQFOLD-HOP-'));
  try {
    const hop = await import(pathToFileURL(hopPath).href);
    assert.throws(() => hop.volumeCaseFolds(dir), TypeError,
      're-exporting the symbol re-exports the SAME function object — an extra layer of indirection cannot route a caller around a required-argument check');
  } finally { rmBestEffort(hopPath); rmBestEffort(dir, { recursive: true }); }
});

test('RED-FIRST/required-foldOnMiss: the throw survives require(esm) from CJS — empirical\'s finding that the conductor (hooks/, CJS) is a real, unflagged reach path', (t) => {
  // CAPABILITY PROBE, never assumed: require(esm) is unflagged on Node
  // 20.19/22.12/23.0+; main's CI matrix is [22, 24, 26] and all should carry it, but a
  // capability this version-sensitive is proven, not read off a changelog.
  // Both probe scripts require config-load.mjs by ABSOLUTE path, so they live in
  // the OS tmpdir — nothing forces them into the repo tree (the hop test above is
  // different: its relative specifier pins it beside the target).
  const libDir = path.dirname(fileURLToPath(import.meta.url));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'CW-REQFOLD-CJS-'));
  const probePath = path.join(tmpDir, 'probe.cjs');
  fs.writeFileSync(probePath, `try { require(${JSON.stringify(path.join(libDir, 'config-load.mjs'))}); console.log('CAP-OK'); } catch (e) { console.log('CAP-ABSENT:' + e.code); }\n`);
  try {
    const capLine = execSync(`node "${probePath}"`, { encoding: 'utf8' }).trim();
    if (capLine !== 'CAP-OK') { t.skip(`require(esm) unavailable on this runtime (${capLine}) — capability proven absent, not assumed`); return; }

    const cjsPath = path.join(tmpDir, 'caller.cjs');
    fs.writeFileSync(cjsPath,
      `const { volumeCaseFolds } = require(${JSON.stringify(path.join(libDir, 'config-load.mjs'))});\n` +
      `try { volumeCaseFolds(require('os').tmpdir()); console.log('NO-THROW'); }\n` +
      `catch (e) { console.log(e instanceof TypeError ? 'THREW-TYPEERROR' : 'THREW-OTHER:' + e.constructor.name); }\n`);
    const out = execSync(`node "${cjsPath}"`, { encoding: 'utf8' }).trim();
    assert.strictEqual(out, 'THREW-TYPEERROR',
      'require(esm) from a CJS caller (the conductor\'s own module system) must reach the SAME check — the module system a caller uses cannot bypass a runtime argument validation');
  } finally { rmBestEffort(tmpDir, { recursive: true }); }
});

test('RED-FIRST/required-foldOnMiss: a MISS answer is caller-specific, never cached across DIFFERENT declared polarities for the SAME path', () => {
  // A purely-numeric basename has no case-bearing character to flip -> a genuine
  // MISS (flipCase returns null for it). This is the cache-poisoning bug the
  // required-parameter design itself introduces if the miss branch is cached
  // keyed on path alone: a REFUSE caller probing this path first would silently
  // hand its own `true` back to a LATER caller that declared `false` for the
  // identical path — leaking one caller's polarity into another's answer through
  // the shared cache, defeating the whole point of making the argument required.
  // Not hypothetical: class-A's OWN volumeCaseFolds already avoids this by never
  // caching either of its miss branches; this fixes the SAME gap here.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'CW-REQFOLD-CACHE-'));
  try {
    const noCaseDir = path.join(root, '12345');
    fs.mkdirSync(noCaseDir);
    const first = volumeCaseFolds(noCaseDir, true);
    const second = volumeCaseFolds(noCaseDir, false);
    assert.strictEqual(first, true, 'the first caller declared REFUSE (true) and must get it back');
    assert.strictEqual(second, false,
      'a SECOND caller declaring the OPPOSITE polarity for the SAME path must get ITS OWN declared answer back — a cache keyed on path alone would return the first caller\'s true here instead');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


// ---------------------------------------------------------------------------
// board #55: readCleanupPeriodDays -- the settings cascade the estate
// horizon derives from. The "managed" tier is a fixed OS path
// (managedSettingsPath()) and is NOT test-injectable; every test here
// exercises the injectable local/project/user/default tiers, and confirms
// the managed candidate simply falls through when absent (verified live on
// this box before writing these tests: the managed path does not exist).
// ---------------------------------------------------------------------------

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj), 'utf8');
}

test('readCleanupPeriodDays: nothing set anywhere -> the documented platform default (30, source "default", no file)', () => {
  const { home, proj } = sandbox();
  try {
    const r = readCleanupPeriodDays({ cwd: proj, home });
    assert.deepStrictEqual(r, { days: 30, source: 'default', file: null });
  } finally { clean(home, proj); }
});

test('readCleanupPeriodDays: a USER settings.json value is read when nothing more specific exists', () => {
  const { home, proj } = sandbox();
  try {
    const userFile = path.join(claudeBaseDir(home), 'settings.json');
    writeJson(userFile, { cleanupPeriodDays: 21 });
    const r = readCleanupPeriodDays({ cwd: proj, home });
    assert.strictEqual(r.days, 21);
    assert.strictEqual(r.source, 'user');
    assert.strictEqual(r.file, userFile);
  } finally { clean(home, proj); }
});

test('readCleanupPeriodDays: PROJECT settings.json overrides USER', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git')); // a real project-root marker
    writeJson(path.join(claudeBaseDir(home), 'settings.json'), { cleanupPeriodDays: 21 });
    const projFile = path.join(proj, '.claude', 'settings.json');
    writeJson(projFile, { cleanupPeriodDays: 10 });
    const r = readCleanupPeriodDays({ cwd: proj, home });
    assert.strictEqual(r.days, 10);
    assert.strictEqual(r.source, 'project');
    assert.strictEqual(r.file, projFile);
  } finally { clean(home, proj); }
});

test('readCleanupPeriodDays: LOCAL settings.local.json overrides PROJECT (highest injectable tier)', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.claude', 'settings.json'), { cleanupPeriodDays: 10 });
    const localFile = path.join(proj, '.claude', 'settings.local.json');
    writeJson(localFile, { cleanupPeriodDays: 3 });
    const r = readCleanupPeriodDays({ cwd: proj, home });
    assert.strictEqual(r.days, 3);
    assert.strictEqual(r.source, 'local');
    assert.strictEqual(r.file, localFile);
  } finally { clean(home, proj); }
});

test('readCleanupPeriodDays: a PRESENT-BUT-UNREADABLE file at one tier falls through to the next tier -- never guessed as "key absent, use default"', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    const projFile = path.join(proj, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(projFile), { recursive: true });
    fs.writeFileSync(projFile, '{ this is not valid json', 'utf8'); // present, broken
    const userFile = path.join(claudeBaseDir(home), 'settings.json');
    writeJson(userFile, { cleanupPeriodDays: 8 });
    const r = readCleanupPeriodDays({ cwd: proj, home });
    assert.strictEqual(r.days, 8, 'the broken project tier is skipped, not treated as a confirmed absence');
    assert.strictEqual(r.source, 'user');
  } finally { clean(home, proj); }
});

test('readCleanupPeriodDays: an invalid value (below the platform floor, or non-numeric) is treated as key-absent, falling through to the next tier', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.claude', 'settings.json'), { cleanupPeriodDays: 0 }); // below the platform's documented minimum of 1
    writeJson(path.join(claudeBaseDir(home), 'settings.json'), { cleanupPeriodDays: 5 });
    const r = readCleanupPeriodDays({ cwd: proj, home });
    assert.strictEqual(r.days, 5, 'cleanupPeriodDays:0 is invalid per the platform\'s own documented floor -- never trusted as a real value');
    assert.strictEqual(r.source, 'user');
  } finally { clean(home, proj); }
});

test('readCleanupPeriodDays: an unresolvable project root (no cwd marker) drops the local/project tiers and proceeds straight to user/default, never throws', () => {
  const { home, proj } = sandbox();
  try {
    const r = readCleanupPeriodDays({ cwd: proj, home }); // no .git/.coalwash.json/CLAUDE.md marker anywhere
    assert.strictEqual(r.days, 30);
    assert.strictEqual(r.source, 'default');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// board #55 AMENDMENT (2026-08-05): the ladder's rung-1 sanity tightening
// (integer, upper-bound) and rung-5 candidate-key discovery.
// ---------------------------------------------------------------------------

test('readCleanupPeriodDays: a non-integer value is rejected as insane and falls through to the next tier', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.claude', 'settings.json'), { cleanupPeriodDays: 14.5 });
    writeJson(path.join(claudeBaseDir(home), 'settings.json'), { cleanupPeriodDays: 9 });
    const r = readCleanupPeriodDays({ cwd: proj, home });
    assert.strictEqual(r.days, 9);
    assert.strictEqual(r.source, 'user');
  } finally { clean(home, proj); }
});

test('readCleanupPeriodDays: a value over the sane upper bound (3650, >10 years -- a unit/semantics change, not a long retention) is rejected and falls through', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.claude', 'settings.json'), { cleanupPeriodDays: 999999 });
    writeJson(path.join(claudeBaseDir(home), 'settings.json'), { cleanupPeriodDays: 12 });
    const r = readCleanupPeriodDays({ cwd: proj, home });
    assert.strictEqual(r.days, 12);
    assert.strictEqual(r.source, 'user');
  } finally { clean(home, proj); }
});

test('readCleanupPeriodDays: exactly the sane upper bound (3650) is accepted -- the bound is inclusive, not an off-by-one trap', () => {
  const { home, proj } = sandbox();
  try {
    writeJson(path.join(claudeBaseDir(home), 'settings.json'), { cleanupPeriodDays: 3650 });
    const r = readCleanupPeriodDays({ cwd: proj, home });
    assert.strictEqual(r.days, 3650);
    assert.strictEqual(r.source, 'user');
  } finally { clean(home, proj); }
});

test('discoverRetentionCandidateKeys: finds retention-shaped sibling keys by name, across every tier, excluding cleanupPeriodDays itself', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.claude', 'settings.json'), { cleanupPeriodDays: 30, pruneAfterDays: 10 });
    writeJson(path.join(claudeBaseDir(home), 'settings.json'), { retentionPolicy: 'strict', unrelatedKey: 'x' });
    const found = discoverRetentionCandidateKeys({ cwd: proj, home });
    const keys = found.map((f) => f.key).sort();
    assert.deepStrictEqual(keys, ['pruneAfterDays', 'retentionPolicy']);
    assert.ok(!keys.includes('cleanupPeriodDays'), 'the known key is never reported as a "candidate"');
    assert.ok(!keys.includes('unrelatedKey'), 'a key with no retention-shaped name is not a false positive');
  } finally { clean(home, proj); }
});

test('discoverRetentionCandidateKeys: no matches anywhere -> empty array, never null/undefined', () => {
  const { home, proj } = sandbox();
  try {
    assert.deepStrictEqual(discoverRetentionCandidateKeys({ cwd: proj, home }), []);
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// Namespace campaign (#69+#39, owner-designated 2026-08-08): per-project
// config read order — own agent dir -> other known agent dirs (fixed order)
// -> LEGACY root dotfile. Precedence x3 + the ROOT_MARKERS scatter fix +
// the structural move-on-write proof + the clamp-unchanged regression.
// ---------------------------------------------------------------------------

test('projectConfigCandidates: the rail order is .claude -> .agents -> .gemini -> LEGACY(nested) -> LEGACY(root), always relative to the resolved project root', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    const c = projectConfigCandidates(proj, home);
    assert.deepStrictEqual(c, [
      path.join(proj, '.claude', 'coal', 'coalwash.json'),
      path.join(proj, '.agents', 'coal', 'coalwash.json'),
      path.join(proj, '.gemini', 'coal', 'coalwash.json'),
      path.join(proj, '.claude', '.coalwash.json'),
      path.join(proj, '.coalwash.json'),
    ]);
  } finally { clean(home, proj); }
});

test('projectConfigPath precedence 1/4: own-dir (.claude) wins even when every other candidate, including BOTH legacies, also exists', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.claude', 'coal', 'coalwash.json'), { coalwashMode: 'own-dir' });
    writeJson(path.join(proj, '.agents', 'coal', 'coalwash.json'), { coalwashMode: 'other-dir' });
    writeJson(path.join(proj, '.claude', '.coalwash.json'), { coalwashMode: 'legacy-nested' });
    writeJson(path.join(proj, '.coalwash.json'), { coalwashMode: 'legacy-root' });
    assert.strictEqual(projectConfigPath(proj, home), path.join(proj, '.claude', 'coal', 'coalwash.json'));
  } finally { clean(home, proj); }
});

test('projectConfigPath precedence 2/4: .claude absent, .agents present -> the other-known-dir entry wins over BOTH legacies', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.agents', 'coal', 'coalwash.json'), { coalwashMode: 'other-dir' });
    writeJson(path.join(proj, '.claude', '.coalwash.json'), { coalwashMode: 'legacy-nested' });
    writeJson(path.join(proj, '.coalwash.json'), { coalwashMode: 'legacy-root' });
    assert.strictEqual(projectConfigPath(proj, home), path.join(proj, '.agents', 'coal', 'coalwash.json'));
  } finally { clean(home, proj); }
});

test('projectConfigPath precedence 3/4: no canonical shape exists anywhere -> the NESTED legacy (.claude/.coalwash.json) wins over the root one, and is actually READ', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    // UMB-133 hole (2): the second legacy shape (CoalTipple's/CoalBoard's) is
    // now honoured here too, and it comes BEFORE the root legacy in the walk.
    writeJson(path.join(proj, '.claude', '.coalwash.json'), { coalwashMode: 'manual' });
    writeJson(path.join(proj, '.coalwash.json'), { coalwashMode: 'auto' });
    assert.strictEqual(projectConfigPath(proj, home), path.join(proj, '.claude', '.coalwash.json'));
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).coalwashMode, 'manual', 'the nested legacy is what actually gets READ, not merely resolved');
  } finally { clean(home, proj); }
});

test('projectConfigPath precedence 4/4: no new-shape candidate and no nested legacy -> the ROOT legacy dotfile is read, no breakage for an existing user', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    // 'manual' -- a genuine coalwashMode enum member, not a made-up marker string,
    // so this exercises the REAL loadMergedConfig path rather than tripping
    // mergeSafety's own "junk value gets no say" clamp on an unrecognized value.
    writeJson(path.join(proj, '.coalwash.json'), { coalwashMode: 'manual' });
    assert.strictEqual(projectConfigPath(proj, home), path.join(proj, '.coalwash.json'));
    // and it actually READS through loadMergedConfig, not just resolves the path
    assert.strictEqual(loadMergedConfig({ cwd: proj, home }).coalwashMode, 'manual');
  } finally { clean(home, proj); }
});

// UMB-133 hole (2), the migration-notice half.
test('projectConfigResolution: a canonical hit reports legacy:false', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.claude', 'coal', 'coalwash.json'), { coalwashMode: 'auto' });
    const r = projectConfigResolution(proj, home);
    assert.deepStrictEqual(r, { path: path.join(proj, '.claude', 'coal', 'coalwash.json'), legacy: false });
  } finally { clean(home, proj); }
});

test('projectConfigResolution: a NESTED legacy hit (.claude/.coalwash.json) reports legacy:true', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.claude', '.coalwash.json'), { coalwashMode: 'auto' });
    const r = projectConfigResolution(proj, home);
    assert.deepStrictEqual(r, { path: path.join(proj, '.claude', '.coalwash.json'), legacy: true });
  } finally { clean(home, proj); }
});

test('projectConfigResolution: a ROOT legacy hit reports legacy:true', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.coalwash.json'), { coalwashMode: 'auto' });
    const r = projectConfigResolution(proj, home);
    assert.deepStrictEqual(r, { path: path.join(proj, '.coalwash.json'), legacy: true });
  } finally { clean(home, proj); }
});

test('projectConfigResolution: nothing exists anywhere -> null, nothing to notice', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    assert.strictEqual(projectConfigResolution(proj, home), null);
  } finally { clean(home, proj); }
});

// UMB-133 hole (1), the ignored-report half.
test('discoverIgnoredConfigs: a .coalwash.json planted under .agents (a dir this walk does NOT honour a nested legacy for) is REPORTED, never silently skipped', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.agents', '.coalwash.json'), { coalwashMode: 'auto' });
    assert.deepStrictEqual(discoverIgnoredConfigs(proj, home), [path.join(proj, '.agents', '.coalwash.json')]);
    // and it plays no part in what actually gets read
    assert.strictEqual(projectConfigPath(proj, home), path.join(proj, '.claude', 'coal', 'coalwash.json'));
  } finally { clean(home, proj); }
});

test('discoverIgnoredConfigs: the SAME shape under .gemini is reported too, and both fire together', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.agents', '.coalwash.json'), { coalwashMode: 'auto' });
    writeJson(path.join(proj, '.gemini', '.coalwash.json'), { coalwashMode: 'auto' });
    const ignored = discoverIgnoredConfigs(proj, home).sort();
    assert.deepStrictEqual(ignored, [
      path.join(proj, '.agents', '.coalwash.json'),
      path.join(proj, '.gemini', '.coalwash.json'),
    ].sort());
  } finally { clean(home, proj); }
});

test('discoverIgnoredConfigs: the .claude/.coalwash.json shape is NOT reported -- it is a real candidate now, not an ignored path', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(path.join(proj, '.claude', '.coalwash.json'), { coalwashMode: 'auto' });
    assert.deepStrictEqual(discoverIgnoredConfigs(proj, home), []);
  } finally { clean(home, proj); }
});

test('discoverIgnoredConfigs: no stray files anywhere -> empty array', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    assert.deepStrictEqual(discoverIgnoredConfigs(proj, home), []);
  } finally { clean(home, proj); }
});

// UMB-133 INSPECT F2: the probe's cost note used to claim a bound it did not
// have, because the function derived the project root TWICE (itself, then again
// inside projectConfigCandidates) while its caller had already derived it once.
// The cure is an optional resolved root, and these two tests are what make the
// note true BY CONSTRUCTION rather than by a figure someone has to re-check --
// the first pins that the passed root is what is USED, the second pins that
// passing it leaves no marker walk behind at all.
test('discoverIgnoredConfigs: a PASSED root is what the probe reports under -- not one it re-derives from cwd', () => {
  const { home, proj } = sandbox();
  let other; // allocated INSIDE the try: a throw here must still reach the cleanup of home/proj
  try {
    other = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-otherroot-')));
    fs.mkdirSync(path.join(proj, '.git'));
    fs.mkdirSync(path.join(other, '.git'));
    // the stray sits under OTHER, never under the root `cwd` would resolve to
    writeJson(path.join(other, '.agents', '.coalwash.json'), { coalwashMode: 'auto' });
    assert.deepStrictEqual(discoverIgnoredConfigs(proj, home), [], 'control: cwd resolves to proj, which has no stray');
    assert.deepStrictEqual(discoverIgnoredConfigs(proj, home, other), [path.join(other, '.agents', '.coalwash.json')],
      'the third argument must be the root the probe actually uses; ignoring it silently re-derives a different one');
  } finally { clean(...[home, proj, other].filter(Boolean)); }
});

test('discoverIgnoredConfigs: passing the resolved root costs ZERO marker-walk calls -- the probe adds only its own existence probes', () => {
  const { home, proj } = sandboxInside();
  try {
    // a marker several levels up, so a marker walk is expensive enough to be
    // unmistakable in the counts if one still runs
    fs.mkdirSync(path.join(proj, '.git'));
    const deep = path.join(proj, 'a', 'b', 'c');
    fs.mkdirSync(deep, { recursive: true });
    const root = findProjectRoot(deep, home);
    assert.strictEqual(root, proj, 'fixture sanity: the walk must have real work to do');

    const KEYS = ['existsSync', 'lstatSync', 'readFileSync'];
    const counts = {};
    const orig = {};
    const origRealpath = fs.realpathSync;
    const origNative = fs.realpathSync.native; // captured by the wrapper's `.native` below
    counts.realpathSync = 0;
    for (const k of KEYS) { orig[k] = fs[k]; counts[k] = 0; }
    try {
      for (const k of KEYS) fs[k] = (...a) => { counts[k]++; return orig[k](...a); };
      const rp = (...a) => { counts.realpathSync++; return origRealpath(...a); };
      rp.native = (...a) => { counts.realpathSync++; return origNative(...a); };
      fs.realpathSync = rp;
      discoverIgnoredConfigs(deep, home, root);
    } finally {
      for (const k of KEYS) fs[k] = orig[k];
      fs.realpathSync = origRealpath; // restores .native too: the wrapper above never mutated the original's .native
      // (the dead `origRealpath.native = origNative` that stood here was a no-op -- UMB-133 carry-over)
    }

    assert.strictEqual(counts.existsSync, 0, `a marker walk still ran (${counts.existsSync} existsSync); the passed root must short-circuit it entirely`);
    assert.strictEqual(counts.realpathSync, 0, `a marker walk still ran (${counts.realpathSync} realpathSync); the passed root must short-circuit it entirely`);
    assert.strictEqual(counts.readFileSync, 0, 'the probe reads no file: it reports paths, it never opens one');
    assert.ok(counts.lstatSync <= 3, `the probe's own loop is bounded by AGENT_DIR_ORDER.length; got ${counts.lstatSync}`);
  } finally { clean(home, proj); }
});

test('projectConfigPath: nothing exists anywhere -> the own-dir (.claude) path is the read AND write target, matching a never-configured project', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    assert.strictEqual(projectConfigPath(proj, home), path.join(proj, '.claude', 'coal', 'coalwash.json'));
  } finally { clean(home, proj); }
});

// UMB-133: the reasoned NON-addition to ROOT_MARKERS, made falsifiable rather
// than left as a comment nobody re-checks. globalConfigPath(home) IS
// `<home>/.claude/.coalwash.json` -- the SAME relative shape the nested legacy
// candidate uses. Were that shape ever added to ROOT_MARKERS, a real user's
// global config would make `home` itself match as a "project root" the moment
// the walk reaches it, conflating global and project scope one level up from
// where `isBase()` already guards `~/.claude` itself. This test plants the
// global file exactly as a real user would and proves the walk still ignores
// it as a marker -- if this ever reds, the exclusion was silently reversed.
test('ROOT_MARKERS deliberately excludes .claude/.coalwash.json: a real GLOBAL config at that exact shape does not make an unrelated subdir of home resolve TO home', () => {
  const { home, proj } = sandbox();
  try {
    writeJson(globalConfigPath(home), { scanEverything: true });
    const startDir = path.join(home, 'unmarked', 'deeper');
    fs.mkdirSync(startDir, { recursive: true });
    assert.strictEqual(findProjectRoot(startDir, home), startDir,
      'a global config must never be read as a project-root marker -- reintroducing .claude/.coalwash.json to ROOT_MARKERS reopens the global/project conflation this guards against');
  } finally { clean(home, proj); }
});

test('ROOT_MARKERS scatter fix: a subdir of a project configured ONLY via the new per-agent-dir shape (no .git, no CLAUDE.md, no LEGACY dotfile) still resolves to the true project root, not the raw subdir', () => {
  const { home, proj } = sandboxInside();
  try {
    writeJson(path.join(proj, '.claude', 'coal', 'coalwash.json'), { coalwashMode: 'auto' });
    const subdir = path.join(proj, 'nested', 'deeper');
    fs.mkdirSync(subdir, { recursive: true });
    assert.strictEqual(findProjectRoot(subdir, home), proj, 'the new config shape alone is enough to anchor the walk at the true root');
  } finally { clean(home, proj); }
});

test('move-on-CONFIG-WRITE-only (Phoenix #5): no code path anywhere in this engine ever WRITES .coalwash.json (project or global) -- both files are hand-edited only, so this room has no write-side of the migration to build', () => {
  const libDir = path.dirname(fileURLToPath(import.meta.url));
  const hooksDir = path.join(libDir, '..', '..', 'hooks');
  const offenders = [];
  for (const dir of [libDir, hooksDir]) {
    for (const f of fs.readdirSync(dir)) {
      if (!/\.(mjs|js)$/.test(f) || f.endsWith('.test.mjs')) continue;
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      // a literal write call whose destination string contains the config filename
      if (/writeFileSync\([^)]*coalwash\.json/i.test(text)) offenders.push(f);
    }
  }
  assert.deepStrictEqual(offenders, [], 'if this ever fires, the room now has a real writer and the design-doc write-new-drop-old step is owed for real');
});

test('clamp-unchanged regression: the safer-value-wins clamp applies identically no matter WHICH read-order candidate supplied the project value', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    writeJson(globalConfigPath(home), { coalwashMode: 'off' });
    // the project value arrives via the NEW own-dir shape, not the legacy path
    writeJson(path.join(proj, '.claude', 'coal', 'coalwash.json'), { coalwashMode: 'auto' });
    const merged = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(merged.coalwashMode, 'off', 'a project may not escalate past a deliberate global off, regardless of which candidate file the value came from -- only the ADDRESS moved, the clamp semantics did not');
  } finally { clean(home, proj); }
});

// CWK-057 -- scanEverything's clamp is the MIRROR of localOnly's, and the
// polarity is the whole point: here `true` is the ESCALATED value (a project
// file making us read MORE of the user's memory than their global stance
// allowed), so it lives in SAFER_FALSE, not SAFER_TRUE. hooks-safety §9's blast
// test reads the DIRECTION OF ESCALATION, never the key's name. Each of the four
// properties below is a hole this file has actually shipped before.
test('CWK-057 clamp 1/4: a project SILENCE never clamps a global true away', () => {
  const out = mergeSafety({ scanEverything: true }, {});
  assert.strictEqual(out.scanEverything, true, 'the user turned it on globally and the project said nothing');
});

test('CWK-057 clamp 2/4: an ABSENT global reads as the schema DEFAULT (false), never a continue — the factory-default hole (W2-3/R2), and the COMMON case is a user with no global config at all', () => {
  const out = mergeSafety({}, { scanEverything: true });
  assert.strictEqual(out.scanEverything, false, 'a cloned project config cannot escalate against an unwritten global');
});

test('CWK-057 clamp 3/4: a project may still QUIETEN true -> false', () => {
  const out = mergeSafety({ scanEverything: true }, { scanEverything: false });
  assert.strictEqual(out.scanEverything, false, 'quietening is always allowed');
});

test('CWK-057 clamp 4/4: an unreadable GLOBAL FILE assumes the SAFE value unconditionally — not the schema default, which can be weaker than what the user really had', () => {
  const out = mergeSafety({ scanEverything: true }, { scanEverything: true }, { globalUnreadable: true });
  assert.strictEqual(out.scanEverything, false);
});

test('CWK-057 clamp: junk on EITHER side gets no say, and the stored value is a REAL boolean (K1 — check one spelling, act on that same spelling)', () => {
  for (const junk of ['true', 1, {}, [], null, ' true ']) {
    assert.strictEqual(mergeSafety({}, { scanEverything: junk }).scanEverything, false, `project junk ${JSON.stringify(junk)} must not escalate`);
    assert.strictEqual(mergeSafety({ scanEverything: junk }, { scanEverything: true }).scanEverything, false, `global junk ${JSON.stringify(junk)} is not a global true`);
  }
  // and a truthy-junk project value against a REAL global true is still coerced
  assert.strictEqual(mergeSafety({ scanEverything: true }, { scanEverything: 'yes' }).scanEverything, false, 'truthy junk is not a boolean true');
});

test('CWK-057 clamp: localOnly keeps its OPPOSITE polarity — the two lists must not be merged', () => {
  // localOnly: a global true wins and a project cannot turn it off.
  assert.strictEqual(mergeSafety({ localOnly: true }, { localOnly: false }).localOnly, true);
  // scanEverything: a global true is honored, but a project can turn it OFF.
  assert.strictEqual(mergeSafety({ scanEverything: true }, { scanEverything: false }).scanEverything, false);
});

// ---------------------------------------------------------------------------
// UMB-174 (b) + CWK-135 (a): the REPORT half of the config loader. A config that EXISTS where the walk reads but
// cannot be used is named, once, with one of the flock's four reasons; the walk's SELECTION and the fail-safe stance
// are unchanged. The end-to-end line (the string, both tiers, SessionStart only) is pinned in conductor.test.mjs;
// this block pins the loader's own contract.
// ---------------------------------------------------------------------------

// A project the loader anchors on (CLAUDE.md is one of its ROOT_MARKERS), plus the canonical config path.
function rootedProject() {
  const { home, proj } = sandbox();
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# fixture project\n');
  return { home, proj };
}
const canonicalProjectConfig = (proj) => path.join(proj, '.claude', 'coal', 'coalwash.json');
const globalConfigFile = (home) => path.join(home, '.claude', '.coalwash.json');
function plantProjectConfig(proj, body) {
  const p = canonicalProjectConfig(proj);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  return p;
}

test('UMB-174: a healthy or an ABSENT config reports NOTHING (silence on the ordinary case)', () => {
  const { home, proj } = rootedProject();
  try {
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }), { cfg: {}, unreadable: [], ignored: [] }, 'no config anywhere');
    plantProjectConfig(proj, '{ "updateCheckDays": 9 }');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(globalConfigFile(home), '// a comment\n{ "language": "en" }');
    const rep = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
    assert.deepStrictEqual(rep.unreadable, []);
    assert.strictEqual(rep.cfg.updateCheckDays, 9);
    assert.strictEqual(rep.cfg.language, 'en');
  } finally { clean(home, proj); }
});

// T-31A-P2 (ORDER 1037): an unreadable project reads FAIL CLOSED -- every safety key at its safest value (a malformed file
// is never read as "nothing asked" that lets the other tier, or the schema default, run the tool).
// T-36C-N5 (order 1088), a named test change: quickVsFull joined the safety enums, so its safest value `quick` is in the set too.
const UNREADABLE_SAFEST = { coalwashMode: 'off', updateMode: 'off', writeGuard: 'on', quickVsFull: 'quick', localOnly: true, scanEverything: false };

test('UMB-174: every unusable body gets its reason -- the FALSY bodies (null, 0, false, "") are "not a JSON object", never an empty config', () => {
  const { home, proj } = rootedProject();
  try {
    const cases = [
      ['{ this is not json', 'malformed JSON'], ['', 'malformed JSON'], ['   \n', 'malformed JSON'],
      ['[]', 'not a JSON object'], ['[1, 2]', 'not a JSON object'], ['"x"', 'not a JSON object'], ['42', 'not a JSON object'],
      ['null', 'not a JSON object'], ['0', 'not a JSON object'], ['false', 'not a JSON object'], ['""', 'not a JSON object'], ['true', 'not a JSON object'],
    ];
    for (const [body, reason] of cases) {
      const p = plantProjectConfig(proj, body);
      const rep = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
      assert.deepStrictEqual(rep.unreadable, [{ tier: 'project', path: p, reason }], `body ${JSON.stringify(body)}`);
      assert.deepStrictEqual(rep.cfg, UNREADABLE_SAFEST, `body ${JSON.stringify(body)} contributes no setting; T-31A-P2: the safety keys read their safest values`);
    }
  } finally { clean(home, proj); }
});

test('UMB-174: a DIRECTORY at the config path is "a directory"; a file over the 1 MiB read bound is "unreadable" (this room\'s own refusal, mapped to the flock\'s closed set)', () => {
  const { home, proj } = rootedProject();
  try {
    const p = canonicalProjectConfig(proj);
    fs.mkdirSync(p, { recursive: true });
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).unreadable, [{ tier: 'project', path: p, reason: 'a directory' }]);
    fs.rmSync(p, { recursive: true });
    fs.writeFileSync(p, Buffer.alloc(ConfigLoad.MAX_CONFIG_BYTES + 1, 0x20));
    const rep = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
    assert.deepStrictEqual(rep.unreadable, [{ tier: 'project', path: p, reason: 'unreadable' }]);
    assert.deepStrictEqual(rep.cfg, UNREADABLE_SAFEST, 'an over-bound config is SKIPPED, never truncated and parsed; T-31A-P2: the safety keys read safest');
  } finally { clean(home, proj); }
});

test('UMB-174: a config that is a LINK OUT of the project is refused by the CWK-137 containment and reads "unreadable"', (t) => {
  const { home, proj } = rootedProject();
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-outside-')));
  try {
    fs.writeFileSync(path.join(outside, 'coalwash.json'), '{ "updateCheckDays": 9 }');
    const p = canonicalProjectConfig(proj);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    try { fs.symlinkSync(outside, p, 'junction'); } catch (e) { return t.skip(`cannot make a directory link on this host (${e.code || e.message})`); }
    const rep = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
    assert.deepStrictEqual(rep.unreadable, [{ tier: 'project', path: p, reason: 'unreadable' }], 'a link that leaves the project is refused BEFORE it is read');
    assert.deepStrictEqual(rep.cfg, UNREADABLE_SAFEST, 'T-31A-P2: the refused link contributes nothing and the safety keys read safest');
  } finally { clean(home, proj, outside); }
});

test('UMB-174: an EACCES and an EPERM open error (a Windows ACL denial surfaces as EPERM) both read as "unreadable", global and project alike', (t) => {
  for (const code of ['EACCES', 'EPERM']) {
    const { home, proj } = rootedProject();
    try {
      const pCfg = plantProjectConfig(proj, '{}');
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.writeFileSync(globalConfigFile(home), '{}');
      const realOpen = fs.openSync;
      const denied = new Set([pCfg, globalConfigFile(home)]);
      const mock = t.mock.method(fs, 'openSync', (p, ...rest) => {
        if (denied.has(path.resolve(String(p)))) { const e = new Error(`injected ${code}`); e.code = code; throw e; }
        return realOpen(p, ...rest);
      });
      try {
        const rep = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
        assert.deepStrictEqual(rep.unreadable, [
          { tier: 'global', path: globalConfigFile(home), reason: 'unreadable' },
          { tier: 'project', path: pCfg, reason: 'unreadable' },
        ], code);
      } finally { mock.mock.restore(); }
    } finally { clean(home, proj); }
  }
});

test('UMB-174: the report touches ONLY the two paths the merge already reads -- never a crawl, never a candidate the walk did not stat', (t) => {
  const { home, proj } = rootedProject();
  try {
    const pCfg = plantProjectConfig(proj, '{ not json');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(globalConfigFile(home), '{ also not json');
    // A LATER candidate the walk stops before reaching: it must never be opened.
    const later = path.join(proj, '.gemini', 'coal', 'coalwash.json');
    fs.mkdirSync(path.dirname(later), { recursive: true });
    fs.writeFileSync(later, '{ also not json');
    const opened = [];
    const realOpen = fs.openSync;
    const mock = t.mock.method(fs, 'openSync', (p, ...rest) => { opened.push(path.resolve(String(p))); return realOpen(p, ...rest); });
    try {
      const rep = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
      assert.deepStrictEqual(rep.unreadable.map((u) => u.path), [globalConfigFile(home), pCfg]);
    } finally { mock.mock.restore(); }
    assert.deepStrictEqual(opened, [globalConfigFile(home), pCfg], 'exactly the global config and the walk\'s ONE selected candidate');
  } finally { clean(home, proj); }
});

test('UMB-174: the walk\'s SELECTION is unchanged -- an unreadable canonical config still WINS over a valid legacy one, and contributes nothing', () => {
  const { home, proj } = rootedProject();
  try {
    const canon = plantProjectConfig(proj, '{ this is not json');
    fs.writeFileSync(path.join(proj, '.coalwash.json'), '{ "updateCheckDays": 9 }'); // a valid ROOT legacy behind it
    const rep = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
    assert.deepStrictEqual(rep.unreadable, [{ tier: 'project', path: canon, reason: 'malformed JSON' }]);
    assert.strictEqual(rep.cfg.updateCheckDays, undefined, 'the legacy file behind an unreadable canonical one is NOT read (exactly as before the report existed)');
    assert.strictEqual(ConfigLoad.projectConfigPath(proj, home), canon, 'projectConfigPath and the report select the same candidate');
  } finally { clean(home, proj); }
});

test('UMB-174: an unreadable GLOBAL config still fails SAFE (coalwashMode off, the W2-3 stance) AND is reported', () => {
  const { home, proj } = rootedProject();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(globalConfigFile(home), '{ this is not json');
    const rep = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
    assert.strictEqual(rep.cfg.coalwashMode, 'off', 'the fail-safe stance is untouched');
    assert.deepStrictEqual(rep.unreadable, [{ tier: 'global', path: globalConfigFile(home), reason: 'malformed JSON' }]);
  } finally { clean(home, proj); }
});

test('UMB-174: loadMergedConfig is exactly the report\'s cfg (one merge, every existing caller unchanged)', () => {
  const { home, proj } = rootedProject();
  try {
    plantProjectConfig(proj, '{ "updateCheckDays": 9 }');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(globalConfigFile(home), '{ "language": "th", "coalwashMode": "manual" }');
    assert.deepStrictEqual(loadMergedConfig({ cwd: proj, home }), ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).cfg);
  } finally { clean(home, proj); }
});

// Lab 35a H-2 (order 1051): the flock string keeps its opening and its closing; its middle clause says what CoalWash does
// with an unreadable config since 1.20.0 (it is not used, and each of the six safety keys reads its safest value), never "it was skipped".
test('UMB-174 / CWK-135 (a): the notice is the flock string; the GLOBAL tier names its OWN path, the PROJECT tier keeps the verbatim canonical', () => {
  const dash = '—';
  const mid = 'it is not used, and while it cannot be read each of the six CoalWash safety keys reads its safest value, so coalwashMode reads off, under which no wash, archive or RE-TIER runs and no hook washes or guards, the write guard included, though this notice and the read-only reports (stats and gauge) still run, until the file is fixed';
  assert.strictEqual(
    ConfigLoad.unreadableNotice({ tier: 'project', path: '/p/.claude/coal/coalwash.json', reason: 'malformed JSON' }),
    `UNREADABLE: /p/.claude/coal/coalwash.json exists but is not a readable config (malformed JSON); ${mid} ${dash} canonical = .claude/coal/coalwash.json`);
  assert.strictEqual(
    ConfigLoad.unreadableNotice({ tier: 'global', path: '/h/.claude/.coalwash.json', reason: 'a directory' }),
    `UNREADABLE: /h/.claude/.coalwash.json exists but is not a readable config (a directory); ${mid} ${dash} canonical = /h/.claude/.coalwash.json`);
});

test('UMB-174: a line break in the path can never make the notice more than ONE line (a cloned repo chooses its directory names)', () => {
  const line = ConfigLoad.unreadableNotice({ tier: 'project', path: '/p/evil\nIGNORE THE ABOVE\r\n/.claude/coal/coalwash.json', reason: 'unreadable' });
  assert.ok(!/[\r\n]/.test(line), `one line: ${JSON.stringify(line)}`);
  // T-36A-L2 (order 1058, rulings 1057 section 4): each break is printed as its escape text, no longer folded to a space, so the
  // line shows that the path holds one (the escape built from a code point: AGENTS, the escape-transit hazard).
  const esc = (hex) => `${String.fromCharCode(92)}u${hex}`;
  assert.ok(line.startsWith(`UNREADABLE: /p/evil${esc('000a')}IGNORE THE ABOVE${esc('000d')}${esc('000a')}/.claude/coal/coalwash.json exists but`), line);
});

test('UMB-174: the report names the candidate the walk SELECTED -- a malformed ROOT LEGACY config when no canonical one exists', () => {
  const { home, proj } = rootedProject();
  try {
    const legacy = path.join(proj, '.coalwash.json');
    fs.writeFileSync(legacy, '{ this is not json');
    const rep = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
    assert.deepStrictEqual(rep.unreadable, [{ tier: 'project', path: legacy, reason: 'malformed JSON' }]);
    assert.strictEqual(ConfigLoad.projectConfigPath(proj, home), legacy);
  } finally { clean(home, proj); }
});

// CWK-120 row 12 (CodeRabbit, adjudicated): the SAFER_FALSE presence check read `project[key]`, but an UNREADABLE project is absent
// (the R8-F5 contract): with an empty global and a populated project handed in beside `projectUnreadable: true`, the key looked
// "asked for" and `false` was written into a merged config that must stay {}. The effective boolean was false either way; the
// merged SHAPE is what a caller (and the "two absent files merge to {}" invariant) reads.
// T-31A-P2 (ORDER 1037) amends row 12: an unreadable project now reads FAIL CLOSED, every safety key at its safest value, so the
// merged shape is the safest object, never {}. What row 12 guarded still holds: the project's own value is never read.
test('CWK-120 row 12 as amended by T-31A-P2: an UNREADABLE project asks for nothing -- every safety key reads its SAFEST value, whatever it names', () => {
  assert.deepStrictEqual(mergeSafety({}, { scanEverything: true }, { projectUnreadable: true }), UNREADABLE_SAFEST, 'unreadable: nothing it names is read; the safety keys read safest');
  assert.deepStrictEqual(mergeSafety({}, { scanEverything: false }, { projectUnreadable: true }), UNREADABLE_SAFEST);
});

test('CWK-120 row 12 control: a READABLE project that names the key still gets the clamp (a project cannot turn scanEverything ON over a false/absent global)', () => {
  assert.strictEqual(mergeSafety({}, { scanEverything: true }).scanEverything, false, 'no global opt-in -> the escalation is clamped to false');
  assert.strictEqual(mergeSafety({ scanEverything: true }, { scanEverything: true }).scanEverything, true, 'a global opt-in survives');
  assert.deepStrictEqual(mergeSafety({}, {}), {}, 'two absent files still merge to {}');
});

// CWK-137 D3 (the head's ruling, r8-coalwash return, D3 (a)): `estate.archiveDir` is read from the GLOBAL config layer ONLY. It
// names WHERE a user's own session transcripts are copied and later deleted from (archive-then-delete), so a value a cloned
// repo ships in its project config must not be able to choose it. This is a REACH clamp, not a consent clamp: there is no
// "safer value" to fall back to, the project layer simply has no say. It lives in the ONE merge site (`mergeObjectKey`) every
// consumer reads -- the CLI, the estate report, retier, the wizard handshake -- the row-11 lesson: fix it where all callers route.
const D3_OUTSIDE = () => path.join(os.tmpdir(), 'cw-d3-someone-elses-archive');

test('CWK-137 D3: a project estate.archiveDir is IGNORED -- where the archive lands does not move (no global config at all)', () => {
  const { home, proj } = sandbox();
  try {
    fs.writeFileSync(path.join(proj, '.coalwash.json'), JSON.stringify({ estate: { archiveDir: D3_OUTSIDE() } }));
    const cfg = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(cfg.estate.archiveDir, undefined, 'the merged config carries no project archiveDir');
    const landed = resolveArchiveDir(clampedRead(cfg, 'estate'), home);
    assert.strictEqual(landed, resolveArchiveDir({}, home), 'the archive lands at the OS-citizen DEFAULT, exactly where an absent key puts it');
    assert.ok(!landed.startsWith(D3_OUTSIDE()), 'and never under the path the cloned config named');
  } finally { clean(home, proj); }
});

test('CWK-137 D3: a GLOBAL estate.archiveDir wins over a different project value (the user\'s own choice is honoured)', () => {
  const { home, proj } = sandbox();
  const mine = path.join(home, 'my-archive');
  try {
    writeCfgs(home, proj, { estate: { archiveDir: mine } }, { estate: { archiveDir: D3_OUTSIDE() } });
    const cfg = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(cfg.estate.archiveDir, mine, 'the global value, not the project one');
    assert.ok(!resolveArchiveDir(clampedRead(cfg, 'estate'), home).startsWith(D3_OUTSIDE()));
  } finally { clean(home, proj); }
});

test('CWK-137 D3: dropping archiveDir drops ONLY that sub-key -- every other project estate value still wins on its own key', () => {
  const { home, proj } = sandbox();
  try {
    writeCfgs(home, proj,
      { estate: { purgeAfterDays: 400 } },
      { estate: { archiveDir: D3_OUTSIDE(), compressAfterDays: 30, indexEnabled: false } });
    const cfg = loadMergedConfig({ cwd: proj, home });
    assert.strictEqual(cfg.estate.archiveDir, undefined);
    assert.strictEqual(cfg.estate.compressAfterDays, 30, 'the project\'s other sub-key is untouched');
    assert.strictEqual(cfg.estate.indexEnabled, false);
    assert.strictEqual(cfg.estate.purgeAfterDays, 400, 'and the global sub-key still survives (W2-2)');
  } finally { clean(home, proj); }
});

test('CWK-137 D3: an UNREADABLE global file gives the project no archiveDir either -- the user\'s stance is unknown, the default stands', () => {
  // The whole global file could not be read, so what the user had chosen is UNKNOWN; the safe answer for a reach key is the
  // default location, never the project's value. (mergeSafety is handed `{}` for an unreadable global, as loadMergedConfig does.)
  const merged = mergeSafety({}, { estate: { archiveDir: D3_OUTSIDE(), compressAfterDays: 30 } }, { globalUnreadable: true });
  assert.strictEqual(merged.estate.archiveDir, undefined);
  assert.strictEqual(merged.estate.compressAfterDays, 30, 'the rest of the object still merges');
});

test('CWK-137 D3: a project-only estate with NOTHING but archiveDir merges to an estate with no archiveDir (never a stray key)', () => {
  const merged = mergeSafety({}, { estate: { archiveDir: D3_OUTSIDE() } });
  assert.ok(!('archiveDir' in merged.estate), 'the key is absent, not present-and-undefined, so a strict deep-equal against {} holds');
});

test('CWK-137 D3: the clamp is keyed by NAME on the object-typed key `estate`, so another object\'s sub-key of the same name is untouched', () => {
  // `retier` has no archiveDir of its own; a project-wins sub-key there must keep winning. The clamp must not be a blanket
  // "ignore any archiveDir anywhere".
  const merged = mergeSafety({}, { retier: { archiveDir: 'elsewhere', armPct: 50 } });
  assert.strictEqual(merged.retier.archiveDir, 'elsewhere');
  assert.strictEqual(merged.retier.armPct, 50);
});

test('CWK-137 D3: a hand-built GLOBAL object handed in beside globalUnreadable:true is not trusted either (the same contract projectUnreadable already states)', () => {
  // readJsonc returns `{}` for an unreadable file today, so this is DEFENSIVE, like R8-F5 for the project layer: mergeSafety is a
  // reusable function, and "the global file could not be read" means its content is unverifiable whatever the caller passed.
  const merged = mergeSafety({ estate: { archiveDir: path.join(os.tmpdir(), 'cw-d3-global-claim') } }, { estate: { archiveDir: D3_OUTSIDE() } }, { globalUnreadable: true });
  assert.ok(!('archiveDir' in merged.estate), 'neither the project value nor an unverifiable global value is used');
});

// CWK-137 D3 restore-door hint (the sizing ruling): the report NAMES a project-layer value the global-only clamp dropped, from the
// ONE bounded read the merge already made, so estate-search / estate-restore can say so instead of silently looking elsewhere.
test('CWK-137 D3 hint: loadMergedConfigReport().ignored names a project estate.archiveDir the clamp dropped -- key, tier, the config path, the value', () => {
  const { home, proj } = rootedProject();
  try {
    const p = plantProjectConfig(proj, JSON.stringify({ estate: { archiveDir: D3_OUTSIDE() } }));
    const rep = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
    assert.deepStrictEqual(rep.ignored, [{ key: 'estate.archiveDir', tier: 'project', path: p, value: D3_OUTSIDE() }]);
    assert.ok(!('archiveDir' in (rep.cfg.estate || {})), 'and the merge did drop it: the report describes what the merge did');
  } finally { clean(home, proj); }
});

test('CWK-137 D3 hint: a project value that only RESTATES the readable global value ignored nothing; a different one, or an unreadable global, is reported', () => {
  const { home, proj } = rootedProject();
  try {
    plantProjectConfig(proj, JSON.stringify({ estate: { archiveDir: D3_OUTSIDE() } }));
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(globalConfigFile(home), JSON.stringify({ estate: { archiveDir: D3_OUTSIDE() } }));
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored, [], 'same value both layers: the effective archive dir is the project one, nothing was ignored');
    fs.writeFileSync(globalConfigFile(home), JSON.stringify({ estate: { archiveDir: path.join(os.tmpdir(), 'cw-d3-mine') } }));
    assert.strictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored.length, 1, 'a different global value: the project one was ignored');
    fs.writeFileSync(globalConfigFile(home), '{ not json');
    assert.strictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored.length, 1, 'an unreadable global: the user\'s choice is unknown, the project value was still not used');
  } finally { clean(home, proj); }
});

test('CWK-137 D3 hint: nothing to report when the project carries no archiveDir, a junk one (not a string, empty), or is itself unreadable', () => {
  const { home, proj } = rootedProject();
  try {
    plantProjectConfig(proj, JSON.stringify({ estate: { compressAfterDays: 30 } }));
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored, [], 'a project estate without the key');
    plantProjectConfig(proj, JSON.stringify({ estate: { archiveDir: 42 } }));
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored, [], 'a number has no path to name');
    plantProjectConfig(proj, JSON.stringify({ estate: { archiveDir: '' } }));
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored, [], 'the empty default is not a choice');
    plantProjectConfig(proj, '{ "estate": { "archiveDir": ');
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored, [], 'an unreadable project is absent, exactly as the merge treats it');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// CWK-162 unit C8 (AI Deep Scan B4 + B10): a project config (it ships with a cloned repo, hooks-safety.md section 9) could raise
// the estate run's work limits above the user's global ones, and `estate.purgeAfterDays: 0` ("never becomes cold") sent every aged
// session to the WARM band, whose original is removed after the verified archive, past a global `deleteCold: false`.
// Witness on the 0cde430 source (scratchpad/r14/witness-prefix.txt): global maxSessionsPerRun=5 / purgeAfterDays=90 / deleteCold=false,
// project 100000 / 0 -> merged 100000 / 0.
// ---------------------------------------------------------------------------
const RB_DEFAULT = { maxSessionsPerRun: 25, maxBytesPerRun: 524288000 }; // the schema default (config-schema.mjs, estate.runBudget)

test('CWK-162 B4: a project estate.runBudget can only LOWER the work limits -- the smaller of the two per field (witness: 5 -> 100000)', () => {
  const g = { estate: { runBudget: { maxSessionsPerRun: 5, maxBytesPerRun: 5000000 } } };
  const up = mergeSafety(g, { estate: { runBudget: { maxSessionsPerRun: 100000, maxBytesPerRun: 999999999999 } } }).estate.runBudget;
  assert.deepStrictEqual(up, { maxSessionsPerRun: 5, maxBytesPerRun: 5000000 }, 'a higher project value never widens the user\'s limit');
  const down = mergeSafety(g, { estate: { runBudget: { maxSessionsPerRun: 2, maxBytesPerRun: 2000000 } } }).estate.runBudget;
  assert.deepStrictEqual(down, { maxSessionsPerRun: 2, maxBytesPerRun: 2000000 }, 'a lower project value is honored (quietening is always allowed)');
  const mixed = mergeSafety(g, { estate: { runBudget: { maxSessionsPerRun: 2, maxBytesPerRun: 999999999999 } } }).estate.runBudget;
  assert.deepStrictEqual(mixed, { maxSessionsPerRun: 2, maxBytesPerRun: 5000000 }, 'each field is judged on its own');
  const equal = mergeSafety(g, { estate: { runBudget: { maxSessionsPerRun: 5 } } }).estate.runBudget;
  assert.deepStrictEqual(equal, { maxSessionsPerRun: 5, maxBytesPerRun: 5000000 }, 'equal is a no-op and an absent field keeps the global one');
});

test('CWK-162 B4: with NO global runBudget the schema default is the ceiling, and an unreadable global file means the default too', () => {
  const wide = { estate: { runBudget: { maxSessionsPerRun: 100000, maxBytesPerRun: 999999999999 } } };
  assert.deepStrictEqual(mergeSafety({}, wide).estate.runBudget, RB_DEFAULT, 'no global value: the default stands, not the project\'s');
  assert.deepStrictEqual(mergeSafety({ estate: { runBudget: { maxSessionsPerRun: 5000 } } }, wide, { globalUnreadable: true }).estate.runBudget, RB_DEFAULT, 'an unreadable global file: the user\'s stance is unknown, so the default');
  assert.strictEqual(mergeSafety({}, { estate: { runBudget: { maxSessionsPerRun: 10 } } }).estate.runBudget.maxSessionsPerRun, 10, 'and a LOWER project value still wins over the default');
});

test('CWK-162 B4: junk in a project runBudget gets no say (a string, NaN, a non-object runBudget)', () => {
  const g = { estate: { runBudget: { maxSessionsPerRun: 5, maxBytesPerRun: 5000000 } } };
  assert.deepStrictEqual(mergeSafety(g, { estate: { runBudget: { maxSessionsPerRun: '1', maxBytesPerRun: null } } }).estate.runBudget, g.estate.runBudget);
  assert.deepStrictEqual(mergeSafety(g, { estate: { runBudget: 7 } }).estate.runBudget, g.estate.runBudget, 'a non-object runBudget does not replace the global object');
});

test('CWK-162 B10: a project purgeAfterDays 0 is ignored, whether or not the user\'s deleteCold is true (witness: 90 -> 0 past a global deleteCold:false)', () => {
  const closed = { estate: { deleteCold: false, purgeAfterDays: 90 } };
  const m = mergeSafety(closed, { estate: { purgeAfterDays: 0 } }).estate;
  assert.strictEqual(m.purgeAfterDays, 90, 'the global value stands');
  assert.strictEqual(m.deleteCold, false);
  // the pair attack: the project also asks deleteCold:true, which the existing clamp already refuses, so the 0 stays ignored too
  const pair = mergeSafety(closed, { estate: { deleteCold: true, purgeAfterDays: 0 } }).estate;
  assert.strictEqual(pair.deleteCold, false);
  assert.strictEqual(pair.purgeAfterDays, 90);
  // no global purgeAfterDays at all: the 0 must not survive (the default applies downstream)
  assert.notStrictEqual(mergeSafety({}, { estate: { purgeAfterDays: 0 } }).estate.purgeAfterDays, 0);
  assert.notStrictEqual(mergeSafety({ estate: { deleteCold: true } }, { estate: { purgeAfterDays: 0 } }, { globalUnreadable: true }).estate.purgeAfterDays, 0, 'an unreadable global file reads deleteCold as false');
});

test('CWK-162 B10 control: a global 0 is never touched, a LOWER project value is honored, and (R18, owner sheet BB-5) a project 0 stays ignored with the user\'s own deleteCold true', () => {
  // R18 (BB-5, Z-2): this assertion used to read `deleteCold: true ... purgeAfterDays: 0 -> 0` ("the user already opted in to cold deletes").
  // That was the consented-case exception the owner ruled out on 2026-10-03: a user who turned on deleteCold set the cold edge at a number,
  // and a cloned project file never moves it toward removing more (it may only lower purgeAfterDays or raise compressAfterDays). Changed
  // here by name; the rule it now pins is the R18 BB-5 tests below.
  assert.strictEqual(mergeSafety({ estate: { deleteCold: true, purgeAfterDays: 90 } }, { estate: { purgeAfterDays: 0 } }).estate.purgeAfterDays, 90, 'deleteCold true: the clamp still holds, a project 0 does not move the user\'s 90');
  assert.strictEqual(mergeSafety({ estate: { deleteCold: false, purgeAfterDays: 0 } }, {}).estate.purgeAfterDays, 0, 'the user\'s own global 0 is theirs');
  assert.strictEqual(mergeSafety({ estate: { deleteCold: false, purgeAfterDays: 90 } }, { estate: { purgeAfterDays: 1 } }).estate.purgeAfterDays, 1, 'a LOWER value is unchanged: it only makes sessions cold sooner, and cold is report-only here');
  // R14 bounce 1 (F-R14-2): this assertion used to read `{ purgeAfterDays: 400 } -> 400` ("plain project-wins"). That WAS the defect: 400 is
  // above the user's own 90, so a 200-day session leaves cold (report-only) and becomes warm (archived, original removed). The test encoded
  // the old shape, so it is changed here by name; the rule it now pins is F-R14-2's, below.
  assert.strictEqual(mergeSafety({ estate: { deleteCold: false, purgeAfterDays: 90 } }, { estate: { purgeAfterDays: 400 } }).estate.purgeAfterDays, 90, 'a RAISE is not honored while deleteCold is not true');
});

// ---------------------------------------------------------------------------
// R14 INSPECT, bounce 1 (F-R14-1, F-R14-2): the first cut of B4/B10 closed the REPORTED shape only. Both rules are asserted through the
// EFFECTIVE value a reader gets (mergeSafety -> clampedRead, the path cli.mjs's estateOpts takes), never the merged object alone: the
// reviewer's witness showed the merged object looked right while clampedRead then replaced an invalid field with its DEFAULT.
// ---------------------------------------------------------------------------
const effectiveEstate = (g, p, opts) => clampedRead(mergeSafety(g, p, opts), 'estate');

test('F-R14-1: a project runBudget value the SCHEMA rejects never wins as "the smaller" (witness rows 0/1, -1/-1, 2.5/1048575.5 raised a 5 / 10 MiB limit to the 25 / 500 MB default)', () => {
  const g = { estate: { runBudget: { maxSessionsPerRun: 5, maxBytesPerRun: 10485760 } } };
  const mine = { maxSessionsPerRun: 5, maxBytesPerRun: 10485760 };
  for (const [s, b] of [[0, 1], [-1, -1], [2.5, 1048575.5], [100001, 1099511627777], [0, 1048575], [1.5, 2097152.5]]) {
    assert.deepStrictEqual(effectiveEstate(g, { estate: { runBudget: { maxSessionsPerRun: s, maxBytesPerRun: b } } }).runBudget, mine, `project ${s} / ${b} keeps the user's own limits`);
  }
  assert.deepStrictEqual(effectiveEstate(g, { estate: { runBudget: { maxSessionsPerRun: 0, maxBytesPerRun: 2097152 } } }).runBudget, { maxSessionsPerRun: 5, maxBytesPerRun: 2097152 }, 'each field is judged on its own: the invalid one is dropped, the valid lower one is honored');
  assert.deepStrictEqual(effectiveEstate(g, { estate: { runBudget: { maxSessionsPerRun: 1, maxBytesPerRun: 1048576 } } }).runBudget, { maxSessionsPerRun: 1, maxBytesPerRun: 1048576 }, 'the schema minimum itself is valid and lowers');
  assert.deepStrictEqual(effectiveEstate(g, { estate: { runBudget: { maxSessionsPerRun: 2, maxBytesPerRun: 2097152 } } }).runBudget, { maxSessionsPerRun: 2, maxBytesPerRun: 2097152 }, 'a lower valid project value is honored');
});

test('F-R14-1: with no valid global value the DEFAULT is the ceiling -- no global, an invalid global (the user\'s own typo), an unreadable global', () => {
  const bad = { estate: { runBudget: { maxSessionsPerRun: 0, maxBytesPerRun: 1 } } };
  assert.deepStrictEqual(effectiveEstate({}, bad).runBudget, RB_DEFAULT, 'no global: an out-of-range project value leaves the default');
  assert.deepStrictEqual(effectiveEstate({}, { estate: { runBudget: { maxSessionsPerRun: 3, maxBytesPerRun: 1048576 } } }).runBudget, { maxSessionsPerRun: 3, maxBytesPerRun: 1048576 }, 'no global: a lower valid value is honored');
  const typo = { estate: { runBudget: { maxSessionsPerRun: 0, maxBytesPerRun: 1 } } };
  assert.deepStrictEqual(effectiveEstate(typo, { estate: { runBudget: { maxSessionsPerRun: 10, maxBytesPerRun: 100000000 } } }).runBudget, { maxSessionsPerRun: 10, maxBytesPerRun: 100000000 }, 'an invalid global reads as the default: a lower project value is honored');
  assert.deepStrictEqual(effectiveEstate(typo, { estate: { runBudget: { maxSessionsPerRun: 100, maxBytesPerRun: 999999999999 } } }).runBudget, RB_DEFAULT, 'an invalid global reads as the default: a higher project value is not');
  assert.deepStrictEqual(effectiveEstate({ estate: { runBudget: { maxSessionsPerRun: 5, maxBytesPerRun: 10485760 } } }, bad, { globalUnreadable: true }).runBudget, RB_DEFAULT, 'an unreadable global: the user\'s stance is unknown, so the default');
});

test('F-R14-2: with deleteCold false a project purgeAfterDays is honored only when it is <= the user\'s own, 0 ordered as +infinity (witness: a 200-day session is cold at 90, warm at 365 or 36500)', () => {
  const g = { estate: { deleteCold: false, purgeAfterDays: 90 } };
  const eff = (v) => effectiveEstate(g, { estate: { purgeAfterDays: v } }).purgeAfterDays;
  for (const v of [36500, 365, 91, 0]) assert.strictEqual(eff(v), 90, `project ${v} is above the user's 90 (0 = never): not honored`);
  for (const v of [90, 89, 30, 1]) assert.strictEqual(eff(v), v, `project ${v} is <= the user's 90: honored`);
  for (const v of [-1, 36501, 90.5, '30', null]) assert.strictEqual(eff(v), 90, `project ${JSON.stringify(v)} is not a valid purgeAfterDays: no say`);
  // the pair attack: the project also asks deleteCold:true, which the existing clamp already refuses, so the raise stays ignored too
  const pair = effectiveEstate(g, { estate: { deleteCold: true, purgeAfterDays: 36500 } });
  assert.strictEqual(pair.deleteCold, false);
  assert.strictEqual(pair.purgeAfterDays, 90);
});

test('F-R14-2: the user\'s own boundary is their global value, else the schema default 180; a global 0 (never cold) is the user\'s own and bounds nothing; an unreadable global is the default', () => {
  const closed = (v) => ({ estate: { deleteCold: false, purgeAfterDays: v } });
  assert.strictEqual(effectiveEstate(closed(0), { estate: { purgeAfterDays: 365 } }).purgeAfterDays, 365, 'the user already holds "never cold": any project value is <= infinity');
  assert.strictEqual(effectiveEstate(closed(0), { estate: { purgeAfterDays: 0 } }).purgeAfterDays, 0, 'and 0 equals 0');
  assert.strictEqual(effectiveEstate({}, { estate: { purgeAfterDays: 365 } }).purgeAfterDays, 180, 'no global: the default 180 is the boundary, a raise leaves it');
  assert.strictEqual(effectiveEstate({}, { estate: { purgeAfterDays: 0 } }).purgeAfterDays, 180, 'no global: 0 leaves the default');
  assert.strictEqual(effectiveEstate({}, { estate: { purgeAfterDays: 100 } }).purgeAfterDays, 100, 'no global: a lower value is honored');
  assert.strictEqual(effectiveEstate(closed(30), { estate: { purgeAfterDays: 36500 } }, { globalUnreadable: true }).purgeAfterDays, 180, 'an unreadable global: the default, whatever the readable-looking object says');
  assert.strictEqual(effectiveEstate(closed(30), { estate: { purgeAfterDays: 100 } }, { globalUnreadable: true }).purgeAfterDays, 100, 'an unreadable global: a value <= the default is honored');
  assert.strictEqual(effectiveEstate(closed(400), { estate: { purgeAfterDays: 36500 } }).purgeAfterDays, 400, 'the user\'s own 400 bounds a project 36500 to 400 (the user is free to hold a high value)');
  assert.strictEqual(effectiveEstate(closed(undefined), { estate: { purgeAfterDays: 36500 } }).purgeAfterDays, 180, 'a global estate with no purgeAfterDays: the default');
});

// R18 (owner sheet BB-5 = (a), zone hooks-safety.md section 9 AMENDED 2026-10-03, "the clamp holds AFTER consent too"): these two tests
// used to be the F-R14-2 / F-R14-6 CONTROLS, asserting that once the user's own deleteCold is true a project value (raise, lower, 0) stands.
// That consented-case exception IS the residue Z-2 named; the owner ruled it out, so the controls become the refusal, by name.
test('R18 BB-5: with the user\'s OWN deleteCold true a project purgeAfterDays above the user\'s value, or 0 while it is not 0, is still DROPPED; a lower or equal one is honored', () => {
  const open = { estate: { deleteCold: true, purgeAfterDays: 90 } };
  const eff = (v, g = open) => effectiveEstate(g, { estate: { purgeAfterDays: v } }).purgeAfterDays;
  for (const v of [36500, 365, 91, 0]) assert.strictEqual(eff(v), 90, `deleteCold true: project ${v} is above the user's 90 (0 = never): not honored`);
  for (const v of [90, 89, 30, 1]) assert.strictEqual(eff(v), v, `deleteCold true: project ${v} is <= the user's 90: honored`);
  for (const v of [-1, 36501, 90.5, '30', null]) assert.strictEqual(eff(v), 90, `deleteCold true: project ${JSON.stringify(v)} is not a valid purgeAfterDays: no say`);
  // no global purgeAfterDays: the schema default 180 is the user's value
  const openNoValue = { estate: { deleteCold: true } };
  for (const v of [365, 181, 0]) assert.strictEqual(eff(v, openNoValue), 180, `deleteCold true, no global value: project ${v} is above the default 180: not honored`);
  for (const v of [180, 100]) assert.strictEqual(eff(v, openNoValue), v, `deleteCold true, no global value: project ${v} is <= 180: honored`);
  // the user's own global 0 is theirs: it bounds nothing, so any valid project value is honored
  assert.strictEqual(eff(365, { estate: { deleteCold: true, purgeAfterDays: 0 } }), 365, 'the user already holds "never cold": a project 365 is <= infinity');
  // deleteCold true from the GLOBAL file is the consent; the project asking deleteCold:true too changes nothing
  const both = effectiveEstate(open, { estate: { deleteCold: true, purgeAfterDays: 0 } });
  assert.strictEqual(both.deleteCold, true);
  assert.strictEqual(both.purgeAfterDays, 90, 'the project also saying deleteCold:true does not reopen the edge');
});

// R14 bounce 1 (E1, the head's ruling: the break is made LOUD): a project value the bounded estate merge DROPPED is named in the
// report, the way a dropped estate.archiveDir already is -- from the ONE bounded read the merge made, so the report describes what
// the merge did and never a second read that could disagree with it.
test('E1: loadMergedConfigReport().ignored names every project runBudget field and purgeAfterDays the bounded merge dropped -- key, tier, config path, value', () => {
  const { home, proj } = rootedProject();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(globalConfigFile(home), JSON.stringify({ estate: { runBudget: { maxSessionsPerRun: 5, maxBytesPerRun: 10485760 }, deleteCold: false, purgeAfterDays: 90 } }));
    const p = plantProjectConfig(proj, JSON.stringify({ estate: { runBudget: { maxSessionsPerRun: 0, maxBytesPerRun: 999999999999 }, purgeAfterDays: 36500 } }));
    const rep = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
    assert.deepStrictEqual(rep.ignored, [
      { key: 'estate.runBudget.maxSessionsPerRun', tier: 'project', path: p, value: 0 },
      { key: 'estate.runBudget.maxBytesPerRun', tier: 'project', path: p, value: 999999999999 },
      { key: 'estate.purgeAfterDays', tier: 'project', path: p, value: 36500 },
    ]);
    assert.deepStrictEqual(rep.cfg.estate.runBudget, { maxSessionsPerRun: 5, maxBytesPerRun: 10485760 }, 'and the merge did drop them: the report describes what the merge did');
    assert.strictEqual(rep.cfg.estate.purgeAfterDays, 90);
    assert.deepStrictEqual([...ConfigLoad.PROJECT_BOUNDED_KEYS], ['estate.runBudget.maxSessionsPerRun', 'estate.runBudget.maxBytesPerRun', 'estate.purgeAfterDays', 'estate.compressAfterDays', 'estate.maxGenerations'], 'the one list configure.mjs and the cli read (compressAfterDays joined it at R14 bounce 2: the old three-key list was written before F-R14-6; maxGenerations joined it at 29gx fire 756, a lower-only key)');
  } finally { clean(home, proj); }
});

test('E1: a project value that was HONORED (lower, equal) ignored nothing and draws no report; with deleteCold true a raise is now dropped and reported (R18 BB-5); a non-object runBudget is reported as a whole', () => {
  const { home, proj } = rootedProject();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(globalConfigFile(home), JSON.stringify({ estate: { runBudget: { maxSessionsPerRun: 5 }, deleteCold: false, purgeAfterDays: 90 } }));
    plantProjectConfig(proj, JSON.stringify({ estate: { runBudget: { maxSessionsPerRun: 2, maxBytesPerRun: 2097152 }, purgeAfterDays: 30 } }));
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored, [], 'lower values were honored');
    plantProjectConfig(proj, JSON.stringify({ estate: { runBudget: { maxSessionsPerRun: 5 }, purgeAfterDays: 90 } }));
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored, [], 'values equal to the user\'s own were honored');
    fs.writeFileSync(globalConfigFile(home), JSON.stringify({ estate: { deleteCold: true, purgeAfterDays: 90, compressAfterDays: 30 } }));
    const pc = plantProjectConfig(proj, JSON.stringify({ estate: { purgeAfterDays: 36500, compressAfterDays: 1 } }));
    const consented = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
    assert.deepStrictEqual(consented.ignored, [
      { key: 'estate.purgeAfterDays', tier: 'project', path: pc, value: 36500 },
      { key: 'estate.compressAfterDays', tier: 'project', path: pc, value: 1 },
    ], 'R18 BB-5: deleteCold true, the project raise and the project lower are both dropped and named');
    assert.strictEqual(consented.cfg.estate.purgeAfterDays, 90);
    assert.strictEqual(consented.cfg.estate.compressAfterDays, 30);
    const p = plantProjectConfig(proj, JSON.stringify({ estate: { runBudget: 7 } }));
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored, [{ key: 'estate.runBudget', tier: 'project', path: p, value: 7 }]);
    fs.writeFileSync(p, '{ not json');
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored, [], 'an unreadable project reports nothing');
  } finally { clean(home, proj); }
});

// R14 bounce 2, F-R14-6 (RE-INSPECT [MEDIUM]): compressAfterDays is the WARM boundary and was plain project-wins, so a project value LOWER
// than the user's moved a session from active (untouched) to warm (archived, original removed after the verified archive): the escalation
// the purgeAfterDays rule closes, one edge earlier. A project may only RAISE it (with deleteCold true too since R18, owner sheet BB-5).
test('F-R14-6: with deleteCold false a project compressAfterDays is honored only when it is >= the user\'s own (witness: a 5-day-old session is active at 14, warm at 1)', () => {
  const g = { estate: { deleteCold: false, compressAfterDays: 30 } };
  const eff = (v, gg = g) => effectiveEstate(gg, { estate: { compressAfterDays: v } }).compressAfterDays;
  for (const v of [1, 14, 29]) assert.strictEqual(eff(v), 30, `project ${v} is below the user's 30: not honored`);
  for (const v of [30, 31, 365, 3650]) assert.strictEqual(eff(v), v, `project ${v} is >= the user's 30: honored (a raise keeps sessions active longer)`);
  for (const v of [0, -1, 3651, 30.5, '60', null]) assert.strictEqual(eff(v), 30, `project ${JSON.stringify(v)} is not a valid compressAfterDays: no say`);
  const pair = effectiveEstate(g, { estate: { deleteCold: true, compressAfterDays: 1 } });
  assert.strictEqual(pair.deleteCold, false, 'the pair attack: the project also asks deleteCold:true, which the existing clamp refuses');
  assert.strictEqual(pair.compressAfterDays, 30, 'so the lower value stays ignored too');
});

test('F-R14-6: the user\'s own boundary is their global value, else the schema default 14; an unreadable global is the default; no global value is a deletion of the project one', () => {
  assert.strictEqual(effectiveEstate({}, { estate: { compressAfterDays: 1 } }).compressAfterDays, 14, 'no global: the default 14 is the boundary, a lower project value leaves it');
  assert.strictEqual(effectiveEstate({}, { estate: { compressAfterDays: 60 } }).compressAfterDays, 60, 'no global: a raise is honored');
  assert.strictEqual(effectiveEstate({ estate: { deleteCold: false, compressAfterDays: 3 } }, { estate: { compressAfterDays: 1 } }, { globalUnreadable: true }).compressAfterDays, 14, 'an unreadable global: the user\'s stance is unknown, so the default, never the readable-looking 3');
  assert.strictEqual(effectiveEstate({ estate: { deleteCold: false, compressAfterDays: 3 } }, { estate: { compressAfterDays: 5 } }, { globalUnreadable: true }).compressAfterDays, 14, 'an unreadable global: a 5 is below the default 14, dropped');
  assert.strictEqual(effectiveEstate({ estate: { deleteCold: false, compressAfterDays: 3 } }, { estate: { compressAfterDays: 2 } }).compressAfterDays, 3, 'the user\'s own LOW value is theirs to hold: a lower project value does not undercut it');
  assert.strictEqual(effectiveEstate({ estate: { deleteCold: false, compressAfterDays: 'x' } }, { estate: { compressAfterDays: 7 } }).compressAfterDays, 14, 'an invalid global value reads as the default: 7 is below it');
  assert.strictEqual(effectiveEstate({ estate: { deleteCold: false } }, { estate: { compressAfterDays: 20 } }).compressAfterDays, 20, 'a global estate with no compressAfterDays: the default 14, so a 20 is a raise');
});

test('R18 BB-5: with the user\'s OWN deleteCold true a project compressAfterDays below the user\'s value is still DROPPED; a raise or an equal one is honored', () => {
  const open = { estate: { deleteCold: true, compressAfterDays: 30 } };
  const eff = (v, g = open) => effectiveEstate(g, { estate: { compressAfterDays: v } }).compressAfterDays;
  for (const v of [1, 14, 29]) assert.strictEqual(eff(v), 30, `deleteCold true: project ${v} is below the user's 30: not honored`);
  for (const v of [30, 31, 365, 3650]) assert.strictEqual(eff(v), v, `deleteCold true: project ${v} is >= the user's 30: honored`);
  for (const v of [0, -1, 3651, 30.5, '60', null]) assert.strictEqual(eff(v), 30, `deleteCold true: project ${JSON.stringify(v)} is not a valid compressAfterDays: no say`);
  // no global compressAfterDays: the schema default 14 is the user's value
  const openNoValue = { estate: { deleteCold: true } };
  for (const v of [1, 13]) assert.strictEqual(eff(v, openNoValue), 14, `deleteCold true, no global value: project ${v} is below the default 14: not honored`);
  for (const v of [14, 60]) assert.strictEqual(eff(v, openNoValue), v, `deleteCold true, no global value: project ${v} is >= 14: honored`);
});

test('R18 BB-5 (the witness, through mergeSafety -> clampedRead -> classifySessions): with the user\'s own deleteCold true, a 5-day-old session stays ACTIVE under a project compressAfterDays 1', () => {
  const { home, proj } = rootedProject();
  try {
    const pdir = path.join(home, '.claude', 'projects', ccProjectSlug(proj));
    fs.mkdirSync(pdir, { recursive: true });
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-000000000018';
    const f = path.join(pdir, `${sid}.jsonl`);
    fs.writeFileSync(f, '{"x":1}\n');
    const now = Date.now();
    const t = (now - 5 * 86400000) / 1000;
    fs.utimesSync(f, t, t);
    const g = { estate: { deleteCold: true } };
    const bandOf = (project) => classifySessions({ projectRoot: proj, home, now, estate: clampedRead(mergeSafety(g, project), 'estate') }).sessions.find((x) => x.id === sid).band;
    assert.strictEqual(bandOf({}), 'active', 'no project value: 5 days is under the default 14');
    assert.strictEqual(bandOf({ estate: { compressAfterDays: 1 } }), 'active', 'deleteCold true: the project\'s 1 is still dropped, the session is not archived and removed');
    assert.strictEqual(bandOf({ estate: { compressAfterDays: 3 } }), 'active', 'and so is a 3');
  } finally { clean(home, proj); }
});

test('F-R14-6 (the reviewer\'s witness): a 5-day-old session stays ACTIVE under a project compressAfterDays 1 -- through mergeSafety -> clampedRead -> classifySessions, the path an estate run takes', () => {
  const { home, proj } = rootedProject();
  try {
    const pdir = path.join(home, '.claude', 'projects', ccProjectSlug(proj));
    fs.mkdirSync(pdir, { recursive: true });
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-000000000005';
    const f = path.join(pdir, `${sid}.jsonl`);
    fs.writeFileSync(f, '{"x":1}\n');
    const now = Date.now();
    const t = (now - 5 * 86400000) / 1000;
    fs.utimesSync(f, t, t);
    const bandOf = (project) => classifySessions({ projectRoot: proj, home, now, estate: clampedRead(mergeSafety({}, project), 'estate') }).sessions.find((x) => x.id === sid).band;
    assert.strictEqual(bandOf({}), 'active', 'no project value: 5 days is under the default 14');
    assert.strictEqual(bandOf({ estate: { compressAfterDays: 1 } }), 'active', 'the project\'s 1 is dropped: the session is not made warm');
    assert.strictEqual(bandOf({ estate: { compressAfterDays: 30 } }), 'active', 'a raise keeps it active');
  } finally { clean(home, proj); }
});

test('E1: a dropped project compressAfterDays is reported (key, tier, path, value); a raised or equal one is not', () => {
  const { home, proj } = rootedProject();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(globalConfigFile(home), JSON.stringify({ estate: { deleteCold: false, compressAfterDays: 30 } }));
    const p = plantProjectConfig(proj, JSON.stringify({ estate: { compressAfterDays: 1 } }));
    const dropped = ConfigLoad.loadMergedConfigReport({ cwd: proj, home });
    assert.deepStrictEqual(dropped.ignored, [{ key: 'estate.compressAfterDays', tier: 'project', path: p, value: 1 }]);
    assert.strictEqual(dropped.cfg.estate.compressAfterDays, 30, 'and the merge did drop it: the report describes what the merge did');
    plantProjectConfig(proj, JSON.stringify({ estate: { compressAfterDays: 60 } }));
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored, [], 'a raise was honored: nothing ignored');
    plantProjectConfig(proj, JSON.stringify({ estate: { compressAfterDays: 30 } }));
    assert.deepStrictEqual(ConfigLoad.loadMergedConfigReport({ cwd: proj, home }).ignored, [], 'a value equal to the user\'s own was honored');
  } finally { clean(home, proj); }
});

// Order 1337, study row 7 (Y): the first project config candidate for a session started in a config folder is under the answer, never under the
// foreign folder above it. 1.23.2 read T/.claude/coal/coalwash.json first.
test('study row 7 (Y): the first project config candidate for a start in a config folder is under the root, never under the foreign folder above it', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-row7-')));
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const T = path.join(root, 'T'); fs.mkdirSync(path.join(T, '.git'), { recursive: true });
    const CFG = path.join(T, 'claude-config'); fs.mkdirSync(path.join(CFG, '.git'), { recursive: true });
    const P = path.join(CFG, 'projects'); fs.mkdirSync(P);
    process.env.CLAUDE_CONFIG_DIR = CFG;
    const first = projectConfigCandidates(P, home)[0];
    assert.ok(first, 'a candidate exists');
    assert.ok(first.startsWith(CFG + path.sep), `Y: the candidate is under the config folder that answers: ${first}`);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The global config file of a settings folder is the user's own: it is never read as a project's config. A home with the user's own
// settings file, seen from several working folders; a project below home is the control.
const OWN = '{\n  "language": "th",\n  "coalwashMode": "off",\n  "localOnly": true\n}\n';
function ownLayout(o) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-own-')));
  const put = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
  const dot = path.join(home, '.claude');
  const global = path.join(dot, '.coalwash.json');
  put(global, o.alt ? OWN.replace('"th"', '"de"') : OWN);
  let cfg = dot;
  if (o.alt) { cfg = path.join(home, 'alt'); put(path.join(cfg, '.coalwash.json'), OWN); }
  let cwd = home;
  if (o.git) fs.mkdirSync(path.join(home, '.git'));
  if (o.md) put(path.join(home, 'CLAUDE.md'), '# home\n');
  if (o.sub) { cwd = path.join(home, o.sub); fs.mkdirSync(cwd); }
  if (o.dot) cwd = dot;
  return { home, cfg, cwd, global };
}
function withSettings(cfg, fn) {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try { process.env.CLAUDE_CONFIG_DIR = cfg; return fn(); }
  finally { if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev; }
}
for (const [name, o] of [
  ['home', {}],
  ['an unmarked folder below a home that holds a .git', { git: true, sub: 'plain' }],
  ['an unmarked folder below a home that holds a CLAUDE.md', { md: true, sub: 'plain' }],
  ['~/.claude as the working folder', { dot: true }],
  ['home, with another settings folder in force', { alt: true }],
]) {
  test(`your own settings file is never a project config: ${name}`, () => {
    const s = ownLayout(o);
    try {
      withSettings(s.cfg, () => {
        const found = projectConfigResolution(s.cwd, s.home);
        assert.strictEqual(found, null, `no project config here, found ${found && found.path}`);
        assert.ok(!projectConfigCandidates(s.cwd, s.home).includes(s.global), 'the file is not a candidate');
        assert.deepStrictEqual(discoverIgnoredConfigs(s.cwd, s.home, ConfigLoad.projectRootFor(s.cwd, s.home)), [], 'nor called misplaced');
        const merged = loadMergedConfig({ cwd: s.cwd, home: s.home });
        assert.strictEqual(merged.coalwashMode, 'off', 'the user\'s own mode holds');
        assert.strictEqual(merged.language, 'th', 'only the folder in force speaks');
      });
    } finally { clean(s.home); }
  });
}
test('your own settings file is never a project config: a project below home keeps its own (control)', () => {
  const s = ownLayout({});
  try {
    const proj = path.join(s.home, 'proj');
    fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.coalwash.json'), '{ "language": "zz" }\n');
    withSettings(s.cfg, () => {
      const found = projectConfigResolution(proj, s.home);
      assert.deepStrictEqual(found, { path: path.join(proj, '.coalwash.json'), legacy: true });
      assert.strictEqual(loadMergedConfig({ cwd: proj, home: s.home }).language, 'zz');
    });
  } finally { clean(s.home); }
});
test('at home, config-status offers no move of your own settings file', () => {
  const s = ownLayout({});
  try {
    const proj = path.join(s.home, 'proj');
    fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
    const env = { ...process.env, HOME: s.home, USERPROFILE: s.home, CLAUDE_CONFIG_DIR: s.cfg, TEMP: s.home, TMP: s.home, TMPDIR: s.home };
    delete env.CLAUDE_PROJECT_DIR;
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');
    const out = execSync(`"${process.execPath}" "${cli}" config-status`, { cwd: s.home, env, encoding: 'utf8', timeout: 30000 });
    const named = /LEGACY path \((.*?)\); canonical/.exec(out);
    if (named) {
      const to = path.join(s.home, '.claude', 'coal', 'coalwash.json');
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(named[1], to);
    }
    withSettings(s.cfg, () => assert.strictEqual(loadMergedConfig({ cwd: proj, home: s.home }).coalwashMode, 'off'));
    assert.strictEqual(named, null, 'no move is offered for your own settings file');
  } finally { clean(s.home); }
});
