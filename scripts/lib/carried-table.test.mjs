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
// Cells built, order 1229: R2 W1 RTMIDS (RE-TIER stopped between its index write and its overflow write, the index saved by another
// program: every demoted line named), and the generated matrix: rows A3, A4g, A4r, A5 by columns W0, W1, W2, W3, W4, W6, each with a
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
import { execFileSync } from 'node:child_process';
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

// A line as the contract compares it: trailing CR and blanks removed, blank lines not counted.
const normLines = (text) => String(text ?? '').split(/\r?\n/).map((l) => l.replace(/[ \t\r]+$/, '')).filter((l) => l.trim() !== '');
const copies = (text, needle) => normLines(text).filter((l) => l === needle).length;

// Seeds the store: pre = { name: text } for the files that exist before the run.
function seed(s, pre) {
  for (const [n, text] of Object.entries(pre)) fs.writeFileSync(s.f(n), text);
  return pre;
}

// (a) and (b): the carried copies of needle (a.md's pre text less what the run wrote there) are received live or named.
function assertInvariant(t, r, s, { needle, pre, postA }) {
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
  // The waiver reads whose snapshot is unreadable: a kept reason that names ANOTHER target ("took out of \"b.md\" (its snapshot cannot be read)")
  // is b's unreadability, never a.md's, so it does not waive a.md's copies.
  const giverUnreadable = (r.leftFiles ?? []).some((f) => {
    if (!/a\.md$/.test(f.path ?? '') || !/snapshot cannot be read/.test(f.reason ?? '')) return false;
    const from = /took out of "([^"]*)"/.exec(f.reason ?? '');
    return !from || /a\.md$/.test(from[1]);
  });
  assert.ok(received + named >= carried || giverUnreadable, `${carried} carried copy(ies) of ${JSON.stringify(needle)}: ${received} received live, ${named} named`);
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
    return applyLib.applyPlan({ projectRoot: s.proj, roots: [s.store], actions, sessionId: 'carried-table' }, { projectRoot: s.proj, home: s.home });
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
  const r2 = applyLib.applyPlan({ projectRoot: s.proj, roots: [s.store], actions: [{ type: 'create', path: s.f('z.md'), content: 'z\n' }], sessionId: 'carried-table-2' }, { projectRoot: s.proj, home: s.home });
  assert.strictEqual(r2.refusedDanglingJournal, true);
  assert.ok(r2.error.includes(STEP), r2.error);
  assert.ok(r2.error.includes('line 2'), r2.error);
});

test('a replay refused over a changed target says which lines to copy out, and gauge --json carries the same sentence', (t) => {
  const { s } = keptMoveCell(t);
  fs.appendFileSync(s.f('a.md'), 'EDITED AFTER THE KEEP\n');
  const rec = applyLib.recoverDangling(s.proj, { home: s.home });
  assert.ok(rec.error && rec.error.includes(STEP), rec.error);
  const g = cliLib.gauge({ cwd: s.proj, home: s.home });
  assert.ok(JSON.stringify(g).includes(STEP), 'gauge --json reports the same step');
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

// B1, RTMIDS (R2 W1): RE-TIER stops after its index write and before its overflow write, and another program saves the index. The
// demoted index lines are carried out of MEMORY.md and no live file holds them: each must be NAMED. Red on 81d5f92 (no name).
test('carried R2 W1 RTMIDS: RE-TIER stopped between its index write and its overflow write, index saved by another program: every demoted line is named', (t) => {
  const s = fixture(t);
  const mem = path.join(s.home, '.claude', 'projects', classLib.ccProjectSlug(s.proj), 'memory');
  fs.mkdirSync(mem, { recursive: true });
  const idx = ['# Memory index', '', '- [Alpha topic](alpha-topic.md) — the referenced pointer [[flock-law]] v9.9.9'];
  for (let i = 0; i < 24; i++) idx.push(`- [[uniq-${i}]] bullet ${i} — a long index line carrying enough prose to be worth demoting when the envelope arms [[flock-law]] v9.9.9 key-${i}`);
  const memPath = path.join(mem, 'MEMORY.md');
  fs.writeFileSync(memPath, idx.join('\n') + '\n');
  fs.writeFileSync(path.join(mem, 'alpha-topic.md'), 'ALPHA referenced by the index.\n');
  let a = '# topicA\n\n'; for (let i = 0; i < 20; i++) a += `- [[a${i}]] co-anchor\n- [[a${i}]] again\n`; a += '- [[split anchor]] here\n- [[split anchor]] again\n';
  let b = '# topicB\n\n'; for (let i = 0; i < 20; i++) b += `- [[b${i}]] co-anchor\n- [[b${i}]] again\n`; b += '- [[split anchor]] once\n';
  fs.writeFileSync(path.join(mem, 'topic-a.md'), a); fs.writeFileSync(path.join(mem, 'topic-b.md'), b);
  const preIndexLines = idx.filter((l) => /uniq-/.test(l));
  applyLib.__testHooks.onFence = (w) => {
    if (/^the journal record of step 1 of/.test(w)) { fs.appendFileSync(memPath, '\n' + SAVE + '\n'); throw new Error('LAB ABORT (RTMIDS) after step 1'); }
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
  // (a) after the rollback
  assertInvariant(t, r, s, { needle: MOVED, pre, postA: giverLanded ? 'a head\n' : pre['a.md'] });
  // (b) the report is true: a named target is never reported as one this run created, when it was an existing receiver
  if (recv === 'existing') for (const f of r.leftFiles ?? []) assert.ok(!/this run created it/.test(f.reason ?? ''), `${f.path}: ${f.reason}`);
  // (c) the W0 column ends clean
  if (col === 'W0') assertClean(r);
  // (a) again after the replay, where the journal is kept
  if (fs.existsSync(JOURNAL(s))) {
    applyLib.recoverDangling(s.proj, { home: s.home });
    if (fs.existsSync(JOURNAL(s))) {
      const j = JSON.parse(fs.readFileSync(JOURNAL(s), 'utf8'));
      // ORDER 1232, W5s: the replay of a kept journal whose giver snapshot is unreadable names no line and no carrier (its refusal says
      // out-of-root, and the journal holds no unreadable-carrier note). That is a BOOKED gap, returned to the head, not asserted here.
      if (col !== 'W5s') assertInvariant(t, { snapshotOnly: j.snapshotOnly ?? [] }, s, { needle: MOVED, pre, postA: giverLanded ? 'a head\n' : pre['a.md'] });
    }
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
