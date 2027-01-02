import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { neutralScan, estimateBill, billLine, PARTITION_FILES, PARTITION_KB, MINUTES_PER_PARTITION, TOKEN_RATE_PER_KB, wizardContract, wizardHandshake, manualTierCounts, handoffVerdict, HANDOFF_KNEE_TOK, HANDOFF_FLOOR_FILES } from './wizard.mjs';
import { ccProjectSlug } from './class-b.mjs';

delete process.env.CLAUDE_CONFIG_DIR;

function sandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cww-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cww-proj-')));
  return { home, proj };
}
function clean(...dirs) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// neutralScan — "WIZARD ENTRY != BMI": measurement only, no band anywhere in
// the returned shape.
// ---------------------------------------------------------------------------

test('neutralScan: measures files/bytes/tokens but returns NO band/BMI/verdict field anywhere — even on a store that would gauge FULL', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); // claude-code platform marker
    fs.writeFileSync(path.join(proj, 'CLAUDE.md'), 'a'.repeat(200000), 'utf8'); // would be FULL if gauged
    const s = neutralScan({ projectRoot: proj, home });
    assert.strictEqual(s.platform, 'claude-code');
    assert.ok(s.measure.alwaysLoaded.tokensEst > 0, 'real measurement happened');
    const fields = []; // names only: a value can hold a folder's random name
    JSON.stringify(s, (k, v) => { fields.push(k); return v; });
    assert.strictEqual(fields.some((k) => /bmi/i.test(k)), false, 'no bmi field anywhere in the neutral-entry shape');
    assert.strictEqual(Object.keys(s).includes('verdict'), false);
    assert.strictEqual(Object.keys(s).includes('band'), false);
  } finally { clean(home, proj); }
});

test('neutralScan: an empty project is a harmless zero-measurement, never throws', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const s = neutralScan({ projectRoot: proj, home });
    assert.strictEqual(s.measure.files, 0);
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// estimateBill — a BAND, never a fake point estimate; heavy (หนัก) costs
// more than เบา on the SAME scan.
// ---------------------------------------------------------------------------

test('estimateBill: returns a low/high BAND for both time and token cost, never a single number', () => {
  const b = estimateBill({ files: 10, totalBytes: 100 * 1024 });
  assert.ok(b.timeMinutes.low < b.timeMinutes.high, 'a real band, not a point estimate');
  assert.ok(b.tokensEst.low < b.tokensEst.high);
  assert.ok(b.timeMinutes.low >= 0 && b.tokensEst.low >= 0);
});

test('estimateBill: heavy (หนัก) costs strictly more time AND tokens than เบา on the identical scan', () => {
  const light = estimateBill({ files: 50, totalBytes: 200 * 1024, heavy: false });
  const heavy = estimateBill({ files: 50, totalBytes: 200 * 1024, heavy: true });
  assert.ok(heavy.timeMinutes.high > light.timeMinutes.high);
  assert.ok(heavy.tokensEst.high > light.tokensEst.high);
});

test('estimateBill: partition count follows method.md\'s own ~150 files / ~500KB threshold', () => {
  assert.strictEqual(estimateBill({ files: 1, totalBytes: 1 }).partitions, 1, 'a tiny store is one partition, never zero');
  assert.strictEqual(estimateBill({ files: PARTITION_FILES + 1, totalBytes: 1 }).partitions, 2, 'crossing the file threshold adds a partition');
  assert.strictEqual(estimateBill({ files: 1, totalBytes: (PARTITION_KB + 1) * 1024 }).partitions, 2, 'crossing the KB threshold adds a partition too');
});

test('estimateBill: scales with the measured size — a bigger store gets a bigger band, monotonically', () => {
  const small = estimateBill({ files: 5, totalBytes: 10 * 1024 });
  const big = estimateBill({ files: 500, totalBytes: 5 * 1024 * 1024 });
  assert.ok(big.timeMinutes.low > small.timeMinutes.low);
  assert.ok(big.tokensEst.low > small.tokensEst.low);
});

test('estimateBill: malformed/missing input degrades to a zero-ish band, never throws or produces NaN/negative', () => {
  for (const input of [undefined, {}, { files: 'nope', totalBytes: 'nope' }, { files: -5, totalBytes: -100 }, null]) {
    const b = estimateBill(input);
    assert.ok(Number.isFinite(b.timeMinutes.low) && Number.isFinite(b.timeMinutes.high));
    assert.ok(Number.isFinite(b.tokensEst.low) && Number.isFinite(b.tokensEst.high));
    assert.ok(b.timeMinutes.low >= 0 && b.tokensEst.low >= 0);
  }
});

test('estimateBill: the exported rate constants are positive numbers (sanity — a zero/negative rate would make every bill degenerate)', () => {
  assert.ok(MINUTES_PER_PARTITION > 0);
  assert.ok(TOKEN_RATE_PER_KB > 0);
  assert.ok(PARTITION_FILES > 0);
  assert.ok(PARTITION_KB > 0);
});

// ---------------------------------------------------------------------------
// billLine — the program-side fixed template (agent never composes it).
// ---------------------------------------------------------------------------

test('billLine: one line, shows files/time-band/cost-band, labels the estimate as a band not a quote', () => {
  const bill = estimateBill({ files: 12, totalBytes: 50 * 1024 });
  const line = billLine({ files: 12, fatTokens: 3456, bill });
  assert.strictEqual(line.split('\n').length, 1);
  assert.ok(line.includes('scanned 12 file(s)'), line);
  assert.ok(!line.includes('fat found'), 'the line states no fat figure: ' + line);
  assert.ok(line.includes(`${bill.timeMinutes.low}-${bill.timeMinutes.high} min`), line);
  assert.ok(line.includes(`${bill.tokensEst.low}-${bill.tokensEst.high} tok`), line);
  assert.ok(line.includes('rough band'), 'never claims fake precision');
});

test('billLine: a missing fatTokens omits the fat clause cleanly (no "~undefined tok")', () => {
  const line = billLine({ files: 5, bill: estimateBill({ files: 5, totalBytes: 1024 }) });
  assert.ok(!line.includes('undefined'));
  assert.ok(!line.includes('fat found'));
});

test('billLine: malformed input never throws', () => {
  assert.doesNotThrow(() => billLine());
  assert.doesNotThrow(() => billLine({}));
  assert.doesNotThrow(() => billLine(null));
});

// ---------------------------------------------------------------------------
// wizardHandshake — the background clone's fail-closed FIRST act (locked spec
// step 2): matched contract proceeds; ANY mismatch/missing field refuses,
// touching nothing.
// ---------------------------------------------------------------------------

// A deterministic project root for findProjectRoot: the marker file makes the
// walk stop AT the sandbox dir, never at some real .git above os.tmpdir().
function markedProj(proj) {
  fs.writeFileSync(path.join(proj, '.coalwash.json'), '{}', 'utf8');
  return proj;
}

test('wizardHandshake: a matched contract (same projectRoot/slug/config) proceeds — ok:true, refuse:false', () => {
  const { home, proj } = sandbox();
  try {
    markedProj(proj);
    const contract = wizardContract({ projectRoot: proj, home });
    const r = wizardHandshake({ contract, cwd: proj, home });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.refuse, false);
    assert.deepStrictEqual(r.mismatches, []);
  } finally { clean(home, proj); }
});

test('wizardHandshake: a clone landing in a DIFFERENT project refuses fail-closed (projectRoot + slug named)', () => {
  const { home, proj } = sandbox();
  const proj2 = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cww-proj2-')));
  try {
    markedProj(proj); markedProj(proj2);
    const contract = wizardContract({ projectRoot: proj, home });
    const r = wizardHandshake({ contract, cwd: proj2, home });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.refuse, true);
    assert.ok(r.mismatches.includes('projectRoot'));
    assert.ok(r.mismatches.includes('slug'));
  } finally { clean(home, proj, proj2); }
});

test('wizardHandshake: a config edit between spawn and clone start flips the fingerprint -> refuse', () => {
  const { home, proj } = sandbox();
  try {
    markedProj(proj);
    const contract = wizardContract({ projectRoot: proj, home });
    fs.writeFileSync(path.join(proj, '.coalwash.json'), '{"language":"th"}', 'utf8'); // drift after spawn
    const r = wizardHandshake({ contract, cwd: proj, home });
    assert.strictEqual(r.refuse, true);
    assert.deepStrictEqual(r.mismatches, ['configFingerprint']);
  } finally { clean(home, proj); }
});

test('wizardHandshake: a corrupted/missing contract field refuses; a missing contract refuses — never throws', () => {
  const { home, proj } = sandbox();
  try {
    markedProj(proj);
    const good = wizardContract({ projectRoot: proj, home });
    const badSlug = wizardHandshake({ contract: { ...good, slug: 'not-the-store' }, cwd: proj, home });
    assert.strictEqual(badSlug.refuse, true);
    assert.deepStrictEqual(badSlug.mismatches, ['slug']);
    for (const c of [undefined, null, 'a-string', {}]) {
      const r = wizardHandshake({ contract: c, cwd: proj, home });
      assert.strictEqual(r.refuse, true, `contract ${JSON.stringify(c)} must refuse`);
    }
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// handoffVerdict — the CoalFace hand-off gate (size AND count, single-file
// short-circuit; fail direction = fewer workers).
// ---------------------------------------------------------------------------

test('handoffVerdict: ONE huge file is always single-worker (a file cannot be partitioned)', () => {
  assert.strictEqual(handoffVerdict({ manualTierTok: 500000, fileCount: 1 }), 'single-worker');
  assert.strictEqual(handoffVerdict({ manualTierTok: 500000, fileCount: 0 }), 'single-worker');
});

test('handoffVerdict: many tiny files with a small total stay single-worker (size gate unmet)', () => {
  assert.strictEqual(handoffVerdict({ manualTierTok: 8000, fileCount: 30 }), 'single-worker');
});

test('handoffVerdict: big AND partitionable offers CoalFace — and only when BOTH gates hold', () => {
  assert.strictEqual(handoffVerdict({ manualTierTok: 120000, fileCount: 12 }), 'offer-coalface');
  assert.strictEqual(handoffVerdict({ manualTierTok: HANDOFF_KNEE_TOK + 1, fileCount: HANDOFF_FLOOR_FILES }), 'offer-coalface');
  assert.strictEqual(handoffVerdict({ manualTierTok: HANDOFF_KNEE_TOK, fileCount: 12 }), 'single-worker', 'at the knee (not past it) = still single');
  assert.strictEqual(handoffVerdict({ manualTierTok: 120000, fileCount: HANDOFF_FLOOR_FILES - 1 }), 'single-worker', 'below the file floor = not partitionable');
});

test('handoffVerdict: malformed input degrades to single-worker (fail toward fewer workers), never throws', () => {
  for (const input of [undefined, {}, { manualTierTok: 'x', fileCount: 'y' }, null]) {
    assert.strictEqual(handoffVerdict(input), 'single-worker');
  }
});

// ---------------------------------------------------------------------------
// manualTierCounts — (3)'s scope: topic files only, across main + role
// stores; the index slot and non-topic strays never counted.
// ---------------------------------------------------------------------------

test('manualTierCounts: counts topic files across main + agent-memory stores; excludes MEMORY.md and governance strays', () => {
  const { home, proj } = sandbox();
  try {
    const mainDir = path.join(home, '.claude', 'projects', ccProjectSlug(proj), 'memory');
    fs.mkdirSync(mainDir, { recursive: true });
    fs.writeFileSync(path.join(mainDir, 'MEMORY.md'), '# index\n- [a](a.md)\n', 'utf8');
    fs.writeFileSync(path.join(mainDir, 'a.md'), 'topic a — some accreted prose\n', 'utf8');
    fs.writeFileSync(path.join(mainDir, 'b.md'), 'topic b — more prose\n', 'utf8');
    fs.writeFileSync(path.join(mainDir, 'CLAUDE.md'), 'governance stray — never (3) scope\n', 'utf8');
    const roleDir = path.join(proj, '.claude', 'agent-memory', 'coder');
    fs.mkdirSync(roleDir, { recursive: true });
    fs.writeFileSync(path.join(roleDir, 'MEMORY.md'), '# coder index\n', 'utf8');
    fs.writeFileSync(path.join(roleDir, 'craft.md'), 'role topic prose\n', 'utf8');
    const m = manualTierCounts({ projectRoot: proj, home });
    assert.strictEqual(m.files, 3, 'a.md + b.md + craft.md — never the two MEMORY.md indexes, never the CLAUDE.md stray');
    assert.ok(m.totalBytes > 0 && m.tokensEst > 0);
  } finally { clean(home, proj); }
});

test('manualTierCounts: no stores at all -> zeros, never throws', () => {
  const { home, proj } = sandbox();
  try {
    assert.deepStrictEqual(manualTierCounts({ projectRoot: proj, home }), { files: 0, totalBytes: 0, tokensEst: 0 });
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// CWK-057 F1 (INSPECT, LOW) — neutralScan's `scanEverything` opt is a TEST
// SEAM, never a second read path. It used to be used RAW, so an explicit value
// reached the decision by a route mergeSafety never saw: the exact hooks-safety
// §9 shape, a PROJECT-side value defeating a GLOBAL stance one layer above
// where the clamp can look. Unreached at the time (method.md:232 passes
// projectRoot alone, no test used the opt) — the same "unreached until it was
// the mechanism in a HIGH" story `_trustedResume` already wrote in this room.
//
// The measurable consequence is the READ BUDGET: ON reads every always-loaded
// entry and MEASURES its certain fat; OFF stops at 262144 B, so an entry past
// the budget is never read and its fat counts as muscle. So mechFat is the
// observable that says which way the flag actually resolved.
// ---------------------------------------------------------------------------
function seedOverBudgetStore(home, proj) {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); // claude-code platform marker
  // ONE always-loaded file LARGER than the default read budget, so the budget
  // check (readSoFar + e.bytes <= readBudgetBytes) fails on it outright: OFF
  // never reads it and its duplicate-line fat counts as MUSCLE, ON reads it
  // and MEASURES that fat. One file, so no @import ordering to assume.
  const dup = 'a duplicated substance line that is long enough to count as provable fat';
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), new Array(6000).fill(dup).join(String.fromCharCode(10)), 'utf8');
}
function writeGlobalCfg(home, cfg) {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), JSON.stringify(cfg), 'utf8');
}

test('CWK-057 F1: an explicit { scanEverything: true } opt CANNOT widen past a global false — the seam goes through the same clamp, it does not bypass it', () => {
  const { home, proj } = sandbox();
  try {
    writeGlobalCfg(home, { scanEverything: false });
    seedOverBudgetStore(home, proj);
    const s = neutralScan({ projectRoot: proj, home, scanEverything: true });
    assert.strictEqual(s.measure.found.flatMap((e) => e.repeats).length, 0, 'the budget still applies: a project-side true must not defeat a global false (pre-fix the raw opt lifted it)');
  } finally { clean(home, proj); }
});

test('CWK-057 F1: the same explicit opt against an ABSENT global is likewise refused — the schema default (false) is the user stance until they say otherwise (the factory-default hole, W2-3/R2)', () => {
  const { home, proj } = sandbox();
  try {
    seedOverBudgetStore(home, proj); // no global config written at all
    const s = neutralScan({ projectRoot: proj, home, scanEverything: true });
    assert.strictEqual(s.measure.found.flatMap((e) => e.repeats).length, 0, 'no global config is the COMMON case, and it must not be a free escalation');
  } finally { clean(home, proj); }
});

test('CWK-057 F1 (seam still works, both directions): a global true + the opt omitted reads ON; the opt may still QUIETEN it to OFF', () => {
  const { home, proj } = sandbox();
  try {
    writeGlobalCfg(home, { scanEverything: true });
    seedOverBudgetStore(home, proj);
    const on = neutralScan({ projectRoot: proj, home });
    assert.ok(on.measure.found.flatMap((e) => e.repeats).length > 0, 'a legitimate global ON does lift the budget — otherwise these tests prove nothing');
    const quietened = neutralScan({ projectRoot: proj, home, scanEverything: false });
    assert.strictEqual(quietened.measure.found.flatMap((e) => e.repeats).length, 0, 'quietening through the seam is always allowed');
  } finally { clean(home, proj); }
});

// CWK-120 row 14 (CodeRabbit, adjudicated): wizardContract canonicalised the main-side root with the PLAIN realpathSync, which does
// not expand a win32 8.3 short name; the clone re-derives its root through findProjectRoot (realpathSync.native), so a main-side
// root spelled short produced a different projectRoot + slug than the clone and the handshake refused a legitimate clone.
// fixture-canonical.test.mjs records the same variant divergence as the CI-red class. Capability-probed, never platform-named:
// the test skips VISIBLY where the volume generates no short alias.
function shortNameOf(p) {
  // E2-6 (PR #18): no stderr pass-through (off Windows `cmd` is absent and would print a line per run) and an explicit timeout
  try { return execSync(`cmd /c for %I in ("${p}") do @echo %~sI`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim(); } catch { return p; }
}

test('CWK-120 row 14: a main-side root spelled as an 8.3 SHORT name derives the same contract the clone does, and the handshake proceeds', (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cww-home-')));
  const longRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'CW-LONGDIRNAME-FOR-8DOT3-')));
  try {
    markedProj(longRoot);
    const short = shortNameOf(longRoot);
    if (short.toLowerCase() === longRoot.toLowerCase()) { t.skip('this volume generates no 8.3 alias for the fixture directory'); return; }
    const contract = wizardContract({ projectRoot: short, home });
    assert.strictEqual(contract.projectRoot, longRoot, 'the short spelling is EXPANDED to the canonical long form');
    assert.strictEqual(contract.slug, ccProjectSlug(longRoot), 'and so is the slug derived from it');
    const r = wizardHandshake({ contract, cwd: longRoot, home });
    assert.deepStrictEqual([r.ok, r.refuse, r.mismatches], [true, false, []], 'the clone, which lands in the long form, matches');
  } finally { clean(home, longRoot); }
});

// 29i fire 440, F435-2 (CodeRabbit t239, ruling 4): neutralScan takes cwd and passes it to discovery, so a subfolder GEMINI.md the working
// folder carries is counted. A caller that omits cwd keeps the root walk.
test('F435-2 neutralScan takes cwd: a subfolder GEMINI.md is counted from the working folder; an omitted cwd keeps the root walk', () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwiz-f435-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwiz-f435-proj-')));
  try {
    fs.mkdirSync(path.join(proj, '.git'));
    const sub = path.join(proj, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(proj, 'GEMINI.md'), 'root rules\n', 'utf8');
    fs.writeFileSync(path.join(sub, 'GEMINI.md'), 'sub rules\n', 'utf8');
    const withCwd = neutralScan({ projectRoot: proj, home, platform: 'antigravity', cwd: sub });
    const withoutCwd = neutralScan({ projectRoot: proj, home, platform: 'antigravity' });
    assert.strictEqual(withCwd.measure.files, 2, 'the root and the subfolder GEMINI.md are both counted from the working folder');
    assert.strictEqual(withoutCwd.measure.files, 1, 'an omitted cwd keeps the root walk: the root GEMINI.md only');
  } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(proj, { recursive: true, force: true }); }
});
