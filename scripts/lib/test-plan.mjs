// The room's numbers for the canon wave runner, and the room's expectation check on what a run reported (09a). scripts/lib/wave-run.mjs (adopted by blob id
// from the .github canon) ships NO number of its own: the heap cap, the clock per test, the clock per file and the whole-run deadline are flags the room
// passes, and these are this room's. The shape is CoalLedger's scripts/lib/test-plan.mjs (09a), with this room's numbers and one change: a file that reports
// fewer tests than it declares is turned into a FAIL result (shortfallResults), so the run's ONE summary line reconciles it and reads RED.
//
// Dev tooling: scripts/test.mjs imports it, shipped code never does (build-plugin.mjs DEV_ONLY_LIBS; verify.mjs's lib roster names it).
// Since 09b every roster file runs under the canon runner: the 09a direct run of wave-run.test.mjs is gone (the canon's recorder child sets its own
// NODE_OPTIONS, K3), so this file holds only the numbers, the floor and, since fire 63, the tests' teardown removal (removeTree).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// BASIS, measured on this box, Node 24.19, 2026-10-09, 48 files through runWaves (scratchpad/09a/measure-waves.out; re-derive: that script, or the wave
// events of a run): the slowest file 78.3 s (apply.test.mjs) with up to three files running on a box already 73.6% busy; the whole run 333 s wall (it sizes no clock since 2026-12-10).
export const HEAP_MB = 2048; // dispatch-transport.md ninth amendment: every test child runs under a heap cap of 2048 MB or lower (the cap rides NODE_OPTIONS, so a test's own spawns inherit it)
export const SLOWEST_FILE_MS = 78300; // the BASIS above: apply.test.mjs under load, 2026-10-09 (re-measured 2026-10-14 alone, Node 24: 45.8-73.6 s, n=4)
// The CI basis (L54-1, 15b fire 56): CI's `gate (windows-latest · node 22)` cut apply.test.mjs at 120,006 ms on 78f24f2 (check-run 115828019366,
// 2026-10-14: "test timed out after 120000ms"). The green run on a4ea8a6 prints no per-file time (only the wave-run summary line), so this is a
// LOWER bound: the file takes at least this long on that leg. The clocks below are sized from the larger of the two bases.
export const CI_SLOWEST_FILE_MIN_MS = 120006;
// per TEST on Node 24 (--test-timeout), but per FILE on Node 22 (per test only since Node 24, nodejs/node #57672), so it is sized as a file clock:
// 3.04x the larger basis (CI_SLOWEST_FILE_MIN_MS). At 120000 it cut apply.test.mjs on CI's Windows Node 22 leg (78f24f2); 240000 (a4ea8a6) cleared the
// box's figure 3x but only the CI lower bound 2x (L54-1). The slowest single test is 20-39 s (apply.test.mjs's 8,000-name git fixture, 2026-10-14).
export const TEST_TIMEOUT_MS = 365000;
export const FILE_CLOCK_MS = 420000; // per FILE wall clock: 3.5x the larger basis, above the per-test bound; it ends a hang before the first test, which --test-timeout never reaches
// The whole run ON CI (CW-153). BASIS, GitHub's own record, read 2026-12-10: `gate (macos-latest · node 22)` on 439ea4f (job 148901168353) was killed at the
// old 600 s deadline with 80 of 83 files done, after a 601 s suite step, and the Windows and Ubuntu legs of that commit passed. So 601 s is a LOWER bound: that
// run needed more. Over the last 60 completed runs (2026-11-18 to 2026-12-10) the suite step's median on Node 22 is 420 s on macOS, 388 s on Windows and
// 243 s on Ubuntu, and no Node 24 or 26 leg took more than 365 s.
export const CI_RUN_MIN_MS = 601000;
// 19 minutes: 1.9x that lower bound, and above it plus one whole file clock (1,021 s), so one hung file on the slowest leg is ended by its own clock and the
// rest of the roster still runs. It stays inside the gate job's 25-minute timeout-minutes in ci.yml.
export const RUN_TIMEOUT_MS = 1140000;
// The whole run OFF CI (CW-153). The deadline counts plain wall time, and on a box other programs load that time grows past 600 s with nothing hung, so a
// local commit or push could not pass its gate. BASIS, this box, Node 24, 2026-12-10, 83 files (re-derive: scratchpad/46d4/size.mjs, over that day's outputs):
// - a quiet box (3 to 5 agent seats): five whole runs took 219 to 402 s, some with the commit or push gate's other steps around them;
// - 9 seats: killed at 600 s with 82 of 83 files done, only the last one still running;
// - 11 and 12 seats: killed at 601 s with 41 and 40 files done. A WAIT reading holds the next file while one runs, so the run had fallen to about one file at
//   a time (file time over wall time 1.10 and 1.07, against 2.27 to 4.14 on the quiet box), and the same files were 1.2 to 1.4 times slower.
// LOADED_RUN_MS is a PROJECTION, never a measured whole run: those two half-done runs, each at its own rate over the whole roster, need 1,182 to 1,369 s.
export const LOADED_RUN_MS = 1369000; // the largest of the six projections
// 1.84x the largest projection and six whole file clocks; nothing is claimed for a box past 12 seats. The clock does not stop while a WAIT holds the next
// file: a file is always running then, and it may be the one that hangs. THE PRICE: a single hung file still ends at FILE_CLOCK_MS, but the kill of a stuck
// run is sent at 42 minutes, not at 10. If that kill does not reach the child, the runner waits up to 6 minutes more for it to close; a child that lives on
// after that still holds this process open, and no clock here ends it.
export const LOCAL_RUN_TIMEOUT_MS = 2520000;
// GitHub Actions sets GITHUB_ACTIONS to the string true in every step. Any other value gets the local clock. That covers another CI service too, which has a
// job clock of its own or none: 42 minutes is a finite clock there as well.
export function runDeadlineMs(env = process.env) {
  return env.GITHUB_ACTIONS === 'true' ? RUN_TIMEOUT_MS : LOCAL_RUN_TIMEOUT_MS;
}

// The suite's TEARDOWN removal (fire 63; PR #22's red, job 116559157309: EBUSY from apply.test.mjs's clean() on windows-latest). Windows refuses to
// remove a directory a live process holds as its cwd. When spawnSync kills Git for Windows' launcher (cmd\git.exe) on ENOBUFS or a timeout, the real
// git.exe it started lives on with its cwd inside the test project (2.9-7.6 s, n=6, this box, scratchpad/14a/e63-linger.out), and spawnSync cannot wait
// for a grandchild. So every teardown removal of a temp project that ran git goes through removeTree, which retries on EBUSY/EPERM/ENOTEMPTY with fresh
// calls until TEARDOWN_BUDGET_MS. Node's own rmSync { maxRetries: 24, retryDelay: 100 } is not the instrument, because on Node 24.19 / Windows it
// waits for one holding shape and not another (scratchpad/14a, each probe run twice): with git's cwd held in a SUBDIRECTORY of the removed tree it
// retried and cleared in 4.0-7.2 s (e63-retryopt.out, e63-retryopt-2.out, 6 of 6), but with the removed directory ITSELF held as a child's cwd it
// raised EPERM after 0 ms and removed nothing (e63-rmprobe.out, 2 of 2); and a retrying call made after one plain call had already failed did not
// clear the git shape in 30 s (e63-witness-retry24.out, 5 of 5). A loop of fresh calls cleared both shapes (e63-witness-fix.out, 10 of 10; the
// held-cwd test in test-plan.test.mjs). A directory still held past the budget throws: a real leak stays loud.
export const GIT_LINGER_MAX_MS = 7639; // the longest the real git.exe outlived the killed launcher on this box (e63-linger.out, n=6)
export const TEARDOWN_BUDGET_MS = 30000; // about 4x GIT_LINGER_MAX_MS, and well inside the per-test clock
export const TEARDOWN_POLL_MS = 100;
const HELD = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY']);
// 733 (29ft fix unit b): the root removeTree may delete under is read ONCE, at load, from the real temp folder, never from the argument.
const TEMP_ROOT = fs.realpathSync.native(os.tmpdir());
// Throws EREFUSED unless dir resolves strictly under TEMP_ROOT; false when dir is already gone (nothing to delete).
export function assertUnderTempRoot(dir) {
  let real;
  try { real = fs.realpathSync.native(dir); } catch (e) { if (e && e.code === 'ENOENT') return false; throw e; }
  const rel = path.relative(TEMP_ROOT, real);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    throw Object.assign(new Error(`removeTree refuses ${dir}: it is not under the temp root ${TEMP_ROOT}`), { code: 'EREFUSED' });
  }
  return true;
}
export function removeTree(dir, { budgetMs = TEARDOWN_BUDGET_MS, pollMs = TEARDOWN_POLL_MS } = {}) {
  if (!assertUnderTempRoot(dir)) return;
  const until = Date.now() + budgetMs;
  for (;;) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch (e) {
      if (!(e && HELD.has(e.code)) || Date.now() >= until) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs); // a synchronous wait: teardowns run in finally blocks and t.after alike
    }
  }
}

// The expectation check (testing.md: a gate judges a run by the TAP test names it expects, never by the exit code and pass count alone). wave-run reads a
// file whose only result line names the file itself as VACUOUS (process.exit(0) before the tests, or inside the first), and names one gap open: a file whose
// test calls process.exit(0) AFTER another test already passed reports only the tests that finished, and reads as a PASS. This closes that gap with a lower
// bound read from the file: every `test(` call that starts a line in column 0 is a top-level registration that runs unconditionally, so the TAP summary
// cannot report fewer tests than that count unless the file stopped before registering them. Generated tests (a loop, a helper) only add to the count.
// NAMED LIMIT: it is a COUNT of the names a file declares, not the names: a PASS file's TAP is not kept by the canon runner (runWaves keeps it for FAIL and
// VACUOUS only), so a declared test replaced by another of the same count is not seen.
export function declaredTopLevelTests(text) {
  const m = String(text).replace(/\r\n/g, '\n').match(/^test(?:\.(?:skip|todo|only))?\(/gm);
  return m ? m.length : 0;
}

// results: the `results` array of runWaves (file, status, counts); read(file) returns the file's text or null. A PASS or SKIP file that reported fewer tests
// than it declares comes back as a FAIL result naming both numbers; every other result comes back unchanged. Returns a new array.
// Every part of the secret scan's and the gate's tests (the first part and the numbered ones) runs a share of one list by design, so each is held by its floor (test-expect.json), not by this count.
const SHARED_LIST_PART = /^scripts\/secret-(?:scan|gate)(?:-\d+)?\.test\.mjs$/;
export function shortfallResults(results, read) {
  return results.map((r) => {
    if (r.status !== 'PASS' && r.status !== 'SKIP') return r; // a red file is already red
    if (SHARED_LIST_PART.test(r.file)) return r;
    const text = read(r.file);
    if (typeof text !== 'string') return r;
    const declared = declaredTopLevelTests(text);
    const reported = r.counts ? r.counts.tests : 0;
    if (declared <= reported) return r;
    return { ...r, status: 'FAIL', reason: `declares ${declared} top-level test(s) but the run reported ${reported} (it stopped before registering the rest: an exit, a throw the runner swallowed, or a hang the force-exit ended)` };
  });
}
