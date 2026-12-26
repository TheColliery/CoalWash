// The "NOT READ" notice, the project-root decision and the configure write (order 1320 steps 2 and 4, order 1325 items 1 to 6).
// Cells run the REAL conductor and the REAL configure.mjs through child processes; every home and root is made under os.tmpdir() at
// run time, never under or beside the repository. The owner of a `.git` is decided by a stand-in, never by who runs the suite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { movedRootNotice, findProjectRoot, findAgProjectRoot } from './config-load.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, '..', '..', 'hooks', 'coalwash-conductor.js');
const CONFIGURE = path.join(HERE, '..', 'configure.mjs');

const real = (p) => fs.realpathSync.native(p);
function tmpRoot(tag) { return real(fs.mkdtempSync(path.join(os.tmpdir(), `cw-notice-${tag}-`))); }
function cleanup(root) { fs.rmSync(root, { recursive: true, force: true }); }

// The environment a child gets: the made-up home, and the host's variables that would steer the walk cleared.
function hostEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home, ...extra };
  delete env.CLAUDE_CONFIG_DIR; delete env.CLAUDE_PROJECT_DIR; delete env.CLAUDE_PLUGIN_ROOT; delete env.CLAUDE_PLUGIN_DATA;
  if (!('NODE_OPTIONS' in extra)) delete env.NODE_OPTIONS;
  return env;
}

// The real hook, started in `cwd`, with `home` as the user's home.
function runSessionStart(cwd, home, foreign = null) {
  return spawnSync(process.execPath, [...(foreign ? foreign.args : []), HOOK], {
    cwd, env: hostEnv(home, foreign ? foreign.env : {}), encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'notice-cell' }),
  });
}

// A file-owner stand-in for a child process: the runner is uid 1000 and every path reads as its own, except the listed ones (uid 2000).
// Loaded with --require, so it is in place before any walk runs, on every platform (no getuid on Windows).
function writeOwnerStandIn(dir) {
  const file = path.join(dir, 'owner-stand-in.cjs');
  fs.writeFileSync(file, [
    "const fs = require('node:fs'); const path = require('node:path');",
    'const foreign = new Set(JSON.parse(process.env.CW_FOREIGN_PATHS || "[]").map((p) => path.resolve(p)));',
    'process.getuid = () => 1000;',
    'const realLstat = fs.lstatSync;',
    'fs.lstatSync = function (p, o) { const st = realLstat.call(this, p, o); if (st) st.uid = foreign.has(path.resolve(String(p))) ? 2000 : 1000; return st; };',
  ].join('\n') + '\n', 'utf8');
  return file;
}
// The stand-in as the child's own first argument, with the listed paths in its environment: { args, env } for spawnSync.
function foreignChild(stand, foreignPaths) {
  return { args: ['--require', stand], env: { CW_FOREIGN_PATHS: JSON.stringify(foreignPaths) } };
}

// The same stand-in, in process: every path reads as the runner's own, except the listed ones. Restored in finally.
function withForeignOwner(foreignPaths, fn) {
  const set = new Set(foreignPaths.map((p) => path.resolve(p)));
  const realGetuid = process.getuid;
  const realLstat = fs.lstatSync;
  process.getuid = () => 1000;
  fs.lstatSync = function (p, o) { const st = realLstat.call(this, p, o); if (st) st.uid = set.has(path.resolve(String(p))) ? 2000 : 1000; return st; };
  try { return fn(); } finally { fs.lstatSync = realLstat; process.getuid = realGetuid; }
}

test('NOT READ, form with a .git: a repository above the start folder that is not the runner\'s own no longer marks the project; the hook names the folder now in use, once', () => {
  const root = tmpRoot('git');
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const outside = path.join(root, 'outside'); fs.mkdirSync(path.join(outside, '.git'), { recursive: true });
    const start = path.join(outside, 'proj', 'src'); fs.mkdirSync(start, { recursive: true });
    const stand = writeOwnerStandIn(home);
    const r = runSessionStart(start, home, foreignChild(stand, [path.join(outside, '.git')]));
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = r.stdout.split('\n').filter((l) => l.includes('NOT READ'));
    assert.strictEqual(lines.length, 1, 'the notice is printed exactly once');
    assert.match(lines[0], /^\[CoalWash\] NOT READ: .* has a \.git but could not be confirmed as yours/, 'form with a .git names the folder and says it was not confirmed');
    assert.ok(lines[0].includes(start), 'the folder now in use is named');
  } finally { cleanup(root); }
});

test('NOT READ, form without a .git: a config marker above the start folder, outside home, is no longer read; the hook says what to do', () => {
  const root = tmpRoot('mark');
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'CLAUDE.md'), '# outside\n', 'utf8');
    const start = path.join(outside, 'proj', 'src'); fs.mkdirSync(start, { recursive: true });
    const r = runSessionStart(start, home);
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = r.stdout.split('\n').filter((l) => l.includes('NOT READ'));
    assert.strictEqual(lines.length, 1, 'the notice is printed exactly once');
    assert.match(lines[0], /^\[CoalWash\] NOT READ: .* is outside your home folder, so a config file there no longer marks the project/, 'the outside-home form');
    assert.match(lines[0], /make that folder a git repository of your own, then start the session there/, 'the line names the action that makes the folder count again');
  } finally { cleanup(root); }
});

test('NOT READ, top-of-disk form: when the home is the top folder of the disk, the notice says the folder is not counted as inside home', () => {
  const root = tmpRoot('disk');
  try {
    const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'CLAUDE.md'), '# outside\n', 'utf8');
    const start = path.join(outside, 'proj'); fs.mkdirSync(start);
    const diskTop = path.parse(root).root;
    const line = movedRootNotice({ cwd: start, home: diskTop });
    assert.ok(line, 'a notice is produced');
    assert.match(line, /^\[CoalWash\] NOT READ: .* is not counted as inside your home folder, which is the top folder of the disk/, 'the top-of-disk form');
    assert.ok(!line.includes('\n') && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(line), 'one line, no control characters');
  } finally { cleanup(root); }
});

test('NOT READ, a right-to-left override in a folder name reaches the line by its code: no format or control character survives', (t) => {
  const root = tmpRoot('rlo');
  try {
    const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'CLAUDE.md'), '# outside\n', 'utf8');
    const start = path.join(outside, 'proj\u202Ex');
    try { fs.mkdirSync(start); } catch (err) { t.skip(`this volume refuses the name (${err.code})`); return; }
    const line = movedRootNotice({ cwd: start, home: path.parse(root).root });
    assert.ok(line, 'a notice is produced');
    assert.ok(!/[\p{Cf}\p{Zl}\p{Zp}\p{Cc}]/u.test(line), `no format, separator or control character reaches the line: ${JSON.stringify(line)}`);
    assert.ok(line.includes('proj\\u202ex'), 'the override is shown by its code, the name still reads in its own order');
  } finally { cleanup(root); }
});

test('NOT READ, silence: a start folder INSIDE home gets no notice, and the hook still prints its own SessionStart notice beside it', () => {
  const root = tmpRoot('inside');
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    fs.writeFileSync(path.join(root, '.coalwash.json'), '{ "coalwashMode": "auto" }', 'utf8'); // above home: never read
    const proj = path.join(home, 'proj'); fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
    const start = path.join(proj, 'src'); fs.mkdirSync(start, { recursive: true });
    // Positive effect beside the silence: an unreadable project config inside home is reported by the existing UMB-174 notice.
    fs.mkdirSync(path.join(proj, '.claude', 'coal'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.claude', 'coal', 'coalwash.json'), '{ not json', 'utf8');
    const r = runSessionStart(start, home);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes('NOT READ'), 'no NOT READ notice inside home');
    assert.ok(r.stdout.includes('[CoalWash]'), 'the existing SessionStart notice still prints');
  } finally { cleanup(root); }
});

test('the project root decision: home at the top of a disk, a foreign .git above the project does not make the folder above it the root', () => {
  const root = tmpRoot('rootdisk');
  try {
    const outside = path.join(root, 'outside'); fs.mkdirSync(path.join(outside, '.git'), { recursive: true });
    const proj = path.join(outside, 'proj'); fs.mkdirSync(proj);
    const diskTop = path.parse(root).root;
    const got = withForeignOwner([path.join(outside, '.git')], () => findProjectRoot(proj, diskTop));
    assert.strictEqual(got, proj, `the project folder is its own root, not the folder with the foreign .git: ${got}`);
  } finally { cleanup(root); }
});

test('a session started in its Claude config folder roots at that folder, the folder outside home that holds its own .git (Y)', () => {
  const root = tmpRoot('cfgdir');
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const repo = path.join(root, 'repo'); fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const cfg = path.join(repo, 'claude-config'); fs.mkdirSync(path.join(cfg, '.git'), { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const got = withForeignOwner([], () => findProjectRoot(cfg, home)); // t573: the runner owns every path here, on every platform
    assert.strictEqual(got, cfg, 'Y: the start is its own marked folder: the config folder answers, never a folder above it');
    assert.notStrictEqual(got, repo, 'the answer is not the folder above');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    cleanup(root);
  }
});

test('configure: a project config written from a start folder below a .git the runner does not own lands in the start folder, not in the folder with that .git', () => {
  const root = tmpRoot('cfg');
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const repo = path.join(root, 'repo'); fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const start = path.join(repo, 'src'); fs.mkdirSync(start);
    const stand = writeOwnerStandIn(home);
    const foreign = foreignChild(stand, [path.join(repo, '.git')]);
    const r = spawnSync(process.execPath, [...foreign.args, CONFIGURE, '--coalwashMode', 'manual'], {
      cwd: start, env: hostEnv(home, foreign.env), encoding: 'utf8', timeout: 60000,
    });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(start, '.claude', 'coal', 'coalwash.json')), 'the project config is written in the start folder');
    assert.ok(!fs.existsSync(path.join(repo, '.claude', 'coal', 'coalwash.json')), 'nothing is written into the folder with the foreign .git');
  } finally { cleanup(root); }
});

test('the 8.3 short spelling of a start folder walks to the canonical long spelling of the project root', (t) => {
  const root = tmpRoot('short');
  try {
    // Inside home (home is the root): the walk takes the marked branch, the one this cell is about.
    const home = root;
    const repo = path.join(root, 'longproj'); fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const src = path.join(repo, 'src'); fs.mkdirSync(src);
    // The short name of the repository folder, asked of the volume itself (the same probe the 8.3 suite runner uses).
    const probe = spawnSync('cmd', ['/d', '/c', `for %A in ("${repo}") do @echo %~sA`], { env: hostEnv(home), encoding: 'utf8', timeout: 15000, windowsVerbatimArguments: true });
    const short = (probe.stdout || '').trim();
    if (!short || !short.includes('~')) { t.skip('this volume gives no 8.3 name for the folder'); return; }
    const got = findProjectRoot(path.join(short, 'src'), home);
    assert.strictEqual(got, real(repo), `the walk returns the canonical long spelling, not the short one: ${got}`);
  } finally { cleanup(root); }
});

// N1 (order 1328, under (Y)): a session started below its Claude config folder, itself a git repository, roots at that folder, never above it.
function configFolderTree(tag) {
  const root = tmpRoot(tag);
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const repo = path.join(root, 'repo'); fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const cfg = path.join(repo, 'claude-configuration'); fs.mkdirSync(path.join(cfg, '.git'), { recursive: true });
  fs.mkdirSync(path.join(cfg, 'projects'));
  return { root, home, cfg };
}

test('N1: a session started below its Claude config folder roots at that folder under (Y), never above it, outside home', () => {
  const { root, home, cfg } = configFolderTree('cfgbelow');
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const got = withForeignOwner([], () => findProjectRoot(path.join(cfg, 'projects'), home));
    assert.strictEqual(got, cfg, `Y: the walk stops at the marked config folder: ${got}`);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    cleanup(root);
  }
});

test('N1: a session started at the Claude config folder\'s 8.3 short name roots at the same folder as the long name (Y)', (t) => {
  const { root, home, cfg } = configFolderTree('cfg83');
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const probe = spawnSync('cmd', ['/d', '/c', `for %A in ("${cfg}") do @echo %~sA`], { env: hostEnv(home), encoding: 'utf8', timeout: 15000, windowsVerbatimArguments: true });
    const short = (probe.stdout || '').trim();
    if (!short || !short.includes('~') || short.toLowerCase() === cfg.toLowerCase()) { t.skip('this volume gives no 8.3 name for the config folder'); return; }
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const got = withForeignOwner([], () => findProjectRoot(path.join(short, 'projects'), home));
    assert.strictEqual(got, cfg, `Y: the 8.3 spelling walks to the same root as the long one: ${got}`);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    cleanup(root);
  }
});

test('N1: the moved-root notice never names a Claude config folder as the folder it moved from (Y)', () => {
  const { root, home, cfg } = configFolderTree('cfgnotice');
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const line = withForeignOwner([], () => movedRootNotice({ cwd: path.join(cfg, 'projects'), home }));
    assert.ok(line === null || !line.includes(`NOT READ: "${cfg}" `), `no notice names the config folder as the old root: ${line}`);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    cleanup(root);
  }
});

// Order 1332: a folder above the session's start whose .git is another account's never becomes the project, from any start.
// The tree: theirs/ holds a .git of another account; theirs/claude-config/ is the Claude config folder, with an owned .git;
// the session starts in theirs/claude-config/projects.
function foreignAboveTree(tag) {
  const root = tmpRoot(tag);
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const theirs = path.join(root, 'theirs'); fs.mkdirSync(path.join(theirs, '.git'), { recursive: true });
  const cfg = path.join(theirs, 'claude-config'); fs.mkdirSync(path.join(cfg, '.git'), { recursive: true });
  const projects = path.join(cfg, 'projects'); fs.mkdirSync(projects);
  return { root, home, theirs, cfg, projects };
}
function withConfigDir(dir, fn) {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  try { return fn(); } finally { if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev; }
}

test('order 1332 row 1: a session below its config folder roots at that folder, never at the foreign folder above it (Y)', () => {
  const { root, home, theirs, cfg, projects } = foreignAboveTree('row1');
  try {
    const got = withConfigDir(cfg, () => withForeignOwner([path.join(theirs, '.git')], () => findProjectRoot(projects, home)));
    assert.strictEqual(got, cfg, `Y: the marked config folder answers, not the foreign folder ${theirs}: got ${got}`);
  } finally { cleanup(root); }
});

test('order 1332 row 2: the Antigravity root for the same start is the config folder, not the foreign folder above it (Y)', () => {
  const { root, home, theirs, cfg, projects } = foreignAboveTree('row2');
  try {
    const got = withConfigDir(cfg, () => withForeignOwner([path.join(theirs, '.git')], () => findAgProjectRoot(projects, home)));
    assert.notStrictEqual(got, theirs, `the Antigravity root is not ${theirs}: got ${got}`);
    assert.strictEqual(got, cfg);
  } finally { cleanup(root); }
});

test('order 1332 row 4: the moved-root notice for that start names the foreign folder and the folder now in use (Y)', () => {
  const { root, home, theirs, cfg, projects } = foreignAboveTree('row4');
  try {
    const line = withConfigDir(cfg, () => withForeignOwner([path.join(theirs, '.git')], () => movedRootNotice({ cwd: projects, home })));
    assert.ok(line, 'the session moved off the foreign folder, so the notice is not null');
    assert.ok(line.includes(`the project folder is now "${cfg}"`), `the notice names the folder now in use: ${line}`);
    assert.ok(line.includes(theirs), `the notice names the foreign folder it moved from: ${line}`);
  } finally { cleanup(root); }
});

test('order 1332 row 6: a start AT its config folder roots at that folder when the folder above holds a .git that is not yours', () => {
  const { root, home, theirs, cfg } = foreignAboveTree('row6');
  try {
    const got = withConfigDir(cfg, () => withForeignOwner([path.join(theirs, '.git')], () => findProjectRoot(cfg, home)));
    assert.strictEqual(got, cfg, `the walk never roots in ${theirs}, whose .git is foreign: got ${got}`);
  } finally { cleanup(root); }
});

test('order 1332 row 6 control: a start AT its config folder roots at that folder under (Y), with no .git above it', () => {
  const root = tmpRoot('row6c');
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const parent = path.join(root, 'parent'); fs.mkdirSync(parent);
    const cfg = path.join(parent, 'claude-config'); fs.mkdirSync(path.join(cfg, '.git'), { recursive: true });
    const got = withConfigDir(cfg, () => withForeignOwner([], () => findProjectRoot(cfg, home)));
    assert.strictEqual(got, cfg, 'Y: the start folder has its own .git, so it answers; no folder above is read');
  } finally { cleanup(root); }
});

// Order 1340, F2: the moved-root notice does not say a runner's own repository "could not be confirmed as yours". Shape (study rows 18,
// 19, S5): mine3/.git is mine, mine3/claude-config/.git is mine (the configuration folder), the start is claude-config/projects.
test('order 1340 F2: the notice for a move to a configuration folder that holds its own .git does not say the runner\'s repository is unconfirmed', () => {
  const root = tmpRoot('f2');
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const mine3 = path.join(root, 'mine3'); fs.mkdirSync(path.join(mine3, '.git'), { recursive: true });
    const cfg = path.join(mine3, 'claude-config'); fs.mkdirSync(path.join(cfg, '.git'), { recursive: true });
    const sub = path.join(cfg, 'projects'); fs.mkdirSync(sub);
    process.env.CLAUDE_CONFIG_DIR = cfg;
    const line = withForeignOwner([], () => movedRootNotice({ cwd: sub, home }));
    assert.ok(line, 'the project moved, so a notice is said');
    assert.ok(!line.includes('could not be confirmed as yours'), `the runner's own repository is not unconfirmed: ${line}`);
    assert.ok(line.includes(cfg), `the notice names the project folder now in use: ${line}`);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
    cleanup(root);
  }
});

// A path in the notice stands in double quotes, with the characters a shell or a reader could take for something else shown by
// their code. The folder name below holds several of them.
const ODD_NAME = "p$(echo M) `echo M` 'q' & 50% !x!";
const byCode = (s) => `"${s.replace(/[$`'"%!]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`;

test('the session-start notice shows each path in quotes and by code, and names no command', () => {
  const root = tmpRoot('odd');
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const odd = path.join(root, ODD_NAME); fs.mkdirSync(odd);
    fs.writeFileSync(path.join(odd, 'CLAUDE.md'), '# x\n');
    const start = path.join(odd, 'src'); fs.mkdirSync(start);
    const r = runSessionStart(start, home);
    assert.strictEqual(r.status, 0, r.stderr);
    const line = r.stdout.split('\n').find((l) => l.includes('NOT READ'));
    assert.ok(line, r.stdout);
    assert.ok(line.includes(`${byCode(odd)} is outside your home folder`), line);
    assert.ok(line.includes(`the project folder is now ${byCode(start)}.`), line);
    assert.ok(line.includes(`If ${byCode(odd)} is your project, make that folder a git repository of your own, then start the session there`), line);
    assert.ok(line.includes(`Otherwise put the config at ${byCode(path.join(start, '.claude', 'coal', 'coalwash.json'))}.`), line);
    assert.ok(!line.includes('$(echo') && !line.includes('git init'), line);
  } finally { cleanup(root); }
});

test('a backslash that would read as part of a code, or that ends a path, is shown by its own code', async () => {
  const { quoteShownPath } = await import('./receipt.mjs');
  assert.strictEqual(quoteShownPath('a\\u0041b\\c'), '"a\\u005cu0041b\\c"');
  assert.strictEqual(quoteShownPath('C:\\'), '"C:\\u005c"');
  // a folder named like a long code, against the character that code stands for
  assert.notStrictEqual(quoteShownPath('C:\\a\\u{e0001}'), quoteShownPath(`C:\\a${String.fromCodePoint(0xe0001)}`));
});

test('on Antigravity the notice speaks of the repository, not of a marked folder inside it', () => {
  const root = tmpRoot('agline');
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const repo = path.join(root, 'R'); fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const room = path.join(repo, 'room'); const start = path.join(room, 'src'); fs.mkdirSync(start, { recursive: true });
    fs.writeFileSync(path.join(room, 'CLAUDE.md'), '# room\n');
    withForeignOwner([path.join(repo, '.git')], () => {
      const ag = movedRootNotice({ cwd: start, home, platform: 'antigravity' });
      assert.ok(ag && ag.includes(`If ${byCode(repo)} is your project`), `${ag}`);
      assert.ok(!ag.includes(`${byCode(room)}`), ag);
      const cc = movedRootNotice({ cwd: start, home });
      assert.ok(cc && cc.includes(`If ${byCode(room)} is your project`), `${cc}`);
    });
  } finally { cleanup(root); }
});
