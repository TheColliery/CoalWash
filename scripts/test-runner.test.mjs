// scripts/test.mjs, the two things its own file holds that no other test sees: the named FAIL line when the wave runner is missing (node/runtime.md §1), and the
// floors (a file under its floor is red). Each run is in a folder this test made with mkdtemp, removed at the test's end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as wave from './lib/wave-run.mjs';
import * as plan from './lib/test-plan.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOM = path.resolve(HERE, '..');
const RUNNER = path.join(ROOM, 'scripts', 'test.mjs');

// A folder of this test's own, the one line after it is made, removed at the test's end.
function ownFolder(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `coalwash-runner-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Every child this test starts gets its own temp and home, so no host value reaches it.
function hermeticEnv(dir) {
  const env = { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir, HOME: dir, USERPROFILE: dir };
  delete env.GITHUB_ACTIONS;
  return env;
}

test('scripts/test.mjs names the wave runner it cannot load, prints FAIL and exits red, and runs no suite', (t) => {
  const dir = ownFolder(t, 'nolib');
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(RUNNER, path.join(dir, 'scripts', 'test.mjs'));
  const out = spawnSync(process.execPath, [path.join(dir, 'scripts', 'test.mjs')], { cwd: dir, env: hermeticEnv(dir), encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stdout, /^FAIL test runner: cannot load the wave runner or scripts\/lib\/test-plan\.mjs/m);
  assert.doesNotMatch(out.stdout + out.stderr, /^\s+at /m, 'a named line, never a stack frame');
});

// A suite that ends itself with exit 0 after its first passing test: the TAP reports one test, and the floors file says it must report two.
// (the first test has to finish before the exit: node reports a test only once it is done, so an exit before that reads VACUOUS, not short)
const EARLY_END = "import { test } from 'node:test';\n" +
  "test('first', async () => { await new Promise((r) => setTimeout(r, 200)); });\n" +
  "test('second', async () => { await new Promise((r) => setTimeout(r, 200)); process.exit(0); });\n";

test('a file that reports fewer tests than its floor is a FAIL, and reads green with no floors file', async (t) => {
  const dir = ownFolder(t, 'floors');
  const rel = 'scripts/lib/vanish.test.mjs';
  fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), EARLY_END);
  const base = { files: [rel], cwd: dir, env: hermeticEnv(dir), heapMb: plan.HEAP_MB, fileTimeoutMs: plan.TEST_TIMEOUT_MS, fileClockMs: plan.FILE_CLOCK_MS, deadlineMs: plan.runDeadlineMs(process.env), serial: true };
  const green = await wave.runWaves({ ...base, floors: undefined });
  assert.equal(green.results[0].status, 'PASS', green.results[0].reason);
  assert.equal(green.exitCode, 0);
  const floorsFile = path.join(dir, 'scripts', 'test-expect.json');
  fs.writeFileSync(floorsFile, JSON.stringify({ floors: { [rel]: 2 } }));
  const red = await wave.runWaves({ ...base, floors: wave.readFloors(floorsFile) });
  assert.equal(red.results[0].status, 'FAIL');
  assert.match(red.results[0].reason, /under its floor of 2/);
  assert.notEqual(red.exitCode, 0);
});


// A copy of scripts/test.mjs over the real wave runner, with only its roster replaced: a file under its floor, a file that declares more tests than it reports,
// and a refused --write-floors each turn the run red. The early file is the one that ends itself after its first test; it is indented in one copy so that
// only the floor can answer for it, and at the start of its lines in the other so that the declared count can.
const LIB_COPIED = ['wave-run.mjs', 'test-plan.mjs', 'stdout-sync.mjs', 'machine-reading.mjs'];
const EARLY_INDENTED = "import { test } from 'node:test';\n" +
  "  test('one', async () => { await new Promise((r) => setTimeout(r, 200)); });\n" +
  "  test('two', async () => { await new Promise((r) => setTimeout(r, 200)); process.exit(0); });\n" +
  "  test('three', () => {});\n";
const EARLY_AT_COLUMN_ZERO = EARLY_INDENTED.replace(/^  test/gm, 'test');
const EARLY_FILE = 'scripts/early.test.mjs';
function rosterFixture(t, label, text, floors) {
  const dir = ownFolder(t, label);
  fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'hooks'));
  for (const f of LIB_COPIED) fs.copyFileSync(path.join(ROOM, 'scripts', 'lib', f), path.join(dir, 'scripts', 'lib', f));
  const src = fs.readFileSync(RUNNER, 'utf8').replaceAll('\r\n', '\n');
  const cut = src.replace(/const TESTS = \[[\s\S]*?\n\];/, () => `const TESTS = ${JSON.stringify([EARLY_FILE])};`);
  if (cut === src) throw new Error('the roster of scripts/test.mjs was not found');
  fs.writeFileSync(path.join(dir, 'scripts', 'test.mjs'), cut);
  fs.writeFileSync(path.join(dir, EARLY_FILE), text);
  if (floors) fs.writeFileSync(path.join(dir, 'scripts', 'test-expect.json'), JSON.stringify({ floors }));
  return dir;
}
function runFixture(dir, args = []) {
  const env = { ...hermeticEnv(dir), COALWASH_TEST_CONCURRENCY: '1' };
  return spawnSync(process.execPath, [path.join(dir, 'scripts', 'test.mjs'), ...args], { cwd: dir, env, encoding: 'utf8', timeout: 240000, windowsHide: true });
}

test('scripts/test.mjs turns a file under its floor red, and says which floor', (t) => {
  const dir = rosterFixture(t, 'floor', EARLY_INDENTED, { [EARLY_FILE]: 3 });
  const out = runFixture(dir);
  assert.notEqual(out.status, 0, out.stdout);
  assert.match(out.stdout, /under its floor of 3/);
});

test('scripts/test.mjs turns a file that reports fewer tests than it declares red, by the declared count', (t) => {
  const dir = rosterFixture(t, 'short', EARLY_AT_COLUMN_ZERO, { [EARLY_FILE]: 1 });
  const out = runFixture(dir);
  assert.notEqual(out.status, 0, out.stdout);
  assert.match(out.stdout, /declares 3 top-level test\(s\) but the run reported 1/);
});

test('scripts/test.mjs refuses --write-floors from a run that is not green, ends red, and writes no floors file', (t) => {
  const dir = rosterFixture(t, 'write', EARLY_AT_COLUMN_ZERO, null);
  const out = runFixture(dir, ['--write-floors']);
  assert.notEqual(out.status, 0, out.stdout);
  assert.match(out.stdout, /nothing written, the run is not green/);
  assert.equal(fs.existsSync(path.join(dir, 'scripts', 'test-expect.json')), false);
});
