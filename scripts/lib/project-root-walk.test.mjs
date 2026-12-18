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

// Study cells (order 1337, STUDY.md section 1, design (Y)): the answer is the shared walk alone, then the start. Each cell
// builds its own throwaway tree under the temp root, with CLAUDE_CONFIG_DIR set to its config folder for the cell only.
function studyTree(t, tag) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `prw-study-${tag}-`)));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home'); fs.mkdirSync(home);
  return { base, home };
}
function withConfigDir(dir, fn) {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  try { return fn(); } finally { if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev; }
}
// The foreign shape: T holds another account's .git; CFG is the config folder under T with my own .git; P is a project start in it.
function theirsFixture(t, tag) {
  const { base, home } = studyTree(t, tag);
  const T = path.join(base, 'T'); fs.mkdirSync(path.join(T, '.git'), { recursive: true });
  const CFG = path.join(T, 'claude-config'); fs.mkdirSync(path.join(CFG, '.git'), { recursive: true });
  const P = path.join(CFG, 'projects'); fs.mkdirSync(P);
  return { home, T, CFG, P, owned: new Set([CFG, path.join(CFG, '.git')]), foreign: new Set([T, path.join(T, '.git')]) };
}

test('study row 1 (Y): a project start below its config folder roots at the config folder, never at the foreign folder above (1.23.2: the foreign folder)', (t) => {
  const f = theirsFixture(t, 'r1');
  const got = withConfigDir(f.CFG, () => withOwners(f.owned, () => findProjectRoot(f.P, f.home)));
  assert.strictEqual(got, f.CFG);
  assert.notStrictEqual(got, f.T);
});

test('study row 2 (Y): the Antigravity root for the same start is the config folder, not the foreign folder (1.23.2: the foreign folder)', (t) => {
  const f = theirsFixture(t, 'r2');
  const got = withConfigDir(f.CFG, () => withOwners(f.owned, () => findAgProjectRoot(f.P, f.home)));
  assert.strictEqual(got, f.CFG);
  assert.notStrictEqual(got, f.T);
});

test('study row 6 and R6-A (Y): a start AT its config folder that holds my .git roots there, never at the foreign folder above (1.23.2: the foreign folder)', (t) => {
  const f = theirsFixture(t, 'r6');
  const got = withConfigDir(f.CFG, () => withOwners(f.owned, () => findProjectRoot(f.CFG, f.home)));
  assert.strictEqual(got, f.CFG);
  assert.notStrictEqual(got, f.T);
});

test('study row 9 (Y): a start AT a config folder with no .git of its own answers that folder, not the foreign folder above (1.23.2: the foreign folder)', (t) => {
  const { base, home } = studyTree(t, 'r9');
  const O = path.join(base, 's2', 'theirs'); fs.mkdirSync(path.join(O, '.git'), { recursive: true });
  const CFG = path.join(O, 'claude-config'); fs.mkdirSync(CFG, { recursive: true });
  const got = withConfigDir(CFG, () => withOwners(new Set(), () => findProjectRoot(CFG, home)));
  assert.strictEqual(got, CFG);
  assert.notStrictEqual(got, O);
});

test('study row 16 (S4), same on every design: a start AT a config folder with no .git inside my repository roots at my repository', (t) => {
  const { base, home } = studyTree(t, 'r16');
  const mine2 = path.join(base, 'mine2'); fs.mkdirSync(path.join(mine2, '.git'), { recursive: true });
  const CFG = path.join(mine2, 'claude-config'); fs.mkdirSync(CFG);
  const got = withConfigDir(CFG, () => withOwners(new Set([mine2, path.join(mine2, '.git')]), () => findProjectRoot(CFG, home)));
  assert.strictEqual(got, mine2, 'Y: the start has no marker of its own; the walk climbs to mine2 and counts its owned .git');
});

test('study row 18 (S5), THE NAMED LOSS (Y): a start AT a config folder that holds my own .git answers that folder, not my repository above (1.23.2: the repository)', (t) => {
  const { base, home } = studyTree(t, 'r18');
  const mine3 = path.join(base, 'mine3'); fs.mkdirSync(path.join(mine3, '.git'), { recursive: true });
  const CFG = path.join(mine3, 'claude-config'); fs.mkdirSync(path.join(CFG, '.git'), { recursive: true });
  const got = withConfigDir(CFG, () => withOwners(new Set([mine3, path.join(mine3, '.git'), CFG, path.join(CFG, '.git')]), () => findProjectRoot(CFG, home)));
  assert.strictEqual(got, CFG, 'the documented change: the config folder with my own .git is the project');
});

test('study row 20 (S6), (Y) = 1.23.2: a start AT a config folder with no marker anywhere answers that folder (X: the plain folder above)', (t) => {
  const { base, home } = studyTree(t, 'r20');
  const plain = path.join(base, 'plain'); fs.mkdirSync(plain);
  const CFG = path.join(plain, 'claude-config'); fs.mkdirSync(CFG);
  const got = withConfigDir(CFG, () => withOwners(new Set([plain]), () => findProjectRoot(CFG, home)));
  assert.strictEqual(got, CFG);
});

test('study H1 (Y): the default config folder in home with no marker answers that folder, not home (1.23.2: the folder itself)', (t) => {
  const { home } = studyTree(t, 'h1');
  const dotc = path.join(home, '.claude'); fs.mkdirSync(dotc);
  const got = withConfigDir(dotc, () => withOwners(new Set(), () => findProjectRoot(dotc, home)));
  assert.strictEqual(got, dotc);
  assert.notStrictEqual(got, home, 'home is not the project for the config folder with no marker');
});

test('study H8 (Y): a config folder in home with no marker anywhere answers that folder, not home (1.23.2: the folder itself)', (t) => {
  const { home } = studyTree(t, 'h8');
  const cfg = path.join(home, 'cfgonly'); fs.mkdirSync(cfg);
  const got = withConfigDir(cfg, () => withOwners(new Set(), () => findProjectRoot(cfg, home)));
  assert.strictEqual(got, cfg);
});

test('study H2 (inside-home control, same on 1.23.2 and Y): a start below the default config folder with no marker answers its own start', (t) => {
  const { home } = studyTree(t, 'h2');
  const dotc = path.join(home, '.claude'); const foo = path.join(dotc, 'projects', 'foo'); fs.mkdirSync(foo, { recursive: true });
  const got = withConfigDir(dotc, () => withOwners(new Set(), () => findProjectRoot(foo, home)));
  assert.strictEqual(got, foo);
});

test('study row 11 (R6-A below, Y): a start below a config folder with no .git of its own, under a foreign folder, answers the start (1.23.2: the foreign folder)', (t) => {
  const { base, home } = studyTree(t, 'r11');
  const O = path.join(base, 'O'); fs.mkdirSync(O, { recursive: true });
  const CFG = path.join(O, 'claude-config'); const P = path.join(CFG, 'projects'); fs.mkdirSync(P, { recursive: true });
  fs.mkdirSync(path.join(O, '.git'), { recursive: true });
  const got = withConfigDir(CFG, () => withOwners(new Set([CFG]), () => findProjectRoot(P, home)));
  assert.strictEqual(got, P);
  assert.notStrictEqual(got, O);
});

test('study row 14 (junction, Y): a start reached through a junction into my config folder answers the config folder, not the foreign folder (1.23.2: the foreign folder)', (t) => {
  const f = theirsFixture(t, 'r14');
  const mine = path.join(path.dirname(f.T), 'mine'); fs.mkdirSync(path.join(mine, '.git'), { recursive: true });
  const jproj = path.join(mine, 'jproj');
  try { fs.symlinkSync(f.P, jproj, 'junction'); } catch { t.skip('this volume makes no junction'); return; }
  const got = withConfigDir(f.CFG, () => withOwners(new Set([...f.owned, mine, path.join(mine, '.git')]), () => findProjectRoot(jproj, f.home)));
  assert.strictEqual(got, f.CFG);
  assert.notStrictEqual(got, f.T);
});

test('study row 19 (S5 below, Y): a start below a config folder that holds my own .git answers that config folder (1.23.2: my repository above)', (t) => {
  const { base, home } = studyTree(t, 'r19');
  const mine3 = path.join(base, 'mine3'); fs.mkdirSync(path.join(mine3, '.git'), { recursive: true });
  const CFG = path.join(mine3, 'claude-config'); fs.mkdirSync(path.join(CFG, '.git'), { recursive: true });
  const P = path.join(CFG, 'projects'); fs.mkdirSync(P);
  const owned = new Set([mine3, path.join(mine3, '.git'), CFG, path.join(CFG, '.git')]);
  const got = withConfigDir(CFG, () => withOwners(owned, () => findProjectRoot(P, home)));
  assert.strictEqual(got, CFG);
});

test('study H3 (inside-home control, same on 1.23.2 and Y): a .git in a folder of home answers that folder from a start below it', (t) => {
  const { home } = studyTree(t, 'h3');
  const p3 = path.join(home, 'p3'); fs.mkdirSync(path.join(p3, '.git'), { recursive: true });
  const sub = path.join(p3, 'sub'); fs.mkdirSync(sub);
  const got = withOwners(new Set(), () => findProjectRoot(sub, home));
  assert.strictEqual(got, p3);
});
