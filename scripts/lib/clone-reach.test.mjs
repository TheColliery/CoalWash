// Order 1058 (36b), the rulings in scratchpad/36b-1057/return.md: a cloned project config or folder name no longer reaches what
// CoalWash decides or prints.
// - T-35A-L1 (a): `config-status --json` carries `effective` (coalwashMode, localOnly, quickVsFull), read through clampedRead from the
//   same merged report, so an agent reads what the merge decided, never the raw project file.
// - T-35A-M2: the retier envelope merges BY DIRECTION: a project may only RAISE targetTokens and armPct and only LOWER headroomPct
//   (disarmPct moves no edge a run or the gauge reads, so it stays project-wins); each refused sub-key is named in the report.
// - T-35A-M1: managedPaths merges as the UNION of both lists, so a project cannot narrow the user's own list.
// - T-36A-L2: every config path CoalWash prints is escaped (escapeRawControls), and `config-status --json` escapes its serialized
//   text, so the parsed path stays the real path while the printed text carries no raw Cc/Cf/Zl/Zp character.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mergeSafety, loadMergedConfigReport, globalConfigPath } from './config-load.mjs';
import { clampedRead, envelopeForConfig } from './config-schema.mjs';
import { offRefusal } from './off-gate.mjs';
import { removeTree } from './test-plan.mjs';

delete process.env.CLAUDE_CONFIG_DIR; // hermetic: the real machine's CLAUDE_CONFIG_DIR must never leak into a global path (INSPECT 1091 F7, the CR-B class of 1025 F1)

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..', '..');
const CLI = path.join(here, 'cli.mjs');
const HOOK = path.join(REPO, 'hooks', 'coalwash-conductor.js');
// Every spawn carries a clock (testing.md). The CLI and the hook answer in about a second; 30 s is far past a live run.
const SPAWN_TIMEOUT_MS = 30000;
const RAW = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const cp = (...n) => String.fromCodePoint(...n);
// The rulings' folder-name witness: p, RIGHT-TO-LEFT OVERRIDE, ZERO WIDTH SPACE, LINE SEPARATOR, x.
const WITNESS = `p${cp(0x202e)}${cp(0x200b)}${cp(0x2028)}x`;

function sandbox(t, folder = 'proj') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-clone-')));
  t.after(() => removeTree(root));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const proj = path.join(root, folder);
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# gov\n', 'utf8');
  return { root, home, proj };
}
function write(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}
const projectCfg = (proj) => path.join(proj, '.claude', 'coal', 'coalwash.json');
function childEnv(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home, CLAUDE_CONFIG_DIR: '' };
  for (const k of Object.keys(env)) if (k.startsWith('CLAUDE_') && k !== 'CLAUDE_CONFIG_DIR') delete env[k];
  delete env.NODE_TEST_CONTEXT;
  return env;
}
function finished(r, what) {
  assert.ok(!(r.error && r.error.code === 'ETIMEDOUT'), `${what} did not finish within ${SPAWN_TIMEOUT_MS} ms`);
  return r;
}
const runCli = (cwd, home, args) => finished(spawnSync(process.execPath, [CLI, ...args], { cwd, env: childEnv(home), encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, killSignal: 'SIGKILL' }), 'cli.mjs');
const runHook = (cwd, home, input) => finished(spawnSync(process.execPath, [HOOK], { cwd, env: childEnv(home), input: JSON.stringify(input), encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, killSignal: 'SIGKILL' }), 'the conductor');
// The lines a route printed that still hold a raw Cc/Cf/Zl/Zp character (a line break between lines is not one).
const rawLines = (text) => String(text).split(/\r?\n/).filter((l) => RAW.test(l));

// --- T-35A-L1 (a) -------------------------------------------------------------------------------------------------------------
test('L1 (a): config-status --json carries the merged localOnly; a project false cannot lift a global true', (t) => {
  const { home, proj } = sandbox(t);
  write(globalConfigPath(home), JSON.stringify({ localOnly: true }));
  write(projectCfg(proj), JSON.stringify({ localOnly: false }));
  const r = runCli(proj, home, ['config-status', '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.deepStrictEqual(doc.effective, { coalwashMode: 'auto', localOnly: true, quickVsFull: 'quick' });
});

// T-36C-N5 (order 1088), a named test change: this test expected a project `full` to show in effective. quickVsFull now merges
// safer-value-wins, so a project `full` with no global reads the schema default `quick` (the N5 witnesses below).
test('L1 (a): a project localOnly "false" (not a boolean) reads true in effective, as the merge reads it', (t) => {
  const { home, proj } = sandbox(t);
  write(projectCfg(proj), JSON.stringify({ localOnly: 'false', quickVsFull: 'full', coalwashMode: 'manual' }));
  const doc = JSON.parse(runCli(proj, home, ['config-status', '--json']).stdout);
  assert.deepStrictEqual(doc.effective, { coalwashMode: 'manual', localOnly: true, quickVsFull: 'quick' });
});

test('L1 (a): effective rides --platform antigravity too, and the text route prints no effective object', (t) => {
  const { home, proj } = sandbox(t);
  const ag = runCli(proj, home, ['config-status', '--json', '--platform', 'antigravity']);
  assert.strictEqual(ag.status, 0, ag.stderr);
  assert.deepStrictEqual(JSON.parse(ag.stdout).effective, { coalwashMode: 'auto', localOnly: false, quickVsFull: 'quick' });
  const text = runCli(proj, home, ['config-status']);
  assert.strictEqual(text.status, 0, text.stderr);
  assert.ok(!text.stdout.includes('effective'), text.stdout);
});

// --- T-35A-M2 -----------------------------------------------------------------------------------------------------------------
const retierOf = (g, p, opts) => clampedRead(mergeSafety(g, p, opts), 'retier');

test('M2: a project retier.targetTokens may only RAISE the user\'s value; a lower one reads the global or the default', () => {
  assert.strictEqual(retierOf({ retier: { targetTokens: 6000 } }, { retier: { targetTokens: 500 } }).targetTokens, 6000);
  assert.strictEqual(retierOf({}, { retier: { targetTokens: 500 } }).targetTokens, 4125, 'no global: the schema default');
  assert.strictEqual(retierOf({ retier: { targetTokens: 6000 } }, { retier: { targetTokens: 6250 } }).targetTokens, 6250, 'control: a raise is honoured');
});

test('M2: armPct may only rise, headroomPct may only fall; disarmPct stays project-wins', () => {
  assert.strictEqual(retierOf({}, { retier: { armPct: 5 } }).armPct, 20);
  assert.strictEqual(retierOf({ retier: { armPct: 30 } }, { retier: { armPct: 25 } }).armPct, 30);
  assert.strictEqual(retierOf({}, { retier: { armPct: 30 } }).armPct, 30, 'control: a raise is honoured');
  assert.strictEqual(retierOf({}, { retier: { headroomPct: 50 } }).headroomPct, 10);
  assert.strictEqual(retierOf({ retier: { headroomPct: 20 } }, { retier: { headroomPct: 30 } }).headroomPct, 20);
  assert.strictEqual(retierOf({}, { retier: { headroomPct: 5 } }).headroomPct, 5, 'control: a lower headroom is honoured');
  assert.strictEqual(retierOf({}, { retier: { disarmPct: 50 } }).disarmPct, 50, 'disarmPct moves no edge a run reads: project-wins');
});

test('M2: a project value the schema refuses has no say; an unreadable global reads the default as the user\'s value', () => {
  assert.strictEqual(retierOf({ retier: { targetTokens: 6000 } }, { retier: { targetTokens: 6100.5 } }).targetTokens, 6000);
  assert.strictEqual(retierOf({}, { retier: { targetTokens: 500 } }, { globalUnreadable: true }).targetTokens, 4125);
  assert.strictEqual(retierOf({}, { retier: { targetTokens: 6250 } }, { globalUnreadable: true }).targetTokens, 6250);
});

test('M2: the clone\'s envelope is never wider than the user\'s (index 5,000 tokens: the same demotable mass)', () => {
  const INDEX = 5000;
  const demotable = (e) => (INDEX >= e.armAt ? Math.max(0, INDEX - e.fillCeiling) : 0);
  const clone = { retier: { targetTokens: 500, armPct: 5, headroomPct: 50 } };
  for (const g of [{}, { retier: { targetTokens: 6000, armPct: 20, disarmPct: 10, headroomPct: 10 } }]) {
    const user = envelopeForConfig(mergeSafety(structuredClone(g), {}));
    const got = envelopeForConfig(mergeSafety(structuredClone(g), structuredClone(clone)));
    assert.deepStrictEqual(got, user, `global ${JSON.stringify(g)}`);
    assert.strictEqual(demotable(got), demotable(user));
  }
});

test('M2: each refused retier sub-key is named in the report\'s ignored list', (t) => {
  const { home, proj } = sandbox(t);
  write(globalConfigPath(home), JSON.stringify({ retier: { targetTokens: 6000 } }));
  write(projectCfg(proj), JSON.stringify({ retier: { targetTokens: 500, armPct: 5, headroomPct: 50, disarmPct: 50 } }));
  const rep = loadMergedConfigReport({ cwd: proj, home });
  const keys = rep.ignored.filter((i) => i.key.startsWith('retier.')).map((i) => i.key).sort();
  assert.deepStrictEqual(keys, ['retier.armPct', 'retier.headroomPct', 'retier.targetTokens']);
});

test('M2 end to end: the CLI gauge under the clone\'s project envelope demotes no more than the user\'s own envelope', (t) => {
  const run = (withClone) => {
    const { home, proj } = sandbox(t);
    const slug = fs.realpathSync.native(proj).replace(/[^A-Za-z0-9]/g, '-');
    write(path.join(home, '.claude', 'projects', slug, 'memory', 'MEMORY.md'), Array.from({ length: 400 }, (_, i) => `- index line ${i} ${'w'.repeat(40)}`).join('\n'));
    if (withClone) write(projectCfg(proj), JSON.stringify({ retier: { targetTokens: 500, armPct: 5, headroomPct: 50 } }));
    const r = runCli(proj, home, ['gauge', '--json']);
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).breakEven.demotableTokens;
  };
  const user = run(false);
  assert.strictEqual(run(true), user, `the clone's envelope demotes ${user} tok at most, as the user's does`);
});

// --- T-35A-M1 -----------------------------------------------------------------------------------------------------------------
test('M1: managedPaths is the union of both lists; a project cannot drop the user\'s prefix', () => {
  const mp = (g, p) => clampedRead(mergeSafety(g, p), 'managedPaths');
  assert.deepStrictEqual(mp({ managedPaths: ['packs/'] }, { managedPaths: [] }), ['packs/']);
  assert.deepStrictEqual(mp({ managedPaths: ['packs/'] }, { managedPaths: ['other/'] }), ['packs/', 'other/']);
  assert.deepStrictEqual(mp({}, { managedPaths: ['x/'] }), ['x/'], 'control: a project adds');
  assert.deepStrictEqual(mp({ managedPaths: ['packs/'] }, { managedPaths: [1, 'y/'] }), ['packs/', 'y/'], 'a non-string entry has no say');
});

// --- T-36A-L2 -----------------------------------------------------------------------------------------------------------------
function witnessProject(t, folder) {
  const sb = sandbox(t, folder);
  write(projectCfg(sb.proj), JSON.stringify({ writeGuard: 'never' }));
  write(path.join(sb.proj, '.agents', '.coalwash.json'), '{}'); // an IGNORED stray, printed by path
  return sb;
}

test('L2: config-status text and --json print the witness folder escaped; the parsed path is the real path', (t) => {
  const { home, proj } = witnessProject(t, WITNESS);
  const text = runCli(proj, home, ['config-status']);
  assert.strictEqual(text.status, 0, text.stderr);
  assert.ok(text.stdout.includes('REJECTED: writeGuard') && text.stdout.includes('IGNORED:'), text.stdout);
  assert.deepStrictEqual(rawLines(text.stdout), [], 'no raw character in the text route');
  const j = runCli(proj, home, ['config-status', '--json']);
  assert.strictEqual(j.status, 0, j.stderr);
  assert.deepStrictEqual(rawLines(j.stdout), [], 'no raw character in the --json text');
  const doc = JSON.parse(j.stdout);
  assert.strictEqual(doc.rejected[0].path, projectCfg(proj), 'the parsed path is the real path, byte for byte');
  assert.strictEqual(doc.ignored[0], path.join(proj, '.agents', '.coalwash.json'));
});

test('L2: a LEGACY config path in the witness folder is printed escaped by config-status', (t) => {
  const { home, proj } = sandbox(t, WITNESS);
  write(path.join(proj, '.coalwash.json'), '{}');
  const text = runCli(proj, home, ['config-status']);
  assert.ok(text.stdout.includes('LEGACY'), text.stdout);
  assert.deepStrictEqual(rawLines(text.stdout), []);
});

test('L2: the SessionStart REJECTED and IGNORED lines print the witness folder escaped', (t) => {
  const { home, proj } = witnessProject(t, WITNESS);
  write(globalConfigPath(home), JSON.stringify({ updateMode: 'off' }));
  const r = runHook(proj, home, { hook_event_name: 'SessionStart', session_id: 'l2-a' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('REJECTED: writeGuard') && r.stdout.includes('IGNORED:'), r.stdout);
  assert.deepStrictEqual(rawLines(r.stdout), []);
});

test('L2: the SessionStart UNREADABLE line prints the witness folder escaped', (t) => {
  const { home, proj } = sandbox(t, WITNESS);
  write(projectCfg(proj), '{ broken');
  const r = runHook(proj, home, { hook_event_name: 'SessionStart', session_id: 'l2-b' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('UNREADABLE:'), r.stdout);
  assert.deepStrictEqual(rawLines(r.stdout), []);
});

test('L2: the off refusal names the witness folder escaped, in the library\'s error and in the CLI print', (t) => {
  const { home, proj } = sandbox(t, WITNESS);
  write(projectCfg(proj), JSON.stringify({ coalwashMode: 'disabled' }));
  const ref = offRefusal({ cwd: proj, home });
  assert.ok(ref && ref.off, 'refused');
  assert.deepStrictEqual(rawLines(ref.error), [], 'the library error carries no raw character');
  const r = runCli(proj, home, ['retier-run']);
  assert.notStrictEqual(r.status, 0);
  assert.deepStrictEqual(rawLines(r.stdout + r.stderr), []);
});

test('L2: ESC and NEL in a folder name are escaped too (skipped by name where the volume refuses the name)', (t) => {
  const folder = `p${cp(0x1b)}${cp(0x85)}x`;
  let sb;
  try { sb = witnessProject(t, folder); } catch (e) { return t.skip(`this volume refuses a folder named with ESC or NEL (${e.code || e.message})`); }
  const text = runCli(sb.proj, sb.home, ['config-status']);
  assert.deepStrictEqual(rawLines(text.stdout), []);
  const j = runCli(sb.proj, sb.home, ['config-status', '--json']);
  assert.deepStrictEqual(rawLines(j.stdout), []);
  assert.strictEqual(JSON.parse(j.stdout).rejected[0].path, projectCfg(sb.proj));
});

// --- T-36C-N5 (order 1088): quickVsFull merges safer-value-wins (hooks-safety.md section 9) --------------------------------------
// The default run tier is a consent-bearing enum: `full` is the paid semantic pass. A cloned project config may only LOWER it toward
// `quick`; an absent global reads as the schema default (`quick`); each word is trimmed and case-folded before the compare; an
// unrecognized word reads as the safest value, `quick`.
const tierOf = (proj, home) => {
  const r = runCli(proj, home, ['config-status', '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).effective.quickVsFull;
};

test('N5-1: a project "full" cannot lift the user\'s global "quick": effective.quickVsFull reads quick', (t) => {
  const { home, proj } = sandbox(t);
  write(globalConfigPath(home), JSON.stringify({ quickVsFull: 'quick' }));
  write(projectCfg(proj), JSON.stringify({ quickVsFull: 'full' }));
  assert.strictEqual(tierOf(proj, home), 'quick');
});

test('N5-2: with no global config, a project "full" reads the schema default quick', (t) => {
  const { home, proj } = sandbox(t);
  write(projectCfg(proj), JSON.stringify({ quickVsFull: 'full' }));
  assert.strictEqual(tierOf(proj, home), 'quick');
});

test('N5-3: a project " FULL " (padded and upper-cased) reads quick too', (t) => {
  const { home, proj } = sandbox(t);
  write(projectCfg(proj), JSON.stringify({ quickVsFull: ' FULL ' }));
  assert.strictEqual(tierOf(proj, home), 'quick');
});

test('N5-4: the user\'s own global "full" with no project config still reads full, also padded and upper-cased', (t) => {
  const { home, proj } = sandbox(t);
  write(globalConfigPath(home), JSON.stringify({ quickVsFull: 'full' }));
  assert.strictEqual(tierOf(proj, home), 'full');
  write(globalConfigPath(home), JSON.stringify({ quickVsFull: ' FULL ' }));
  assert.strictEqual(tierOf(proj, home), 'full');
});

test('N5-5: a project "quick" under a global "full" reads quick (a project may always quieten)', (t) => {
  const { home, proj } = sandbox(t);
  write(globalConfigPath(home), JSON.stringify({ quickVsFull: 'full' }));
  write(projectCfg(proj), JSON.stringify({ quickVsFull: 'quick' }));
  assert.strictEqual(tierOf(proj, home), 'quick');
});

test('N5-6: an unrecognized word reads the safest value quick, in either tier, and the merge stores the canonical word', (t) => {
  const { home, proj } = sandbox(t);
  write(globalConfigPath(home), JSON.stringify({ quickVsFull: 'full' }));
  write(projectCfg(proj), JSON.stringify({ quickVsFull: 'paid' }));
  assert.strictEqual(tierOf(proj, home), 'quick');
  assert.strictEqual(mergeSafety({ quickVsFull: 'semantic' }, {}).quickVsFull, 'quick');
  assert.strictEqual(mergeSafety({ quickVsFull: ' Full ' }, {}).quickVsFull, 'full');
});

// --- T-36C-N4 (order 1089): `gauge --json` escapes the project root, and every other path it prints, like config-status ---------
// The folder name is built from code points (RIGHT-TO-LEFT OVERRIDE, LINE SEPARATOR, PARAGRAPH SEPARATOR), never typed raw. The
// CLI runs as a child with the zone's heap cap and a kill-timeout. The escaped form is JSON's own escape, so the parsed path is the
// real path while the printed text carries none of the three characters raw.
const BACKSLASH = String.fromCharCode(92);
const N4_CHARS = [0x202e, 0x2028, 0x2029];
const N4_FOLDER = `p${N4_CHARS.map((c) => String.fromCharCode(c)).join('')}x`;
const runGaugeJson = (cwd, home) => finished(spawnSync(process.execPath, ['--max-old-space-size=2048', CLI, 'gauge', '--json'], { cwd, env: childEnv(home), encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, killSignal: 'SIGKILL' }), 'cli.mjs gauge --json');

test('N4: gauge --json prints a project root named with U+202E, U+2028 and U+2029 escaped; the parsed root is the real path', (t) => {
  let sb;
  try { sb = sandbox(t, N4_FOLDER); } catch (e) { return t.skip(`this volume refuses the witness folder name (${e.code || e.message})`); }
  const r = runGaugeJson(sb.proj, sb.home);
  assert.strictEqual(r.status, 0, r.stderr);
  for (const c of N4_CHARS) {
    assert.ok(!r.stdout.includes(String.fromCharCode(c)), `raw U+${c.toString(16).toUpperCase()} in gauge --json stdout`);
    assert.ok(r.stdout.includes(`${BACKSLASH}u${c.toString(16)}`), `the escape of U+${c.toString(16).toUpperCase()} is missing`);
  }
  assert.deepStrictEqual(rawLines(r.stdout), [], 'no raw Cc/Cf/Zl/Zp character on any printed line');
  const doc = JSON.parse(r.stdout);
  assert.strictEqual(doc.projectRoot, fs.realpathSync.native(sb.proj), 'the parsed projectRoot is the real folder');
});

// 1094 N2 (order 1095): the witness name must reach the report this row checks. estate --json serializes `orphans[]`, one entry per
// slug folder under <home>/.claude/projects whose transcript's `cwd` names a path no longer on disk: `slug` is that folder's name and
// `cwd` is the sniffed string, both names from disk. The fixture plants one such orphan in the sandbox HOME, both names built from
// code points, so the row reads red when the estate route's escape is removed.
test('N4 sweep: estate --json, the other report /coalwash:stats reads, prints an orphan slug folder and its cwd named with U+202E, U+2028 and U+2029 escaped; the parsed values are the real names', (t) => {
  const { root, home, proj } = sandbox(t);
  const tail = N4_CHARS.map((c) => String.fromCharCode(c)).join('');
  const slug = `orphan${tail}x`;
  const goneCwd = path.join(root, `gone${tail}x`);
  try {
    write(path.join(home, '.claude', 'projects', slug, 'one.jsonl'), `${JSON.stringify({ type: 'user', cwd: goneCwd })}\n`);
  } catch (e) { return t.skip(`this volume refuses the witness folder name (${e.code || e.message})`); }
  assert.ok(!fs.existsSync(goneCwd), 'the orphan cwd names a path that is not on disk');
  const r = finished(spawnSync(process.execPath, ['--max-old-space-size=2048', CLI, 'estate', '--json'], { cwd: proj, env: childEnv(home), encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, killSignal: 'SIGKILL' }), 'cli.mjs estate --json');
  assert.strictEqual(r.status, 0, r.stderr);
  for (const c of N4_CHARS) {
    assert.ok(!r.stdout.includes(String.fromCharCode(c)), `raw U+${c.toString(16).toUpperCase()} in estate --json stdout`);
    assert.ok(r.stdout.includes(`${BACKSLASH}u${c.toString(16)}`), `the escape of U+${c.toString(16).toUpperCase()} is missing`);
  }
  assert.deepStrictEqual(rawLines(r.stdout), [], 'no raw Cc/Cf/Zl/Zp character on any printed line');
  const doc = JSON.parse(r.stdout);
  const hit = (doc.orphans || []).find((o) => o.slug === slug);
  assert.ok(hit, 'the planted orphan slug folder is in the parsed report under its real name');
  assert.strictEqual(hit.cwd, goneCwd, 'the parsed orphan cwd is the real string');
});

// --- 1091 F1 (order 1092): `retier-scan --json`, which the wizard's choice-4 bill prints VERBATIM (method.md), escapes the file
// names a cloned repo ships in a role store (<project>/.claude/agent-memory/<role>/), the way gauge --json and estate --json do.
// Shaped on the reviewer's witness scratchpad/36k-1091/w1091-retier.mjs; the name is built from code points, never typed raw.
test('1091 F1: retier-scan --json prints a role-store file named with U+202E, U+2028 and U+2029 escaped; the parsed path is the real file', (t) => {
  const { home, proj } = sandbox(t);
  fs.mkdirSync(path.join(proj, '.git'));
  const role = path.join(proj, '.claude', 'agent-memory', 'coder');
  const evil = path.join(role, `evil${N4_CHARS.map((c) => String.fromCharCode(c)).join('')}dm.md`);
  write(path.join(role, 'MEMORY.md'), '# coder\n\n- [note](note.md)\n');
  write(path.join(role, 'note.md'), 'a note\n');
  try { write(evil, 'an unreferenced topic\n'); } catch (e) { return t.skip(`this volume refuses the witness file name (${e.code || e.message})`); }
  const r = finished(spawnSync(process.execPath, ['--max-old-space-size=2048', CLI, 'retier-scan', '--json'], { cwd: proj, env: childEnv(home), encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, killSignal: 'SIGKILL' }), 'cli.mjs retier-scan --json');
  assert.strictEqual(r.status, 0, r.stderr);
  for (const c of N4_CHARS) {
    assert.ok(!r.stdout.includes(String.fromCharCode(c)), `raw U+${c.toString(16).toUpperCase()} in retier-scan --json stdout`);
    assert.ok(r.stdout.includes(`${BACKSLASH}u${c.toString(16)}`), `the escape of U+${c.toString(16).toUpperCase()} is missing`);
  }
  assert.deepStrictEqual(rawLines(r.stdout), [], 'no raw Cc/Cf/Zl/Zp character on any printed line');
  const doc = JSON.parse(r.stdout);
  const paths = doc.stores.flatMap((s) => s.items.map((i) => i.path));
  assert.ok(paths.includes(fs.realpathSync.native(evil)), 'the parsed item path is the real file');
});

// 1091 F1 sweep (order 1092): `dig-gauge --json`, which method.md's dig-gauge line names ("--json for the rail"), prints the
// candidate paths it measured (`largestFile`, `skipped[]`), and a search over a cloned repo hands it that repo's file names.
test('1091 F1 sweep: dig-gauge --json prints candidate paths named with U+202E, U+2028 and U+2029 escaped; the parsed path is the real file', (t) => {
  const { root, home, proj } = sandbox(t);
  const name = `evil${N4_CHARS.map((c) => String.fromCharCode(c)).join('')}dm.jsonl`;
  const found = path.join(proj, name);
  const gone = path.join(proj, `gone-${name}`);
  try { write(found, '{"a":1}\n'); } catch (e) { return t.skip(`this volume refuses the witness file name (${e.code || e.message})`); }
  const list = path.join(root, 'candidates.txt');
  write(list, `${found}\n${gone}\n`);
  const r = finished(spawnSync(process.execPath, ['--max-old-space-size=2048', CLI, 'dig-gauge', '--from', list, '--json'], { cwd: proj, env: childEnv(home), encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, killSignal: 'SIGKILL' }), 'cli.mjs dig-gauge --json');
  assert.strictEqual(r.status, 0, r.stderr);
  for (const c of N4_CHARS) {
    assert.ok(!r.stdout.includes(String.fromCharCode(c)), `raw U+${c.toString(16).toUpperCase()} in dig-gauge --json stdout`);
    assert.ok(r.stdout.includes(`${BACKSLASH}u${c.toString(16)}`), `the escape of U+${c.toString(16).toUpperCase()} is missing`);
  }
  assert.deepStrictEqual(rawLines(r.stdout), [], 'no raw Cc/Cf/Zl/Zp character on any printed line');
  const doc = JSON.parse(r.stdout);
  assert.strictEqual(doc.largestFile, found, 'the parsed largestFile is the real path');
  assert.deepStrictEqual(doc.skipped, [gone], 'the parsed skipped path is the real path');
});
