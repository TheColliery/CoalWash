import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  FAT_BIN_NAME, STORE_OLD_NAME,
  recordBinItem, listBin, restoreFromBin,
  sweepFatBin, sweepStoreOld, readDeathLog, breadcrumb,
  __testHooks, BIN_ID_SHAPE,
} from './tailings.mjs';
import { txDirFor } from './apply.mjs';
import { TIER1_KEEP_ALL_MS, HORIZON_MS } from './retention.mjs';

function sandbox() {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwbin-proj-')));
}
// restoreFromBin hands back BYTES (G3-3). These are POLICY tests — they assert
// WHICH items survive a sweep, not how they are encoded — so they decode here,
// explicitly. The byte contract itself is asserted in apply.test.mjs.
const binText = (p, n, id) => { const b = restoreFromBin(p, n, id); return b === null ? null : b.toString('utf8'); };
function clean(...dirs) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}

test('recordBinItem: writes the content verbatim, records it in the index, self-ignores the tx dir', () => {
  const proj = sandbox();
  try {
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'cut prose', original: '/some/file.md' });
    assert.ok(id, 'an id is returned');
    const list = listBin(proj, FAT_BIN_NAME);
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].id, id);
    assert.strictEqual(list[0].original, '/some/file.md');
    assert.strictEqual(list[0].origin, 'program-cut', 'the default origin');
    assert.strictEqual(binText(proj, FAT_BIN_NAME, id), 'cut prose');
    const gitignore = path.join(txDirFor(proj), FAT_BIN_NAME, '.gitignore');
    assert.ok(fs.existsSync(gitignore), 'the bin dir is self-ignored (never version-controlled, same as the tx dir)');
  } finally { clean(proj); }
});

// grad6 (relayed W1-F4, confirmed here with real OS processes before the fix
// landed — 4 workers x 10 items measured 16 catalogued vs 31 actual blobs
// against an expected 40 of each): the in-process test above cannot reach the
// real read-modify-write race between the shared index.json and the fixed
// tmp filename — that needs genuinely concurrent OS processes, the same
// reason explode.test.mjs's own "#1 CROSS-PROCESS" test spawns real workers
// rather than simulating concurrency in one event loop.
test('recordBinItem: CROSS-PROCESS — concurrent workers writing the SAME bin never lose or undercount an item', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwbin-xproc-')));
  try {
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    const engineUrl = new URL('./tailings.mjs', import.meta.url).href;
    const workerPath = path.join(dir, 'worker.mjs');
    fs.writeFileSync(workerPath,
      `import { recordBinItem } from ${JSON.stringify(engineUrl)};\n` +
      `const [,, projectRoot, countStr] = process.argv;\n` +
      `for (let i = 0; i < Number(countStr); i++) recordBinItem(projectRoot, 'fat-bin', { content: 'item-' + process.pid + '-' + i, original: '/f' + i + '.md' });\n`);
    const WORKERS = 4;
    const PER_WORKER = 10;
    // rot-canary (self-found, session end): mirror explode.test.mjs's own
    // "#1 CROSS-PROCESS" precedent exactly — capture the exit code + stderr so
    // a worker CRASH surfaces as its own assertion, not a confusing item-count
    // mismatch with no diagnostic behind it.
    const runKid = () => new Promise((resolve) => {
      const c = spawn(process.execPath, [workerPath, proj, String(PER_WORKER)]);
      let e = '';
      c.stderr.on('data', (d) => (e += d));
      c.on('close', (code) => resolve({ code, e: e.trim() }));
    });
    const results = await Promise.all(Array.from({ length: WORKERS }, runKid));
    for (const r of results) {
      assert.strictEqual(r.code, 0, `a worker crashed (exit ${r.code}), stderr: ${r.e.slice(0, 200)}`);
    }
    const index = listBin(proj, FAT_BIN_NAME);
    const binPath = path.join(txDirFor(proj), FAT_BIN_NAME);
    const onDisk = fs.readdirSync(binPath).filter((f) => f !== 'index.json' && f !== 'index.json.tmp' && f !== '.gitignore' && f !== '.bin.lock');
    // grad6 F2's RULING, RETRO-APPLIED (demand 5 of the #36 twin-pair brief).
    // This line used to be `strictEqual(onDisk.length, WORKERS * PER_WORKER)` — the
    // LOSSLESS count, which is a property of the MACHINE, not of the code: 40/40 on a
    // developer box, 37 measured on a 2-core CI runner, and it is exactly what turned
    // ubuntu-22 red on `af17017`. The same day it was written, F2's own new test hit
    // this and pinned the INVARIANT instead; the ruling was never carried back here.
    //
    // The invariant is the line below and it always held, including at 37: whatever
    // number of items survive contention, the CATALOGUE and the BLOBS agree. A
    // refusal under contention is ALLOWED (bounded retry, by design); silent LOSS —
    // a blob with no index row, or a row with no blob — is not.
    //
    // Two bounds keep this from passing vacuously now that the exact count is gone:
    // never MORE than were attempted (that would mean duplication), and never zero
    // (that would mean the workers did nothing and every assertion below is empty).
    assert.ok(onDisk.length > 0 && onDisk.length <= WORKERS * PER_WORKER,
      `expected 1..${WORKERS * PER_WORKER} blobs on disk, got ${onDisk.length} — zero means the workers never ran, more than attempted means duplication`);
    assert.strictEqual(index.length, onDisk.length, 'the catalogue must never undercount the actual blobs written');
    // NAMED RESIDUAL, not built here: the workers discard `recordBinItem`'s return, so
    // this test cannot assert the STRONGEST form (catalogued === blobs === SUCCESSFUL
    // attempts) the way F2's own test does — it would need each worker to report its
    // success count back over stdout or an exit code. What is pinned here is the
    // consistency invariant; the accounting invariant lives in F2's test.
  } finally { clean(dir); }
});

// grad6 F1 (inspect findings-back on 7d57d4c): a lock ORPHANED by a crashed
// holder used to inherit acquireLock's 30-minute default staleness window
// (sized for the tx-dir lock, a big rare transaction) even though this lock's
// own critical section is sub-millisecond — every recordBinItem call for up
// to 30 minutes burned its whole retry budget and returned null. The bin
// lock now uses its own short staleness window; a lock older than it must be
// reclaimed almost immediately, not after exhausting the retry budget.
test('grad6 F1: an orphaned lock OLDER than the bin\'s own (short) staleness window is reclaimed quickly, not after burning the whole retry budget', () => {
  const proj = sandbox();
  try {
    const dir = path.join(txDirFor(proj), FAT_BIN_NAME);
    fs.mkdirSync(dir, { recursive: true });
    const lockPath = path.join(dir, '.bin.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ sessionId: 'dead', pid: 999999, at: Date.now(), token: 'dead:999999:0' }));
    const oldMtime = new Date(Date.now() - 6000); // 6s old — older than the bin's 5s staleness window
    fs.utimesSync(lockPath, oldMtime, oldMtime);
    // F-RR-2 (r34): this used to assert `ms < 500` against a ~600 ms retry
    // budget — a 100 ms margin on a shared machine, the most false-red-prone
    // clock in the suite. The clock was the SIGNAL here, not a redundant
    // secondary, so it is REPLACED rather than deleted: "reclaimed immediately"
    // means reclaimed on the first acquire attempt, and that is a count.
    __testHooks.binLockAttempts = 0;
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'a cut that must be banked', original: '/f.md' });
    assert.strictEqual(__testHooks.binLockAttempts, 1,
      `reclaiming a stale orphan took ${__testHooks.binLockAttempts} acquire attempts — expected the steal on attempt 1, not a walk through the retry budget`);
    assert.ok(id, 'a lock older than the bin\'s own staleness window must be reclaimed, not return null');
    assert.strictEqual(listBin(proj, FAT_BIN_NAME).length, 1);
  } finally { clean(proj); }
});

// grad6 F2 (inspect findings-back), NAME corrected per WAVE-16 finding 6: the
// prior name asserted "some attempts cleanly REFUSE" over a body that only
// ever checked `successfulAttempts > 0 && <= 160` — a 160/160 fully-lossless
// run would have PASSED that body while contradicting its own name (this
// room's #1 recurring test-naming class: read every test name as a claim,
// then check the body actually enforces it). The body was always right; only
// the name overreached. This pins the INVARIANT at heavier load — never
// lossless-ness itself, which is a machine-dependent property (WAVE-16
// measured 8x10 already losing one refusal on a different box) — every
// successful attempt (non-null id) has exactly one blob and one catalogue
// entry; a refusal (null) leaves nothing behind either. A refusal is
// PERMITTED at this load, never REQUIRED by this test.
test('grad6 F2: at heavier load (16x10=160) the catalogue/blobs never diverge from whatever actually succeeded (a clean refusal is allowed, never required)', async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwbin-f2-')));
  try {
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    const engineUrl = new URL('./tailings.mjs', import.meta.url).href;
    const workerPath = path.join(dir, 'worker-f2.mjs');
    fs.writeFileSync(workerPath,
      `import { recordBinItem } from ${JSON.stringify(engineUrl)};\n` +
      `const [,, projectRoot, countStr] = process.argv;\n` +
      `let ok = 0;\n` +
      `for (let i = 0; i < Number(countStr); i++) { const id = recordBinItem(projectRoot, 'fat-bin', { content: 'item-' + process.pid + '-' + i, original: '/f' + i + '.md' }); if (id !== null) ok++; }\n` +
      `process.stdout.write(String(ok));\n`);
    const WORKERS = 16;
    const PER_WORKER = 10;
    const runKid = () => new Promise((resolve) => {
      const c = spawn(process.execPath, [workerPath, proj, String(PER_WORKER)]);
      let o = '', e = '';
      c.stdout.on('data', (d) => (o += d));
      c.stderr.on('data', (d) => (e += d));
      c.on('close', (code) => resolve({ code, o: o.trim(), e: e.trim() }));
    });
    const results = await Promise.all(Array.from({ length: WORKERS }, runKid));
    let successfulAttempts = 0;
    for (const r of results) {
      assert.strictEqual(r.code, 0, `a worker crashed (exit ${r.code}), stderr: ${r.e.slice(0, 200)}`);
      successfulAttempts += Number(r.o) || 0;
    }
    const index = listBin(proj, FAT_BIN_NAME);
    const binPath = path.join(txDirFor(proj), FAT_BIN_NAME);
    const onDisk = fs.readdirSync(binPath).filter((f) => f !== 'index.json' && f !== 'index.json.tmp' && f !== '.gitignore' && f !== '.bin.lock');
    assert.ok(successfulAttempts > 0 && successfulAttempts <= WORKERS * PER_WORKER, `sanity: ${successfulAttempts} successes out of ${WORKERS * PER_WORKER} attempted`);
    assert.strictEqual(onDisk.length, successfulAttempts, 'every successful attempt must have exactly one blob — a refusal must leave nothing behind');
    assert.strictEqual(index.length, onDisk.length, 'the catalogue must never diverge from the blobs, even when some attempts refuse');
    // INSPECT 109 L109-2: listBin lists a blob that lost its row again (P95-1's reconcile), so it alone can no longer see a
    // lost save. index.json is read RAW as well: its rows are the blobs on disk, each once, each with the original the
    // worker recorded.
    const indexFile = path.join(binPath, 'index.json');
    const raw = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, 'utf8')) : [];
    const lostSave = 'index.json itself must hold every blob on disk, each once, with its original: a missing row is a lost save. '
      + 'The one window that can legitimately redden this is a bin-lock theft landing between owns() and saveIndex in recordBinItem '
      + '(P95-1, a holder stalled past BIN_LOCK_STALE_MS): read the rows and the box load before any re-run';
    assert.deepStrictEqual(raw.map((r) => r.id).sort(), [...onDisk].sort(), lostSave);
    assert.ok(raw.every((r) => typeof r.original === 'string' && r.original), lostSave);
  } finally { clean(dir); }
});

// grad6 WAVE-16 finding 4: sleepMs's no-SharedArrayBuffer fallback used
// Date.now() (wall-clock) although the comment claimed a "monotonic clock" —
// process.hrtime.bigint() is the actual monotonic primitive (apply.mjs's own
// ownerToken already uses and documents it as such). FREEZING Date.now()
// discriminates the two cleanly: the OLD `while (Date.now() < until)` loop
// never advances past a frozen clock and spins FOREVER; the fixed
// hrtime-based loop is entirely unaffected by Date.now and completes
// normally. Forced via the same SharedArrayBuffer-delete technique F3's own
// reproduction used, then a genuinely contended call so at least one
// fallback wait actually runs.
test('grad6 WAVE-16 finding 4: sleepMs\'s fallback uses the MONOTONIC clock — freezing Date.now() must not hang it', () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwbin-f4-')));
  try {
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    const engineUrl = new URL('./tailings.mjs', import.meta.url).href;
    const workerPath = path.join(dir, 'worker-f4.mjs');
    fs.writeFileSync(workerPath,
      `delete globalThis.SharedArrayBuffer;\n` + // force the no-SAB fallback branch, before the engine loads
      `Date.now = () => 1700000000000;\n` + // FROZEN wall-clock — never advances
      `const { recordBinItem } = await import(${JSON.stringify(engineUrl)});\n` +
      `const id = recordBinItem(process.argv[2], 'fat-bin', { content: 'x', original: '/f.md' });\n` +
      `process.stdout.write(JSON.stringify({ id }));\n`);
    // a fresh (real-mtime) fake lock so the retry loop genuinely contends —
    // the frozen `now` (1700000000000, far in the past of the real mtime)
    // reads as "not stale" every attempt, forcing the full retry+sleep ladder.
    const binDir = path.join(txDirFor(proj), FAT_BIN_NAME);
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, '.bin.lock'), JSON.stringify({ sessionId: 'other', pid: 1, at: Date.now(), token: 'other:1:0' }));
    const r = spawnSync(process.execPath, [workerPath, proj], { encoding: 'utf8', timeout: 5000 });
    assert.strictEqual(r.signal, null, `a frozen Date.now() must not hang the fallback wait (killed by ${r.signal} after the 5s timeout)`);
    assert.strictEqual(r.status, 0, `worker crashed: ${r.stderr}`);
    assert.deepStrictEqual(JSON.parse(r.stdout), { id: null }, 'the contended, never-staling lock must exhaust the retry budget and return null (not hang, not falsely succeed)');
  } finally { clean(dir); }
});

test('recordBinItem: origin defaults to program-cut; wizard-cut is honored when passed; any other value falls back to program-cut', () => {
  const proj = sandbox();
  try {
    recordBinItem(proj, STORE_OLD_NAME, { content: 'pre-surgery image', origin: 'wizard-cut' });
    recordBinItem(proj, STORE_OLD_NAME, { content: 'x', origin: 'bogus' });
    const list = listBin(proj, STORE_OLD_NAME);
    assert.strictEqual(list[0].origin, 'wizard-cut');
    assert.strictEqual(list[1].origin, 'program-cut', 'an unrecognized origin value never persists garbage');
  } finally { clean(proj); }
});

test('recordBinItem: non-string content degrades to an empty stash, never throws', () => {
  const proj = sandbox();
  try {
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: undefined });
    assert.strictEqual(binText(proj, FAT_BIN_NAME, id), '');
  } finally { clean(proj); }
});

test('listBin: an empty/never-used bin is []; restoreFromBin on a missing id is null, not empty string', () => {
  const proj = sandbox();
  try {
    assert.deepStrictEqual(listBin(proj, FAT_BIN_NAME), []);
    assert.strictEqual(binText(proj, FAT_BIN_NAME, 'never-existed'), null);
    assert.strictEqual(binText(proj, FAT_BIN_NAME, ''), null);
    assert.strictEqual(binText(proj, FAT_BIN_NAME, null), null);
  } finally { clean(proj); }
});

test('F1: restoreFromBin rejects every traversal-shaped id as a plain not-found — bare program-generated names only', () => {
  const proj = sandbox();
  try {
    // Plant a real item AND a reachable outside-the-bin victim file.
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'legit' });
    const victim = path.join(txDirFor(proj), 'victim.txt'); // one level above the bin dir
    fs.writeFileSync(victim, 'secret outside the bin', 'utf8');
    for (const evil of ['../victim.txt', '..\\victim.txt', victim, '/etc/passwd', 'C:\\Windows\\win.ini', '.', '..', 'a/b', 'a\\b']) {
      assert.strictEqual(binText(proj, FAT_BIN_NAME, evil), null, `traversal id ${JSON.stringify(evil)} must be a not-found, never a read`);
    }
    assert.strictEqual(binText(proj, FAT_BIN_NAME, id), 'legit', 'a legitimate flat id still round-trips');
  } finally { clean(proj); }
});

test('F1: a POISONED index.json (traversal-shaped ids) is filtered at load — the sweep never rm\'s outside the bin, listBin never surfaces it', () => {
  const proj = sandbox();
  try {
    const dir = path.join(txDirFor(proj), FAT_BIN_NAME);
    fs.mkdirSync(dir, { recursive: true });
    const victim = path.join(txDirFor(proj), 'victim.txt');
    fs.writeFileSync(victim, 'must survive', 'utf8');
    const now = Date.now();
    // Poisoned entries aimed outside the bin, old enough that retention would
    // destroy them if they were ever trusted — the recoverDangling-class
    // recovery-path shape (a poisoned artifact shipped inside a cloned repo).
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify([
      { id: '../victim.txt', at: now - (HORIZON_MS.fat + 86400000), bytes: 10 },
      { id: '..', at: now - (HORIZON_MS.fat + 86400000), bytes: 10 },
    ]), 'utf8');
    assert.deepStrictEqual(listBin(proj, FAT_BIN_NAME), [], 'poisoned ids never surface');
    const r = sweepFatBin(proj, { now });
    assert.deepStrictEqual(r, { destroyed: 0, kept: 0 }, 'nothing trusted, nothing swept');
    assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'must survive', 'the out-of-bin file was never touched');
  } finally { clean(proj); }
});

test('listBin: PULL-ONLY — never called by anything automatically; a corrupt index degrades to [], never throws', () => {
  const proj = sandbox();
  try {
    const dir = path.join(txDirFor(proj), FAT_BIN_NAME);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.json'), '{ not json', 'utf8');
    assert.doesNotThrow(() => listBin(proj, FAT_BIN_NAME));
    assert.deepStrictEqual(listBin(proj, FAT_BIN_NAME), []);

    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(['garbage', 42, { noId: true }, { id: '1700000000001-aaaaaaaaaaaa', at: 1 }]), 'utf8');
    assert.deepStrictEqual(listBin(proj, FAT_BIN_NAME), [{ id: '1700000000001-aaaaaaaaaaaa', at: 1 }], 'malformed entries are filtered, never crash the read');
  } finally { clean(proj); }
});

test('sweepFatBin/sweepStoreOld: nothing to sweep is a harmless no-op', () => {
  const proj = sandbox();
  try {
    assert.deepStrictEqual(sweepFatBin(proj), { destroyed: 0, kept: 0 });
    assert.deepStrictEqual(sweepStoreOld(proj), { destroyed: 0, kept: 0 });
  } finally { clean(proj); }
});

test('sweepFatBin: an item inside the 48h keep-all tier survives untouched', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'recent cut', now: now - 3600000 }); // 1h old
    const r = sweepFatBin(proj, { now });
    assert.deepStrictEqual(r, { destroyed: 0, kept: 1 });
    assert.strictEqual(binText(proj, FAT_BIN_NAME, id), 'recent cut', 'still readable after the sweep');
  } finally { clean(proj); }
});

test('sweepFatBin: an item past the 30-day fat horizon is destroyed — verified gone, dropped from the index, death-certified', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'old cut', original: 'notes/old.md', now: now - (HORIZON_MS.fat + 86400000) }); // 31 days old
    const r = sweepFatBin(proj, { now });
    assert.deepStrictEqual(r, { destroyed: 1, kept: 0 });
    assert.strictEqual(binText(proj, FAT_BIN_NAME, id), null, 'gone');
    assert.strictEqual(listBin(proj, FAT_BIN_NAME).length, 0, 'dropped from the index');
    const log = readDeathLog(proj, FAT_BIN_NAME);
    assert.ok(log.includes(id), 'the death certificate names the destroyed id');
    // name/age/rule — the full certificate this module's own header always
    // promised; the AXIS that fired and the SOURCE FILENAME both survive the
    // index entry's deletion (the lab P8 audit-trail finding).
    assert.ok(/age 31d, rule horizon\) original notes\/old\.md/.test(log), log);
    // A legacy item with no recorded original still certifies (placeholder '-').
    const id2 = recordBinItem(proj, FAT_BIN_NAME, { content: 'anon', now: now - (HORIZON_MS.fat + 86400000) });
    sweepFatBin(proj, { now });
    assert.ok(new RegExp(`destroyed ${id2} \\(age 31d, rule horizon\\) original -`).test(readDeathLog(proj, FAT_BIN_NAME)), 'no recorded source degrades to "-", never a crash');
  } finally { clean(proj); }
});

test('sweepStoreOld: uses the 60-day horizon, independent of the fat bin\'s 30-day one (the SAME item age survives store.old but dies in fat)', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const age45d = now - 45 * 86400000;
    recordBinItem(proj, FAT_BIN_NAME, { content: 'x', now: age45d });
    recordBinItem(proj, STORE_OLD_NAME, { content: 'x', now: age45d });
    assert.deepStrictEqual(sweepFatBin(proj, { now }), { destroyed: 1, kept: 0 }, '45d > the 30d fat horizon');
    assert.deepStrictEqual(sweepStoreOld(proj, { now }), { destroyed: 0, kept: 1 }, '45d is still within the 60d store.old horizon');
  } finally { clean(proj); }
});

test('sweep: density thinning still applies within a bin — multiple same-day items collapse to the newest survivor once past the 48h tier', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const dayOld = now - (TIER1_KEEP_ALL_MS + 3600000); // just past the keep-all tier, inside the daily-thinning band
    recordBinItem(proj, FAT_BIN_NAME, { content: 'older-write', now: dayOld });
    recordBinItem(proj, FAT_BIN_NAME, { content: 'newer-write', now: dayOld + 1000 });
    const r = sweepFatBin(proj, { now });
    assert.strictEqual(r.kept, 1, 'same day-slot thins to one survivor');
    const survivors = listBin(proj, FAT_BIN_NAME);
    assert.strictEqual(binText(proj, FAT_BIN_NAME, survivors[0].id), 'newer-write', 'the newer write in the slot survives');
  } finally { clean(proj); }
});

// N2 (graduation-lab round 2) END-TO-END: the real banking shape — applyPlan
// hands ONE `now` to every recordBinItem of a transaction — collapsed a whole
// wash into one density slot, so an ordinary sweep at 49h destroyed 3 of 4
// banked files (restoreFromBin -> null) with no crash, no attacker, cap off.
test('N2: one wash banking 4 files stays 4/4 recoverable at 49h (the event survives together)', () => {
  const proj = sandbox();
  try {
    const washAt = Date.now() - (TIER1_KEEP_ALL_MS + 3600000); // banked 49h ago
    const ids = ['alpha', 'beta', 'gamma', 'delta'].map((name) =>
      recordBinItem(proj, FAT_BIN_NAME, { content: `content-${name}`, original: `${name}.md`, now: washAt }));
    const r = sweepFatBin(proj, { now: Date.now() });
    assert.strictEqual(r.destroyed, 0, 'nothing of a lone event is thinned');
    assert.strictEqual(r.kept, 4);
    ids.forEach((id, i) => assert.ok(binText(proj, FAT_BIN_NAME, id) !== null, `file ${i} must still restore`));
  } finally { clean(proj); }
});

test('N2 MUST-BREAK end-to-end: two washes in one day slot — the older wash dies whole, the newer restores whole', () => {
  const proj = sandbox();
  try {
    // Explicit day-boundary placement so both events share a slot for any wall
    // clock (the epoch craft rule): a full day, 3+ days back (past the floor).
    const day = Math.floor(Date.now() / 86400000) - 4;
    const wash1 = ['w1a', 'w1b'].map((n) => recordBinItem(proj, FAT_BIN_NAME, { content: n, now: day * 86400000 + 2 * 3600000 }));
    const wash2 = ['w2a', 'w2b'].map((n) => recordBinItem(proj, FAT_BIN_NAME, { content: n, now: day * 86400000 + 20 * 3600000 }));
    const r = sweepFatBin(proj, { now: Date.now() });
    assert.strictEqual(r.destroyed, 2, 'the older EVENT dies whole');
    assert.strictEqual(r.kept, 2);
    for (const id of wash1) assert.strictEqual(binText(proj, FAT_BIN_NAME, id), null, 'older wash gone (thinned)');
    for (const id of wash2) assert.ok(binText(proj, FAT_BIN_NAME, id) !== null, 'newer wash restores whole');
  } finally { clean(proj); }
});

// ---------------------------------------------------------------------------
// 0i SIZE-CAP ∧ TIME-HORIZON, floor-ordered (3ded5ec) — the sweep's second
// limit: budget = BIN_BUDGET_STORE_MULTIPLE x opts.storeBytes (the measured
// store, never the disk). Byte pressure evicts only past the 48h keep-all
// floor; an under-floor bin over cap rides over it and reports (capConflict
// + a cap-conflict death-log line). No storeBytes = the cap inert
// (horizon-only, the exact pre-0i behavior every sweep test above already pins).
// ---------------------------------------------------------------------------

test('0i: recordBinItem records the item\'s byte weight at birth', () => {
  const proj = sandbox();
  try {
    recordBinItem(proj, FAT_BIN_NAME, { content: 'abcd' }); // 4 ASCII bytes
    assert.strictEqual(listBin(proj, FAT_BIN_NAME)[0].bytes, 4);
  } finally { clean(proj); }
});

test('0i + snapper floor: a bin whose UNDER-FLOOR items alone exceed the cap keeps ALL of them, grows past the cap, and reports the conflict (loud, in-return AND in the log)', () => {
  const proj = sandbox();
  try {
    // Pinned mid-week (~87h past the weekly epoch): wall-clock here flakes for
    // ~4h after every weekly boundary — weekOf() regroups items across it.
    const now = 1750000000000;
    // Four young items (all inside the 48h keep-all floor), 100 bytes each.
    const ids = [4, 3, 2, 1].map((h) => recordBinItem(proj, FAT_BIN_NAME, { content: 'x'.repeat(100), now: now - h * 3600000 }));
    // storeBytes 100 -> budget 200 (2x): 400 bytes over a 200 budget, but the
    // 48h keep-all floor is untouchable by byte pressure (the lab P5 kill,
    // inverted) -> nothing dies; the unsatisfiable cap is REPORTED.
    const r = sweepFatBin(proj, { now, storeBytes: 100 });
    assert.deepStrictEqual(r, { destroyed: 0, kept: 4, capConflict: { budgetBytes: 200, keptBytes: 400 } });
    const remaining = listBin(proj, FAT_BIN_NAME).map((i) => i.id);
    for (const id of ids) assert.ok(remaining.includes(id), `${id} survives under the floor`);
    const log = readDeathLog(proj, FAT_BIN_NAME);
    assert.ok(/cap-conflict/.test(log), 'the conflict lands in the audit log too');
    assert.ok(log.includes('400') && log.includes('200'), 'the audit line names kept vs budget bytes');
    assert.ok(!/destroyed \S+ \(age/.test(log), 'no death certificate — nothing died');
  } finally { clean(proj); }
});

test('P5/P8 end-to-end (own fixture, the lab shape): a 25h-old pre-surgery whole-store image SURVIVES a size-bound sweep; only floor-cleared items die, each certified with rule + original filename', () => {
  const proj = sandbox();
  try {
    const now = 1750000000000; // pinned mid-week (epoch-flake lesson)
    const DAY = 86400000;
    // store.old: the wizard bin. One 25h-old whole-store image (the P8
    // victim's age) + three older per-cut records on distinct days.
    const image = recordBinItem(proj, STORE_OLD_NAME, { content: 'W'.repeat(300), original: 'STORE-IMAGE.md', origin: 'wizard-cut', now: now - 25 * 3600000 });
    const old7d = recordBinItem(proj, STORE_OLD_NAME, { content: 'a'.repeat(200), original: 'seven.md', origin: 'wizard-cut', now: now - 7 * DAY });
    const old5d = recordBinItem(proj, STORE_OLD_NAME, { content: 'b'.repeat(200), original: 'five.md', origin: 'wizard-cut', now: now - 5 * DAY });
    const old3d = recordBinItem(proj, STORE_OLD_NAME, { content: 'c'.repeat(200), original: 'three.md', origin: 'wizard-cut', now: now - 3 * DAY });
    // storeBytes 250 -> budget 500; bin holds 900. Size pressure evicts the
    // floor-cleared OLDEST first (7d -> 700, then 5d -> 500 = under budget,
    // stop); 3d survives because pressure stopped; the 25h image is under the
    // floor -> untouchable (the exact kill the lab measured, now impossible).
    const r = sweepStoreOld(proj, { now, storeBytes: 250 });
    assert.deepStrictEqual(r, { destroyed: 2, kept: 2 }, 'cap satisfied without touching the floor -> no capConflict field at all');
    assert.strictEqual(binText(proj, STORE_OLD_NAME, image), 'W'.repeat(300), 'the 25h pre-surgery image survives AND round-trips byte-exact');
    assert.strictEqual(binText(proj, STORE_OLD_NAME, old3d), 'c'.repeat(200), 'the newest cut survives (retrievability anchor)');
    assert.strictEqual(binText(proj, STORE_OLD_NAME, old7d), null);
    assert.strictEqual(binText(proj, STORE_OLD_NAME, old5d), null);
    const log = readDeathLog(proj, STORE_OLD_NAME);
    // The death certificate carries the AXIS and the SOURCE FILENAME — the
    // id->file mapping survives destruction inside the certificate itself
    // (the lab's P8 audit-trail finding: "no filename, no rule").
    assert.ok(new RegExp(`destroyed ${old7d} \\(age 7d, rule size-cap\\) original seven\\.md`).test(log), log);
    assert.ok(new RegExp(`destroyed ${old5d} \\(age 5d, rule size-cap\\) original five\\.md`).test(log), log);
    assert.ok(!log.includes(image), 'the image was never destroyed — no certificate for it');
  } finally { clean(proj); }
});

test('0i: the SAME over-budget bin swept WITHOUT storeBytes (store never measured) is horizon-only — the cap layer stays inert, keep-on-doubt', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    for (const h of [4, 3, 2, 1]) recordBinItem(proj, FAT_BIN_NAME, { content: 'x'.repeat(100), now: now - h * 3600000 });
    assert.deepStrictEqual(sweepFatBin(proj, { now }), { destroyed: 0, kept: 4 }, 'no measured store -> no budget -> nothing size-evicted');
    assert.deepStrictEqual(sweepFatBin(proj, { now, storeBytes: 0 }), { destroyed: 0, kept: 4 }, 'zero/malformed storeBytes degrades the same way');
  } finally { clean(proj); }
});

test('0i: a legacy (pre-0i) index entry without bytes is stat-weighed at sweep time, so it participates in the cap instead of escaping it forever', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const DAY = 86400000;
    // Both PAST the 48h floor (size pressure only reaches floor-cleared
    // items now) and exactly a day apart -> always distinct day slots.
    const oldId = recordBinItem(proj, FAT_BIN_NAME, { content: 'x'.repeat(300), now: now - 4 * DAY });
    const newId = recordBinItem(proj, FAT_BIN_NAME, { content: 'y'.repeat(100), now: now - 3 * DAY });
    // Strip the bytes fields — the pre-0i index shape.
    const dir = path.join(txDirFor(proj), FAT_BIN_NAME);
    const idx = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8')).map(({ bytes, ...rest }) => rest);
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(idx), 'utf8');
    // storeBytes 100 -> budget 200: 400 on disk -> the older 300-byte item
    // must die even though the index never recorded its weight.
    const r = sweepFatBin(proj, { now, storeBytes: 100 });
    assert.deepStrictEqual(r, { destroyed: 1, kept: 1 });
    assert.strictEqual(binText(proj, FAT_BIN_NAME, oldId), null, 'the stat-weighed legacy item was evicted');
    assert.strictEqual(binText(proj, FAT_BIN_NAME, newId), 'y'.repeat(100));
  } finally { clean(proj); }
});

test('sweep: a doubt case (a future `at`) is KEPT, never destroyed — the broom asymmetry', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    // NaN cannot be tested via a written index.json: JSON has no NaN
    // representation (JSON.stringify(NaN) -> null, which reads back as 0 —
    // a valid, very-old epoch timestamp, not a doubt case at all). A future
    // timestamp round-trips through JSON fine and IS one of
    // retentionPlan's own doubt cases (see retention-policy.test.mjs).
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'x', now: now + 86400000 });
    const r = sweepFatBin(proj, { now });
    assert.deepStrictEqual(r, { destroyed: 0, kept: 1 });
    assert.strictEqual(binText(proj, FAT_BIN_NAME, id), 'x');
  } finally { clean(proj); }
});

test('sweep: the two bins are independent — sweeping one never touches the other', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const oldId = recordBinItem(proj, STORE_OLD_NAME, { content: 'still young for store.old', now: now - 45 * 86400000 });
    recordBinItem(proj, FAT_BIN_NAME, { content: 'irrelevant', now });
    sweepFatBin(proj, { now });
    assert.strictEqual(binText(proj, STORE_OLD_NAME, oldId), 'still young for store.old', 'sweeping the fat bin never touches store.old');
  } finally { clean(proj); }
});

test('readDeathLog: empty/missing log reads as "", never throws', () => {
  const proj = sandbox();
  try {
    assert.strictEqual(readDeathLog(proj, FAT_BIN_NAME), '');
  } finally { clean(proj); }
});

test('breadcrumb: a fixed, program-side template — names the bin path and the never-invent rule; never agent-composed prose', () => {
  const line = breadcrumb({ date: '2026-07-11', binPath: '.claude/coalwash/fat-bin/abc123' });
  assert.strictEqual(line, '<!-- washed 2026-07-11 · removed content recoverable at .claude/coalwash/fat-bin/abc123 — check the bin/journal before re-deriving; never invent a missing memory -->');
});

test('breadcrumb: missing date/binPath degrade to safe defaults, never throw', () => {
  assert.doesNotThrow(() => breadcrumb());
  const line = breadcrumb();
  assert.match(line, /^<!-- washed \d{4}-\d{2}-\d{2} · removed content recoverable at \.claude\/coalwash\/fat-bin — check the bin\/journal before re-deriving; never invent a missing memory -->$/);
});

// ---------------------------------------------------------------------------
// 0h-GUARD MIRROR (station-3 finding). The bin functions are run-gated: they run
// inside a REAL run, never off a hook/timer. `retier.test.mjs` and
// `estate-archive.test.mjs` each pin their own engine that way; the BIN layer
// never got the same pin, and it just became load-bearing — recoverDangling now
// WRITES a bin entry before undoing a create, and recoverDangling sits at
// `cli.mjs gauge` Step 0. The invariant holds today (the conductor imports only
// config-load/config-schema/class-b/caliper/writeguard), but "holds today" with
// no test is exactly how the next import lands silently.
//
// The check is TRANSITIVE on purpose: a hook that imported apply.mjs or cli.mjs
// would inherit the bin writers without ever naming them, so grepping the hook
// text for 'recordbinitem' alone would pass while the door stood open.
// ---------------------------------------------------------------------------
test('0h-GUARD: no hook reaches a bin WRITER, directly or through apply/cli (grep hooks/ = 0)', () => {
  // URL-relative so this needs no repo-root helper and no extra import.
  const hooksUrl = new URL('../../hooks/', import.meta.url);
  // MATCH SYNTAX, NEVER A RAW SUBSTRING — this guard's first cut used
  // `content.includes(...)` and immediately flagged the conductor for the COMMENT
  // that documents its compliance ("NOT a bin sweep / no retention.mjs"). A guard
  // that fires on the sentence asserting the invariant is worse than none: the
  // next person deletes the comment to get green. Third instance of this exact
  // substring-FP family in this repo (root-provenance's `jroots` ⊃ `roots` was
  // the second), so it is matched as a CALL and as an import SPECIFIER.
  const BANNED_CALLS = /\b(recordBinItem|sweepFatBin|sweepStoreOld|recoverDangling)\s*\(/;
  // Modules that CARRY a bin writer. retention.mjs is deliberately NOT here: it
  // exports the retention POLICY (horizons, budget math) and destroys nothing —
  // banning it would ban the wrong thing and teach the next reader the wrong rule.
  const BANNED_MODULES = ['apply.mjs', 'cli.mjs', 'tailings.mjs'];
  let checked = 0;
  for (const d of fs.readdirSync(hooksUrl, { withFileTypes: true })) {
    if (!d.isFile() || !/\.(js|mjs|cjs)$/.test(d.name)) continue;
    checked++;
    const content = fs.readFileSync(new URL(d.name, hooksUrl), 'utf8');
    const call = BANNED_CALLS.exec(content);
    assert.ok(!call, `hooks/${d.name} CALLS ${call && call[1]} — destruction and bin population are RUN-GATED, never hook-driven (0h)`);
    // Only real import/require syntax has a quoted specifier, so prose can never
    // match here.
    const specs = [...content.matchAll(/(?:from\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const mod of BANNED_MODULES) {
      assert.ok(!specs.some((s) => s.endsWith(mod)),
        `hooks/${d.name} imports ${mod}, which carries the bin writers transitively — the run-gate is a REACHABILITY property, not a spelling one (recoverDangling now WRITES a bin entry and sits at gauge Step 0)`);
    }
  }
  assert.ok(checked > 0, 'no hook files were scanned — a guard that scans nothing passes vacuously');
});

// ---------------------------------------------------------------------------
// CWK-120 rows 4 + 18 (CodeRabbit, adjudicated against the live tree). The sweep is the SECOND writer of a bin's
// index.json -- a read-modify-write exactly like recordBinItem's -- so it takes the SAME bin lock; and the lock judges
// staleness by a LIVE clock, never by the item's (backdatable) birth timestamp.
// ---------------------------------------------------------------------------
const PAST_HORIZON_MS = HORIZON_MS.fat + 86400000; // 31 days: past the fat bin's 30-day horizon
const binPathOf = (proj) => path.join(txDirFor(proj), FAT_BIN_NAME);
// A lock a LIVE holder just took: a fresh mtime, a token that is not ours.
function plantForeignLock(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, '.bin.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ sessionId: 'other', pid: 1, at: Date.now(), token: 'other:1:0' }));
  return lockPath;
}
// A lock ORPHANED by a crashed holder: older than the bin's own 5 s staleness window.
function plantOrphanLock(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, '.bin.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ sessionId: 'dead', pid: 999999, at: Date.now(), token: 'dead:999999:0' }));
  const old = new Date(Date.now() - 6000);
  fs.utimesSync(lockPath, old, old);
  return lockPath;
}

test('CWK-120 row 4: a sweep that finds the bin lock HELD destroys nothing and waits for the next run -- it never rewrites index.json unlocked', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'old cut', original: 'notes/old.md', now: now - PAST_HORIZON_MS });
    const dir = binPathOf(proj);
    const lockPath = plantForeignLock(dir);
    const indexBefore = fs.readFileSync(path.join(dir, 'index.json'), 'utf8');
    const r = sweepFatBin(proj, { now });
    assert.deepStrictEqual(r, { destroyed: 0, kept: 1 }, 'a held lock: the item past its horizon is still there');
    assert.strictEqual(binText(proj, FAT_BIN_NAME, id), 'old cut', 'the blob is untouched');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'), indexBefore, 'index.json was not rewritten');
    assert.strictEqual(readDeathLog(proj, FAT_BIN_NAME), '', 'no death certificate for a destruction that did not happen');
    assert.strictEqual(fs.existsSync(lockPath), true, 'the OTHER holder\'s lock is not ours to remove');
  } finally { clean(proj); }
});

test('CWK-120 row 4: a sweep RELEASES the bin lock it took -- a record made right after it succeeds on the FIRST attempt', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    recordBinItem(proj, FAT_BIN_NAME, { content: 'old cut', now: now - PAST_HORIZON_MS });
    assert.deepStrictEqual(sweepFatBin(proj, { now }), { destroyed: 1, kept: 0 });
    assert.strictEqual(fs.existsSync(path.join(binPathOf(proj), '.bin.lock')), false, 'the sweep released its lock');
    __testHooks.binLockAttempts = 0;
    assert.ok(recordBinItem(proj, FAT_BIN_NAME, { content: 'next', now }), 'the next writer gets in');
    assert.strictEqual(__testHooks.binLockAttempts, 1);
  } finally { clean(proj); }
});

test('CWK-120 row 4: a sweep of an ABSENT bin takes no lock and creates nothing -- an absent bin stays absent', () => {
  const proj = sandbox();
  try {
    assert.deepStrictEqual(sweepFatBin(proj), { destroyed: 0, kept: 0 });
    assert.deepStrictEqual(sweepStoreOld(proj), { destroyed: 0, kept: 0 });
    assert.strictEqual(fs.existsSync(binPathOf(proj)), false, 'no fat-bin directory was created by a sweep of nothing');
    assert.strictEqual(fs.existsSync(path.join(txDirFor(proj), STORE_OLD_NAME)), false, 'no store.old directory either');
  } finally { clean(proj); }
});

test('CWK-120 row 4: a sweep TAKES OVER an orphaned bin lock on its first attempt (the stale-steal path, on the sweep\'s own live clock)', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    recordBinItem(proj, FAT_BIN_NAME, { content: 'old cut', now: now - PAST_HORIZON_MS });
    plantOrphanLock(binPathOf(proj));
    __testHooks.binLockAttempts = 0;
    assert.deepStrictEqual(sweepFatBin(proj, { now }), { destroyed: 1, kept: 0 }, 'an orphan does not stall the sweep');
    assert.strictEqual(__testHooks.binLockAttempts, 1);
  } finally { clean(proj); }
});

test('CWK-120 row 18: an orphaned lock is reclaimed on the FIRST attempt even when the item is BACKDATED -- the lock judges staleness by a live clock, never the item\'s birth', () => {
  const proj = sandbox();
  try {
    plantOrphanLock(binPathOf(proj));
    __testHooks.binLockAttempts = 0;
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'a cut banked in the past', original: '/f.md', now: Date.now() - 3 * 86400000 });
    assert.strictEqual(__testHooks.binLockAttempts, 1,
      `a backdated item made the orphan look fresh: ${__testHooks.binLockAttempts} acquire attempts (expected the steal on attempt 1)`);
    assert.ok(id, 'the item is recorded, not refused after the whole retry budget');
    assert.strictEqual(listBin(proj, FAT_BIN_NAME).length, 1);
  } finally { clean(proj); }
});

// P95-1 (INSPECT 95, the 17c unit: `:181` read 76 entries for 84 blobs at CPU 100%): a holder stalled past
// BIN_LOCK_STALE_MS between loading the index and saving it is stolen from; the thief saves its row, then the stalled
// holder's save, built from the index it loaded BEFORE the theft, drops the thief's row while the thief's blob stays.
// Reproduced deterministically, never by load: the seam backdates the held lock and runs the thief inside the window.
test('P95-1: a writer stalled past the stale window while a second writer steals the bin lock leaves both rows in the catalogue, with their originals', () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwbin-p951-')));
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  let inner = null;
  let fired = 0;
  __testHooks.beforeIndexSave = (binDirPath) => {
    __testHooks.beforeIndexSave = null; // the thief's own critical section runs unhooked
    fired++;
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(binDirPath, '.bin.lock'), old, old); // the holder now looks stalled far past BIN_LOCK_STALE_MS
    inner = recordBinItem(proj, FAT_BIN_NAME, { content: 'thief', original: '/thief.md' });
  };
  try {
    const outer = recordBinItem(proj, FAT_BIN_NAME, { content: 'stalled', original: '/stalled.md' });
    assert.strictEqual(fired, 1, 'the seam ran once, inside the stalled holder');
    assert.ok(outer && inner, `both writers report success (outer ${outer}, inner ${inner})`);
    const binPath = path.join(txDirFor(proj), FAT_BIN_NAME);
    const blobs = fs.readdirSync(binPath).filter((f) => /^\d+-[0-9a-f]{12}$/.test(f)).sort();
    const rows = listBin(proj, FAT_BIN_NAME);
    assert.deepStrictEqual(rows.map((r) => r.id).sort(), blobs, 'the catalogue names exactly the blobs on disk, each once');
    assert.deepStrictEqual(blobs, [outer, inner].sort(), 'the blobs are the two reported ids');
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    assert.strictEqual(byId[outer].original, '/stalled.md', 'the stalled writer keeps its original');
    assert.strictEqual(byId[inner].original, '/thief.md', 'the thief keeps its original: the stalled save never drops its row');
  } finally {
    __testHooks.beforeIndexSave = null;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P95-1: a blob on disk whose row a lost save dropped is still listed (reconciled from the blob, sized by stat), and nothing else in the bin folder is', () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwbin-p951r-')));
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  try {
    const a = recordBinItem(proj, FAT_BIN_NAME, { content: 'kept row', original: '/a.md' });
    const b = recordBinItem(proj, FAT_BIN_NAME, { content: 'row lost by a save', original: '/b.md' });
    assert.ok(a && b);
    const binPath = path.join(txDirFor(proj), FAT_BIN_NAME);
    const indexPath = path.join(binPath, 'index.json');
    fs.writeFileSync(indexPath, JSON.stringify(JSON.parse(fs.readFileSync(indexPath, 'utf8')).filter((r) => r.id !== b)));
    fs.mkdirSync(path.join(binPath, '1700000000000-aaaaaaaaaaaa')); // a FOLDER in the blob-id shape is not a blob
    const rows = listBin(proj, FAT_BIN_NAME);
    assert.deepStrictEqual(rows.map((r) => r.id).sort(), [a, b].sort(), 'the dropped row is back; no other entry in the bin folder (index.json, .gitignore, a folder named like a blob) is listed');
    const rb = rows.find((r) => r.id === b);
    assert.strictEqual(rb.bytes, fs.statSync(path.join(binPath, b)).size, 'its bytes come from stat');
    assert.strictEqual(rb.at, Number(b.slice(0, b.indexOf('-'))), 'its time comes from the id it was named with');
    assert.strictEqual(rows.find((r) => r.id === a).original, '/a.md', 'a row the index still holds keeps its original');
    assert.ok(restoreFromBin(proj, FAT_BIN_NAME, b), 'the reconciled row restores');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('P95-1: a sweep stalled past the stale window while a writer steals the bin lock keeps the writer\'s row with its original, and still destroys what it destroyed', () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwbin-p951s-')));
  const proj = path.join(dir, 'proj');
  fs.mkdirSync(proj, { recursive: true });
  const now = Date.now();
  const expired = recordBinItem(proj, FAT_BIN_NAME, { content: 'expired', original: '/expired.md', now: now - (HORIZON_MS.fat + 86400000) });
  let fresh = null;
  let fired = 0;
  __testHooks.beforeIndexSave = (binDirPath) => {
    __testHooks.beforeIndexSave = null;
    fired++;
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(binDirPath, '.bin.lock'), old, old); // the sweep now looks stalled far past BIN_LOCK_STALE_MS
    fresh = recordBinItem(proj, FAT_BIN_NAME, { content: 'fresh', original: '/fresh.md' });
  };
  try {
    assert.ok(expired);
    const r = sweepFatBin(proj, { now });
    assert.strictEqual(fired, 1, 'the seam ran once, inside the stalled sweep');
    assert.ok(fresh, 'the thief recorded its item');
    const binPath = path.join(txDirFor(proj), FAT_BIN_NAME);
    assert.ok(!fs.existsSync(path.join(binPath, expired)), 'the expired blob is gone');
    assert.strictEqual(r.destroyed, 1, 'the sweep reports the one item it destroyed');
    const rows = listBin(proj, FAT_BIN_NAME);
    assert.deepStrictEqual(rows.map((x) => x.id), [fresh], 'the catalogue holds the thief\'s row and not the destroyed one');
    assert.strictEqual(rows[0].original, '/fresh.md', 'the thief keeps its original: the stalled sweep never drops its row');
  } finally {
    __testHooks.beforeIndexSave = null;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// E1 t173: a copy's id names it only once its bytes are whole. INSPECT 109: a doubt item weighs nothing in the size cap.
const BLOB_ID_SHAPE = /^\d+-[0-9a-f]{12}$/;
const TEMP_SHAPE = /^\d+-[0-9a-f]{12}\.[0-9a-f]{12}\.part$/;
const binDirOf = (proj) => path.join(txDirFor(proj), FAT_BIN_NAME);

test('E1 t173: a writer killed after writing its copy but before naming it leaves nothing in the catalogue; its unfinished temp is never listed', () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwbin-t173-')));
  try {
    const proj = path.join(dir, 'proj');
    fs.mkdirSync(proj, { recursive: true });
    const engineUrl = new URL('./tailings.mjs', import.meta.url).href;
    const worker = path.join(dir, 'worker-t173.mjs');
    fs.writeFileSync(worker,
      `import fs from 'node:fs';\n` +
      `import { recordBinItem, __testHooks } from ${JSON.stringify(engineUrl)};\n` +
      // the kill: the temp is torn (truncated) and the process ends with no finally, the way a crash ends it
      `__testHooks.beforeBlobLink = (tmp) => { fs.truncateSync(tmp, 3); process.exit(7); };\n` +
      `recordBinItem(process.argv[2], ${JSON.stringify(FAT_BIN_NAME)}, { content: 'the whole copy', original: '/torn.md' });\n`);
    const r = spawnSync(process.execPath, [worker, proj], { encoding: 'utf8', timeout: 60000 });
    assert.deepStrictEqual(listBin(proj, FAT_BIN_NAME), [], 'a copy its writer never finished must never be listed (restore would print it as whole)');
    assert.strictEqual(r.status, 7, `the worker died at the seam (status ${r.status}, stderr ${String(r.stderr).slice(0, 200)})`);
    const names = fs.readdirSync(binDirOf(proj));
    assert.ok(!names.some((f) => BLOB_ID_SHAPE.test(f)), `no id-named entry exists: ${names.join(', ')}`);
    assert.strictEqual(names.filter((f) => TEMP_SHAPE.test(f)).length, 1, `the dead writer's temp is left in the temp shape: ${names.join(', ')}`);
  } finally { clean(dir); }
});

test('E1 t173: the next sweep removes a dead writer\'s temp older than the stale window, and only that: a fresh temp, a folder in the temp shape and other names stay', () => {
  const proj = sandbox();
  try {
    const bin = binDirOf(proj);
    fs.mkdirSync(bin, { recursive: true });
    const old = '1700000000000-aaaaaaaaaaaa.bbbbbbbbbbbb.part';
    const fresh = '1700000000001-aaaaaaaaaaaa.cccccccccccc.part';
    const folder = '1700000000002-aaaaaaaaaaaa.dddddddddddd.part';
    const other = 'notes.part';
    for (const f of [old, fresh, other]) fs.writeFileSync(path.join(bin, f), 'memory content');
    fs.mkdirSync(path.join(bin, folder));
    // E1 t180: every mtime is fixed from one reference, an hour either side of it. removeStaleTemps reads the live clock
    // by design, so `fresh` is set an hour AHEAD: it stays fresh unless the test pauses an hour, past the suite's own
    // per-test clock (TEST_TIMEOUT_MS, scripts/lib/test-plan.mjs); the others sit an hour behind the 5 s stale window.
    const ref = Date.now() / 1000;
    for (const f of [old, other, folder]) fs.utimesSync(path.join(bin, f), ref - 3600, ref - 3600);
    fs.utimesSync(path.join(bin, fresh), ref + 3600, ref + 3600);
    sweepFatBin(proj, { storeBytes: 1000 });
    const names = fs.readdirSync(bin);
    assert.ok(!names.includes(old), `the stale temp is removed: ${names.join(', ')}`);
    assert.ok(names.includes(fresh), 'a fresh temp (a writer that may still be alive) stays');
    assert.ok(names.includes(folder), 'a folder in the temp shape is never removed');
    assert.ok(names.includes(other), 'a name outside the temp shape is never removed');
    assert.match(readDeathLog(proj, FAT_BIN_NAME), /removed unfinished temp 1700000000000-aaaaaaaaaaaa\.bbbbbbbbbbbb\.part/);
    assert.deepStrictEqual(listBin(proj, FAT_BIN_NAME), [], 'a temp is never listed as a copy');
  } finally { clean(proj); }
});

test('E1 t173: a recorded copy is named by its id alone: no temp is left and the copy has one link', () => {
  const proj = sandbox();
  try {
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'whole copy', original: '/f.md' });
    assert.ok(id);
    const names = fs.readdirSync(binDirOf(proj));
    assert.ok(!names.some((f) => TEMP_SHAPE.test(f)), `no temp is left: ${names.join(', ')}`);
    assert.strictEqual(fs.statSync(path.join(binDirOf(proj), id)).nlink, 1, 'the temp name is gone, so the copy has one link');
    assert.strictEqual(binText(proj, FAT_BIN_NAME, id), 'whole copy');
  } finally { clean(proj); }
});

test('E1 t173: on a filesystem without hard links the copy is written at its id directly, whole, and no temp is left', () => {
  const proj = sandbox();
  const prev = __testHooks.linkSync;
  try {
    __testHooks.linkSync = () => { const e = new Error('no hard links here'); e.code = 'EPERM'; throw e; };
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'whole copy', original: '/f.md' });
    assert.ok(id, 'the copy is still recorded');
    assert.strictEqual(binText(proj, FAT_BIN_NAME, id), 'whole copy');
    assert.ok(!fs.readdirSync(binDirOf(proj)).some((f) => TEMP_SHAPE.test(f)), 'no temp is left');
  } finally { __testHooks.linkSync = prev; clean(proj); }
});

test('INSPECT 114 R114-1: a Windows FAT or exFAT volume answers EISDIR for a hard link, and the copy is still written at its id directly', () => {
  // libuv maps Windows ERROR_INVALID_FUNCTION (CreateHardLinkW on a volume without hard links) to UV_EISDIR.
  const proj = sandbox();
  const prev = __testHooks.linkSync;
  try {
    __testHooks.linkSync = () => { const e = new Error('EISDIR: illegal operation on a directory, link'); e.code = 'EISDIR'; throw e; };
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'whole copy', original: '/f.md' });
    assert.ok(id, 'the copy is still recorded: EISDIR from this link can only mean the volume has no hard links');
    assert.strictEqual(binText(proj, FAT_BIN_NAME, id), 'whole copy');
    assert.ok(!fs.readdirSync(binDirOf(proj)).some((f) => TEMP_SHAPE.test(f)), 'no temp is left');
  } finally { __testHooks.linkSync = prev; clean(proj); }
});

test('E1 t173: a link refused because the id name already exists records nothing (no write through or over that entry) and leaves no temp', () => {
  const proj = sandbox();
  const prev = __testHooks.beforeBlobLink;
  try {
    // E1 t180: a real entry is planted at the id the writer is about to link, so the REAL linkSync fails with EEXIST and
    // the planted bytes are there to be overwritten if anything wrote through or over them.
    let planted = null;
    __testHooks.beforeBlobLink = (tmp) => {
      planted = path.join(path.dirname(tmp), path.basename(tmp).split('.')[0]);
      fs.writeFileSync(planted, 'planted bytes');
    };
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'whole copy', original: '/f.md' });
    assert.ok(planted, 'the hook planted an entry at the id');
    assert.strictEqual(fs.readFileSync(planted, 'utf8'), 'planted bytes', 'the entry already at the id is never written through or over');
    assert.strictEqual(id, null, 'the copy is not recorded');
    // loadIndex lists the planted id-shaped file itself (its reconcile, original unknown); no row carries this copy's original.
    assert.deepStrictEqual(listBin(proj, FAT_BIN_NAME).map((r) => [r.id, r.original]), [[path.basename(planted), null]]);
    assert.ok(!fs.readdirSync(binDirOf(proj)).some((f) => TEMP_SHAPE.test(f)), 'no temp is left');
  } finally { __testHooks.beforeBlobLink = prev; clean(proj); }
});

test('INSPECT 109: a doubt item (a future or unreadable time) weighs nothing in the size cap, so a real past-floor copy is never evicted to make room for it', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const DAY = 86400000;
    // fire 133: retention thins by UTC epoch day (retention.mjs, floor(at / DAY_MS)), and now - 3 d and now - 2.5 d share one
    // such day whenever the run starts before 12:00 UTC, so last-per-day destroyed r1 for half of every day. Each copy is
    // anchored to its own epoch day instead: r1 past the 48 h floor, r2 one day later.
    const dayStart = Math.floor(now / DAY) * DAY;
    const r1 = recordBinItem(proj, FAT_BIN_NAME, { content: 'x'.repeat(10), original: '/r1.md', now: dayStart - 3 * DAY + 3600000 });
    const r2 = recordBinItem(proj, FAT_BIN_NAME, { content: 'y'.repeat(10), original: '/r2.md', now: dayStart - 2 * DAY + 3600000 });
    const ip = path.join(binDirOf(proj), 'index.json');
    const rows = JSON.parse(fs.readFileSync(ip, 'utf8'));
    rows.push({ id: '99999999999999-ffffffffffff', at: 99999999999999, bytes: 5000, original: '/future.md', origin: 'program-cut' });
    rows.push({ id: '99999999999998-eeeeeeeeeeee', at: 'soon', bytes: 5000, original: '/unreadable.md', origin: 'program-cut' });
    fs.writeFileSync(ip, JSON.stringify(rows));
    const s = sweepFatBin(proj, { now, storeBytes: 100 }); // a 200-byte budget
    const ids = listBin(proj, FAT_BIN_NAME).map((r) => r.id);
    assert.ok(ids.includes(r1), `the real 3-day-old copy survives the doubt items: ${JSON.stringify(s)}`);
    assert.ok(ids.includes(r2), 'the newest real copy survives');
    assert.strictEqual(s.destroyed, 0, 'nothing is destroyed: the real copies are within the budget');
  } finally { clean(proj); }
});

// ---------------------------------------------------------------------------
// 29ax W1-W6: the bin weighs its rows from the DISK. A row the index and the
// disk disagree on is reported and held out of retention: neither the row nor
// its file is deleted or edited, and index.json is not rewritten when nothing
// was destroyed (fire 510, card BB-407 option (1)).
const W29_DAY_MS = 86400000;
const w29BinPath = (proj, name) => path.join(txDirFor(proj), name);
const w29IndexPath = (proj, name) => path.join(w29BinPath(proj, name), 'index.json');
const w29Rows = (proj, name) => JSON.parse(fs.readFileSync(w29IndexPath(proj, name), 'utf8'));
const w29Write = (proj, name, rows) => fs.writeFileSync(w29IndexPath(proj, name), JSON.stringify(rows));
const w29Ghost = (at, hex, bytes = 10000000) => ({ id: `${at}-${hex}`, at, bytes, original: 'ghost.md', origin: 'program-cut' });
// The W1 fixture: two genuine copies (3 and 5 days old, 1000 B each) and a phantom
// row 1 hour old whose declared 10 MB has no file behind it.
function w29Fixture(proj, now) {
  const a = recordBinItem(proj, FAT_BIN_NAME, { content: 'a'.repeat(1000), original: 'a.md', now: now - 3 * W29_DAY_MS });
  const b = recordBinItem(proj, FAT_BIN_NAME, { content: 'b'.repeat(1000), original: 'b.md', now: now - 5 * W29_DAY_MS });
  w29Write(proj, FAT_BIN_NAME, [...w29Rows(proj, FAT_BIN_NAME), w29Ghost(now - 3600000, 'aaaaaaaaaaaa')]);
  return { a, b };
}

test('W1 (29ax): a phantom row weighs nothing, so two genuine copies survive a budget only the phantom overruns', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const { a, b } = w29Fixture(proj, now);
    // budget = 2 x 5000 = 10000 B: the 2000 B of genuine copies fit; the phantom's declared 10 MB does not.
    sweepFatBin(proj, { now, storeBytes: 5000 });
    assert.ok(fs.existsSync(path.join(w29BinPath(proj, FAT_BIN_NAME), a)), 'the newer genuine copy survives');
    assert.ok(fs.existsSync(path.join(w29BinPath(proj, FAT_BIN_NAME), b)), 'the older genuine copy survives');
  } finally { clean(proj); }
});

test('W2 (29ax): a size-mismatched row past its horizon is held: file and row intact, the mismatch in the return and the death log', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'c'.repeat(500), original: 'c.md', now: now - HORIZON_MS.fat - W29_DAY_MS });
    w29Write(proj, FAT_BIN_NAME, w29Rows(proj, FAT_BIN_NAME).map((r) => (r.id === id ? { ...r, bytes: 42 } : r)));
    const r = sweepFatBin(proj, { now });
    assert.ok(fs.existsSync(path.join(w29BinPath(proj, FAT_BIN_NAME), id)), 'the file is not destroyed');
    assert.ok(w29Rows(proj, FAT_BIN_NAME).some((x) => x.id === id && x.bytes === 42), 'the row stays exactly as written');
    assert.deepStrictEqual(r.mismatches, [{ id, kind: 'size' }], 'the mismatch rides the sweep return');
    const log = readDeathLog(proj, FAT_BIN_NAME);
    assert.ok(log.includes('index-disk mismatch') && log.includes(id), 'the death log names the held row');
    assert.ok(!log.includes(`destroyed ${id}`), 'no destroyed certificate for a held row');
  } finally { clean(proj); }
});

test('W3 (29ax): a sweep that destroys nothing leaves index.json byte-identical, for the phantom and the size-mismatch fixtures', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    w29Fixture(proj, now);
    fs.writeFileSync(w29IndexPath(proj, FAT_BIN_NAME), JSON.stringify(w29Rows(proj, FAT_BIN_NAME), null, 2)); // pretty-printed: a rewrite is visible in the bytes
    const before = fs.readFileSync(w29IndexPath(proj, FAT_BIN_NAME));
    sweepFatBin(proj, { now, storeBytes: 5000 });
    assert.ok(fs.readFileSync(w29IndexPath(proj, FAT_BIN_NAME)).equals(before), 'phantom fixture: index bytes unchanged');
  } finally { clean(proj); }
  const proj2 = sandbox();
  try {
    const now = Date.now();
    const id = recordBinItem(proj2, FAT_BIN_NAME, { content: 'c'.repeat(500), original: 'c.md', now: now - HORIZON_MS.fat - W29_DAY_MS });
    w29Write(proj2, FAT_BIN_NAME, w29Rows(proj2, FAT_BIN_NAME).map((r) => (r.id === id ? { ...r, bytes: 42 } : r)));
    fs.writeFileSync(w29IndexPath(proj2, FAT_BIN_NAME), JSON.stringify(w29Rows(proj2, FAT_BIN_NAME), null, 2));
    const before = fs.readFileSync(w29IndexPath(proj2, FAT_BIN_NAME));
    sweepFatBin(proj2, { now });
    assert.ok(fs.readFileSync(w29IndexPath(proj2, FAT_BIN_NAME)).equals(before), 'size fixture: index bytes unchanged');
  } finally { clean(proj2); }
});

test('W4 (29ax): a phantom row past its horizon gets no destroyed certificate, stays in the index, and is reported missing', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    recordBinItem(proj, FAT_BIN_NAME, { content: 'g'.repeat(100), original: 'g.md', now });
    const ghost = w29Ghost(now - HORIZON_MS.fat - W29_DAY_MS, 'bbbbbbbbbbbb', 1000);
    w29Write(proj, FAT_BIN_NAME, [...w29Rows(proj, FAT_BIN_NAME), ghost]);
    const r = sweepFatBin(proj, { now });
    assert.ok(!readDeathLog(proj, FAT_BIN_NAME).includes(`destroyed ${ghost.id}`), 'no destroyed certificate for a file that was never there');
    assert.ok(w29Rows(proj, FAT_BIN_NAME).some((x) => x.id === ghost.id), 'the row stays');
    assert.deepStrictEqual(r.mismatches, [{ id: ghost.id, kind: 'missing' }], 'the missing row is reported');
  } finally { clean(proj); }
});

test('W6 (29ax): a sweep that destroys a genuine row saves the disputed rows exactly as they were written', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const gone = recordBinItem(proj, FAT_BIN_NAME, { content: 'x'.repeat(100), original: 'x.md', now: now - HORIZON_MS.fat - W29_DAY_MS });
    const sized = recordBinItem(proj, FAT_BIN_NAME, { content: 's'.repeat(300), original: 's.md', now });
    w29Write(proj, FAT_BIN_NAME, [
      ...w29Rows(proj, FAT_BIN_NAME).map((r) => (r.id === sized ? { ...r, bytes: 7 } : r)),
      w29Ghost(now - 3600000, 'cccccccccccc', 500),
    ]);
    const want = w29Rows(proj, FAT_BIN_NAME).filter((r) => r.id !== gone);
    sweepFatBin(proj, { now });
    assert.ok(!fs.existsSync(path.join(w29BinPath(proj, FAT_BIN_NAME), gone)), 'the genuine row is destroyed');
    assert.deepStrictEqual(w29Rows(proj, FAT_BIN_NAME), want, 'the disputed rows are saved as they were written');
  } finally { clean(proj); }
});

test('W7 (29ax, flipped by 513 F512-1): a held size-mismatched file weighs nothing, so four genuine copies all survive a budget their real total would overrun', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const held = recordBinItem(proj, FAT_BIN_NAME, { content: 'h'.repeat(5000), original: 'h.md', now: now - 3600000 });
    const ids = [3, 5, 7, 9].map((d) => recordBinItem(proj, FAT_BIN_NAME, { content: 'g'.repeat(1000), original: `g${d}.md`, now: now - d * W29_DAY_MS }));
    w29Write(proj, FAT_BIN_NAME, w29Rows(proj, FAT_BIN_NAME).map((r) => (r.id === held ? { ...r, bytes: 42 } : r)));
    // budget = 2 x 3000 = 6000 B. The held 5000 B is not counted; the four 1000 B copies (4000 B) fit.
    const r = sweepFatBin(proj, { now, storeBytes: 3000 });
    assert.ok(fs.existsSync(path.join(w29BinPath(proj, FAT_BIN_NAME), held)), 'the held file is never destroyed');
    for (const id of ids) assert.ok(fs.existsSync(path.join(w29BinPath(proj, FAT_BIN_NAME), id)), `genuine copy ${id} survives: a held row never presses older copies`);
    assert.strictEqual(r.destroyed, 0);
  } finally { clean(proj); }
});

test('29ax F512-3: two rows of one id, one clean and past its horizon, one disputed: the file and BOTH rows survive', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'c'.repeat(500), original: 'c.md', now: now - HORIZON_MS.fat - W29_DAY_MS });
    w29Write(proj, FAT_BIN_NAME, [...w29Rows(proj, FAT_BIN_NAME), { ...w29Rows(proj, FAT_BIN_NAME).find((x) => x.id === id), bytes: 42 }]);
    const r = sweepFatBin(proj, { now });
    assert.ok(fs.existsSync(path.join(w29BinPath(proj, FAT_BIN_NAME), id)), 'the file survives');
    assert.strictEqual(w29Rows(proj, FAT_BIN_NAME).filter((x) => x.id === id).length, 2, 'both rows survive');
    assert.strictEqual(r.destroyed, 0, 'no certificate for an id that is held');
    assert.deepStrictEqual(r.mismatches, [{ id, kind: 'size' }]);
  } finally { clean(proj); }
});

test('29ax F512-4: a control-character or over-long id never reaches the listing or the death log', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    recordBinItem(proj, FAT_BIN_NAME, { content: 'g', original: 'g.md', now });
    const ctl = 'a\u001bb';
    const long = 'b'.repeat(250);
    w29Write(proj, FAT_BIN_NAME, [...w29Rows(proj, FAT_BIN_NAME), w29Ghost(now - 3600000, 'x'), { id: ctl, at: now - 3600000, bytes: 9, original: 'c.md', origin: 'program-cut' }, { id: long, at: now - 3600000, bytes: 9, original: 'l.md', origin: 'program-cut' }]);
    sweepFatBin(proj, { now });
    const log = readDeathLog(proj, FAT_BIN_NAME);
    assert.ok(!/\u001b/.test(log), 'no raw ESC reaches the log');
    assert.ok(!log.includes('a\\u001bb'), 'the control-character id is refused at the index and never written');
    const ids = listBin(proj, FAT_BIN_NAME).map((r) => r.id);
    assert.ok(!ids.includes(ctl) && !ids.includes(long), 'neither a control-character id nor an over-long one is listed');
    assert.ok(!BIN_ID_SHAPE.test('1'.repeat(250) + '-abc'), 'an id longer than the writer makes is outside the shape');
    assert.ok(!log.includes('b'.repeat(201)), 'and never written whole');
  } finally { clean(proj); }
});

test('29ax M1: a row whose file is a link is never followed: held as missing, the link target untouched', (t) => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const target = path.join(proj, 'target.txt');
    fs.writeFileSync(target, 'real target bytes\n');
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'x', original: 'x.md', now: now - HORIZON_MS.fat - W29_DAY_MS });
    const p = path.join(w29BinPath(proj, FAT_BIN_NAME), id);
    fs.rmSync(p);
    try { fs.symlinkSync(target, p, 'file'); } catch (e) {
      if (e && (e.code === 'EPERM' || e.code === 'EACCES')) { t.skip('no privilege to create a file symlink on this host'); return; }
      throw e;
    }
    const r = sweepFatBin(proj, { now });
    assert.deepStrictEqual(r.mismatches, [{ id, kind: 'missing' }], 'a link is held as missing, never followed');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'real target bytes\n', 'the link target is untouched');
    assert.ok(fs.lstatSync(p).isSymbolicLink(), 'the link itself is held, not removed');
  } finally { clean(proj); }
});

test('29ax M2: a row whose path is a directory is held as missing, and the directory is not removed', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    recordBinItem(proj, FAT_BIN_NAME, { content: 'g', original: 'g.md', now });
    const dirPath = path.join(w29BinPath(proj, FAT_BIN_NAME), '1700000000002-bbbbbbbbbbbb');
    fs.mkdirSync(dirPath, { recursive: true });
    w29Write(proj, FAT_BIN_NAME, [...w29Rows(proj, FAT_BIN_NAME), { id: '1700000000002-bbbbbbbbbbbb', at: now - HORIZON_MS.fat - W29_DAY_MS, bytes: 10, original: 'd.md', origin: 'program-cut' }]);
    const r = sweepFatBin(proj, { now });
    assert.deepStrictEqual(r.mismatches, [{ id: '1700000000002-bbbbbbbbbbbb', kind: 'missing' }], 'a directory is not a regular file: held as missing');
    assert.ok(fs.statSync(dirPath).isDirectory(), 'the directory is not removed');
  } finally { clean(proj); }
});

test('29ax M3: a row whose lstat fails for a reason other than ENOENT is held as unreadable, never read as clean', () => {
  const proj = sandbox();
  const id = '1700000000003-cccccccccccc';
  try {
    const now = Date.now();
    recordBinItem(proj, FAT_BIN_NAME, { content: 'g', original: 'g.md', now });
    w29Write(proj, FAT_BIN_NAME, [...w29Rows(proj, FAT_BIN_NAME), { id, at: now - 3600000, bytes: 9, original: 'u.md', origin: 'program-cut' }]);
    // the seam answers EACCES for this one row (this host answers ENOENT for every reserved or over-long name)
    __testHooks.lstatSync = (p, ...rest) => {
      if (path.basename(p) === id) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; }
      return fs.lstatSync(p, ...rest);
    };
    let r;
    try { r = sweepFatBin(proj, { now }); } finally { __testHooks.lstatSync = null; }
    assert.deepStrictEqual(r.mismatches, [{ id, kind: 'unreadable' }], 'an lstat error other than ENOENT is held as unreadable');
  } finally { clean(proj); }
});

test('29ax M7: a sitting names at most twenty held ids, and the rest appear on a later wash', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    recordBinItem(proj, FAT_BIN_NAME, { content: 'g', original: 'g.md', now });
    const ghosts = Array.from({ length: 25 }, (_, i) => ({ id: `${1700000000100 + i}-${String(i).padStart(12, '0')}`, at: now - 3600000, bytes: 9, original: 'p.md', origin: 'program-cut' }));
    w29Write(proj, FAT_BIN_NAME, [...w29Rows(proj, FAT_BIN_NAME), ...ghosts]);
    const r = sweepFatBin(proj, { now });
    assert.strictEqual(r.mismatches.length, 25, 'all 25 are held');
    const line = readDeathLog(proj, FAT_BIN_NAME).split('\n').find((l) => l.includes('index-disk mismatch')) || '';
    assert.strictEqual(line.split('(missing, 0B)').length - 1, 20, 'twenty ids are named');
    assert.ok(line.includes('+5 more on a later wash'), 'the rest are stated, not dropped');
  } finally { clean(proj); }
});

test('29ax M9: a declared size ABOVE the real one is held as size, never read as clean', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'y'.repeat(500), original: 'y.md', now });
    w29Write(proj, FAT_BIN_NAME, w29Rows(proj, FAT_BIN_NAME).map((r) => (r.id === id ? { ...r, bytes: 999999 } : r)));
    const r = sweepFatBin(proj, { now });
    assert.deepStrictEqual(r.mismatches, [{ id, kind: 'size' }]);
  } finally { clean(proj); }
});

test('29ax: a held row is named in the death log once across three washes, and each result carries the count', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    recordBinItem(proj, FAT_BIN_NAME, { content: 'g', original: 'g.md', now });
    w29Write(proj, FAT_BIN_NAME, [...w29Rows(proj, FAT_BIN_NAME), { id: '1700000000004-dddddddddddd', at: now - 3600000, bytes: 9, original: 'h.md', origin: 'program-cut' }]);
    const results = [1, 2, 3].map(() => sweepFatBin(proj, { now }));
    const lines = readDeathLog(proj, FAT_BIN_NAME).split('\n').filter((l) => l.includes('index-disk mismatch'));
    assert.strictEqual(lines.length, 1, 'one line for one held row, however many washes');
    for (const r of results) assert.deepStrictEqual(r.mismatches, [{ id: '1700000000004-dddddddddddd', kind: 'missing' }], 'each result carries the count');
  } finally { clean(proj); }
});

test('29ax: a row-less blob ages by its name, is named once with its due date, and is not destroyed inside its horizon', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const at = now - 3600000;
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'orphan', original: 'o.md', now: at });
    w29Write(proj, FAT_BIN_NAME, w29Rows(proj, FAT_BIN_NAME).filter((x) => x.id !== id));
    const r = sweepFatBin(proj, { now });
    assert.ok(fs.existsSync(path.join(w29BinPath(proj, FAT_BIN_NAME), id)), 'inside its horizon: not destroyed');
    assert.deepStrictEqual(r.rowless, [{ id, dueAt: at + HORIZON_MS.fat }], 'the result names it with its due date');
    const hits = () => readDeathLog(proj, FAT_BIN_NAME).split('\n').filter((l) => l.includes(`index-disk no row: ${id} `));
    assert.strictEqual(hits().length, 1, 'named once');
    assert.ok(hits()[0].includes(`horizon ${new Date(at + HORIZON_MS.fat).toISOString()}: goes at the first wash past that date`), 'with its due date');
    sweepFatBin(proj, { now });
    assert.strictEqual(hits().length, 1, 'a second wash does not name it again');
  } finally { clean(proj); }
});

test('29ax: a row-less blob past its horizon is destroyed as before', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'old orphan', original: 'o.md', now: now - HORIZON_MS.fat - W29_DAY_MS });
    w29Write(proj, FAT_BIN_NAME, w29Rows(proj, FAT_BIN_NAME).filter((x) => x.id !== id));
    const r = sweepFatBin(proj, { now });
    assert.strictEqual(r.destroyed, 1);
    assert.ok(!fs.existsSync(path.join(w29BinPath(proj, FAT_BIN_NAME), id)), 'past its horizon: destroyed, as before');
  } finally { clean(proj); }
});

test('29ay F515-1: a planted name with an out-of-range date gives its blob no due date; the wash still writes its certificate', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const old = recordBinItem(proj, FAT_BIN_NAME, { content: 'old copy', original: 'o.md', now: now - HORIZON_MS.fat - W29_DAY_MS });
    recordBinItem(proj, FAT_BIN_NAME, { content: 'g', original: 'g.md', now });
    const planted = '9999999999999999-aaaaaaaaaaaa'; // 16 digits: the longest id the shape admits (F656-5), still past the Date range
    fs.writeFileSync(path.join(w29BinPath(proj, FAT_BIN_NAME), planted), 'planted');
    let r;
    assert.doesNotThrow(() => { r = sweepFatBin(proj, { now }); }, 'a planted name cannot throw out of the sweep');
    assert.strictEqual(r.destroyed, 1, 'the due copy is destroyed');
    const log = readDeathLog(proj, FAT_BIN_NAME);
    assert.ok(log.includes(`destroyed ${old} `), 'the destroyed copy has its certificate');
    assert.ok(log.includes(`index-disk no row: ${planted} ages by its name, horizon not stated`), 'the planted blob is named with no date');
    assert.deepStrictEqual(r.rowless, [{ id: planted }], 'no dueAt on the entry');
  } finally { clean(proj); }
});

test('29ay F515-1: a row whose at is not a date gives the same result: no throw, no dueAt', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'g', original: 'g.md', now });
    w29Write(proj, FAT_BIN_NAME, w29Rows(proj, FAT_BIN_NAME).map((x) => (x.id === id ? { ...x, original: null, origin: null, at: 'not a date' } : x)));
    let r;
    assert.doesNotThrow(() => { r = sweepFatBin(proj, { now }); });
    assert.deepStrictEqual(r.rowless, [{ id }]);
  } finally { clean(proj); }
});

test('29ay F515-2: a row-less blob destroyed in this pass is not named; a surviving one is named with its horizon and the caveat', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    const gone = recordBinItem(proj, FAT_BIN_NAME, { content: 'x', original: 'x.md', now: now - HORIZON_MS.fat - W29_DAY_MS });
    const kept = recordBinItem(proj, FAT_BIN_NAME, { content: 'y', original: 'y.md', now: now - 3600000 });
    w29Write(proj, FAT_BIN_NAME, w29Rows(proj, FAT_BIN_NAME).filter((x) => x.id !== gone && x.id !== kept));
    sweepFatBin(proj, { now });
    const log = readDeathLog(proj, FAT_BIN_NAME);
    assert.ok(!log.includes(`index-disk no row: ${gone} `), 'destroyed in this pass: not named');
    assert.ok(log.includes(`index-disk no row: ${kept} ages by its name, horizon `), 'surviving: named with its horizon');
    assert.ok(log.includes('goes at the first wash past that date, or sooner under density or cap pressure'), 'the caveat is stated');
  } finally { clean(proj); }
});

test('29ay F515-4: a held id that appears in the words of a held line is named by its own token, never by a substring', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    recordBinItem(proj, FAT_BIN_NAME, { content: 'g', original: 'g.md', now });
    w29Write(proj, FAT_BIN_NAME, [...w29Rows(proj, FAT_BIN_NAME), { id: '1-kep', at: now - 3600000, bytes: 9, original: 'x.md', origin: 'program-cut' }]);
    sweepFatBin(proj, { now });
    w29Write(proj, FAT_BIN_NAME, [...w29Rows(proj, FAT_BIN_NAME), { id: '1-kept', at: now - 3600000, bytes: 9, original: 'k.md', origin: 'program-cut' }]);
    sweepFatBin(proj, { now });
    assert.ok(readDeathLog(proj, FAT_BIN_NAME).includes('1-kept (missing, 0B)'), 'named by its own token, not by the word kept in the first line');
  } finally { clean(proj); }
});

test('29ay M19: a destroyed row original is escaped in its certificate, as its id is', () => {
  const proj = sandbox();
  try {
    const now = Date.now();
    recordBinItem(proj, FAT_BIN_NAME, { content: 'c', original: 'o\u001bx.md', now: now - HORIZON_MS.fat - W29_DAY_MS });
    sweepFatBin(proj, { now });
    const log = readDeathLog(proj, FAT_BIN_NAME);
    assert.ok(log.includes('original o\\u001bx.md'), 'the original is written as its escape');
    assert.ok(!/\u001b/.test(log), 'no raw ESC reaches the log');
  } finally { clean(proj); }
});

// T-RD-BININDEX (29mm item R, inspect-906 §5 D1): an index.json that exists but could not be read was treated as no index; the blobs
// were re-listed with `original: null, origin: null` and the next save wrote that over the index, so each item's original name and
// origin were lost. An unreadable index is now left in place: a record writes no blob and no index (null), and a sweep writes no
// index and destroys nothing (it waits for a run whose read succeeds).
function binIndexReadsFailEPERM(file, fn) {
  const target = path.resolve(file);
  const realOpen = fs.openSync;
  fs.openSync = function (p, flags, ...rest) {
    if (path.resolve(String(p)) === target && (flags === undefined || flags === 'r' || (typeof flags === 'number' && (flags & 3) === 0))) {
      const e = new Error(`EPERM: operation not permitted, open '${p}'`); e.code = 'EPERM'; throw e;
    }
    return realOpen.call(fs, p, flags, ...rest);
  };
  try { return fn(); } finally { fs.openSync = realOpen; }
}
test('T-RD-BININDEX: a bin record whose index.json read fails EPERM writes no blob and never replaces the index', (t) => {
  const proj = sandbox();
  t.after(() => clean(proj));
  const first = recordBinItem(proj, FAT_BIN_NAME, { content: 'first cut\n', original: 'MEMORY.md', now: 1700000000000 });
  assert.ok(first, 'the first item is recorded');
  const dir = path.join(txDirFor(proj), FAT_BIN_NAME);
  const idx = path.join(dir, 'index.json');
  const before = fs.readFileSync(idx, 'utf8');
  const blobsBefore = fs.readdirSync(dir).filter((f) => BIN_ID_SHAPE.test(f)).sort();
  const second = binIndexReadsFailEPERM(idx, () => recordBinItem(proj, FAT_BIN_NAME, { content: 'second cut\n', original: 'CLAUDE.md', now: 1700000001000 }));
  assert.strictEqual(second, null, 'the record says it did not land');
  assert.strictEqual(fs.readFileSync(idx, 'utf8'), before, 'the index it could not read is byte for byte unchanged (the first item keeps its name)');
  assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => BIN_ID_SHAPE.test(f)).sort(), blobsBefore, 'no new blob is left');
  assert.deepStrictEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temp is left');
});
test('T-RD-BININDEX: a sweep whose index.json read fails EPERM never replaces the index and destroys nothing', (t) => {
  const proj = sandbox();
  t.after(() => clean(proj));
  const old = 1700000000000;
  const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'old cut\n', original: 'MEMORY.md', now: old });
  assert.ok(id);
  const dir = path.join(txDirFor(proj), FAT_BIN_NAME);
  const idx = path.join(dir, 'index.json');
  const before = fs.readFileSync(idx, 'utf8');
  const r = binIndexReadsFailEPERM(idx, () => sweepFatBin(proj, { now: old + HORIZON_MS.fat + 86400000 }));
  assert.strictEqual(r.destroyed, 0, 'nothing is destroyed on an index it could not read: ' + JSON.stringify(r));
  assert.strictEqual(fs.readFileSync(idx, 'utf8'), before, 'the index is byte for byte unchanged');
  assert.ok(fs.existsSync(path.join(dir, id)), 'the item stands');
});

// ORDER 1132 (the fifth site of the F-1106-1 class): a bin item whose removal THREW is destroyed only when a metadata read
// says the item is gone (ENOENT). existsSync answering "not there" on a failed access check is no verdict.
test('F-1106-1 fifth site: a bin item whose removal threw, still standing, is NOT certified destroyed (existsSync false is no verdict)', () => {
  const proj = sandbox();
  const origRm = fs.rmSync; const origEx = fs.existsSync;
  try {
    const now = Date.now();
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'old cut', original: 'notes/old.md', now: now - (HORIZON_MS.fat + 86400000) });
    let rmThrew = false;
    fs.rmSync = (p, ...rest) => {
      if (path.basename(String(p)) === id) { rmThrew = true; const e = new Error('EIO: injected removal failure'); e.code = 'EIO'; throw e; }
      return origRm.call(fs, p, ...rest);
    };
    fs.existsSync = (p) => (rmThrew && path.basename(String(p)) === id ? false : origEx.call(fs, p));
    let r;
    try { r = sweepFatBin(proj, { now }); } finally { fs.rmSync = origRm; fs.existsSync = origEx; }
    assert.ok(rmThrew, 'the removal was attempted');
    assert.strictEqual(r.destroyed, 0, 'a removal that failed with the item still standing destroys nothing');
    assert.ok(!readDeathLog(proj, FAT_BIN_NAME).includes(id), 'no death certificate names the id');
    assert.strictEqual(listBin(proj, FAT_BIN_NAME).length, 1, 'the row stays in the index for the next pass');
    assert.notStrictEqual(binText(proj, FAT_BIN_NAME, id), null, 'the item still stands');
  } finally { fs.rmSync = origRm; fs.existsSync = origEx; clean(proj); }
});

test('F-1106-1 fifth site: a removal that threw and a metadata read that fails with EACCES do NOT destroy the item', () => {
  const proj = sandbox();
  const origRm = fs.rmSync; const origLs = fs.lstatSync;
  try {
    const now = Date.now();
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'old cut', original: 'notes/old.md', now: now - (HORIZON_MS.fat + 86400000) });
    let rmThrew = false;
    fs.rmSync = (p, ...rest) => {
      if (path.basename(String(p)) === id) { rmThrew = true; const e = new Error('EIO: injected removal failure'); e.code = 'EIO'; throw e; }
      return origRm.call(fs, p, ...rest);
    };
    fs.lstatSync = (p, ...rest) => {
      if (rmThrew && path.basename(String(p)) === id) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; }
      return origLs.call(fs, p, ...rest);
    };
    let r;
    try { r = sweepFatBin(proj, { now }); } finally { fs.rmSync = origRm; fs.lstatSync = origLs; }
    assert.ok(rmThrew, 'the removal was attempted');
    assert.strictEqual(r.destroyed, 0, 'a metadata read that is not ENOENT is not a proof of death');
    assert.ok(!readDeathLog(proj, FAT_BIN_NAME).includes(id), 'no death certificate names the id');
    assert.strictEqual(listBin(proj, FAT_BIN_NAME).length, 1, 'the row stays in the index');
  } finally { fs.rmSync = origRm; fs.lstatSync = origLs; clean(proj); }
});

test('F-1106-1 fifth site control: a removal that threw AFTER the item was really gone is destroyed (lstat says ENOENT)', () => {
  const proj = sandbox();
  const origRm = fs.rmSync;
  try {
    const now = Date.now();
    const id = recordBinItem(proj, FAT_BIN_NAME, { content: 'old cut', original: 'notes/old.md', now: now - (HORIZON_MS.fat + 86400000) });
    fs.rmSync = (p, ...rest) => {
      if (path.basename(String(p)) === id) { origRm.call(fs, p, ...rest); const e = new Error('EIO: injected after the unlink'); e.code = 'EIO'; throw e; }
      return origRm.call(fs, p, ...rest);
    };
    let r;
    try { r = sweepFatBin(proj, { now }); } finally { fs.rmSync = origRm; }
    assert.deepStrictEqual(r, { destroyed: 1, kept: 0 }, 'a file that is gone is a death, whatever the throw said');
    assert.ok(readDeathLog(proj, FAT_BIN_NAME).includes(id), 'the death certificate names the id');
    assert.strictEqual(binText(proj, FAT_BIN_NAME, id), null, 'the item is gone');
  } finally { fs.rmSync = origRm; clean(proj); }
});
