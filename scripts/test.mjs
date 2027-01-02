#!/usr/bin/env node
// CoalWash test runner — the canonical gate suite. Enumerates EVERY test file
// explicitly and FAILS LOUD on drift in BOTH directions (listed-but-missing,
// on-disk-but-unlisted). Mirrors the CoalTipple/CoalHearth runner (node --test
// with a directory arg proved unreliable on Node 24; a missing listed file must
// fail loud, never silently zero-match).
//
// 09a: the files run through the canon wave runner (scripts/lib/wave-run.mjs, adopted by blob id from the .github canon): one
// `node --test --test-reporter=tap --test-force-exit` child per file, the next admitted only while a fresh machine reading says
// BREATHE (machine-reading.mjs, CoalFace's file), under the room's heap cap (it rides NODE_OPTIONS, so a test's own spawns inherit
// it), the clock per test, the wall clock per file and the whole-run deadline that kills the child TREE, with stdout-sync.mjs
// preloaded so a force-exited file keeps its tail. The numbers and the room's checks are scripts/lib/test-plan.mjs. The suite is
// judged by what the TAP says (testing.md, the TAP-names MUST): a file that exits 0 before its tests register is VACUOUS (the
// canon), and a file that reports fewer tests than it declares at top level is FAIL (the declared count), so either turns the run RED.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TESTS = [
  'scripts/lib/jsonc.test.mjs',
  'scripts/lib/jsonc-linear.test.mjs',
  'scripts/lib/config-schema.test.mjs',
  'scripts/lib/config-load.test.mjs',
  'scripts/lib/class-b.test.mjs',
  'scripts/lib/caliper.test.mjs',
  'scripts/lib/off-gate.test.mjs',
  'scripts/lib/safety-values.test.mjs',
  'scripts/lib/clone-reach.test.mjs', // 1058 (T-35A-L1, M2, M1, T-36A-L2): a cloned config or folder name reaches no decision and no raw print
  'scripts/lib/printed-fields.test.mjs',
  'scripts/lib/fidelity-gate.test.mjs',
  'scripts/lib/apply.test.mjs',
  'scripts/lib/input-contract.test.mjs',
  'scripts/lib/keeps.test.mjs',
  'scripts/lib/retention-policy.test.mjs',
  'scripts/lib/cli.test.mjs',
  'scripts/lib/cli-words.test.mjs', // order 1590: the words of cli.mjs (red first, then the one check); made-up homes only
  'scripts/lib/dig-gauge.test.mjs',
  'scripts/lib/explode.test.mjs',
  'scripts/lib/detonate.test.mjs',
  'scripts/lib/classa-no-auto.test.mjs',
  'scripts/lib/receipt.test.mjs',
  'scripts/lib/conductor.test.mjs',
  'scripts/lib/free-pass.test.mjs',
  'scripts/lib/node-notice.test.mjs', // order 1346: the CVE-2026-143945 notice, the table and the four shipped conductor copies
  'scripts/lib/ask.test.mjs',
  'scripts/lib/tailings.test.mjs',
  'scripts/lib/wizard.test.mjs',
  'scripts/lib/parcel.test.mjs',
  'scripts/lib/writeguard.test.mjs',
  'scripts/lib/anchor-diff.test.mjs',
  'scripts/lib/estate.test.mjs',
  'scripts/lib/estate-archive.test.mjs',
  'scripts/lib/estate-generations.test.mjs',
  'scripts/lib/estate-walks.test.mjs',
  'scripts/lib/listing-class.test.mjs',
  'scripts/lib/root-table.test.mjs',
  'scripts/lib/top-held.test.mjs',
  'scripts/lib/held-unreadable.test.mjs', // 974 (F2, round 6): an entry whose real path cannot be taken is named, never dropped
  'scripts/lib/case-held.test.mjs', // 976 (F1, round 6): containedIn compares by the probed case of the folder, never the platform
  'scripts/lib/case-probe.test.mjs', // 989 (F3, round 7): the case probe reads a link at the flipped name as case-sensitive; pathWithin takes the refusing side per caller
  'scripts/lib/estate-kill.test.mjs',
  'scripts/lib/retier.test.mjs',
  'scripts/lib/carried-table.test.mjs', // ORDER 1222 (CW-157): the carried-line contract's table, one test per cell
  'scripts/lib/writeguard-slot.test.mjs', // 655: a snapshot in a -N slot is listed and restored
  'scripts/lib/from-file-bom.test.mjs', // 656 F656-4: the --from and --to-file readers strip a leading byte order mark
  'scripts/lib/estate-evidence.test.mjs', // 670 (T-DREAM-1): the estate evidence lookup, read-only, project-scoped, capped
  'scripts/lib/estate-evidence-674.test.mjs', // 674 (INSPECT 673): the bill with no flags, the line counts, scope, the caps while streaming, RE-TIER rows, the mutant kills
  'scripts/lib/estate-evidence-680.test.mjs', // 680 (T-DREAM-1b, CodeRabbit t326 and RE-INSPECT 677): long tokens, the run-cap charge, the bounded stored hits
  'scripts/lib/restore-argv-shell.test.mjs', // 653: the restore door never runs a planted name as a shell substitution
  'scripts/lib/shipped-command-slots.test.mjs', // 653: no shipped command span carries an id or name placeholder
  'scripts/lib/text-index.test.mjs', // 619: the shared prefix index behind exact substring counting (retier, estate-archive, fidelity-gate)
  'scripts/lib/gate-liveness.test.mjs',
  'scripts/lib/twin-pin.test.mjs',
  'scripts/lib/fixture-canonical.test.mjs',
  'scripts/lib/root-provenance.test.mjs',
  'scripts/lib/repo-fs.test.mjs',
  'scripts/lib/read-containment.test.mjs',
  'scripts/lib/self-ignore.test.mjs',
  'scripts/lib/link-fence.test.mjs',
  'scripts/build-plugin.test.mjs',
  'scripts/verify.test.mjs',
  'scripts/batch.test.mjs', // 1037 (T-31A-Ci-1): a suite run past its named deadline is reported as killed, never as a result
  'scripts/hooks-exec-form.test.mjs',
  'scripts/ag-hooks.test.mjs', // 1037 item 4 (R6): no tracked hooks.json carries a bare interpreter; each root AG entry spawned as AG starts it
  'scripts/config-keys.test.mjs',
  'scripts/configure.test.mjs',
  'scripts/update-command.test.mjs', // the self-update wording: the command's opening and step 1, and the hook's one line in each mode
  'scripts/pointer-check.test.mjs',
  'scripts/front-door-links.test.mjs', // 16f: the canon front-door link check, adopted by blob
  'scripts/git-env.test.mjs',
  'scripts/lib/git-env-census.test.mjs',
  'scripts/lib/git-env-pins.test.mjs',
  'scripts/lib/wave-run.test.mjs',
  'scripts/lib/test-teardown.test.mjs',
  'scripts/lib/test-plan.test.mjs',
  'scripts/lib/link-check.test.mjs',
  'scripts/test-runner.test.mjs', // the runner's own: the missing-lib FAIL line, and the floors file
  'scripts/lib/project-root-owner.test.js', // the hand-over's owner rule for the project walk (copied by blob from CoalHearth)
  'scripts/lib/project-root-walk.test.mjs', // the room's walks through findProjectRoot and findAgProjectRoot, outside and inside home
  'scripts/lib/project-root-notice.test.mjs', // the NOT READ notice through the real conductor, and the class-B cell for a foreign .git above a project
  'scripts/workflow-hygiene.test.mjs',
  'scripts/secret-scan.test.mjs',
  'scripts/secret-scan-2.test.mjs',
  'scripts/secret-scan-3.test.mjs',
  'scripts/secret-gate.test.mjs',
  'scripts/secret-gate-2.test.mjs',
  'scripts/secret-gate-3.test.mjs',
  'scripts/secret-gate-4.test.mjs',
  'scripts/secret-gate-5.test.mjs',
  'scripts/release-notes.test.mjs',
  'scripts/verify-release-shape.test.mjs',
  'scripts/lib/release-shape.test.mjs',
  'scripts/lib/ag-conductor.test.mjs', // 29e: the AG transport's hermetic tests (airbag, sweep, gated Stop and SessionStart)
  'scripts/lib/session-files.test.mjs', // 29ig fire 813 (CW-055): both routes' per-session files are swept by the next session
  'scripts/agy-validate.test.mjs', // 29e: the agy validator on this dist; skips visibly where agy is absent
  'scripts/skill-ag-cut.test.mjs', // 1040 (T-31A-CR2): the Antigravity-only rule ends inside the 24000 bytes AG loads, source and dist
];

// CWK-071 (node/runtime.md §7): process.exitCode + a natural exit at all three
// sites, never process.exit() — it 'forces the process to exit as quickly as
// possible even with asynchronous operations pending, including I/O to
// process.stdout and process.stderr'.
//
// WRAPPED IN main() rather than converted in place, and the wrap is what keeps
// the SEMANTICS identical: these were three EARLY EXITS at module top level,
// so setting exitCode alone would have let a missing-file run fall straight
// through into the orphan scan and then SPAWN the suite anyway. `return`
// reproduces the stop; the flag carries the code.
//
// 09a: main() is async (the wave runner is), and the entry catches its rejection (node/runtime.md §7: an async entrypoint's
// rejection escapes a sync try/catch and would crash with a stack, not a named FAIL line).
const FLOORS = path.join(repo, 'scripts', 'test-expect.json');
async function main() {
  // node/runtime.md §1: the room's own libs are imported inside main, so a missing one is a named FAIL line and a red exit, never a link-time stack.
  let wave;
  let plan;
  try {
    wave = await import(pathToFileURL(path.join(repo, 'scripts', 'lib', 'wave-run.mjs')).href);
    plan = await import(pathToFileURL(path.join(repo, 'scripts', 'lib', 'test-plan.mjs')).href);
  } catch (e) {
    console.log(`FAIL test runner: cannot load the wave runner or scripts/lib/test-plan.mjs (${e && e.code ? e.code : e.message}) -- restore it from git; the suite is not run without it`);
    process.exitCode = 1;
    return;
  }
  // The outer clock (testing.md, every test run has a finite clock): this entry runs itself once more as a child and ends its tree at the deadline.
  const outer = wave.underOuterClock(import.meta.url, plan.runDeadlineMs(process.env) + wave.OUTER_MARGIN_MS);
  if (outer) { process.exitCode = await outer; return; }
  const writing = process.argv.includes('--write-floors'); // the floors are written from a green run, by this flag alone
  const missing = TESTS.filter((t) => !fs.existsSync(path.join(repo, t)));
  if (missing.length) {
    console.error(`test runner: ${missing.length} listed test file(s) MISSING — ${missing.join(', ')}`);
    process.exitCode = 1;
    return;
  }

  const onDisk = [];
  for (const dir of ['scripts', 'scripts/lib', 'hooks']) {
    for (const f of fs.readdirSync(path.join(repo, dir))) {
      if (f.endsWith('.test.mjs') || f.endsWith('.test.js')) onDisk.push(`${dir}/${f}`);
    }
  }
  const orphans = onDisk.filter((f) => !TESTS.includes(f));
  if (orphans.length) {
    console.error(`test runner: ${orphans.length} on-disk test(s) NOT in the suite — ${orphans.join(', ')}. Add to scripts/test.mjs.`);
    process.exitCode = 1;
    return;
  }

  // COALWASH_TEST_CONCURRENCY=1 (opt-in): one file at a time with no machine reading (the canon runner's --serial). Any other value is
  // ignored: since 09a the width is the live reading's, never a count of ours (AGENTS.md THE MACHINE BOUND).
  const serial = process.env.COALWASH_TEST_CONCURRENCY === '1';
  let run;
  try {
    run = await wave.runWaves({ files: TESTS, cwd: repo, env: process.env, heapMb: plan.HEAP_MB, fileTimeoutMs: plan.TEST_TIMEOUT_MS, fileClockMs: plan.FILE_CLOCK_MS, deadlineMs: plan.runDeadlineMs(process.env), serial, floors: writing ? undefined : wave.readFloors(FLOORS) });
  } catch (e) {
    console.log(`FAIL test runner: the run did not start (${e && e.message ? e.message : 'error'})`);
    process.exitCode = 1;
    return;
  }
  // Every file is put back in roster order, the declared count is applied, and ONE summary line reconciles the whole roster. Since 09b
  // every file runs under the wave runner, wave-run.test.mjs included (the canon's recorder child sets its own NODE_OPTIONS, K3).
  const byFile = new Map(run.results.map((r) => [r.file, r]));
  const results = plan.shortfallResults(TESTS.map((f) => byFile.get(f)), (f) => { try { return fs.readFileSync(path.join(repo, f), 'utf8'); } catch { return null; } });
  for (const r of results) {
    if (r.status === 'PASS' || r.status === 'SKIP') continue;
    console.log(`${r.status} ${r.name || r.file}: ${r.reason}`);
    if (r.stdout || r.stderr) console.error(`--- ${r.name || r.file} (${r.status}) ---\n${r.stdout ?? ''}${r.stderr ?? ''}`);
  }
  // 661: every skipped test gets its own SKIPPED line before the summary, as the canon's main() prints them (a skip is never silent).
  // 876: then one TIME line per file that ran, as the canon's main() prints them, so CI's log sizes the per-file clock.
  const { skippedLines } = wave;
  const { timeLines } = wave;
  for (const line of skippedLines(run.results)) console.log(line);
  for (const line of timeLines(run.results)) console.log(line);
  // --write-floors writes the floors from a run that is green and from no other run (wave-run.mjs writeFloors); a file under its old floor is a FAIL in the last line too.
  const green = wave.summarize(results, TESTS.length);
  let written = { ok: true, lines: [], low: [] };
  if (writing) written = green.red ? { ok: false, lines: [`FLOORS ${FLOORS}: nothing written, the run is not green`], low: [] } : wave.writeFloors(FLOORS, run);
  for (const line of written.lines) console.log(line);
  const summary = written.low?.length ? wave.summarize(results.map((r) => (written.low.includes(r.name) ? { ...r, status: 'FAIL' } : r)), TESTS.length) : green;
  console.log(summary.line);
  process.exitCode = summary.red ? 1 : 0; // a refused write is red in the summary too: a file under its floor, or a run that is not green
}
main().catch((e) => {
  console.log(`FAIL test runner: crashed (${e && e.message ? e.message : 'error'})`);
  process.exitCode = 1;
});
