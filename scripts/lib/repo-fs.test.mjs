// CWK-137 -- containment regression tests: bounded reads and contained writes on
// repo-derived paths (mirrors CoalMine's scripts/lib/repo-fs.test.mjs in structure).
// Zero-dep (node:test + built-ins), per scripts-quality.md section 2.
//
// Every fixture lives in ONE sandbox under os.tmpdir(): a `project/` tree and an
// `outside/` directory beside it holding a `keep.txt` canary. The assertion is always
// the same shape: the function under test returns its refusal, and `outside/keep.txt`
// survives byte-identical.
//
// Link shapes are PROBED, never assumed: a directory link is a junction on Windows (no
// privilege needed; Node reports it as a symbolic link) and a symlink elsewhere. A
// file symlink, a FIFO and a device exist only where the platform allows; those legs
// probe and skip VISIBLY, one skippable leg per test -- CI's ubuntu/macOS legs are
// where they run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  MAX_CONFIG_BYTES, MAX_DOC_BYTES, repoEntryKind, repoReadOutcome, readRepoFileBounded, readRepoBytesBounded, loadMergedConfig,
} from './config-load.mjs';
import { ownSandboxDir, RepoWriteRefused, writeRepoFile, escapesRoot } from './repo-fs.mjs';
import { sweepWriteguard, snapshotOnFirstWrite } from './writeguard.mjs';
import { recordBinItem, restoreFromBin, sweepFatBin, readDeathLog, FAT_BIN_NAME, __testHooks as tailHooks } from './tailings.mjs';
import { acquireLock, applyPlan as rawApplyPlan, sweepSnapshots, verifySnapshot, LOCK_STALE_MS } from './apply.mjs';
// Every plan of these tests is one of the paid pass (a plan with no origin is the free pass, which writes nothing).
const applyPlan = (plan, opts) => rawApplyPlan(plan && typeof plan === 'object' && plan.origin === undefined ? { ...plan, origin: 'wizard-cut' } : plan, opts);
import { chJournalGuard, readRosterSids } from './estate-archive.mjs';
import { HORIZON_MS } from './retention.mjs';
import { restore } from './cli.mjs';
import { recordKeep } from './keeps.mjs';
import { discoverClassB } from './class-b.mjs';

const TMP_ROOT = fs.realpathSync.native(os.tmpdir());
const KEEP = 'keep me\n';

// The sandbox, removed by a registered t.after. The removal asserts its own target is
// under the resolved temp root first -- the shell rail's delete guard, in code.
function sandbox(t, label) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(TMP_ROOT, `cw-repofs-${label}-`)));
  t.after(() => {
    assert.ok(dir.startsWith(TMP_ROOT + path.sep), `refusing to remove ${dir}: not under ${TMP_ROOT}`);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const project = path.join(dir, 'project');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), KEEP);
  return { dir, project, outside, keep: path.join(outside, 'keep.txt') };
}

// A directory link, or null when this volume cannot make one (the caller skips).
function dirLink(target, at) {
  try { fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir'); return true; } catch { return false; }
}

test('a regular file is read; over the bound it is REFUSED with its reason, never truncated; prefixOnly samples it', (t) => {
  const { project } = sandbox(t, 'read');
  const f = path.join(project, 'a.json');
  fs.writeFileSync(f, '0123456789');
  assert.equal(readRepoFileBounded(f, project, 64), '0123456789');
  assert.equal(readRepoFileBounded(f, project, 5), null, 'over the bound -> null, not the first 5 bytes');
  assert.equal(repoReadOutcome(f, project, 5).why, 'over-bound');
  assert.equal(readRepoFileBounded(f, project, 4, true), '0123', 'prefixOnly -> the first maxBytes');
  assert.equal(repoReadOutcome(path.join(project, 'absent'), project, 64).why, 'absent');
  assert.equal(repoReadOutcome(project, project, 64).why, 'directory', 'a directory is never read');
  assert.deepEqual(readRepoBytesBounded(f, project, 64), Buffer.from('0123456789'));
  assert.ok(MAX_CONFIG_BYTES > 0 && MAX_DOC_BYTES > MAX_CONFIG_BYTES);
});

test('a read through a directory link that ESCAPES the project is refused; a link that stays inside is allowed', (t) => {
  const { project, outside } = sandbox(t, 'contain');
  fs.mkdirSync(path.join(project, 'real'));
  fs.writeFileSync(path.join(project, 'real', 'doc.md'), 'INSIDE');
  if (!dirLink(outside, path.join(project, 'linked-out')) || !dirLink(path.join(project, 'real'), path.join(project, 'linked-in'))) {
    t.skip('this volume cannot make a directory link');
    return;
  }
  assert.equal(repoEntryKind(path.join(project, 'linked-out'), project), null, 'the escaping link itself is refused');
  assert.equal(repoReadOutcome(path.join(project, 'linked-out', 'keep.txt'), project, 64).why, 'outside-root');
  assert.equal(readRepoFileBounded(path.join(project, 'linked-in', 'doc.md'), project, 64), 'INSIDE', 'a contained link is not refused');
  assert.equal(readRepoFileBounded(path.join(project, 'linked-out', 'keep.txt'), null, 64), KEEP, 'root null = no containment (the user\'s own files)');
});

test('ownSandboxDir returns the path through real (or not-yet-made) directories and REFUSES any link on the chain', (t) => {
  const { project, outside } = sandbox(t, 'chain');
  const want = path.join(project, '.claude', 'coalwash', 'writeguard');
  assert.equal(ownSandboxDir(project, '.claude', 'coalwash', 'writeguard'), want, 'nothing exists yet: the path, unrefused');
  fs.mkdirSync(path.join(project, '.claude'));
  if (!dirLink(outside, path.join(project, '.claude', 'coalwash'))) { t.skip('this volume cannot make a directory link'); return; }
  assert.throws(() => ownSandboxDir(project, '.claude', 'coalwash', 'writeguard'), RepoWriteRefused, 'a link on the chain is refused');
  assert.throws(() => ownSandboxDir(project, '..', 'outside'), RepoWriteRefused, 'a segment is a plain name, never a traversal');
});

test('the SessionStart write-guard sweep never deletes through a linked sandbox directory', (t) => {
  const { project, outside, keep } = sandbox(t, 'sweep');
  fs.mkdirSync(path.join(project, '.claude', 'coalwash'), { recursive: true });
  fs.mkdirSync(path.join(outside, 'older-session'));
  fs.writeFileSync(path.join(outside, 'older-session', 'keep.txt'), KEEP);
  if (!dirLink(outside, path.join(project, '.claude', 'coalwash', 'writeguard'))) { t.skip('this volume cannot make a directory link'); return; }
  sweepWriteguard(project, 'current-session', { home: path.join(project, 'home') });
  assert.equal(fs.readFileSync(keep, 'utf8'), KEEP, 'outside/keep.txt survives');
  assert.equal(fs.readFileSync(path.join(outside, 'older-session', 'keep.txt'), 'utf8'), KEEP, 'so does every directory beside it');
});

test('an unresolvable ROOT is reported as its own reason, never as the path escaping it', (t) => {
  const { project } = sandbox(t, 'rootreason');
  const f = path.join(project, 'a.json');
  fs.writeFileSync(f, '{}');
  const gone = path.join(project, 'no-such-root');
  assert.equal(repoReadOutcome(f, gone, 64).why, 'root-unresolvable');
  assert.equal(readRepoFileBounded(f, gone, 64), null, 'still refused: a root we cannot resolve contains nothing');
});

test('a failed re-read of a fresh snapshot leaves NO identity sidecar -- never the digest of an empty buffer', (t) => {
  const { dir, project } = sandbox(t, 'sidecar');
  fs.mkdirSync(path.join(dir, 'home'));
  fs.writeFileSync(path.join(project, 'MEMORY.md'), ['# notes', 'some content', ''].join('\n'));
  const realOpen = fs.openSync;
  // Only the READ of the SNAPSHOT blob (its name carries the "MEMORY.md--<digest>" marker) is refused. A
  // write-mode open of the same name must go through: an earlier draft refused every open of that name, which
  // killed the snapshot WRITE first, so the test returned null before the re-read it claims to pin (red-first
  // against a mutant that records an empty-buffer digest stayed GREEN -- fire 4, row M11b).
  let refusedReads = 0;
  fs.openSync = (p, flags, ...rest) => {
    const reading = typeof flags === 'number' ? (flags & 3) === 0 : flags === 'r';
    if (reading && String(p).includes('MEMORY.md--') && !String(p).endsWith('.origpath')) { refusedReads += 1; throw Object.assign(new Error('EACCES: simulated'), { code: 'EACCES' }); }
    return realOpen(p, flags, ...rest);
  };
  t.after(() => { fs.openSync = realOpen; });
  const snap = snapshotOnFirstWrite(project, 'sess', path.join(project, 'MEMORY.md'), { home: path.join(dir, 'home') });
  assert.equal(snap, null, 'no snapshot is claimed when it cannot be verified');
  assert.equal(refusedReads > 0, true, 'the re-read of the snapshot WAS attempted and refused (the write got that far)');
  const sessionDir = path.join(project, '.claude', 'coalwash', 'writeguard', 'sess');
  const sidecars = fs.readdirSync(sessionDir).filter((n) => n.endsWith('.origpath'));
  assert.deepEqual(sidecars, [], 'no sidecar attests a digest for a blob nobody could read back');
});

test('a bin item over the read bound is refused BY NAME at the restore door, never reported as absent', (t) => {
  const { dir, project } = sandbox(t, 'binbound');
  fs.mkdirSync(path.join(dir, 'home'));
  fs.mkdirSync(path.join(project, '.git'));
  const home = path.join(dir, 'home');
  const id = recordBinItem(project, FAT_BIN_NAME, { content: Buffer.alloc(MAX_DOC_BYTES + 1, 97), original: 'big.md' });
  assert.ok(id, 'the oversize item was banked');
  // Boolean-only: an assertion's `actual` is serialised by assert AND by the test reporter, and a
  // 4 MiB Buffer there costs tens of GB (measured in fire 4: a 64 KiB Buffer diff = 22.9 GB of
  // external memory, which no heap cap bounds). No large value is ever an assertion operand.
  assert.equal(restoreFromBin(project, FAT_BIN_NAME, id) === null, true, 'the bytes are not handed back');
  // Field-by-field, never deepEqual of the whole result: on a regression `content` is a 4 MiB
  // Buffer, and assert's diff of it costs gigabytes and minutes (measured by the first
  // mutation run, which had to be killed at 16 GB).
  const r = restore({ id, cwd: project, home });
  assert.equal(r.found, false);
  assert.equal(r.refused && r.refused.bin, FAT_BIN_NAME);
  assert.equal(r.refused && r.refused.why, 'over-bound');
  const miss = restore({ id: 'no-such-item', cwd: project, home });
  assert.equal(miss.found, false, 'an ordinary miss is still just a miss');
  assert.equal(miss.refused, undefined);
});

test('a project config reached through a link that leaves the project is NOT merged into the effective config', (t) => {
  const { dir, project, outside } = sandbox(t, 'cfgmerge');
  fs.mkdirSync(path.join(dir, 'home'));
  fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# fixture\n');
  fs.writeFileSync(path.join(outside, 'coalwash.json'), JSON.stringify({ fileMaxSizeKb: 99 }));
  fs.mkdirSync(path.join(project, '.claude'));
  if (!dirLink(outside, path.join(project, '.claude', 'coal'))) { t.skip('this volume cannot make a directory link'); return; }
  const cfg = loadMergedConfig({ cwd: project, home: path.join(dir, 'home') });
  assert.notEqual(cfg.fileMaxSizeKb, 99, 'the outside file must not supply a setting');
});

// The FIFO leg runs only where a FIFO can be made. The probe is the CAPABILITY, never the platform name (E2-5, PR #18): `mkfifo`
// exits 0 AND the entry it leaves reads as a FIFO. An MSYS `mkfifo` on a Windows PATH exits 0 and leaves nothing Node can see, so
// exit 0 alone is not the probe. It SKIPS VISIBLY on such a box; CI's ubuntu/macOS legs are its venue.
test('a FIFO in the config position is refused as not-regular, without a read (where a FIFO can be made)', (t) => {
  const { project } = sandbox(t, 'fifo');
  const fifo = path.join(project, 'AGENTS.md');
  const made = spawnSync('mkfifo', [fifo], { stdio: 'ignore', timeout: 10000 });
  let isFifo = false;
  try { isFifo = made.status === 0 && fs.lstatSync(fifo).isFIFO(); } catch { isFifo = false; }
  if (!isFifo) { t.skip(`no FIFO could be made here (mkfifo ${made.error ? made.error.code : `exit ${made.status}`}, and no FIFO at the path)`); return; }
  assert.equal(repoReadOutcome(fifo, project, MAX_DOC_BYTES).why, 'not-regular');
  assert.equal(readRepoFileBounded(fifo, null, MAX_DOC_BYTES), null, 'refused even with no containment');
});

// The three writers that keep state under `<project>/.claude/coalwash/` each refuse a
// linked sandbox directory: the outside directory keeps exactly its one file.
function linkedSandbox(t, label) {
  const sb = sandbox(t, label);
  fs.mkdirSync(path.join(sb.project, '.claude'));
  if (!dirLink(sb.outside, path.join(sb.project, '.claude', 'coalwash'))) { t.skip('this volume cannot make a directory link'); return null; }
  return sb;
}

test('the bin writer refuses a linked sandbox directory, and nothing lands outside', (t) => {
  const sb = linkedSandbox(t, 'binlink');
  if (!sb) return;
  const id = recordBinItem(sb.project, FAT_BIN_NAME, { content: 'cut text', original: 'a.md' });
  assert.equal(id, null, 'the bin refuses to bank through a link');
  assert.deepEqual(fs.readdirSync(sb.outside), ['keep.txt']);
  assert.equal(fs.readFileSync(sb.keep, 'utf8'), KEEP);
});

test('the keeps writer refuses a linked sandbox directory, and nothing lands outside', (t) => {
  const sb = linkedSandbox(t, 'keeplink');
  if (!sb) return;
  const r = recordKeep(sb.project, { target: 'a.md', reason: 'test' });
  assert.equal(r.ok, false, 'the keep is not recorded through a link');
  assert.deepEqual(fs.readdirSync(sb.outside), ['keep.txt']);
});

test('a project rules tree that is a link out of the project is named as refused, not walked', (t) => {
  const { dir, project, outside } = sandbox(t, 'ruleslink');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'rule.md'), '# a rule\n');
  fs.mkdirSync(path.join(project, '.claude'));
  if (!dirLink(outside, path.join(project, '.claude', 'rules'))) { t.skip('this volume cannot make a directory link'); return; }
  const disc = discoverClassB({ projectRoot: project, home });
  assert.ok(disc.flags.some((f) => /refused path \(rules tree, scope project\)/.test(f)), `flags: ${JSON.stringify(disc.flags)}`);
  assert.ok(!disc.entries.some((e) => e.path.endsWith('rule.md')), 'nothing under the link is measured');
});

test('a project agent-memory root that is a link out of the project is named as refused -- no directory behind it becomes a role', (t) => {
  const { dir, project, outside } = sandbox(t, 'agentlink');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(outside, 'stranger-role'));
  fs.writeFileSync(path.join(outside, 'stranger-role', 'MEMORY.md'), '# not ours\n');
  fs.mkdirSync(path.join(project, '.claude'));
  if (!dirLink(outside, path.join(project, '.claude', 'agent-memory'))) { t.skip('this volume cannot make a directory link'); return; }
  const disc = discoverClassB({ projectRoot: project, home });
  assert.ok(disc.flags.some((f) => /refused path \(role stores\)/.test(f)), `flags: ${JSON.stringify(disc.flags)}`);
  assert.ok(!disc.entries.some((e) => /stranger-role/.test(e.path)), 'no directory behind the link is measured as a role store');
});

// ---- fire 5: the write-side layers no earlier test reached (lock takeover, death log, edit-time airbag) ----------
// A FILE symlink needs a privilege some volumes do not grant (Windows without developer mode); probed, never assumed.
function fileLink(target, at) {
  try { fs.symlinkSync(target, at, 'file'); return true; } catch { return false; }
}

// Fake what an open handle's fstat reports (`patch(stats)` mutates it): a link or a special file that appeared
// AFTER the path check is a race that cannot be produced deterministically on a real filesystem, and the fd
// re-check exists for exactly that window. Only handles opened by `match(path, flags)` are touched. The caller
// restores before asserting.
function fakeHandleStat(t, match, patch) {
  const realOpen = fs.openSync;
  const realFstat = fs.fstatSync;
  const fds = new Set();
  fs.openSync = (p, flags, ...rest) => {
    const fd = realOpen(p, flags, ...rest);
    if (match(String(p), flags)) fds.add(fd);
    return fd;
  };
  fs.fstatSync = (fd, ...rest) => {
    const s = realFstat(fd, ...rest);
    if (fds.has(fd)) patch(s);
    return s;
  };
  const restore = () => { fs.openSync = realOpen; fs.fstatSync = realFstat; };
  t.after(restore);
  return restore;
}

const OLD_ENOUGH = 2 * LOCK_STALE_MS; // added to `now`: every lock then reads as stale, whatever its real mtime

test('CWK-137: a stale lock that is a second name (hard link) for another file is refused BY NAME, and that file is untouched', (t) => {
  const { project, keep } = sandbox(t, 'lockhard');
  const lockPath = path.join(project, '.coalwash.lock');
  try { fs.linkSync(keep, lockPath); } catch { t.skip('this volume cannot make a hard link'); return; }
  const r = acquireLock(lockPath, { sessionId: 'x', now: Date.now() + OLD_ENOUGH });
  assert.equal(r.acquired, false);
  assert.match(String(r.reason), /not a plain file/, `reason: ${r.reason}`);
  assert.equal(fs.readFileSync(keep, 'utf8'), KEEP, 'the other name of the lock is byte-identical');
});

test('CWK-137: the stale-lock takeover re-checks the OPEN HANDLE -- a lock that gained a second name after the path check is not rewritten', (t) => {
  const { project } = sandbox(t, 'lockfd');
  const lockPath = path.join(project, '.coalwash.lock');
  fs.writeFileSync(lockPath, 'OLD LOCK BODY');
  const restore = fakeHandleStat(t, (p, flags) => p === lockPath && typeof flags === 'number' && (flags & 3) === fs.constants.O_RDWR, (s) => { s.nlink = 2; });
  const r = acquireLock(lockPath, { sessionId: 'x', now: Date.now() + OLD_ENOUGH });
  restore();
  assert.equal(r.acquired, false);
  assert.match(String(r.reason), /changed under the takeover/, `reason: ${r.reason}`);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'OLD LOCK BODY', 'the lock file was neither truncated nor rewritten');
});

test('CWK-137: a stale lock that is a symlink to another file is refused, and that file is untouched', (t) => {
  const { project, keep } = sandbox(t, 'locksym');
  const lockPath = path.join(project, '.coalwash.lock');
  if (!fileLink(keep, lockPath)) { t.skip('this volume cannot make a file symlink (CI ubuntu/macOS legs run it)'); return; }
  const r = acquireLock(lockPath, { sessionId: 'x', now: Date.now() + OLD_ENOUGH });
  assert.equal(r.acquired, false);
  assert.match(String(r.reason), /not a plain file/, `reason: ${r.reason}`);
  assert.equal(fs.readFileSync(keep, 'utf8'), KEEP, 'the symlink target is byte-identical');
});

test('CWK-137: the bounded read re-checks the OPEN HANDLE -- a file that turned out not to be regular after the path check is refused, not read', (t) => {
  const { project } = sandbox(t, 'readfd');
  const f = path.join(project, 'a.json');
  fs.writeFileSync(f, '{"a":1}');
  const restore = fakeHandleStat(t, (p, flags) => p === f && typeof flags === 'number' && (flags & 3) === fs.constants.O_RDONLY, (s) => { s.isFile = () => false; s.isDirectory = () => false; });
  const r = repoReadOutcome(f, project, 64);
  restore();
  assert.equal(r.why, 'not-regular', `outcome: ${JSON.stringify({ why: r.why, hasBuf: Boolean(r.buf) })}`);
  assert.equal(Boolean(r.buf), false, 'no bytes are handed back for a handle that is not a regular file');
});

// The death log: one destroyed item, then the certificate line. The bin dir is created by a first (recent) item.
function binWithOneOldItem(project, original) {
  const now = Date.now();
  recordBinItem(project, FAT_BIN_NAME, { content: 'recent', original: 'recent.md', now });
  recordBinItem(project, FAT_BIN_NAME, { content: 'old cut', original, now: now - (HORIZON_MS.fat + 86400000) });
  return { now, logPath: path.join(project, '.claude', 'coalwash', FAT_BIN_NAME, 'death.log') };
}

test('CWK-137: a death certificate is ONE line -- a line break inside an index `original` cannot forge a second one (CWE-117)', (t) => {
  const { project } = sandbox(t, 'certline');
  const hostile = 'notes/a.md\n2099-01-01T00:00:00.000Z destroyed FORGED (age 0d, rule horizon) original -';
  const { now } = binWithOneOldItem(project, hostile);
  assert.equal(sweepFatBin(project, { now }).destroyed, 1, 'the old item was destroyed');
  const lines = readDeathLog(project, FAT_BIN_NAME).split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1, 'one destroyed item is one certificate line');
});

test('CWK-137: a death log that is a second name (hard link) for another file is not appended to, and the sweep still destroys the item', (t) => {
  const { project, keep } = sandbox(t, 'loghard');
  const { now, logPath } = binWithOneOldItem(project, 'y.md');
  try { fs.linkSync(keep, logPath); } catch { t.skip('this volume cannot make a hard link'); return; }
  assert.equal(sweepFatBin(project, { now }).destroyed, 1, 'the sweep itself is not blocked by the refused certificate');
  assert.equal(fs.readFileSync(keep, 'utf8'), KEEP, 'the other name of the log is byte-identical');
});

test('CWK-137: the death-log append re-checks the OPEN HANDLE -- a log that gained a second name after the path check is not written', (t) => {
  const { project } = sandbox(t, 'logfd');
  const { now, logPath } = binWithOneOldItem(project, 'y.md');
  fs.writeFileSync(logPath, '');
  const restore = fakeHandleStat(t, (p, flags) => p === logPath && typeof flags === 'number' && (flags & fs.constants.O_APPEND) !== 0, (s) => { s.nlink = 2; });
  const swept = sweepFatBin(project, { now });
  restore();
  assert.equal(swept.destroyed, 1, 'the sweep itself is not blocked by the refused certificate');
  assert.equal(fs.readFileSync(logPath, 'utf8'), '', 'nothing was appended through the handle');
});

test('CWK-137: a death log that is a symlink to another file is not appended to', (t) => {
  const { project, keep } = sandbox(t, 'logsym');
  const { now, logPath } = binWithOneOldItem(project, 'y.md');
  if (!fileLink(keep, logPath)) { t.skip('this volume cannot make a file symlink (CI ubuntu/macOS legs run it)'); return; }
  assert.equal(sweepFatBin(project, { now }).destroyed, 1);
  assert.equal(fs.readFileSync(keep, 'utf8'), KEEP, 'the symlink target is byte-identical');
});

test('CWK-137: the edit-time airbag will not snapshot THROUGH a linked session directory (and does snapshot beside it)', (t) => {
  const { dir, project, outside } = sandbox(t, 'airbag');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(project, 'MEMORY.md'), 'some notes\n');
  fs.mkdirSync(path.join(project, '.claude', 'coalwash', 'writeguard'), { recursive: true });
  if (!dirLink(outside, path.join(project, '.claude', 'coalwash', 'writeguard', 'linked'))) { t.skip('this volume cannot make a directory link'); return; }
  const refused = snapshotOnFirstWrite(project, 'linked', path.join(project, 'MEMORY.md'), { home });
  assert.equal(refused, null, 'no snapshot is written through the linked session directory');
  assert.deepEqual(fs.readdirSync(outside), ['keep.txt'], 'nothing landed in the link target');
  const control = snapshotOnFirstWrite(project, 'plain', path.join(project, 'MEMORY.md'), { home });
  assert.equal(typeof control, 'string', 'the same call with an ordinary session directory DOES snapshot (the refusal above was the link)');
});

// ---- item 1b (fire 6): reads of repo-derived files the census found still raw -------------------------------------
// Each test plants the hostile shape INSIDE the project (where a clone puts it) and asserts on a boolean, a count or a
// short list -- never on the planted content. A file over the bound is `MAX_DOC_BYTES + 1` bytes of padding.
function overBoundFile(file, prefix) {
  fs.writeFileSync(file, prefix + 'x'.repeat(MAX_DOC_BYTES + 1));
}

test('CWK-137: the snapshot sweep does not read an over-bound journal -- it freezes and keeps every snapshot', (t) => {
  const { project } = sandbox(t, 'sweepj');
  const txDir = path.join(project, '.claude', 'coalwash');
  for (const n of ['snap-1', 'snap-2', 'snap-3']) fs.mkdirSync(path.join(txDir, n), { recursive: true });
  const journal = path.join(txDir, 'journal.json');
  overBoundFile(journal, '{"version":1,"status":"committed","pad":"');
  fs.appendFileSync(journal, '"}');
  sweepSnapshots(txDir, 1);
  const snaps = () => fs.readdirSync(txDir).filter((n) => n.startsWith('snap-')).sort();
  assert.deepEqual(snaps(), ['snap-1', 'snap-2', 'snap-3'], 'an unreadable journal freezes the sweep');
  fs.writeFileSync(journal, '{"version":1,"status":"committed"}');
  sweepSnapshots(txDir, 1);
  assert.deepEqual(snaps(), ['snap-3'], 'control: the same sweep with a readable journal DOES sweep (the freeze above was the bound)');
});

test('CWK-137: the snapshot sweep does not follow a journal that is a link out of the project', (t) => {
  const { project, outside } = sandbox(t, 'sweepl');
  const txDir = path.join(project, '.claude', 'coalwash');
  for (const n of ['snap-1', 'snap-2']) fs.mkdirSync(path.join(txDir, n), { recursive: true });
  if (!dirLink(outside, path.join(txDir, 'journal.json'))) { t.skip('this volume cannot make a directory link'); return; }
  sweepSnapshots(txDir, 1);
  assert.deepEqual(fs.readdirSync(txDir).filter((n) => n.startsWith('snap-')).sort(), ['snap-1', 'snap-2'], 'a journal we cannot read freezes the sweep');
});

test('CWK-137: the dead-link scan skips an over-bound .md instead of reading it whole', (t) => {
  const { dir, project } = sandbox(t, 'deadlink');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const store = path.join(project, 'memory');
  fs.mkdirSync(store);
  fs.writeFileSync(path.join(store, 'gone-a.md'), 'topic a\n');
  fs.writeFileSync(path.join(store, 'gone-b.md'), 'topic b\n');
  fs.writeFileSync(path.join(store, 'ref.md'), 'see gone-a.md for details\n');
  overBoundFile(path.join(store, 'big.md'), 'see gone-b.md ');
  const plan = {
    projectRoot: project, roots: [store], sessionId: 't-deadlink',
    actions: [{ type: 'delete', path: path.join(store, 'gone-a.md') }, { type: 'delete', path: path.join(store, 'gone-b.md') }],
  };
  const r = applyPlan(plan, { projectRoot: project, home });
  assert.equal(r.ok, true, `apply: ${r.error}`);
  assert.deepEqual([...r.deadLinks].sort(), ['gone-a.md'], 'the small referrer is counted; the over-bound one is not read');
});

test('CWK-137: the CoalHearth journal guard reads a bounded, contained file -- and an unreadable one is UNCERTAIN, never "no session"', (t) => {
  const { project } = sandbox(t, 'chj');
  const NONE = { inProgress: false, mtimeMs: null, sessionId: null };
  assert.deepEqual(chJournalGuard(project), NONE, 'no journal at all');
  const file = path.join(project, '.claude', 'coalhearth', 'session_handoff.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'not json');
  // 917 sweep (named step): garbage content read as "no session" was the fail-open this leg used to pin as unchanged; a journal the
  // guard cannot judge now counts as in progress, dated by its own mtime
  assert.equal(chJournalGuard(project).inProgress, true, 'garbage content is UNCERTAIN, never "no session"');
  fs.writeFileSync(file, '{"status":"in_progress","sessionId":"abc"}');
  assert.equal(chJournalGuard(project).sessionId, 'abc', 'control: a readable in-progress journal is read');
  overBoundFile(file, '{"status":"in_progress","pad":"');
  fs.appendFileSync(file, '"}');
  const big = chJournalGuard(project);
  assert.equal(big.inProgress, true, 'an over-bound journal is UNCERTAIN, so it protects');
  assert.equal(big.mtimeMs, null, 'and it was not read (no mtime is claimed)');
});

test('CWK-137: the CoalHearth journal guard treats a journal that is a link out of the project as UNCERTAIN', (t) => {
  const { project, outside } = sandbox(t, 'chjl');
  fs.mkdirSync(path.join(project, '.claude', 'coalhearth'), { recursive: true });
  if (!dirLink(outside, path.join(project, '.claude', 'coalhearth', 'session_handoff.json'))) { t.skip('this volume cannot make a directory link'); return; }
  assert.equal(chJournalGuard(project).inProgress, true);
});

test('CWK-137: the roster reader is bounded -- an over-bound roster protects everything (unreachable), an absent one protects nothing', (t) => {
  const { project } = sandbox(t, 'roster');
  const file = path.join(project, '.claude', 'agent-roster.md');
  const SID = '0123abcd-0123-4abc-8def-0123456789ab';
  assert.deepEqual({ n: readRosterSids(project).sids.size, u: readRosterSids(project).unreachable }, { n: 0, u: false }, 'absent');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `| coder | ${SID} |\n`);
  assert.equal(readRosterSids(project).sids.has(SID), true, 'control: a readable roster yields its sids');
  overBoundFile(file, `| coder | ${SID} |\n`);
  assert.equal(readRosterSids(project).unreachable, true, 'over the bound: not read, so everything is protected');
});

test('CWK-137: applyPlan refuses to STAGE a rewrite target over the read bound, and leaves it untouched', (t) => {
  const { dir, project } = sandbox(t, 'stage');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const store = path.join(project, 'memory');
  fs.mkdirSync(store);
  const big = path.join(store, 'big.md');
  fs.writeFileSync(big, 'a'.repeat(MAX_DOC_BYTES + 1));
  const r = applyPlan({ projectRoot: project, roots: [store], sessionId: 't-stage', actions: [{ type: 'rewrite', path: big, content: 'b' }] }, { projectRoot: project, home });
  assert.equal(r.ok, false, 'the plan is refused');
  assert.match(String(r.error), /cannot read .* to stage it/, `error: ${String(r.error).slice(0, 160)}`);
  assert.equal(fs.statSync(big).size, MAX_DOC_BYTES + 1, 'the target is byte-length-identical');
});

// CWK-137 D3 / RESIDUAL_REREAD -- the census's four named rows (applyPlan's `cur` external-writer compare and `back` post-write
// read-back; verifySnapshot's snapshot-copy read and source read). The staging read already admits a plan target at or under
// MAX_DOC_BYTES, so these re-reads were only unbounded against a concurrent writer that GROWS the file in between. They now go
// through the same bounded, kind-gated read: an over-bound file is REFUSED, never read whole.
//
// verifySnapshot is reachable directly and its result is observable (a faithful over-bound pair used to verify clean).
test('CWK-137 RESIDUAL_REREAD: verifySnapshot does not read an over-bound SOURCE whole -- it reports it unverifiable', (t) => {
  const { dir } = sandbox(t, 'vs-src');
  const snapDir = path.join(dir, 'snap');
  fs.mkdirSync(snapDir);
  const src = path.join(dir, 'src.md');
  fs.writeFileSync(src, 'a'.repeat(MAX_DOC_BYTES + 1));
  fs.writeFileSync(path.join(snapDir, 'f0'), 'small\n'); // the COPY is in bound, so only the SOURCE read can be the over-bound one
  const bad = verifySnapshot(snapDir, [{ snap: 'f0', original: src }]);
  assert.equal(bad.length, 1, JSON.stringify(bad));
  assert.match(bad[0], /unverifiable: source over-bound/, 'the SOURCE is named, not the copy');
});

test('CWK-137 RESIDUAL_REREAD: verifySnapshot does not read an over-bound snapshot COPY whole', (t) => {
  const { dir } = sandbox(t, 'vs-copy');
  const snapDir = path.join(dir, 'snap');
  fs.mkdirSync(snapDir);
  const src = path.join(dir, 'src.md');
  fs.writeFileSync(src, 'small\n');
  fs.writeFileSync(path.join(snapDir, 'f0'), 'a'.repeat(MAX_DOC_BYTES + 1));
  const bad = verifySnapshot(snapDir, [{ snap: 'f0', original: src }]);
  assert.equal(bad.length, 1, JSON.stringify(bad));
  assert.match(bad[0], /unverifiable: copy over-bound/, 'the COPY is named as unbounded-unreadable, not merely "does not match"');
});

test('CWK-137 RESIDUAL_REREAD: verifySnapshot still passes a faithful pair and still catches a corrupted copy and a missing one', (t) => {
  const { dir } = sandbox(t, 'vs-control');
  const snapDir = path.join(dir, 'snap');
  fs.mkdirSync(snapDir);
  const a = path.join(dir, 'a.md');
  const b = path.join(dir, 'b.md');
  fs.writeFileSync(a, 'one\n');
  fs.writeFileSync(b, 'two\n');
  fs.copyFileSync(a, path.join(snapDir, 'f0'));
  fs.copyFileSync(b, path.join(snapDir, 'f1'));
  const manifest = [{ snap: 'f0', original: a }, { snap: 'f1', original: b }];
  assert.deepEqual(verifySnapshot(snapDir, manifest), [], 'a faithful set verifies clean');
  fs.writeFileSync(path.join(snapDir, 'f0'), 'CORRUPTED\n');
  fs.rmSync(path.join(snapDir, 'f1'));
  const bad = verifySnapshot(snapDir, manifest);
  assert.equal(bad.length, 2);
  assert.match(bad[0], /does not match/);
  assert.match(bad[1], /unverifiable/);
});

// applyPlan's two re-reads sit inside the transaction, so the only OBSERVABLE difference is which API reads the target: the
// bounded read opens and reads through a file descriptor, never `fs.readFileSync(<the target>)`. Recorded, not mocked away: the
// call is delegated to the real one, and the run must still succeed (the bounded path did its job, the write verified).
test('CWK-137 RESIDUAL_REREAD: applyPlan re-reads a rewrite target through the BOUNDED read -- never readFileSync on it (external-writer compare, post-write read-back)', (t) => {
  const { dir, project } = sandbox(t, 'reread');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const store = path.join(project, 'memory');
  fs.mkdirSync(store);
  const target = path.join(store, 'note.md');
  fs.writeFileSync(target, 'old\n');
  const orig = fs.readFileSync;
  const seen = [];
  fs.readFileSync = (p, ...rest) => {
    if (path.resolve(String(p)).toLowerCase() === target.toLowerCase()) seen.push(String(p));
    return orig.call(fs, p, ...rest);
  };
  let r;
  try {
    r = applyPlan({ projectRoot: project, roots: [store], sessionId: 't-reread', actions: [{ type: 'rewrite', path: target, content: 'new\n' }] }, { projectRoot: project, home });
  } finally { fs.readFileSync = orig; }
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
  assert.equal(fs.readFileSync(target, 'utf8'), 'new\n', 'the rewrite landed and verified');
  assert.deepEqual(seen, [], 'no unbounded read of the plan target: the staging read, the compare and the read-back are all bounded');
});

test('CWK-137 RESIDUAL_REREAD: the external-writer compare still ABORTS a target that no longer matches its baseline (the bounded read is not a weaker check)', (t) => {
  // The CONTROL for the test above. The compare is what the bounded re-read feeds; it must still refuse a target whose bytes are
  // not the ones the plan was gated against, and leave the file exactly as the foreign writer left it.
  const { dir, project } = sandbox(t, 'baseline');
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const store = path.join(project, 'memory');
  fs.mkdirSync(store);
  const target = path.join(store, 'note.md');
  fs.writeFileSync(target, 'what the writer saw\n');
  const r = applyPlan({
    projectRoot: project, roots: [store], sessionId: 't-baseline',
    actions: [{ type: 'rewrite', path: target, content: 'new\n', expectedOrig: 'what the plan was gated against\n' }],
  }, { projectRoot: project, home });
  assert.equal(r.ok, false, 'a target that no longer matches the baseline the plan was gated on is refused');
  assert.match(String(r.error), /external writer detected/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'what the writer saw\n', 'and left untouched');
});

// ---- fire 10 (CodeQL #43/#44, js/file-system-race): a name swapped between the path check and the open --------------------
// The takeover, the death-log append and writeRepoFile's in-place fallback all vetted a PATH (lstat) and then opened the PATH.
// A concurrent writer that puts something else at the name in between made the open land on a file nobody vetted, and the
// fstat that followed vouched for it (a plain single-link file passes). O_NOFOLLOW stops a swapped-in link on POSIX; Windows has
// none. These tests act between the two calls: `raceOpen` runs `before()` just before a matched open, and a returned path is what
// the open lands on -- exactly what the OS does when the name has become a link to that path -- so the witness is the same on
// every platform, with no privilege needed. The real file-symlink leg is capability-probed and skips visibly where the volume
// refuses one (this box: EPERM without developer mode).
function raceOpen(t, match, before) {
  const realOpen = fs.openSync;
  fs.openSync = (p, flags, ...rest) => {
    let target = p;
    if (match(String(p), flags)) { const r = before(String(p), flags); if (typeof r === 'string') target = r; }
    return realOpen(target, flags, ...rest);
  };
  const restore = () => { fs.openSync = realOpen; };
  t.after(restore);
  return restore;
}
const opensRdwr = (file) => (p, flags) => p === file && typeof flags === 'number' && (flags & 3) === fs.constants.O_RDWR;

test('CodeQL #43/#44: a stale lock whose name becomes a link to another file between the path check and the open is NOT taken over', (t) => {
  const { project, keep } = sandbox(t, 'lockswap');
  const lockPath = path.join(project, '.coalwash.lock');
  fs.writeFileSync(lockPath, 'OLD LOCK BODY');
  const restore = raceOpen(t, opensRdwr(lockPath), () => keep);
  const r = acquireLock(lockPath, { sessionId: 'x', now: Date.now() + OLD_ENOUGH });
  restore();
  assert.equal(r.acquired, false);
  assert.match(String(r.reason), /changed under the takeover/, `reason: ${r.reason}`);
  assert.equal(fs.readFileSync(keep, 'utf8'), KEEP, 'the file the open landed on is byte-identical: it was neither truncated nor rewritten');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'OLD LOCK BODY', 'and the lock the path check vetted was not rewritten either');
});

test('CodeQL #43/#44: a stale lock renamed away and ANOTHER plain file renamed to its name before the open is NOT taken over (the stale verdict belongs to one inode)', (t) => {
  const { project } = sandbox(t, 'lockother');
  const lockPath = path.join(project, '.coalwash.lock');
  const other = path.join(project, 'someone-elses.file');
  fs.writeFileSync(lockPath, 'OLD LOCK BODY');
  fs.writeFileSync(other, 'someone else\n');
  const restore = raceOpen(t, opensRdwr(lockPath), () => { fs.renameSync(other, lockPath); });
  const r = acquireLock(lockPath, { sessionId: 'x', now: Date.now() + OLD_ENOUGH });
  restore();
  assert.equal(r.acquired, false, `reason: ${r.reason}`);
  assert.match(String(r.reason), /changed under the takeover/, `reason: ${r.reason}`);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'someone else\n', 'the file now at the name was judged by nobody and is byte-identical');
});

test('CodeQL #43/#44: a REAL file symlink swapped in at the name before the open is not taken over, and its target is untouched', (t) => {
  const { project, keep } = sandbox(t, 'locksymswap');
  const lockPath = path.join(project, '.coalwash.lock');
  const swapIn = path.join(project, 'swap.link');
  if (!fileLink(keep, swapIn)) { t.skip('this volume cannot make a file symlink (CI ubuntu/macOS legs run it; the simulated-follow tests above run everywhere)'); return; }
  fs.writeFileSync(lockPath, 'OLD LOCK BODY');
  const restore = raceOpen(t, opensRdwr(lockPath), () => { fs.renameSync(swapIn, lockPath); });
  const r = acquireLock(lockPath, { sessionId: 'x', now: Date.now() + OLD_ENOUGH });
  restore();
  assert.equal(r.acquired, false, `reason: ${r.reason}`);
  assert.equal(fs.readFileSync(keep, 'utf8'), KEEP, 'the symlink target is byte-identical');
});

// The post-open path check has its own leg: a name that turns into a link AFTER the open, with the handle still on the file the
// first check vetted, is caught by the second lstat's KIND, not by inode arithmetic. `lstatSaysLinkAfterFirst` lets the first
// lstat of the path through and answers every later one as a link with the same identity numbers.
function lstatSaysLinkAfterFirst(t, file) {
  const realLstat = fs.lstatSync;
  let seen = 0;
  fs.lstatSync = (p, ...rest) => {
    const s = realLstat(p, ...rest);
    if (String(p) !== file || ++seen < 2) return s;
    const view = Object.create(s);
    view.isSymbolicLink = () => true;
    return view;
  };
  const restore = () => { fs.lstatSync = realLstat; };
  t.after(restore);
  return restore;
}

test('CodeQL #43/#44: a name that reads as a link on the check AFTER the open is refused as not a plain file, and the lock is not rewritten', (t) => {
  const { project } = sandbox(t, 'lockpostlink');
  const lockPath = path.join(project, '.coalwash.lock');
  fs.writeFileSync(lockPath, 'OLD LOCK BODY');
  const restore = lstatSaysLinkAfterFirst(t, lockPath);
  const r = acquireLock(lockPath, { sessionId: 'x', now: Date.now() + OLD_ENOUGH });
  restore();
  assert.equal(r.acquired, false);
  assert.match(String(r.reason), /not a plain file/, `reason: ${r.reason}`);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'OLD LOCK BODY');
});

test('CodeQL #43/#44: a filesystem that reports NO file identity cannot prove the handle is the vetted file, so the takeover defers and says why', (t) => {
  const { project } = sandbox(t, 'lockino0');
  const lockPath = path.join(project, '.coalwash.lock');
  fs.writeFileSync(lockPath, 'OLD LOCK BODY');
  const restore = fakeHandleStat(t, opensRdwr(lockPath), (s) => { s.ino = 0n; });
  const r = acquireLock(lockPath, { sessionId: 'x', now: Date.now() + OLD_ENOUGH });
  restore();
  assert.equal(r.acquired, false);
  assert.match(String(r.reason), /no file identity/, `reason: ${r.reason}`);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), 'OLD LOCK BODY', 'the lock was neither truncated nor rewritten');
});

test('CodeQL #43/#44: a FRESH lock that is a second name for another file is reported as not a plain file, before any open, and that file is untouched', (t) => {
  const { project, keep } = sandbox(t, 'lockfreshhard');
  const lockPath = path.join(project, '.coalwash.lock');
  try { fs.linkSync(keep, lockPath); } catch { t.skip('this volume cannot make a hard link'); return; }
  const r = acquireLock(lockPath, { sessionId: 'x', now: Date.now() });
  assert.equal(r.acquired, false);
  assert.match(String(r.reason), /not a plain file/, `reason: ${r.reason} (the message that tells the user to remove it by hand, not the generic "another run holds the store")`);
  assert.equal(fs.readFileSync(keep, 'utf8'), KEEP, 'the other name of the lock is byte-identical');
});

test('CodeQL #43/#44 sibling: the death-log append does not write to the file its open landed on when the name was swapped after the path check', (t) => {
  const { project, keep } = sandbox(t, 'logswap');
  const { now, logPath } = binWithOneOldItem(project, 'y.md');
  fs.writeFileSync(logPath, '');
  const restore = raceOpen(t, (p, flags) => p === logPath && typeof flags === 'number' && (flags & fs.constants.O_APPEND) !== 0, () => keep);
  const swept = sweepFatBin(project, { now });
  restore();
  assert.equal(swept.destroyed, 1, 'the sweep itself is not blocked by the refused certificate');
  assert.equal(fs.readFileSync(keep, 'utf8'), KEEP, 'nothing was appended to the file the open landed on');
  assert.equal(fs.readFileSync(logPath, 'utf8'), '', 'nor to the log the path check vetted');
});

// writeRepoFile's in-place fallback runs only when the rename fails (Windows: a held file gives EPERM). `renameFails` forces it.
function renameFails(t) {
  const realRename = fs.renameSync;
  fs.renameSync = () => { const e = new Error('EPERM: operation not permitted, rename'); e.code = 'EPERM'; throw e; };
  const restore = () => { fs.renameSync = realRename; };
  t.after(restore);
  return restore;
}

test('CodeQL #43/#44 sibling: writeRepoFile falls back to an in-place write for a plain single-link file when the rename fails (the control for the swap test below)', (t) => {
  const { project } = sandbox(t, 'wrfplain');
  const target = path.join(project, 'cfg.json');
  // 29hz fire 803 (CWK2-069 (c)): the old content is LONGER than the new, so the exact-bytes assert below also proves the fallback
  // truncates first. MUTANT: delete the fs.ftruncateSync(o.fd, 0) line in writeRepoFile -- this test must go red (a stale tail).
  fs.writeFileSync(target, 'OLD CONTENT, LONGER THAN THE NEW BYTES WRITTEN OVER IT');
  const restore = renameFails(t);
  writeRepoFile(target, 'NEW BYTES', project);
  restore();
  assert.equal(fs.readFileSync(target, 'utf8'), 'NEW BYTES', 'the in-place fallback wrote through the verified handle');
  assert.deepEqual(fs.readdirSync(project).sort(), ['cfg.json'], 'and left no temp file behind');
});

// 29hz fire 803 (CWK2-069 (b), the class fix of CoalMine 02dff20): a write that throws partway (a full disk) leaves no temp file
// behind, and the caller gets the original error.
test('CWK2-069: writeRepoFile, a write that throws mid-flight removes its temp and rethrows the original error (ENOSPC)', (t) => {
  const { project } = sandbox(t, 'wrfnospc');
  const target = path.join(project, 'cfg.json');
  fs.writeFileSync(target, 'OLD');
  const real = fs.writeFileSync;
  // A disk that fills mid-write: two bytes land in the temp (by path or by its fd), then the write throws.
  fs.writeFileSync = function patched(p, data, ...r) {
    if (typeof p !== 'number' && !String(p).includes('.coalwash-tmp-')) return real.call(fs, p, data, ...r);
    real.call(fs, p, String(data).slice(0, 2), ...r);
    throw Object.assign(new Error('ENOSPC: simulated'), { code: 'ENOSPC' });
  };
  const restore = () => { fs.writeFileSync = real; };
  t.after(restore);
  assert.throws(() => writeRepoFile(target, 'NEW', project), (e) => e.code === 'ENOSPC' && e.message === 'ENOSPC: simulated', 'the original error');
  restore();
  assert.deepEqual(fs.readdirSync(project).sort(), ['cfg.json'], 'no *.coalwash-tmp-* file is left behind');
  assert.equal(fs.readFileSync(target, 'utf8'), 'OLD', 'the target bytes are unchanged');
});

test('CodeQL #43/#44 sibling: writeRepoFile\'s in-place fallback does not write to the file its open landed on when the name was swapped after the check', (t) => {
  const { project, keep } = sandbox(t, 'wrfswap');
  const target = path.join(project, 'cfg.json');
  fs.writeFileSync(target, 'OLD');
  const restoreRename = renameFails(t);
  const restoreOpen = raceOpen(t, (p, flags) => p === target && typeof flags === 'number' && (flags & 3) === fs.constants.O_WRONLY, () => keep);
  assert.throws(() => writeRepoFile(target, 'NEW BYTES', project), { code: 'EPERM' }, 'the original rename error is what the caller sees');
  restoreOpen();
  restoreRename();
  assert.equal(fs.readFileSync(keep, 'utf8'), KEEP, 'the file the open landed on is byte-identical');
  assert.equal(fs.readFileSync(target, 'utf8'), 'OLD', 'and the target was not rewritten either');
});

// CWK2-048 (the chief's ruling (a), CoalLedger's exemplar 31a1c3f + ed36168): a project config write refuses a link or
// junction at ANY folder between the project root and the target's folder, WHEREVER it points, a link that stays inside the
// project included, and makes nothing at the place the link names. Fire 77 measured the gap (leg E): `.claude` a junction to
// `project/inner`, and the write landed at `project/inner/coal/coalwash.json`. The root itself is not walked.
const insideLinkTarget = (project) => path.join(project, '.claude', 'coal', 'coalwash.json');
function insideLinkLeg(t, label, at) {
  const sb = sandbox(t, label);
  const inner = path.join(sb.project, 'inner');
  fs.mkdirSync(inner);
  if (at.length > 1) fs.mkdirSync(path.join(sb.project, ...at.slice(0, -1)), { recursive: true });
  if (!dirLink(inner, path.join(sb.project, ...at))) { t.skip('this volume cannot make a directory link'); return null; }
  return { ...sb, inner };
}

test('CWK2-048: a project write through a `.claude` link that points INSIDE the project is refused, and nothing is made at the link target', (t) => {
  const sb = insideLinkLeg(t, 'in-claude', ['.claude']);
  if (!sb) return;
  assert.throws(() => writeRepoFile(insideLinkTarget(sb.project), '{}\n', sb.project), { code: 'COALWASH_WRITE_REFUSED', message: /is a link/, folder: path.join(sb.project, '.claude') }, 'a link on the way is refused wherever it points, and the error carries the folder');
  assert.deepEqual(fs.readdirSync(sb.inner), [], 'no `coal` folder and no config appear in the folder the link names');
});

test('CWK2-048: a project write through a `.claude/coal` link that points INSIDE the project is refused, and nothing is written at the link target', (t) => {
  const sb = insideLinkLeg(t, 'in-coal', ['.claude', 'coal']);
  if (!sb) return;
  assert.throws(() => writeRepoFile(insideLinkTarget(sb.project), '{}\n', sb.project), { code: 'COALWASH_WRITE_REFUSED', message: /is a link/ }, 'the link at the target folder itself is refused, by name');
  assert.deepEqual(fs.readdirSync(sb.inner), [], 'no config and no temp file land in the folder the link names');
});

test('CWK2-048: a `.claude` DIRECTORY SYMLINK (not a junction) that points inside the project is refused too', (t) => {
  const sb = sandbox(t, 'in-dirsym');
  const inner = path.join(sb.project, 'inner');
  fs.mkdirSync(inner);
  try { fs.symlinkSync(inner, path.join(sb.project, '.claude'), 'dir'); } catch (e) { t.skip(`no directory symlink here (${(e && e.code) || e})`); return; }
  assert.throws(() => writeRepoFile(insideLinkTarget(sb.project), '{}\n', sb.project), RepoWriteRefused);
  assert.deepEqual(fs.readdirSync(inner), []);
});

test('CWK2-048: a `.claude` link that points OUTSIDE the project is still refused, and the outside folder keeps only its own file', (t) => {
  const sb = sandbox(t, 'out-claude');
  if (!dirLink(sb.outside, path.join(sb.project, '.claude'))) { t.skip('this volume cannot make a directory link'); return; }
  assert.throws(() => writeRepoFile(insideLinkTarget(sb.project), '{}\n', sb.project), RepoWriteRefused);
  assert.deepEqual(fs.readdirSync(sb.outside), ['keep.txt']);
  assert.equal(fs.readFileSync(sb.keep, 'utf8'), KEEP);
});

test('CWK2-048: the plain cases still write: missing parents are made as real folders, and an existing real chain is used as is', (t) => {
  const { project } = sandbox(t, 'plain');
  const target = insideLinkTarget(project);
  writeRepoFile(target, 'ONE\n', project);
  assert.equal(fs.readFileSync(target, 'utf8'), 'ONE\n', 'missing `.claude/coal` made, the config written');
  for (const p of [path.join(project, '.claude'), path.join(project, '.claude', 'coal')]) {
    const st = fs.lstatSync(p);
    assert.ok(st.isDirectory() && !st.isSymbolicLink(), `${p} is a real folder`);
  }
  writeRepoFile(target, 'TWO\n', project);
  assert.equal(fs.readFileSync(target, 'utf8'), 'TWO\n', 'the existing real chain is written again');
  writeRepoFile(path.join(project, '.coalwash.json'), 'ROOT\n', project);
  assert.equal(fs.readFileSync(path.join(project, '.coalwash.json'), 'utf8'), 'ROOT\n', 'a file directly in the root needs no walk');
});

test('CWK2-048: mkdirRepoParents tests the FIRST path segment for an escape, never a lexical prefix: a real `..cfg` folder passes, a sibling outside is refused and nothing is made', async (t) => {
  const { mkdirRepoParents } = await import('./repo-fs.mjs');
  assert.equal(typeof mkdirRepoParents, 'function', 'repo-fs.mjs exports mkdirRepoParents');
  const { project, outside } = sandbox(t, 'escape');
  mkdirRepoParents(path.join(project, '..cfg', 'coal'), project);
  assert.ok(fs.lstatSync(path.join(project, '..cfg', 'coal')).isDirectory(), 'a child folder whose name starts with `..` is inside the project');
  assert.throws(() => mkdirRepoParents(path.join(outside, 'made'), project), RepoWriteRefused, 'a folder beside the project is outside it');
  assert.deepEqual(fs.readdirSync(outside), ['keep.txt'], 'and nothing is made there');
  mkdirRepoParents(project, project);
  const st = fs.lstatSync(path.join(project, '..cfg'));
  assert.ok(st.isDirectory() && !st.isSymbolicLink());
});

test('CWK2-048: mkdirRepoParents refuses a FILE where a folder is needed, and makes nothing past it', async (t) => {
  const { mkdirRepoParents } = await import('./repo-fs.mjs');
  const { project } = sandbox(t, 'notdir');
  fs.writeFileSync(path.join(project, '.claude'), 'a file\n');
  assert.throws(() => mkdirRepoParents(path.join(project, '.claude', 'coal'), project), { code: 'COALWASH_WRITE_REFUSED', message: /exists and is not a directory/, folder: path.join(project, '.claude') }, 'the reason names the file in the way, and the error carries it');
  assert.equal(fs.readFileSync(path.join(project, '.claude'), 'utf8'), 'a file\n');
});

test('CWK2-048: mkdirRepoParents with no root (the user\'s own global file) makes the whole chain as before', async (t) => {
  const { mkdirRepoParents } = await import('./repo-fs.mjs');
  const { dir } = sandbox(t, 'nullroot');
  mkdirRepoParents(path.join(dir, 'a', 'b', 'c'), null);
  assert.ok(fs.lstatSync(path.join(dir, 'a', 'b', 'c')).isDirectory());
});

// L83-2 (INSPECT 83): the two survivors of the fire-80 table that a test can reach.
test('CWK2-048 L83-2: a folder on ANOTHER DRIVE is outside the project root, refused by name, and nothing is made (probed: path.relative yields an absolute path)', async (t) => {
  const { mkdirRepoParents } = await import('./repo-fs.mjs');
  const { project } = sandbox(t, 'xdrive');
  const other = 'Z:' + path.sep + 'cw-x';
  if (!path.isAbsolute(path.relative(project, other))) { t.skip('path.relative never yields an absolute path here (no drive letters)'); return; }
  assert.throws(() => mkdirRepoParents(other, project), { code: 'COALWASH_WRITE_REFUSED', message: /is outside the project root/ });
  assert.deepEqual(fs.readdirSync(project), [], 'nothing is made inside the project either');
  assert.equal(fs.existsSync(other), false);
});

test('CWK2-048 L83-2: a project root REACHED THROUGH A LINK still takes a write at the root itself (the root is never walked)', (t) => {
  const { dir } = sandbox(t, 'linkroot');
  const real = path.join(dir, 'real-project');
  fs.mkdirSync(real);
  const viaLink = path.join(dir, 'project-link');
  if (!dirLink(real, viaLink)) { t.skip('this volume cannot make a directory link'); return; }
  writeRepoFile(path.join(viaLink, '.coalwash.json'), 'AT ROOT\n', viaLink);
  assert.equal(fs.readFileSync(path.join(real, '.coalwash.json'), 'utf8'), 'AT ROOT\n', 'the write lands in the folder the root link names');
});

// R86-1 (RE-INSPECT 86): a folder refused by the CONTAINMENT check (before the walk) carries the folder and its cause too,
// and checkRepoWriteTarget's string reason stays byte-identical for its callers.
test('R86-1: a `.claude` link that resolves OUTSIDE the project is refused carrying that link as the folder (kind link); the string reason is unchanged', async (t) => {
  const { checkRepoWriteTarget } = await import('./repo-fs.mjs');
  const sb = sandbox(t, 'r86-out');
  const at = path.join(sb.project, '.claude');
  if (!dirLink(sb.outside, at)) { t.skip('this volume cannot make a directory link'); return; }
  const target = insideLinkTarget(sb.project);
  assert.equal(checkRepoWriteTarget(target, sb.project), `${at} resolves to ${sb.outside}, outside ${sb.project}`);
  assert.throws(() => writeRepoFile(target, '{}\n', sb.project), { code: 'COALWASH_WRITE_REFUSED', message: `${at} resolves to ${sb.outside}, outside ${sb.project}`, folder: at, kind: 'link' });
  assert.deepEqual(fs.readdirSync(sb.outside), ['keep.txt']);
});

test('R86-1: a DANGLING `.claude` link is refused carrying that link as the folder (kind link); the string reason is unchanged', async (t) => {
  const { checkRepoWriteTarget } = await import('./repo-fs.mjs');
  const sb = sandbox(t, 'r86-dang');
  const gone = path.join(sb.dir, 'gone');
  fs.mkdirSync(gone);
  const at = path.join(sb.project, '.claude');
  if (!dirLink(gone, at)) { t.skip('this volume cannot make a directory link'); return; }
  fs.rmdirSync(gone);
  const target = insideLinkTarget(sb.project);
  assert.equal(checkRepoWriteTarget(target, sb.project), `${at} does not resolve`);
  assert.throws(() => writeRepoFile(target, '{}\n', sb.project), { code: 'COALWASH_WRITE_REFUSED', message: `${at} does not resolve`, folder: at, kind: 'link' });
});

test('R86-1: the walk\'s refusals carry their kind: a link and a file in the way, and a sibling outside the root', async (t) => {
  const { mkdirRepoParents } = await import('./repo-fs.mjs');
  const sb = insideLinkLeg(t, 'r86-walk', ['.claude']);
  if (!sb) return;
  assert.throws(() => mkdirRepoParents(path.join(sb.project, '.claude', 'coal'), sb.project), { folder: path.join(sb.project, '.claude'), kind: 'link' });
  const { project, outside } = sandbox(t, 'r86-walk2');
  fs.writeFileSync(path.join(project, '.claude'), 'x');
  assert.throws(() => mkdirRepoParents(path.join(project, '.claude', 'coal'), project), { folder: path.join(project, '.claude'), kind: 'not-dir' });
  assert.throws(() => mkdirRepoParents(path.join(outside, 'x'), project), { folder: path.join(outside, 'x'), kind: 'escape' });
});

// R89-1 (RE-INSPECT 89): in every leg above the link IS the nearest existing ancestor. Here `.claude` links to an outside folder that
// already holds `coal/`, so the nearest existing ancestor of the target folder is `.claude/coal`, a real folder inside the link's
// target, and the folder to fix must still be the FIRST link, `.claude`.
test('R89-1: when the first link differs from the nearest existing ancestor, the refusal names the first link (kind link), never the ancestor', async (t) => {
  const sb = sandbox(t, 'r89-anc');
  fs.mkdirSync(path.join(sb.outside, 'coal'));
  const at = path.join(sb.project, '.claude');
  if (!dirLink(sb.outside, at)) { t.skip('this volume cannot make a directory link'); return; }
  assert.ok(fs.existsSync(path.join(at, 'coal')), 'the premise: the nearest existing ancestor is .claude/coal, past the link');
  assert.throws(() => writeRepoFile(insideLinkTarget(sb.project), '{}\n', sb.project), { code: 'COALWASH_WRITE_REFUSED', folder: at, kind: 'link' });
  assert.deepEqual(fs.readdirSync(sb.outside).sort(), ['coal', 'keep.txt']);
  assert.deepEqual(fs.readdirSync(path.join(sb.outside, 'coal')), [], 'nothing is written through the link');
});

test('CWK2-051: escapesRoot tests the FIRST path segment: ..x and ..cfg are inside, .. and ../a and an absolute path are outside', () => {
  assert.strictEqual(escapesRoot('..x'), false);
  assert.strictEqual(escapesRoot(path.join('..cfg', 'a')), false);
  assert.strictEqual(escapesRoot('..'), true);
  assert.strictEqual(escapesRoot(path.join('..', 'a')), true);
  assert.strictEqual(escapesRoot(path.resolve('/abs')), true);
});

// 29k build 460 (RED first, F452-B): a bin lock whose release fails is reported by the sweep, and by recordBinItem through onLockLeft.
test('F452-B sweepFatBin reports a bin lock its release could not remove, with the bin lock\'s own 5 s window', (t) => {
  const { project } = sandbox(t, 'binlockrel');
  const { now } = binWithOneOldItem(project, 'notes/old.md');
  const binLock = path.join(project, '.claude', 'coalwash', FAT_BIN_NAME, '.bin.lock');
  const real = fs.rmSync;
  const want = path.resolve(binLock);
  fs.rmSync = function patched(p, ...rest) {
    if (path.resolve(String(p)) === want) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return real.call(fs, p, ...rest);
  };
  try {
    const r = sweepFatBin(project, { now });
    assert.equal(r.destroyed, 1, 'the sweep ran');
    assert.ok(r.lockLeft && r.lockLeft.includes(`The lock file ${binLock} could not be removed (EBUSY), so it was left in place`), JSON.stringify(r));
    assert.ok(r.lockLeft.includes('(5 s)'), `the wait is the bin lock's own 5 s window: ${r.lockLeft}`);
  } finally { fs.rmSync = real; }
});

test('F452-B recordBinItem hands a bin lock whose release failed to its caller through onLockLeft, and keeps the item', (t) => {
  const { project } = sandbox(t, 'binnoterel');
  const binLock = path.join(project, '.claude', 'coalwash', FAT_BIN_NAME, '.bin.lock');
  const real = fs.rmSync;
  const want = path.resolve(binLock);
  fs.rmSync = function patched(p, ...rest) {
    if (path.resolve(String(p)) === want) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return real.call(fs, p, ...rest);
  };
  const notes = [];
  try {
    const id = recordBinItem(project, FAT_BIN_NAME, { content: 'x', original: 'x.md', now: Date.now(), onLockLeft: (n) => notes.push(n) });
    assert.ok(id, 'the item was saved: a release failure does not undo it');
    assert.equal(notes.length, 1, JSON.stringify(notes));
    assert.ok(notes[0].includes(`The lock file ${binLock} could not be removed (EBUSY), so it was left in place`), notes[0]);
  } finally { fs.rmSync = real; }
});

// 29k fire 463 (F452-B2, RED first): a sweep that throws inside its locked section still reports a bin lock its release could not remove.
test('F452-B2 a sweep that throws inside its locked section still names a bin lock its release could not remove', (t) => {
  const { project } = sandbox(t, 'binthrow');
  const { now } = binWithOneOldItem(project, 'notes/old.md');
  const binLock = path.join(project, '.claude', 'coalwash', FAT_BIN_NAME, '.bin.lock');
  const real = fs.rmSync;
  const want = path.resolve(binLock);
  fs.rmSync = function patched(p, ...rest) {
    if (path.resolve(String(p)) === want) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return real.call(fs, p, ...rest);
  };
  tailHooks.beforeSweepPlan = () => { throw new Error('simulated failure inside the locked sweep'); };
  try {
    const r = sweepFatBin(project, { now });
    assert.equal(r.destroyed, 0, 'the sweep threw, so nothing was destroyed');
    assert.ok(r.lockLeft && r.lockLeft.includes(`The lock file ${binLock} could not be removed (EBUSY), so it was left in place`), `the throw path keeps the note: ${JSON.stringify(r)}`);
  } finally { tailHooks.beforeSweepPlan = null; fs.rmSync = real; }
});

// 29n fire 470 (T-F row 48): replaceFile honours the mode it is given, 0600 by default (the seam is the write call).
import { replaceFile as f470Replace } from './repo-fs.mjs';

// 29hz fire 803 (CWK2-069 (b)): the seam moved from the write call to the open call, where the temp is now created (the open and the
// write are separate); the property is unchanged: the mode each temp is created with.
test('F470-f replaceFile creates its temp with the mode it is given, 0600 by default (the seam is the open call)', () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rf-f470f-')));
  const realOpen = fs.openSync;
  const modes = [];
  fs.openSync = function patched(p, flags, mode, ...rest) {
    if (flags === 'wx' && String(p).includes('.coalwash-tmp-')) modes.push(mode);
    return realOpen.call(fs, p, flags, mode, ...rest);
  };
  try {
    f470Replace(path.join(dir, 'a.txt'), 'x');
    f470Replace(path.join(dir, 'b.txt'), 'y', 0o640);
    assert.deepStrictEqual(modes, [0o600, 0o640], `the mode each temp is created with: ${JSON.stringify(modes)}`);
  } finally { fs.openSync = realOpen; fs.rmSync(dir, { recursive: true, force: true }); }
});

// 29n fire 473 (F472-2, RED first): the bin blob and index are created at 0600 (the seam is the open and write calls).
import { recordBinItem as f472Bin, FAT_BIN_NAME as f472Fat } from './tailings.mjs';

test('F472-2 the bin blob and index are created at 0600 (the seam is the open and write calls)', () => {
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bin-f472-')));
  const realOpen = fs.openSync;
  const realWrite = fs.writeFileSync;
  const made = [];
  const skip = (p) => /\.gitignore$|\.lock$/.test(String(p));
  fs.openSync = function patched(p, flags, mode, ...rest) {
    if (String(flags) === 'wx' && !skip(p)) made.push({ at: 'open', mode });
    return realOpen.call(fs, p, flags, mode, ...rest);
  };
  fs.writeFileSync = function patched(p, data, o, ...rest) {
    if (o && typeof o === 'object' && o.flag === 'wx' && !skip(p)) made.push({ at: 'write', mode: o.mode });
    return realWrite.call(fs, p, data, o, ...rest);
  };
  try {
    f472Bin(proj, f472Fat, { content: 'alpha', original: path.join(proj, 'a.md'), now: Date.now() });
    assert.ok(made.length >= 2, `the blob and the index were both created: ${JSON.stringify(made)}`);
    assert.deepStrictEqual(made.filter((m) => m.mode !== 0o600), [], `every bin writer is created at 0600: ${JSON.stringify(made)}`);
  } finally { fs.openSync = realOpen; fs.writeFileSync = realWrite; fs.rmSync(proj, { recursive: true, force: true }); }
});

// 29ib fire 807 (INSPECT 806 L806-2): the EEXIST branch of replaceFile. A file already standing at our temp name is not ours: the
// write is refused in words naming it, and that file is never removed or changed. MUTANTS: the branch unlinks it, or rethrows raw.
test('L806-2: replaceFile refuses in words when its temp name is taken, and leaves that file untouched', (t) => {
  const { project } = sandbox(t, 'eexist');
  const target = path.join(project, 'cfg.json');
  fs.writeFileSync(target, 'OLD');
  const realOpen = fs.openSync;
  let planted = null;
  fs.openSync = function patched(p, flags, ...r) {
    if (flags === 'wx' && String(p).includes('.coalwash-tmp-')) {
      planted = String(p);
      realOpen.call(fs, planted, 'w'); // a file someone else left at exactly this name
      fs.writeFileSync(planted, 'PLANTED');
      throw Object.assign(new Error(`EEXIST: file already exists, open '${p}'`), { code: 'EEXIST' });
    }
    return realOpen.call(fs, p, flags, ...r);
  };
  t.after(() => { fs.openSync = realOpen; });
  assert.throws(() => writeRepoFile(target, 'NEW', project), (e) => e instanceof RepoWriteRefused && e.message.includes(planted) && /remove/.test(e.message));
  fs.openSync = realOpen;
  assert.equal(fs.readFileSync(planted, 'utf8'), 'PLANTED', 'the planted file is not ours, so it is unchanged');
  assert.equal(fs.readFileSync(target, 'utf8'), 'OLD');
});

// 29ib fire 807 (INSPECT 806 L806-5, the class of CWK2-069 at four more sites): a temp written in one call (`writeFileSync(tmp, ...,
// 'wx')`) that throws part-way stays on disk. Each site now goes through writeOwnTemp, which removes its own temp and rethrows.
// The stub tracks fd -> path so a write by fd is matched to the temp it writes.
function throwingTempWrites(t, re) {
  const realOpen = fs.openSync;
  const realWrite = fs.writeFileSync;
  const fdPath = new Map();
  let hits = 0;
  fs.openSync = function patched(p, ...r) { const fd = realOpen.call(fs, p, ...r); fdPath.set(fd, String(p)); return fd; };
  fs.writeFileSync = function patched(p, data, ...r) {
    const name = typeof p === 'number' ? fdPath.get(p) || '' : String(p);
    if (!re.test(name)) return realWrite.call(fs, p, data, ...r);
    hits++;
    realWrite.call(fs, p, String(data).slice(0, 2), ...r);
    throw Object.assign(new Error('ENOSPC: simulated'), { code: 'ENOSPC' });
  };
  const restore = () => { fs.openSync = realOpen; fs.writeFileSync = realWrite; };
  t.after(restore);
  return { restore, hits: () => hits };
}
function tempsUnder(dir) {
  const out = [];
  const walk = (d) => { let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.[0-9a-f]{24}\.tmp$/.test(e.name)) out.push(p); } };
  walk(dir);
  return out.sort();
}
import { setLeanFloor as l5Floor, oldStatePath as l5Old } from './caliper.mjs';

test('L806-5 keeps.mjs: a keeps write that throws part-way leaves no temp', (t) => {
  const { dir, project } = sandbox(t, 'l5keeps');
  const w = throwingTempWrites(t, /keeps\.json\.[0-9a-f]{24}\.tmp$/);
  const out = recordKeep(project, { target: 'a.md', reason: 'r' });
  w.restore();
  assert.ok(w.hits() > 0 && out && out.ok === false, JSON.stringify(out));
  assert.deepEqual(tempsUnder(dir), []);
});

test('L806-5 tailings.mjs: a bin index write that throws part-way leaves no temp', (t) => {
  const { dir, project } = sandbox(t, 'l5bin');
  const w = throwingTempWrites(t, /index\.json\.[0-9a-f]{24}\.tmp$/);
  try { recordBinItem(project, FAT_BIN_NAME, { content: 'cut text', original: 'a.md' }); } catch { /* the outcome is not the point */ }
  w.restore();
  assert.ok(w.hits() > 0);
  assert.deepEqual(tempsUnder(dir), []);
});

test('L806-5 caliper.mjs saveState: a state write that throws part-way leaves no temp', (t) => {
  const { dir, project } = sandbox(t, 'l5state');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  // no slug folder in this fixture, so the state lands at the fallback `coal/coalwash/state-<slug>.json`
  const w = throwingTempWrites(t, /coalwash[\\/]state-[^\\/]*\.json\.[0-9a-f]{24}\.tmp$/);
  try { l5Floor(home, project, 1000); } catch { /* fail-silent or not, the temp is the point */ }
  w.restore();
  assert.ok(w.hits() > 0);
  assert.deepEqual(tempsUnder(dir), []);
});

test('L806-5 caliper.mjs legacy-file migration: a rewrite that throws part-way leaves no temp', (t) => {
  const { dir, project, outside } = sandbox(t, 'l5legacy');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  // two live entries, so the migration rewrites the legacy file instead of removing it
  fs.writeFileSync(l5Old(home), JSON.stringify({ projects: { [path.resolve(project)]: {}, [path.resolve(outside)]: {} } }));
  const w = throwingTempWrites(t, /\.coalwash-state\.json\.[0-9a-f]{24}\.tmp$/);
  try { l5Floor(home, project, 1000); } catch { /* fail-silent by design */ }
  w.restore();
  assert.ok(w.hits() > 0, 'the migration reached its rewrite');
  assert.deepEqual(tempsUnder(dir), []);
});
// 29ig fire 813 (RE-CHECK 808 L808-2, the rename leg of the L806-5 class): a rename refused after the temp is written (Windows EPERM,
// a target another program holds) leaves no temp: the site removes its own temp and rethrows, as keeps.mjs and replaceFile do.
function refusedRenames(t, re) {
  const real = fs.renameSync;
  let hits = 0;
  fs.renameSync = function patched(from, ...r) {
    if (!re.test(String(from))) return real.call(fs, from, ...r);
    hits++;
    throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}'`), { code: 'EPERM' });
  };
  const restore = () => { fs.renameSync = real; };
  t.after(restore);
  return { restore, hits: () => hits };
}

test('L808-2 tailings.mjs: a bin index rename that is refused leaves no temp', (t) => {
  const { dir, project } = sandbox(t, 'l8bin');
  const w = refusedRenames(t, /index\.json\.[0-9a-f]{24}\.tmp$/);
  try { recordBinItem(project, FAT_BIN_NAME, { content: 'cut text', original: 'a.md' }); } catch { /* the outcome is not the point */ }
  w.restore();
  assert.ok(w.hits() > 0);
  assert.deepEqual(tempsUnder(dir), []);
});

test('L808-2 caliper.mjs saveState: a state rename that is refused leaves no temp', (t) => {
  const { dir, project } = sandbox(t, 'l8state');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const w = refusedRenames(t, /coalwash[\\/]state-[^\\/]*\.json\.[0-9a-f]{24}\.tmp$/);
  try { l5Floor(home, project, 1000); } catch { /* fail-silent or not, the temp is the point */ }
  w.restore();
  assert.ok(w.hits() > 0);
  assert.deepEqual(tempsUnder(dir), []);
});

test('L808-2 caliper.mjs legacy-file migration: a rename that is refused leaves no temp', (t) => {
  const { dir, project, outside } = sandbox(t, 'l8legacy');
  const home = path.join(dir, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(l5Old(home), JSON.stringify({ projects: { [path.resolve(project)]: {}, [path.resolve(outside)]: {} } }));
  const w = refusedRenames(t, /\.coalwash-state\.json\.[0-9a-f]{24}\.tmp$/);
  try { l5Floor(home, project, 1000); } catch { /* fail-silent by design */ }
  w.restore();
  assert.ok(w.hits() > 0, 'the migration reached its rename');
  assert.deepEqual(tempsUnder(dir), []);
});

// Z, T-RD-0444 (29mm item Z, inspect-906 §5 D2): a target that exists as a file with no write bit (mode & 0o222 === 0; on Windows the
// read-only attribute, which Node reports as 0o444) is REFUSED BY NAME before the temp exists, and its mode is kept. On POSIX the
// rename over it used to replace it as 0600; on Windows the rename and the in-place fallback failed with a bare EPERM. The test
// asserts on the MODE, never on EACCES (root ignores the bit), and needs no non-root user, since the check reads the mode itself.
test('T-RD-0444: writeRepoFile refuses a read-only target by name before any temp, the file and its mode kept', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-0444-')));
  t.after(() => { try { fs.chmodSync(path.join(root, 'cfg.json'), 0o644); } catch { /* absent */ } fs.rmSync(root, { recursive: true, force: true }); });
  const target = path.join(root, 'cfg.json');
  fs.writeFileSync(target, '{"keep":"me"}\n');
  fs.chmodSync(target, 0o444);
  const mode = fs.statSync(target).mode & 0o777;
  assert.strictEqual(mode & 0o222, 0, 'the fixture has no write bit');
  let err = null;
  try { writeRepoFile(target, '{"replaced":true}\n', root); } catch (e) { err = e; }
  assert.ok(err instanceof RepoWriteRefused, 'refused by name, never a bare I/O error: ' + (err && (err.code || err.message)));
  assert.strictEqual(err.kind, 'read-only');
  assert.match(err.message, /read-only/);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), '{"keep":"me"}\n', 'the file is unchanged');
  assert.strictEqual(fs.statSync(target).mode & 0o777, mode, 'its mode is kept');
  assert.deepStrictEqual(fs.readdirSync(root).filter((n) => n.includes('coalwash-tmp')), [], 'no temp was made');
});
test('T-RD-0444: a target that cannot be inspected is refused with a file sentence, "could not be inspected"', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-0444i-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = path.resolve(path.join(root, 'cfg.json'));
  fs.writeFileSync(target, '{}\n');
  const realLstat = fs.lstatSync;
  fs.lstatSync = function (p, ...rest) {
    if (path.resolve(String(p)) === target) { const e = new Error(`EPERM: lstat '${p}'`); e.code = 'EPERM'; throw e; }
    return realLstat.call(fs, p, ...rest);
  };
  let err = null;
  try { writeRepoFile(target, 'x', root); } catch (e) { err = e; } finally { fs.lstatSync = realLstat; }
  assert.ok(err instanceof RepoWriteRefused, String(err && err.message));
  assert.strictEqual(err.kind, 'inspect', 'the refusal is the file\'s, not a folder\'s');
  assert.strictEqual(err.folder, null);
  assert.match(err.message, /could not be inspected \(EPERM\)/);
  assert.strictEqual(fs.readFileSync(target, 'utf8'), '{}\n');
});

// ORDER 1174, L3 (review 1173): provablyAbsent's ENOTDIR half has its own test. A path under a file cannot exist, so ENOTDIR proves
// absence; EACCES and EPERM do not (a standing file behind an ACL reads as an error, never as absent).
test('ORDER 1174 L3: provablyAbsent is true on ENOENT and ENOTDIR, false on EACCES and EPERM', async () => {
  const { provablyAbsent } = await import('./repo-fs.mjs');
  const origLstat = fs.lstatSync;
  const answer = (code) => {
    fs.lstatSync = () => { const e = new Error(`${code}: injected metadata answer`); e.code = code; throw e; };
    try { return provablyAbsent('/nonexistent-probe-path'); } finally { fs.lstatSync = origLstat; }
  };
  try {
    assert.strictEqual(answer('ENOENT'), true, 'ENOENT proves absence');
    assert.strictEqual(answer('ENOTDIR'), true, 'ENOTDIR proves absence: a path under a file cannot exist');
    assert.strictEqual(answer('EACCES'), false, 'EACCES does not prove absence');
    assert.strictEqual(answer('EPERM'), false, 'EPERM does not prove absence');
  } finally { fs.lstatSync = origLstat; }
});
