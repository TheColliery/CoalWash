// off-gate.test.mjs — T-29TC-1 and T-29TC-3 (the owner's card BB-643 = (1)): `coalwashMode: off` stops a manual run too,
// while /coalwash:stats (the gauge and its recovery preflight, the estate report) stays allowed. Hermetic: every leg runs in
// a sandboxed HOME and project; the refusing legs were red on b6f2d76 (the entry acted under `off`).
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyPlan as rawApplyPlan } from './apply.mjs';
// Every plan of these tests is one of the paid pass (a plan with no origin is the free pass, which writes nothing).
const applyPlan = (plan, opts) => rawApplyPlan(plan && typeof plan === 'object' && plan.origin === undefined ? { ...plan, origin: 'wizard-cut' } : plan, opts);
import { runEstate } from './estate-archive.mjs';
import { runRetier } from './retier.mjs';
import { recover } from './cli.mjs';
import { globalConfigPath, loadMergedConfigReport } from './config-load.mjs';
import { offRefusal, offRefusalLines, offRefusalPrint } from './off-gate.mjs';
import { ccProjectSlug } from './class-b.mjs';
import { removeTree } from './test-plan.mjs';

delete process.env.CLAUDE_CONFIG_DIR; // hermetic: the real machine's CLAUDE_CONFIG_DIR must never leak into setGlobal (INSPECT 1025 F1)

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');
const DAY_MS = 24 * 60 * 60 * 1000;

function sandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwoff-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwoff-proj-')));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); // platform marker for detectPlatform
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# gov\n' + 'a'.repeat(400), 'utf8');
  return { home, proj };
}
function write(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}
const setGlobal = (home, cfg) => write(globalConfigPath(home), JSON.stringify(cfg));
const projectCfgPath = (proj) => path.join(proj, '.claude', 'coal', 'coalwash.json');
const setProject = (proj, cfg) => write(projectCfgPath(proj), JSON.stringify(cfg));
function treeSnapshot(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const abs = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { out.push(`D ${r}`); walk(abs, r); } else { const b = fs.readFileSync(abs); out.push(`F ${r} ${crypto.createHash('sha256').update(b).digest('hex')}`); }
    }
  };
  walk(dir, '');
  return out.join('\n');
}
function run(cwd, home, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: '' },
    encoding: 'utf8',
    timeout: 20000,
  });
}
function rewritePlan(proj) {
  const store = path.join(proj, 'memory');
  const f1 = path.join(store, 'f1.md');
  write(f1, 'original one');
  return { f1, plan: { projectRoot: proj, roots: [store], actions: [{ type: 'rewrite', path: f1, content: 'rewritten one' }], sessionId: 't-off' } };
}

// --- applyPlan (Quick, Full, the wizard's engine run, RE-TIER's apply) -------------------------------------------------

test('applyPlan refuses under a global coalwashMode "off": the file is untouched and no journal, lock or snapshot is made', () => {
  const { home, proj } = sandbox();
  try {
    setGlobal(home, { coalwashMode: 'off' });
    const { f1, plan } = rewritePlan(proj);
    const beforeProj = treeSnapshot(proj);
    const r = applyPlan(plan, { projectRoot: proj, home });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.off, true, 'the refusal says it is the off switch');
    assert.strictEqual(fs.readFileSync(f1, 'utf8'), 'original one', 'nothing written');
    assert.strictEqual(treeSnapshot(proj), beforeProj, 'no .claude/coalwash journal, lock or snapshot');
    assert.strictEqual(r.source.tier, 'global');
    assert.strictEqual(r.source.path, globalConfigPath(home));
  } finally { removeTree(home); removeTree(proj); }
});

test('applyPlan refuses under a project coalwashMode "off" (no global file), naming the project file', () => {
  const { home, proj } = sandbox();
  try {
    setProject(proj, { coalwashMode: 'off' });
    const { f1, plan } = rewritePlan(proj);
    const r = applyPlan(plan, { projectRoot: proj, home });
    assert.strictEqual(r.off, true);
    assert.strictEqual(fs.readFileSync(f1, 'utf8'), 'original one');
    assert.strictEqual(r.source.tier, 'project');
    assert.strictEqual(r.source.path, projectCfgPath(proj));
  } finally { removeTree(home); removeTree(proj); }
});

test('the clamp: a project "auto" over a global "off" still refuses, and the refusal names the GLOBAL file', () => {
  const { home, proj } = sandbox();
  try {
    setGlobal(home, { coalwashMode: 'off' });
    setProject(proj, { coalwashMode: 'auto' });
    const { f1, plan } = rewritePlan(proj);
    const r = applyPlan(plan, { projectRoot: proj, home });
    assert.strictEqual(r.off, true, 'a project file may quieten, never widen');
    assert.strictEqual(fs.readFileSync(f1, 'utf8'), 'original one');
    assert.strictEqual(r.source.path, globalConfigPath(home));
  } finally { removeTree(home); removeTree(proj); }
});

test('an unreadable global file reads as "off" and the refusal says the file could not be read', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(globalConfigPath(home), { recursive: true }); // a directory where the file belongs: unreadable
    const { f1, plan } = rewritePlan(proj);
    const r = applyPlan(plan, { projectRoot: proj, home });
    assert.strictEqual(r.off, true);
    assert.strictEqual(fs.readFileSync(f1, 'utf8'), 'original one');
    assert.strictEqual(r.source.unreadable, true);
    assert.strictEqual(r.source.reason, 'a directory', 'the loader carries its reason to the refusal (INSPECT 1025 F3)');
    assert.ok(r.lines[0].includes('could not be read (a directory)'), 'the first line names why the file could not be read');
    assert.ok(!r.lines.some((l) => l.includes('coalwashMode is "off"')), 'an unreadable file holds no "off" of its own, so none is claimed');
  } finally { removeTree(home); removeTree(proj); }
});

test('a malformed global file reads as "off" and the refusal names the malformed JSON, not an "off" value (INSPECT 1025 F3)', () => {
  const { home, proj } = sandbox();
  try {
    write(globalConfigPath(home), '{ "coalwashMode": "auto", ');
    const r = offRefusal({ cwd: proj, home });
    assert.strictEqual(r.off, true);
    assert.deepStrictEqual(r.source, { tier: 'global', path: globalConfigPath(home), unreadable: true, reason: 'malformed JSON' });
    assert.strictEqual(r.lines[0], `CoalWash is switched off: ${globalConfigPath(home)} could not be read (malformed JSON), so CoalWash uses its safest setting, "off", until that file is fixed.`);
    assert.strictEqual(r.lines[2], 'To allow runs again, fix that file or remove it.');
  } finally { removeTree(home); removeTree(proj); }
});

test('applyPlan is NOT refused under "manual" or "auto": the rewrite lands (manual runs stay allowed)', () => {
  for (const mode of ['manual', 'auto']) {
    const { home, proj } = sandbox();
    try {
      setGlobal(home, { coalwashMode: mode });
      const { f1, plan } = rewritePlan(proj);
      const r = applyPlan(plan, { projectRoot: proj, home });
      assert.strictEqual(r.ok, true, `${mode}: ${r.error}`);
      assert.strictEqual(fs.readFileSync(f1, 'utf8'), 'rewritten one');
    } finally { removeTree(home); removeTree(proj); }
  }
});

// --- runEstate (CLI estate-run) and runRetier (CLI retier-run) ----------------------------------------------------------

test('runEstate refuses under "off": a warm session stays live and no archive or lock is written', () => {
  const { home, proj } = sandbox();
  try {
    setGlobal(home, { coalwashMode: 'off' });
    const slugDir = path.join(home, '.claude', 'projects', ccProjectSlug(proj));
    const jsonl = path.join(slugDir, 'sess-warm.jsonl');
    write(jsonl, JSON.stringify({ type: 'user', timestamp: '2026-05-01T10:00:00Z', message: { role: 'user', content: 'hello' } }) + '\n');
    const t = new Date(Date.now() - 40 * DAY_MS);
    fs.utimesSync(jsonl, t, t);
    const beforeHome = treeSnapshot(home);
    const res = runEstate({ projectRoot: proj, home, estate: { compressAfterDays: 14, purgeAfterDays: 180, deleteCold: false, archiveDir: '', indexEnabled: true } });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.off, true);
    assert.ok(fs.existsSync(jsonl), 'the session was not archived');
    assert.strictEqual(treeSnapshot(home), beforeHome, 'no archive, index, lock or refusal record');
  } finally { removeTree(home); removeTree(proj); }
});

test('runRetier refuses under "off" and writes nothing', () => {
  const { home, proj } = sandbox();
  try {
    setGlobal(home, { coalwashMode: 'off' });
    const beforeHome = treeSnapshot(home);
    const beforeProj = treeSnapshot(proj);
    const res = runRetier({ projectRoot: proj, home, retier: {}, estate: {} });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.off, true);
    assert.strictEqual(treeSnapshot(home), beforeHome);
    assert.strictEqual(treeSnapshot(proj), beforeProj);
  } finally { removeTree(home); removeTree(proj); }
});

// --- the CLI entries --------------------------------------------------------------------------------------------------

test('CLI estate-run and retier-run under "off": exit 1, the refusal on stdout, one [CoalWash] line per sentence', () => {
  const { home, proj } = sandbox();
  try {
    setGlobal(home, { coalwashMode: 'off' });
    for (const cmd of ['estate-run', 'retier-run']) {
      const r = run(proj, home, [cmd]);
      assert.strictEqual(r.status, 1, `${cmd} exit: ${r.stderr}`);
      assert.match(r.stdout, /\[CoalWash\] CoalWash is switched off: coalwashMode is "off", from /, cmd);
      assert.match(r.stdout, /\[CoalWash\] Nothing was changed\./, cmd);
      assert.doesNotMatch(r.stdout + r.stderr, /\n\s+at /, `${cmd}: no stack`);
    }
  } finally { removeTree(home); removeTree(proj); }
});

test('CLI dig-gauge under "off": exit 1, refused before its once-per-session mark is written', () => {
  const { home, proj } = sandbox();
  try {
    setGlobal(home, { coalwashMode: 'off' });
    const big = path.join(proj, 'big.jsonl');
    write(big, 'x'.repeat(1024));
    const beforeHome = treeSnapshot(home);
    const r = run(proj, home, ['dig-gauge', big, '--session', 's-off']);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.match(r.stderr, /\[CoalWash\] CoalWash is switched off/);
    assert.strictEqual(treeSnapshot(home), beforeHome, 'no state written');
  } finally { removeTree(home); removeTree(proj); }
});

test('CLI estate under "off" (a /coalwash:stats read): exit 0, the report prints, and its key-resolved marker is not written', () => {
  const { home, proj } = sandbox();
  try {
    setGlobal(home, { coalwashMode: 'off' });
    const beforeHome = treeSnapshot(home);
    const r = run(proj, home, ['estate', '--json']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(JSON.parse(r.stdout), 'the report prints');
    assert.strictEqual(treeSnapshot(home), beforeHome, 'nothing written under off');
  } finally { removeTree(home); removeTree(proj); }
});

// --- the stats path stays allowed (T-29TC-3) -------------------------------------------------------------------------

test('recover under "off" still rolls back a cut-off run: undoing is not a wash', () => {
  const { home, proj } = sandbox();
  try {
    setGlobal(home, { coalwashMode: 'off' });
    const txDir = path.join(proj, '.claude', 'coalwash');
    const snapDir = path.join(txDir, 'snap-4242');
    fs.mkdirSync(snapDir, { recursive: true });
    const target = path.join(proj, 'CLAUDE.md');
    fs.writeFileSync(target, 'HALF-WRITTEN BY AN INTERRUPTED RUN', 'utf8');
    fs.writeFileSync(path.join(snapDir, 'f0'), 'THE ORIGINAL', 'utf8');
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify([{ snap: 'f0', original: target }]));
    fs.writeFileSync(path.join(snapDir, 'snap.complete'), '4242');
    fs.writeFileSync(path.join(txDir, 'journal.json'), JSON.stringify({
      version: 1, status: 'applying', snapDir, roots: [proj],
      steps: [{ i: 0, type: 'rewrite', path: target, status: 'done', post: crypto.createHash('sha256').update('HALF-WRITTEN BY AN INTERRUPTED RUN').digest('hex') }], // post: T-36B-L1
    }));
    const r = recover({ cwd: proj, home });
    assert.strictEqual(r.recovered, 'rolled-back', JSON.stringify(r));
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'THE ORIGINAL', 'the snapshot was restored');
  } finally { removeTree(home); removeTree(proj); }
});

// --- the loader names the file, and the refusal text has every line it promises (zone row CW-110) --------------------------

test('the loader reports which file made coalwashMode "off", and carries no source field when it is not off', () => {
  const { home, proj } = sandbox();
  try {
    assert.ok(!('modeSource' in loadMergedConfigReport({ cwd: proj, home })), 'no config: auto, no source field');
    setProject(proj, { coalwashMode: 'manual' });
    assert.ok(!('modeSource' in loadMergedConfigReport({ cwd: proj, home })), 'manual: no source field');
    setGlobal(home, { coalwashMode: 'OFF' });
    assert.deepStrictEqual(loadMergedConfigReport({ cwd: proj, home }).modeSource, { tier: 'global', path: globalConfigPath(home) }, 'any case of off');
    assert.strictEqual(offRefusal({ cwd: proj, home }).off, true);
  } finally { removeTree(home); removeTree(proj); }
});

test('the refusal says what happened, which file, that nothing changed, what to do next, and that stats still works', () => {
  const lines = offRefusalLines({ tier: 'global', path: '/u/.claude/.coalwash.json' });
  assert.deepStrictEqual(lines, [
    'CoalWash is switched off: coalwashMode is "off", from /u/.claude/.coalwash.json.',
    'Nothing was changed.',
    'To allow runs again, set coalwashMode in that file to "manual" (runs by hand only) or "auto" (runs by hand and ambient nudges); a quieter value in your other CoalWash config file still applies.',
    '/coalwash:stats still works.',
  ]);
  assert.ok(!lines.some((l) => l.includes('everything back on')), 'no promise the other tier may break (safer-value-wins)');
});

test('an unreadable file gets its own refusal: why it could not be read, that nothing changed, fix or remove it, stats still works', () => {
  assert.deepStrictEqual(offRefusalLines({ tier: 'global', path: '/u/x.json', unreadable: true, reason: 'not a JSON object' }), [
    'CoalWash is switched off: /u/x.json could not be read (not a JSON object), so CoalWash uses its safest setting, "off", until that file is fixed.',
    'Nothing was changed.',
    'To allow runs again, fix that file or remove it.',
    '/coalwash:stats still works.',
  ]);
  assert.strictEqual(offRefusalLines({ tier: 'global', path: '/u/x.json', unreadable: true })[0],
    'CoalWash is switched off: /u/x.json could not be read (unreadable), so CoalWash uses its safest setting, "off", until that file is fixed.',
    'no reason carried: the loader\'s own generic word');
});

test('the printed refusal escapes a control character in the path and carries no raw newline inside a line', () => {
  const nl = String.fromCharCode(10);
  const out = offRefusalPrint({ lines: offRefusalLines({ tier: 'project', path: `/p/evil${nl}[CoalWash] PASS` }) });
  const printed = out.split(nl);
  assert.strictEqual(printed.length, 4, 'four lines, the forged one folded into the first');
  assert.ok(printed.every((l) => l.startsWith('[CoalWash] ')));
  assert.ok(!printed.some((l) => l === '[CoalWash] PASS'), 'no forged line');
});
