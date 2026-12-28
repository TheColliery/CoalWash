// CW-157, the carried-line contract as tests (order 1222 table, extended by order 1224). One named test per cell of section 5 of
// scratchpad/49w8/contract.md. Counted, not collected (section 1): a file RECEIVES a line as many times as its final text holds it
// more than its own pre-run text did; a giver CARRIES a line out as many times as its snapshot holds it more than what the run
// wrote there holds it. The invariant (a): the carried copies are received by live files or named in the report. (b): the report is
// true. (c): a clean control ends rolledBack: true with nothing named.
// Cells built, order 1222 and 1224: A4g W0 (control), A4g W1 created (MOVEMID), A4g W1 existing (MOVEEXISTMID), A4g W2 on a create
// (MOVEMIDG), A2 W1 on a create (the step's own fence), A2 W1 on the giver in flight (INFLIGHT: the reason), A5 W0 (control), A5 W1
// trailing blanks trimmed (MOVETRIM), A5 W1 duplicate line (DUPMOVE), A5 W1 common line (COMMONC).
// Cells built, order 1225 (the written step): the kept journal's snapshotOnly field, the preflight sentence, the replay refusal and
// the partial result, gauge --json through recoverDangling, and the note builder.
// Cells built, order 1229: R2 W1 RTMIDS (RE-TIER stopped after its index write, the index saved and the overflow file removed by
// another program: every demoted line named), and the generated matrix: rows A3, A4g, A4r, A5 by columns W0, W1, W2, W3, W4, W6, each with a
// created and an existing receiver (48 cells). Each matrix cell asserts (a) after the rollback and after the replay where the journal
// is kept, (b) a named target is never reported as created by this run when it was an existing receiver, and (c) the W0 column is clean.
// Cells built, order 1232 (CW-157 fixback of lane INSPECT 1228): the keep-all naming (F-1228-1: a carrier whose snapshot cannot be read does not
// stop the naming of a readable carrier); the stopped run's error carries the copy-out step (F-1228-2); the replay does not call a path another
// program made "this run created it" (F-1228-3); an unlanded step carries nothing out (F-1228-4); the unreadable carriers W5s (a giver's snapshot
// copy cannot be read) and W5f (a giver's final text is a folder) in every matrix row, and a giver with no receiver whose final text is a folder
// (the M11 kill); the M5 kill (a kept receiver holds the carried line, and the rollback does not also name it). The matrix now has 64 cells
// (rows A3, A4g, A4r, A5 by W0, W1, W2, W3, W4, W6, W5s, W5f, each with a created and an existing receiver).
// Oracle corrections, each the contract sentence it follows: a restored giver counts as holding its line (section 2, 1229); the upper bound
// counts the gain, not the run's own write (section 1, 1229 and 1232); the receiver-first giver is written by nothing, so it carries nothing
// (section 1, "what the run WROTE there", 1232); an unreadable carrier is named as unreadable, not line by line (section 2, 1232).
// ORDER 1234 (the second bounce of 1233, F-1233-1 to F-1233-4): cells added for F-1233-2 (the LOCK shape: the kept journal persists its
// unreadable carriers and the stopped report and the replay name them with the copy-out step) and F-1233-4 (the replay's created-path note).
// F-1233-1 scopes the oracle's unreadable-carrier waiver to the copies whose giver is the unreadable carrier (a.md).
// NOT BUILT (named in the return): A1 (no fence stands before a step's guard: not a finding, 1233 item 10); R1 (no RE-TIER write yet, so
// nothing is carried: trivial); R3 (F-1233-3: RE-TIER's rollbackFromSnapshot names nothing for a carried line held only by its snapshot, at
// the R3 stop with a created overflow file another program deleted. The line survives in the store.old bin. Not built this order: the naming
// pass in RE-TIER and its cell were out of this order's clock, so R3 stays red-owed, and the head rules on it).
// BOOKED GAP, asserted nowhere: the replay of a kept journal whose giver snapshot is unreadable names no carrier (W5s): the replay is out-of-root
// and says nothing about the snapshot. Returned to the head as a pending decision.
import * as applyLib from './apply.mjs';
import * as cliLib from './cli.mjs';
import * as classLib from './class-b.mjs';
import * as retierLib from './retier.mjs';
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gitEnv } from './git-env.mjs';

const SAVE = 'THE USER SAVED THIS LINE MID-RUN';
const MOVED = 'MOVED-LINE-L';

function fixture(t) {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-carried-table-'));
  t.after(() => fs.rmSync(fx, { recursive: true, force: true }));
  const proj = path.join(fx, 'proj');
  const home = path.join(fx, 'home');
  fs.mkdirSync(proj);
  fs.mkdirSync(home);
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'init', '-q', proj], { env: gitEnv(), timeout: 20000, windowsHide: true });
  const store = path.join(proj, 'memory');
  fs.mkdirSync(store);
  return { proj, home, store, f: (n) => path.join(store, n) };
}

// CW-161 E1 round (ORDER 1293, findings #2 and #3): a cell that needs a link or a deny ACE decides whether it can run by TRYING that operation
// on its own fixture volume, never by the platform name. The probe makes the same kind of link or the same deny the cell makes, before the
// fault is installed. A probe that fails skips the cell by name with its cause; one that works lets the cell run. An assertion is never caught.
function probeLink(t, dir, kind) {
  const target = path.join(dir, `link-probe-target-${kind}`);
  const link = path.join(dir, `link-probe-${kind}`);
  let why = null;
  try {
    if (kind === 'hard') { fs.writeFileSync(target, 'probe\n'); fs.linkSync(target, link); }
    else if (kind === 'junction') { fs.mkdirSync(target); fs.symlinkSync(target, link, 'junction'); }
    else { fs.writeFileSync(target, 'probe\n'); fs.symlinkSync(target, link, 'file'); }
  } catch (e) {
    why = `this volume cannot make a ${kind} link here (${e.code ?? e.message})`;
  } finally {
    fs.rmSync(link, { force: true });
    fs.rmSync(target, { recursive: true, force: true });
  }
  if (why) { t.skip(why); return false; }
  return true;
}
function probeDeny(t, dir) {
  const probe = path.join(dir, 'deny-probe.txt');
  fs.writeFileSync(probe, 'probe\n');
  let why = null;
  try {
    execFileSync('icacls', [probe, '/deny', `${os.userInfo().username}:(R)`], { windowsHide: true });
    try { fs.readFileSync(probe); why = 'a read of the denied probe was not refused on this volume'; }
    catch (e) { if (e.code !== 'EPERM' && e.code !== 'EACCES') why = `a read of the denied probe failed with ${e.code}, not a refusal`; }
  } catch (e) {
    why = `icacls cannot make a deny ACE on this volume (${e.code ?? `exit ${e.status}`}); the deny is Windows only`;
  } finally {
    try { execFileSync('icacls', [probe, '/reset'], { windowsHide: true }); } catch { /* a probe whose deny never landed has nothing to reset */ }
    fs.rmSync(probe, { force: true });
  }
  if (why) { t.skip(why); return false; }
  return true;
}
// The probe a fault needs: a deny ACE, or the link kind the fault installs (a link out is a file link on POSIX, a junction on Windows).
function capable(t, dir, fault) {
  if (fault === 'deny') return probeDeny(t, dir);
  if (fault === 'file-link-inside') return probeLink(t, dir, 'file');
  if (fault === 'hard-link' || fault === 'hard-link-inside') return probeLink(t, dir, 'hard');
  if (fault === 'link-out' && process.platform !== 'win32') return probeLink(t, dir, 'file');
  return probeLink(t, dir, 'junction');
}

// A line as the contract compares it: trailing CR and blanks removed, blank lines not counted.
const normLines = (text) => String(text ?? '').split(/\r?\n/).map((l) => l.replace(/[ \t\r]+$/, '')).filter((l) => l.trim() !== '');
const copies = (text, needle) => normLines(text).filter((l) => l === needle).length;

// Seeds the store: pre = { name: text } for the files that exist before the run.
function seed(s, pre) {
  for (const [n, text] of Object.entries(pre)) fs.writeFileSync(s.f(n), text);
  return pre;
}

// ORDER 1250: a line is NAMED on a text surface (a replay's report, a stopped run's error) when the surface carries the line itself, or the
// giver's snapshot (a path under a snap- folder) with the line's number there, AND the copy-out step. The wording is the fix's to choose; the
// facts the user needs are not. `pre` is the giver's pre-run text.
function surfaceNames(surface, { needle, pre }) {
  const text = String(surface ?? '');
  const lineNo = String(pre['a.md']).split(/\r?\n/).indexOf(needle) + 1;
  const names = text.includes(needle) || (lineNo > 0 && /snap-/.test(text) && new RegExp(`line ${lineNo}\\b`).test(text));
  return names && /copy/i.test(text);
}

// (a) and (b): the carried copies of needle (a.md's pre text less what the run wrote there) are received live or named.
function assertInvariant(t, r, s, { needle, pre, postA, unreadableGiver = false, surface = '' }) {
  const carried = Math.max(0, copies(pre['a.md'], needle) - copies(postA, needle));
  let received = 0;
  for (const n of fs.readdirSync(s.store)) {
    if (fs.statSync(s.f(n)).isDirectory()) continue; // ORDER 1232, W5: a target replaced by a folder holds no readable line
    received += Math.max(0, copies(fs.readFileSync(s.f(n), 'utf8'), needle) - copies(pre[n] ?? '', needle));
  }
  // Section 1 counts a gain over the file's own snapshot. Section 2 also counts a file the rollback put back to its snapshot as holding
  // its lines again: that is the lower bound's count (a copy is not lost). The upper bound uses the section 1 count only.
  const received1 = received;
  if (fs.existsSync(s.f('a.md')) && fs.statSync(s.f('a.md')).isFile() && fs.readFileSync(s.f('a.md'), 'utf8') === pre['a.md']) received += copies(pre['a.md'], needle);
  const named = (r.snapshotOnly ?? []).filter((x) => x.text === needle).length;
  // ORDER 1232 (contract section 2, F-1228-1): a carrier whose snapshot cannot be read is named as unreadable, not line by line, so its lines are
  // answered by that named carrier.
  // ORDER 1233, F-1233-1: the waiver covers only the copies whose GIVER (a.md, every cell here) is the unreadable carrier. An unreadable carrier
  // of another target (keep-all, b.md) leaves a readable giver's carried copies under the lower bound, so they must be received or named.
  // ORDER 1250, C7 (contract section 6): the waiver is taken from the CELL, never from the result's own reason text. The fixture knows it made
  // the giver's snapshot copy unreadable (`unreadableGiver`); a result whose reason merely says "snapshot cannot be read" waives nothing, so a
  // defect that writes those words cannot grant itself a pass. The cell's claim is still checked: the result must NAME the giver (a left file
  // for a.md), so a carried copy is answered by a named carrier, never by silence.
  const giverNamedAsLeft = (r.leftFiles ?? []).some((f) => /a\.md$/.test(f.path ?? ''));
  const namedBySurface = surfaceNames(surface, { needle, pre }) ? 1 : 0; // lower bound only: the upper bound counts the report's own entries
  assert.ok(received + Math.max(named, namedBySurface) >= carried || (unreadableGiver && giverNamedAsLeft), `${carried} carried copy(ies) of ${JSON.stringify(needle)}: ${received} received live, ${named} named`);
  // The report is true (section 1): a copy a live file received is never also named, so the two counts never exceed the carried ones together.
  // ORDER 1232 (oracle correction, contract section 1): a copy a receiver gains from the run's own write is a gain, not a carry, so only as many
  // received copies as there were carried copies can be the carried line a live file holds.
  const receivedCarried = Math.min(received1, carried);
  assert.ok(receivedCarried + named <= carried, `${received1} received live and ${named} named: a line a live file received is named as lost`);
  if (received < carried) assert.notStrictEqual(r.rolledBack, true, 'a run that names a carried line held only in the snapshot is not rolledBack: true');
}

// (c): the clean control ends rolledBack, nothing named, nothing left.
function assertClean(r) {
  assert.strictEqual(r.rolledBack, true, 'the W0 column ends rolledBack: true');
  assert.deepStrictEqual(r.leftFiles ?? [], [], 'nothing left');
}

// Stop at the first fence whose label matches; `write` runs first (the other program's write at that stop).
function stopAt(labelRe, write) {
  let hit = false;
  return (w) => {
    if (hit || !labelRe.test(w)) return;
    hit = true;
    if (write) write();
    throw new Error('LAB ABORT (carried-table cell)');
  };
}

function runCell(s, actions, onFence) {
  applyLib.__testHooks.onFence = onFence;
  try {
    return applyLib.applyPlan({ origin: 'wizard-cut', projectRoot: s.proj, roots: [s.store], actions, sessionId: 'carried-table' }, { projectRoot: s.proj, home: s.home });
  } finally {
    applyLib.__testHooks.onFence = null;
  }
}

// The move shape: a.md loses MOVED; the receiver n.md is created, or already exists.
function moveCell(s, { receiverExisting }) {
  const pre = seed(s, { 'a.md': `a head\n${MOVED}\n`, ...(receiverExisting ? { 'n.md': 'n original\n' } : {}) });
  const acts = [{ type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: pre['a.md'] }];
  if (receiverExisting) acts.push({ type: 'rewrite', path: s.f('n.md'), content: `n original\n${MOVED}\n`, expectedOrig: 'n original\n' });
  else acts.push({ type: 'create', path: s.f('n.md'), content: `${MOVED}\n` });
  return { pre, acts, postA: 'a head\n' };
}

test('carried A4g W0 move into a created receiver: the clean control ends rolledBack, nothing named', (t) => {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: false });
  const r = runCell(s, c.acts, stopAt(/^the journal record of step 1 of 2/, null));
  assertClean(r);
});

test('carried A4g W1 move into a created receiver (MOVEMID): the carried copy is live or named', (t) => {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: false });
  const r = runCell(s, c.acts, stopAt(/^the journal record of step 1 of 2/, () => fs.appendFileSync(s.f('a.md'), SAVE + '\n')));
  assertInvariant(t, r, s, { needle: MOVED, pre: c.pre, postA: c.postA });
});

test('carried A4g W1 move into an existing receiver (MOVEEXISTMID): the carried copy is live or named', (t) => {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: true });
  const r = runCell(s, c.acts, stopAt(/^the journal record of step 1 of 2/, () => fs.appendFileSync(s.f('a.md'), SAVE + '\n')));
  assertInvariant(t, r, s, { needle: MOVED, pre: c.pre, postA: c.postA });
});

test('carried A4g W2 move, another program creates the receiver path first (MOVEMIDG): the carried copy is named, and no file is named as created by this run', (t) => {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: false });
  const r = runCell(s, c.acts, stopAt(/^the journal record of step 1 of 2/, () => {
    fs.appendFileSync(s.f('a.md'), SAVE + '\n');
    fs.writeFileSync(s.f('n.md'), 'OTHER PROGRAM TEXT\n');
  }));
  assertInvariant(t, r, s, { needle: MOVED, pre: c.pre, postA: c.postA });
  const claims = JSON.stringify([r.leftFiles ?? [], r.snapshotOnly ?? []]);
  assert.ok(!/this run created it/.test(claims), 'a file another program made is not named as created by this run');
});

test('carried A2 W1 move, stop before the created receiver is written: the carried copy is live or named', (t) => {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: false });
  const r = runCell(s, c.acts, stopAt(/^step 2 of 2 \(create /, () => fs.appendFileSync(s.f('a.md'), SAVE + '\n')));
  assertInvariant(t, r, s, { needle: MOVED, pre: c.pre, postA: c.postA });
});

test('carried A2 W1 INFLIGHT: the giver saved between its guard and its write is named with the other-program reason, never "after this run wrote it"', (t) => {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: false });
  const r = runCell(s, c.acts, stopAt(/^step 1 of 2 \(rewrite /, () => fs.appendFileSync(s.f('a.md'), SAVE + '\n')));
  const a = (r.leftFiles ?? []).find((x) => /a\.md$/.test(x.path));
  assert.ok(a, 'a.md is left as it stands');
  assert.strictEqual(a.reason, "it was changed by another program before this run's write landed", 'the reason says the run never wrote it');
});

test('carried A5 W0 trailing-blank line moved as its trimmed form: the clean control ends rolledBack', (t) => {
  const s = fixture(t);
  seed(s, { 'a.md': 'a head\nLA   \n' });
  const acts = [{ type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: 'a head\nLA   \n' }, { type: 'create', path: s.f('n.md'), content: 'LA\n' }];
  const r = runCell(s, acts, stopAt(/^the journal record of step 2 of 2/, null));
  assertClean(r);
});

test('carried A5 W1 line moved with trailing blanks trimmed (MOVETRIM): the carried copy is live or named', (t) => {
  const s = fixture(t);
  const pre = seed(s, { 'a.md': 'a head\nLA   \n' });
  const acts = [{ type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: pre['a.md'] }, { type: 'create', path: s.f('n.md'), content: 'LA\n' }];
  const r = runCell(s, acts, stopAt(/^the journal record of step 2 of 2/, () => fs.appendFileSync(s.f('a.md'), SAVE + '\n')));
  assertInvariant(t, r, s, { needle: 'LA', pre, postA: 'a head\n' });
});

test('carried A5 W1 duplicate line, one copy moved (DUPMOVE): the carried copy is received by the created receiver, or named', (t) => {
  const s = fixture(t);
  const pre = seed(s, { 'a.md': 'X\nkeep\nX\n' });
  const acts = [{ type: 'rewrite', path: s.f('a.md'), content: 'X\nkeep\n', expectedOrig: pre['a.md'] }, { type: 'create', path: s.f('n.md'), content: 'X\n' }];
  const r = runCell(s, acts, stopAt(/^the journal record of step 2 of 2/, () => fs.appendFileSync(s.f('a.md'), SAVE + '\n')));
  assertInvariant(t, r, s, { needle: 'X', pre, postA: 'X\nkeep\n' });
});

test('carried A5 W1 common line (COMMONC): the giver\'s carried copy is named and the receiver that already held its own copy is not kept', (t) => {
  const s = fixture(t);
  const pre = seed(s, { 'a.md': `see above\n${MOVED}\n`, 'b.md': 'b one\nsee above\n' });
  const acts = [
    { type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: pre['a.md'] },
    { type: 'rewrite', path: s.f('b.md'), content: 'b two\nsee above\n', expectedOrig: pre['b.md'] },
  ];
  const r = runCell(s, acts, stopAt(/^the journal record of step 2 of 2/, () => fs.appendFileSync(s.f('a.md'), SAVE + '\n')));
  assertInvariant(t, r, s, { needle: 'see above', pre, postA: 'a head\n' });
  const keptB = (r.leftFiles ?? []).find((x) => /b\.md$/.test(x.path) && /^kept as this run wrote it/.test(x.reason));
  assert.strictEqual(keptB, undefined, 'b.md holds its own copy of the common line, so it is not kept for lines this run took out of a.md');
});

// ORDER 1225, item 2 (the written step, contract section 2): the kept journal carries the lines only its snapshot holds, and each
// surface that reports a kept journal prints the step to copy them out. Tests first: each fails until the field and the sentence exist.
const JOURNAL = (s) => path.join(s.proj, '.claude', 'coalwash', 'journal.json');
const STEP = 'copy these lines out of the snapshot before you remove the journal';

function keptMoveCell(t) {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: false });
  const r = runCell(s, c.acts, stopAt(/^the journal record of step 1 of 2/, () => fs.appendFileSync(s.f('a.md'), SAVE + '\n')));
  return { s, c, r };
}

test('the kept journal carries the lines only its snapshot holds (snapshotOnly), with the path, the snapshot and the line', (t) => {
  const { s, r } = keptMoveCell(t);
  assert.strictEqual(r.rolledBack, 'partial', 'the run names a line, so it is not rolledBack: true');
  const j = JSON.parse(fs.readFileSync(JOURNAL(s), 'utf8'));
  assert.ok(Array.isArray(j.snapshotOnly), 'the journal has a snapshotOnly list');
  assert.deepStrictEqual(j.snapshotOnly, r.snapshotOnly);
  assert.strictEqual(j.snapshotOnly[0].text, MOVED);
});

test('a new run refused by the kept journal says which lines to copy out of the snapshot, with their path and line', (t) => {
  const { s } = keptMoveCell(t);
  const r2 = applyLib.applyPlan({ origin: 'wizard-cut', projectRoot: s.proj, roots: [s.store], actions: [{ type: 'create', path: s.f('z.md'), content: 'z\n' }], sessionId: 'carried-table-2' }, { projectRoot: s.proj, home: s.home });
  assert.strictEqual(r2.refusedDanglingJournal, true);
  assert.ok(r2.error.includes(STEP), r2.error);
  assert.ok(r2.error.includes('line 2'), r2.error);
});

test('a replay refused over a changed target says which lines to copy out, and recover --json carries the same sentence', (t) => {
  const { s } = keptMoveCell(t);
  fs.appendFileSync(s.f('a.md'), 'EDITED AFTER THE KEEP\n');
  const rec = applyLib.recoverDangling(s.proj, { home: s.home });
  assert.ok(rec.error && rec.error.includes(STEP), rec.error);
  const g = cliLib.recover({ cwd: s.proj, home: s.home });
  assert.ok(JSON.stringify(g).includes(STEP), 'recover --json reports the same step');
});

test('the note builder prints nothing for no lines and ignores a malformed entry from an untrusted journal', () => {
  assert.strictEqual(applyLib.snapshotOnlyNote(undefined), '');
  assert.strictEqual(applyLib.snapshotOnlyNote([{ path: 1 }, null, { path: 'p', snapshot: 's', line: 'x', text: 't' }]), '');
});

// ORDER 1229 (B1, B2): RTMIDS and the matrix. Generated: rows A3, A4g, A4r, A5 by columns W0, W1, W2, W3, W4, W6, each with a created
// and an existing receiver. NOT BUILT (named in the header): A1 (no fence stands before a step's guard), R1 (no write yet), R3 (F-1233-3, see the header),
// and column W5 (an ACL deny is not built here, for time). Each cell asserts (a) the invariant after the rollback and after the replay
// where the journal is kept, (b) the report is true, and (c) the W0 column ends clean.

const RE_TIER_OPTS = (home, proj) => ({ projectRoot: proj, home, retier: { targetTokens: 500, armPct: 20, disarmPct: 10, headroomPct: 10 }, estate: { compressAfterDays: 14, purgeAfterDays: 180, deleteCold: false, archiveDir: path.join(home, 'archive'), indexEnabled: true }, now: Date.now() });

// B1, RTMIDS (R2 W1): RE-TIER stops after its index write, and another program saves the index and removes the overflow file. The
// demoted index lines are carried out of MEMORY.md and no live file holds them: each must be NAMED. Red on 81d5f92 (no name).
// ORDER 1250: the RE-TIER fixture of RTMIDS, shared with the post-commit cells (C5, C6): a memory index of 24 demotable lines, a referenced
// topic and two topics. Returns the memory folder, the index path, its pre-run text and the lines the envelope demotes.
function retierFixture(t) {
  const s = fixture(t);
  const mem = path.join(s.home, '.claude', 'projects', classLib.ccProjectSlug(s.proj), 'memory');
  fs.mkdirSync(mem, { recursive: true });
  const idx = ['# Memory index', '', '- [Alpha topic](alpha-topic.md) — the referenced pointer [[flock-law]] v9.9.9'];
  for (let i = 0; i < 24; i++) idx.push(`- [[uniq-${i}]] bullet ${i} — a long index line carrying enough prose to be worth demoting when the envelope arms [[flock-law]] v9.9.9 key-${i}`);
  const memPath = path.join(mem, 'MEMORY.md');
  const preIndexText = idx.join('\n') + '\n';
  fs.writeFileSync(memPath, preIndexText);
  fs.writeFileSync(path.join(mem, 'alpha-topic.md'), 'ALPHA referenced by the index.\n');
  let a = '# topicA\n\n'; for (let i = 0; i < 20; i++) a += `- [[a${i}]] co-anchor\n- [[a${i}]] again\n`; a += '- [[split anchor]] here\n- [[split anchor]] again\n';
  let b = '# topicB\n\n'; for (let i = 0; i < 20; i++) b += `- [[b${i}]] co-anchor\n- [[b${i}]] again\n`; b += '- [[split anchor]] once\n';
  fs.writeFileSync(path.join(mem, 'topic-a.md'), a); fs.writeFileSync(path.join(mem, 'topic-b.md'), b);
  return { s, mem, memPath, preIndexText, preIndexLines: idx.filter((l) => /uniq-/.test(l)) };
}

// RE-TIER writes its overflow file first, so a demoted line stands in no live file only once the index is written AND another program has
// removed the overflow file. The stop is at the index's own journal record.
const INDEX_RECORD = /^the journal record of step \d+ of \d+ \(rewrite .*MEMORY\.md\)/;
function removeOverflow(mem) {
  const overflow = path.join(mem, retierLib.OVERFLOW_BASENAME);
  assert.ok(fs.existsSync(overflow), 'the fixture: the overflow file stands when the index is written');
  fs.rmSync(overflow);
}

test('carried R2 W1 RTMIDS: RE-TIER stopped after its index write, the index saved and the overflow file removed by another program: every demoted line is named', (t) => {
  const { s, mem, memPath, preIndexLines } = retierFixture(t);
  applyLib.__testHooks.onFence = (w) => {
    if (INDEX_RECORD.test(w)) { fs.appendFileSync(memPath, '\n' + SAVE + '\n'); removeOverflow(mem); throw new Error('LAB ABORT (RTMIDS) after the index write'); }
  };
  let r;
  try { r = retierLib.runRetier(RE_TIER_OPTS(s.home, s.proj)); } finally { applyLib.__testHooks.onFence = null; }
  assert.strictEqual(r.rolledBack, 'partial', 'the run names a demoted line, so it is not rolledBack: true');
  const liveText = fs.readdirSync(mem).map((n) => fs.readFileSync(path.join(mem, n), 'utf8')).join('\n');
  const demoted = preIndexLines.filter((l) => !liveText.split('\n').includes(l));
  assert.ok(demoted.length > 0, 'the fixture demotes some index lines');
  const named = (r.snapshotOnly ?? []).map((x) => x.text);
  assert.deepStrictEqual([...named].sort(), [...demoted].sort(), 'every demoted line is named, and only those');
});

// The matrix: a plan with one line carried out of a giver into a receiver. Rows give the stop; columns give what another program did.
const MATRIX_ROWS = [
  { row: 'A3', shape: 'giverFirst', label: /^the journal record of step 1 of 2/ },
  { row: 'A4g', shape: 'giverFirst', label: /^step 2 of 2 \(/ },
  { row: 'A4r', shape: 'receiverFirst', label: /^step 2 of 2 \(/ },
  { row: 'A5', shape: 'giverFirst', label: /^the journal record of step 2 of 2/ },
];
const MATRIX_COLS = {
  W0: null,
  W1: (s) => fs.appendFileSync(s.f('a.md'), SAVE + '\n'),
  W2: (s, recv) => (recv === 'existing' ? fs.appendFileSync(s.f('n.md'), SAVE + '\n') : fs.writeFileSync(s.f('n.md'), SAVE + '\n')),
  W3: (s) => fs.rmSync(s.f('a.md'), { force: true }),
  W4: (s) => fs.rmSync(s.f('n.md'), { force: true }),
  W6: (s) => fs.writeFileSync(s.f('a.md'), 'a head\n'),
  // ORDER 1232, W5: an unreadable carrier. W5s: the giver's snapshot copy cannot be read (the run's own copy is removed); W5f: the
  // giver's final text cannot be read (a folder stands where the file was). Both are portable: a folder and a removed copy, no ACL.
  W5s: (s) => { for (const p of walkFiles(path.join(s.proj, '.claude', 'coalwash'))) if (/snap-/.test(p) && fs.readFileSync(p, 'utf8') === `a head\n${MOVED}\n`) fs.rmSync(p); },
  W5f: (s) => { fs.rmSync(s.f('a.md')); fs.mkdirSync(s.f('a.md')); },
};

function matrixCell(t, { row, shape, label }, recv, col) {
  const s = fixture(t);
  // ORDER 1232 (oracle correction, contract section 1: "what the run WROTE there"): a giver that is written second is stopped before its
  // write, so it wrote nothing and carries nothing out; the copy stays live in its own file. Only a giver written first lands its post.
  const giverLanded = shape !== 'receiverFirst';
  const pre = seed(s, { 'a.md': `a head\n${MOVED}\n`, ...(recv === 'existing' ? { 'n.md': 'n original\n' } : {}) });
  const giverAct = { type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: pre['a.md'] };
  const recvAct = recv === 'existing'
    ? { type: 'rewrite', path: s.f('n.md'), content: `n original\n${MOVED}\n`, expectedOrig: 'n original\n' }
    : { type: 'create', path: s.f('n.md'), content: `${MOVED}\n` };
  const acts = shape === 'giverFirst' ? [giverAct, recvAct] : [recvAct, giverAct];
  const write = MATRIX_COLS[col] ? () => MATRIX_COLS[col](s, recv) : null;
  const r = runCell(s, acts, stopAt(label, write));
  // (a) after the rollback. ORDER 1250, C7: the W5s waiver comes from this cell (it removed the giver's snapshot copy), not from the result.
  assertInvariant(t, r, s, { needle: MOVED, pre, postA: giverLanded ? 'a head\n' : pre['a.md'], unreadableGiver: col === 'W5s' });
  // (b) the report is true: a named target is never reported as one this run created, when it was an existing receiver
  if (recv === 'existing') for (const f of r.leftFiles ?? []) assert.ok(!/this run created it/.test(f.reason ?? ''), `${f.path}: ${f.reason}`);
  // (c) the W0 column ends clean
  if (col === 'W0') assertClean(r);
  // (a) again after the replay, wherever a journal stood before it. ORDER 1250: C1 removes the old `col !== 'W5s'` skip (the one column that
  // held #16 was switched off here), and C7 runs the invariant also when the replay REMOVED the journal (the live files alone answer then).
  // There is no waiver after the replay: a carried copy is in a live file, or named in the journal or in the replay's own report.
  if (fs.existsSync(JOURNAL(s))) {
    const rec = applyLib.recoverDangling(s.proj, { home: s.home });
    const j = fs.existsSync(JOURNAL(s)) ? JSON.parse(fs.readFileSync(JOURNAL(s), 'utf8')) : null;
    assertInvariant(t, { snapshotOnly: j?.snapshotOnly ?? [] }, s, { needle: MOVED, pre, postA: giverLanded ? 'a head\n' : pre['a.md'], surface: JSON.stringify(rec) });
    // C1: a missing copy is not "out-of-root" (the replay's cause text for it was false: nothing here is outside the root).
    if (col === 'W5s' && row !== 'A4r') assert.ok(!/out-of-root/.test(rec.error ?? ''), `the replay calls a missing snapshot copy out-of-root: ${rec.error}`);
  }
}

for (const m of MATRIX_ROWS) {
  for (const recv of ['created', 'existing']) {
    for (const col of Object.keys(MATRIX_COLS)) {
      test(`carried ${m.row} ${col} ${recv} receiver: the carried line is live or named, and the report is true`, (t) => matrixCell(t, m, recv, col));
    }
  }
}

// ORDER 1232, F-1228-1 (item 1): keep-all. One carrier's snapshot cannot be read beside a readable giver whose carried line another
// program's save left in no live file: the readable giver's carried line is named (contract section 2: every carried copy is received
// or named, at every point). Red on HEAD: the keep-all path skips the naming step for every carrier.
function walkFiles(d, out = []) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walkFiles(p, out); else out.push(p); } return out; }
test('carried keep-all F-1228-1: a carrier whose snapshot cannot be read does not stop the naming of a readable giver\'s carried line', (t) => {
  const s = fixture(t);
  const pre = seed(s, { 'a.md': `a head\n${MOVED}\n`, 'b.md': 'b one\n' });
  const acts = [
    { type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: pre['a.md'] },
    { type: 'rewrite', path: s.f('b.md'), content: 'b two\n', expectedOrig: 'b one\n' },
    { type: 'create', path: s.f('n.md'), content: `${MOVED}\n` },
  ];
  const cw = path.join(s.proj, '.claude', 'coalwash');
  const r = runCell(s, acts, stopAt(/^the journal record of step 2 of 3/, () => {
    fs.appendFileSync(s.f('a.md'), SAVE + '\n');
    fs.appendFileSync(s.f('b.md'), SAVE + '\n');
    for (const p of walkFiles(cw)) if (/snap-/.test(p) && fs.readFileSync(p, 'utf8') === 'b one\n') fs.rmSync(p);
  }));
  assert.strictEqual(r.rolledBack, 'partial', 'a named line is not rolledBack: true');
  assertInvariant(t, r, s, { needle: MOVED, pre, postA: 'a head\n' });
});

// ORDER 1232, F-1228-2 (item 2): the stopped run's own report says to copy the lines out when it names any (contract section 2).
test('carried F-1228-2: the stopped run\'s own error text carries the copy-out step when it names a line', (t) => {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: false });
  const r = runCell(s, c.acts, stopAt(/^the journal record of step 1 of 2/, () => fs.appendFileSync(s.f('a.md'), SAVE + '\n')));
  assert.ok(Array.isArray(r.snapshotOnly) && r.snapshotOnly.length > 0, 'the stopped report names the carried line');
  assert.ok(/copy these lines out of the snapshot/.test(r.error ?? ''), 'the stopped report\'s error says to copy the lines out');
});

// ORDER 1232, F-1228-3 (item 3): the replay never calls a created path whose text this run did not write "this run created it" (section 4).
test('carried F-1228-3 MOVEMIDG replay: the replay does not say this run created a file another program made', (t) => {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: false });
  runCell(s, c.acts, stopAt(/^the journal record of step 1 of 2/, () => {
    fs.appendFileSync(s.f('a.md'), SAVE + '\n');
    fs.writeFileSync(s.f('n.md'), 'OTHER PROGRAM TEXT\n');
  }));
  const rr = applyLib.recoverDangling(s.proj, { home: s.home });
  assert.ok(!/this run created it/.test(JSON.stringify(rr)), 'the replay does not name a file another program made as created by this run');
});

// ORDER 1232, F-1228-4 (item 4): a step whose write never landed carries nothing out, so none of its target's own live lines is named.
test('carried F-1228-4 INFLIGHT: a step whose write never landed names none of its own target\'s lines that a live file still holds', (t) => {
  const s = fixture(t);
  const pre = seed(s, { 'a.md': `a head\n${MOVED}\n`, 'b.md': 'b1\n' });
  const acts = [
    { type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: pre['a.md'] },
    { type: 'rewrite', path: s.f('b.md'), content: 'b2\n', expectedOrig: 'b1\n' },
  ];
  const r = runCell(s, acts, stopAt(/^step 2 of 2 \(rewrite /, () => fs.appendFileSync(s.f('b.md'), SAVE + '\n')));
  assert.ok(fs.readFileSync(s.f('b.md'), 'utf8').split(/\r?\n/).includes('b1'), 'b.md still holds its own b1 line');
  assert.ok(!(r.snapshotOnly ?? []).some((x) => x.text === 'b1'), 'the live b1 line is not named as held only in the snapshot');
});

// ORDER 1232, item 5 (the M5 kill, 1228's "nothing received"): a file the rollback keeps as the run wrote it holds the carried line, so the
// rollback must not also name that line as held only in the snapshot. A mutant that counts every line of a final text as received, not
// the gain over its pre-run text, names it and fails the upper bound.
test('carried M5 kill: a kept receiver that holds the carried line is not also named as held only in the snapshot', (t) => {
  const s = fixture(t);
  const pre = seed(s, { 'a.md': `a head\n${MOVED}\n` });
  const acts = [
    { type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: pre['a.md'] },
    { type: 'create', path: s.f('n.md'), content: `${MOVED}\n` },
  ];
  const r = runCell(s, acts, stopAt(/^the journal record of step 2 of 2/, () => fs.appendFileSync(s.f('a.md'), SAVE + '\n')));
  assert.ok(fs.readFileSync(s.f('n.md'), 'utf8').split(/\r?\n/).includes(MOVED), 'the kept receiver holds the carried line');
  assert.ok(!(r.snapshotOnly ?? []).some((x) => x.text === MOVED), 'the carried line is not named while a live file holds it');
  assertInvariant(t, r, s, { needle: MOVED, pre, postA: 'a head\n' });
});

// ORDER 1232, W5 (the M11 kill): a giver whose final text cannot be read, its carried line in no receiver at all: no live file holds the
// line, so the rollback names it. A mutant that counts an unreadable final text as receiving everything names nothing here.
test('carried W5f drop: a giver whose final text cannot be read, its carried line in no receiver: the line is named', (t) => {
  const s = fixture(t);
  const pre = seed(s, { 'a.md': `a head\n${MOVED}\n` });
  const acts = [{ type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: pre['a.md'] }];
  const r = runCell(s, acts, stopAt(/^the journal record of step 1 of 1/, () => { fs.rmSync(s.f('a.md')); fs.mkdirSync(s.f('a.md')); }));
  assert.strictEqual(r.rolledBack, 'partial', 'a named line is not rolledBack: true');
  assert.ok((r.snapshotOnly ?? []).some((x) => x.text === MOVED), 'the carried line is named: no live file holds it');
});

// ORDER 1234, F-1233-4 (item 3, contract section 4 second sentence): the replay names a created path whose create did not land, and that
// another program filled, as one this run may not have created (not as "this run created it"). Red on HEAD: no note at all.
test('carried F-1233-4 MOVEMIDG replay: a created path another program filled is named as one this run may not have created', (t) => {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: false });
  runCell(s, c.acts, stopAt(/^the journal record of step 1 of 2/, () => {
    fs.appendFileSync(s.f('a.md'), SAVE + '\n');
    fs.writeFileSync(s.f('n.md'), 'OTHER PROGRAM TEXT\n');
  }));
  const rr = applyLib.recoverDangling(s.proj, { home: s.home });
  assert.ok(/may not have created it/.test(JSON.stringify(rr)), `the replay names the file as one this run may not have created: ${JSON.stringify(rr)}`);
});

// ORDER 1234, F-1233-2 (item 2, the LOCK shape of w2.mjs): a giver's snapshot cannot be read at the rollback (a transient lock: it is a
// directory at the rollback's judge and is a file again before the replay), its carried line in no receiver. The kept journal persists the
// unreadable carrier, and the stopped report and the replay both say to copy its snapshot out before the journal is removed. Red on HEAD:
// neither surface carries that step, and the journal holds no unreadableCarriers. Its lines are unknown, so the step names the snapshot.
test('carried F-1233-2 LOCK: a snapshot unreadable at the rollback is named with its copy-out step on the stopped report and the replay', (t) => {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: false });
  const cw = path.join(s.proj, '.claude', 'coalwash');
  let copyPath = null;
  let stage = 0;
  const onFence = (w) => {
    if (stage === 0 && /^the journal record of step 1 of 2/.test(w)) {
      stage = 1;
      fs.appendFileSync(s.f('a.md'), SAVE + '\n');
      copyPath = walkFiles(cw).find((p) => /snap-/.test(p) && fs.readFileSync(p, 'utf8') === c.pre['a.md']);
      fs.renameSync(copyPath, copyPath + '.kept');
      fs.mkdirSync(copyPath); // the copy cannot be read as a file while the rollback judges it
      throw new Error('LAB ABORT (carried-table cell)');
    }
    if (stage === 1 && /^the rollback's journal record/.test(w)) {
      stage = 2;
      fs.rmSync(copyPath, { recursive: true, force: true });
      fs.renameSync(copyPath + '.kept', copyPath); // readable again by the replay (the lock is lifted)
    }
  };
  const r = runCell(s, c.acts, onFence);
  assert.ok(copyPath, 'the snapshot copy of a.md was found');
  assert.strictEqual(stage, 2, 'both stops were reached');
  assert.strictEqual(r.rolledBack, 'partial', 'a kept carrier is not rolledBack: true');
  const j = JSON.parse(fs.readFileSync(JOURNAL(s), 'utf8'));
  assert.ok(Array.isArray(j.unreadableCarriers) && j.unreadableCarriers.some((x) => /a\.md$/.test(x.path)), 'the kept journal persists the unreadable carrier');
  assert.ok(/before you remove the journal/.test(r.error ?? ''), `the stopped report says to copy the snapshot out: ${r.error}`);
  const rr = applyLib.recoverDangling(s.proj, { home: s.home });
  assert.ok(/before you remove the journal/.test(JSON.stringify(rr)), `the replay says the same: ${JSON.stringify(rr)}`);
});

// ORDER 1234, F1b (the kill of the keep-all counting mutant): a readable giver whose final text is its post (a restore candidate, not a seed)
// carries its line out beside an unreadable carrier of another target (keep-all). Its carried line is in no live file, so it is named.
// A keep-all that stops counting the other readable undos names nothing here.
test('carried keep-all F1b: a readable restore candidate beside an unreadable carrier still has its carried line named', (t) => {
  const s = fixture(t);
  const pre = seed(s, { 'a.md': `a head\n${MOVED}\n`, 'b.md': 'b one\n' });
  const acts = [
    { type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: pre['a.md'] },
    { type: 'rewrite', path: s.f('b.md'), content: 'b two\n', expectedOrig: 'b one\n' },
    { type: 'create', path: s.f('n.md'), content: `${MOVED}\n` },
  ];
  const cw = path.join(s.proj, '.claude', 'coalwash');
  const r = runCell(s, acts, stopAt(/^the journal record of step 2 of 3/, () => {
    for (const p of walkFiles(cw)) if (/snap-/.test(p) && fs.readFileSync(p, 'utf8') === 'b one\n') fs.rmSync(p);
  }));
  assert.strictEqual(r.rolledBack, 'partial', 'a named line is not rolledBack: true');
  assertInvariant(t, r, s, { needle: MOVED, pre, postA: 'a head\n' });
});

// =====================================================================================================================================
// ORDER 1250 (unit 1.23.1, step B): class 61, EXIT-PATH LINE CONSERVATION (contract section 6, the head's rulings R1 to R7). The table grows
// before any fix. Every cell states the behaviour the fix owes and is RED on fc8bfdb for the reason in its comment, except the controls
// (C2a, C7's oracle self-tests, C8-3 to C8-5) and C6, which asserts the named limit as the docs state it. No cell writes a journal by hand to
// imitate a death: a death is a CHILD process killed with SIGKILL at a fence (C4, C4b, C8).
// =====================================================================================================================================
const APPLY_URL = pathToFileURL(fileURLToPath(new URL('./apply.mjs', import.meta.url))).href;
const liveWith = (s, needle) => fs.readdirSync(s.store).filter((n) => fs.statSync(s.f(n)).isFile() && copies(fs.readFileSync(s.f(n), 'utf8'), needle) > 0);
const readStore = (s) => Object.fromEntries(fs.readdirSync(s.store).map((n) => [n, fs.statSync(s.f(n)).isFile() ? fs.readFileSync(s.f(n), 'utf8') : '<dir>']));
const giverCopy = (s, text) => walkFiles(path.join(s.proj, '.claude', 'coalwash')).find((p) => /snap-/.test(p) && fs.readFileSync(p, 'utf8') === text);
// The F-1233-2 LOCK model: the copy is renamed aside and a folder stands at its name, so it cannot be read; lifting puts it back.
const denyCopy = (p) => { fs.renameSync(p, p + '.aside'); fs.mkdirSync(p); };
const liftCopy = (p) => { fs.rmSync(p, { recursive: true, force: true }); fs.renameSync(p + '.aside', p); };

// A child process runs the plan and dies by SIGKILL at a fence: no catch, no finally, no rollback, no exit handler runs. `stopAt` (optional)
// first stops the run in-process at that fence, after the other program's save of the giver (`saveText` appended to `savePath`), so the
// child's own rollback then runs until `killAt` kills it. The parent never writes a journal: the bytes on disk are what the code left.
const CHILD_SOURCE = [
  "import fs from 'node:fs';",
  'const cfg = JSON.parse(process.argv[2]);',
  'const applyLib = await import(cfg.applyUrl);',
  'let stage = 0;',
  'applyLib.__testHooks.onFence = (w) => {',
  "  if (cfg.stopAt && stage === 0 && new RegExp(cfg.stopAt).test(w)) { stage = 1; if (cfg.saveText) fs.appendFileSync(cfg.savePath, cfg.saveText); throw new Error('LAB ABORT (child stop)'); }",
  '  if (new RegExp(cfg.killAt).test(w) && (!cfg.stopAt || stage === 1)) {',
  "    process.kill(process.pid, 'SIGKILL');",
  '    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000); // never run on past the kill',
  '  }',
  '};',
  "applyLib.applyPlan({ origin: 'wizard-cut', projectRoot: cfg.proj, roots: [cfg.store], actions: cfg.actions, sessionId: 'carried-table-child' }, { projectRoot: cfg.proj, home: cfg.home });",
  "process.stdout.write('CHILD-SURVIVED');",
].join('\n');

// A killed process leaves its lock file; the replay defers until that lock is stale (30 minutes by the code's own window). The wait is the
// real behaviour and is not slept here: the replay is handed a 1 ms window, which is the same code path with the 30 minutes already gone.
const replayAfterDeath = (s) => applyLib.recoverDangling(s.proj, { home: s.home, staleMs: 1 });

function runChild(s, cfg) {
  const file = path.join(path.dirname(s.proj), 'child.mjs'); // inside the fixture folder, which the cell's t.after removes
  fs.writeFileSync(file, CHILD_SOURCE);
  const out = spawnSync(process.execPath, [file, JSON.stringify({ ...cfg, applyUrl: APPLY_URL, proj: s.proj, store: s.store, home: s.home })], {
    timeout: 120000, killSignal: 'SIGKILL', encoding: 'utf8', windowsHide: true, env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=2048' },
  });
  assert.ok(!/CHILD-SURVIVED/.test(out.stdout ?? ''), `the child was killed at its fence and never reached its end: ${out.stderr ?? ''}`);
  assert.strictEqual(JSON.parse(fs.readFileSync(JOURNAL(s), 'utf8')).status, 'applying', 'the death left the journal as the run wrote it: no rollback ran to its record');
  return out;
}

// After a replay: every carried copy is in a live file, or the replay's own report names it, and when it names it the copy-out step comes
// BEFORE the go-on step (remove the journal), so a user who follows the sentences in order loses nothing.
function assertReplayConserves(s, pre, rec, label) {
  const live = liveWith(s, MOVED).length > 0;
  const named = surfaceNames(JSON.stringify(rec), { needle: MOVED, pre });
  assert.ok(live || named, `${label}: the carried line is in no live file and the replay names it nowhere: ${rec.error}`);
  const e = String(rec.error ?? '');
  const goOn = e.search(/remove [^;]*journal/i);
  const copyOut = e.search(/\bcopy\b/i);
  if (!live && goOn >= 0) assert.ok(copyOut >= 0 && copyOut < goOn, `${label}: the go-on step (remove the journal) comes before any copy-out step: ${e}`);
}

// ---- C2a (control) and C2b (#16): the giver's snapshot copy is DENIED at the stop (renamed aside, a folder at its name). A5, existing receiver.
function deniedAtA5(t) {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: true });
  let copy = null;
  const r = runCell(s, c.acts, stopAt(/^the journal record of step 2 of 2/, () => { copy = giverCopy(s, c.pre['a.md']); denyCopy(copy); }));
  assert.ok(copy, 'the fixture: the giver snapshot copy was found and denied');
  return { s, c, r, copy };
}

test('carried exit-path C2a control: a snapshot copy denied at the stop and lifted before the replay still rolls back clean, the carried line live in the giver', (t) => {
  const { s, c, copy } = deniedAtA5(t);
  liftCopy(copy);
  applyLib.recoverDangling(s.proj, { home: s.home });
  assert.strictEqual(fs.existsSync(JOURNAL(s)), false, 'the replay settled the journal');
  assert.strictEqual(fs.readFileSync(s.f('a.md'), 'utf8'), c.pre['a.md'], 'the giver is back to its snapshot: the carried line is live in it');
  assert.strictEqual(fs.readFileSync(s.f('n.md'), 'utf8'), c.pre['n.md'], 'the receiver is back to its own snapshot');
});

test('carried exit-path C2b (#16): a snapshot copy still denied at the first replay: the replay restores nothing and keeps the journal, and a second replay after the lift rolls back clean', (t) => {
  const { s, c, copy } = deniedAtA5(t);
  const before = readStore(s);
  assert.ok(liveWith(s, MOVED).includes('n.md'), 'the fixture: the kept receiver holds the carried line');
  const rec1 = applyLib.recoverDangling(s.proj, { home: s.home });
  assert.strictEqual(fs.existsSync(JOURNAL(s)), true, 'the first replay kept the journal');
  assert.deepStrictEqual(readStore(s), before, `the first replay restored nothing while a carrier's copy cannot be read: ${rec1.error}`);
  liftCopy(copy);
  applyLib.recoverDangling(s.proj, { home: s.home });
  assert.strictEqual(fs.existsSync(JOURNAL(s)), false, 'the second replay settled the journal');
  assert.strictEqual(fs.readFileSync(s.f('a.md'), 'utf8'), c.pre['a.md'], 'the carried line is live in the giver after the second replay');
});

// ---- C3 (#18): a restore that fails inside the rollback. A5. At the rollback's fence `restoring <a.md>` the giver's copy is moved aside, so
// that restore fails; the copy is put back after the run. The go-on step the stopped report prints (remove the journal) is taken before any gauge.
for (const recv of ['created', 'existing']) {
  test(`carried exit-path C3 (#18) ${recv} receiver: a restore that fails inside the rollback keeps the line live or names it, before and after the printed go-on step`, (t) => {
    const s = fixture(t);
    const c = moveCell(s, { receiverExisting: recv === 'existing' });
    let copy = null;
    let stage = 0;
    const r = runCell(s, c.acts, (w) => {
      if (stage === 0 && /^the journal record of step 2 of 2/.test(w)) { stage = 1; copy = giverCopy(s, c.pre['a.md']); throw new Error('LAB ABORT (carried-table cell)'); }
      if (stage === 1 && /^restoring .*a\.md \(the rollback after/.test(w)) { stage = 2; fs.renameSync(copy, copy + '.aside'); }
    });
    assert.strictEqual(stage, 2, 'the fixture: the rollback reached the restore of a.md and its copy was moved aside');
    fs.renameSync(copy + '.aside', copy); // put back after the run
    assertInvariant(t, r, s, { needle: MOVED, pre: c.pre, postA: c.postA });
    fs.rmSync(JOURNAL(s), { force: true }); // the go-on step, taken before any gauge
    const named = (r.snapshotOnly ?? []).some((x) => x.text === MOVED) && /copy these lines out/.test(r.error ?? '');
    assert.ok(liveWith(s, MOVED).length > 0 || named, 'after the go-on step the carried line is in no live file and the stopped report did not name it');
  });
}

// ---- C4 (CW-159): a PROCESS DEATH between the giver's write and the receiver's (A4g). The giver is then saved by another program, and the
// next gauge replays the kept journal. Red on fc8bfdb: the journal carries no record of the lines, the replay refuses the saved giver and names
// none, and its step (remove the journal) leaves the line only in the snapshot.
for (const recv of ['created', 'existing']) {
  test(`carried exit-path C4 (CW-159) ${recv} receiver: a process killed between the giver's write and the receiver's, the giver then saved: the replay leaves the carried line live or names it before its go-on step`, (t) => {
    const s = fixture(t);
    const c = moveCell(s, { receiverExisting: recv === 'existing' });
    runChild(s, { actions: c.acts, killAt: '^the journal record of step 1 of 2' });
    fs.appendFileSync(s.f('a.md'), SAVE + '\n'); // another program saves the giver
    assert.strictEqual(liveWith(s, MOVED).length, 0, 'the fixture: the giver wrote the line out and no file holds it yet');
    assertReplayConserves(s, c.pre, replayAfterDeath(s), 'C4');
  });
}

// ---- C4b: a death INSIDE the rollback, before its record. An in-process stop at A4g after another program saved the giver; the child's own
// rollback computes what it names in memory, then the child dies at `the rollback's journal record`, before that record is written. Red on
// fc8bfdb: the kept journal has no snapshotOnly (it is written after the rollback), so the replay names nothing.
for (const recv of ['created', 'existing']) {
  test(`carried exit-path C4b ${recv} receiver: a process killed inside its own rollback before the rollback's record: the replay leaves the carried line live or names it before its go-on step`, (t) => {
    const s = fixture(t);
    const c = moveCell(s, { receiverExisting: recv === 'existing' });
    runChild(s, { actions: c.acts, stopAt: '^step 2 of 2 \\(', savePath: s.f('a.md'), saveText: SAVE + '\n', killAt: "^the rollback's journal record" });
    assert.strictEqual(liveWith(s, MOVED).length, 0, 'the fixture: the giver wrote the line out, was saved, and no file holds it');
    assertReplayConserves(s, c.pre, replayAfterDeath(s), 'C4b');
  });
}

// ---- C5 (#29): RE-TIER AFTER ITS COMMIT with its index snapshot copy unreadable. At `removing the committed journal` the index copy is removed,
// and the test seam makes the closing check miss, so RE-TIER's own rollback runs. Red on fc8bfdb: the index row is skipped, the created overflow
// is removed, and the demoted lines are left in store.old and the snapshot only.
test('carried R3 C5 (#29): RE-TIER after its commit with its index snapshot copy unreadable keeps the overflow, keeps every demoted line live, and names the unreadable copy', (t) => {
  const { s, mem, preIndexText, preIndexLines } = retierFixture(t);
  let removed = 0;
  applyLib.__testHooks.onFence = (w) => {
    if (!/^removing the committed journal/.test(w)) return;
    for (const p of [...walkFiles(s.proj), ...walkFiles(s.home)]) if (/snap-/.test(p) && fs.readFileSync(p, 'utf8') === preIndexText) { fs.rmSync(p); removed++; }
  };
  retierLib.__testHooks.forceProbeMiss = true;
  let r;
  try { r = retierLib.runRetier(RE_TIER_OPTS(s.home, s.proj)); } finally { applyLib.__testHooks.onFence = null; retierLib.__testHooks.forceProbeMiss = false; }
  assert.strictEqual(removed, 1, 'the fixture: the index snapshot copy was found and removed at the commit');
  assert.strictEqual(r.rolledBack, 'partial', 'an unreadable copy is a failed restore: not rolledBack: true');
  assert.ok(fs.existsSync(path.join(mem, retierLib.OVERFLOW_BASENAME)), 'RE-TIER kept its overflow while a snapshot copy cannot be read');
  const live = fs.readdirSync(mem).map((n) => fs.readFileSync(path.join(mem, n), 'utf8')).join('\n').split('\n');
  assert.deepStrictEqual(preIndexLines.filter((l) => !live.includes(l)), [], 'every demoted line is still live in a file');
  assert.ok((r.leftFiles ?? []).some((f) => /MEMORY\.md$/.test(f.path ?? '')), 'the index whose copy cannot be read is named');
});

// ---- C6 (R3, T-49W-RJ-B): the NAMED LIMIT, asserted as the docs state it (SECURITY.md: the naming covers a RE-TIER run before its commit; a
// RE-TIER run after its commit keeps no journal). Another program saves the index and deletes the created overflow at the commit; the closing
// check then misses by itself. GREEN on fc8bfdb by design: it turns red if this behaviour changes without the docs.
test('carried R3 C6 NAMED LIMIT T-49W-RJ-B: RE-TIER after its commit, the index saved and the overflow deleted by another program: the demoted lines are named nowhere and no journal stands', (t) => {
  const { s, mem, memPath, preIndexLines } = retierFixture(t);
  applyLib.__testHooks.onFence = (w) => {
    if (!/^removing the committed journal/.test(w)) return;
    fs.appendFileSync(memPath, '\n' + SAVE + '\n');
    fs.rmSync(path.join(mem, retierLib.OVERFLOW_BASENAME), { force: true });
  };
  let r;
  try { r = retierLib.runRetier(RE_TIER_OPTS(s.home, s.proj)); } finally { applyLib.__testHooks.onFence = null; }
  assert.strictEqual(r.rolledBack, 'partial', 'the run counts the failed rollback');
  const live = fs.readdirSync(mem).map((n) => fs.readFileSync(path.join(mem, n), 'utf8')).join('\n').split('\n');
  assert.ok(preIndexLines.some((l) => !live.includes(l)), 'the fixture: some demoted lines are held by no live file');
  assert.deepStrictEqual(r.snapshotOnly ?? [], [], 'the limit as the docs state it: no line is named after RE-TIER\'s commit');
  assert.strictEqual(fs.existsSync(JOURNAL(s)), false, 'and no journal stands (RE-TIER keeps none after its commit)');
});

// ---- C7 (the oracle): self-tests. The waiver comes from the cell, never from the result's own words; a replay's text names a line only with the
// line (or its snapshot line number) AND the copy-out step. GREEN on fc8bfdb: they prove the oracle above cannot be talked into a pass.
test('carried C7 oracle: a result that merely says "snapshot cannot be read" waives nothing, and only a cell-declared unreadable giver that is also named does', (t) => {
  const s = fixture(t);
  const pre = seed(s, { 'a.md': `a head\n${MOVED}\n` });
  fs.writeFileSync(s.f('a.md'), 'a head\n'); // the run wrote the giver and nothing holds the line
  const fake = { rolledBack: 'partial', leftFiles: [{ path: s.f('a.md'), reason: 'its snapshot cannot be read, so the lines it took out are unknown' }] };
  assert.throws(() => assertInvariant(t, fake, s, { needle: MOVED, pre, postA: 'a head\n' }), /carried copy/, 'the result\'s own words are no waiver');
  assertInvariant(t, fake, s, { needle: MOVED, pre, postA: 'a head\n', unreadableGiver: true }); // the cell declares it and the result names a.md
  assert.throws(() => assertInvariant(t, { rolledBack: 'partial' }, s, { needle: MOVED, pre, postA: 'a head\n', unreadableGiver: true }), /carried copy/, 'a declared waiver still needs the giver named');
});

test('carried C7 oracle: a replay report names a carried line only with the line or its snapshot line number and the copy-out step', (t) => {
  const s = fixture(t);
  const pre = seed(s, { 'a.md': `a head\n${MOVED}\n` });
  fs.writeFileSync(s.f('a.md'), 'a head\n');
  const base = { needle: MOVED, pre, postA: 'a head\n' };
  assertInvariant(t, {}, s, { ...base, surface: `${MOVED} is held only in snap-1/f0: copy it out before you remove the journal` });
  assertInvariant(t, {}, s, { ...base, surface: 'a.md line 2 (in snap-1/f0): copy these lines out of the snapshot' });
  assert.throws(() => assertInvariant(t, {}, s, { ...base, surface: `${MOVED} is held only in snap-1/f0` }), /carried copy/, 'no copy-out step, no name');
  assert.throws(() => assertInvariant(t, {}, s, { ...base, surface: 'refusing to replay: a.md changed. To keep the files as they are, remove the journal' }), /carried copy/, 'a refusal that names no line names nothing');
});

// ---- C8 (R4): the journal's version. The journals are the ones a killed child leaves (a real death); only `version` and one unknown field are
// edited, which is the whole point of the cell. Red on fc8bfdb: the run stamps 1, and a version-2 journal is refused as newer. Controls (green on
// fc8bfdb, they must stay green): a version-3 journal and a version-2 journal with an unknown field are refused whole; a version-1 journal replays.
function killedJournal(t) {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: false });
  runChild(s, { actions: c.acts, killAt: '^the journal record of step 1 of 2' });
  return { s, c };
}
function editJournal(s, edit) {
  const j = JSON.parse(fs.readFileSync(JOURNAL(s), 'utf8'));
  edit(j);
  fs.writeFileSync(JOURNAL(s), JSON.stringify(j));
}
function assertRefusedWhole(s, c) {
  const before = readStore(s);
  const rec = replayAfterDeath(s);
  assert.strictEqual(rec.recovered, 'none', `the replay refuses a journal it cannot read whole: ${rec.error}`);
  assert.deepStrictEqual(readStore(s), before, 'no file was restored, removed or swept');
  assert.strictEqual(fs.existsSync(JOURNAL(s)), true, 'the journal is left as it is');
  assert.ok(walkFiles(path.join(s.proj, '.claude', 'coalwash')).some((p) => /snap-/.test(p)), 'its snapshot is left as it is');
  const r2 = applyLib.applyPlan({ origin: 'wizard-cut', projectRoot: s.proj, roots: [s.store], actions: [{ type: 'create', path: s.f('z.md'), content: 'z\n' }], sessionId: 'carried-table-2' }, { projectRoot: s.proj, home: s.home });
  assert.strictEqual(r2.refusedDanglingJournal, true, 'a new run is refused while the journal stands');
  assert.strictEqual(fs.existsSync(s.f('z.md')), false, 'the refused run wrote nothing');
  void c;
}
function assertReplaysClean(s, c) {
  replayAfterDeath(s);
  assert.strictEqual(fs.existsSync(JOURNAL(s)), false, 'the replay settled the journal');
  assert.strictEqual(fs.readFileSync(s.f('a.md'), 'utf8'), c.pre['a.md'], 'the giver is back to its snapshot: the carried line is live in it');
}

test('carried C8 (R4): the journal a run writes is stamped version 2', (t) => {
  const { s } = killedJournal(t);
  assert.strictEqual(JSON.parse(fs.readFileSync(JOURNAL(s), 'utf8')).version, 2);
});
test('carried C8 (R4): a version-2 journal whose fields are all known is replayed', (t) => {
  const { s, c } = killedJournal(t);
  editJournal(s, (j) => { j.version = 2; });
  assertReplaysClean(s, c);
});
test('carried C8 (R4) control: a version-3 journal is refused whole, fail closed', (t) => {
  const { s, c } = killedJournal(t);
  editJournal(s, (j) => { j.version = 3; });
  assertRefusedWhole(s, c);
});
test('carried C8 (R4) control: a version-2 journal with a field this code does not know is refused whole, fail closed', (t) => {
  const { s, c } = killedJournal(t);
  editJournal(s, (j) => { j.version = 2; j.futureVersionSensitiveField = { from: 'a later version' }; });
  assertRefusedWhole(s, c);
});
test('carried C8 (R4) control: a version-1 journal, as 1.23.0 writes it, is still replayed', (t) => {
  const { s, c } = killedJournal(t);
  editJournal(s, (j) => { j.version = 1; });
  assertReplaysClean(s, c);
});

// =====================================================================================================================================
// ORDER 1253 (unit 1.23.1, bounce 1): the three findings of the lane INSPECT 1252, each a cell RED on 9d761d9. Fresh cells in the room's
// shape (a child killed with SIGKILL at a fence is the death; no journal is written by hand).
//   F-1252-1 (C9): past the 2,000-entry cap of the carried-line record a moved line was neither live nor named, and nothing said so.
//   F-1252-2 (C10): the replay judged a recorded line live by PRESENCE in any step target; contract section 1 COUNTS (a line a target
//     already held before the run does not answer for the giver's copy).
//   F-1252-3 (C11): a replay whose restore fails part-way named no line from the record.
// =====================================================================================================================================
// Letters only, so that no line carries a structured token the fidelity gate would refuse.
const letters = (i) => { let out = ''; let n = i; do { out = String.fromCharCode(97 + (n % 26)) + out; n = Math.floor(n / 26) - 1; } while (n >= 0); return out; };

// A surface names a carried line when it carries the line, or its snapshot line number with the snapshot, and the copy-out step; or, past the
// record's cap, when it names the GIVER with the count of lines it did not record and a whole-snapshot copy-out (the file's snapshot named).
// In a refusal, either copy-out comes BEFORE the step that removes the journal.
// ORDER 1257, F-1256-1: `removeStep` says whether the surface carries a step that removes the journal (the replay does, the preflight does not).
// Where it does, the step must exist and the copy-out must come before it; where it does not, the cut sentence's own words ("by hand before you
// remove the journal.", asserted to the sentence's end below) are the ordering. JOURNAL(s) stays UNRESOLVED: the product spells the journal from
// the project root as given.
function assertLineOrGiverCopyOut(e, s, pre, label, { removeStep }) {
  const lineNamed = surfaceNames(e, { needle: MOVED, pre });
  // The product prints the giver by its RESOLVED physical path (a runner's temp root can be an alias: 8.3 RUNNER~1, /var -> /private/var).
  const giver = JSON.stringify(fs.realpathSync.native(s.f('a.md')));
  const cutNamed = new RegExp(`\\d+ more line\\(s\\) of ${giver.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')} were not recorded: copy that file out of the snapshot \\(".*?snap-[^"]*"\\) by hand before you remove the journal\\.`).test(e);
  assert.ok(lineNamed || cutNamed, `${label}: the line past the cap is named nowhere and the giver is not named with a whole-snapshot copy-out: ${e}`);
  const goOn = e.indexOf(`remove ${JOURNAL(s)}`);
  const copyAt = lineNamed ? e.search(/copy these lines out/i) : e.search(/more line\(s\) of/);
  if (removeStep) assert.ok(goOn >= 0, `${label}: the replay names no remove <journal> step: ${e}`);
  else assert.strictEqual(goOn, -1, `${label}: the preflight names a remove <journal> step, which it must not: ${e}`);
  if (goOn >= 0) assert.ok(copyAt >= 0 && copyAt < goOn, `${label}: the copy-out step does not come before the step that removes the journal: ${e}`);
}

test('carried exit-path C9 (F-1252-1): more than 2,000 carried copies, a process killed between the giver and the receiver, the giver saved: the replay and the preflight name the line past the cap, or its giver with a whole-snapshot copy-out', (t) => {
  const s = fixture(t);
  const fat = Array.from({ length: 2001 }, (_, i) => `note ${letters(i)} here`);
  const preA = ['a head', ...fat, MOVED].join('\n') + '\n';
  const pre = seed(s, { 'a.md': preA });
  const acts = [
    { type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: preA },
    { type: 'create', path: s.f('n.md'), content: `${MOVED}\n` },
  ];
  runChild(s, { actions: acts, killAt: '^the journal record of step 1 of 2' });
  fs.appendFileSync(s.f('a.md'), SAVE + '\n');
  assert.strictEqual(liveWith(s, MOVED).length, 0, 'the fixture: the giver wrote the line out and no file holds it');
  const rec = replayAfterDeath(s);
  assert.strictEqual(rec.recovered, 'none', 'the saved giver refuses the replay');
  assertLineOrGiverCopyOut(String(rec.error), s, pre, 'C9 replay', { removeStep: true });
  const run = applyLib.applyPlan({ origin: 'wizard-cut', projectRoot: s.proj, roots: [s.store], actions: [{ type: 'create', path: s.f('z.md'), content: 'z\n' }], sessionId: 'c9-preflight' }, { projectRoot: s.proj, home: s.home });
  assert.strictEqual(run.refusedDanglingJournal, true, 'the new run is refused while the journal stands');
  assertLineOrGiverCopyOut(String(run.error), s, pre, 'C9 preflight', { removeStep: false });
});

test('carried exit-path C10 control (F-1252-2): the in-process stop of the common-line plan names a.md\'s copy', (t) => {
  const s = fixture(t);
  const pre = seed(s, { 'a.md': 'a head\nCOMMON-LINE-L\n', 'b.md': 'b head\nCOMMON-LINE-L\n' });
  const acts = [
    { type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: pre['a.md'] },
    { type: 'rewrite', path: s.f('b.md'), content: 'b head\nCOMMON-LINE-L\nb extra\n', expectedOrig: pre['b.md'] },
    { type: 'create', path: s.f('n.md'), content: 'COMMON-LINE-L\n' },
  ];
  const r = runCell(s, acts, stopAt(/^the journal record of step 2 of 3/, () => fs.appendFileSync(s.f('a.md'), SAVE + '\n')));
  assert.ok((r.snapshotOnly ?? []).some((x) => x.text === 'COMMON-LINE-L' && /a\.md$/.test(x.path)), `the in-process exit names a.md's copy: ${JSON.stringify(r.snapshotOnly)}`);
});

test('carried exit-path C10 (F-1252-2): a line another step target already held, a death between the writes, the giver saved: the replay and the preflight COUNT, and name a.md\'s copy', (t) => {
  const s = fixture(t);
  const pre = seed(s, { 'a.md': 'a head\nCOMMON-LINE-L\n', 'b.md': 'b head\nCOMMON-LINE-L\n' });
  const acts = [
    { type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: pre['a.md'] },
    { type: 'rewrite', path: s.f('b.md'), content: 'b head\nCOMMON-LINE-L\nb extra\n', expectedOrig: pre['b.md'] },
    { type: 'create', path: s.f('n.md'), content: 'COMMON-LINE-L\n' },
  ];
  runChild(s, { actions: acts, killAt: '^the journal record of step 2 of 3' });
  fs.appendFileSync(s.f('a.md'), SAVE + '\n');
  assert.deepStrictEqual(liveWith(s, 'COMMON-LINE-L'), ['b.md'], 'the fixture: only b.md holds the line, and it held it before the run');
  const rec = replayAfterDeath(s);
  assert.strictEqual(rec.recovered, 'none', 'the saved giver refuses the replay');
  const named = (e) => surfaceNames(e, { needle: 'COMMON-LINE-L', pre });
  assert.ok(named(String(rec.error)), `the replay does not name a.md's copy of the common line: ${String(rec.error)}`);
  const run = applyLib.applyPlan({ origin: 'wizard-cut', projectRoot: s.proj, roots: [s.store], actions: [{ type: 'create', path: s.f('z.md'), content: 'z\n' }], sessionId: 'c10-preflight' }, { projectRoot: s.proj, home: s.home });
  assert.strictEqual(run.refusedDanglingJournal, true, 'the new run is refused while the journal stands');
  assert.ok(named(String(run.error)), `the preflight does not name a.md's copy of the common line: ${String(run.error)}`);
});

test('carried exit-path C11 (F-1252-3): a death at A5 with the giver not saved, the replay\'s restore of the giver fails while the receiver\'s is removed: the partial result names the moved line, and the journal is kept', (t) => {
  const s = fixture(t);
  const c = moveCell(s, { receiverExisting: false });
  runChild(s, { actions: c.acts, killAt: '^the journal record of step 2 of 2' });
  const copy = giverCopy(s, c.pre['a.md']);
  assert.ok(copy, 'the fixture: the giver snapshot copy is on disk');
  let judged = 0;
  applyLib.__testHooks.onReplayJudged = () => { judged++; fs.renameSync(copy, copy + '.aside'); }; // after the judge read the copy, before any restore
  let rec;
  try { rec = replayAfterDeath(s); } finally { applyLib.__testHooks.onReplayJudged = null; }
  assert.strictEqual(judged, 1, 'the seam ran once, between the replay\'s judge and its restores');
  assert.strictEqual(rec.recovered, 'partial', `the giver's restore failed: ${rec.error}`);
  assert.strictEqual(fs.existsSync(JOURNAL(s)), true, 'the journal is kept');
  assert.strictEqual(liveWith(s, MOVED).length, 0, 'the fixture: the receiver was removed and the giver was not restored, so no live file holds the line');
  assert.ok(surfaceNames(String(rec.error), { needle: MOVED, pre: c.pre }), `the partial result does not name the moved line: ${String(rec.error)}`);
});

// ORDER 1255, F-1254-1 (the reviewer's plan of 1254): the clause of `recordedLinesInNoLiveFile` that keeps a giver which lost NOTHING out of the
// report had no cell. Here a second giver c is never written (the death comes before its step), so its recorded line is live in c itself and
// must not be named, while the moved line, held only in a.md's snapshot, is named.
test('carried exit-path C12 (F-1254-1): a giver that lost nothing (c, never written) is not named by the replay or the preflight, and the moved line is', (t) => {
  const s = fixture(t);
  const preA = 'a head\n' + MOVED + '\n';
  const preC = 'c head\nC-ONLY-LINE-L\n';
  const pre = seed(s, { 'a.md': preA, 'c.md': preC });
  const acts = [
    { type: 'rewrite', path: s.f('a.md'), content: 'a head\n', expectedOrig: preA },
    { type: 'create', path: s.f('n.md'), content: MOVED + '\n' },
    { type: 'rewrite', path: s.f('c.md'), content: 'c head\n', expectedOrig: preC },
  ];
  runChild(s, { actions: acts, killAt: '^the journal record of step 1 of 3' }); // the record of step 1 comes after its write: a.md is out, n.md and c.md are not reached
  fs.appendFileSync(s.f('a.md'), SAVE + '\n');
  assert.strictEqual(liveWith(s, MOVED).length, 0, 'the fixture: a.md wrote the line out and the receiver was never created, so no file holds it');
  assert.strictEqual(fs.readFileSync(s.f('c.md'), 'utf8'), preC, 'the fixture: c.md was never written, so it still holds its own line');
  const check = (e, label) => {
    assert.ok(surfaceNames(e, { needle: MOVED, pre }), `${label}: the moved line is not named: ${e}`);
    assert.ok(!/c\.md/.test(e), `${label}: the giver c.md lost nothing and is named as if it had: ${e}`);
  };
  const rec = replayAfterDeath(s);
  assert.strictEqual(rec.recovered, 'none', 'the saved giver refuses the replay');
  check(String(rec.error), 'C12 replay');
  const run = applyLib.applyPlan({ origin: 'wizard-cut', projectRoot: s.proj, roots: [s.store], actions: [{ type: 'create', path: s.f('z.md'), content: 'z\n' }], sessionId: 'c12-preflight' }, { projectRoot: s.proj, home: s.home });
  assert.strictEqual(run.refusedDanglingJournal, true, 'the new run is refused while the journal stands');
  check(String(run.error), 'C12 preflight');
});

// ---- CW-161 (ORDER 1279): the replay's snapshot copy is faulted in its own entry. A deny ACE, a link (junction or symlink), a dangling
// link, a link out, a file link inside and a hard link inside each make the copy untrustworthy at its own name. The replay must refuse
// WHOLE (recovered 'none'), keep the journal, change no store file, and name the copy with its true cause. Stop at the journal's step 2
// of 2, fault the copy, then replay once.
function faultedReplayCell(t, { fault, cause }) {
  const s = fixture(t);
  if (!capable(t, s.home, fault)) return;
  const c = moveCell(s, { receiverExisting: true });
  let copy = null;
  runChild(s, { actions: c.acts, killAt: '^the journal record of step 1 of 2' });
  copy = giverCopy(s, c.pre['a.md']);
  assert.ok(copy, 'the fixture: the giver snapshot copy was found');
  const snapDir = path.dirname(copy);
  const manifest = path.join(snapDir, 'manifest.json');
  const outside = path.join(s.home, 'outside-folder');
  const outsideFile = path.join(s.home, 'outside-file.txt');
  fs.mkdirSync(outside);
  fs.writeFileSync(outsideFile, c.pre['a.md']);
  const user = os.userInfo().username;
  const mkLink = (target, kind) => { fs.rmSync(copy, { force: true }); fs.symlinkSync(target, copy, kind); };
  if (fault === 'deny') {
    execFileSync('icacls', [copy, '/deny', `${user}:(R)`], { windowsHide: true });
    t.after(() => { try { execFileSync('icacls', [copy, '/reset'], { windowsHide: true }); } catch { /* lifted by the cell after its replay */ } });
  } else if (fault === 'hard-link-inside') {
    fs.rmSync(copy, { force: true });
    fs.linkSync(manifest, copy);
  } else if (fault === 'file-link-inside') {
    try { mkLink(manifest, 'file'); } catch (e) { t.skip(`a file symlink needs a privilege this box lacks (${e.code})`); return; }
  } else if (fault === 'dir-link-inside') {
    mkLink(snapDir, 'junction');
  } else if (fault === 'dangling-link') {
    mkLink(path.join(s.home, 'no-such-folder'), 'junction');
  } else if (fault === 'link-out') {
    if (process.platform === 'win32') mkLink(outside, 'junction');
    else mkLink(outsideFile, 'file');
  } else throw new Error(`unknown fault ${fault}`);
  const before = readStore(s);
  const rec = replayAfterDeath(s);
  if (fault === 'deny') execFileSync('icacls', [copy, '/reset'], { windowsHide: true }); // lifted before the fixture's own removal
  assert.strictEqual(rec.recovered, 'none', `the replay refuses whole when its copy is faulted (${fault}), it does not roll back (recovered=${rec.recovered}): ${rec.error}`);
  assert.strictEqual(fs.existsSync(JOURNAL(s)), true, `the replay keeps the journal when its copy is faulted (${fault}): ${rec.error}`);
  assert.deepStrictEqual(readStore(s), before, `the replay changes no store file when its copy is faulted (${fault})`);
  assert.match(String(rec.error), new RegExp(cause), `the replay names the copy's true cause (${cause}): ${rec.error}`);
}

test('carried CW-161 RP-DENY: a replay copy the process cannot read (a deny ACE) refuses the whole replay and names the copy as read-denied', (t) => {
  faultedReplayCell(t, { fault: 'deny', cause: 'read-denied' });
});
test('carried CW-161 RP-DANG: a replay copy that is a dangling link refuses the whole replay and names the copy as a link', (t) => {
  faultedReplayCell(t, { fault: 'dangling-link', cause: 'a link' });
});
test('carried CW-161 RP-OUT: a replay copy that is a link out of the snapshot refuses the whole replay and names the copy as a link', (t) => {
  faultedReplayCell(t, { fault: 'link-out', cause: 'a link' });
});
test('carried CW-161 RP-DIR: a replay copy that is a link to a folder inside the snapshot refuses the whole replay and names the copy as a link', (t) => {
  faultedReplayCell(t, { fault: 'dir-link-inside', cause: 'a link' });
});
test('carried CW-161 RP-FILE: a replay copy that is a file link to manifest.json refuses the whole replay and names the copy as a link', (t) => {
  faultedReplayCell(t, { fault: 'file-link-inside', cause: 'a link' });
});
test('carried CW-161 RP-HL (W-HL): a replay copy that is a hard link to manifest.json refuses the whole replay and names the copy as a hard link', (t) => {
  faultedReplayCell(t, { fault: 'hard-link-inside', cause: 'a hard link' });
});

// ---- CW-161 (ORDER 1279), the wash rollback: an in-process stop at the journal's step 2 of 2, the giver's copy faulted before the rollback
// judges it. The target a.md holds what the run wrote and has no copy to go back to: it is kept as written, and the report names it with
// the copy's own cause, never "changed by another program".
function washFaultCell(t, { fault, cause }) {
  const s = fixture(t);
  if (!capable(t, s.home, fault)) return;
  const c = moveCell(s, { receiverExisting: true });
  let copy = null;
  const r = runCell(s, c.acts, stopAt(/^the journal record of step 2 of 2/, () => {
    copy = giverCopy(s, c.pre['a.md']);
    if (fault === 'deny') execFileSync('icacls', [copy, '/deny', `${os.userInfo().username}:(R)`], { windowsHide: true });
    else { fs.rmSync(copy, { force: true }); fs.linkSync(path.join(path.dirname(copy), 'manifest.json'), copy); }
  }));
  if (fault === 'deny') execFileSync('icacls', [copy, '/reset'], { windowsHide: true }); // lifted after the run, before the fixture's removal
  assert.ok(copy, 'the fixture: the giver snapshot copy was found');
  assert.strictEqual(fs.readFileSync(s.f('a.md'), 'utf8'), c.postA, `the wash rollback keeps a.md as the run wrote it when its copy is ${fault}`);
  assert.match(String(r.error ?? ''), new RegExp(cause), `the wash rollback names a.md with the copy's cause (${cause}): ${r.error}`);
  assert.doesNotMatch(String(r.error ?? ''), /changed by another program/, 'the cause is the copy\'s, never "changed by another program"');
}

test('carried CW-161 WR-DENY: a wash rollback whose copy is read-denied keeps the target as written and names the copy as read-denied', (t) => {
  washFaultCell(t, { fault: 'deny', cause: 'read-denied' });
});
test('carried CW-161 WR-HL: a wash rollback whose copy is a hard link to manifest.json keeps the target as written and names the copy as a hard link', (t) => {
  washFaultCell(t, { fault: 'hard-link', cause: 'a hard link' });
});
// CW-161 bounce 1 (F-1280-4, site 5): the copy is judged good, then swapped for a hard link before the wash restore reads it, at the
// restore's own fence. The restore reads the copy by its own entry (snapshotCopy), so it refuses the swapped copy and a.md keeps the run text.
test('carried CW-161 WR-SWAP: a wash copy swapped for a hard link after the judge and before the restore keeps a.md as the run wrote it', (t) => {
  const s = fixture(t);
  if (!probeLink(t, s.home, 'hard')) return;
  const c = moveCell(s, { receiverExisting: true });
  let copy = null, swapped = false, stopped = false;
  const hook = (w) => {
    if (!stopped && /^the journal record of step 2 of 2/.test(w)) {
      stopped = true;
      copy = giverCopy(s, c.pre['a.md']);
      throw new Error('LAB ABORT (carried-table cell)');
    }
    if (stopped && !swapped && copy && /^restoring .*a\.md/.test(w)) {
      fs.rmSync(copy, { force: true });
      fs.linkSync(path.join(path.dirname(copy), 'manifest.json'), copy);
      swapped = true; // set only after the link exists: a failed swap leaves it false, and the assertion below fails
    }
  };
  runCell(s, c.acts, hook);
  assert.ok(swapped, 'the fixture: the wash restore fence was reached and the copy was swapped');
  assert.strictEqual(fs.readFileSync(s.f('a.md'), 'utf8'), c.postA, 'the wash restore refuses a swapped copy by its own entry: a.md keeps the run text, never the manifest bytes');
});
// CW-161 bounce 2 (F-1282-1): the snapshot FOLDER is swapped for a junction to a folder outside the tx folder, at the restore's own fence. The
// folder's resolution leaves the tx folder, so the copy inside it is no copy of this run: a.md keeps the run text, and the outside text is never read.
test('carried CW-161 WR-FOLDER: a wash snapshot folder swapped for a junction out of the tx folder keeps a.md as the run wrote it', (t) => {
  const s = fixture(t);
  if (!probeLink(t, s.home, 'junction')) return;
  const c = moveCell(s, { receiverExisting: true });
  const outside = path.join(s.home, 'outside-snap');
  let snapDir = null, stopped = false, swapped = false;
  const hook = (w) => {
    if (!stopped && /^the journal record of step 2 of 2/.test(w)) {
      stopped = true;
      snapDir = path.dirname(giverCopy(s, c.pre['a.md']));
      throw new Error('LAB ABORT (carried-table cell)');
    }
    if (stopped && !swapped && snapDir && /^restoring .*a\.md/.test(w)) {
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'f0'), 'OUTSIDE TEXT\n');
      fs.renameSync(snapDir, `${snapDir}.real`);
      fs.symlinkSync(outside, snapDir, 'junction');
      swapped = true; // set only after the junction exists: a failed swap leaves it false, and the assertion below fails
    }
  };
  runCell(s, c.acts, hook);
  assert.ok(swapped, 'the fixture: the wash restore fence was reached and the snapshot folder was swapped');
  assert.strictEqual(fs.readFileSync(s.f('a.md'), 'utf8'), c.postA, 'the wash restore never reads a copy whose snapshot folder leaves the tx folder: a.md keeps the run text');
});

// ---- CW-161 (ORDER 1279), RE-TIER: the index's snapshot copy is faulted in its own entry at the index's journal record (the RTMIDS stop,
// in-process), then the run's rollback judges it. The index stays as RE-TIER wrote it and another program has removed the overflow file, so the
// demoted lines are in no live file, and the kept journal records each by its line number in MEMORY.md. It names MEMORY.md with the copy's cause; it
// never restores the faulted copy's text.
function retierFaultCell(t, { fault, cause }) {
  const { s, mem, preIndexText } = retierFixture(t);
  if (!capable(t, s.home, fault)) return;
  let copy = null;
  const user = os.userInfo().username;
  applyLib.__testHooks.onFence = (w) => {
    if (copy || !INDEX_RECORD.test(w)) return;
    copy = walkFiles(s.proj).concat(walkFiles(s.home)).find((p) => /snap-/.test(p) && fs.readFileSync(p, 'utf8') === preIndexText) ?? null;
    if (!copy) return;
    const snapDir = path.dirname(copy);
    const manifest = path.join(snapDir, 'manifest.json');
    const linkTo = (target, kind) => { fs.rmSync(copy, { force: true }); fs.symlinkSync(target, copy, kind); };
    if (fault === 'deny') execFileSync('icacls', [copy, '/deny', `${user}:(R)`], { windowsHide: true });
    else if (fault === 'hard-link') { fs.rmSync(copy, { force: true }); fs.linkSync(manifest, copy); }
    else if (fault === 'dir-link-inside') { fs.rmSync(copy, { force: true }); fs.symlinkSync(snapDir, copy, 'junction'); }
    else if (fault === 'dangling-link') { fs.rmSync(copy, { force: true }); fs.symlinkSync(path.join(s.home, 'no-such-folder'), copy, 'junction'); }
    else if (fault === 'link-out') {
      const outside = path.join(s.home, 'outside-folder');
      fs.mkdirSync(outside, { recursive: true });
      fs.rmSync(copy, { force: true });
      if (process.platform === 'win32') fs.symlinkSync(outside, copy, 'junction');
      else linkTo(path.join(s.home, 'outside-file.txt'), 'file');
    } else if (fault === 'file-link-inside') linkTo(manifest, 'file');
    removeOverflow(mem);
    throw new Error('LAB ABORT (RE-TIER CW-161)');
  };
  let r;
  try { r = retierLib.runRetier(RE_TIER_OPTS(s.home, s.proj)); } finally { applyLib.__testHooks.onFence = null; }
  if (fault === 'deny') execFileSync('icacls', [copy, '/reset'], { windowsHide: true });
  assert.ok(copy, 'the fixture: the index snapshot copy was found at the fence');
  assert.strictEqual(r.rolledBack, 'partial', `RE-TIER keeps every file as it wrote it when its copy is ${fault}: rolledBack=${r.rolledBack} error=${String(r.error).slice(0,300)} leftFiles=${JSON.stringify(r.leftFiles ?? [])}`);
  assert.ok((r.leftFiles ?? []).some((f) => /MEMORY\.md$/.test(f.path ?? '') && new RegExp(cause).test(f.reason ?? '')), `RE-TIER names MEMORY.md with the copy's cause (${cause}): ${JSON.stringify(r.leftFiles ?? [])}`);
  // (a) another program removed the overflow file, and the rollback brings none back. (c) the fixture makes at least one demoted line that is in no
  // live file, so (b) is not vacuous. (b) the kept journal stands for the partial rollback, and records each such line for MEMORY.md by the
  // line it had in the index as it stood (carriedRecord: { path, snapshot, line, d }, written before the first write).
  const preLines = preIndexText.split('\n');
  const demoted = preLines.filter((l) => /uniq-/.test(l));
  const liveLines = fs.readdirSync(mem).map((n) => fs.readFileSync(path.join(mem, n), 'utf8')).join('\n').split('\n');
  const lost = demoted.filter((l) => !liveLines.includes(l));
  assert.strictEqual(fs.existsSync(path.join(mem, retierLib.OVERFLOW_BASENAME)), false, 'the removal stands: the rollback brings no overflow file back');
  assert.ok(lost.length > 0, 'the fixture: at least one demoted line is in no live file, so the record check below is not vacuous');
  assert.ok(fs.existsSync(JOURNAL(s)), 'the kept journal stands: the rollback is partial, so no record was closed');
  const recorded = JSON.parse(fs.readFileSync(JOURNAL(s), 'utf8')).carriedRecord ?? [];
  const recordedLines = new Set(recorded.filter((e) => /MEMORY\.md$/.test(String(e.path))).map((e) => preLines[e.line - 1]));
  assert.deepStrictEqual(lost.filter((l) => !recordedLines.has(l)), [], 'every demoted line that is in no live file is recorded in the kept journal for MEMORY.md by its line number');
}
test('carried CW-161 RT-DENY: RE-TIER whose index copy is read-denied and names MEMORY.md as read-denied', (t) => { retierFaultCell(t, { fault: 'deny', cause: 'read-denied' }); });
test('carried CW-161 RT-DANG: RE-TIER whose index copy is a dangling link and names MEMORY.md as a link', (t) => { retierFaultCell(t, { fault: 'dangling-link', cause: 'a link' }); });
test('carried CW-161 RT-OUT: RE-TIER whose index copy is a link out and names MEMORY.md as a link', (t) => { retierFaultCell(t, { fault: 'link-out', cause: 'a link' }); });
test('carried CW-161 RT-DIR: RE-TIER whose index copy is a link to a folder inside and names MEMORY.md as a link', (t) => { retierFaultCell(t, { fault: 'dir-link-inside', cause: 'a link' }); });
test('carried CW-161 RT-FILE: RE-TIER whose index copy is a file link inside and names MEMORY.md as a link', (t) => { retierFaultCell(t, { fault: 'file-link-inside', cause: 'a link' }); });
test('carried CW-161 RT-HL: RE-TIER whose index copy is a hard link inside and names MEMORY.md as a hard link', (t) => { retierFaultCell(t, { fault: 'hard-link', cause: 'a hard link' }); });

// ---- CW-161 BOUNCE 1 (ORDER 1281), F-1280-3: RE-TIER's post-commit probe miss reaches rollbackFromSnapshot (retier.mjs ~1235/~1257). The
// index's snapshot copy is faulted at the fence that removes the committed journal; the closing check misses (forceProbeMiss), so the
// rollback judges the copy. RE-TIER leaves MEMORY.md as it wrote it and names it with the copy's cause.
function postCommitFaultCell(t, { fault, cause }) {
  const { s, mem, memPath, preIndexText, preIndexLines } = retierFixture(t);
  if (!capable(t, s.home, fault)) return;
  let copy = null;
  let beforeRollback = null;
  const user = os.userInfo().username;
  applyLib.__testHooks.onFence = (w) => {
    if (copy || !/^removing the committed journal/.test(w)) return;
    copy = walkFiles(s.proj).concat(walkFiles(s.home)).find((p) => /snap-/.test(p) && fs.readFileSync(p, 'utf8') === preIndexText) ?? null;
    if (!copy) return;
    beforeRollback = fs.readFileSync(memPath, 'utf8');
    const snapDir = path.dirname(copy);
    const manifest = path.join(snapDir, 'manifest.json');
    if (fault === 'deny') execFileSync('icacls', [copy, '/deny', `${user}:(R)`], { windowsHide: true });
    else if (fault === 'hard-link') { fs.rmSync(copy, { force: true }); fs.linkSync(manifest, copy); }
    else if (fault === 'dir-link-inside') { fs.rmSync(copy, { force: true }); fs.symlinkSync(snapDir, copy, 'junction'); }
    else throw new Error(`unknown fault ${fault}`);
  };
  retierLib.__testHooks.forceProbeMiss = true;
  let r;
  try { r = retierLib.runRetier(RE_TIER_OPTS(s.home, s.proj)); } finally { applyLib.__testHooks.onFence = null; retierLib.__testHooks.forceProbeMiss = false; }
  if (fault === 'deny' && copy) execFileSync('icacls', [copy, '/reset'], { windowsHide: true });
  assert.ok(copy, 'the fixture: the index snapshot copy was found at the fence');
  assert.strictEqual(fs.readFileSync(memPath, 'utf8'), beforeRollback, `the post-commit rollback leaves MEMORY.md as RE-TIER wrote it when its copy is ${fault}`);
  assert.ok((r.leftFiles ?? []).some((f) => /MEMORY\.md$/.test(f.path ?? '') && new RegExp(cause).test(f.reason ?? '')), `the post-commit rollback names MEMORY.md with the copy's cause (${cause}): ${JSON.stringify(r.leftFiles ?? [])}`);
  assert.ok(fs.existsSync(path.join(mem, retierLib.OVERFLOW_BASENAME)), `RE-TIER kept its overflow after its commit, whatever its copy is (${fault})`);
  const liveAfter = fs.readdirSync(mem).map((n) => fs.readFileSync(path.join(mem, n), 'utf8')).join('\n').split('\n');
  assert.deepStrictEqual(preIndexLines.filter((l) => !liveAfter.includes(l)), [], `every demoted line is still live in a file after the post-commit rollback (${fault})`);
}
test('carried CW-161 PC-HL: a post-commit rollback whose index copy is a hard link keeps MEMORY.md as RE-TIER wrote it and names the copy as a hard link', (t) => { postCommitFaultCell(t, { fault: 'hard-link', cause: 'a hard link' }); });
test('carried CW-161 PC-DENY: a post-commit rollback whose index copy is read-denied keeps MEMORY.md and names the copy as read-denied', (t) => { postCommitFaultCell(t, { fault: 'deny', cause: 'read-denied' }); });
test('carried CW-161 PC-DIR: a post-commit rollback whose index copy is a link to a folder inside keeps MEMORY.md and names the copy as a link', (t) => { postCommitFaultCell(t, { fault: 'dir-link-inside', cause: 'a link' }); });

// ---- CW-161 BOUNCE 1 (ORDER 1281), F-1280-2: the copy is judged by its folder, both sides resolved. The witness built the way the reviewer's
// was: a junction to the project root, the snapshot reached through it, and rollbackFromSnapshot called with the aliased folder. Red on
// f8677e7 (the joined string compare fails), green on the fix.
test('carried CW-161 RB-ALIAS: rollbackFromSnapshot reached through a junction to the project root restores the copy text and reports nothing left', (t) => {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'cw161-alias-'));
  t.after(() => fs.rmSync(fx, { recursive: true, force: true }));
  if (!probeLink(t, fx, 'junction')) return;
  // CW-161 bounce 3 (ORDER 1289): the project is built from its RESOLVED path, as RB-KEEP does. The temp root can be an alias itself (a
  // runner's /var -> /private/var, or an 8.3 name); the literal target the restore writes to must resolve to itself, or restoreFile refuses.
  // The alias under test is the junction below, which is the cell's subject.
  const projLit = path.join(fx, 'proj');
  fs.mkdirSync(projLit);
  const proj = fs.realpathSync.native(projLit);
  const alias = path.join(fx, 'alias');
  fs.symlinkSync(proj, alias, 'junction');
  const snapDir = path.join(proj, '.claude', 'coalwash', 'snap-1');
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(path.join(snapDir, 'f0'), 'ORIGINAL\n');
  const target = path.join(proj, 'a.md');
  fs.writeFileSync(target, 'RETIER WROTE\n');
  fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify([{ snap: 'f0', original: target }]));
  const leftOut = [];
  const failed = retierLib.rollbackFromSnapshot(path.join(alias, '.claude', 'coalwash', 'snap-1'), [], [alias], null, leftOut, null);
  assert.strictEqual(failed, 0, `the aliased copy is restored, not refused: ${JSON.stringify(leftOut)}`);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'ORIGINAL\n', 'the target holds the copy text after the aliased rollback');
  assert.deepStrictEqual(leftOut, [], 'nothing is left for the report');
});

// CW-161 bounce 2 (F-1280-3, mutant s6): the keep judge reads each undo copy by its own entry. An undo whose copy is a hard link has no
// readable text, so keep-all keeps EVERY undo as the run wrote it: b.md keeps the run text. A judge that reads the link's bytes instead
// (the reverted read) keeps nothing, and restores b.md to its snapshot text.
test('carried CW-161 RB-KEEP: a rollback whose one undo copy is a hard link keeps the other undo as the run wrote it', (t) => {
  const s = fixture(t);
  if (!probeLink(t, s.home, 'hard')) return;
  const proj = fs.realpathSync.native(s.proj);
  const snapDir = path.join(proj, '.claude', 'coalwash', 'snap-1');
  fs.mkdirSync(snapDir, { recursive: true });
  const a = path.join(proj, 'a.md');
  const b = path.join(proj, 'b.md');
  fs.writeFileSync(path.join(snapDir, 'x.txt'), 'OTHER BYTES\n');
  fs.linkSync(path.join(snapDir, 'x.txt'), path.join(snapDir, 'f0'));
  fs.writeFileSync(path.join(snapDir, 'f1'), 'B ORIGINAL\n');
  fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify([{ snap: 'f0', original: a }, { snap: 'f1', original: b }]));
  fs.writeFileSync(a, 'A RUN\n');
  fs.writeFileSync(b, 'B RUN\n');
  const actions = [{ path: a, type: 'write', content: 'A RUN\n' }, { path: b, type: 'write', content: 'B RUN\n' }];
  const leftOut = [];
  retierLib.rollbackFromSnapshot(snapDir, [], [proj], retierLib.postsOfActions(actions), leftOut, retierLib.postTextsOfActions(actions));
  assert.strictEqual(fs.readFileSync(b, 'utf8'), 'B RUN\n', 'b.md keeps the run text: one undo copy that cannot be read keeps every undo as written');
});

// ---- CW-161 BOUNCE 1 (ORDER 1281), F-1280-4 (site 3, mutant s3): the preflight's snapshot text is unknown when the copy is a hard link.
test('carried CW-161 PF-HL: the preflight reads a snapshot copy that is a hard link as unknown text, never as the manifest text', (t) => {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'cw161-pf-'));
  t.after(() => fs.rmSync(fx, { recursive: true, force: true }));
  if (!probeLink(t, fx, 'hard')) return;
  const proj = path.join(fx, 'proj');
  fs.mkdirSync(proj);
  const txDir = path.join(proj, '.claude', 'coalwash');
  const snapDir = path.join(txDir, 'snap-1');
  fs.mkdirSync(snapDir, { recursive: true });
  const target = path.join(proj, 'a.md');
  fs.writeFileSync(target, 'a head\n');
  fs.writeFileSync(path.join(snapDir, 'f0'), 'ORIGINAL\n');
  fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify([{ snap: 'f0', original: target }]));
  fs.rmSync(path.join(snapDir, 'f0'));
  fs.linkSync(path.join(snapDir, 'manifest.json'), path.join(snapDir, 'f0'));
  const out = applyLib.snapTextsOf(snapDir, txDir);
  assert.ok(out.size > 0, 'the fixture: the manifest row was read');
  assert.deepStrictEqual([...out.values()], [null], 'the hard-linked copy counts as no text');
});
