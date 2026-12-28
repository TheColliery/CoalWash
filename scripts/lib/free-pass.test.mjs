// free-pass.test.mjs — the free pass changes no file; the paid pass names a lost copy and banks every cut.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { applyPlan } from './apply.mjs';
import { listBin, restoreFromBin, STORE_OLD_NAME, FAT_BIN_NAME } from './tailings.mjs';
import { loadState, statePath, namedInText, measureEntries } from './caliper.mjs';
import { codeMask } from './code-mask.mjs';

// The in-process calls read the sandbox home only.
delete process.env.CLAUDE_CONFIG_DIR;
const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const AG_HOOK = fileURLToPath(new URL('../../hooks/ag-conductor.js', import.meta.url));
const HOOK = fileURLToPath(new URL('../../hooks/coalwash-conductor.js', import.meta.url));

// The self-update reminder is off: it is due in a fresh home and would be the only line a first look says.
function globalConfig(home, extra) {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), JSON.stringify({ updateMode: 'off', ...extra }));
}
function sandbox(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwf-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwf-proj-')));
  t.after(() => { for (const d of [home, proj]) fs.rmSync(d, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(proj, '.coalwash.json'), '{}');
  globalConfig(home, {});
  return { home, proj };
}
// every byte under a folder, by relative name
function snapshot(dir, out = {}, rel = '') {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) snapshot(dir, out, r); else out[r] = fs.readFileSync(path.join(dir, r)).toString('base64');
  }
  return out;
}
const plan = (proj, actions, extra = {}) => ({ roots: [proj], actions, sessionId: 'free-pass', ...extra });
const paid = { origin: 'wizard-cut' };

test('a free plan that removes one repeat is refused and every byte stands', (t) => {
  const { home, proj } = sandbox(t);
  const f = path.join(proj, 'CLAUDE.md');
  fs.writeFileSync(f, 'a rule that is long enough to count\na rule that is long enough to count\n');
  const before = snapshot(proj);
  for (const extra of [{}, { origin: 'program-cut' }, { origin: 'wizard_cut' }]) {
    const r = applyPlan(plan(proj, [{ type: 'rewrite', path: f, content: 'a rule that is long enough to count\n' }], extra), { projectRoot: proj, home });
    assert.strictEqual(r.ok, false, JSON.stringify(extra));
    assert.match(r.error, /free pass changes no file/);
  }
  assert.deepStrictEqual(snapshot(proj), before);
});

test('a free plan that adds an index entry, or deletes, is refused', (t) => {
  const { home, proj } = sandbox(t);
  const idx = path.join(proj, 'MEMORY.md');
  fs.writeFileSync(idx, '# index\n');
  fs.writeFileSync(path.join(proj, 'a.md'), 'a\n');
  const before = snapshot(proj);
  for (const action of [{ type: 'rewrite', path: idx, content: '# index\n- [a](a.md)\n' }, { type: 'create', path: path.join(proj, 'b.md'), content: 'b\n' }, { type: 'delete', path: path.join(proj, 'a.md') }]) {
    const r = applyPlan(plan(proj, [action]), { projectRoot: proj, home });
    assert.match(String(r.error), /free pass changes no file/, action.type);
  }
  assert.deepStrictEqual(snapshot(proj), before);
});

function hook(proj, home, event, session) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home, CLAUDE_CONFIG_DIR: '' };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  const r = spawnSync(process.execPath, [HOOK], { cwd: proj, env, encoding: 'utf8', timeout: 20000, input: JSON.stringify({ hook_event_name: event, session_id: session }) });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
}
const REPEATS = Array.from({ length: 400 }, () => 'this very same long rule line stands here again and again').join('\n') + '\n';

test('a store full of repeats draws no directive at two looks', (t) => {
  const { home, proj } = sandbox(t);
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), REPEATS);
  for (const s of ['one', 'two']) {
    assert.doesNotMatch(hook(proj, home, 'SessionStart', s), /Quick|OBESE|FULL/);
    assert.strictEqual(hook(proj, home, 'Stop', s), '');
  }
  assert.strictEqual(loadState(proj, home).lastVerdict.band, 'LEAN');
});

test('a band an older version latched comes down at the first look', (t) => {
  const { home, proj } = sandbox(t);
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), REPEATS);
  const at = Date.now() - 1000;
  for (const [band, reason] of [['OBESE', 'fat'], ['FULL', 'economic']]) {
    const file = statePath(proj, home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ stateSchema: 1, projectRoot: proj, quickTried: true, lastVerdict: { band, reason, overCeiling: true, econLatched: band === 'FULL', fatTokens: 1602 }, lastCrossing: { band, at, consumed: false } }));
    assert.strictEqual(hook(proj, home, 'Stop', `stop-${band}`), '', `${band}: nothing is asked`);
    hook(proj, home, 'SessionStart', `start-${band}`);
    const now = loadState(proj, home);
    assert.strictEqual(now.lastVerdict.band, 'LEAN', band);
    assert.strictEqual(now.lastCrossing, undefined, band);
  }
});

test('a paid plan that loses a copy of a repeated line with no name is refused, and passes by name', (t) => {
  const { home, proj } = sandbox(t);
  const f = path.join(proj, 'CLAUDE.md');
  const orig = 'keep the log\nsame line\nsame line\nonly once here\n';
  fs.writeFileSync(f, orig);
  const action = { type: 'rewrite', path: f, content: 'keep the log\nsame line\n' };
  const r = applyPlan(plan(proj, [action], paid), { projectRoot: proj, home });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /line-drop:1:same line \(2 copies -> 1\)/);
  assert.doesNotMatch(r.error, /only once here/, 'a line that stood once asks no name');
  assert.strictEqual(fs.readFileSync(f, 'utf8'), orig);
  const short = applyPlan(plan(proj, [action], { ...paid, approvedDrops: ['line-drop:0:same line'] }), { projectRoot: proj, home });
  assert.strictEqual(short.ok, false, 'a name covers only its count');
  const ok = applyPlan(plan(proj, [action], { ...paid, approvedDrops: ['line-drop:1:same line'] }), { projectRoot: proj, home });
  assert.strictEqual(ok.ok, true, ok.error);
  assert.strictEqual(ok.singleLines, 1);
  assert.strictEqual(ok.binRows.length, 1);
});

test('copies in code are counted apart from copies in the text, and a blank line in code counts', (t) => {
  const { home, proj } = sandbox(t);
  const f = path.join(proj, 'CLAUDE.md');
  const fence = String.fromCharCode(96).repeat(3);
  fs.writeFileSync(f, `run it\n${fence}\nrun it\n\n\nend\n${fence}\n`);
  const r = applyPlan(plan(proj, [{ type: 'rewrite', path: f, content: `${fence}\nrun it\nrun it\n\nend\n${fence}\n` }], paid), { projectRoot: proj, home });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /line-drop:1:run it/, 'the text copy went, though code now holds two');
  assert.match(r.error, /line-drop:1: \(2 copies -> 1\)/, 'a blank line in code is a line');
});

test('a deleted file asks no line name', (t) => {
  const { home, proj } = sandbox(t);
  const f = path.join(proj, 'a.md');
  fs.writeFileSync(f, 'same line\nsame line\n');
  const r = applyPlan(plan(proj, [{ type: 'delete', path: f }], paid), { projectRoot: proj, home });
  assert.strictEqual(r.ok, true, r.error);
});

for (const [name, orig, next] of [
  ['one blank line', 'a\n\nb\n', 'a\nb\n'],
  ['a run of blank lines with CRLF', 'a\r\n\r\n\r\n\r\nb\r\n', 'a\r\nb\r\n'],
  ['no last line end', 'a\n\n\n\nb', 'a\nb'],
]) {
  test(`the bin keeps each cut line with its own end and number: ${name}`, (t) => {
    const { home, proj } = sandbox(t);
    const f = path.join(proj, 'CLAUDE.md');
    fs.writeFileSync(f, orig);
    const r = applyPlan(plan(proj, [{ type: 'rewrite', path: f, content: next }], paid), { projectRoot: proj, home });
    assert.strictEqual(r.ok, true, r.error);
    const [row] = listBin(proj, STORE_OLD_NAME);
    assert.ok(row && Array.isArray(row.lines), JSON.stringify(row));
    const cut = restoreFromBin(proj, STORE_OLD_NAME, row.id).toString('utf8').match(/[^\n]*\n|[^\n]+$/g);
    const back = next.match(/[^\n]*\n|[^\n]+$/g);
    row.lines.forEach((n, i) => back.splice(n - 1, 0, cut[i]));
    assert.strictEqual(back.join(''), orig);
  });
}

test('the free pass names what it finds with line numbers, and no verdict holds a number for it', (t) => {
  const { proj } = sandbox(t);
  assert.deepStrictEqual(namedInText('a line long enough to be a repeat\n\n\n\na line long enough to be a repeat\n'), { repeats: [5], blanks: [4] });
  const idx = path.join(proj, 'MEMORY.md');
  fs.writeFileSync(path.join(proj, 'here.md'), 'x\n');
  fs.writeFileSync(idx, '- [here](here.md)\n- [gone](gone.md)\n- [out](../outside.md)\n');
  const m = measureEntries([{ path: idx, bytes: fs.statSync(idx).size, kind: 'memory-index', alwaysLoaded: true }], { maxFileKb: 0 });
  assert.deepStrictEqual(m.found.map((e) => [e.missing, e.oversize]), [[[{ line: 2, target: 'gone.md' }], true]]);
});

test('the code reader takes these for code, comment or front matter', () => {
  const fence = String.fromCharCode(96).repeat(3);
  const marked = (text, line) => codeMask(text).mask[line] !== '';
  assert.ok(marked(`- ${fence}\n  x\n\ncut me\n`, 3), 'a list fence left open');
  assert.ok(marked(`<!--\n${fence}\n-->\n${fence}\ny\n${fence}\n`, 4), 'a lone fence line inside a comment');
  assert.ok(marked(`---\n${fence}\n---\n${fence}\ny\n${fence}\n`, 4), 'a lone fence line inside the front matter');
  assert.ok(marked('<pre>\n\n\ny\n</pre>\n', 3), 'a pre block with blank lines');
  assert.ok(!marked(`>> ${fence}\n>> x\n>> ${fence}\n>> Plain words here.\n`, 3), 'prose after a closed quoted fence');
});

// Over the capacity wall: an entry past the read budget is sized from its bytes.
const HUGE = 'x'.repeat(5 * 1024 * 1024) + '\n';
function overWall(t, global) {
  const s = sandbox(t);
  fs.writeFileSync(path.join(s.proj, 'CLAUDE.md'), HUGE);
  if (global) globalConfig(s.home, global);
  return s;
}
const stop = (s, session) => hook(s.proj, s.home, 'Stop', session);

test('over the wall the Stop hook asks for the paid pass once, promises no wash, and a second look in the session is silent', (t) => {
  const s = overWall(t);
  hook(s.proj, s.home, 'SessionStart', 'one');
  const first = JSON.parse(stop(s, 'one'));
  assert.strictEqual(first.decision, 'block');
  assert.match(first.reason, /FULL \(capacity\)/);
  assert.match(first.reason, /A wash is the user's own choice/);
  assert.doesNotMatch(first.reason, /Quick/);
  assert.strictEqual(stop(s, 'one'), '');
});

test('over the wall under localOnly the Full tier is not offered, and a project false cannot lift a global true', (t) => {
  const s = overWall(t, { localOnly: true });
  fs.writeFileSync(path.join(s.proj, '.coalwash.json'), JSON.stringify({ localOnly: false }));
  hook(s.proj, s.home, 'SessionStart', 'one');
  const said = JSON.parse(stop(s, 'one'));
  assert.strictEqual(said.decision, undefined);
  assert.match(said.systemMessage, /localOnly is on/);
});

test('under manual mode a crossing armed under auto draws nothing at Stop and stays', (t) => {
  const s = overWall(t);
  hook(s.proj, s.home, 'SessionStart', 'one');
  fs.writeFileSync(path.join(s.proj, '.coalwash.json'), JSON.stringify({ coalwashMode: 'manual' }));
  assert.strictEqual(stop(s, 'one'), '');
  assert.strictEqual(loadState(s.proj, s.home).lastCrossing.consumed, false);
});

test('a store that fell back under the wall drops its pending crossing', (t) => {
  const s = overWall(t);
  hook(s.proj, s.home, 'SessionStart', 'one');
  fs.writeFileSync(path.join(s.proj, 'CLAUDE.md'), 'small\n');
  hook(s.proj, s.home, 'SessionStart', 'two');
  assert.strictEqual(loadState(s.proj, s.home).lastCrossing, undefined);
  assert.strictEqual(stop(s, 'two'), '');
});

test('a file that grows over the wall within a session is seen at Stop and asked about the same turn', (t) => {
  const s = sandbox(t);
  const f = path.join(s.proj, 'CLAUDE.md');
  fs.writeFileSync(f, 'small\n');
  hook(s.proj, s.home, 'SessionStart', 'one');
  assert.strictEqual(loadState(s.proj, s.home).lastVerdict.band, 'LEAN');
  fs.writeFileSync(f, HUGE);
  const said = JSON.parse(stop(s, 'one'));
  assert.match(said.reason, /FULL \(capacity\)/);
  assert.strictEqual(loadState(s.proj, s.home).lastCrossing.consumed, true);
});

function run(file, args, { proj, home }, input) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home, CLAUDE_CONFIG_DIR: '' };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  return spawnSync(process.execPath, [file, ...args], { cwd: proj, env, encoding: 'utf8', timeout: 20000, input: input === undefined ? '' : JSON.stringify(input) });
}
const sha = (text) => createHash('sha256').update(text).digest('hex');
// A paid run that stopped after writing CLAUDE.md and creating made.md: the journal and its snapshot stand.
function cutOffRunOf(proj, before) {
  const txDir = path.join(proj, '.claude', 'coalwash');
  const snapDir = path.join(txDir, 'snap-4242');
  fs.mkdirSync(snapDir, { recursive: true });
  const target = path.join(proj, 'CLAUDE.md');
  const made = path.join(proj, 'made.md');
  const half = 'half written\n';
  fs.writeFileSync(target, half);
  fs.writeFileSync(made, 'made by the run\n');
  fs.writeFileSync(path.join(snapDir, 'f0'), before);
  fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify([{ snap: 'f0', original: target }]));
  fs.writeFileSync(path.join(snapDir, 'snap.complete'), '4242');
  fs.writeFileSync(path.join(txDir, 'journal.json'), JSON.stringify({ version: 1, status: 'applying', snapDir, roots: [proj], steps: [
    { i: 0, type: 'rewrite', path: target, status: 'done', post: sha(half) },
    { i: 1, type: 'create', path: made, status: 'done', post: sha('made by the run\n') },
  ] }));
  return { target, made };
}
const OLD = 'a rule that is long enough to count\r\na rule that is long enough to count\r\n\r\n\r\n\r\n\r\nend\r\n';

test('a cut-off run: gauge by the command line leaves every byte and names recover; recover puts the old bytes back and undoes the created file', (t) => {
  const s = sandbox(t);
  const { target, made } = cutOffRunOf(s.proj, OLD);
  const before = snapshot(s.proj);
  for (const args of [['gauge'], ['gauge', '--json']]) {
    const r = run(CLI, args, s);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, /cli\.mjs recover/, args.join(' '));
    assert.deepStrictEqual(snapshot(s.proj), before, args.join(' '));
  }
  const r = run(CLI, ['recover'], s);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /recover: rolled-back/);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), OLD);
  assert.ok(!fs.existsSync(made), 'the created file is taken away');
  assert.ok(listBin(s.proj, FAT_BIN_NAME).some((row) => row.original && path.basename(row.original) === 'made.md'), 'and kept in the bin');
  assert.doesNotMatch(run(CLI, ['gauge'], s).stdout, /recover/);
});

test('the free pass changes no file: every byte of the store is the same before and after', (t) => {
  const s = sandbox(t);
  cutOffRunOf(s.proj, OLD);
  const claude = path.join(s.proj, 'CLAUDE.md');
  fs.writeFileSync(claude, OLD);
  const slug = s.proj.replace(/[^A-Za-z0-9]/g, '-');
  const mem = path.join(s.home, '.claude', 'projects', slug, 'memory');
  fs.mkdirSync(mem, { recursive: true });
  const idx = path.join(mem, 'MEMORY.md');
  fs.writeFileSync(idx, '- [here](here.md)\n- [gone](gone.md)\n\n\n\n\n');
  fs.writeFileSync(path.join(mem, 'here.md'), 'a line that is long enough to be a repeat\na line that is long enough to be a repeat\n');
  const before = { proj: snapshot(s.proj), home: snapshot(s.home) };

  for (const args of [['gauge'], ['gauge', '--json']]) assert.strictEqual(run(CLI, args, s).status, 0, args.join(' '));
  for (const extra of [{}, { origin: 'program-cut' }]) {
    for (const action of [{ type: 'rewrite', path: claude, content: 'end\n' }, { type: 'create', path: path.join(s.proj, 'new.md'), content: 'x\n' }, { type: 'delete', path: claude }]) {
      assert.match(String(applyPlan(plan(s.proj, [action], extra), { projectRoot: s.proj, home: s.home }).error), /free pass changes no file/, action.type);
    }
  }
  const sid = 'free-pass';
  for (const event of [
    { hook_event_name: 'SessionStart' }, { hook_event_name: 'Stop' },
    { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: claude } },
    { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: claude } },
    { hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: {} },
  ]) assert.strictEqual(run(HOOK, [], s, { ...event, session_id: sid }).status, 0, event.hook_event_name);
  const ag = { conversationId: sid, workspacePaths: [s.proj] };
  for (const [event, extra] of [['SessionStart', {}], ['PreToolUse', { toolCall: { name: 'edit_file', args: { Path: claude } } }], ['PostToolUse', { toolCall: { name: 'edit_file', args: { Path: claude } } }], ['Stop', {}]]) {
    assert.strictEqual(run(AG_HOOK, [event], s, { ...ag, ...extra }).status, 0, 'ag ' + event);
  }

  // Every file that stood is byte for byte the same; anything new is bookkeeping, where it went before.
  const STATE = { proj: /^\.claude\/coalwash\/(writeguard\/|\.gitignore$)/, home: /^\.claude\/(coal\/|projects\/[^/]+\/coalwash\/|\.coalwash)/ };
  for (const side of ['proj', 'home']) {
    const after = snapshot(s[side]);
    for (const [name, bytes] of Object.entries(before[side])) if (!/\/coalwash\/state[^/]*\.json$/.test(name)) assert.strictEqual(after[name], bytes, side + ': ' + name);
    assert.deepStrictEqual(Object.keys(after).filter((n) => !(n in before[side]) && !STATE[side].test(n)), [], side + ': no new file outside the bookkeeping');
  }
});

test('a run refused beside a cut-off run names the command that undoes it', (t) => {
  const s = sandbox(t);
  const { target } = cutOffRunOf(s.proj, OLD);
  const r = applyPlan({ projectRoot: s.proj, roots: [s.proj], sessionId: 't', origin: 'wizard-cut', actions: [{ type: 'create', path: path.join(s.proj, 'new.md'), content: 'x' }] }, { projectRoot: s.proj, home: s.home });
  assert.strictEqual(r.refusedDanglingJournal, true, JSON.stringify(r));
  const [, verb] = r.error.match(/cli\.mjs ([a-z-]+)/) || [];
  assert.ok(verb, r.error);
  assert.strictEqual(run(CLI, [verb], s).status, 0);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), OLD);
});

// A journal nobody can read, in a project of its own.
function unreadableJournal(proj) {
  const tx = path.join(proj, '.claude', 'coalwash');
  fs.mkdirSync(tx, { recursive: true });
  fs.writeFileSync(path.join(tx, 'journal.json'), '{ not json');
}

test('recover ends with exit 1 when it refuses', (t) => {
  const s = sandbox(t);
  unreadableJournal(s.proj);
  assert.strictEqual(run(CLI, ['recover'], s).status, 1);
});

test('the gauge tells of a journal nobody can read', (t) => {
  const s = sandbox(t);
  unreadableJournal(s.proj);
  assert.match(run(CLI, ['gauge'], s).stdout, /an earlier paid run was cut off; cli\.mjs recover/);
});

// The code reader meets long runs of quote and list marks. Its own process, ended from outside, so a slow pattern cannot hang the run.
test('the code reader ends on 200 quote, list or mixed marks', () => {
  const src = "const { codeMask } = await import(process.argv[1]); const tilde = '~~~';"
    + "for (const [name, mark] of [['quote', '> '], ['list', '- '], ['mixed', '> - ']]) {"
    + "  codeMask(mark.repeat(200) + tilde + String.fromCharCode(10) + mark.repeat(199) + 'x'); console.log(name); }";
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', src, new URL('./code-mask.mjs', import.meta.url).href], { encoding: 'utf8', timeout: 10000 });
  assert.strictEqual(r.status, 0, 'ended from outside: ' + r.stdout + r.stderr);
  assert.deepStrictEqual(r.stdout.trim().split(String.fromCharCode(10)), ['quote', 'list', 'mixed']);
});
