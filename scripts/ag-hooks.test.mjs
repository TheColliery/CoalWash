// ORDER 1037 item 4 (prebuild-1036 R6), TEST-ONLY: the Antigravity hook file, pinned two ways. Nothing here changes a hook file.
//
// (a) No tracked hooks.json (the four: the root and plugin/ AG files, and hooks/ and plugin/hooks/ CC files, in both shapes) carries a
//     command that is a bare interpreter with no script. The measured failure: an imported AG hook file (the "parked" file, copied
//     here byte for byte as scripts/fixtures/ag-parked-hooks.json, sha256 pinned below) whose every command is the bare `node`. Node
//     then reads the JSON payload on stdin as a SCRIPT and exits on a SyntaxError, at every event. The check is shown red on it.
// (b) Each entry of the ROOT hooks.json is spawned as Antigravity starts it: the command string split as a shell splits it, the
//     plugin root as cwd, an AG payload on stdin, HOME and TEMP sandboxed and every CLAUDE_* variable cleared. Each must exit 0,
//     print nothing or `injectSteps` JSON lines only, and print nothing on stderr (no SyntaxError, no stack). A negative control
//     spawns the parked file's bare `node` the same way, so the harness is seen to catch the failure it exists for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gitEnv } from './lib/git-env.mjs';
import { removeTree } from './lib/test-plan.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK_FILES = ['hooks.json', 'plugin/hooks.json', 'hooks/hooks.json', 'plugin/hooks/hooks.json'];
const PARKED = path.join(REPO, 'scripts', 'fixtures', 'ag-parked-hooks.json');
// The parked file as copied from TheColliery/scratchpad/dispatch/ag-settings-2026-12-01/parked-hooks/coalwash.hooks.json (1,031 bytes).
const PARKED_SHA256 = '8fb3531b3908a8714bb7ace61870fc34506d92ad850850e1679a558396bf3734';
const INTERPRETERS = new Set(['node', 'node.exe', 'python', 'python3', 'bash', 'sh', 'pwsh', 'powershell', 'powershell.exe']);
const SCRIPT = /\.(?:[cm]?js|py|sh|ps1)$/i;
// Every spawn carries a clock (testing.md). The AG conductor answers well under a second; 20 s is far past a live run.
const SPAWN_TIMEOUT_MS = 20000;

// Every hook entry in a hook file, whatever its shape: any object with `type: "command"`, named by the event key above it.
function commandEntries(json) {
  const out = [];
  const walk = (node, event) => {
    if (Array.isArray(node)) { for (const n of node) walk(n, event); return; }
    if (!node || typeof node !== 'object') return;
    if (node.type === 'command') { out.push({ event, h: node }); return; }
    for (const [k, v] of Object.entries(node)) walk(v, /^[A-Z]/.test(k) ? k : event);
  };
  walk(json, null);
  return out;
}
// The command as a shell splits it: the string's words, then any exec-form args. Bare = an interpreter with no script after it.
const words = (h) => [...String(h.command).trim().split(/\s+/).filter(Boolean), ...(Array.isArray(h.args) ? h.args.map(String) : [])];
function isBareInterpreter(h) {
  const [first, ...rest] = words(h);
  return !!first && INTERPRETERS.has(path.basename(first).toLowerCase()) && !rest.some((w) => SCRIPT.test(w));
}
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('(a) the parked AG hook file is the copied one, and the check flags every one of its five entries as a bare interpreter', () => {
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(PARKED)).digest('hex'), PARKED_SHA256, 'the fixture is the parked file, byte for byte');
  const all = commandEntries(readJson(PARKED));
  assert.equal(all.length, 5, 'SessionStart, Stop, PreToolUse and the two PostToolUse entries');
  assert.deepEqual(all.filter(({ h }) => isBareInterpreter(h)).map(({ event }) => event).sort(), ['PostToolUse', 'PostToolUse', 'PreToolUse', 'SessionStart', 'Stop']);
});

for (const rel of HOOK_FILES) {
  test(`(a) ${rel}: no command is a bare interpreter with no script`, () => {
    const all = commandEntries(readJson(path.join(REPO, rel)));
    assert.ok(all.length > 0, `${rel} holds hook entries (an empty walk would pass vacuously)`);
    const bare = all.filter(({ h }) => isBareInterpreter(h)).map(({ event, h }) => `${event}: ${JSON.stringify(words(h))}`);
    assert.deepEqual(bare, [], `${rel} carries a bare-interpreter command`);
  });
}

test('(a) the four files above are every tracked hooks.json (a fifth would go unchecked)', (t) => {
  const r = spawnSync('git', ['ls-files', '-z'], { cwd: REPO, encoding: 'utf8', env: gitEnv(path.dirname(REPO)), timeout: SPAWN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) return t.skip(`git ls-files unavailable here (${r.error ? r.error.code : `exit ${r.status}`})`);
  const tracked = r.stdout.split('\0').filter((f) => path.posix.basename(f) === 'hooks.json').sort();
  assert.deepEqual(tracked, [...HOOK_FILES].sort());
});

// (b) ------------------------------------------------------------------------------------------------------------------------
function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-aghooks-')));
  t.after(() => removeTree(root));
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(home);
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, '.coalwash.json'), '{}');
  fs.writeFileSync(path.join(proj, 'MEMORY.md'), '# Fixture memory\n', 'utf8');
  fs.writeFileSync(path.join(proj, 'notes.txt'), 'plain project file\n', 'utf8');
  return { root, home, proj };
}
function agEnv(sb) {
  const env = { ...process.env, HOME: sb.home, USERPROFILE: sb.home, TEMP: sb.root, TMP: sb.root, TMPDIR: sb.root };
  for (const k of Object.keys(env)) if (k.startsWith('CLAUDE_') || k === 'NODE_TEST_CONTEXT') delete env[k];
  return env;
}
// The AG payload shape measured on agy 1.4.12 (ag-conductor.test.mjs): common fields, plus toolCall on a tool event.
function payload(event, proj) {
  const common = { conversationId: 'conv-aghooks-1', workspacePaths: [proj], transcriptPath: '', artifactDirectoryPath: '', modelName: 'fixture', lastUserInput: '' };
  if (event === 'PreToolUse') return { ...common, toolCall: { name: 'write_to_file', args: { TargetFile: path.join(proj, 'notes.txt'), CodeContent: 'x' } }, stepIdx: 1 };
  return common;
}
function spawnAsAg(h, cwd, sb, input) {
  assert.ok(!/["'`$\\]/.test(String(h.command)), `the command holds no quote or escape, so splitting on spaces is the shell's split: ${h.command}`);
  const [cmd, ...args] = words(h);
  return spawnSync(cmd === 'node' ? process.execPath : cmd, args, { cwd, env: agEnv(sb), input, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, killSignal: 'SIGKILL', windowsHide: true, shell: false });
}
// What a hook run must not show: the problems found, never a bare boolean, so a failure names itself.
function problems(r) {
  const out = [];
  if (r.error) out.push(`spawn error ${r.error.code || r.error.message}`);
  if (r.status !== 0) out.push(`exit ${r.status}`);
  if (/SyntaxError/.test(r.stderr || '')) out.push('SyntaxError on stderr');
  if (/^\s+at /m.test(r.stderr || '')) out.push('a stack frame on stderr');
  if ((r.stderr || '') !== '') out.push(`stderr not empty: ${JSON.stringify(String(r.stderr).slice(0, 200))}`);
  for (const line of String(r.stdout || '').split(/\r?\n/).filter((l) => l.trim())) {
    let obj = null;
    try { obj = JSON.parse(line); } catch { /* named below */ }
    if (!obj || !Array.isArray(obj.injectSteps)) out.push(`a stdout line that is not an injectSteps object: ${JSON.stringify(line.slice(0, 200))}`);
  }
  return out;
}

const ROOT_ENTRIES = commandEntries(readJson(path.join(REPO, 'hooks.json')));

test('(b) the root hooks.json holds the three AG entries this file spawns', () => {
  assert.deepEqual(ROOT_ENTRIES.map(({ event }) => event).sort(), ['PreToolUse', 'SessionStart', 'Stop']);
});

for (const { event, h } of ROOT_ENTRIES) {
  test(`(b) root hooks.json ${event}: spawned as Antigravity starts it, exit 0, injectSteps lines or nothing, no SyntaxError or stack`, (t) => {
    const sb = sandbox(t);
    const r = spawnAsAg(h, REPO, sb, JSON.stringify(payload(event, sb.proj)));
    assert.deepEqual(problems(r), [], `stdout: ${r.stdout}\nstderr: ${r.stderr}`);
  });
}

test('(b) negative control: the parked file\'s bare node, spawned the same way, is caught (node reads the payload as a script)', (t) => {
  const sb = sandbox(t);
  const start = commandEntries(readJson(PARKED)).find(({ event }) => event === 'SessionStart');
  const r = spawnAsAg(start.h, REPO, sb, JSON.stringify(payload('SessionStart', sb.proj)));
  const found = problems(r);
  assert.ok(found.includes('SyntaxError on stderr'), `the harness must see the failure it exists for; found: ${JSON.stringify(found)}`);
  assert.ok(found.some((p) => p.startsWith('exit ')), `and a non-zero exit; found: ${JSON.stringify(found)}`);
});
