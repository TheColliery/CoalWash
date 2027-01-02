// order 1590 (CoalWash, release-2.0.2): the words of cli.mjs, red first. Made-up homes under a mkdtemp root that this file makes and
// removes; the child gets a made-up environment (every home, temp and config name the platform reads) and proves it resolves there
// before any command runs. A refused or helped call must change no byte of its home or project; the bytes are hashed before and after.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as cli from './cli.mjs';
import { globalLockPath } from './apply.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'cli.mjs');
// The shipped texts row 15 reads. A mutant copy of this folder names the real clone in CW_WORDS_REPO, since it holds no texts of its own.
const REPO = process.env.CW_WORDS_REPO || path.resolve(HERE, '..', '..');
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-words-')));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const DAY = 864e5;
const CHANGE_WORDS = ['recover', 'estate-run', 'retier-run'];
const THE_EIGHT = ['recover', 'restore', 'writeguard-restore', 'estate', 'estate-run', 'retier-run', 'estate-restore', 'dig-gauge'];
const READ_ONLY = ['gauge', 'config-status', 'writeguard-list', 'anchor-diff', 'estate-scan', 'estate-search', 'estate-evidence', 'retier-scan'];

let cellNo = 0;
function cell(inHome = false) {
  const C = path.join(ROOT, 'c' + cellNo++);
  const H = path.join(C, 'h'), P = inHome ? path.join(H, 'p') : path.join(C, 'p'), T = path.join(C, 't');
  const slug = P.replace(/[^A-Za-z0-9]/g, '-');
  const S = path.join(H, '.claude', 'projects', slug), M = path.join(S, 'memory');
  for (const d of [H, P, T, path.join(P, '.git'), path.join(P, '.claude'), M]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(P, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(P, 'MEMORY.md'), '# Project memory\n\nOne rule.\n');
  fs.writeFileSync(path.join(M, 'MEMORY.md'), '# Memory index\n\n- [Kept](kept.md) the one topic\n');
  fs.writeFileSync(path.join(M, 'kept.md'), '# Kept\n');
  for (const [id, age] of [['11111111-1111-4111-8111-111111111111', 60], ['22222222-2222-4222-8222-222222222222', 200]]) {
    const f = path.join(S, id + '.jsonl');
    fs.writeFileSync(f, Array.from({ length: 6 }, (_, i) => JSON.stringify({ type: 'user', sessionId: id, timestamp: new Date(Date.now() - age * DAY).toISOString(), message: { role: 'user', content: 'private line ' + i } })).join('\n') + '\n');
    const t = (Date.now() - age * DAY) / 1000; fs.utimesSync(f, t, t);
  }
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^GIT_|TOKEN|_KEY|SECRET|^COAL|^CLAUDE_CODE/i.test(k)) delete env[k];
  const root = path.parse(H).root;
  Object.assign(env, { HOME: H, USERPROFILE: H, HOMEDRIVE: root.slice(0, 2), HOMEPATH: H.slice(2), CLAUDE_CONFIG_DIR: path.join(H, '.claude'), APPDATA: path.join(H, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(H, 'AppData', 'Local'), TEMP: T, TMP: T, TMPDIR: T, CLAUDE_PROJECT_DIR: P });
  const c = { C, H, P, T, env, slug };
  proveMadeUp(c);
  return c;
}
// Before any command: a child with this environment asks THE TOOL what it resolves (home, temp, project root, session store, memory and
// archive folder). Each must be the cell's own, by realpath, else nothing runs (order 1592, point 6; after the reviewer's assertMadeUp).
function proveMadeUp(c) {
  const probe = path.join(c.T, 'who.mjs');
  const u = (f) => JSON.stringify(pathToFileURL(path.join(HERE, f)).href);
  fs.writeFileSync(probe, `import os from 'node:os'; import path from 'node:path'; const cl = await import(${u('config-load.mjs')}), cb = await import(${u('class-b.mjs')}), ea = await import(${u('estate-archive.mjs')}), cs = await import(${u('config-schema.mjs')});
const home = os.homedir(), root = (cl.findProjectRoot || cb.findProjectRoot)(process.cwd(), home), base = (cl.claudeBaseDir || cb.claudeBaseDir)(home), cfg = cl.loadMergedConfig({ cwd: process.cwd(), home });
console.log(JSON.stringify({ home, tmp: os.tmpdir(), cwd: process.cwd(), claudeBase: base, projectRoot: root, sessionStore: path.join(base, 'projects', cb.ccProjectSlug(root)), memory: cb.ccMemoryDir(root, home), archive: ea.resolveArchiveDir(cs.clampedRead(cfg, 'estate'), home) }));`);
  const r = spawnSync(process.execPath, [probe], { cwd: c.P, env: c.env, encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, `ASSERT FAILED, nothing runs: the probe did not answer: ${r.stderr}`);
  const got = JSON.parse(r.stdout);
  // The real path of `p`, or of its deepest part that exists with the rest joined on (one call, no look first).
  const phys = (p) => { try { return fs.realpathSync.native(p); } catch (e) { if (e.code !== 'ENOENT') throw e; return path.join(phys(path.dirname(p)), path.basename(p)); } };
  const S = path.join(c.H, '.claude', 'projects', c.slug);
  const want = { home: c.H, tmp: c.T, cwd: c.P, claudeBase: path.join(c.H, '.claude'), projectRoot: c.P, sessionStore: S, memory: path.join(S, 'memory'), archive: path.join(c.H, '.claude', 'coal', 'coalwash', 'estate-archive') };
  for (const [k, v] of Object.entries(want)) {
    assert.equal(phys(got[k]), phys(v), `ASSERT FAILED, nothing runs: ${k} is not the made-up one`);
    assert.ok(phys(got[k]).startsWith(ROOT + path.sep), `ASSERT FAILED, nothing runs: ${k} is outside the temp root`);
  }
}
function walk(d, out = []) {
  for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = path.join(d, e.name); if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}
function snap(c) {
  return new Map([...walk(c.H), ...walk(c.P)].map((p) => [p, crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')]));
}
function run(c, args, cwd = c.P) {
  return spawnSync(process.execPath, ['--max-old-space-size=2048', CLI, ...args], { cwd, env: c.env, encoding: 'utf8', timeout: 60000 });
}
// Runs the call and returns its result with the bytes it changed (anything at all, in the home or the project).
function call(c, args, cwd) {
  const before = snap(c);
  const r = run(c, args, cwd);
  const after = snap(c);
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p));
  return { ...r, changed };
}
const refusedUnknown = (word, cmd) => `[CoalWash] ${cmd}: '${word}' is not a word it knows; nothing was read or changed.`;

// ROW 1: help and -h print the usage, exit 0, and change nothing (for the three, the added sentences stand under it).
for (const cmd of CHANGE_WORDS) for (const h of ['--help', '-h']) {
  test(`row 1: ${cmd} ${h} prints usage on stdout, exit 0, changes nothing`, () => {
    const c = cell();
    const r = call(c, [cmd, h]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^usage: cli\.mjs/);
    assert.ok(r.stdout.includes(`${cmd} changes files.`), r.stdout);
    assert.deepEqual(r.changed, []);
  });
}
// ROW 2: --dry-run on the three is refused, exit 1, names the word and the words it knows, nothing on stdout, nothing changed.
for (const cmd of CHANGE_WORDS) {
  test(`row 2: ${cmd} --dry-run is refused, exit 1, nothing changed`, () => {
    const c = cell();
    const r = call(c, [cmd, '--dry-run']);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.ok(r.stderr.includes(refusedUnknown('--dry-run', cmd)), r.stderr);
    assert.match(r.stderr, /It knows: /);
    assert.deepEqual(r.changed, []);
  });
}
// ROW 3: help behind the other 13 commands, stdout, exit 0, no change.
for (const cmd of [...THE_EIGHT.filter((x) => !CHANGE_WORDS.includes(x)), ...READ_ONLY]) {
  test(`row 3: ${cmd} --help prints usage, exit 0, changes nothing`, () => {
    const c = cell();
    const r = call(c, [cmd, '--help']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^usage: cli\.mjs/);
    assert.deepEqual(r.changed, []);
  });
}
// ROW 4: help wins wherever the word stands, as a value too.
test('row 4: estate-run --session x --help is help, exit 0, nothing changed', () => {
  const c = cell(); const r = call(c, ['estate-run', '--session', 'x', '--help']);
  assert.equal(r.status, 0); assert.match(r.stdout, /^usage: cli\.mjs/); assert.deepEqual(r.changed, []);
});
test('row 4: estate-run --session --help is help, exit 0, nothing changed', () => {
  const c = cell(); const r = call(c, ['estate-run', '--session', '--help']);
  assert.equal(r.status, 0); assert.match(r.stdout, /^usage: cli\.mjs/); assert.deepEqual(r.changed, []);
});
test('row 4: restore --from -h is help, exit 0, nothing changed', () => {
  const c = cell(); const r = call(c, ['restore', '--from', '-h']);
  assert.equal(r.status, 0); assert.match(r.stdout, /^usage: cli\.mjs/); assert.deepEqual(r.changed, []);
});
// ROW 5: --dry-run on the others that change a file is refused, and no file or mark is made.
const ID1 = '11111111-1111-4111-8111-111111111111', ID2 = '22222222-2222-4222-8222-222222222222', NO_ID = '99999999-9999-4999-8999-999999999999';
const row5 = [
  ['estate', '--dry-run'], ['dig-gauge', '--dry-run', '/made-up/path/one.md'], ['estate-restore', ID1, '--dry-run'],
  ['writeguard-restore', 'name.md--0123', '--dry-run', '--out', 'out.md'], ['restore', ID1, '--dry-run', '--to-temp'],
];
for (const args of row5) {
  test(`row 5: ${args.join(' ')} is refused, exit 1, nothing made`, () => {
    const c = cell(); const r = call(c, args);
    assert.equal(r.status, 1); assert.equal(r.stdout, ''); assert.ok(r.stderr.includes("'--dry-run' is not a word it knows"), r.stderr);
    assert.deepEqual(r.changed, []);
  });
}
// ROW 6: values: missing, blank, another flag in the place of the value, a one-word form, a repeat.
const row6 = [
  [['estate-run', '--session'], 'missing value'], [['estate-run', '--session', '--platform'], 'missing value'],
  [['estate-run', '--session', ''], 'missing value'], [['estate-run', '--session', ' '], 'missing value'],
  [['estate-run', '--session=abc'], '--session <id>'], [['estate-run', '--session', '11111111-1111-4111-8111-111111111111', '--session', '22222222-2222-4222-8222-222222222222'], 'written twice'],
];
for (const [args, want] of row6) {
  test(`row 6: ${JSON.stringify(args)} is refused, exit 1, nothing changed`, () => {
    const c = cell(); const r = call(c, args);
    assert.equal(r.status, 1); assert.ok(r.stderr.includes(want), r.stderr); assert.deepEqual(r.changed, []);
  });
}
// ROW 7: a bare word where none is taken.
for (const args of [['retier-run', 'now'], ['recover', 'now'], ['estate-restore', ID1, 'other'], ['writeguard-restore', 'a.md--0123', 'b.md--0123']]) {
  test(`row 7: ${args.join(' ')} is refused, exit 1, nothing changed`, () => {
    const c = cell(); const r = call(c, args);
    assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes(`'${args.at(-1)}' is one word too many`), r.stderr);
  });
}
// ROW 8: a word of another command.
for (const args of [['estate-run', '--json'], ['recover', '--session', 'x']]) {
  test(`row 8: ${args.join(' ')} is refused, exit 1, nothing changed`, () => {
    const c = cell(); const r = call(c, args);
    assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes(`'${args[1]}' is not a word it knows`), r.stderr);
  });
}
// ROW 9: two sources for one thing.
test('row 9: dig-gauge --from <list> <path> is refused, exit 1', () => {
  const c = cell(); const list = path.join(c.T, 'list.txt'); fs.writeFileSync(list, '/made/up/a.md\n');
  const r = call(c, ['dig-gauge', '--from', list, '/made/up/b.md']); assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes('are both given'), r.stderr);
});
test('row 9: writeguard-restore <name> --from <file> is refused, exit 1', () => {
  const c = cell(); const f = path.join(c.T, 'name.txt'); fs.writeFileSync(f, 'x.md--0123\n');
  const r = call(c, ['writeguard-restore', 'x.md--0123', '--from', f]); assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes('are both given'), r.stderr);
});
test('row 9: estate-restore <id> --to <d> --to-file <f> is refused, exit 1', () => {
  const c = cell(); const f = path.join(c.T, 'to.txt'); fs.writeFileSync(f, c.T + '\n');
  const r = call(c, ['estate-restore', ID1, '--to', c.T, '--to-file', f]);
  assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes('are both given'), r.stderr);
});
// ROW 10: a word with a line break and an escape character, and one of 10,000 characters: one printed line, cut.
test('row 10: a hostile word prints one line, no raw control character, cut', () => {
  const c = cell(); const word = '--dry-run\r\n\x1b[2J' + 'x'.repeat(10000);
  const r = call(c, ['estate-run', word]);
  assert.equal(r.status, 1); assert.deepEqual(r.changed, []);
  assert.ok(!/[\x00-\x08\x0b-\x1f\x7f]/.test(r.stderr.replace(/\n/g, '')), 'raw control character printed');
  assert.ok(r.stderr.split('\n')[0].length < 400, 'word not cut');
});
// ROW 11: the check runs before any read: an unparseable settings file and a standing lock change nothing.
test('row 11: estate-run --dry-run with an unparseable settings file and a standing lock gives the row 2 answer, nothing changed', () => {
  const plain = call(cell(), ['estate-run', '--dry-run']);
  const c = cell(); fs.writeFileSync(path.join(c.H, '.claude', '.coalwash.json'), '{ not json');
  // Only the lock's NAME is taken from the module; the folder is the cell's own.
  fs.writeFileSync(path.join(c.H, '.claude', path.basename(globalLockPath(c.H))), JSON.stringify({ sessionId: 'another', pid: process.pid, at: Date.now() }));
  const r = call(c, ['estate-run', '--dry-run']);
  assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.equal(r.stdout, ''); assert.equal(r.stderr, plain.stderr);
});
// ROW 12 (green): a value that is a platform is read as one, and its run is not refused as an unknown word.
for (const args of [['recover', '--platform', 'antigravity'], ['recover', '--platform=antigravity'], ['recover', '--platform', 'claude-code']]) {
  test(`row 12 (green): ${args.join(' ')} is not refused as an unknown word`, () => {
    const c = cell(); const r = call(c, args);
    assert.ok(!r.stderr.includes('is not a word it knows'), r.stderr);
  });
}
// ROW 12b (green): --json is a word recover knows, so it is never refused as an unknown word.
test('row 12b (green): recover --json is not refused as an unknown word', () => {
  const c = cell(); const r = call(c, ['recover', '--json']);
  assert.ok(!r.stderr.includes('is not a word it knows'), r.stderr);
});
// ROW 13 (green): --platform with no value keeps its own message; an Antigravity estate run keeps its refusal by name.
test('row 13 (green): recover --platform with no value keeps its own message', () => {
  const c = cell(); const r = call(c, ['recover', '--platform']);
  assert.equal(r.status, 1); assert.ok(r.stderr.includes('--platform takes antigravity or claude-code'), r.stderr);
});
test('row 13 (green): estate-run --platform antigravity keeps its refusal by name', () => {
  const c = cell(); const r = call(c, ['estate-run', '--platform', 'antigravity']);
  assert.equal(r.status, 1); assert.ok(r.stderr.includes("does not run on Antigravity"), r.stderr); assert.deepEqual(r.changed, []);
});
// ROW 14 (green): a snapshot name that begins with -- and --out before the name are not refused as unknown words.
test('row 14 (green): writeguard-restore with a name beginning -- is not refused as unknown', () => {
  const c = cell(); const r = call(c, ['writeguard-restore', '--notes.md--' + '0'.repeat(64)]);
  assert.ok(!r.stderr.includes('is not a word it knows'), r.stderr);
});
test('row 14 (green): writeguard-restore --out before the name is not refused as unknown', () => {
  const c = cell(); const r = call(c, ['writeguard-restore', '--out', path.join(c.T, 'o.md'), 'name.md--' + '0'.repeat(64)]);
  assert.ok(!r.stderr.includes('is not a word it knows'), r.stderr);
});
// order 1592, points 3 and 4, the verdict's C and D: every refusal of the three carries the added sentences; a word written twice; the forms.
const { WORDS, wordRefusal } = cli;
const ADDED = (cmd) => `${cmd} changes files. It has no trial form and is run only after the user has chosen it.`;
for (const args of [['recover', '--platform'], ['recover', '--platform', 'bogus'], ['estate-run', '--platform'], ['estate-run', '--platform', 'antigravity'], ['retier-run', '--platform', 'bogus'], ['retier-run', '--platform', 'antigravity'], ['recover', '--platform=']]) {
  test(`C: ${args.join(' ')} is refused with the older first line and the added sentences, nothing changed`, () => {
    const c = cell(); const r = call(c, args);
    assert.equal(r.status, 1); assert.deepEqual(r.changed, []);
    const lines = r.stderr.trim().split('\n');
    assert.match(lines[0], /^\[CoalWash\] (--platform takes antigravity or claude-code|\S+ acts on Claude Code's store)/);
    assert.ok(lines[1]?.startsWith(ADDED(args[0])), r.stderr);
  });
}
for (const args of [['recover', '--platform', 'antigravity', '--platform=claude-code'], ['retier-run', '--platform=claude-code', '--platform', 'claude-code']]) {
  test(`4: ${args.join(' ')} is a word written twice, nothing changed`, () => {
    const c = cell(); const r = call(c, args);
    assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes("'--platform' is written twice"), r.stderr); assert.ok(r.stderr.includes(ADDED(args[0])), r.stderr);
  });
}
test('D: a refusal lists each word as it is typed with its value, and the bare word by its name', () => {
  const c = cell();
  assert.ok(call(c, ['estate-run', '--session=abc']).stderr.includes('--session <id>'));
  const r = call(c, ['estate-restore', 'a', 'b']);
  assert.ok(r.stderr.includes("'b' is one word too many; nothing was read or changed. It knows: <sessionId>, --platform <antigravity|claude-code>, --to <dir>, --to-file <file>, --generation <N>."), r.stderr);
  assert.deepEqual(r.changed, []);
});
test('R6a: estate-restore does not know --session', () => {
  const c = cell(); const r = call(c, ['estate-restore', 'a', '--session', 'x']);
  assert.equal(r.status, 1); assert.ok(r.stderr.includes("'--session' is not a word it knows"), r.stderr); assert.deepEqual(r.changed, []);
});

// order 1597, THE TABLE (main): a run asked to narrow itself never does more because the narrowing was not understood. Every flag of the
// three commands that narrows, limits or only shows: a value that names nothing, an empty one, the flag twice, the flag at the line's end.
// A project setting that prints a notice when the settings are read stands in every cell, so a silent stderr beside the refusal shows that
// the run stopped before them.
const NOTICE = 'the project config';
function tabled(inHome) {
  const c = cell(inHome);
  fs.writeFileSync(path.join(c.P, '.claude', '.coalwash.json'), JSON.stringify({ estate: { archiveDir: path.join(c.C, 'elsewhere'), compressAfterDays: 1 } }));
  return c;
}
const no = (what) => `${what}; nothing was read or changed`;
const USE = '--platform takes antigravity or claude-code';
const TABLE = [];
for (const cmd of CHANGE_WORDS) {
  TABLE.push([[cmd, '--platform', 'foo'], "'foo'"], [[cmd, '--platform', ''], no("'' is one word too many")], [[cmd, '--platform='], USE],
    [[cmd, '--platform', 'claude-code', '--platform', 'antigravity'], no("'--platform' is written twice")], [[cmd, '--platform'], USE],
    [[cmd, '--help=1'], no("'--help=1' is not a word it knows")], [[cmd, '-H'], no("'-H' is not a word it knows")]);
}
TABLE.push([['recover', '--json=x'], no("'--json=x' is not a word it knows")], [['recover', '--json='], no("'--json=' is not a word it knows")],
  [['recover', '--json', '--json'], no("'--json' is written twice")], [['recover', '--json', 'x'], no("'x' is one word too many")]);
TABLE.push([['estate-run', '--session', NO_ID], no(`no session named '${NO_ID}' stands in the folders from here up to the project's root`)], [['estate-run', '--session', 'dry-run'], no("'dry-run' is no session id")],
  [['estate-run', '--session', 'estate-scan'], no("'estate-scan' is no session id")], [['estate-run', '--session', ID1 + '.jsonl'], no(`'${ID1}.jsonl' is no session id`)],
  [['estate-run', '--session', 'AAAAAAAA-1111-4111-8111-111111111111'], 'is no session id'], [['estate-run', '--session', ''], "'--session' has a missing value"],
  [['estate-run', '--session', ID1, '--session', ID2], no("'--session' is written twice")], [['estate-run', '--session'], no("'--session' has a missing value")]);
for (const [args, want] of TABLE) {
  test(`table: ${args.map((a) => JSON.stringify(a)).join(' ')} is refused, nothing read or changed`, () => {
    const c = tabled(); const r = call(c, args);
    assert.equal(r.status, 1); assert.equal(r.stdout, ''); assert.deepEqual(r.changed, []);
    assert.ok(r.stderr.includes(want), r.stderr); assert.ok(r.stderr.includes(ADDED(args[0])), r.stderr);
    assert.ok(!r.stderr.includes(NOTICE), r.stderr);
  });
}
test('table (green): estate-run --session <a session of this project> keeps that one, which the same run otherwise archives', () => {
  for (const [named, kept] of [[ID1, true], [ID2, false]]) {
    const c = tabled(); const r = call(c, ['estate-run', '--session', named]);
    assert.equal(r.status, 0, r.stderr); assert.ok(r.stderr.includes(NOTICE), 'the notice that marks the settings read');
    assert.equal(fs.existsSync(path.join(c.H, '.claude', 'projects', c.slug, ID1 + '.jsonl')), kept, r.stdout);
  }
});
// S1 (a): a value that begins with one dash is no value, for every value word.
const S1 = [['estate-run', '--session', '-n'], ['estate-run', '--session', '-dry-run'], ['restore', '--from', '-x'], ['writeguard-restore', '--from', '-x'],
  ['writeguard-restore', 'name.md--0123', '--out', '-n.restored'], ['estate-restore', ID1, '--to', '-n'], ['estate-restore', ID1, '--to-file', '-n'],
  ['estate-restore', ID1, '--generation', '-1'], ['dig-gauge', '/made/up/a.md', '--session', '-json'], ['dig-gauge', '--from', '-x']];
for (const args of S1) {
  test(`S1: ${args.join(' ')} is refused, the value named, nothing changed`, () => {
    const c = cell(); const r = call(c, args);
    assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes(`'${args.at(-2)}' has a missing value ('${args.at(-1)}' begins with a dash)`), r.stderr);
  });
}
// S2: the refused value is named.
for (const args of [['estate', '--platform', 'foo'], ['recover', '--platform=foo'], ['writeguard-restore', 'name.md--0123', '--platform', 'foo'], ['estate-restore', ID1, '--platform', 'foo'], ['gauge', '--platform', 'foo']]) {
  test(`S2: ${args.join(' ')} names foo, nothing changed`, () => {
    const c = cell(); const r = call(c, args);
    assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes("'foo'"), r.stderr);
  });
}
test('S2: estate-restore <id> --generation abc names abc, from the table, before the settings are read', () => {
  const c = tabled(); const r = call(c, ['estate-restore', ID1, '--generation', 'abc']);
  assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes(no("--generation takes a whole number from 1 up, not 'abc'")), r.stderr);
  assert.ok(!r.stderr.includes(NOTICE), r.stderr);
});
// S3: a dash look-alike at the start of a word is a dash. Written by code point.
const LOOKALIKE = [0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212, 0xfe58, 0xfe63, 0xff0d].map((n) => String.fromCodePoint(n));
test('S3: every look-alike is refused as a word and as a value, in the check itself', () => {
  for (const d of LOOKALIKE) {
    for (const cmd of THE_EIGHT) assert.match(String(wordRefusal(cmd, [d + 'session'])), /is not a word it knows/, cmd + ' ' + d.codePointAt(0).toString(16));
    assert.match(String(wordRefusal('dig-gauge', ['a.md', '--session', d + 'n'])), /has a missing value/);
  }
  assert.equal(wordRefusal('dig-gauge', ['a-b.md', 'x' + LOOKALIKE[4] + 'y']), null);
});
test('S3: dig-gauge <path> <em dash>session abc is refused, nothing changed', () => {
  const c = cell(); const r = call(c, ['dig-gauge', path.join(c.P, 'MEMORY.md'), LOOKALIKE[4] + 'session', 'abc']);
  assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes('is not a word it knows'), r.stderr);
});
// S4: the word named is the first one that is wrong.
for (const [args, want] of [[['estate-run', 'now', '--force'], "'now' is one word too many"], [['recover', 'foo', '--jsn', '--bar'], "'foo' is one word too many"],
  [['restore', '--from', 'f', 'b', '--bogus'], "'--from' and 'b' are both given"]]) {
  test(`S4: ${args.join(' ')} names the first wrong word`, () => {
    const c = cell(); const r = call(c, args);
    assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes(want), r.stderr);
  });
}

// order 1601: WHICH SESSION --session may name. A transcript of that name under the folder one stands in or a folder above it, up to the project's
// root; or the id the host gives this session. `plant` puts a transcript under the store name of any folder.
const OWN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', YOUNG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
function plant(c, folder, id, age = 0) {
  const S = path.join(c.H, '.claude', 'projects', folder.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(S, { recursive: true });
  const f = path.join(S, id + '.jsonl');
  fs.writeFileSync(f, JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: 'x' } }) + '\n');
  const at = (Date.now() - age * DAY) / 1000; fs.utimesSync(f, at, at);
  return f;
}
function sub(c, name = 'sub') { const d = path.join(c.P, name); fs.mkdirSync(d, { recursive: true }); return d; }
const oldOne = (c, id = ID1) => path.join(c.H, '.claude', 'projects', c.slug, id + '.jsonl');
const REFUSED = (id) => `[CoalWash] estate-run: no session named '${id}' stands in the folders from here up to the project's root; nothing was read or changed.`;
// [name, set up (returns the cwd), the variable, the id typed, what is wanted: 'runs' (the 60-day session goes), 'keeps' (it stays), 'refused']
const WHO = [
  ['R1 the own id from a subfolder, the host gives it', (c) => { const d = sub(c); plant(c, d, OWN); return d; }, OWN, OWN, 'runs'],
  ['R2 the own id with no transcript anywhere', (c) => c.P, OWN, OWN, 'runs'],
  ['R3 the own id from the subfolder it was started in, no variable', (c) => { const d = sub(c); plant(c, d, OWN); return d; }, null, OWN, 'runs'],
  ['R3b the own id from a folder below it, no variable', (c) => { plant(c, sub(c), OWN); return sub(c, path.join('sub', 'deep')); }, null, OWN, 'runs'],
  ['W the main folder\'s session typed in a worktree, the host gives it', (c) => { const d = sub(c, 'wt'); fs.writeFileSync(path.join(d, '.git'), 'gitdir: ../.git/worktrees/wt\n'); return d; }, ID1, ID1, 'keeps'],
  ['W2 the main folder\'s session typed in a worktree, no variable', (c) => { const d = sub(c, 'wt'); fs.writeFileSync(path.join(d, '.git'), 'gitdir: ../.git/worktrees/wt\n'); return d; }, null, ID1, 'refused'],
  ['N1 an id of nothing from a subfolder', (c) => sub(c), null, NO_ID, 'refused'],
  ['N2 an id from above the root', (c) => { const d = sub(c, 'a'); fs.writeFileSync(path.join(d, 'CLAUDE.md'), '# nested\n'); return d; }, null, ID1, 'refused'],
  ['N5 an old session of the project named from a subfolder', (c) => sub(c), null, ID1, 'keeps'],
  ['R4 another project\'s id, the variable set', (c) => { plant(c, path.join(c.C, 'other'), YOUNG); return c.P; }, OWN, YOUNG, 'refused'],
  ['R4b another project\'s id, no variable', (c) => { plant(c, path.join(c.C, 'other'), YOUNG); return c.P; }, null, YOUNG, 'refused'],
  ['N6 a subfolder\'s session typed from the root, the variable set', (c) => { plant(c, sub(c), YOUNG); return c.P; }, OWN, YOUNG, 'refused'],
  ['N6b a subfolder\'s session typed from the root, no variable', (c) => { plant(c, sub(c), YOUNG); return c.P; }, null, YOUNG, 'refused'],
  ['R5 an old session of the project, the variable another', (c) => c.P, OWN, ID1, 'keeps'],
  ['N7 a folder of that name is no transcript', (c) => { fs.mkdirSync(path.join(c.H, '.claude', 'projects', c.slug, NO_ID + '.jsonl')); return c.P; }, null, NO_ID, 'refused'],
];
for (const [name, setUp, own, typed, want] of WHO) {
  test(`who: ${name}`, () => {
    const c = tabled(true); const cwd = setUp(c); // in home: the walk up from a subfolder finds the project's root only there on Windows
    if (own !== null) c.env.CLAUDE_CODE_SESSION_ID = own;
    const r = call(c, ['estate-run', '--session', typed], cwd);
    if (want === 'refused') { assert.equal(r.status, 1, r.stdout); assert.deepEqual(r.changed, []); assert.ok(r.stderr.startsWith(REFUSED(typed)), r.stderr); return; }
    assert.equal(r.status, 0, r.stderr);
    // a worktree is its own project: the run there has no session of its own to move
    if (!name.startsWith('W ')) assert.equal(fs.existsSync(oldOne(c)), want === 'keeps', r.stdout);
    else assert.deepEqual(r.changed.filter((f) => f.endsWith('.jsonl')), []);
  });
}
test('who: an old id beside a young session leaves both', () => {
  const c = tabled(); const young = plant(c, c.P, YOUNG);
  const r = call(c, ['estate-run', '--session', ID1]);
  assert.equal(r.status, 0, r.stderr); assert.ok(fs.existsSync(young)); assert.ok(fs.existsSync(oldOne(c)));
});
test('who: R6 a variable that is no id does not make it one', () => {
  const c = tabled(); c.env.CLAUDE_CODE_SESSION_ID = 'dry-run';
  const r = call(c, ['estate-run', '--session', 'dry-run']);
  assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes("'dry-run' is no session id"), r.stderr);
});
test('who: ../<id> is no session id', () => {
  const c = tabled(); const r = call(c, ['estate-run', '--session', '../' + ID1]);
  assert.equal(r.status, 1); assert.deepEqual(r.changed, []); assert.ok(r.stderr.includes('is no session id'), r.stderr);
});
test('who: R7 the refusal says the way out with its bound, and names no folder and no setting', () => {
  const c = tabled(); const r = call(c, ['estate-run', '--session', NO_ID]);
  assert.ok(r.stderr.startsWith(REFUSED(NO_ID) + ' To keep the session you are in, run it without --session: a session written to in the last 14 days, unless set otherwise, is never moved. An older session of this project is NOT held that way: check its id first. It knows: '), r.stderr);
  assert.ok(r.stderr.includes(ADDED('estate-run')), r.stderr);
  assert.ok(!r.stderr.includes(c.C) && !r.stderr.includes(c.slug) && !r.stderr.includes(NOTICE), r.stderr);
});
test('who: the climb ends at the root, and where it never meets the root it asks the root alone', () => {
  const root = path.join(ROOT, 'r'), deep = path.join(root, 'a', 'b');
  assert.deepEqual(cli.foldersToAsk(deep, root), [deep, path.join(root, 'a'), root]);
  assert.deepEqual(cli.foldersToAsk(root, root), [root]);
  const other = '\\\\server\\share\\r';
  assert.deepEqual(cli.foldersToAsk(deep, other), [other]);
});

// ROW 16 (R7 A): every word of the usage line is in WORDS and the other way round, but for --platform on the four that refuse Antigravity.
const NO_PLATFORM_IN_USAGE = ['estate', 'estate-run', 'retier-run', 'estate-restore'];
const ALL_CMDS = [...THE_EIGHT, ...READ_ONLY];
test('row 16: the usage line and the words table agree both ways', () => {
  const usage = call(cell(), ['--help']).stdout.trim().split('Commands: ')[1];
  const segments = usage.split(new RegExp(` \\| (?=(?:${ALL_CMDS.join('|')})(?![\\w-]))`));
  for (const cmd of Object.keys(WORDS)) {
    const mine = segments.filter((x) => x.split(' ')[0] === cmd);
    assert.ok(mine.length > 0, `${cmd} is not in the usage line`);
    const words = new Set(mine.join(' ').match(/--[a-z][a-z-]*/g) || []);
    const table = new Set([...Object.keys(WORDS[cmd].value), ...WORDS[cmd].flag]);
    for (const w of words) assert.ok(table.has(w), `${cmd}: usage word ${w} is not in the table`);
    const missing = [...table].filter((w) => !words.has(w));
    assert.deepEqual(missing, NO_PLATFORM_IN_USAGE.includes(cmd) ? ['--platform'] : [], `${cmd}: table words not in the usage line`);
    for (const m of mine.join(' ').matchAll(/(--[a-z][a-z-]*) (<[^>]+>)/g)) assert.equal(WORDS[cmd].value[m[1]], m[2], `${cmd} ${m[1]}`);
    const bare = new Set(mine.map((x) => x.replace(/--[a-z][a-z-]* (?:<[^>]+>|antigravity)/g, '').match(/<[^>]+>/g) || []).flat());
    assert.deepEqual([...bare], WORDS[cmd].name ? [WORDS[cmd].name] : [], `${cmd}: bare word name`);
  }
});

// ROW 15: every call of our own texts, hooks and printed hints, read FROM the files, with its [...] part and without it, every <...>,
// [FILE] and ${...} filled with one plain word, through the check. The count is a floor, and a planted refused call turns it red.
function textCalls(text) {
  const found = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/--session (?:<[^<>]*>|\$\{[^}]*\})/g, '--session 11111111-1111-4111-8111-111111111111').replace(/--generation (?:<N>|N(?![\w-])|\$\{[^}]*\})/g, '--generation 1').replace(/\$\{[^}]*\}/g, 'x').replace(/\[FILE\]/g, 'x').replace(/<[^<>]*>/g, 'x');
    // A call starts after `cli.mjs`, a backtick or a filled ${CLI}, or is a command followed directly by a filled word or a flag (the
    // printed hints that name no cli.mjs). `cmd:` is the start of the tool's own message, not a call.
    const names = ALL_CMDS.join('|');
    const re = new RegExp('(?:(?:cli\\.mjs["\']?\\s+|\u0060|"x"\\s+)(' + names + ')(?![\\w:-])|(?<![\\w-])(' + names + ')(?= +(?:x(?![\\w-])|--[a-z])))([^\u0060\\n|;#)\']*)', 'g');
    for (const m of line.matchAll(re)) {
      const without = (t) => { let p; do { p = t; t = t.replace(/\[[^\[\]]*\]/g, ''); } while (p !== t); return t; };
      for (const tail of [m[3].replace(/[\[\]]/g, ' '), without(m[3])]) {
        const words = [];
        for (const t of tail.trim().split(/\s+/).map((w) => w.replace(/^"+|["\\\].,:]+$/g, '')).filter(Boolean)) {
          if (!/^(--[a-z][a-z-]*(=\S*)?|x\S*|antigravity|claude-code|1|11111111-[0-9a-f-]{27})$/.test(t)) break;
          words.push(t);
        }
        found.push({ cmd: m[1] || m[2], words });
      }
    }
  }
  return found;
}
const refusedOf = (calls) => calls.filter((k) => WORDS[k.cmd] && wordRefusal(k.cmd, k.words) !== null);
function shippedTexts() {
  const dir = (d, re) => fs.readdirSync(path.join(REPO, d)).filter((f) => re.test(f)).map((f) => path.join(REPO, d, f));
  return [path.join(REPO, 'README.md'), path.join(REPO, 'SECURITY.md'), path.join(REPO, 'plugin-src', 'README.md'), path.join(REPO, 'skills', 'coalwash', 'SKILL.md'),
    ...dir('skills/coalwash/references', /\.md$/), ...dir('commands', /\.md$/), ...dir('hooks', /\.js$/), ...dir('platform-configs', /./),
    ...dir('scripts/lib', /(?<!\.test)\.mjs$/)];
}
const CALL_FLOOR = 536;
test('row 15: every call in our own texts, hooks and printed hints passes the check', () => {
  const calls = shippedTexts().flatMap((f) => textCalls(fs.readFileSync(f, 'utf8')));
  console.log(`row 15: ${calls.length} call forms found`);
  assert.deepEqual(refusedOf(calls).map((k) => `${k.cmd} ${k.words.join(' ')}`), []);
  assert.ok(calls.length >= CALL_FLOOR, `only ${calls.length} call forms found, floor ${CALL_FLOOR}`);
});
test('row 15: a planted call the check refuses is caught', () => {
  assert.equal(refusedOf(textCalls('run node x/cli.mjs estate-run --dry-run now')).length, 2);
  assert.equal(refusedOf(textCalls('use \u0060recover [--platform antigravity]\u0060')).length, 0);
});

// ROW 17 and main's ruling: no command, an unknown command (the lookup must not take an inherited name), and bare --help / -h.
test('row 17: no command is usage on stderr, exit 1, as today', () => {
  const c = cell(); const r = call(c, []);
  assert.equal(r.status, 1); assert.equal(r.stdout, ''); assert.match(r.stderr, /^usage: cli\.mjs/); assert.deepEqual(r.changed, []);
});
test('row 17: an unknown command, and the inherited name constructor, are usage on stderr, exit 1, no stack', () => {
  const c = cell();
  for (const cmd of ['no-such-command', 'constructor']) {
    const r = call(c, [cmd]);
    assert.equal(r.status, 1); assert.match(r.stderr, /^usage: cli\.mjs/); assert.ok(!/at .*\.mjs:\d+/.test(r.stderr), 'stack printed'); assert.deepEqual(r.changed, []);
  }
});
test("main's ruling: cli.mjs --help and cli.mjs -h with no command are usage on stdout, exit 0", () => {
  const c = cell();
  for (const h of ['--help', '-h']) {
    const r = call(c, [h]);
    assert.equal(r.status, 0); assert.match(r.stdout, /^usage: cli\.mjs/); assert.deepEqual(r.changed, []);
  }
});
