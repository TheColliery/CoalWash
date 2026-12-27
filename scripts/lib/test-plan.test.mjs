// scripts/lib/test-plan.mjs: the room's wave-run numbers and the declared-test floor (09a; testing.md, the TAP-names MUST).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as plan from './test-plan.mjs';
import { declaredTopLevelTests, shortfallResults, HEAP_MB, TEST_TIMEOUT_MS, FILE_CLOCK_MS, RUN_TIMEOUT_MS, SLOWEST_FILE_MS, CI_SLOWEST_FILE_MIN_MS, removeTree, TEARDOWN_BUDGET_MS, TEARDOWN_POLL_MS, GIT_LINGER_MAX_MS } from './test-plan.mjs';
import os from 'node:os';
import { spawn } from 'node:child_process';

const ROOM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// fire 63: the shape PR #22's red had, without git: a child that outlives its caller's call with its cwd inside the temp project. On Windows a plain
// rmSync of that project throws EBUSY or EPERM until the child exits; on a POSIX host the removal succeeds either way (the platform deletes a cwd).
test('removeTree removes a temp project while a child process still holds it as its cwd (fire 63, PR #22: EBUSY in a teardown)', async (t) => {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'cw-teardown-')));
  const HOLD_MS = 2000;
  // the child's HOME and temp point into the sandbox (CodeRabbit t120): it writes nothing, and if it ever did, nothing would reach the real home
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir };
  const child = spawn(process.execPath, ['-e', `require('fs').writeFileSync('ready', ''); setTimeout(() => {}, ${HOLD_MS})`], { cwd: dir, env, stdio: 'ignore', windowsHide: true });
  const exited = new Promise((res) => child.once('exit', res));
  t.after(async () => {
    child.kill();
    await exited;
    assert.ok(dir.startsWith(tmp + path.sep), `refusing to remove ${dir}: not under ${tmp}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const READY_POLLS = 1500; // bounded by a count of 20 ms polls, never a wall-clock assertion (CodeRabbit t120); the file clock is the outer bound
  for (let polls = 0; !fs.existsSync(path.join(dir, 'ready')); polls++) {
    assert.ok(polls < READY_POLLS, `the holding child never started (${READY_POLLS} polls)`);
    await new Promise((res) => setTimeout(res, 20));
  }
  removeTree(dir);
  assert.ok(!fs.existsSync(dir), 'the held project is gone');
});

test('removeTree gives up loudly: a directory still held when the budget runs out throws its own error, and a non-hold error throws at once', (t) => {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(tmp, 'cw-teardown-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const real = fs.rmSync;
  let calls = 0;
  try {
    fs.rmSync = () => { calls++; throw Object.assign(new Error('held'), { code: 'EBUSY' }); };
    assert.throws(() => removeTree(dir, { budgetMs: 250, pollMs: 50 }), { code: 'EBUSY' });
    assert.ok(calls >= 3, `it polled before giving up (${calls} calls)`);
    calls = 0;
    fs.rmSync = () => { calls++; throw Object.assign(new Error('bad'), { code: 'EINVAL' }); };
    assert.throws(() => removeTree(dir, { budgetMs: 5000, pollMs: 50 }), { code: 'EINVAL' });
    assert.equal(calls, 1, 'a non-hold error is never retried');
  } finally { fs.rmSync = real; }
});

test('the teardown budget clears the longest measured git linger at least 3x and stays inside the per-test clock', () => {
  assert.ok(TEARDOWN_BUDGET_MS >= 3 * GIT_LINGER_MAX_MS, `budget ${TEARDOWN_BUDGET_MS} ms against a linger of ${GIT_LINGER_MAX_MS} ms`);
  assert.ok(TEARDOWN_BUDGET_MS * 4 < TEST_TIMEOUT_MS, 'a test with a few held teardowns still ends inside its own clock');
  assert.ok(TEARDOWN_POLL_MS > 0 && TEARDOWN_POLL_MS < TEARDOWN_BUDGET_MS);
});

test('declaredTopLevelTests counts the test( calls that start a line in column 0, the skip/todo/only forms included, in LF and in CRLF', () => {
  const lf = ["import { test } from 'node:test';", "test('a', () => {});", "test.skip('b', () => {});", "test.todo('c');", "test.only('d', () => {});", ''].join('\n');
  assert.equal(declaredTopLevelTests(lf), 4);
  assert.equal(declaredTopLevelTests(lf.replace(/\n/g, '\r\n')), 4);
});

test('declaredTopLevelTests never counts an indented, a commented-out or a member test( call: the floor is a LOWER bound', () => {
  const text = ["for (const v of list) {", "  test(`row ${v}`, () => {});", "}", "// test('old', () => {});", "t.test('sub', () => {});", "contest('x');", ''].join('\n');
  assert.equal(declaredTopLevelTests(text), 0);
});

test('shortfallResults turns a PASS that reported fewer tests than it declares into a FAIL naming both numbers, and leaves every other result alone', () => {
  const text = ["test('one', () => {});", "test('two', () => { process.exit(0); });", "test('three', () => {});", ''].join('\n');
  const read = (f) => (f === 'gone.test.mjs' ? null : text);
  const results = [
    { file: 'short.test.mjs', status: 'PASS', counts: { tests: 1 } },
    { file: 'whole.test.mjs', status: 'PASS', counts: { tests: 3 } },
    { file: 'more.test.mjs', status: 'PASS', counts: { tests: 7 } },
    { file: 'red.test.mjs', status: 'FAIL', counts: { tests: 0 }, reason: 'not ok: x' },
    { file: 'skipped.test.mjs', status: 'SKIP', counts: { tests: 2 } },
    { file: 'gone.test.mjs', status: 'PASS', counts: { tests: 1 } },
  ];
  const out = shortfallResults(results, read);
  assert.deepEqual(out.map((r) => r.status), ['FAIL', 'PASS', 'PASS', 'FAIL', 'FAIL', 'PASS']);
  assert.match(out[0].reason, /^declares 3 top-level test\(s\) but the run reported 1 /);
  assert.equal(out[3].reason, 'not ok: x', 'a red file keeps its own reason');
  assert.equal(results[0].status, 'PASS', 'the input array is not mutated');
});

// 14a fire 53: on Node 22 `--test-timeout` bounds a whole FILE (per test only since Node 24, nodejs/node #57672), so the per-test number is
// also the Node 22 file clock. At 120 s it sat 1.53x above the slowest file measured on this box and cut apply.test.mjs on CI's Windows Node 22
// leg (78f24f2, check-run 115828019366: test timed out after 120000ms).
// 15b fire 56 (L54-1): the box's figure is not the CI figure. CI's Windows Node 22 leg cut apply.test.mjs at 120,006 ms, and its
// green run prints no per-file time, so that number is a LOWER bound; both bases are declared and the larger one sizes the clocks.
test('the per-test bound and the file clock each clear the slower of the two declared bases (this box, CI lower bound) at least 3x, because on Node 22 the per-test bound is the clock of a whole file', () => {
  for (const [name, n] of [['SLOWEST_FILE_MS', SLOWEST_FILE_MS], ['CI_SLOWEST_FILE_MIN_MS', CI_SLOWEST_FILE_MIN_MS]]) assert.ok(Number.isInteger(n) && n > 0, `${name} is declared`);
  assert.ok(CI_SLOWEST_FILE_MIN_MS >= 120006, 'a measured lower bound only rises: CI cut the file at 120,006 ms on 78f24f2');
  const basis = Math.max(SLOWEST_FILE_MS, CI_SLOWEST_FILE_MIN_MS);
  assert.ok(TEST_TIMEOUT_MS >= 3 * basis, `TEST_TIMEOUT_MS ${TEST_TIMEOUT_MS} must be at least 3x the slower basis ${basis}`);
  assert.ok(FILE_CLOCK_MS >= 3 * basis, `FILE_CLOCK_MS ${FILE_CLOCK_MS} must be at least 3x the slower basis ${basis}`);
});

// CW-153 (order 1176): the whole-run deadline is chosen by where the run is. Every test below hands runDeadlineMs its env: the suite itself runs on CI
// with GITHUB_ACTIONS=true, so a test that read the ambient env would test one branch there and the other one here.
const OLD_MARGIN = 1.8; // the least margin a whole-run deadline keeps over its own basis, the one it was first set with (CWK-154)
const MAX_HOLD_MS = 45 * 60000; // the kill of a stuck run is never sent later than this, on CI or off it

// The run of 2026-12-10 09:04 was killed at 600 s with one of 83 files left: under this bound it ends by itself.
test('off CI the whole-run deadline clears the projected loaded run by the old 1.8x margin (CW-153)', () => {
  const local = plan.runDeadlineMs({});
  assert.ok(Number.isInteger(plan.LOADED_RUN_MS) && plan.LOADED_RUN_MS >= 1369000, 'the basis is declared; a measured or projected loaded run only raises it');
  assert.ok(local >= OLD_MARGIN * plan.LOADED_RUN_MS, `${local} ms must be at least ${OLD_MARGIN}x the loaded basis ${plan.LOADED_RUN_MS} ms`);
  assert.equal(local, plan.LOCAL_RUN_TIMEOUT_MS);
});

// The kill itself is the canon runner's and is already held by wave-run.test.mjs, 'the whole-run deadline kills a hung file's tree and the run ends; ...':
// a file that never ends is killed at the deadlineMs it is given, the result is FAIL, the next file is NOT-RUN and exitCode is 1. Here: the value is a clock.
test('a hang still dies: for every shape of GITHUB_ACTIONS the whole-run deadline is a finite whole number above the file clock and at most 45 minutes, and only the exact value true is CI', () => {
  for (const env of [{}, { GITHUB_ACTIONS: undefined }, { GITHUB_ACTIONS: 'true' }, { GITHUB_ACTIONS: 'false' }, { GITHUB_ACTIONS: '' }, { GITHUB_ACTIONS: '1' }]) {
    const ms = plan.runDeadlineMs(env);
    const shape = JSON.stringify(env);
    assert.ok(Number.isInteger(ms) && ms > 0, `${shape}: ${ms} is a positive whole number`);
    assert.ok(ms > FILE_CLOCK_MS, `${shape}: ${ms} ms is above the file clock, so one hung file is ended by its own clock first`);
    assert.ok(ms <= MAX_HOLD_MS, `${shape}: ${ms} ms is at most ${MAX_HOLD_MS} ms`);
    assert.equal(ms, env.GITHUB_ACTIONS === 'true' ? RUN_TIMEOUT_MS : plan.LOCAL_RUN_TIMEOUT_MS, shape);
  }
});

// CW-153, INSPECT 1177 H1: the CI value used to rest on a run of this box. CI's macOS Node 22 leg cut a healthy run at 601 s (job 148901168353, 439ea4f).
test('on CI the whole-run deadline clears the run CI cut by at least 1.8x, and one file hung to its own clock on top of that run still ends by itself (CW-153)', () => {
  const ci = plan.runDeadlineMs({ GITHUB_ACTIONS: 'true' });
  assert.ok(Number.isInteger(plan.CI_RUN_MIN_MS) && plan.CI_RUN_MIN_MS >= 601000, 'the CI basis is declared; a measured lower bound only rises');
  assert.ok(ci >= OLD_MARGIN * plan.CI_RUN_MIN_MS, `${ci} ms must be at least ${OLD_MARGIN}x the CI basis ${plan.CI_RUN_MIN_MS} ms`);
  assert.ok(ci > plan.CI_RUN_MIN_MS + FILE_CLOCK_MS, `${ci} ms must be above the CI basis plus one whole file clock`);
});

test('on CI the whole-run deadline is RUN_TIMEOUT_MS and leaves the gate job at least 3 minutes of the timeout-minutes ci.yml gives it', () => {
  const yml = fs.readFileSync(path.join(ROOM, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  const gate = /\n  gate:\n((?:(?: {4}.*| *)\n)+)/.exec(yml);
  assert.ok(gate && /run: node scripts\/test\.mjs/.test(gate[1]), 'the gate job is found and runs the suite');
  const minutes = Number(/^    timeout-minutes: (\d+)/m.exec(gate[1])[1]);
  const ci = plan.runDeadlineMs({ GITHUB_ACTIONS: 'true' });
  assert.equal(ci, RUN_TIMEOUT_MS);
  assert.ok(minutes * 60000 - ci >= 3 * 60000, `${ci} ms leaves less than 3 minutes of the gate job's ${minutes}`);
});

test('the suite runner and batch.mjs both take the whole-run deadline from runDeadlineMs(process.env), and neither names a constant of it', () => {
  for (const [file, call] of [['test.mjs', /deadlineMs: plan\.runDeadlineMs\(process\.env\)/], ['batch.mjs', /= Math\.ceil\(runDeadlineMs\(process\.env\) \* SUITE_DEADLINE_MARGIN\);/]]) {
    const src = fs.readFileSync(path.join(ROOM, 'scripts', file), 'utf8');
    assert.match(src, call, `${file} derives its deadline from runDeadlineMs`);
    assert.doesNotMatch(src, /RUN_TIMEOUT_MS/, `${file} names no whole-run constant`);
  }
  const margin = /^const SUITE_DEADLINE_MARGIN = ([\d.]+);/m.exec(fs.readFileSync(path.join(ROOM, 'scripts', 'batch.mjs'), 'utf8'));
  assert.ok(margin && Number(margin[1]) > 1, 'batch.mjs waits longer than the suite allows itself, so the suite ends itself first');
});

test('the room numbers are finite and nest (test < file < run, on CI and off it), and every roster file runs under the wave runner (no direct run, 09b)', () => {
  for (const n of [HEAP_MB, TEST_TIMEOUT_MS, FILE_CLOCK_MS, RUN_TIMEOUT_MS, plan.LOCAL_RUN_TIMEOUT_MS]) assert.ok(Number.isInteger(n) && n > 0);
  assert.ok(HEAP_MB <= 2048, 'dispatch-transport.md: a test child runs under a heap cap of 2048 MB or lower');
  assert.ok(TEST_TIMEOUT_MS < FILE_CLOCK_MS && FILE_CLOCK_MS < RUN_TIMEOUT_MS && FILE_CLOCK_MS < plan.LOCAL_RUN_TIMEOUT_MS);
  assert.equal(plan.DIRECT_FILES, undefined, 'the 09a direct run is gone');
  assert.equal(plan.runDirect, undefined, 'the 09a direct run is gone');
  const runner = fs.readFileSync(path.join(ROOM, 'scripts', 'test.mjs'), 'utf8');
  assert.match(runner, /runWaves\(\{ files: TESTS, /, 'the whole roster goes to the wave runner');
  assert.ok(runner.includes("'scripts/lib/wave-run.test.mjs'"), 'wave-run.test.mjs is on the roster');
});

// 733 (29ft fix unit b): removeTree refuses a target outside the temp root it owns, BEFORE any delete. fs.rmSync is stubbed to throw a
// sentinel, so a missing guard is caught by the sentinel and nothing real is ever removed.
// N739-1: the bait is the test's own fresh folder (repo scratchpad/, gitignored) with one marker, never a drive, home or repo root.
// No stub: the real helper runs, so a regressed guard can at worst delete this bait, and the existence check then fails.
test('733: removeTree refuses a path outside the temp root, and leaves it untouched', (t) => {
  const scratch = path.join(ROOM, 'scratchpad');
  fs.mkdirSync(scratch, { recursive: true });
  const bait = fs.realpathSync.native(fs.mkdtempSync(path.join(scratch, 'bait-')));
  t.after(() => {
    assert.ok(path.dirname(bait) === fs.realpathSync.native(scratch) && path.basename(bait).startsWith('bait-'), `refusing to remove ${bait}`);
    fs.rmSync(bait, { recursive: true, force: true });
  });
  const marker = path.join(bait, 'marker.txt');
  fs.writeFileSync(marker, 'bait');
  const rel = path.relative(fs.realpathSync.native(os.tmpdir()), bait);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) { t.skip('the checkout sits under the temp folder, so no bait outside the owned root exists here'); return; }
  assert.throws(() => removeTree(bait), { code: 'EREFUSED' });
  assert.ok(fs.existsSync(bait), 'the refused folder still exists');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'bait', 'its marker is untouched');
});

test('shortfallResults holds every part of the secret scan and the gate to its floor, and judges every other file by its count', () => {
  const two = "test('a', () => {});\ntest('b', () => {});\n";
  const read = () => two;
  const part = { file: 'scripts/secret-gate-3.test.mjs', status: 'PASS', counts: { tests: 1 } };
  const first = { file: 'scripts/secret-scan.test.mjs', status: 'PASS', counts: { tests: 1 } };
  const other = { file: 'scripts/verify.test.mjs', status: 'PASS', counts: { tests: 1 } };
  const [kept, judged, firstKept] = shortfallResults([part, other, first], read);
  assert.equal(firstKept, first, 'a first part is left to its floor');
  assert.equal(kept, part, 'a numbered part is left to its floor');
  assert.equal(judged.status, 'FAIL', 'any other file still fails when it reports fewer than it declares');
});
