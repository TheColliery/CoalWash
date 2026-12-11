// CW-157, the carried-line contract as tests (order 1222 table, extended by order 1224). One named test per cell of section 5 of
// scratchpad/49w8/contract.md. Counted, not collected (section 1): a file RECEIVES a line as many times as its final text holds it
// more than its own pre-run text did; a giver CARRIES a line out as many times as its snapshot holds it more than what the run
// wrote there holds it. The invariant (a): the carried copies are received by live files or named in the report. (b): the report is
// true. (c): a clean control ends rolledBack: true with nothing named.
// Cells built: A4g W0 (control), A4g W1 created (MOVEMID), A4g W1 existing (MOVEEXISTMID), A4g W2 on a create (MOVEMIDG), A2 W1 on
// a create (the step's own fence), A2 W1 on the giver in flight (INFLIGHT: the reason), A5 W0 (control), A5 W1 trailing blanks
// trimmed (MOVETRIM), A5 W1 duplicate line (DUPMOVE), A5 W1 common line (COMMONC).
// NOT BUILT (named in the return): RTMIDS (R2, RE-TIER fixture) and the rest of section 5's matrix (A1, A3, A4r, R1, R3).
import * as applyLib from './apply.mjs';
import * as cliLib from './cli.mjs';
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
    received += Math.max(0, copies(fs.readFileSync(s.f(n), 'utf8'), needle) - copies(pre[n] ?? '', needle));
  }
  const named = (r.snapshotOnly ?? []).filter((x) => x.text === needle).length;
  assert.ok(received + named >= carried, `${carried} carried copy(ies) of ${JSON.stringify(needle)}: ${received} received live, ${named} named`);
  // The report is true (section 1): a copy a live file received is never also named, so the two counts never exceed the carried ones together.
  assert.ok(received + named <= carried, `${received} received live and ${named} named: a line a live file received is named as lost`);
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
