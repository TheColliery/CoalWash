// Hermetic test: a snapshot the writer puts in a `-N` slot (because a foreign file already holds the base slot) is listed
// and restored like any other snapshot. The slot suffix is part of the shape SNAP_NAME_SHAPE must accept.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { snapshotOnFirstWrite, listWriteguard, readWriteguardSnapshot, readSnapshot } from './writeguard.mjs';

delete process.env.CLAUDE_CONFIG_DIR; // hermetic: sandbox home only

function sandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwwgslot-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwwgslot-proj-')));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  return { home, proj };
}
function clean(...dirs) { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); }

test('653 bounce: a snapshot the writer puts in a -1 slot is listed, and restores its true original byte for byte', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    const trueOrig = '# Memory\n\nTHE TRUE ORIGINAL, which the -1 slot must hold byte for byte.\n';
    fs.writeFileSync(gov, trueOrig, 'utf8');
    // The writer derives the base slot for gov. A foreign file holds that slot, with no sidecar that names gov, so the
    // writer must skip it and take the -1 slot for gov's own snapshot.
    const base = snapshotOnFirstWrite(proj, 'sess-S', gov, { home });
    assert.ok(base, 'setup: the writer derived a base slot');
    fs.rmSync(base, { force: true });
    fs.rmSync(`${base}.origpath`, { force: true });
    fs.writeFileSync(base, 'FOREIGN CONTENT of another file', { encoding: 'utf8', flag: 'wx' });

    const slot = snapshotOnFirstWrite(proj, 'sess-S', gov, { home });
    assert.ok(slot, 'the writer took a slot');
    assert.strictEqual(path.basename(slot), `${path.basename(base)}-1`, 'the writer took the -1 slot, not the foreign base');
    assert.strictEqual(fs.readFileSync(slot, 'utf8'), trueOrig, 'the -1 slot holds the true original');

    const name = path.basename(slot);
    const listed = listWriteguard(proj, { home }).map((r) => r.name);
    assert.ok(listed.includes(name), `the -1 snapshot is listed: ${JSON.stringify(listed)}`);
    const got = readWriteguardSnapshot(proj, name, { home });
    assert.ok(got, 'the -1 snapshot restores (verified against its own sidecar)');
    assert.strictEqual(got.content.toString('utf8'), trueOrig, 'the restored bytes are the true original');
  } finally { clean(home, proj); }
});

// ORDER 1164, T-36W-F1 class (writeguard sites): a slot the run cannot see (existsSync false, lstat EACCES) is occupied, never free.
// Stubbed check, no ACL tool; the stub is restored in finally.
function stubLstat(match, code) {
  const orig = fs.lstatSync;
  fs.lstatSync = (p, ...rest) => {
    if (match(String(p))) { const e = new Error(`${code}: injected metadata denial`); e.code = code; throw e; }
    return orig.call(fs, p, ...rest);
  };
  return () => { fs.lstatSync = orig; };
}
test('T-36W-F1 class: a base slot holding a foreign file the run cannot read is never overwritten by a snapshot', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    fs.writeFileSync(gov, '# Memory\n\nTRUE ORIGINAL\n', 'utf8');
    const base = snapshotOnFirstWrite(proj, 'sess-S', gov, { home });
    assert.ok(base, 'setup: the writer derived a base slot');
    fs.rmSync(base, { force: true });
    fs.rmSync(`${base}.origpath`, { force: true });
    const FOREIGN = 'FOREIGN CONTENT of another file, unreadable to this run';
    fs.writeFileSync(base, FOREIGN, { encoding: 'utf8', flag: 'wx' });
    const origEx = fs.existsSync;
    fs.existsSync = (p) => (String(p) === base ? false : origEx.call(fs, p));
    const undo = stubLstat((p) => p === base, 'EACCES');
    let slot;
    try { slot = snapshotOnFirstWrite(proj, 'sess-S', gov, { home }); } finally { fs.existsSync = origEx; undo(); }
    assert.strictEqual(fs.readFileSync(base, 'utf8'), FOREIGN, 'the foreign file in the base slot is not overwritten');
    assert.ok(!slot || path.basename(slot) !== path.basename(base), `the snapshot takes another slot (got ${slot})`);
  } finally { clean(home, proj); }
});
test('T-36W-F1 class: a governance file the run cannot see is still an original, so it is snapshotted before a write', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    const TRUE = '# Memory\n\nTRUE ORIGINAL, unseen by existsSync\n';
    fs.writeFileSync(gov, TRUE, 'utf8');
    const origEx = fs.existsSync;
    fs.existsSync = (p) => (String(p) === gov ? false : origEx.call(fs, p));
    let snap;
    try { snap = snapshotOnFirstWrite(proj, 'sess-B', gov, { home }); } finally { fs.existsSync = origEx; }
    assert.ok(snap, 'an unseen file is an original, not a new file: a snapshot is taken');
    const got = readWriteguardSnapshot(proj, path.basename(snap), { home });
    assert.ok(got, 'the snapshot verifies against its sidecar');
    assert.strictEqual(got.content.toString('utf8'), TRUE, 'the snapshot holds the true original');
  } finally { clean(home, proj); }
});

// ORDER 1174, H1 (review 1173): the slot walk is bounded. When lstat answers an access error for EVERY name in the session folder, the
// old walk never ended (an absence proof was its only exit). The stub COUNTS the distinct names it is asked about. Past PROBE_LIMIT it
// answers ENOENT, so a walk with no bound can end, and records the hit: a throw would be swallowed by provablyAbsent and end nothing.
test('ORDER 1174 H1: a session folder whose every slot is unreadable ends the snapshot walk, and both callers return null', () => {
  const { home, proj } = sandbox();
  const sessDir = path.join(proj, '.claude', 'coalwash', 'writeguard', 'sess-H');
  const origLstat = fs.lstatSync;
  const probed = new Set();
  const PROBE_LIMIT = 1000;
  let hit = false;
  let snapped; let read; let sessExisted;
  fs.lstatSync = (p, ...rest) => {
    const s = String(p);
    if (path.dirname(s) === sessDir && s !== sessDir) {
      probed.add(s);
      if (probed.size > PROBE_LIMIT) { hit = true; const e = new Error('ENOENT: probe limit reached'); e.code = 'ENOENT'; throw e; }
      const e = new Error('EACCES: injected metadata denial'); e.code = 'EACCES'; throw e;
    }
    return origLstat.call(fs, p, ...rest);
  };
  try {
    const gov = path.join(proj, 'MEMORY.md');
    fs.writeFileSync(gov, '# Memory\n\nTRUE ORIGINAL\n', 'utf8');
    snapped = snapshotOnFirstWrite(proj, 'sess-H', gov, { home });
    read = readSnapshot(proj, 'sess-H', gov, { home });
    sessExisted = fs.existsSync(sessDir);
  } finally { fs.lstatSync = origLstat; clean(home, proj); }
  assert.strictEqual(hit, false, `the walk went past the ${PROBE_LIMIT}-name probe limit: it has no bound`);
  assert.ok(probed.size <= 2 * 64, `distinct names probed ${probed.size}: 64 slots, each with its .origpath sidecar, bound is 128`);
  assert.strictEqual(snapped, null, 'snapshotOnFirstWrite returns null (no slot, no snapshot)');
  assert.strictEqual(read, null, 'readSnapshot returns null (no slot)');
  assert.strictEqual(sessExisted, false, 'nothing is written into the session folder');
});
