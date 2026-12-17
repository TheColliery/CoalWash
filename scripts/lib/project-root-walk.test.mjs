// The project walk (scripts/lib/config-load.mjs findProjectRoot, findAgProjectRoot): what a person's folders decide.
// Outside the home folder only a .git decides the project; inside home the room's markers do. The owner of a folder above
// the start is read through a stand-in here, so the cells give the same answer on Windows, where no owner can be read, and
// on macOS and Linux. Every fixture is a throwaway folder under the temp root, made at run time and removed by the cell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findProjectRoot, findAgProjectRoot } from './config-load.mjs';

const RUNNER = 1000;
const OTHER = 2000;

// Patches process.getuid and fs.lstatSync for one cell. A path in `owned` reads as the runner's, every other path as
// another account's. Returns fn's own value; the patches are restored in a finally.
function withOwners(owned, fn) {
  const realGetuid = process.getuid;
  const realLstat = fs.lstatSync;
  process.getuid = () => RUNNER;
  fs.lstatSync = function lstatSync(p, ...rest) {
    const st = realLstat.call(fs, p, ...rest);
    if (!st) return st;
    const copy = Object.create(st);
    copy.uid = owned.has(path.resolve(String(p))) ? RUNNER : OTHER;
    return copy;
  };
  try { return fn(); } finally { process.getuid = realGetuid; fs.lstatSync = realLstat; }
}

// A throwaway base folder: base/home is the fake home, base/outer holds a config, base/outer/proj is a project start.
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'prw-walk-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const real = fs.realpathSync.native(base);
  const dirs = { base: real, home: path.join(real, 'home'), outer: path.join(real, 'outer'), proj: path.join(real, 'outer', 'proj') };
  fs.mkdirSync(dirs.home);
  fs.mkdirSync(dirs.proj, { recursive: true });
  return dirs;
}

test('outside home, a config above the start folder with no .git does not mark the project: the start folder is the root', (t) => {
  const d = fixture(t);
  fs.writeFileSync(path.join(d.outer, 'CLAUDE.md'), '# outer\n');
  assert.equal(withOwners(new Set(), () => findProjectRoot(d.proj, d.home)), d.proj);
});

test('outside home, a .git in the start folder marks the project, with no owner read needed', (t) => {
  const d = fixture(t);
  fs.mkdirSync(path.join(d.proj, '.git'));
  assert.equal(withOwners(new Set(), () => findProjectRoot(d.proj, d.home)), d.proj);
});

test('outside home, a .git above the start folder that the runner owns marks the project', (t) => {
  const d = fixture(t);
  fs.mkdirSync(path.join(d.outer, '.git'));
  const owned = new Set([d.outer, path.join(d.outer, '.git')]);
  assert.equal(withOwners(owned, () => findProjectRoot(d.proj, d.home)), d.outer);
});

test('outside home, a .git above the start folder that another account owns does not mark the project: the start folder is the root', (t) => {
  const d = fixture(t);
  fs.mkdirSync(path.join(d.outer, '.git'));
  const owned = new Set([d.outer]); // the folder is the runner's, the .git inside it is not
  assert.equal(withOwners(owned, () => findProjectRoot(d.proj, d.home)), d.proj);
});

test('inside home, a config above home does not mark a start inside it: the walk stops at home', (t) => {
  const d = fixture(t);
  fs.writeFileSync(path.join(d.base, 'CLAUDE.md'), '# above home\n');
  const start = path.join(d.home, 'work');
  fs.mkdirSync(start);
  assert.equal(withOwners(new Set(), () => findProjectRoot(start, d.home)), start);
});

test('a start at home with a config in home marks home', (t) => {
  const d = fixture(t);
  fs.writeFileSync(path.join(d.home, 'CLAUDE.md'), '# home\n');
  assert.equal(withOwners(new Set(), () => findProjectRoot(d.home, d.home)), d.home);
});

test('an owned .git above home does not mark a start inside home', (t) => {
  const d = fixture(t);
  fs.mkdirSync(path.join(d.base, '.git'));
  const start = path.join(d.home, 'work');
  fs.mkdirSync(start);
  const owned = new Set([d.base, path.join(d.base, '.git'), start, d.home]);
  assert.equal(withOwners(owned, () => findProjectRoot(start, d.home)), start);
});

test('a start given with a dot-dot spelling answers the canonical folder', (t) => {
  const d = fixture(t);
  fs.mkdirSync(path.join(d.proj, '.git'));
  const spelled = path.join(d.proj, '..', 'proj');
  assert.equal(withOwners(new Set(), () => findProjectRoot(spelled, d.home)), d.proj);
});

test('the repository route: a CLAUDE.md above the start folder, outside home, with no .git, does not mark the repository', (t) => {
  const d = fixture(t);
  fs.writeFileSync(path.join(d.outer, 'CLAUDE.md'), '# outer\n');
  assert.equal(withOwners(new Set(), () => findAgProjectRoot(d.proj, d.home)), d.proj);
});
