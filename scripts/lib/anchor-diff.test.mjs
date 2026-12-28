// Hermetic tests for anchor-diff.mjs — the class-#54 (generational-compounding)
// cumulative-loss detector. Sandbox fixtures only (never the live repo).
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { applyPlan as rawApplyPlan } from './apply.mjs';
// Every plan of these tests is one of the paid pass (a plan with no origin is the free pass, which writes nothing).
const applyPlan = (plan, opts) => rawApplyPlan(plan && typeof plan === 'object' && plan.origin === undefined ? { ...plan, origin: 'wizard-cut' } : plan, opts);
import { computeCandidates, anchorDiff, anchorDiffLine } from './anchor-diff.mjs';

function sandbox() {
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwad-proj-')));
  const store = path.join(proj, 'memory');
  fs.mkdirSync(store, { recursive: true });
  return { proj, store };
}
function clean(...dirs) { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); }
function write(p, content) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content, 'utf8'); }
function planFor(proj, store, actions, extra = {}) {
  return { projectRoot: proj, roots: [store], actions, sessionId: 't-session', ...extra };
}
// applyPlan anchors containment on the CALLER-trusted projectRoot (opts.projectRoot),
// never the plan's own (untrusted) projectRoot — pass the sandbox proj as that root.
const apply = (plan, opts = {}) => applyPlan(plan, { projectRoot: plan && plan.projectRoot, ...opts });

const ORIGINAL = '[[Foo]] anchor link.\nVersion v1.2.3 shipped.\nCount 44192 requests.\n';

// ---------------------------------------------------------------------------
// computeCandidates — the pure function, no filesystem
// ---------------------------------------------------------------------------

test('computeCandidates: a token gone from both current and approved is a candidate; a token in either is not', () => {
  const anchorText = '[[Foo]] link, v1.2.3, and 44192 requests.';
  const currentText = '[[Foo]] link only.'; // v1.2.3 and 44192 both gone from the live text
  const approvedTexts = ['the v1.2.3 line, cut on purpose']; // covers the version, not the number
  const { candidates, counts } = computeCandidates({ anchorText, currentText, approvedTexts });
  assert.deepStrictEqual(candidates, [{ type: 'numbers', value: '44192' }]);
  assert.strictEqual(counts.numbers.candidates, 1);
  assert.strictEqual(counts.versions.candidates, 0);
  assert.strictEqual(counts.wikilinks.candidates, 0);
});

test('computeCandidates: identical anchor and current -> zero candidates in every class', () => {
  const { candidates } = computeCandidates({ anchorText: ORIGINAL, currentText: ORIGINAL, approvedTexts: [] });
  assert.deepStrictEqual(candidates, []);
});

// ---------------------------------------------------------------------------
// anchorDiff — the filesystem-driven report
// ---------------------------------------------------------------------------

test('clean lineage: 0 candidates when the live file still carries every anchor token', () => {
  const { proj, store } = sandbox();
  try {
    const f = path.join(store, 'notes.md');
    write(f, ORIGINAL);
    // Content-preserving rewrite (adds a line, drops nothing) — snapshots the
    // pristine ORIGINAL as f0, no approvedDrops needed (nothing dropped).
    const r1 = apply(planFor(proj, store, [{ type: 'rewrite', path: f, content: ORIGINAL + 'Extra note.\n' }]), { now: 1000 });
    assert.strictEqual(r1.ok, true, r1.error);

    const report = anchorDiff(f, { projectRoot: proj });
    assert.ok(report, 'a verified snapshot exists for this file');
    assert.deepStrictEqual(report.candidates, []);
    assert.strictEqual(anchorDiffLine(report), '', 'a clean report renders as the empty string');
  } finally { clean(proj); }
});

test('planted cumulative loss: a token dropped OUT-OF-BAND (never through applyPlan) is flagged', () => {
  const { proj, store } = sandbox();
  try {
    const f = path.join(store, 'notes.md');
    write(f, ORIGINAL);
    const r1 = apply(planFor(proj, store, [{ type: 'rewrite', path: f, content: ORIGINAL + 'Extra note.\n' }]), { now: 1000 });
    assert.strictEqual(r1.ok, true, r1.error);

    // Simulate a hand-edit / ad hoc LLM pass that bypasses CoalWash entirely —
    // no plan, no gate, no bin record. Drops the wikilink line.
    write(f, 'Version v1.2.3 shipped.\nCount 44192 requests.\nExtra note.\n');

    const report = anchorDiff(f, { projectRoot: proj });
    assert.ok(report);
    assert.deepStrictEqual(report.candidates, [{ type: 'wikilinks', value: 'Foo' }]);
    assert.match(anchorDiffLine(report), /1 structured-token candidate/);
    assert.match(anchorDiffLine(report), /never assume lost/);
  } finally { clean(proj); }
});

test('approved-drop excluded: a token CW itself cut (and recorded to a bin) is not flagged; an out-of-band drop still is', () => {
  const { proj, store } = sandbox();
  try {
    const f = path.join(store, 'notes.md');
    write(f, ORIGINAL);
    const r1 = apply(planFor(proj, store, [{ type: 'rewrite', path: f, content: ORIGINAL + 'Extra note.\n' }]), { now: 1000 });
    assert.strictEqual(r1.ok, true, r1.error);

    // A SECOND, legitimate CoalWash-driven cut: removes the version line,
    // approved via approvedDrops (exactly as a real Quick/wizard cut would) —
    // this records the removed line into the fat bin.
    const afterCut = '[[Foo]] anchor link.\nCount 44192 requests.\nExtra note.\n';
    const r2 = apply(planFor(proj, store, [{ type: 'rewrite', path: f, content: afterCut }], { approvedDrops: ['version-drop:v1.2.3'] }), { now: 2000 });
    assert.strictEqual(r2.ok, true, r2.error);

    // THEN an out-of-band edit (never through applyPlan) also drops the number line.
    write(f, '[[Foo]] anchor link.\nExtra note.\n');

    const report = anchorDiff(f, { projectRoot: proj });
    assert.ok(report);
    assert.strictEqual(report.approvedCount >= 1, true, 'the fat-bin record from the CW-driven cut was picked up');
    // The version is covered by the recorded bin drop -> NOT a candidate.
    assert.strictEqual(report.candidates.some((c) => c.type === 'versions' && c.value === 'v1.2.3'), false);
    // The number was dropped OUTSIDE CW's pipeline -> IS a candidate.
    assert.strictEqual(report.candidates.some((c) => c.type === 'numbers' && c.value === '44192'), true);
  } finally { clean(proj); }
});

test('no-snapshot no-op: null when the file has no verified snapshot yet, and when the path escapes the project root', () => {
  const { proj, store } = sandbox();
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwad-out-')));
  try {
    const untouched = path.join(store, 'never-washed.md');
    write(untouched, ORIGINAL);
    assert.strictEqual(anchorDiff(untouched, { projectRoot: proj }), null, 'no .claude/coalwash tx dir at all yet');

    // Now create a real snapshot for a DIFFERENT file, to prove the tx dir
    // existing is not itself enough — the report is per-file, keyed by manifest.
    const other = path.join(store, 'other.md');
    write(other, 'x');
    apply(planFor(proj, store, [{ type: 'rewrite', path: other, content: 'xx' }]), { now: 1000 });
    assert.strictEqual(anchorDiff(untouched, { projectRoot: proj }), null, 'a tx dir exists, but never named THIS file');

    const strayFile = path.join(outside, 'stray.md');
    write(strayFile, ORIGINAL);
    assert.strictEqual(anchorDiff(strayFile, { projectRoot: proj }), null, 'a path outside projectRoot is fail-closed, not resolved');
  } finally { clean(proj, outside); }
});

// R5/F2 — `hit.snap` comes out of the snapshot manifest, which is untrusted data
// (a poisoned manifest can ship inside a cloned repo). It was joined onto the
// trusted dir with NO check — not a circular-root bug like F1, just an unused
// trusted root: `dir` was already in hand. `m.snap` is program-generated flat
// (`f0`, `f1`, ...), so the bare-name allowlist admits every legitimate value.
test('R5/F2: a poisoned manifest naming a traversal snap is SKIPPED, never read as our own snapshot', () => {
  const { proj, store } = sandbox();
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwad-secret-')));
  try {
    const secret = path.join(outside, 'secret.txt');
    fs.writeFileSync(secret, 'SECRET-CANARY-abc123 [[secret-link]]', 'utf8');
    const target = path.join(store, 'MEMORY.md');
    write(target, '# live\n');
    const txDir = path.join(proj, '.claude', 'coalwash');
    const snapDir = path.join(txDir, 'snap-1000');
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(path.join(snapDir, 'snap.complete'), '1000');
    // the manifest points OUT of the snapshot dir, at a file we must never read
    const rel = path.relative(snapDir, secret);
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify([{ snap: rel, original: fs.realpathSync.native(target) }]));

    const r = anchorDiff(target, { projectRoot: proj });
    const blob = JSON.stringify(r);
    assert.ok(!blob.includes('SECRET-CANARY'), 'the out-of-snapshot file must never be read in as an anchor');
    assert.ok(!blob.includes('secret-link'), 'no token from the traversal target leaks into the diff');
  } finally { clean(proj, outside); }
});

test('R5/F2 CONTROL: a normal flat snap name (f0, as apply.mjs writes) is still accepted — the allowlist must not over-block', () => {
  const { proj, store } = sandbox();
  try {
    const target = path.join(store, 'MEMORY.md');
    write(target, '# live\n');
    const plan = planFor(proj, store, [{ type: 'rewrite', path: target, content: '# live\nkeep [[anchor-one]] 2026-01-02\n' }]);
    const res = applyPlan(plan, { projectRoot: proj });
    assert.ok(res.ok, `precondition: the plan applies (${JSON.stringify(res).slice(0, 200)})`);
    // a real snapshot now exists with a program-generated flat snap name
    const r = anchorDiff(target, { projectRoot: proj });
    assert.ok(r && typeof r === 'object', 'a genuine snapshot is still found and diffed');
  } finally { clean(proj); }
});

// CWK-156 helper: make `dir` a directory whose own case policy is SENSITIVE and PROVE it by two distinct
// inodes ({bigint:true} is load-bearing: NTFS file ids exceed 2**53). `fsutil file setCaseSensitiveInfo` is
// per-directory on Windows 10 1803+ (no admin); ext4 is sensitive by itself; macOS APFS is not, so the
// proof comes back false there and the caller skips VISIBLY -- capability-probed, never platform-gated.
function caseSensitiveDirAt(dir) {
  fs.mkdirSync(dir, { recursive: true });
  spawnSync('fsutil', ['file', 'setCaseSensitiveInfo', dir, 'enable'], { stdio: 'ignore', timeout: 20000 });
  try {
    const lo = path.join(dir, 'ad-probe.md');
    const up = path.join(dir, 'ad-Probe.md');
    fs.writeFileSync(lo, 'a');
    fs.writeFileSync(up, 'b'); // on a FOLDING volume this OVERWRITES lo instead of creating a sibling
    const a = fs.statSync(lo, { bigint: true });
    const b = fs.statSync(up, { bigint: true });
    fs.rmSync(lo, { force: true });
    fs.rmSync(up, { force: true });
    return a.ino !== b.ino;
  } catch { return false; }
}

// CWK-156 (anchor-diff samePath): MISS DIRECTION = false. Two spellings that differ only by case are the same file
// ONLY where the volume folds case; on a case-SENSITIVE directory Memory.md and memory.md are two files, and a
// snapshot recorded for one must never be attached to the other as restore candidates (rail c: never invented).
// The old rule folded on `process.platform === 'win32'`, so it matched them on a case-sensitive NTFS directory.
test('CWK-156: on a case-SENSITIVE directory a snapshot recorded for Memory.md is NOT attached to the different file memory.md', (t) => {
  const { proj } = sandbox();
  try {
    const store = path.join(proj, 'cs-memory');
    if (!caseSensitiveDirAt(store)) { t.skip('no case-sensitive directory can be built here (capability proven absent by a distinct-inode check, not assumed)'); return; }
    const upper = path.join(store, 'Memory.md');
    const lower = path.join(store, 'memory.md');
    write(upper, ORIGINAL);
    write(lower, ORIGINAL);
    const r1 = apply(planFor(proj, store, [{ type: 'rewrite', path: upper, content: ORIGINAL + 'Extra note.\n' }]), { now: 1000 });
    assert.strictEqual(r1.ok, true, r1.error);
    assert.ok(anchorDiff(upper, { projectRoot: proj }), 'CONTROL: the snapshotted file itself still has its anchor, so the null below is not a dead instrument');
    assert.strictEqual(anchorDiff(lower, { projectRoot: proj }), null, 'the DIFFERENT file (same name folded) has no snapshot of its own: no anchor, nothing invented');
  } finally { clean(proj); }
});

test('CWK-156 miss leg: a manifest spelling that resolves to NOTHING on a case-sensitive directory does not fold onto the real file (the probe MISS answers false)', (t) => {
  const { proj } = sandbox();
  try {
    const store = path.join(proj, 'cs-memory');
    if (!caseSensitiveDirAt(store)) { t.skip('no case-sensitive directory can be built here (capability proven absent by a distinct-inode check, not assumed)'); return; }
    const real = path.join(store, 'memory.md');
    write(real, ORIGINAL);
    const r1 = apply(planFor(proj, store, [{ type: 'rewrite', path: real, content: ORIGINAL + 'Extra note.\n' }]), { now: 1000 });
    assert.strictEqual(r1.ok, true, r1.error);
    assert.ok(anchorDiff(real, { projectRoot: proj }), 'CONTROL: the manifest as written names the real spelling and anchors');
    // Re-spell the manifest entry to a name that does not exist on this directory.
    const manifestPath = path.join(proj, '.claude', 'coalwash', 'snap-1000', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest[0].original = path.join(store, 'Memory.md');
    assert.strictEqual(fs.existsSync(manifest[0].original), false, 'non-vacuity: the re-spelled name must genuinely not exist');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    assert.strictEqual(anchorDiff(real, { projectRoot: proj }), null, 'an unresolvable spelling is a probe MISS, and a miss must not turn into a match');
  } finally { clean(proj); }
});

// 29n fire 470 (T-D rows 4/5): a bin row listed twice is decoded once.
import { approvedSince as f470Approved } from './anchor-diff.mjs';
import { recordBinItem as f470Record, FAT_BIN_NAME as f470Fat } from './tailings.mjs';

test('F470-b a bin row listed twice is decoded once', () => {
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'anc-f470b-')));
  try {
    const orig = path.join(proj, 'memory', 'a.md');
    f470Record(proj, f470Fat, { content: 'alpha', original: orig, now: Date.now() });
    const idxPath = path.join(proj, '.claude', 'coalwash', f470Fat, 'index.json');
    const index = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
    fs.writeFileSync(idxPath, JSON.stringify([...index, ...index]), 'utf8');
    const texts = f470Approved(proj, orig, 0);
    assert.strictEqual(texts.length, 1, `one decode per record: ${JSON.stringify(texts)}`);
  } finally { fs.rmSync(proj, { recursive: true, force: true }); }
});

// 29bs fire 590 §2: the approved list has a cumulative decoded-byte budget. Past it decoding stops, nothing more is retained, and the
// list says it was cut. A cut list can only make candidates look unapproved, never fewer: a missing approval is a false alarm, never a silenced one.
import * as AD590 from './anchor-diff.mjs'; // namespace import: a missing export fails its own test, not the file

test('fire 590 approved list: records past the decoded-byte budget are not retained, and the list is marked cut', () => {
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'anc-f590-')));
  try {
    const orig = path.join(proj, 'memory', 'a.md');
    const blob = 'b'.repeat(1000);
    for (let i = 0; i < 5; i++) f470Record(proj, f470Fat, { content: blob, original: orig, now: Date.now() });
    const r = AD590.approvedSinceBudget(proj, orig, 0, 2500);
    const retained = r.texts.reduce((n, t) => n + Buffer.byteLength(t), 0);
    assert.strictEqual(r.texts.length, 2, `two 1000-byte records fit a 2500-byte budget: ${r.texts.length}`);
    assert.ok(retained <= 2500, `the retained text stays under the budget: ${retained}`);
    assert.strictEqual(r.cut, true, 'the approved list says it was cut');
  } finally { fs.rmSync(proj, { recursive: true, force: true }); }
});

test('fire 590 approved list: a store under the budget is unchanged and not marked cut', () => {
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'anc-f590-small-')));
  try {
    const orig = path.join(proj, 'memory', 'a.md');
    f470Record(proj, f470Fat, { content: 'alpha', original: orig, now: Date.now() });
    f470Record(proj, f470Fat, { content: 'beta', original: orig, now: Date.now() });
    const r = AD590.approvedSinceBudget(proj, orig, 0);
    assert.strictEqual(r.texts.length, 2, 'both records are retained');
    assert.strictEqual(r.cut, false, 'nothing was cut');
  } finally { fs.rmSync(proj, { recursive: true, force: true }); }
});

// 29bs fire 595:the cut note of the printed report is pinned by a test, not by a reader.
test('fire 590 anchor report: a cut approved list is named, and an uncut one is not', () => {
  const report = { file: '/p/MEMORY.md', snapshotPath: '/s/snap', approvedCount: 2, approvedCut: true, candidates: [{ type: 'link', value: 'x' }] };
  assert.match(AD590.anchorDiffLine(report), /cut at its/);
  assert.doesNotMatch(AD590.anchorDiffLine({ ...report, approvedCut: false }), /cut at its/);
});
