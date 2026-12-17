// The "NOT READ" notice and the class-B cell for the project-root walk (order 1320, step 2 and step 4). Cells run the REAL
// conductor through a child process (hooks/coalwash-conductor.js, the SessionStart path); every home and root is made under
// os.tmpdir() at run time, never under or beside the repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { movedRootNotice } from './config-load.mjs';
import { discoverClassB } from './class-b.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(HERE, '..', '..', 'hooks', 'coalwash-conductor.js');

const real = (p) => fs.realpathSync.native(p);
function tmpRoot(tag) { return real(fs.mkdtempSync(path.join(os.tmpdir(), `cw-notice-${tag}-`))); }
function cleanup(root) { fs.rmSync(root, { recursive: true, force: true }); }

// The real hook, started in `cwd`, with `home` as the user's home. Environment carried across from the host is cleared where it
// would steer the walk (the host exports CLAUDE_PROJECT_DIR and its siblings to every hook process).
function runSessionStart(cwd, home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home };
  delete env.CLAUDE_CONFIG_DIR; delete env.CLAUDE_PROJECT_DIR; delete env.CLAUDE_PLUGIN_ROOT; delete env.CLAUDE_PLUGIN_DATA;
  return spawnSync(process.execPath, [HOOK], {
    cwd, env, encoding: 'utf8', timeout: 60000,
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'notice-cell' }),
  });
}

test('NOT READ, form with a .git: a repository above the start folder that is not the runner\'s own no longer marks the project; the hook names the folder now in use, once', () => {
  const root = tmpRoot('git');
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const outside = path.join(root, 'outside'); fs.mkdirSync(path.join(outside, '.git'), { recursive: true });
    const start = path.join(outside, 'proj', 'src'); fs.mkdirSync(start, { recursive: true });
    const r = runSessionStart(start, home);
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = r.stdout.split('\n').filter((l) => l.includes('NOT READ'));
    assert.strictEqual(lines.length, 1, 'the notice is printed exactly once');
    assert.match(lines[0], /^\[CoalWash\] NOT READ: .* has a \.git but could not be confirmed as yours/, 'form with a .git names the folder and says it was not confirmed');
    assert.ok(lines[0].includes(path.join(outside, 'proj', 'src')) || lines[0].includes(start), 'the folder now in use is named');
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
    assert.match(lines[0], /run git init in it/, 'the line names the action that makes the folder count again');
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

test('class-B: a foreign .git above a project outside home does not make the files between it and the project count as the project\'s own', () => {
  const root = tmpRoot('classb');
  try {
    const home = path.join(root, 'home'); fs.mkdirSync(home);
    const outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(outside, '.git'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'CLAUDE.md'), '# between\n', 'utf8');
    const proj = path.join(outside, 'proj'); fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# the project\n', 'utf8');
    const out = discoverClassB({ projectRoot: proj, home, cwd: proj, platform: 'claude-code' });
    const own = out.entries.map((e) => e.path);
    assert.ok(own.includes(path.join(proj, 'CLAUDE.md')), `fixture sanity: the project's own file is discovered: ${JSON.stringify(own)}`);
    assert.ok(!own.includes(path.join(outside, 'CLAUDE.md')), `the file between the foreign .git and the project is not the project's own: ${JSON.stringify(own)}`);
  } finally { cleanup(root); }
});
