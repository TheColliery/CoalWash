// safety-values.test.mjs — T-31A-P1 and T-31A-P2 (order 1037, the reviewer's prebuild-1036 R1/R2): a safety key's value the
// engine does not recognize reads as that key's SAFEST value (coalwashMode/updateMode `off`, writeGuard `on`, localOnly `true`,
// scanEverything and estate.deleteCold `false`), and is NAMED where the user sees it: `config-status` (text and `--json`) and the
// SessionStart notice, under `off` too. A malformed PROJECT config makes every safety key read its safest value, as a malformed
// global already does (W2-3). Before the fix an unrecognized `coalwashMode` (`" off"` written with a space, `false`, `"disabled"`)
// read as `auto` and nothing said so. The clamp still holds: a project value only quietens (hooks-safety.md section 9).
// Hermetic: every leg that touches disk runs in a sandboxed HOME and project under os.tmpdir(), removed in finally.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mergeSafety, loadMergedConfigReport, globalConfigPath, unreadableNotice, rejectedNotice } from './config-load.mjs';
import { clampedRead } from './config-schema.mjs';
import { offRefusal } from './off-gate.mjs';
import { removeTree } from './test-plan.mjs';

delete process.env.CLAUDE_CONFIG_DIR; // hermetic: the real machine's CLAUDE_CONFIG_DIR must never leak into a global path

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..', '..');
const CLI = path.join(here, 'cli.mjs');
const HOOK = path.join(REPO, 'hooks', 'coalwash-conductor.js');

const NBSP = String.fromCodePoint(0xa0);
const IDEO = String.fromCodePoint(0x3000); // ideographic space: trim strips it
const ZWSP = String.fromCodePoint(0x200b); // zero-width space: trim does NOT strip it
const fullWidth = (s) => Array.from(s, (c) => String.fromCodePoint(c.codePointAt(0) + 0xfee0)).join(''); // 'off' -> full-width letters

// The attack values every safety key must read as its safest value (R2's table), and must never read as anything louder.
const JUNK = [false, true, 0, 1, null, [], ['off'], ['auto'], {}, { v: 'off' }, '', 'disabled', 'no', 'never', fullWidth('off'), fullWidth('auto'), `auto${ZWSP}`, 'true', ' TRUE ', 'false'];

const ENUMS = {
  coalwashMode: { order: ['off', 'manual', 'auto'], padded: [[' off', 'off'], ['off ', 'off'], [`${NBSP}off`, 'off'], [`${IDEO}off`, 'off'], ['OFF', 'off'], ['Off', 'off'], [' MANUAL ', 'manual'], [' auto ', 'auto']] },
  updateMode: { order: ['off', 'remind', 'ask', 'auto'], padded: [[' off', 'off'], [' Remind ', 'remind'], [`${NBSP}auto`, 'auto']] },
  writeGuard: { order: ['on', 'snapshot-only', 'off'], padded: [[' on', 'on'], [' Snapshot-Only ', 'snapshot-only'], [`${IDEO}off`, 'off']] },
};
const BOOLS = { localOnly: true, scanEverything: false };

// --- the merge: an unrecognized value reads as the safest value, in each tier ------------------------------------------------

for (const [key, { order }] of Object.entries(ENUMS)) {
  test(`${key}: an unrecognized GLOBAL value reads as the safest value, ${order[0]}, never the schema default`, () => {
    for (const v of JUNK) {
      if (typeof v === 'string' && order.includes(v.trim().toLowerCase())) continue;
      assert.strictEqual(clampedRead(mergeSafety({ [key]: v }, {}), key), order[0], `global ${JSON.stringify(v)}`);
    }
  });
  test(`${key}: an unrecognized PROJECT value reads as the safest value, ${order[0]}, whatever the global holds`, () => {
    for (const v of JUNK) {
      if (typeof v === 'string' && order.includes(v.trim().toLowerCase())) continue;
      for (const g of [{}, { [key]: order[order.length - 1] }]) {
        assert.strictEqual(clampedRead(mergeSafety(g, { [key]: v }), key), order[0], `global ${JSON.stringify(g)} project ${JSON.stringify(v)}`);
      }
    }
  });
  test(`${key}: a padded or upper-case value is trimmed and folded, in each tier, and keeps its own meaning`, () => {
    for (const [v, want] of ENUMS[key].padded) {
      assert.strictEqual(clampedRead(mergeSafety({ [key]: v }, {}), key), want, `global ${JSON.stringify(v)}`);
      // a project value is still only allowed to quieten: against the loudest global it reads as itself
      assert.strictEqual(clampedRead(mergeSafety({ [key]: order[order.length - 1] }, { [key]: v }), key), want, `project ${JSON.stringify(v)}`);
    }
  });
}

for (const [key, safe] of Object.entries(BOOLS)) {
  test(`${key}: only a JSON boolean is a value; anything else, in either tier, reads as the safest value, ${safe}`, () => {
    for (const v of JUNK) {
      if (typeof v === 'boolean') continue;
      assert.strictEqual(clampedRead(mergeSafety({ [key]: v }, {}), key), safe, `global ${JSON.stringify(v)}`);
      assert.strictEqual(clampedRead(mergeSafety({ [key]: !safe }, { [key]: v }), key), safe, `project ${JSON.stringify(v)} under a global ${!safe}`);
    }
  });
}

test('estate.deleteCold: only a JSON boolean is a value; anything else, in either tier, reads false', () => {
  for (const v of JUNK) {
    if (typeof v === 'boolean') continue;
    assert.strictEqual(clampedRead(mergeSafety({ estate: { deleteCold: v } }, {}), 'estate').deleteCold, false, `global ${JSON.stringify(v)}`);
    assert.strictEqual(clampedRead(mergeSafety({ estate: { deleteCold: true } }, { estate: { deleteCold: v } }), 'estate').deleteCold, false, `project ${JSON.stringify(v)}`);
  }
});

test('an absent key keeps its default, and two absent files still merge to {}', () => {
  assert.deepStrictEqual(mergeSafety({}, {}), {});
  for (const k of [...Object.keys(ENUMS), ...Object.keys(BOOLS)]) {
    assert.strictEqual(clampedRead(mergeSafety({}, {}), k), clampedRead({}, k), k);
  }
  assert.strictEqual(clampedRead(mergeSafety({}, {}), 'coalwashMode'), 'auto');
  assert.strictEqual(clampedRead(mergeSafety({ language: 'th' }, {}), 'writeGuard'), 'on');
});

test('the clamp still holds both ways: a normalized project value only ever quietens', () => {
  assert.strictEqual(clampedRead(mergeSafety({ coalwashMode: 'off' }, { coalwashMode: ' AUTO ' }), 'coalwashMode'), 'off');
  assert.strictEqual(clampedRead(mergeSafety({ coalwashMode: 'manual' }, { coalwashMode: 'auto' }), 'coalwashMode'), 'manual');
  assert.strictEqual(clampedRead(mergeSafety({ coalwashMode: 'auto' }, { coalwashMode: ' off' }), 'coalwashMode'), 'off');
  assert.strictEqual(clampedRead(mergeSafety({ writeGuard: 'on' }, { writeGuard: ' OFF ' }), 'writeGuard'), 'on');
  assert.strictEqual(clampedRead(mergeSafety({ localOnly: ' TRUE ' }, { localOnly: false }), 'localOnly'), true);
  assert.strictEqual(clampedRead(mergeSafety({ localOnly: true }, { localOnly: false }), 'localOnly'), true);
  assert.strictEqual(clampedRead(mergeSafety({}, { localOnly: true }), 'localOnly'), true, 'a project may always quieten');
  assert.strictEqual(clampedRead(mergeSafety({}, { scanEverything: ' TRUE ' }), 'scanEverything'), false);
  assert.strictEqual(clampedRead(mergeSafety({}, { scanEverything: true }), 'scanEverything'), false, 'a project never turns it on past the default');
  assert.strictEqual(clampedRead(mergeSafety({ scanEverything: true }, {}), 'scanEverything'), true, 'the user\'s own true stands');
});

test('P2: a malformed PROJECT config makes every safety key read its safest value', () => {
  const m = mergeSafety({ coalwashMode: 'auto', updateMode: 'auto', writeGuard: 'off', scanEverything: true, estate: { deleteCold: true } }, {}, { projectUnreadable: true });
  assert.strictEqual(clampedRead(m, 'coalwashMode'), 'off');
  assert.strictEqual(clampedRead(m, 'updateMode'), 'off');
  assert.strictEqual(clampedRead(m, 'writeGuard'), 'on');
  assert.strictEqual(clampedRead(m, 'localOnly'), true);
  assert.strictEqual(clampedRead(m, 'scanEverything'), false);
  assert.strictEqual(clampedRead(m, 'estate').deleteCold, false);
});

// --- the name: config-status, its --json, the off refusal and the SessionStart notice ------------------------------------------

function sandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwsafe-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwsafe-proj-')));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# gov\n', 'utf8');
  return { home, proj };
}
function write(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}
const projectCfgPath = (proj) => path.join(proj, '.claude', 'coal', 'coalwash.json');
const childEnv = (home) => {
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: '' };
  delete env.CLAUDE_PROJECT_DIR; delete env.CLAUDE_PLUGIN_ROOT; delete env.CLAUDE_PLUGIN_DATA;
  return env;
};
const runCli = (cwd, home, args) => spawnSync(process.execPath, [CLI, ...args], { cwd, env: childEnv(home), encoding: 'utf8', timeout: 20000 });
const runHook = (cwd, home, input) => spawnSync(process.execPath, [HOOK], { cwd, env: childEnv(home), encoding: 'utf8', timeout: 20000, input: JSON.stringify(input) });

test('the report names each rejected value with its key, its file and what it holds; nothing rejected keeps the report\'s shape', () => {
  const { home, proj } = sandbox();
  try {
    assert.ok(!('rejected' in loadMergedConfigReport({ cwd: proj, home })), 'no config: no rejected field');
    write(globalConfigPath(home), JSON.stringify({ coalwashMode: 'disabled', localOnly: 'true' }));
    write(projectCfgPath(proj), JSON.stringify({ writeGuard: false }));
    const rep = loadMergedConfigReport({ cwd: proj, home });
    assert.strictEqual(clampedRead(rep.cfg, 'coalwashMode'), 'off');
    const by = Object.fromEntries((rep.rejected || []).map((r) => [`${r.tier}:${r.key}`, r]));
    assert.deepStrictEqual(by['global:coalwashMode'] && [by['global:coalwashMode'].path, by['global:coalwashMode'].value], [globalConfigPath(home), 'disabled']);
    assert.deepStrictEqual(by['global:localOnly'] && by['global:localOnly'].value, 'true');
    assert.deepStrictEqual(by['project:writeGuard'] && [by['project:writeGuard'].path, by['project:writeGuard'].value], [projectCfgPath(proj), false]);
  } finally { removeTree(home); removeTree(proj); }
});

test('the off refusal names the unrecognized value, never claims the file holds "off"', () => {
  const { home, proj } = sandbox();
  try {
    write(globalConfigPath(home), JSON.stringify({ coalwashMode: 'disabled' }));
    const r = offRefusal({ cwd: proj, home });
    assert.ok(r && r.off, 'refused');
    assert.ok(r.lines[0].includes('"disabled"'), r.lines[0]);
    assert.ok(!r.lines.some((l) => l.includes('coalwashMode is "off"')), 'the file holds no "off"');
    write(globalConfigPath(home), JSON.stringify({ coalwashMode: ' off' }));
    assert.ok(offRefusal({ cwd: proj, home }), 'a padded off is the user\'s own off');
  } finally { removeTree(home); removeTree(proj); }
});

test('the off refusal from a malformed PROJECT config says the file could not be read', () => {
  const { home, proj } = sandbox();
  try {
    write(projectCfgPath(proj), '{ "coalwashMode": ');
    const r = offRefusal({ cwd: proj, home });
    assert.ok(r && r.off, 'a malformed project stops the run');
    assert.ok(r.lines[0].includes('could not be read (malformed JSON)'), r.lines[0]);
  } finally { removeTree(home); removeTree(proj); }
});

test('config-status names a rejected value in its text and in a `rejected` field of its --json', () => {
  const { home, proj } = sandbox();
  try {
    write(globalConfigPath(home), JSON.stringify({ updateMode: 'never' }));
    const t = runCli(proj, home, ['config-status']);
    assert.strictEqual(t.status, 0, t.stderr);
    assert.ok(/REJECTED: updateMode/.test(t.stdout), t.stdout);
    const j = runCli(proj, home, ['config-status', '--json']);
    assert.strictEqual(j.status, 0, j.stderr);
    const doc = JSON.parse(j.stdout);
    assert.ok(Array.isArray(doc.rejected), 'a rejected array');
    // lab 35a H-1 (order 1051): the value field carries the shown text (JSON-stringified, escaped, cut), never the raw value.
    assert.deepStrictEqual(doc.rejected.map((r) => [r.key, r.tier, r.value, r.reads]), [['updateMode', 'global', '"never"', 'off']]);
    write(globalConfigPath(home), '{}');
    assert.deepStrictEqual(JSON.parse(runCli(proj, home, ['config-status', '--json']).stdout).rejected, [], 'nothing rejected: an empty array');
  } finally { removeTree(home); removeTree(proj); }
});

test('SessionStart names a rejected coalwashMode even though the mode now reads off; the user\'s own off stays silent', () => {
  const { home, proj } = sandbox();
  try {
    write(globalConfigPath(home), JSON.stringify({ coalwashMode: 'disabled', updateMode: 'off' }));
    const r = runHook(proj, home, { hook_event_name: 'SessionStart', session_id: 's1' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stderr, '');
    assert.ok(/\[CoalWash\] REJECTED: coalwashMode/.test(r.stdout), r.stdout);
    write(globalConfigPath(home), JSON.stringify({ coalwashMode: 'off', updateMode: 'off' }));
    const quiet = runHook(proj, home, { hook_event_name: 'SessionStart', session_id: 's2' });
    assert.strictEqual(quiet.stdout, '', 'a readable off stays silent');
  } finally { removeTree(home); removeTree(proj); }
});

test('SessionStart names a malformed PROJECT config under the off it causes', () => {
  const { home, proj } = sandbox();
  try {
    write(globalConfigPath(home), JSON.stringify({ updateMode: 'off' }));
    write(projectCfgPath(proj), '{ broken');
    const r = runHook(proj, home, { hook_event_name: 'SessionStart', session_id: 's3' });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/UNREADABLE: .*coalwash\.json/.test(r.stdout), r.stdout);
  } finally { removeTree(home); removeTree(proj); }
});

test('a rejected value is shown escaped: a zero-width or full-width character never reaches the line raw', () => {
  const { home, proj } = sandbox();
  try {
    write(globalConfigPath(home), JSON.stringify({ coalwashMode: `auto${ZWSP}`, writeGuard: fullWidth('off') }));
    const t = runCli(proj, home, ['config-status']);
    assert.strictEqual(t.status, 0, t.stderr);
    assert.ok(/REJECTED: coalwashMode/.test(t.stdout) && /REJECTED: writeGuard/.test(t.stdout), t.stdout);
    assert.ok(!t.stdout.includes(ZWSP) && !t.stdout.includes(fullWidth('off')), 'escaped, never raw');
  } finally { removeTree(home); removeTree(proj); }
});

// --- lab 35a H-1 (order 1051): the --json route shows a rejected value as the notice does, escaped and cut -------------------
// The value a cloned project config holds reaches the agent through /coalwash:stats, which reads `config-status --json`. That
// route's `value` field is the same escaped, cut text the notice shows (one helper, shownRejectedValue), never the raw value.
const RLO = String.fromCodePoint(0x202e); // right-to-left override: bidi-capable, never reaches the output raw
const BSL = String.fromCharCode(92); // a literal backslash, built in code (the escape text the helper writes)
// shownRejectedValue keeps the first 120 characters of the JSON text (each non-ASCII one as its escape), then marks the cut.

test('H-1: config-status --json shows a 900,000-character project writeGuard value escaped and cut, never raw', () => {
  const { home, proj } = sandbox();
  try {
    write(projectCfgPath(proj), JSON.stringify({ writeGuard: 'B'.repeat(900000) }));
    const j = runCli(proj, home, ['config-status', '--json']);
    assert.strictEqual(j.status, 0, j.stderr);
    assert.ok(j.stdout.length < 4096, `the JSON output is bounded: ${j.stdout.length} characters`);
    const [r] = JSON.parse(j.stdout).rejected;
    assert.strictEqual(r.key, 'writeGuard');
    assert.strictEqual(typeof r.value, 'string', 'the value field carries the shown text, a string');
    assert.strictEqual(r.value, `"${'B'.repeat(119)}...`, 'cut at 120 characters of the JSON text, the cut marked');
    const t = runCli(proj, home, ['config-status']);
    assert.ok(t.stdout.includes(` is ${r.value}, which is not a value CoalWash recognizes`), `the text route shows the same rendering\n${t.stdout}`);
  } finally { removeTree(home); removeTree(proj); }
});

test('H-1: config-status --json never carries a bidi override or a zero-width space from a rejected coalwashMode', () => {
  const { home, proj } = sandbox();
  try {
    write(projectCfgPath(proj), JSON.stringify({ coalwashMode: `${RLO}${ZWSP}${'A'.repeat(3000)}` }));
    const j = runCli(proj, home, ['config-status', '--json']);
    assert.strictEqual(j.status, 0, j.stderr);
    assert.ok(!j.stdout.includes(RLO) && !j.stdout.includes(ZWSP), 'neither raw character reaches the JSON');
    assert.ok(j.stdout.length < 4096, `bounded: ${j.stdout.length} characters`);
    const [r] = JSON.parse(j.stdout).rejected;
    assert.strictEqual(r.value, `"${BSL}u202e${BSL}u200b${'A'.repeat(117)}...`, 'escaped, then cut at 120 characters of the JSON text');
  } finally { removeTree(home); removeTree(proj); }
});

// --- lab 35a H-2 (order 1051, main's ruling 0 on P-1): a fallback off stops the write guard, and the notices say so -------
test('H-2: the UNREADABLE notice says the file is not used and that off stops the write guard, both tiers', () => {
  const mid = 'it is not used, and while it cannot be read each of the six CoalWash safety keys reads its safest value, so coalwashMode reads off, under which no wash, archive or RE-TIER runs and no hook washes or guards, the write guard included, though this notice and the read-only reports (stats and gauge) still run, until the file is fixed';
  assert.strictEqual(unreadableNotice({ tier: 'project', path: '/p/.claude/coal/coalwash.json', reason: 'malformed JSON' }),
    `UNREADABLE: /p/.claude/coal/coalwash.json exists but is not a readable config (malformed JSON); ${mid} — canonical = .claude/coal/coalwash.json`);
  assert.strictEqual(unreadableNotice({ tier: 'global', path: '/h/.claude/.coalwash.json', reason: 'a directory' }),
    `UNREADABLE: /h/.claude/.coalwash.json exists but is not a readable config (a directory); ${mid} — canonical = /h/.claude/.coalwash.json`);
});

test('H-2: a REJECTED coalwashMode says off stops the write guard; the other keys keep their line', () => {
  const tail = 'until that file is fixed, and under off no wash, archive or RE-TIER runs and no hook washes or guards, the write guard included, though this notice and the read-only reports (stats and gauge) still run';
  const mode = rejectedNotice({ key: 'coalwashMode', tier: 'project', path: '/p/x.json', value: 'disabled', reads: 'off' });
  assert.ok(mode.endsWith(tail), mode);
  const wg = rejectedNotice({ key: 'writeGuard', tier: 'project', path: '/p/x.json', value: 'never', reads: 'on' });
  assert.ok(wg.endsWith('until that file is fixed'), wg);
  assert.ok(!wg.includes('write guard included'), wg);
});
