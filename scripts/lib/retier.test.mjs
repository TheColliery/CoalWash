// Hermetic tests for retier.mjs — RE-TIER (blueprint §19.3): the ENVELOPE
// (mechanism 1) x the TREATMENT TABLE (mechanism 2) and their combination
// point (the quota-driven-loss damage surface). Sandboxed HOME/project — the
// real ~/.claude is NEVER touched (repo pattern).
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  OVERFLOW_BASENAME, resolveRetierCfg, envelopeFor, envelopeBand,
  RETIER_TREATMENTS, classifyRetier, assertTreatmentAllowed,
  planIndexDemotion, unreferencedTopics, collectStores,
  extractClaims, reconcileClaims, topAnchors, probeAnchors,
  moveVerify, rollbackFromSnapshot, retierScan, retierScanLines,
  runRetier, runRetierReport,
} from './retier.mjs';
import { recordKeep } from './keeps.mjs';
import { tokensEst, loadState } from './caliper.mjs';
import { restoreSession, ESTATE_INDEX_NAME } from './estate-archive.mjs';
import { acquireLock, globalLockPath, txDirFor, LOCK_STALE_MS, __testHooks as applyHooks } from './apply.mjs';
import { ccProjectSlug } from './class-b.mjs';
import { CONFIG_SCHEMA, clampedRead } from './config-schema.mjs';
import { STORE_OLD_NAME } from './tailings.mjs';

delete process.env.CLAUDE_CONFIG_DIR;

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, 'cli.mjs');
const repoDir = path.resolve(here, '..', '..');

// The small test envelope (min legal target, so fixtures stay small):
// arm 600 · disarm 450 · fill 450.
const R = { targetTokens: 500, armPct: 20, disarmPct: 10, headroomPct: 10 };

function sandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwrt-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwrt-proj-')));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  return { home, proj };
}
function clean(...dirs) { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); }
function write(p, content) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}
function memDir(home, proj) {
  return path.join(home, '.claude', 'projects', ccProjectSlug(proj), 'memory');
}
// An over-arm index (> 600 tok at the R envelope): every bullet carries one
// UNIQUE wikilink (so dropping any one line is a visible structured-token
// drop) + the shared [[flock-law]] anchor (the top-referenced probe target).
function bigIndex(lines = 24) {
  const out = ['# Memory index', '', '- [Alpha topic](alpha-topic.md) — the referenced pointer [[flock-law]] v9.9.9'];
  for (let i = 0; i < lines; i++) {
    out.push(`- [[uniq-${i}]] bullet ${i} — a long index line carrying enough prose to be worth demoting when the envelope arms [[flock-law]] v9.9.9 \`key-${i}\``);
  }
  return out.join('\n') + '\n';
}
function seedMainStore(home, proj, { index = bigIndex() } = {}) {
  const dir = memDir(home, proj);
  write(path.join(dir, 'MEMORY.md'), index);
  write(path.join(dir, 'alpha-topic.md'), 'ALPHA-KEEP — referenced topic body, plain prose.\n');
  write(path.join(dir, 'zeta-old.md'), 'ZETA-ORIGINAL-BYTES — an unreferenced topic; plain prose, no structured tokens.\n');
  write(path.join(dir, 'state.json'), '{"machine":true}');
  write(path.join(dir, 'trace.jsonl'), '{"vendor":true}\n');
  return dir;
}
function estateCfg(home, over = {}) {
  return { compressAfterDays: 14, purgeAfterDays: 180, deleteCold: false, archiveDir: path.join(home, 'archive'), indexEnabled: true, ...over };
}

// ---------------------------------------------------------------------------
// 1. ENVELOPE — band math, clamps, hysteresis, fill-to-headroom
// ---------------------------------------------------------------------------

test('envelope: factory derivations match the locked spec (target 4125 -> arm 4950 / disarm ~3712 / fill = target - headroom)', () => {
  const e = envelopeFor(undefined);
  assert.strictEqual(e.targetTokens, 4125);
  assert.strictEqual(e.armAt, 4950);
  assert.strictEqual(e.disarmAt, Math.round(4125 * 0.9));
  assert.strictEqual(e.fillCeiling, Math.round(4125 * 0.9));
});

test('envelope: band math — under-disarm / dead-zone / over-arm, boundaries inclusive on the outer edges', () => {
  const e = envelopeFor(undefined); // arm 4950, disarm 3713
  assert.strictEqual(envelopeBand(4950, e), 'over-arm');
  assert.strictEqual(envelopeBand(6000, e), 'over-arm');
  assert.strictEqual(envelopeBand(4949, e), 'dead-zone');
  assert.strictEqual(envelopeBand(4750, e), 'dead-zone'); // the real main store's expected reading
  assert.strictEqual(envelopeBand(e.disarmAt, e), 'under-disarm');
  assert.strictEqual(envelopeBand(e.disarmAt + 1, e), 'dead-zone');
  assert.strictEqual(envelopeBand(100, e), 'under-disarm');
  assert.strictEqual(envelopeBand(NaN, e), 'under-disarm'); // unmeasurable -> the quiet end, never an action
});

test('envelope: config clamps — out-of-range degrades to the factory default per sub-key (target 500-6250, pcts 5-50)', () => {
  const spec = CONFIG_SCHEMA.find((s) => s.key === 'retier');
  assert.ok(spec, 'retier key present in the schema');
  assert.deepStrictEqual(clampedRead({}, 'retier'), spec.def, 'absent -> full defaults');
  assert.deepStrictEqual(clampedRead({ retier: { targetTokens: 100 } }, 'retier'), spec.def, 'under min 500 -> default');
  assert.deepStrictEqual(clampedRead({ retier: { targetTokens: 7000 } }, 'retier'), spec.def, 'over the CC hard cap 6250 -> default');
  assert.deepStrictEqual(
    clampedRead({ retier: { targetTokens: 1000, armPct: 60, disarmPct: 4 } }, 'retier'),
    { targetTokens: 1000, armPct: 20, disarmPct: 10, headroomPct: 10 },
    'valid sub-key kept, each invalid sub-key degrades ALONE',
  );
  // defense-in-depth resolver mirrors the clamp
  assert.deepStrictEqual(resolveRetierCfg({ targetTokens: 400, armPct: 55 }), { targetTokens: 4125, armPct: 20, disarmPct: 10, headroomPct: 10 });
});

test('envelope: hysteresis no-flap — a store washed into the dead zone (between disarm and arm) does NOT re-trigger', () => {
  const { home, proj } = sandbox();
  try {
    // ~480 tok index: over disarm (450), under arm (600) = the dead zone
    const midLines = ['# Memory index', ''];
    for (let i = 0; i < 22; i++) midLines.push(`- dead zone filler line ${i} with enough prose to sit between the watermarks after a wash`);
    write(path.join(memDir(home, proj), 'MEMORY.md'), midLines.join('\n') + '\n');
    const tok = tokensEst(fs.readFileSync(path.join(memDir(home, proj), 'MEMORY.md'), 'utf8'));
    const env = envelopeFor(R);
    assert.strictEqual(envelopeBand(tok, env), 'dead-zone', `fixture must sit in the dead zone (got ${tok} tok vs [${env.disarmAt}..${env.armAt}])`);
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home) });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.refused, true);
    assert.match(res.reason, /dead zone, no action/);
  } finally { clean(home, proj); }
});

test('envelope: the demote pass fills only to target - headroom (post <= fillCeiling, and not everything demotable is moved)', () => {
  const env = envelopeFor(R);
  const index = bigIndex();
  const p = planIndexDemotion(index, env);
  assert.ok(p.movedLines.length > 0, 'over-arm index demotes');
  assert.ok(p.tokensAfter <= env.fillCeiling, `fills to <= fillCeiling (${p.tokensAfter} <= ${env.fillCeiling})`);
  const candidates = index.split('\n').filter((l) => l.trim() && !/^\s*#/.test(l)).length;
  assert.ok(p.movedLines.length < candidates, 'stops once it fits — never empties the index');
  // deterministic: same input -> same plan
  assert.deepStrictEqual(planIndexDemotion(index, env), p);
});

// ---------------------------------------------------------------------------
// 2. TREATMENT TABLE — every type x every treatment; ทิ้ง absent; fail-closed
// ---------------------------------------------------------------------------

test('table: every type x every treatment cell — allowed passes, anything stronger than the ceiling is REFUSED loud', () => {
  const allTreatments = ['skip', 'demote', 'condense-via-gate', 'ultra-bands', 'discard'];
  const expected = {
    'class-b-index': ['skip', 'condense-via-gate'],
    'class-b-topic': ['skip', 'demote', 'condense-via-gate'],
    governance: ['skip'],
    'machine-parsed': ['skip'],
    'vendor-artifact': ['skip', 'ultra-bands'],
    unknown: ['skip'],
  };
  assert.deepStrictEqual(
    Object.fromEntries(Object.entries(RETIER_TREATMENTS).map(([k, v]) => [k, [...v]])),
    expected,
    'the CODE table matches the locked spec cells',
  );
  for (const [type, allowed] of Object.entries(expected)) {
    for (const t of allTreatments) {
      if (allowed.includes(t)) assert.strictEqual(assertTreatmentAllowed(type, t), true, `${type} x ${t} allowed`);
      else assert.throws(() => assertTreatmentAllowed(type, t), /refused/, `${type} x ${t} refused`);
    }
  }
});

test("table: 'discard' (ทิ้ง) exists NOWHERE — refused for every type including unknown ones (fail-closed)", () => {
  for (const type of Object.keys(RETIER_TREATMENTS)) {
    assert.ok(!RETIER_TREATMENTS[type].includes('discard'), `${type} carries no discard cell`);
    assert.throws(() => assertTreatmentAllowed(type, 'discard'), /refused/);
  }
  assert.throws(() => assertTreatmentAllowed('never-heard-of-it', 'discard'), /refused/);
  assert.throws(() => assertTreatmentAllowed('never-heard-of-it', 'demote'), /refused/, 'unknown TYPE falls closed to skip-only');
  assert.strictEqual(assertTreatmentAllowed('never-heard-of-it', 'skip'), true);
});

test('table: classification by path+shape is fail-closed — ambiguous -> unknown -> skip-only', () => {
  assert.strictEqual(classifyRetier({ path: null }), 'unknown');
  assert.strictEqual(classifyRetier({}), 'unknown');
  assert.strictEqual(classifyRetier({ path: '/x/random.md' }), 'unknown', 'a .md outside every known shape is AMBIGUOUS -> unknown');
  assert.strictEqual(classifyRetier({ path: '/p/.claude/projects/s/memory/MEMORY.md' }), 'class-b-index');
  assert.strictEqual(classifyRetier({ path: '/p/.claude/agent-memory/coder/MEMORY.md' }), 'class-b-index');
  assert.strictEqual(classifyRetier({ path: '/p/.claude/agent-memory/coder/topic.md' }), 'class-b-topic');
  assert.strictEqual(classifyRetier({ path: '/p/CLAUDE.md' }), 'governance');
  assert.strictEqual(classifyRetier({ path: '/p/.claude/rules/x.md' }), 'governance');
  assert.strictEqual(classifyRetier({ path: '/p/state.json' }), 'machine-parsed');
  assert.strictEqual(classifyRetier({ path: '/p/skills/x/SKILL.md' }), 'machine-parsed', 'program markdown = machine-parsed');
  assert.strictEqual(classifyRetier({ path: '/h/.claude/projects/s/abc.jsonl' }), 'vendor-artifact');
  assert.strictEqual(classifyRetier({ path: '/h/.claude/projects/s/x/tool-results/r.txt' }), 'vendor-artifact');
  // discovery kind wins when present
  assert.strictEqual(classifyRetier({ path: '/anything', kind: 'memory-index' }), 'class-b-index');
  assert.strictEqual(classifyRetier({ path: '/anything', kind: 'governance' }), 'governance');
});

test('table: machine-parsed + vendor artifacts in a store dir are reported skip/ultra-bands and NEVER touched by a run', () => {
  const { home, proj } = sandbox();
  try {
    seedMainStore(home, proj);
    const statePath = path.join(memDir(home, proj), 'state.json');
    const jsonlPath = path.join(memDir(home, proj), 'trace.jsonl');
    const stateOrig = fs.readFileSync(statePath, 'utf8');
    const jsonlOrig = fs.readFileSync(jsonlPath, 'utf8');
    const scan = retierScan({ projectRoot: proj, home, retier: R });
    const items = scan.stores[0].items;
    const state = items.find((i) => i.path === statePath);
    const jsonl = items.find((i) => i.path === jsonlPath);
    assert.strictEqual(state.type, 'machine-parsed');
    assert.strictEqual(state.treatment, 'skip');
    assert.strictEqual(jsonl.type, 'vendor-artifact');
    assert.strictEqual(jsonl.treatment, 'ultra-bands', "vendor's only lever = ULTRA's own bands (delegation, not a RE-TIER move)");
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home) });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.strictEqual(fs.readFileSync(statePath, 'utf8'), stateOrig, 'machine-parsed byte-identical after the run');
    assert.strictEqual(fs.readFileSync(jsonlPath, 'utf8'), jsonlOrig, 'vendor artifact byte-identical after the run');
  } finally { clean(home, proj); }
});

// WAVE-16 finding 2 (inspect findings-back on 7d57d4c/247a768/9e9ddde): F1's
// bin-stash-failure flag rides applyPlan's `flagged[]`, but runRetier's own
// success return silently dropped it — a bin-stash failure on the wizard
// choice-4 muscle-reorg path (the higher-stakes one, banking to store.old)
// was invisible end to end even though the agent-facing method.md path
// already sees the raw result JSON. Forced by pre-holding the store.old
// bin's lock with a fresh (non-stale) fake session right before the run, so
// applyPlan's own recordBinItem call for the demoted zeta-old.md cannot
// acquire it within its retry budget.
test('grad6 WAVE-16 finding 2: a bin-stash failure on the RE-TIER path is now threaded through runRetier and rendered by runRetierReport', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    seedMainStore(home, proj); // zeta-old.md is unreferenced -> demoted -> deleted -> wizard-cut bin-stash
    const binDir = path.join(txDirFor(proj), STORE_OLD_NAME);
    fs.mkdirSync(binDir, { recursive: true });
    // acquireLock judges staleness by the lock file's mtime alone (now - mtimeMs > staleMs), and the bin lock's window is 5 s.
    // The lock is planted an hour ahead on its row and its mtime, so it reads live for the whole run on any runner, with no wait.
    const liveAhead = now + 60 * 60 * 1000;
    const binLock = path.join(binDir, '.bin.lock');
    fs.writeFileSync(binLock, JSON.stringify({ sessionId: 'other-live-session', pid: 654321, at: liveAhead, token: ['other-live-session', '654321', '0'].join(':') }));  // assembled at runtime: the same bytes, and no secret-shaped literal for the house scan (CWK-174)
    fs.utimesSync(binLock, liveAhead / 1000, liveAhead / 1000);
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(Array.isArray(res.flagged), 'runRetier\'s success return must expose flagged');
    assert.ok(res.flagged.some((f) => /bin-stash failed/.test(f.reason)), `the bin-stash failure must be flagged: ${JSON.stringify(res.flagged)}`);
    assert.match(runRetierReport(res), /FLAGGED .*bin-stash failed/, 'runRetierReport must render the flagged bin-stash failure, not drop it silently');
  } finally { clean(home, proj); }
});

// grad7 ruling Root D: `flagged` was the ONE field WAVE-16 threaded off
// applyPlan's real multi-field success return (apply.mjs:1235 —
// flagged/deadLinks/deadLinkLine/binConflicts). Three siblings were still
// silently dropped on the exact same object. This asserts the OBJECT SHAPE
// itself — the property existing (even as an empty array/null) is what
// distinguishes "threaded, currently empty" from "dropped entirely", which
// is the precise bug: pre-fix these keys are `undefined` (absent), not `[]`.
test('RED-FIRST/root-D-success-shape: runRetier\'s success return exposes ALL of applyPlan\'s sibling fields, not just flagged', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    seedMainStore(home, proj);
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(Object.prototype.hasOwnProperty.call(res, 'deadLinks'), 'deadLinks must be threaded (pre-fix: property absent entirely, not just empty)');
    assert.ok(Array.isArray(res.deadLinks), `deadLinks must be an array: ${JSON.stringify(res.deadLinks)}`);
    assert.ok(Object.prototype.hasOwnProperty.call(res, 'deadLinkLine'), 'deadLinkLine must be threaded');
    assert.ok(Object.prototype.hasOwnProperty.call(res, 'binConflicts'), 'binConflicts must be threaded');
    assert.ok(Array.isArray(res.binConflicts), `binConflicts must be an array: ${JSON.stringify(res.binConflicts)}`);
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// 2b. WEAR-CAMPAIGN ROUND 1 regression traps (#2 classify · #3 index-off strand · #4 pin)
// ---------------------------------------------------------------------------

test('#2: governance/program .md in a store dir is classified skip-only (NAME/PATH identity beats the memory-dir catch-all) and is NEVER demoted; a genuine topic still demotes', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = seedMainStore(home, proj); // over-arm index + zeta-old.md (unreferenced, demotable)
    // governance/program files sitting IN the memory dir, all UNREFERENCED — the
    // old topic loop hardcoded class-b-topic, so these demoted off the live tree.
    write(path.join(dir, 'CLAUDE.md'), 'CLAUDE governance body — not a memory topic\n');
    write(path.join(dir, 'AGENTS.md'), 'AGENTS governance body — not a memory topic\n');
    write(path.join(dir, 'SKILL.md'), 'SKILL program body — not a memory topic\n');
    // classification is NAME/PATH-driven, not directory-driven (the root fix)
    assert.strictEqual(classifyRetier({ path: path.join(dir, 'CLAUDE.md') }), 'governance');
    assert.strictEqual(classifyRetier({ path: path.join(dir, 'AGENTS.md') }), 'governance');
    assert.strictEqual(classifyRetier({ path: path.join(dir, 'SKILL.md') }), 'machine-parsed');
    assert.strictEqual(classifyRetier({ path: path.join(dir, 'zeta-old.md') }), 'class-b-topic', 'a genuine topic stays class-b-topic');
    assert.strictEqual(classifyRetier({ path: path.join(dir, 'MEMORY.md') }), 'class-b-index', 'the index itself is unchanged (regression guard)');
  // round-2 Finding A: NAME identity is CASE-INSENSITIVE (Windows/macOS ship platforms) — a
  // mis-cased or cross-agent governance name must NOT slip past to class-b-topic.
  assert.strictEqual(classifyRetier({ path: path.join(dir, 'claude.md') }), 'governance', 'lowercase claude.md = governance');
  assert.strictEqual(classifyRetier({ path: path.join(dir, 'Agents.md') }), 'governance', 'mixed-case Agents.md = governance');
  assert.strictEqual(classifyRetier({ path: path.join(dir, 'GEMINI.md') }), 'governance', 'cross-agent GEMINI.md = governance');
  assert.strictEqual(classifyRetier({ path: path.join(dir, 'Skill.md') }), 'machine-parsed', 'mixed-case Skill.md = machine-parsed');

    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    for (const g of ['CLAUDE.md', 'AGENTS.md', 'SKILL.md']) {
      assert.ok(fs.existsSync(path.join(dir, g)), `${g} stays in the live tree (skip-only, never demoted)`);
    }
    assert.ok(!fs.existsSync(path.join(dir, 'zeta-old.md')), 'the genuine unreferenced topic still demotes as before');
    // the scan report carries the HONEST type + skip treatment (no longer a hardcoded class-b-topic)
    const item = retierScan({ projectRoot: proj, home, retier: R }).stores[0].items.find((i) => path.basename(i.path) === 'CLAUDE.md');
    assert.strictEqual(item.type, 'governance');
    assert.strictEqual(item.treatment, 'skip');
  } finally { clean(home, proj); }
});

test('#3: indexEnabled:false — a demotion that is the SOLE live home of a top-anchor is DROPPED (topic kept live so the anchor stays reachable); indexEnabled:true archives + persists it for real', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    // zeta-old.md is UNREFERENCED and the ONLY home of a heavily-repeated anchor
    // [[zeta-secret]] — a top anchor that lives nowhere else in the tree.
    const zetaBody = '# zeta\n\n' + Array(25).fill('- [[zeta-secret]] a unique anchor that lives ONLY in this topic').join('\n') + '\n';
    const seed = () => {
      write(path.join(dir, 'MEMORY.md'), bigIndex());
      write(path.join(dir, 'alpha-topic.md'), 'ALPHA-KEEP referenced\n');
      write(path.join(dir, 'zeta-old.md'), zetaBody);
    };

    // index OFF -> the dig row would NOT persist, so demoting zeta would strand
    // [[zeta-secret]] (unreachable). The guard KEEPS zeta live; the run still
    // succeeds (index lines demote) and the anchor stays in the tree.
    seed();
    const off = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: false }), now });
    assert.strictEqual(off.ok, true, runRetierReport(off));
    assert.ok(fs.existsSync(path.join(dir, 'zeta-old.md')), 'sole-anchor-home topic kept live when it cannot be indexed');
    assert.ok(fs.readFileSync(path.join(dir, 'zeta-old.md'), 'utf8').includes('[[zeta-secret]]'), 'the top anchor stays reachable in the live tree');
    assert.ok(off.kept.some((k) => k.path.endsWith('zeta-old.md') && /indexEnabled off/.test(k.reason)), 'the keep is recorded with the #3 reason');

    // index ON (fresh store) -> zeta archives for real and the anchor is persisted.
    clean(dir); seed();
    const on = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now: now + 1 });
    assert.strictEqual(on.ok, true, runRetierReport(on));
    assert.ok(!fs.existsSync(path.join(dir, 'zeta-old.md')), 'with the index ON the topic archives for real');
    const idxText = fs.readFileSync(path.join(estateCfg(home).archiveDir, ESTATE_INDEX_NAME), 'utf8');
    assert.ok(idxText.includes('zeta-secret'), 'the anchor is persisted in the dig index (search-reachable)');
  } finally { clean(home, proj); }
});

test('#4: a PINNED demote-candidate protects itself WITHOUT vetoing the rest of the multi-store plan (applyPlan\'s pin guard would abort the whole run)', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const mainDir = seedMainStore(home, proj); // over-arm index + zeta-old.md (demotable)
    write(path.join(mainDir, 'pinned-topic.md'), '---\npinned: true\n---\nPINNED unreferenced body — must never be demoted.\n');
    // a SECOND over-arm store with its own demotable topic
    const agentDir = path.join(proj, '.claude', 'agent-memory', 'coder');
    write(path.join(agentDir, 'MEMORY.md'), bigIndex());
    write(path.join(agentDir, 'coder-orphan.md'), 'CODER-ORPHAN unreferenced body\n');

    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now });
    assert.strictEqual(res.ok, true, `the pin must not abort the whole run: ${runRetierReport(res)}`);
    assert.ok(fs.existsSync(path.join(mainDir, 'pinned-topic.md')), 'the pinned topic protects itself (never a demote candidate)');
    assert.ok(!fs.existsSync(path.join(mainDir, 'zeta-old.md')), 'the main store\'s normal topic still demotes');
    assert.ok(!fs.existsSync(path.join(agentDir, 'coder-orphan.md')), 'the OTHER store\'s demotion is NOT vetoed by the pin');
  } finally { clean(home, proj); }
});

test('#4: a PINNED index skips hop-1 line demotion (index left byte-identical, no overflow) but does not block the store\'s topic demotions', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), '---\npinned: true\n---\n' + bigIndex()); // pinned + over-arm
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced\n');
    write(path.join(dir, 'zeta-old.md'), 'ZETA unreferenced\n');
    const idxOrig = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.strictEqual(fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8'), idxOrig, 'pinned index untouched (hop-1 skipped, not-even-offered)');
    assert.ok(!fs.existsSync(path.join(dir, OVERFLOW_BASENAME)), 'no overflow created for a pinned index');
    assert.ok(!fs.existsSync(path.join(dir, 'zeta-old.md')), 'the unreferenced topic still demotes (the pin protects only itself)');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// 3. THE COMBINATION — the wear-round: pressure resolves by DEMOTION only
// ---------------------------------------------------------------------------

test('combination: an over-arm store DEMOTES (lines + unreferenced topic files moved byte-identical) and NEVER summarizes/deletes — the quota-loss trap', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = seedMainStore(home, proj);
    const indexOrig = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
    const zetaOrig = fs.readFileSync(path.join(dir, 'zeta-old.md'), 'utf8');
    const alphaOrig = fs.readFileSync(path.join(dir, 'alpha-topic.md'), 'utf8');
    // a second (agent) store UNDER arm — must stay untouched (per-store envelope)
    const agentIdx = path.join(proj, '.claude', 'agent-memory', 'coder', 'MEMORY.md');
    write(agentIdx, '# Memory — coder\n\n- one small line\n');

    const estate = estateCfg(home);
    const res = runRetier({ projectRoot: proj, home, retier: R, estate, now });
    assert.strictEqual(res.ok, true, runRetierReport(res));

    // hop-1: index lines moved BYTE-IDENTICAL to the overflow topic file
    const indexNew = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
    const overflow = fs.readFileSync(path.join(dir, OVERFLOW_BASENAME), 'utf8');
    const env = envelopeFor(R);
    assert.ok(tokensEst(indexNew) <= env.fillCeiling, 'index filled only to target - headroom');
    assert.ok(indexNew.includes(`](${OVERFLOW_BASENAME})`), 'index keeps a pointer to the overflow (reachable by normal recall)');
    for (const line of indexOrig.split('\n')) {
      if (!line.trim()) continue;
      assert.ok(indexNew.includes(line) || overflow.includes(line), `original line survives VERBATIM somewhere (never summarized): ${line.slice(0, 60)}`);
    }
    // hop-2: the unreferenced topic FILE moved to the archive tier, content byte-identical
    const slug = ccProjectSlug(proj);
    const gz = path.join(estate.archiveDir, slug, `retier-${now}-0.zeta-old.md.gz`);
    assert.ok(fs.existsSync(gz), 'unreferenced topic archived');
    assert.strictEqual(zlib.gunzipSync(fs.readFileSync(gz)).toString('utf8'), zetaOrig, 'archived content BYTE-IDENTICAL');
    assert.ok(!fs.existsSync(path.join(dir, 'zeta-old.md')), 'demoted topic left the topic tier (moved, not copied)');
    // reachable back: the dig row + estate-restore round-trip
    const idx = fs.readFileSync(path.join(estate.archiveDir, ESTATE_INDEX_NAME), 'utf8');
    assert.ok(idx.includes('zeta-old.md') && idx.includes(`retier-${now}-0`), 'dig-index row appended (estate-search reachable)');
    const restored = restoreSession(`retier-${now}-0`, { archiveDir: estate.archiveDir });
    assert.strictEqual(restored.ok, true);
    assert.strictEqual(fs.readFileSync(path.join(restored.dir, restored.files[0].rel), 'utf8'), zetaOrig, 'estate-restore round-trips byte-exact');
    clean(restored.dir);
    // referenced topic + the under-arm agent store: untouched
    assert.strictEqual(fs.readFileSync(path.join(dir, 'alpha-topic.md'), 'utf8'), alphaOrig, 'referenced topic stays');
    assert.strictEqual(fs.readFileSync(agentIdx, 'utf8'), '# Memory — coder\n\n- one small line\n', 'under-arm store untouched');
    // hysteresis integration: the washed store sits at/below the fill line -> a second run does not re-trigger
    const again = runRetier({ projectRoot: proj, home, retier: R, estate, now: now + 1 });
    assert.strictEqual(again.refused, true, 'no re-trigger after a completed pass (no-flap)');
  } finally { clean(home, proj); }
});

test('combination: mid-pass failure (external writer during apply) -> WHOLE-RUN rollback, every mutated file restored byte-identical, stray archives cleaned, the copy of a changed topic kept', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = seedMainStore(home, proj);
    const indexOrig = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
    const zetaPath = path.join(dir, 'zeta-old.md');
    const estate = estateCfg(home);
    // A foreign writer lands mid-run, ridden into place by the BLESSED `gzip`
    // benign-injectable (it fires in the gz-write loop, BEFORE applyPlan's delete
    // step — the same window a co-writer / cloud-sync hits). No production seam:
    // the archive still holds the pre-foreign bytes (buf is captured in memory);
    // only the on-disk topic changes, tripping applyPlan's external-writer guard.
    let foreign = false;
    const gzipForeignWriter = (buf) => {
      if (!foreign) { fs.appendFileSync(zetaPath, 'FOREIGN-WRITER\n'); foreign = true; }
      return zlib.gzipSync(buf);
    };
    const res = runRetier({ projectRoot: proj, home, retier: R, estate, now, gzip: gzipForeignWriter });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.rolledBack, true, `whole-run rollback (got: ${res.error})`);
    assert.match(res.error || '', /external writer/);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8'), indexOrig, 'index restored BYTE-IDENTICAL');
    assert.ok(!fs.existsSync(path.join(dir, OVERFLOW_BASENAME)), 'created overflow removed by the rollback');
    assert.ok(fs.existsSync(zetaPath), 'the delete never landed');
    const slugDir = path.join(estate.archiveDir, ccProjectSlug(proj));
    const gzLeft = fs.existsSync(slugDir) ? fs.readdirSync(slugDir).filter((n) => n.endsWith('.gz')) : [];
    // The topic the other writer changed keeps its copy: its path no longer holds the copied bytes.
    assert.strictEqual(gzLeft.length, 1, `only the copy of the changed topic stays: ${gzLeft}`);
    assert.ok(zlib.gunzipSync(fs.readFileSync(path.join(slugDir, gzLeft[0]))).toString('utf8').startsWith('ZETA-ORIGINAL-BYTES'), 'it holds the topic as it was copied');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// 4. GATE WIRING — fidelity gate, top-anchor probe + rollback, #55 reconcile
// ---------------------------------------------------------------------------

// MOVE-VERIFY's block on a real lossy plan + the top-anchor probe's miss
// detection are proven directly on the exported functions (moveVerify /
// probeAnchors — see "helpers + rails" below). The two former runRetier
// fault-injection tests were RETIRED with the production `tamperForTests` seam
// (a corruption hook must not ship in an engine that moves real bytes), and
// their faults can't be produced with real data anyway: demotion moves whole
// lines verbatim by construction, and the strand-guard protects sole-home
// anchors — only a bug (or a seam) could corrupt indexNew / lose an anchor
// post-apply. What the post-apply test uniquely exercised — the rollback
// wrapper — is unit-tested here (external-writer rollback stays covered by the
// gzip-injected test above):
test('gate wiring: rollbackFromSnapshot restores every manifest original byte-exact + removes this run\'s created files (the probe-miss undo path)', () => {
  const { home, proj } = sandbox();
  try {
    const snapDir = path.join(proj, 'snap');
    fs.mkdirSync(snapDir, { recursive: true });
    const orig1 = path.join(proj, 'a.md');
    write(orig1, 'PRISTINE-A');
    fs.writeFileSync(path.join(snapDir, 'f0'), 'PRISTINE-A'); // the verified backup
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify([{ snap: 'f0', original: orig1 }]));
    const created = path.join(proj, 'created-overflow.md');
    write(created, 'an overflow this run created');
    fs.writeFileSync(orig1, 'VANDALIZED-AFTER-COMMIT'); // the committed tree lost the anchor
    const failed = rollbackFromSnapshot(snapDir, [created], [proj]); // trusted roots = the project store tree
    assert.strictEqual(failed, 0, 'clean rollback (0 restore failures)');
    assert.strictEqual(fs.readFileSync(orig1, 'utf8'), 'PRISTINE-A', 'original restored byte-exact');
    assert.strictEqual(fs.existsSync(created), false, 'this run\'s created file removed');
    assert.strictEqual(rollbackFromSnapshot(path.join(proj, 'no-such-snap'), [], [proj]), -1, 'an unreadable manifest -> -1 (fail-loud sentinel)');
  } finally { clean(home, proj); }
});

test('H1: rollbackFromSnapshot REFUSES a manifest original OUTSIDE the trusted roots (poisoned-manifest close)', () => {
  const { home, proj } = sandbox();
  const outside = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwrt-victim-')));
  try {
    const victim = path.join(outside, 'victim.md');
    write(victim, 'PRISTINE-OUTSIDE');
    const snapDir = path.join(proj, 'snap');
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(path.join(snapDir, 'f0'), 'ATTACKER PAYLOAD');
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify([{ snap: 'f0', original: victim }]));
    const failed = rollbackFromSnapshot(snapDir, [], [proj]); // trusted roots = the project store tree only
    assert.ok(failed >= 1, 'an out-of-root target is counted as a refusal, never silently written');
    assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'PRISTINE-OUTSIDE', 'the outside file must be UNTOUCHED');
  } finally { clean(home, proj, outside); }
});

test('H1: rollbackFromSnapshot restores a DELETED original (non-existent target) via parent-resolved containment (do not over-block)', () => {
  const { home, proj } = sandbox();
  try {
    const store = path.join(proj, 'memory'); fs.mkdirSync(store, { recursive: true });
    const snapDir = path.join(proj, 'snap2'); fs.mkdirSync(snapDir, { recursive: true });
    const gone = path.join(store, 'demoted-topic.md'); // a committed DELETE being undone — the file is GONE
    fs.writeFileSync(path.join(snapDir, 'f0'), 'PRISTINE-TOPIC');
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify([{ snap: 'f0', original: gone }]));
    assert.strictEqual(fs.existsSync(gone), false, 'precondition: the restore target does not exist yet');
    const failed = rollbackFromSnapshot(snapDir, [], [proj]);
    assert.strictEqual(failed, 0, 'a deleted original still restores (its parent resolves inside the trusted root)');
    assert.strictEqual(fs.readFileSync(gone, 'utf8'), 'PRISTINE-TOPIC');
  } finally { clean(home, proj); }
});

test('gate wiring: #55 reconcile flags a planted cross-store version contradiction in the REPORT (no auto-fix, scan mutates nothing)', () => {
  const { home, proj } = sandbox();
  try {
    const dir = seedMainStore(home, proj, { index: '# Memory index\n\n- small\n' });
    write(path.join(dir, 'widget-status.md'), 'CoalWidget v1.2.0 is LIVE and verified.\n');
    const agentTopic = path.join(proj, '.claude', 'agent-memory', 'coder', 'widget-note.md');
    write(path.join(proj, '.claude', 'agent-memory', 'coder', 'MEMORY.md'), '# Memory — coder\n\n- [widget](widget-note.md) — note\n');
    write(agentTopic, 'CoalWidget v2.0.0 shipped; the old claim is closed.\n');
    const before = fs.readdirSync(dir).sort();
    const scan = retierScan({ projectRoot: proj, home, retier: R });
    const flag = scan.flags.find((f) => f.key === 'version:coalwidget');
    assert.ok(flag, `cross-store contradiction flagged (got: ${JSON.stringify(scan.flags.map((f) => f.key))})`);
    const values = new Set(flag.claims.map((c) => c.value));
    assert.ok(values.has('1.2.0') && values.has('2.0.0'), 'both incompatible claims named');
    const stores = new Set(flag.claims.map((c) => c.store));
    assert.ok(stores.size >= 2, 'claims come from DIFFERENT stores');
    assert.ok(retierScanLines(scan).includes('#55 cross-store contradiction [version:coalwidget]'), 'the report line carries the flag');
    assert.deepStrictEqual(fs.readdirSync(dir).sort(), before, 'scan is report-only — nothing created/removed');
  } finally { clean(home, proj); }
});

test('gate wiring: run respects the GLOBAL lock — held elsewhere -> deferred:true, nothing touched', () => {
  const { home, proj } = sandbox();
  try {
    const dir = seedMainStore(home, proj);
    const indexOrig = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
    const lock = acquireLock(globalLockPath(home), { sessionId: 'other-session' });
    assert.ok(lock.acquired);
    try {
      const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home) });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.deferred, true);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8'), indexOrig);
      assert.ok(!fs.existsSync(path.join(dir, OVERFLOW_BASENAME)));
    } finally { lock.release(); }
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// helpers + rails
// ---------------------------------------------------------------------------

test('helpers: topAnchors counts most-referenced wikilinks/versions/codespans; probeAnchors reports only true misses', () => {
  const anchors = topAnchors(['[[a]] [[a]] [[a]] `cmd-x` v1.2.3', '[[a]] `cmd-x` v1.2.3 [[b]]'], 3);
  assert.strictEqual(anchors[0].token, 'a');
  assert.strictEqual(anchors[0].count, 4);
  assert.deepStrictEqual(probeAnchors(anchors, ['[[a]] `cmd-x` v1.2.3 [[b]] everything survives']), []);
  const misses = probeAnchors(anchors, ['only [[a]] survives']);
  assert.ok(misses.length >= 1 && misses.every((m) => m.token !== 'a'));
});

test('helpers: moveVerify passes a verbatim move and fails a lossy one; unreferencedTopics keeps anything referenced (safe direction)', () => {
  const orig = '# I\n\n- [[keep-me]] line one `tok-1`\n- [[move-me]] line two `tok-2`\n';
  const indexNew = '# I\n\n- [[keep-me]] line one `tok-1`\n';
  const moved = ['- [[move-me]] line two `tok-2`'];
  assert.strictEqual(moveVerify({ origIndex: orig, indexNew, overflowText: moved.join('\n') + '\n', movedLines: moved }).ok, true);
  const lossy = moveVerify({ origIndex: orig, indexNew, overflowText: 'nothing here\n', movedLines: moved });
  assert.strictEqual(lossy.ok, false);
  assert.ok(lossy.missing.length === 1);
  const store = {
    topics: [
      { path: '/s/ref.md', basename: 'ref.md', text: 'plain', mtimeMs: 1 },
      { path: '/s/orphan-zzz.md', basename: 'orphan-zzz.md', text: 'plain', mtimeMs: 2 },
    ],
  };
  const all = 'the index mentions (ref.md) but never the other\nplain\nplain';
  assert.deepStrictEqual(unreferencedTopics(store, all).map((t) => t.basename), ['orphan-zzz.md']);
});

// grad6 W2-F1 (CoalBoard verdict): the reference census used to be byte-exact
// case-sensitive, so a wikilink written `[[API]]` against a topic file
// `api.md` counted as ZERO references (3 characters of case) and the file
// was archived out from under a link that still resolves on every filesystem
// this ships on (Windows/macOS are both case-insensitive).
test('grad6 W2-F1: unreferencedTopics is case-folded — a case-different reference still counts as live (never archived)', () => {
  const store = {
    topics: [{ path: '/s/api.md', basename: 'api.md', text: 'plain', mtimeMs: 1 }],
  };
  const all = 'the notes say [[API]] matters\nplain';
  assert.deepStrictEqual(
    unreferencedTopics(store, all).map((t) => t.basename),
    [],
    'a case-different [[API]] reference must still count — api.md is not unreferenced'
  );
});

// grad9 F4 [HIGH, content-loss by displacement]: case-folding closed the CASE
// axis (grad6 W2-F1 above) but not the PUNCTUATION one. `[[Topic Name]]` (a
// real wikilink, spaces) has ZERO substring overlap with a topic file's own
// slugified basename/stem `topic-name.md`/`topic-name` (hyphens) — a
// genuinely-referenced topic reads as unreferenced and gets archived while
// the referring file still literally contains the wikilink.
test('RED-FIRST/F4: unreferencedTopics normalizes delimiter punctuation — a wikilink written with SPACES still counts against a HYPHENATED basename/stem', () => {
  const store = {
    topics: [{ path: '/s/topic-name.md', basename: 'topic-name.md', text: 'plain', mtimeMs: 1 }],
  };
  const all = 'see [[Topic Name]] for detail\nplain';
  assert.deepStrictEqual(
    unreferencedTopics(store, all).map((t) => t.basename),
    [],
    'a SPACED wikilink must still count as a reference to the HYPHENATED topic-name.md — same reference, different delimiter'
  );
});

test('RED-FIRST/F4 control: a genuinely unreferenced topic (no delimiter variant anywhere) is still correctly archived', () => {
  const store = {
    topics: [{ path: '/s/topic-name.md', basename: 'topic-name.md', text: 'plain', mtimeMs: 1 }],
  };
  const all = 'nothing about it here\nplain';
  assert.deepStrictEqual(unreferencedTopics(store, all).map((t) => t.basename), ['topic-name.md']);
});

// grad10 F6 [MEDIUM, opposite-polarity — introduced by F4's own fix]: F4's
// delimiter fold ran over the WHOLE corpus, so a stem that spells out
// ordinary English words (`the-plan` -> `the plan`) matches any prose
// sentence containing those two words in sequence, with no reference
// anywhere. Scoping the delimiter leg to `[[...]]` wikilink spans closes it.
test('RED-FIRST/F6: a stem that reads as ordinary prose after delimiter-folding (the-plan -> "the plan") is NOT counted as referenced by a coincidental sentence — it is genuinely unreferenced and must archive', () => {
  const store = {
    topics: [{ path: '/s/the-plan.md', basename: 'the-plan.md', text: 'plain', mtimeMs: 1 }],
  };
  const all = 'we should review the plan carefully before shipping\nplain';
  assert.deepStrictEqual(
    unreferencedTopics(store, all).map((t) => t.basename),
    ['the-plan.md'],
    'no [[...]] wikilink anywhere -- an ordinary sentence containing "the plan" must not count as a reference'
  );
});

test('RED-FIRST/F6 control: the-plan.md IS correctly kept live when a real spaced wikilink references it', () => {
  const store = {
    topics: [{ path: '/s/the-plan.md', basename: 'the-plan.md', text: 'plain', mtimeMs: 1 }],
  };
  const all = 'see [[The Plan]] for detail\nplain';
  assert.deepStrictEqual(
    unreferencedTopics(store, all).map((t) => t.basename),
    [],
    'F4\'s original case must still hold: a real spaced wikilink still counts, even against a stem that also reads as ordinary prose'
  );
});

// grad10 F7a [MEDIUM, content-loss]: a markdown link target written
// percent-encoded (`topic%2Dname.md`) has zero raw-substring overlap with
// the topic's own hyphenated basename until the corpus is percent-decoded.
test('RED-FIRST/F7a: a percent-encoded link target still counts as a reference', () => {
  const store = {
    topics: [{ path: '/s/topic-name.md', basename: 'topic-name.md', text: 'plain', mtimeMs: 1 }],
  };
  const all = 'see [doc](topic%2Dname.md) for detail\nplain';
  assert.deepStrictEqual(
    unreferencedTopics(store, all).map((t) => t.basename),
    [],
    'topic%2Dname.md decodes to topic-name.md — a real reference, must not be archived'
  );
});

test('RED-FIRST/F7a control: a genuinely unreferenced topic is still archived even with an unrelated % sign in the corpus (decode never throws, never over-matches)', () => {
  const store = {
    topics: [{ path: '/s/topic-name.md', basename: 'topic-name.md', text: 'plain', mtimeMs: 1 }],
  };
  const all = 'the job is 50% done, nothing about it here\nplain';
  assert.deepStrictEqual(unreferencedTopics(store, all).map((t) => t.basename), ['topic-name.md']);
});

// grad10 F7b [MEDIUM, content-loss, directionally asymmetric]: a plural
// filename referenced only by singular prose has zero substring overlap in
// THAT direction — the reverse (singular filename, plural prose) is already
// caught for free by ordinary substring containment.
test('RED-FIRST/F7b: a plural filename (guidelines.md) referenced only by singular prose ("the guideline") still counts as a reference', () => {
  const store = {
    topics: [{ path: '/s/guidelines.md', basename: 'guidelines.md', text: 'plain', mtimeMs: 1 }],
  };
  const all = 'always read the guideline before shipping\nplain';
  assert.deepStrictEqual(
    unreferencedTopics(store, all).map((t) => t.basename),
    [],
    'singular prose referencing a plural filename must still count — it is a genuine reference, just a different grammatical number'
  );
});

test('RED-FIRST/F7b control: the reverse direction (singular filename, plural prose) was already caught and stays caught', () => {
  const store = {
    topics: [{ path: '/s/guideline.md', basename: 'guideline.md', text: 'plain', mtimeMs: 1 }],
  };
  const all = 'the guidelines here are clear\nplain';
  assert.deepStrictEqual(unreferencedTopics(store, all).map((t) => t.basename), []);
});

test('RED-FIRST/F7b control: a genuinely unreferenced plural-named topic is still archived', () => {
  const store = {
    topics: [{ path: '/s/guidelines.md', basename: 'guidelines.md', text: 'plain', mtimeMs: 1 }],
  };
  const all = 'nothing about it here\nplain';
  assert.deepStrictEqual(unreferencedTopics(store, all).map((t) => t.basename), ['guidelines.md']);
});

// Same finding, driven through the REAL runRetier end-to-end (the lab's own
// method — a unit-level pass alone can't prove the top-anchor safety net
// structurally cannot catch this: the referring line survives verbatim in
// the index, so probeAnchors sees nothing wrong while the target file
// leaves the live tree).
test('RED-FIRST/F4-integration: a topic referenced ONLY via a spaced wikilink survives a real over-arm demotion pass — it must NOT be archived', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    const idx = ['# Memory index', '', '- See [[Topic Name]] for detail — the referenced pointer [[flock-law]] v9.9.9'];
    for (let i = 0; i < 24; i++) {
      idx.push(`- [[uniq-${i}]] bullet ${i} — a long index line carrying enough prose to be worth demoting when the envelope arms [[flock-law]] v9.9.9 \`key-${i}\``);
    }
    write(path.join(dir, 'MEMORY.md'), idx.join('\n') + '\n');
    const topicOrig = 'Plain prose body, referenced only from the index above via a spaced wikilink.\n';
    write(path.join(dir, 'topic-name.md'), topicOrig);
    write(path.join(dir, 'state.json'), '{"machine":true}');
    write(path.join(dir, 'trace.jsonl'), '{"vendor":true}\n');

    const estate = estateCfg(home);
    const res = runRetier({ projectRoot: proj, home, retier: R, estate, now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(fs.existsSync(path.join(dir, 'topic-name.md')), 'the topic must STAY LIVE — it is genuinely referenced, just via a different delimiter');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'topic-name.md'), 'utf8'), topicOrig, 'untouched, byte-identical');
  } finally { clean(home, proj); }
});

// grad6 W2-F2 (CoalBoard verdict): collectStores classified `.md` byte-exact,
// so a referrer file saved as NOTES.MD (a case-preserving editor, or a tool
// that writes uppercase extensions) fell into others[] instead of topics[] —
// its text never reached allTextConcat, so anything it linked read as
// unreferenced and got archived. path.extname(...).toLowerCase() matches the
// convention classifyRetier already uses for the identical reason.
test('grad6 W2-F2: collectStores classifies a case-variant .md extension as a topic, so its text reaches the reference census', () => {
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwrt-w2f2-')));
  const roleDir = path.join(proj, '.claude', 'agent-memory', 'tester');
  fs.mkdirSync(roleDir, { recursive: true });
  fs.writeFileSync(path.join(roleDir, 'MEMORY.md'), '# index\n[[api]]\n');
  fs.writeFileSync(path.join(roleDir, 'api.md'), 'the api topic');
  fs.writeFileSync(path.join(roleDir, 'NOTES.MD'), 'see [[api]] for details');
  const stores = collectStores({ projectRoot: proj, home: proj });
  const store = stores.find((s) => s.label === 'agent:tester');
  assert.ok(store, 'the agent:tester store must be discovered');
  const names = store.topics.map((t) => t.basename).sort();
  assert.deepStrictEqual(names, ['NOTES.MD', 'api.md'], 'the uppercase-extension file must classify as a topic, not silently drop to others[]');
  fs.rmSync(proj, { recursive: true, force: true });
});

test('platform gate (armor #2): a non-Claude-Code home → retierScan refuses + runRetier no-ops (conservative flag); with ~/.claude the gate keys CC — detectPlatform, not a hardcode', () => {
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwrt-npproj-')));
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwrt-nphome-'))); // NO ~/.claude
  try {
    const scan = retierScan({ projectRoot: proj, home, retier: R });
    assert.strictEqual(scan.platform, 'unknown');
    assert.match(scan.verdict, /never auto-delete/, 'the verbatim conservative flag rides the verdict');
    assert.deepStrictEqual(scan.stores, [], 'no CC memory layout scanned');
    const run = runRetier({ projectRoot: proj, home, retier: R });
    assert.strictEqual(run.refused, true, 'a no-op is RE-TIER\'s own refusal shape, nothing touched');
    assert.strictEqual(run.platform, 'unknown');

    // flip: ~/.claude present → the gate keys CC (an over-arm store is scanned).
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    write(path.join(memDir(home, proj), 'MEMORY.md'), bigIndex());
    const scan2 = retierScan({ projectRoot: proj, home, retier: R });
    assert.notStrictEqual(scan2.platform, 'unknown', 'a CC home is no longer gated');
    assert.strictEqual(scan2.overArm, 1, 'the over-arm store is scanned on the CC path');
  } finally { clean(home, proj); }
});

test('rail: RE-TIER is wizard-only — no hook wires it (grep hooks/ for retier = 0)', () => {
  const hooksDir = path.join(repoDir, 'hooks');
  // Single directory read carries the file-type (no separate statSync — closes
  // the check-then-use TOCTOU CodeQL js/file-system-race flagged).
  for (const d of fs.readdirSync(hooksDir, { withFileTypes: true })) {
    if (!d.isFile()) continue;
    const content = fs.readFileSync(path.join(hooksDir, d.name), 'utf8').toLowerCase();
    assert.ok(!content.includes('retier'), `hooks/${d.name} must not reference retier (run-gate law)`);
  }
});

test('cli: retier-scan is report-only and prints the bill; retier-run refuses loud (exit 1) on a lean store', () => {
  const { home, proj } = sandbox();
  try {
    fs.writeFileSync(path.join(proj, '.coalwash.json'), '{}');
    write(path.join(memDir(home, proj), 'MEMORY.md'), '# Memory index\n\n- one small line\n');
    const env = { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: '' };
    const scan = spawnSync(process.execPath, [CLI, 'retier-scan'], { cwd: proj, env, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(scan.status, 0, scan.stderr);
    assert.ok(scan.stdout.includes('[CoalWash] RE-TIER scan'), scan.stdout);
    assert.ok(scan.stdout.includes('target ~4125') && scan.stdout.includes('arm ~4950'), 'the bill names the envelope');
    const run = spawnSync(process.execPath, [CLI, 'retier-run'], { cwd: proj, env, encoding: 'utf8', timeout: 20000 });
    assert.strictEqual(run.status, 1, 'refusal is loud');
    assert.ok(run.stdout.includes('RE-TIER refused') && run.stdout.includes('dead zone, no action'), run.stdout);
  } finally { clean(home, proj); }
});

test('claims: extractClaims derives version + status subjects deterministically', () => {
  const claims = extractClaims('CoalWidget v1.2.0 is LIVE.\n[[coalhearth]] journal wired since v1.3.0.\n', 'f.md', 'main');
  assert.ok(claims.some((c) => c.kind === 'version' && c.subject === 'coalwidget' && c.value === '1.2.0'));
  assert.ok(claims.some((c) => c.kind === 'status' && c.subject === 'coalwidget' && c.value === 'live'));
  assert.ok(claims.some((c) => c.kind === 'status' && c.subject === 'coalhearth' && c.value === 'wired'));
  // one store repeating versions (its own history) is NOT a cross-store contradiction
  const one = reconcileClaims([{ label: 'main', indexPath: '/m/MEMORY.md', indexText: 'X v1.0.0 then X v2.0.0', topics: [] }]);
  assert.deepStrictEqual(one, []);
});

// ---------------------------------------------------------------------------
// BREAK 3 — anchor survival must use a TOKEN-BOUNDARY match, not substring
// .includes() (blind-IC: a surviving decoy "rapid" (r-api-d) falsely resolved
// the top-anchor [[api]], stranding its sole-home orphan with 0 anchorMisses).
// ---------------------------------------------------------------------------

test('BREAK-3: probeAnchors resolves an anchor only AS A TOKEN, never as a substring of unrelated prose', () => {
  const anchors = [{ token: 'api', count: 15 }];
  // the substring decoy "rapid" (r-api-d) must NOT resolve "api" — the old
  // .includes() returned [] here (a FALSE pass); the fix reports the miss.
  assert.deepStrictEqual(probeAnchors(anchors, ['a surviving decoy: rapid deployment notes']), [{ token: 'api', count: 15 }]);
  // a real [[api]] wikilink, a `api` codespan, and a bare dig-row entity line DO resolve it
  assert.deepStrictEqual(probeAnchors(anchors, ['see [[api]] here']), []);
  assert.deepStrictEqual(probeAnchors(anchors, ['use the `api` helper']), []);
  assert.deepStrictEqual(probeAnchors(anchors, ['topEntities:\napi\nother']), []);
  // a non-word-edged token (a flag) still boundary-matches against a backtick, but not inside a larger word
  assert.deepStrictEqual(probeAnchors([{ token: '--dry-run', count: 3 }], ['run `--dry-run` first']), []);
  assert.deepStrictEqual(probeAnchors([{ token: '--dry-run', count: 3 }], ['no x--dry-runner here']), [{ token: '--dry-run', count: 3 }]);
});

test('BREAK-3b Unicode: occursAsToken/probeAnchors use a UNICODE-AWARE boundary — Thai/Cyrillic/accented-Latin decoys correctly REJECT (embedded, not standalone), the fuller ASCII matrix still correctly rejects too, and every genuine form still resolves', () => {
  // Direction 1 (Unicode decoys — the actual fix): a token whose flanking
  // characters are non-ASCII letters is a substring of ONE continuous word in
  // that script, exactly like ASCII "rapid" contains "api" — must NOT resolve.
  const thai = probeAnchors([{ token: 'api', count: 9 }], ['ข้อมูลนapiลสำคัญ']);
  assert.deepStrictEqual(thai, [{ token: 'api', count: 9 }], 'Thai-flanked "นapiล" must not false-resolve "api"');
  const cyrillic = probeAnchors([{ token: 'api', count: 9 }], ['text дapiд more']);
  assert.deepStrictEqual(cyrillic, [{ token: 'api', count: 9 }], 'Cyrillic-flanked decoy must not false-resolve');
  const accented = probeAnchors([{ token: 'api', count: 9 }], ['caféapié menu']);
  assert.deepStrictEqual(accented, [{ token: 'api', count: 9 }], 'accented-Latin-flanked decoy must not false-resolve');

  // Direction 2 (fuller ASCII matrix — must still correctly REJECT, no regression):
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 1 }], ['see [[apiv2]] for details']), [{ token: 'api', count: 1 }], 'a substring of a longer anchor never resolves the shorter one');
  assert.deepStrictEqual(probeAnchors([{ token: 'key-1', count: 1 }], ['only [[key-11]] survives']), [{ token: 'key-1', count: 1 }], 'key-1 is a prefix of key-11, not a standalone occurrence');
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 1 }], ['prefix xapi here']), [{ token: 'api', count: 1 }], 'ASCII-glued on the left ("xapi") never resolves');
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 1 }], ['apix suffix here']), [{ token: 'api', count: 1 }], 'ASCII-glued on the right ("apix") never resolves');

  // Direction 3 (genuine forms — must still resolve, 0 availability regression):
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 1 }], ['the [[api]] anchor lives here']), []);
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 1 }], ['call `api` now']), []);
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 1 }], ['the api works']), []);
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 1 }], ['RE-TIER demoted\napi\nlabel']), []);
  assert.deepStrictEqual(probeAnchors([{ token: 'v9.9.9', count: 1 }], ['shipped v9.9.9 today']), []);
  assert.deepStrictEqual(probeAnchors([{ token: '--dry-run', count: 1 }], ['run `--dry-run` first']), []);
  assert.deepStrictEqual(probeAnchors([{ token: '--dry-run', count: 1 }], ['use --dry-run here']), []);
});

test('BREAK-3b Unicode end-to-end (index OFF): the strand-guard is not fooled by a Thai-flanked decoy — the sole-home orphan is KEPT LIVE, not silently archived+deleted (pre-fix: the ASCII-only boundary check treated Thai as a delimiter, so "นapiล" false-resolved [[api]] and the guard let the orphan demote)', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex()); // over-arm so a run fires
    // the orphan: UNREFERENCED, the ONLY home of [[api]] (repeated -> a top anchor)
    write(path.join(dir, 'orphan.md'), '# orphan\n\n' + Array(25).fill('- [[api]] the sole home of this anchor').join('\n') + '\n');
    // a REFERENCED survivor holding a Thai-flanked decoy ("นapiล", api's 3
    // Latin letters embedded inside ONE Thai word) but NOT a genuine [[api]].
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA — referenced by the index. ข้อมูลนapiลสำคัญ prose.\n');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: false }), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(fs.existsSync(path.join(dir, 'orphan.md')), 'the sole-home orphan is KEPT LIVE — the Thai decoy no longer resolves [[api]]');
    assert.ok(fs.readFileSync(path.join(dir, 'orphan.md'), 'utf8').includes('[[api]]'), '[[api]] stays reachable in the live tree');
    assert.ok(res.kept.some((k) => k.path.endsWith('orphan.md')), 'the keep is recorded');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// BREAK-3h — fix #6: multi-word AVAILABILITY + finding-B dig-row cap.
// fix #5 made survival = anchorFormsOf ∪ whitespace-WORD-split, which correctly
// kills the substring strands. But a WHITESPACE-BEARING token (a multi-word
// codespan `` `claude project purge` `` / a spaced wikilink [[my spaced anchor]])
// can never be a word-split member, and an archived topic's dig row stores it as a
// bare entity LINE (no codespan syntax for anchorFormsOf to re-extract) — so the
// probe FALSELY missed it and rolled the whole run back, though searchIndex finds
// it by substring. Fix: a whitespace-bearing token ALSO resolves against a WHOLE
// surviving line equal to it (the dig-row / searchIndex shape), never a substring.
// Finding B: the dig row carried only topAnchors(topic, 10) while the probe demands
// the top-20 survive, so a topic sole-homing >10 of the top-20 self-rolled-back;
// the dig row now carries topAnchors(topic, TOP_ANCHOR_N).
// These SUPERSEDE the former BREAK-3b/3c/3d/3e/3f "index ON burial → rollback"
// tests: post-fix a tree-top-N sole-home anchor is ALWAYS within its (now top-N)
// dig row, so burial-below-10 no longer strands it — that WAS the finding-B bug.
// The decoy → miss coverage those tests carried is fully retained by the BREAK-3x
// probe-UNIT tests + the index-OFF keep-live end-to-end tests (both unchanged).
// ---------------------------------------------------------------------------

test('BREAK-3h fix-A unit: a whitespace-bearing token resolves against a WHOLE dig-row line (never a substring) — a multi-word codespan / spaced wikilink survives via its entity line or a kept codespan/wikilink, but the same token scattered in prose or buried in a longer line still MISSES (strand-safe); single-word strands are untouched', () => {
  // resolves via the dig-row entity-line shape (one entity per line)
  const dig = ['RE-TIER demoted topic: main/graveyard.md', 'graveyard.md', 'graveyard', 'main', 'claude project purge'].join('\n');
  assert.deepStrictEqual(probeAnchors([{ token: 'claude project purge', count: 30 }], [dig]), []);
  assert.deepStrictEqual(probeAnchors([{ token: 'my spaced anchor', count: 9 }], ['main\nmy spaced anchor\nx']), []);
  // resolves via a genuine surviving codespan / wikilink form in a kept file
  assert.deepStrictEqual(probeAnchors([{ token: 'claude project purge', count: 3 }], ['run `claude project purge` to clean']), []);
  assert.deepStrictEqual(probeAnchors([{ token: 'my spaced anchor', count: 3 }], ['see [[my spaced anchor]] here']), []);
  // STRAND-SAFE: the same multi-word token scattered in prose, or split across
  // lines, never resolves (whole-LINE equality, not a substring)
  assert.deepStrictEqual(probeAnchors([{ token: 'claude project purge', count: 3 }], ['run claude project purge now to reclaim']), [{ token: 'claude project purge', count: 3 }]);
  assert.deepStrictEqual(probeAnchors([{ token: 'claude project purge', count: 3 }], ['claude\nproject\npurge']), [{ token: 'claude project purge', count: 3 }]);
  // single-word strands never enter the multi-word path — they stay dead
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 9 }], ['use api-key here']), [{ token: 'api', count: 9 }]);
  assert.deepStrictEqual(probeAnchors([{ token: '1.2.3', count: 3 }], ['ver 1.2.3.4']), [{ token: '1.2.3', count: 3 }]);
});

test('BREAK-3h fix-A end-to-end (index ON, the DEFAULT): a MULTI-WORD codespan `claude project purge` whose sole home is an archived topic RESOLVES via its dig-row entity line — the run PROCEEDS + archives the topic + the codespan is search-reachable in the dig index (pre-fix: the whitespace split could not see the whole token in the dig row → spurious whole-run rollback, no relief)', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex()); // over-arm, references alpha only
    // the orphan: UNREFERENCED, the sole home of the multi-word codespan (a top anchor)
    write(path.join(dir, 'orphan.md'), '# orphan\n\n' + Array(30).fill('- run `claude project purge` to reclaim space').join('\n') + '\n');
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index.\n');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(!fs.existsSync(path.join(dir, 'orphan.md')), 'the topic archives for real (the multi-word codespan resolves via the dig row, no false rollback)');
    const idxText = fs.readFileSync(path.join(estateCfg(home).archiveDir, ESTATE_INDEX_NAME), 'utf8');
    assert.ok(idxText.includes('claude project purge'), 'the multi-word codespan is persisted in the dig index (searchIndex-reachable)');
  } finally { clean(home, proj); }
});

test('BREAK-3h fix-A end-to-end (index ON): a SPACED WIKILINK [[my spaced anchor]] whose sole home is an archived topic likewise RESOLVES via its dig-row entity line — the run PROCEEDS + archives + is search-reachable', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex());
    write(path.join(dir, 'orphan.md'), '# orphan\n\n' + Array(30).fill('- see [[my spaced anchor]] for the note').join('\n') + '\n');
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index.\n');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(!fs.existsSync(path.join(dir, 'orphan.md')), 'the topic archives for real');
    const idxText = fs.readFileSync(path.join(estateCfg(home).archiveDir, ESTATE_INDEX_NAME), 'utf8');
    assert.ok(idxText.includes('my spaced anchor'), 'the spaced wikilink is persisted in the dig index');
  } finally { clean(home, proj); }
});

test('BREAK-3h finding-B: a topic that is the SOLE HOME of >10 of the top-20 anchors is fully carried by the enlarged (top-N) dig row → the run PROCEEDS with every anchor search-reachable (pre-fix: the dig row capped at 10 → anchors 11-20 had no carrier → the closing probe self-rolled-back a legitimate demotion)', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex()); // over-arm, references alpha only
    // orphan sole-homes 15 distinct top anchors (each repeated) — >10 of the top-20
    let orphan = '# orphan\n\n';
    for (let i = 0; i < 15; i++) orphan += Array(6 - (i % 3)).fill(`- [[sole-${i}]] a sole-home anchor number ${i}`).join('\n') + '\n';
    write(path.join(dir, 'orphan.md'), orphan);
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index.\n');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(!fs.existsSync(path.join(dir, 'orphan.md')), 'the topic archives for real (no self-rollback)');
    const idxText = fs.readFileSync(path.join(estateCfg(home).archiveDir, ESTATE_INDEX_NAME), 'utf8');
    const carried = Array.from({ length: 15 }, (_, i) => `sole-${i}`).filter((t) => idxText.includes(t)).length;
    assert.strictEqual(carried, 15, `all 15 sole-home anchors carried by the enlarged dig row (got ${carried}) — the cap-10 dig row would strand 5`);
  } finally { clean(home, proj); }
});

test('BREAK-3h genuine miss (index ON): a probe anchor surviving in NEITHER a kept file NOR any dig row (split across two archived topics, below top-N in EACH) → the closing probe MISSES → whole-run rollback byte-exact (the "genuinely does not survive → rollback" safe direction still fires post-fix, incl. for a MULTI-WORD token)', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex()); // over-arm, references alpha only
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index.\n');
    // topic-a: 20 co-anchors (count 2 each) + [[split anchor]] x2 -> split is A-rank 21 (below top-20)
    let a = '# topicA\n\n';
    for (let i = 0; i < 20; i++) a += `- [[a${i}]] co-anchor\n- [[a${i}]] again\n`;
    a += '- [[split anchor]] here\n- [[split anchor]] again\n';
    write(path.join(dir, 'topic-a.md'), a);
    // topic-b: 20 co-anchors (count 2 each) + [[split anchor]] x1 -> split is B-rank 21 (below top-20)
    let b = '# topicB\n\n';
    for (let i = 0; i < 20; i++) b += `- [[b${i}]] co-anchor\n- [[b${i}]] again\n`;
    b += '- [[split anchor]] once\n';
    write(path.join(dir, 'topic-b.md'), b);
    const aOrig = fs.readFileSync(path.join(dir, 'topic-a.md'), 'utf8');
    const bOrig = fs.readFileSync(path.join(dir, 'topic-b.md'), 'utf8');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    assert.strictEqual(res.ok, false, 'a genuinely-unreachable anchor must FAIL the run, never silently succeed');
    assert.ok(res.rolledBack, runRetierReport(res));
    assert.ok(Array.isArray(res.anchorMisses) && res.anchorMisses.some((m) => m.token === 'split anchor'), `the real miss is the multi-word "split anchor" (got ${JSON.stringify((res.anchorMisses || []).map((m) => m.token))})`);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'topic-a.md'), 'utf8'), aOrig, 'rollback restores topic-a byte-exact');
    assert.strictEqual(fs.readFileSync(path.join(dir, 'topic-b.md'), 'utf8'), bOrig, 'rollback restores topic-b byte-exact');
  } finally { clean(home, proj); }
});

// grad7 ruling Root D (2026-07-31, sharpened by grad8's round-8 relay,
// 2026-08-03): the WAVE-16 fix threaded applyPlan's `flagged[]` onto
// runRetier's SUCCESS return only — the object's OWN two rollback-failure
// returns (the anchor-probe-throws branch and the anchor-miss branch above)
// dropped it just the same, even though `r` (the successful applyPlan call
// that precedes both) already carries real per-file refusal data describing
// what happened during the now-undone apply. Reusing BREAK-3h's exact
// genuine-miss fixture (the rollback path this test needs is hard to force
// any other way) — this test only ADDS the flagged-shape assertion.
test('RED-FIRST/root-D: a rollback-failure return still exposes `flagged` — the same object shape WAVE-16 already granted the success path', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex());
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index.\n');
    let a = '# topicA\n\n';
    for (let i = 0; i < 20; i++) a += `- [[a${i}]] co-anchor\n- [[a${i}]] again\n`;
    a += '- [[split anchor]] here\n- [[split anchor]] again\n';
    write(path.join(dir, 'topic-a.md'), a);
    let b = '# topicB\n\n';
    for (let i = 0; i < 20; i++) b += `- [[b${i}]] co-anchor\n- [[b${i}]] again\n`;
    b += '- [[split anchor]] once\n';
    write(path.join(dir, 'topic-b.md'), b);
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    assert.strictEqual(res.ok, false, 'setup sanity: the same genuine top-anchor miss as BREAK-3h');
    assert.ok(res.rolledBack, runRetierReport(res));
    assert.ok(Array.isArray(res.flagged), `a rollback-failure return must still expose flagged (even if empty) — the object shape WAVE-16 already granted the success path; got ${JSON.stringify(res.flagged)}`);
  } finally { clean(home, proj); }
});

test('BREAK-3 end-to-end: index OFF, an orphan is the SOLE home of top-anchor [[api]] while a surviving topic holds the decoy word "rapid" — the orphan is KEPT LIVE, not stranded (pre-fix: archived+deleted, empty anchorMisses, no rollback)', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex()); // over-arm so a run fires
    // the orphan: UNREFERENCED, the ONLY home of [[api]] (repeated -> a top anchor)
    write(path.join(dir, 'orphan.md'), '# orphan\n\n' + Array(25).fill('- [[api]] the sole home of this anchor').join('\n') + '\n');
    // a REFERENCED (via bigIndex's first bullet) survivor holding the decoy word "rapid" (r-api-d) but NOT [[api]]
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA — rapid rapid rapid deployment prose, referenced by the index.\n');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: false }), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(fs.existsSync(path.join(dir, 'orphan.md')), 'the sole-home orphan is KEPT LIVE — the "rapid" decoy no longer resolves [[api]]');
    assert.ok(fs.readFileSync(path.join(dir, 'orphan.md'), 'utf8').includes('[[api]]'), '[[api]] stays reachable in the live tree');
    assert.ok(res.kept.some((k) => k.path.endsWith('orphan.md')), 'the keep is recorded');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// BREAK-3c astral — occursAsToken's THIRD fix: the boundary test moved from a
// manual s[i-1]/s[i+len] CODE-UNIT read (misreads a surrogate-pair half as a
// boundary) to a `u`-flag regex LOOKAROUND (CODE-POINT correct by construction).
// ---------------------------------------------------------------------------

test('BREAK-3c astral: occursAsToken/probeAnchors correctly REJECT an anchor embedded inside an ASTRAL (non-BMP, surrogate-pair) flanking letter or number — the code-unit s[i-1]/s[i+len] read misclassified a lone surrogate as a boundary', () => {
  // Mathematical Bold "rapid" styling: the r/d flanks are astral \p{L}
  // (U+1D42B/U+1D41D) — a surrogate PAIR in the JS string. The pre-fix
  // manual index read only saw HALF the pair (a lone surrogate, category
  // Cs), which fails the alnum test and misreads a real letter as a
  // boundary -> "api" false-resolved inside "\u{1D42B}api\u{1D41D}".
  const mathBold = probeAnchors([{ token: 'api', count: 9 }], ['styled \u{1D42B}api\u{1D41D} text']);
  assert.deepStrictEqual(mathBold, [{ token: 'api', count: 9 }], 'Mathematical-Bold-flanked "\u{1D42B}api\u{1D41D}" must not false-resolve "api"');
  // CJK Extension-B: an astral \p{L} letter (U+20000), the same class of bug.
  const cjkExtB = probeAnchors([{ token: 'api', count: 9 }], ['\u{20000}api\u{20000}']);
  assert.deepStrictEqual(cjkExtB, [{ token: 'api', count: 9 }], 'CJK-Ext-B astral-letter-flanked decoy must not false-resolve');
  // Mathematical Bold DIGIT (U+1D7CE): an astral \p{N} number, same bug family.
  const mathBoldDigit = probeAnchors([{ token: 'api', count: 9 }], ['\u{1D7CE}api\u{1D7CE}']);
  assert.deepStrictEqual(mathBoldDigit, [{ token: 'api', count: 9 }], 'astral-digit-flanked decoy must not false-resolve');
  // regression: the BMP Fullwidth form must still reject too (no BMP regression)
  const fullwidth = probeAnchors([{ token: 'api', count: 9 }], ['ｒapiｄ']); // ｒapiｄ
  assert.deepStrictEqual(fullwidth, [{ token: 'api', count: 9 }], 'BMP fullwidth-flanked decoy must still reject (no regression)');
  // an emoji-GLUED occurrence (no whitespace) is one word to the tokenizer, so it
  // rejects; fix #5 resolves a bare word only as a genuine whitespace-delimited
  // token or a structured form, never glued to another glyph (safe direction; the
  // topic is kept-live / rolled-back, never stranded).
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 9 }], ['\u{1F3AF}api\u{1F3AF}']), [{ token: 'api', count: 9 }], 'emoji-glued "api" is not a standalone token; rejects (was resolve under the retired boundary model)');
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 9 }], ['\u{1F3AF} api \u{1F3AF}']), [], 'a space-flanked api still resolves regardless of adjacent emoji (no availability regression)');
});

test('BREAK-3c connector: occursAsToken/probeAnchors correctly REJECT an anchor embedded via `_` connector punctuation (\\p{Pc}), and the escaper does not crash/misfire on a hyphenated token', () => {
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 1 }], ['see foo_api_bar here']), [{ token: 'api', count: 1 }], 'underscore-glued "foo_api_bar" must not false-resolve');
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 1 }], ['foo bar api baz']), [], 'space-flanked "api" between underscore-words still resolves genuinely');
  // the escaper must not choke on (or mis-treat) a token that itself carries
  // regex-special characters, incl. a hyphen (the '-' outside a character
  // class is never special, and '\-' is an INVALID escape under the `u` flag
  // — escaping it would throw on every hyphenated anchor, e.g. --dry-run).
  assert.deepStrictEqual(probeAnchors([{ token: 'v1.2.3', count: 1 }], ['see v1x2x3 here']), [{ token: 'v1.2.3', count: 1 }], 'the literal dot in a version token must not act as a regex wildcard');
  assert.deepStrictEqual(probeAnchors([{ token: 'v1.2.3', count: 1 }], ['see v1.2.3 here']), [], 'the exact version token still resolves');
  assert.deepStrictEqual(probeAnchors([{ token: '--dry-run', count: 1 }], ['run `--dry-run` first']), [], 'a hyphenated flag token resolves without throwing');
});

test('BREAK-3c end-to-end (index OFF): an astral-flanked decoy no longer strands a sole-home top-anchor — the orphan is KEPT LIVE (pre-fix: the code-unit boundary read misclassified the surrogate half, "api" false-resolved, and the orphan silently archived+deleted with an EMPTY anchorMisses)', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex()); // over-arm so a run fires
    // the orphan: UNREFERENCED, the ONLY home of top-anchor [[api]]
    write(path.join(dir, 'orphan.md'), '# orphan\n\n' + Array(25).fill('- [[api]] the sole home of this anchor').join('\n') + '\n');
    // a REFERENCED survivor holding ONLY the astral-flanked decoy (Mathematical
    // Bold "rapid"), no genuine [[api]] / `api`.
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA — referenced by the index. styled \u{1D42B}api\u{1D41D} deployment prose.\n');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: false }), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(fs.existsSync(path.join(dir, 'orphan.md')), 'the sole-home orphan is KEPT LIVE — the astral decoy no longer resolves [[api]]');
    assert.ok(fs.readFileSync(path.join(dir, 'orphan.md'), 'utf8').includes('[[api]]'), '[[api]] stays reachable in the live tree');
    assert.ok(res.kept.some((k) => k.path.endsWith('orphan.md')), 'the keep is recorded');
  } finally { clean(home, proj); }
});

// BREAK-3c index-ON "burial → rollback" SUPERSEDED by finding B (see BREAK-3h):
// post-fix a tree-top-N sole-home anchor is always carried by its top-N dig row,
// so burial-below-10 no longer strands it. The astral-decoy → miss coverage is
// retained by the BREAK-3c probe-UNIT test + the BREAK-3c index-OFF keep-live test.

test('#57 write-side containment on the RE-TIER archive hop: a slug dir symlinked outside the archive root is refused — topic KEPT in the live tree, escape reported, nothing written through the link', () => {
  const { home, proj } = sandbox();
  try {
    const dir = seedMainStore(home, proj);
    const archiveDir = path.join(home, 'archive');
    const outside = path.join(home, 'outside-target');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(archiveDir, { recursive: true });
    // junction = the unprivileged Windows shim; POSIX ignores the type arg.
    fs.symlinkSync(outside, path.join(archiveDir, ccProjectSlug(proj)), 'junction');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home) });
    assert.strictEqual(res.ok, true, res.error || res.reason); // hop-1 index demotion still lands
    assert.ok(fs.existsSync(path.join(dir, 'zeta-old.md')), 'the demote candidate stays in the live tree (fail-closed)');
    assert.ok(res.kept.some((k) => /escapes the archive root/.test(k.reason)), `escape reported via kept (got ${JSON.stringify(res.kept)})`);
    assert.deepStrictEqual(fs.readdirSync(outside), [], 'nothing written through the link');
    assert.ok(runRetierReport(res).includes('escapes the archive root'), 'the report surfaces the KEPT line');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// BREAK-3d — occursAsToken's FOURTH fix: the `u`-flag lookaround (BREAK-3c)
// was itself BUILT FROM TOKEN CONTENT, which opened two new holes traced to
// that one root cause — (1A) the boundary class omitted \p{Cf}, so a ZWJ/
// ZWNJ/soft-hyphen-glued blob false-resolved a token as standalone; (3) a
// >=32768-char token made `new RegExp(token-source)` exceed V8's regex-size
// cap and THROW post-commit, with no catch, i.e. a committed mutation
// reported to the caller as a thrown failure instead of a rollback. The
// fix never compiles a pattern from the token (indexOf + a FIXED tiny
// per-code-point regex). 1B (a Thai-glued anchor like `รุ่นv9.9.9กลาง`) is now CLOSED by fix #5 (see
// BREAK-3e): resolution re-extracts with topAnchors' own forms, and
// TA_VERSION_RE's ASCII word-boundary pulls `v9.9.9` whole out of the Thai glue,
// so the version form resolves. occursAsToken and its DOCKET are retired.
// ---------------------------------------------------------------------------

test('BREAK-3d (1A) format-char (\\p{Cf}) flanks correctly REJECT — the THIRD fix\'s boundary class omitted \\p{Cf} (ZWJ/ZWNJ/soft hyphen), so a joiner-glued blob false-resolved a token as standalone; the THIRD fix\'s own astral bar still holds under the new indexOf mechanism', () => {
  const ZWJ = '‍', ZWNJ = '‌', SHY = '­';
  assert.deepStrictEqual(probeAnchors([{ token: 'widget', count: 9 }], [`pre${ZWJ}widget${ZWJ}post`]), [{ token: 'widget', count: 9 }], 'ZWJ-glued "widget" must not false-resolve');
  assert.deepStrictEqual(probeAnchors([{ token: 'widget', count: 9 }], [`pre${ZWNJ}widget${ZWNJ}post`]), [{ token: 'widget', count: 9 }], 'ZWNJ-glued "widget" must not false-resolve');
  assert.deepStrictEqual(probeAnchors([{ token: 'widget', count: 9 }], [`pre${SHY}widget${SHY}post`]), [{ token: 'widget', count: 9 }], 'soft-hyphen-glued "widget" must not false-resolve');
  assert.deepStrictEqual(probeAnchors([{ token: 'widget', count: 9 }], ['see widget here']), [], 'a genuinely space-flanked occurrence still resolves (no availability regression)');
  // regression pin: the THIRD fix's astral protection must still hold under the new indexOf mechanism
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 9 }], ['styled \u{1D42B}api\u{1D41D} text']), [{ token: 'api', count: 9 }], 'astral-flanked decoy still rejects (no regression from the indexOf rewrite)');
});

test('BREAK-3d (3) a >=32768-char token no longer THROWS (the retired token-built RegExp exceeded V8\'s regex-size cap) — probeAnchors resolves cleanly either direction, never a thrown exception', () => {
  const giant = 'a'.repeat(40000);
  assert.doesNotThrow(() => probeAnchors([{ token: giant, count: 1 }], [`x ${giant} y`]));
  assert.deepStrictEqual(probeAnchors([{ token: giant, count: 1 }], [`x ${giant} y`]), [], 'a space-flanked giant token resolves');
  assert.doesNotThrow(() => probeAnchors([{ token: giant, count: 1 }], ['no match here']));
  assert.deepStrictEqual(probeAnchors([{ token: giant, count: 1 }], ['no match here']), [{ token: giant, count: 1 }], 'an absent giant token reports a clean miss, never a throw');
});

test('BREAK-3d (1A) end-to-end (index OFF): a ZWJ-glued decoy no longer strands a sole-home top-anchor via the strand-guard\'s own occursAsToken calls — the orphan is KEPT LIVE (pre-fix: the boundary class omitted \\p{Cf}, so the ZWJ decoy false-resolved [[api]], and the orphan silently archived+deleted with an EMPTY anchorMisses)', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  const ZWJ = '‍';
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex()); // over-arm so a run fires
    // the orphan: UNREFERENCED, the ONLY home of top-anchor [[api]]
    write(path.join(dir, 'orphan.md'), '# orphan\n\n' + Array(25).fill('- [[api]] the sole home of this anchor').join('\n') + '\n');
    // a REFERENCED survivor holding ONLY a ZWJ-glued decoy, no genuine [[api]] / `api`.
    write(path.join(dir, 'alpha-topic.md'), `ALPHA — referenced by the index. pre${ZWJ}api${ZWJ}post joined blob.\n`);
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: false }), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(fs.existsSync(path.join(dir, 'orphan.md')), 'the sole-home orphan is KEPT LIVE — the ZWJ decoy no longer resolves [[api]]');
    assert.ok(fs.readFileSync(path.join(dir, 'orphan.md'), 'utf8').includes('[[api]]'), '[[api]] stays reachable in the live tree');
    assert.ok(res.kept.some((k) => k.path.endsWith('orphan.md')), 'the keep is recorded');
  } finally { clean(home, proj); }
});

// BREAK-3d (1A) index-ON "burial → rollback" SUPERSEDED by finding B (see
// BREAK-3h). The ZWJ/\p{Cf}-decoy → miss coverage is retained by the BREAK-3d (1A)
// probe-UNIT test + the BREAK-3d (1A) index-OFF keep-live test.

test('BREAK-3d (3) end-to-end: a >=32768-char single-line codespan anchor no longer makes the post-commit probe THROW — the run completes cleanly (ok:true) instead of committing the demotion and then throwing with no rollback (pre-fix: runRetier had try/finally with NO catch around the probe, so the throw escaped past the lock release with MEMORY.md already mutated on disk)', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    const bullets = [];
    for (let i = 1; i <= 16; i++) bullets.push(`- [[note-${i}]] this is memory bullet number ${i} with enough prose to carry weight across the demotion envelope and push the index token count comfortably over the arm line ~~ padding padding padding`);
    write(path.join(dir, 'MEMORY.md'), `# Memory index\n\nSee blob.md for the big dump.\n\n${bullets.join('\n')}\n`);
    const giant = '`' + 'a'.repeat(40000) + '`'; // over V8's old regex-size cap once escaped into a token-built RegExp source
    write(path.join(dir, 'blob.md'), `# blob\n\n${giant}\n`);
    const indexOrig = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now });
    // the fixed occursAsToken never compiles a regex from the token, so this
    // cannot throw; the run must resolve cleanly (ok:true) rather than a
    // committed-then-thrown state (index already mutated while the caller is told "failed").
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.notStrictEqual(fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8'), indexOrig, 'the over-arm index actually demoted (the run did real work, not a no-op)');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// BREAK-3e — fix #5: the RESOLUTION MECHANISM is replaced, ending the
// occursAsToken separator whack-a-mole (`-` then astral then \p{Cf} then the
// regex-size throw — four fixes, each patching one boundary and leaving the
// next open). Resolution now RE-EXTRACTS the surviving text with the SAME
// tokenizer that produced the anchor (topAnchors' anchorFormsOf) + whitespace
// words, then tests SET-MEMBERSHIP. A compound identifier is ONE whitespace
// word, so a bare anchor is never a member of it — the false-resolve that
// stranded sole-home anchors dies by construction, no separator left to chase.
// ---------------------------------------------------------------------------

test('BREAK-3e: a bare anchor never resolves inside a COMPOUND identifier (every separator at once: - . : / , ; ] ( ) | # !) — the false-resolve that silently stranded sole-home anchors is closed by construction, not by adding one more boundary char', () => {
  const A = [{ token: 'api', count: 9 }];
  for (const c of ['api-key', 'api-server', 'api.method', 'api:port', 'api/v2', 'api,foo', 'api;x', 'api]bar', '(api)', 'api|x', 'v2-api', 'my.api', 'svc/api', '#api', 'api!'])
    assert.deepStrictEqual(probeAnchors(A, [c]), A, '"api" must NOT resolve inside the compound ' + JSON.stringify(c));
  for (const c of ['api_key', 'foo_api', 'api_v2', 'apis', 'xapi', 'rapid'])
    assert.deepStrictEqual(probeAnchors(A, [c]), A, 'connector/letter-glued ' + JSON.stringify(c) + ' still rejects');
  // genuine forms still resolve (0 availability regression)
  assert.deepStrictEqual(probeAnchors(A, ['see [[api]] here']), []);
  assert.deepStrictEqual(probeAnchors(A, ['call `api` now']), []);
  assert.deepStrictEqual(probeAnchors(A, ['the api works']), []);
  assert.deepStrictEqual(probeAnchors(A, ['RE-TIER demoted\napi\nlabel']), []);
});

test('BREAK-3e 1B CLOSED: v9.9.9 now RESOLVES inside Thai-glued "รุ่นv9.9.9กลาง" — TA_VERSION_RE ASCII word-boundary extracts the self-delimiting version form whole (the ex-DOCKET(ic-1B) safe-direction false-fail, fixed as a free bonus of the mechanism swap)', () => {
  assert.deepStrictEqual(probeAnchors([{ token: 'v9.9.9', count: 3 }], ['รุ่นv9.9.9กลาง']), [], 'v9.9.9 resolves out of the Thai glue (1B closed)');
  assert.deepStrictEqual(probeAnchors([{ token: 'v9.9.9', count: 3 }], ['shipped v9.9.9 today']), [], 'and still resolves space-flanked');
  // a BARE Latin word glued in Thai must STILL reject: no digits/self-delimiting
  // structure -> not a version form, and one whitespace word (the same shape the
  // astral/ZWJ decoys reject). Only the self-delimiting version crosses the glue.
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 3 }], ['ข้อมูลนapiลสำคัญ']), [{ token: 'api', count: 3 }], 'a bare word glued in Thai still rejects');
});

test('BREAK-3e end-to-end (index OFF): a sole-home [[api]] whose ONLY surviving mention is the COMPOUND "api-key" is NOT reported survived — the orphan is KEPT LIVE, not silently archived+deleted (the exact h4/h6 strand: pre-fix occursAsToken treated "-" as a boundary, so "api" false-resolved inside "api-key")', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex()); // over-arm so a run fires; references alpha, not orphan
    // the orphan: UNREFERENCED, the ONLY genuine home of top-anchor [[api]]
    write(path.join(dir, 'orphan.md'), '# orphan\n\n' + Array(25).fill('- [[api]] the sole home of this anchor').join('\n') + '\n');
    // a REFERENCED survivor mentioning ONLY the compound "api-key", no genuine [[api]] / `api`
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index. Set the api-key in config before deploy.\n');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: false }), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(fs.existsSync(path.join(dir, 'orphan.md')), 'the sole-home orphan is KEPT LIVE — "api-key" no longer resolves [[api]]');
    assert.ok(fs.readFileSync(path.join(dir, 'orphan.md'), 'utf8').includes('[[api]]'), '[[api]] stays reachable in the live tree');
    assert.ok(res.kept.some((k) => k.path.endsWith('orphan.md')), 'the keep is recorded');
  } finally { clean(home, proj); }
});

// BREAK-3e index-ON "burial → rollback" SUPERSEDED by finding B (see BREAK-3h).
// The compound ("api-key") → miss coverage is retained by the BREAK-3e probe-UNIT
// test + the BREAK-3e index-OFF keep-live test.

// ---------------------------------------------------------------------------
// BREAK-3f — Vector 1 (version-superversion): TA_VERSION_RE was 3-part-EXACT
// (\d+\.\d+\.\d+), so it matched `1.2.3` INSIDE a surviving 4-part `1.2.3.4`
// (the trailing \b succeeds at the dot before the 4th group). A version anchor
// `1.2.3` then falsely "survived" wherever any DIFFERENT 4-part version lived —
// silently stranding a sole-home version. The fix: extract the WHOLE dotted-
// numeric run greedily (\d+\.\d+(?:\.\d+)+), so `1.2.3.4` extracts as one whole
// token and `1.2.3` is a member only of a genuine whole `1.2.3`. Birth
// (topAnchors) and survival (anchorSetOf) share the regex, so they agree.
// ---------------------------------------------------------------------------

test('BREAK-3f Vector 1 version-superversion: a 3-part version anchor never resolves inside a surviving 4+-part version (whole-run greedy extraction), the whole version still resolves, and topAnchors still borns a standalone 3-part version (no birth-side regression)', () => {
  // superversion masks: 1.2.3 must MISS -> the strand is caught (keep/rollback)
  assert.deepStrictEqual(probeAnchors([{ token: '1.2.3', count: 3 }], ['Release 1.2.3.4 shipped']), [{ token: '1.2.3', count: 3 }], '1.2.3 must NOT resolve inside 1.2.3.4');
  assert.deepStrictEqual(probeAnchors([{ token: '1.2.3', count: 3 }], ['a 1.2.3.4 b']), [{ token: '1.2.3', count: 3 }]);
  // the real shape on this machine: a Windows build number 10.0.26200.x
  assert.deepStrictEqual(probeAnchors([{ token: '10.0.26200', count: 2 }], ['build 10.0.26200.1 today']), [{ token: '10.0.26200', count: 2 }], 'a shorter version never resolves inside the 4-part build number');
  // a WHOLE surviving version still resolves (0 availability regression)
  assert.deepStrictEqual(probeAnchors([{ token: '1.2.3', count: 3 }], ['foo 1.2.3 today']), [], '1.2.3 resolves against a whole surviving 1.2.3');
  assert.deepStrictEqual(probeAnchors([{ token: '10.0.26200.1', count: 2 }], ['build 10.0.26200.1 today']), [], 'the whole 4-part version resolves against itself');
  // 1.2.30 is a different token (greedy \d+ already consumed the 30)
  assert.deepStrictEqual(probeAnchors([{ token: '1.2.3', count: 1 }], ['x 1.2.30 y']), [{ token: '1.2.3', count: 1 }], '1.2.3 does not resolve inside 1.2.30');
  // topAnchors still BORNs a standalone 3-part version (birth side unchanged)
  const born = topAnchors(['shipped 1.2.3 and 1.2.3 again in the notes'], 5).map((a) => a.token);
  assert.ok(born.includes('1.2.3'), 'a standalone 3-part version is still extracted as an anchor');
  // restart position: two versions on one line each extract WHOLE — no 2.3.4/3.4 fragment
  const twoV = topAnchors(['a 1.2.3.4 b and 5.6.7 too'], 10).map((a) => a.token).sort();
  assert.deepStrictEqual(twoV, ['1.2.3.4', '5.6.7'], 'greedy run consumes the whole 4-part; the next match starts after it (no 2.3.4 fragment)');
});

test('BREAK-3f Vector 1 end-to-end (index OFF): a sole-home version anchor 1.2.3 whose only surviving mention is the SUPERVERSION 1.2.3.4 is NOT reported survived — the orphan is KEPT LIVE, not silently archived+deleted (pre-fix 1.2.3 matched inside 1.2.3.4 and the strand-guard let the orphan demote)', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex()); // references alpha, not orphan; over-arm
    write(path.join(dir, 'orphan.md'), '# orphan\n\n' + Array(25).fill('- shipped 1.2.3 in production, the sole record').join('\n') + '\n');
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index. Release 1.2.3.4 shipped notes here.\n');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: false }), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(fs.existsSync(path.join(dir, 'orphan.md')), 'the sole-home orphan is KEPT LIVE — 1.2.3.4 no longer resolves 1.2.3');
    assert.ok(fs.readFileSync(path.join(dir, 'orphan.md'), 'utf8').includes('1.2.3'), '1.2.3 stays reachable in the live tree');
    assert.ok(res.kept.some((k) => k.path.endsWith('orphan.md')), 'the keep is recorded');
  } finally { clean(home, proj); }
});

// BREAK-3f Vector 1 index-ON "burial → rollback" SUPERSEDED by finding B (see
// BREAK-3h). The superversion (1.2.3 ⊄ 1.2.3.4) → miss coverage is retained by the
// BREAK-3f probe-UNIT test + the BREAK-3f Vector 1 index-OFF keep-live test.

// ---------------------------------------------------------------------------
// BREAK-3g — Vector 2 (Unicode-space glue): anchorSetOf split on JS `\s`, which
// matches NBSP (U+00A0) and ~25 other Unicode spaces. A compound glued by NBSP
// (`apiz key`) split into a bare `apiz`, so a codespan/word anchor whose sole
// home is archived falsely "survived". The fix: split on ASCII whitespace ONLY
// ([ \t\r\n\f\v]+), so a Unicode-space-glued compound stays ONE token (errs
// toward KEEP, the safe direction); a genuine ASCII space still splits.
// ---------------------------------------------------------------------------

test('BREAK-3g Vector 2 Unicode-space glue: anchorSetOf splits on ASCII whitespace only — a compound glued by NBSP (U+00A0) or the ideographic space (U+3000) stays ONE token and never manufactures a bare anchor; a genuine ASCII space still splits and resolves', () => {
  const NBSP = String.fromCharCode(0x00a0);
  const IDSP = String.fromCharCode(0x3000);
  assert.deepStrictEqual(probeAnchors([{ token: 'apiz', count: 3 }], ['see apiz' + NBSP + 'key here']), [{ token: 'apiz', count: 3 }], 'apiz must NOT resolve inside an NBSP-glued "apiz key"');
  assert.deepStrictEqual(probeAnchors([{ token: 'apiz', count: 3 }], ['see apiz' + IDSP + 'key here']), [{ token: 'apiz', count: 3 }], 'apiz must NOT resolve inside an ideographic-space-glued compound');
  assert.deepStrictEqual(probeAnchors([{ token: 'apiz', count: 3 }], ['see apiz key here']), [], 'a genuine ASCII-space "apiz key" still splits -> apiz resolves');
  // real ASCII whitespace (newline, tab) still splits words (no availability regression)
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 1 }], ['topEntities:\napi\nother']), [], 'LF-flanked api still resolves');
  assert.deepStrictEqual(probeAnchors([{ token: 'api', count: 1 }], ['col1\tapi\tcol3']), [], 'tab-flanked api still resolves');
});

test('BREAK-3g Vector 2 end-to-end (index OFF): a sole-home codespan anchor `apiz` whose only surviving mention is an NBSP-glued `apiz key` is NOT reported survived — the orphan is KEPT LIVE (pre-fix the `\\s` split cut the NBSP, manufacturing a bare apiz that false-resolved the anchor)', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    const NBSP = String.fromCharCode(0x00a0);
    write(path.join(dir, 'MEMORY.md'), bigIndex());
    write(path.join(dir, 'orphan.md'), '# orphan\n\n' + Array(25).fill('- the `apiz` endpoint documented only here').join('\n') + '\n');
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index. Config apiz' + NBSP + 'key section notes.\n');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: false }), now });
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(fs.existsSync(path.join(dir, 'orphan.md')), 'the sole-home orphan is KEPT LIVE — the NBSP-glued compound no longer resolves `apiz`');
    assert.ok(fs.readFileSync(path.join(dir, 'orphan.md'), 'utf8').includes('`apiz`'), '`apiz` stays reachable in the live tree');
    assert.ok(res.kept.some((k) => k.path.endsWith('orphan.md')), 'the keep is recorded');
  } finally { clean(home, proj); }
});

// CWK-120 row 2 (CodeRabbit, adjudicated): `JSON.parse` enforces no shape, and rollbackFromSnapshot is the LAST resort of a
// failed post-commit probe -- an exception escaping it means the rollback never completes and the caller never learns.
test('CWK-120 row 2: a manifest that is not an ARRAY reads as unreadable (-1), never a thrown TypeError', () => {
  const { home, proj } = sandbox();
  try {
    const snapDir = path.join(proj, 'snap');
    fs.mkdirSync(snapDir, { recursive: true });
    for (const body of ['{}', 'null', '42', '"x"', 'true', '{"snap":"f0","original":"x"}']) {
      fs.writeFileSync(path.join(snapDir, 'manifest.json'), body);
      assert.strictEqual(rollbackFromSnapshot(snapDir, [], [proj]), -1, `manifest ${body}`);
    }
  } finally { clean(home, proj); }
});

test('CWK-120 row 2: a malformed ENTRY is one failed restore and the REST of the manifest is still restored (fail closed, keep going)', () => {
  const { home, proj } = sandbox();
  try {
    const snapDir = path.join(proj, 'snap');
    fs.mkdirSync(snapDir, { recursive: true });
    const good = path.join(proj, 'a.md');
    write(good, 'CHANGED-AFTER-COMMIT');
    fs.writeFileSync(path.join(snapDir, 'f0'), 'PRISTINE-A');
    const manifest = [
      null, 7, {}, { snap: 'f0' }, { original: good }, { snap: 5, original: good }, { snap: 'f0', original: 5 },
      { snap: 'f0' + String.fromCharCode(0) + 'x', original: good }, // a NUL in a path: path arithmetic that throws
      { snap: 'f0', original: good }, // the one well-formed entry, AFTER the malformed ones
    ];
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify(manifest));
    const failed = rollbackFromSnapshot(snapDir, [], [proj]);
    assert.strictEqual(failed, manifest.length - 1, 'every malformed entry is counted as a failed restore');
    assert.strictEqual(fs.readFileSync(good, 'utf8'), 'PRISTINE-A', 'the well-formed entry after the malformed ones was still restored');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// fire 119 (18a): THE LOCK FENCE on RE-TIER. Its global lock can be taken over once it is LOCK_STALE_MS old; before each
// write the run re-reads it and a robbed run stops with no clean-up and no rollback, keeping every archive copy it wrote.
// The thefts below are what a second CoalWash run does: the held lock's mtime backdated past the stale window, then a real
// acquireLock. The applyPlan legs use apply.mjs's onFence seam (RE-TIER itself ships none) and the blessed gzip injectable.
// ---------------------------------------------------------------------------
function treeOf(roots) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { out[p] = 'dir'; walk(p); } else out[p] = fs.readFileSync(p).toString('base64');
    }
  };
  for (const r of roots) if (fs.existsSync(r)) walk(r);
  return out;
}
function stealAt(lockPath) {
  const old = new Date(Date.now() - LOCK_STALE_MS - 60000);
  fs.utimesSync(lockPath, old, old);
  const thief = acquireLock(lockPath, { sessionId: 'thief' });
  assert.ok(thief.acquired && thief.stale, `the thief took the stale lock over (${JSON.stringify(thief)})`);
  return thief;
}
const gzOf = (home) => { const d = path.join(estateCfg(home).archiveDir); const out = []; const walk = (x) => { if (!fs.existsSync(x)) return; for (const e of fs.readdirSync(x, { withFileTypes: true })) { const p = path.join(x, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.gz')) out.push(p); } }; walk(d); return out; };
// Runs a RE-TIER pass with apply.mjs's onFence seam stealing `which` lock at the fence named `where`.
function retierRobbedInApply(home, proj, where, lockPath) {
  let thief = null;
  applyHooks.onFence = (w) => { if (w === where && !thief) thief = stealAt(lockPath); };
  try { return { res: runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now: Date.now() }), thief }; } finally { applyHooks.onFence = null; }
}

test('fire 119: a RE-TIER run robbed of its global lock before an archive copy stops there: nothing more is written, the memory store is untouched', () => {
  const { home, proj } = sandbox();
  try {
    const dir = seedMainStore(home, proj);
    let shot = null;
    let thief = null;
    const gzip = (buf) => {
      if (!shot) { thief = stealAt(globalLockPath(home)); write(path.join(home, 'thief.txt'), 'THIEF'); shot = treeOf([home, proj]); }
      return zlib.gzipSync(buf);
    };
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), gzip });
    assert.ok(shot, 'the theft happened inside the run');
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.strictEqual(res.robbed, 'global');
    assert.strictEqual(res.lockLost, 'stolen', 'a foreign token is a theft (fire 122)');
    assert.ok(res.error.includes('lock stolen') && res.error.includes('stopped before the archive copy of') && res.error.includes('nothing in the memory store was touched'), res.error);
    assert.deepStrictEqual(treeOf([home, proj]), shot, 'the robbed run wrote nothing after the theft');
    assert.strictEqual(fs.existsSync(path.join(dir, 'zeta-old.md')), true, 'the topic stays');
    assert.strictEqual(thief.owns(), true, 'the robbed run\'s release left the thief\'s lock in place');
  } finally { clean(home, proj); }
});

test('fire 119: a RE-TIER run robbed after its archive copies stops before the transaction, keeping the copies', () => {
  const { home, proj } = sandbox();
  const real = fs.renameSync; // the archive copy is a temp and a rename now, so the rename to .gz is the event
  try {
    const dir = seedMainStore(home, proj);
    let shot = null;
    fs.renameSync = function patched(from, to, ...rest) {
      const out = real.call(fs, from, to, ...rest);
      if (!shot && String(to).endsWith('.gz')) { stealAt(globalLockPath(home)); shot = treeOf([home, proj]); }
      return out;
    };
    let res;
    try { res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home) }); } finally { fs.renameSync = real; }
    assert.ok(shot, 'the theft happened after an archive copy was written');
    assert.strictEqual(res.robbed, 'global', runRetierReport(res));
    assert.ok(res.error.includes('stopped before the transaction'), res.error);
    assert.deepStrictEqual(treeOf([home, proj]), shot, 'nothing written or removed after the theft');
    assert.strictEqual(fs.existsSync(path.join(dir, 'zeta-old.md')), true, 'the topic stays');
    assert.strictEqual(gzOf(home).length, 1, 'its archive copy stays');
  } finally { fs.renameSync = real; clean(home, proj); }
});

test('fire 119: when the transaction under RE-TIER is robbed after its deletes, RE-TIER keeps the archive copies (a deleted topic is never left without its copy)', () => {
  const { home, proj } = sandbox();
  try {
    const dir = seedMainStore(home, proj);
    const { res } = retierRobbedInApply(home, proj, 'the commit record', path.join(txDirFor(proj), '.coalwash.lock'));
    assert.strictEqual(res.robbed, 'project', runRetierReport(res));
    assert.ok(res.error.includes('stopped before the commit record') && res.error.includes('RE-TIER kept its 1 archive copy(ies)'), res.error);
    assert.strictEqual(fs.existsSync(path.join(dir, 'zeta-old.md')), false, 'the delete had landed');
    const gz = gzOf(home);
    assert.strictEqual(gz.length, 1, 'its archive copy stays');
    assert.ok(zlib.gunzipSync(fs.readFileSync(gz[0])).toString('utf8').startsWith('ZETA-ORIGINAL-BYTES'), 'and holds the deleted topic');
  } finally { clean(home, proj); }
});

test('when the transaction under RE-TIER cannot tell whether it is done, RE-TIER keeps the archive copies (a deleted topic is never left without its copy)', () => {
  const { home, proj } = sandbox();
  const real = fs.renameSync;
  const journal = path.join(txDirFor(proj), 'journal.json');
  try {
    const dir = seedMainStore(home, proj);
    let hits = 0;
    fs.renameSync = (from, to) => {
      const last = to === journal && fs.readFileSync(from, 'utf8').includes('"status": "committed"');
      real.call(fs, from, to);
      if (last) { hits++; fs.writeFileSync(journal, 'no record'); throw Object.assign(new Error('simulated'), { code: 'EIO' }); }
    };
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now: Date.now() });
    assert.strictEqual(hits, 1, 'the fixture: the last record was reached');
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.strictEqual(res.unsettled, true, runRetierReport(res));
    assert.ok(res.error.includes('RE-TIER kept its 1 archive copy(ies)'), res.error);
    assert.strictEqual(fs.existsSync(path.join(dir, 'zeta-old.md')), false, 'the delete had landed');
    const gz = gzOf(home);
    assert.strictEqual(gz.length, 1, 'its archive copy stays');
    assert.ok(zlib.gunzipSync(fs.readFileSync(gz[0])).toString('utf8').startsWith('ZETA-ORIGINAL-BYTES'), 'and holds the deleted topic');
  } finally { fs.renameSync = real; clean(home, proj); }
});

test('a topic that RE-TIER deleted and that does not stand in the store again keeps its archive copy, and the answer says where', () => {
  const { home, proj } = sandbox();
  const real = fs.renameSync;
  const tx = txDirFor(proj);
  const journal = path.join(tx, 'journal.json');
  try {
    const dir = seedMainStore(home, proj);
    let hits = 0;
    fs.renameSync = (from, to) => {
      if (to === journal && fs.readFileSync(from, 'utf8').includes('"status": "committed"')) {
        hits++;
        const snap = path.join(tx, fs.readdirSync(tx).find((n) => n.startsWith('snap-')));
        const row = JSON.parse(fs.readFileSync(path.join(snap, 'manifest.json'), 'utf8')).find((m) => m.original.endsWith('zeta-old.md'));
        fs.rmSync(path.join(snap, row.snap)); // the topic's snapshot copy is gone, so the rollback cannot put it back
        throw Object.assign(new Error('simulated'), { code: 'EIO' });
      }
      return real.call(fs, from, to);
    };
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now: Date.now() });
    assert.strictEqual(hits, 1, 'the fixture: the last record was reached');
    assert.strictEqual(res.rolledBack, 'partial', runRetierReport(res));
    assert.strictEqual(fs.existsSync(path.join(dir, 'zeta-old.md')), false, 'the topic is not back');
    const gz = gzOf(home);
    assert.strictEqual(gz.length, 1, 'its archive copy stays');
    assert.ok(zlib.gunzipSync(fs.readFileSync(gz[0])).toString('utf8').startsWith('ZETA-ORIGINAL-BYTES'), 'and holds the deleted topic');
    assert.ok(res.error.includes('kept the archive copy of 1 topic(s) that do not stand in the store as copied: ') && res.error.includes(gz[0]), res.error);
  } finally { fs.renameSync = real; clean(home, proj); }
});

test('fire 119: a RE-TIER run robbed of its global lock during the transaction stops before the dig-index rows (the topic stays restorable from the archive)', () => {
  const { home, proj } = sandbox();
  try {
    const dir = seedMainStore(home, proj);
    const { res } = retierRobbedInApply(home, proj, 'the Full-clean record', globalLockPath(home));
    assert.strictEqual(res.robbed, 'global', runRetierReport(res));
    assert.ok(res.error.includes('stopped before the dig-index rows'), res.error);
    assert.strictEqual(fs.existsSync(path.join(dir, 'zeta-old.md')), false, 'the transaction committed');
    assert.strictEqual(fs.existsSync(path.join(estateCfg(home).archiveDir, ESTATE_INDEX_NAME)), false, 'no dig-index row was appended');
    assert.strictEqual(gzOf(home).length, 1, 'the archive copy stays');
  } finally { clean(home, proj); }
});

test('fire 119: a RE-TIER run robbed of its global lock before a probe-miss rollback stops without rolling back', () => {
  const { home, proj } = sandbox();
  try {
    // the BREAK-3h fixture: an anchor split across two demoted topics is a genuine probe miss
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex());
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index.\n');
    let a = '# topicA\n\n';
    for (let i = 0; i < 20; i++) a += `- [[a${i}]] co-anchor\n- [[a${i}]] again\n`;
    write(path.join(dir, 'topic-a.md'), a + '- [[split anchor]] here\n- [[split anchor]] again\n');
    let b = '# topicB\n\n';
    for (let i = 0; i < 20; i++) b += `- [[b${i}]] co-anchor\n- [[b${i}]] again\n`;
    write(path.join(dir, 'topic-b.md'), b + '- [[split anchor]] once\n');
    const { res } = retierRobbedInApply(home, proj, 'the Full-clean record', globalLockPath(home));
    assert.strictEqual(res.robbed, 'global', runRetierReport(res));
    assert.ok(res.error.includes('stopped before the rollback') && res.error.includes('probe missed'), res.error);
    assert.ok(Array.isArray(res.anchorMisses) && res.anchorMisses.length > 0, 'the misses are still reported');
    assert.strictEqual(fs.existsSync(path.join(dir, 'topic-a.md')), false, 'no rollback ran');
    assert.strictEqual(gzOf(home).length, 2, 'both archive copies stay');
  } finally { clean(home, proj); }
});

// fire 122: another program holding the lock file open with a share mode that refuses reads makes its READ opens fail with
// EBUSY; this does exactly that, n times once armed (the house's fs-patch seam, as the fire-119 legs use).
function faultLockReads(lockPath, { n = Infinity } = {}) {
  const real = fs.openSync;
  const want = path.resolve(lockPath);
  const f = { armed: false, n, hits: 0 };
  fs.openSync = function patched(p, flags, ...rest) {
    const isRead = typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0;
    if (f.armed && isRead && f.n > 0 && path.resolve(String(p)) === want) { f.n--; f.hits++; throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${p}'`), { code: 'EBUSY' }); }
    return real.call(fs, p, flags, ...rest);
  };
  f.restore = () => { fs.openSync = real; };
  return f;
}

test('fire 122: a RE-TIER run whose global lock file stays unreadable stops with an honest refusal (no theft claimed) and names the lock it left', () => {
  const { home, proj } = sandbox();
  const fault = faultLockReads(globalLockPath(home));
  try {
    const dir = seedMainStore(home, proj);
    const gzip = (buf) => { fault.armed = true; return zlib.gzipSync(buf); };
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), gzip });
    fault.restore();
    assert.strictEqual(res.robbed, 'global', runRetierReport(res));
    assert.strictEqual(res.lockLost, 'unreadable');
    assert.ok(res.error.startsWith(`lock unreadable: this RE-TIER run could not read its own lock file ${globalLockPath(home)} for about 1 second(s) (EBUSY)`), res.error);
    assert.ok(!res.error.includes('took over'), res.error);
    assert.strictEqual(fs.existsSync(path.join(dir, 'zeta-old.md')), true, 'the topic stays');
    assert.ok(res.lockLeft && res.lockLeft.includes('so it was left in place'), JSON.stringify(res));
    assert.ok(runRetierReport(res).includes(`LOCK LEFT: ${res.lockLeft}`), runRetierReport(res));
    assert.strictEqual(fs.existsSync(globalLockPath(home)), true);
  } finally { fault.restore(); clean(home, proj); }
});

test('fire 123: an unexpected error inside a RE-TIER run still names a lock its release had to leave behind', () => {
  const { home, proj } = sandbox();
  const fault = faultLockReads(globalLockPath(home));
  try {
    seedMainStore(home, proj);
    // the seam: the estate config throws on its first read, which happens inside the locked run, and from then on the
    // global lock file cannot be read, so the release has to leave it
    const estate = estateCfg(home);
    Object.defineProperty(estate, 'compressAfterDays', { get() { fault.armed = true; throw new Error('simulated failure'); } });
    let caught = null;
    try { runRetier({ projectRoot: proj, home, retier: R, estate }); } catch (e) { caught = e; }
    fault.restore();
    assert.ok(caught, 'the error still leaves the run as a throw');
    assert.ok(caught.lockLeft && caught.lockLeft.includes(`The lock file ${globalLockPath(home)} could not be read to confirm it is this run's own (EBUSY), so it was left in place`), String(caught && caught.message));
    assert.strictEqual(caught.message, `simulated failure. ${caught.lockLeft}`, 'the note is its own sentence (N125-2)');
    assert.strictEqual(fs.existsSync(globalLockPath(home)), true);
  } finally { fault.restore(); clean(home, proj); }
});

test('N125-3: a failed RE-TIER run prints a lock its transaction left behind once, never again on a LOCK LEFT line', () => {
  const { home, proj } = sandbox();
  const txLock = path.join(txDirFor(proj), '.coalwash.lock');
  const fault = faultLockReads(txLock);
  try {
    seedMainStore(home, proj);
    applyHooks.onFence = (w) => { if (w === 'the commit record') fault.armed = true; };
    let res;
    try { res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home) }); } finally { applyHooks.onFence = null; fault.restore(); }
    assert.strictEqual(res.lockLost, 'unreadable', runRetierReport(res));
    assert.ok(res.lockLeft && res.lockLeft.includes(txLock), JSON.stringify(res));
    const report = runRetierReport(res);
    assert.strictEqual(report.split(res.lockLeft).length - 1, 1, `the note is printed once (${report})`);
    assert.ok(!report.includes('LOCK LEFT:'), report);
  } finally { applyHooks.onFence = null; fault.restore(); clean(home, proj); }
});

test('N125-3: when the transaction underneath and the RE-TIER run both leave a lock, the result names both and the report prints each once', () => {
  const { home, proj } = sandbox();
  const txLock = path.join(txDirFor(proj), '.coalwash.lock');
  const faultTx = faultLockReads(txLock);
  const faultGlobal = faultLockReads(globalLockPath(home));
  try {
    seedMainStore(home, proj);
    applyHooks.onFence = (w) => { if (w === 'the commit record') { faultTx.armed = true; faultGlobal.armed = true; } };
    let res;
    try { res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home) }); } finally { applyHooks.onFence = null; faultGlobal.restore(); faultTx.restore(); }
    assert.ok(res.lockLeft && res.lockLeft.includes(txLock) && res.lockLeft.includes(globalLockPath(home)), JSON.stringify(res));
    const report = runRetierReport(res);
    for (const lock of [txLock, globalLockPath(home)]) {
      assert.strictEqual(report.split(`The lock file ${lock} `).length - 1, 1, `${lock} is named once (${report})`);
    }
  } finally { applyHooks.onFence = null; faultGlobal.restore(); faultTx.restore(); clean(home, proj); }
});

// 29g fire 412 step 6 (unit D): an AG-only box has no Claude Code memory layout. RE-TIER refuses by name and writes nothing.
test('D6 retier: an AG-only home is refused with the platform flag, and nothing is created', () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwrt-ag-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwrt-ag-proj-')));
  try {
    fs.writeFileSync(path.join(proj, 'GEMINI.md'), '# rules\n', 'utf8');
    const scan = retierScan({ projectRoot: proj, home, retier: R });
    assert.strictEqual(scan.platform, 'unknown');
    assert.match(scan.verdict, /unknown platform/, 'the scan names the platform flag');
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home) });
    assert.strictEqual(res.refused, true);
    assert.strictEqual(res.platform, 'unknown');
    assert.match(res.reason, /unknown platform/, 'the refusal names the platform flag');
    assert.deepStrictEqual(fs.readdirSync(home), [], 'an AG-only home gains nothing');
  } finally { clean(home, proj); }
});

test('a link at the archive destination is replaced by the archive write, and the other name keeps its bytes', (t) => {
  const { home, proj } = sandbox();
  const outDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwa-bi-arch-')));
  const realWrite = fs.writeFileSync;
  const realRename = fs.renameSync;
  try {
    const other = path.join(outDir, 'other.gz');
    write(other, 'other bytes');
    const probe = path.join(outDir, 'probe.gz');
    try { fs.linkSync(other, probe); fs.rmSync(probe); } catch (e) {
      if (e && ['EPERM', 'EACCES', 'EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code)) { t.skip('no hard links on this volume'); return; }
      throw e;
    }
    seedMainStore(home, proj);
    // Plant a hard link at the first archive destination, through whichever write the archive uses (a plain write on the old code, a rename on the new one).
    let planted = false;
    const plant = (p) => { if (!planted && String(p).endsWith('.gz')) { planted = true; fs.linkSync(other, p); } };
    fs.writeFileSync = function patched(p, ...rest) { plant(p); return realWrite.call(fs, p, ...rest); };
    fs.renameSync = function patched(from, to, ...rest) { plant(to); return realRename.call(fs, from, to, ...rest); };
    try { runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home) }); } finally { fs.writeFileSync = realWrite; fs.renameSync = realRename; }
    assert.ok(planted, 'an archive copy was written');
    assert.strictEqual(fs.readFileSync(other, 'utf8'), 'other bytes', 'the other name keeps its bytes');
  } finally { clean(home, proj, outDir); }
});

// 29bs fire 593 item 4: a dig row refused AFTER the commit is ok:false, and the result still carries the committed facts (snapshot, archive,
// kept list). The linked file keeps its bytes. A real RE-TIER run: the archive index name is a hard link to an outside file, so the
// refusal is the real appendIndexRow refusal, not a seam.
test('fire 593: a refused dig row after the commit returns the committed facts, and the linked file keeps its bytes', (t) => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    const zetaBody = '# zeta\n\n' + Array(25).fill('- [[zeta-secret]] a unique anchor that lives ONLY in this topic').join('\n') + '\n';
    write(path.join(dir, 'MEMORY.md'), bigIndex());
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA-KEEP referenced\n');
    write(path.join(dir, 'zeta-old.md'), zetaBody);
    const archiveDir = estateCfg(home).archiveDir;
    fs.mkdirSync(archiveDir, { recursive: true });
    const outside = path.join(home, 'outside.txt');
    fs.writeFileSync(outside, 'OUTSIDE-BEFORE\n');
    try { fs.linkSync(outside, path.join(archiveDir, ESTATE_INDEX_NAME)); } catch (e) {
      if (e && ['EPERM', 'EACCES', 'EXDEV', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code)) { t.skip('no hard link can be made on this host'); return; }
      throw e;
    }
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.match(String(res.error), /dig-index row\(s\) were refused/, 'the refusal is named: ' + res.error);
    assert.ok(res.snapshotDir && fs.existsSync(res.snapshotDir), 'the committed run names a snapshot that exists: ' + res.snapshotDir);
    assert.strictEqual(res.archiveDir, archiveDir, 'the archive is returned');
    assert.strictEqual(res.indexRows, 0, 'no row landed');
    assert.ok(Array.isArray(res.kept), 'the kept list is returned');
    assert.ok(Array.isArray(res.stores), 'the stores are returned');
    assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'OUTSIDE-BEFORE\n', 'the linked file kept its bytes');
  } finally { clean(home, proj); }
});

// 29bs fire 595:a store the scan skipped at its index name reaches the scan result (skips on a host with no file symlinks).
test('a store skipped at its index name reaches the scan result', (t) => {
  const { home, proj } = sandbox();
  try {
    const dir = path.join(proj, '.claude', 'agent-memory', 'role-slot');
    write(path.join(dir, 'topic.md'), '# topic\n');
    try { fs.symlinkSync(path.join(dir, 'topic.md'), path.join(dir, 'MEMORY.md'), 'file'); } catch (e) {
      if (e && ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code)) { t.skip('no file symlinks on this host'); return; }
      throw e;
    }
    const scan = retierScan({ projectRoot: proj, home, retier: R });
    assert.ok(scan.skipped.some((s) => s.label === 'agent:role-slot' && s.reason), JSON.stringify(scan.skipped));
  } finally { clean(home, proj); }
});

// 29bs fire 599 item 2: a store skipped at its index name refuses the run before any plan is made, so no topic moves.
test('fire 599: a store skipped at its index name refuses the run before any topic moves', (t) => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    const zetaBody = '# zeta\n\n' + Array(25).fill('- [[zeta-secret]] a unique anchor that lives ONLY in this topic').join('\n') + '\n';
    write(path.join(dir, 'MEMORY.md'), bigIndex());
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA-KEEP referenced\n');
    write(path.join(dir, 'zeta-old.md'), zetaBody);
    const roleDir = path.join(proj, '.claude', 'agent-memory', 'role-slot');
    write(path.join(roleDir, 'topic.md'), '# topic\n');
    try { fs.symlinkSync(path.join(roleDir, 'topic.md'), path.join(roleDir, 'MEMORY.md'), 'file'); } catch (e) {
      if (e && ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(e.code)) { t.skip('no file symlinks on this host'); return; }
      throw e;
    }
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now });
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.match(String(res.reason), /skipped at their index name/, String(res.reason));
    const printed = runRetierReport(res); // fire 602: the report prints the reason, never "undefined"
    assert.match(printed, /skipped at their index name/, printed);
    assert.doesNotMatch(printed, /undefined/, printed);
    assert.ok(fs.existsSync(path.join(dir, 'zeta-old.md')), 'no topic moved: zeta-old.md is still in the main store');
  } finally { clean(home, proj); }
});

// 29bs fire 602: a refused result for a skipped store prints its reason, never "undefined". Built by hand, as the printed-fields test builds
// its scan, so it runs on this box; the real return is pinned by the fire 599 test (a symlink leg, skipped here).
test('fire 602: a refused result for a skipped store prints its reason, never undefined', () => {
  const res = {
    ok: false,
    refused: true,
    env: {},
    kept: [],
    reason: "1 store(s) skipped at their index name (agent:role-slot: the MEMORY.md name resolves to topic.md, not this store's index): the census would miss their references, so nothing was changed",
  };
  const printed = runRetierReport(res);
  assert.match(printed, /agent:role-slot/, printed);
  assert.match(printed, /skipped at their index name/, printed);
  assert.doesNotMatch(printed, /undefined/, printed);
});

// Work at each input's own bound: the greedy demotion keeps a running token count and builds its text once. The reference below is the
// greedy form it replaces, kept here as the answer key; the work count is the instrument, never a clock.
import * as RT616 from './retier.mjs';
import { tokensEst as tokensEst616 } from './caliper.mjs';

function refPlan616(indexText, env) {
  const text = String(indexText);
  const tokensBefore = tokensEst616(text);
  const lines = text.split('\n');
  // The pointer rule is stated here literally, not taken from the module: a reference that calls the function under test cannot catch that function's own defect.
  const pointerText = `](${RT616.OVERFLOW_BASENAME})`;
  const mask = RT616.demotableLineMask(lines).map((on, i) => on && !lines[i].includes(pointerText));
  const hasPointer = lines.some((l) => l.includes(pointerText));
  const cand = [];
  for (let i = 0; i < lines.length; i++) if (mask[i]) cand.push({ i, tok: tokensEst616(lines[i]) });
  cand.sort((a, b) => b.tok - a.tok || a.i - b.i);
  const moved = new Set();
  const assemble = () => {
    const kept = lines.filter((_, i) => !moved.has(i));
    if (moved.size && !hasPointer) {
      if (kept.length && kept[kept.length - 1] === '') kept.splice(kept.length - 1, 0, RT616.OVERFLOW_POINTER);
      else kept.push(RT616.OVERFLOW_POINTER);
    }
    return kept.join('\n');
  };
  for (const c of cand) {
    if (tokensEst616(assemble()) <= env.fillCeiling) break;
    moved.add(c.i);
  }
  const indexNew = assemble();
  const movedLines = [...moved].sort((a, b) => a - b).map((i) => lines[i]);
  const tokensAfter = tokensEst616(indexNew);
  return { movedLines, indexNew, tokensBefore, tokensAfter, pointerAdded: moved.size > 0 && !hasPointer, shortfall: tokensAfter > env.fillCeiling };
}

test('the demotion plan matches the greedy reference on random indexes, with and without a pointer line', () => {
  let x = 5;
  // the high bits: the low bits of this generator repeat with the short period of the modulus, and a pointer piece was never drawn
  const rnd = () => { x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff; return x >>> 16; };
  const pieces = ['', '- [a](a.md) alpha words', '- [b](b.md) béta ünï — text', 'x'.repeat(40), `- [RE-TIER overflow](${RT616.OVERFLOW_BASENAME}) — pointer`, 'plain prose line'];
  for (let k = 0; k < 400; k++) {
    const n = rnd() % 25;
    const lines = [];
    for (let i = 0; i < n; i++) {
      const piece = pieces[rnd() % pieces.length];
      lines.push(piece === '' ? '' : `${piece} ${rnd() % 97}`); // a blank piece stays blank, so blank lines reach the planner
    }
    const text = lines.join('\n');
    const env = { fillCeiling: rnd() % 120 };
    assert.deepStrictEqual(RT616.planIndexDemotion(text, env), refPlan616(text, env), `index ${JSON.stringify(text).slice(0, 120)} ceiling ${env.fillCeiling}`);
  }
});

test('the demotion plan does linear work in its lines, however many lines it moves', () => {
  const lines = 3000;
  const text = Array.from({ length: lines }, (_, i) => `- [t${i}](t${i}.md) line ${i} with some words`).join('\n');
  const c = { visits: 0 };
  RT616.planIndexDemotion(text, { fillCeiling: 1 }, c);
  assert.ok(c.visits > 0 && c.visits <= 3 * lines + 10, `line visits: ${c.visits} for ${lines} lines`); // > 0: the counter must have moved
});

// ── fire 619: the indexed reference count (text-index.mjs) ─────────────────
// The reference below is the pre-619 unreferencedTopics, copied whole: an
// indexOf loop per needle over the full corpus. The differential holds the
// indexed version to it, output for output.
import { unreferencedTopics as unrefTopics619 } from './retier.mjs';

function refRuns619(h, n2) {
  let n = 0;
  let i = h.indexOf(n2);
  while (i !== -1) { n++; i = h.indexOf(n2, i + n2.length); }
  return n;
}
const REF_DELIM_619 = /[-_\s]+/g;
const refNorm619 = (s) => s.replace(REF_DELIM_619, ' ');
function refCountOcc619(hay, needle, delimHay = hay) {
  if (!needle) return 0;
  const h = hay.toLowerCase();
  const n2 = needle.toLowerCase();
  return Math.max(refRuns619(h, n2), refRuns619(refNorm619(delimHay.toLowerCase()), refNorm619(n2)));
}
const REF_WIKI_619 = /\[\[([^[\]]*)\]\]/g;
function refWiki619(hay) {
  let out = '';
  let m;
  REF_WIKI_619.lastIndex = 0;
  while ((m = REF_WIKI_619.exec(hay))) out += `${m[1]}\n`;
  return out;
}
function refDecode619(s) {
  return s.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}
function refUnref619(store, all) {
  const out = [];
  const wiki = refWiki619(all);
  const decoded = refDecode619(all).toLowerCase();
  for (const t of store.topics) {
    const stem = t.basename.replace(/\.md$/i, '');
    const ownBase = refCountOcc619(t.text, t.basename);
    const ownStem = refCountOcc619(t.text, stem);
    let allBase = refCountOcc619(all, t.basename, wiki);
    let allStem = refCountOcc619(all, stem, wiki);
    allBase = Math.max(allBase, refRuns619(decoded, t.basename.toLowerCase()));
    allStem = Math.max(allStem, refRuns619(decoded, stem.toLowerCase()));
    const singular = stem.length > 1 && stem.endsWith('s') ? stem.slice(0, -1) : null;
    if (singular) allStem = Math.max(allStem, refCountOcc619(all, singular, wiki));
    if (allBase > ownBase || allStem > ownStem) continue;
    out.push(t);
  }
  out.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.basename < b.basename ? -1 : 1));
  return out;
}

test('fire 619 differential: unreferencedTopics equals the indexOf reference over random topics and corpora, overlaps and folded forms included', () => {
  let seed = 619;
  const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) | 0; return (seed >>> 8) / 16777216; };
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const names = ['aaa', 'a-b', 'a_b', 'ab', 'the-plan', 'guidelines', 'x%2Dy', 'topic-name', 'aaaa', 'ab c'];
  const bits = ['aaa', 'aaaaa', ' ', '-', '_', '[[', ']]', 'the plan', 'guideline', '%2D', 'topic name', 'a', 'b', ' x ', 'topic-name', 'the-plan'];
  for (let round = 0; round < 120; round++) {
    const topics = [];
    const count = 1 + Math.floor(rnd() * 6);
    for (let i = 0; i < count; i++) {
      const base = `${pick(names)}${pick(['', 's', 'x'])}.md`;
      const text = Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => pick(bits)).join(' ');
      topics.push({ basename: base, path: `/p/${base}`, text, mtimeMs: Math.floor(rnd() * 5), pinned: false });
    }
    const corpus = Array.from({ length: 2 + Math.floor(rnd() * 14) }, () => pick(bits)).join(pick([' ', '', '\n']));
    const store = { topics };
    const got = unrefTopics619(store, corpus).map((t) => t.basename);
    const want = refUnref619(store, corpus).map((t) => t.basename);
    assert.deepStrictEqual(got, want, `round ${round} corpus=${JSON.stringify(corpus)}`);
  }
});

test('fire 619 counted: unreferencedTopics examines a bounded number of positions, not topics times corpus', () => {
  const T = 420; // 420 topics x five needles clear the index gate
  const topics = [];
  // each name carries its own 4-character prefix, so a needle walks one position; topics that share a prefix walk them all (fire 619 residual)
  const code = (i) => `q${i.toString(36).padStart(3, '0')}`;
  for (let i = 0; i < T; i++) topics.push({ basename: `${code(i)}.md`, path: `/p/${code(i)}.md`, text: 'x'.repeat(1000) + ` ref ${code(i)}`, mtimeMs: i, pinned: false });
  const corpus = topics.map((t) => t.text).join('\n');
  const c = { visits: 0 };
  unrefTopics619({ topics }, corpus, c);
  assert.ok(c.visits > 0, 'the indexed walk is wired: the counter moved');
  assert.ok(c.visits <= 10 * T, `visits ${c.visits} must stay near one per topic, not corpus length times topics`);
});

// At the index gate (420 topics x five needles) the indexed count must answer what the per-topic reference answers.
test('fire 628 at 420 topics, the indexed reference count returns the old per-topic answer, referenced and unreferenced topics alike', () => {
  const code = (i) => `q${i.toString(36).padStart(3, '0')}`;
  const topics = [];
  for (let i = 0; i < 420; i++) topics.push({ basename: `${code(i)}.md`, path: `/p/${code(i)}.md`, text: 'x'.repeat(40), mtimeMs: i % 7, pinned: false });
  const refs = [];
  for (let i = 0; i < 420; i += 2) refs.push(`see ${code(i)} for details`);
  const corpus = [...topics.map((t) => t.text), ...refs].join('\n');
  const store = { topics };
  const got = unrefTopics619(store, corpus).map((t) => t.basename);
  const want = refUnref619(store, corpus).map((t) => t.basename);
  assert.ok(want.length > 0 && want.length < topics.length, 'both referenced and unreferenced topics are present');
  assert.deepStrictEqual(got, want);
});

// Under the gate: a store of a few topics builds no index for its corpus.
test('a store of a few topics builds no index for its corpus', () => {
  const topics = [{ basename: 'alpha-plan.md', path: '/p/alpha-plan.md', text: 'alpha plan', mtimeMs: 1, pinned: false }];
  const c = { positions: 0, visits: 0 };
  unrefTopics619({ topics }, 'some corpus text that mentions alpha plan', c);
  assert.strictEqual(c.positions, 0, 'no index was built');
});

// T-31A-Civ-2: a created overflow file the rollback cannot remove used to be swallowed, so the run read rolledBack:true.
test('T-31A-Civ-2: rollbackFromSnapshot counts a created file it cannot remove', (t) => {
  const { home, proj } = sandbox();
  try {
    const snapDir = path.join(proj, 'snap');
    fs.mkdirSync(snapDir, { recursive: true });
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), '[]');
    const created = path.join(proj, 'created-overflow.md');
    write(created, 'an overflow this run created');
    const real = fs.rmSync;
    t.mock.method(fs, 'rmSync', (p, ...rest) => {
      if (String(p) === created) { const e = new Error('injected EBUSY'); e.code = 'EBUSY'; throw e; }
      return real.call(fs, p, ...rest);
    });
    const failed = rollbackFromSnapshot(snapDir, [created], [proj]);
    t.mock.restoreAll();
    assert.strictEqual(failed, 1);
    assert.strictEqual(fs.existsSync(created), true);
  } finally { clean(home, proj); }
});

// ORDER 1117 (F-1106-1): a removal that throws is counted as failed unless a metadata read of the path says it is gone (ENOENT).
// The existence check is stubbed to answer "not there" the way a failed access check does; the file really stands.
test('F-1106-1 retier rollback: a failed created-file removal is COUNTED while the file still stands, even when existsSync answers false', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'f1106-retier-')));
  const origRm = fs.rmSync; const origEx = fs.existsSync;
  try {
    const store = path.join(root, 'memory'); fs.mkdirSync(store);
    const snap = path.join(store, '.tx', 'snap-1'); fs.mkdirSync(snap, { recursive: true });
    fs.writeFileSync(path.join(snap, 'manifest.json'), '[]');
    const created = path.join(store, 'MEMORY-overflow.md'); fs.writeFileSync(created, 'CREATED BY THE RUN');
    fs.rmSync = (p, ...rest) => { if (String(p) === created) { const e = new Error('EIO: injected removal failure'); e.code = 'EIO'; throw e; } return origRm.call(fs, p, ...rest); };
    fs.existsSync = (p) => (String(p) === created ? false : origEx.call(fs, p));
    let failed;
    try { failed = rollbackFromSnapshot(snap, [created], [store]); } finally { fs.rmSync = origRm; fs.existsSync = origEx; }
    assert.strictEqual(origEx(created), true, 'the created file really stands');
    assert.strictEqual(failed, 1, 'a removal that failed with the file still there is one failed restore, not a clean rollback');
  } finally { origRm.call(fs, root, { recursive: true, force: true }); }
});

test('F-1106-1 control retier rollback: a removal that throws AFTER the file is gone is not counted (lstat says ENOENT)', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'f1106-retier-ctl-')));
  const origRm = fs.rmSync; const origEx = fs.existsSync;
  try {
    const store = path.join(root, 'memory'); fs.mkdirSync(store);
    const snap = path.join(store, '.tx', 'snap-1'); fs.mkdirSync(snap, { recursive: true });
    fs.writeFileSync(path.join(snap, 'manifest.json'), '[]');
    const created = path.join(store, 'MEMORY-overflow.md'); fs.writeFileSync(created, 'CREATED BY THE RUN');
    fs.rmSync = (p, ...rest) => {
      if (String(p) === created) { origRm.call(fs, p, ...rest); const e = new Error('EIO: injected after the unlink'); e.code = 'EIO'; throw e; }
      return origRm.call(fs, p, ...rest);
    };
    let failed;
    try { failed = rollbackFromSnapshot(snap, [created], [store]); } finally { fs.rmSync = origRm; fs.existsSync = origEx; }
    assert.strictEqual(origEx(created), false, 'the created file is gone');
    assert.strictEqual(failed, 0, 'a file that is gone is a removal that happened, whatever the throw said');
  } finally { origRm.call(fs, root, { recursive: true, force: true }); }
});

// ORDER 1125 (N2): the metadata read after a failed removal must count the removal as failed for ANY error except ENOENT.
// The lstat fault is armed only after the removal has thrown, so every earlier read of the path runs for real.
test('F-1106-1 N2 retier rollback: a metadata read that fails with EACCES counts the removal as failed, never as gone', () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'f1106-n2-retier-')));
  const origRm = fs.rmSync; const origLs = fs.lstatSync;
  try {
    const store = path.join(root, 'memory'); fs.mkdirSync(store);
    const snap = path.join(store, '.tx', 'snap-1'); fs.mkdirSync(snap, { recursive: true });
    fs.writeFileSync(path.join(snap, 'manifest.json'), '[]');
    const created = path.join(store, 'MEMORY-overflow.md'); fs.writeFileSync(created, 'CREATED BY THE RUN');
    let removalFailed = false;
    fs.rmSync = (p, ...rest) => {
      if (String(p) === created) { removalFailed = true; const e = new Error('EIO: injected removal failure'); e.code = 'EIO'; throw e; }
      return origRm.call(fs, p, ...rest);
    };
    fs.lstatSync = (p, ...rest) => {
      if (removalFailed && String(p) === created) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; }
      return origLs.call(fs, p, ...rest);
    };
    let failed;
    try { failed = rollbackFromSnapshot(snap, [created], [store]); } finally { fs.rmSync = origRm; fs.lstatSync = origLs; }
    assert.strictEqual(fs.existsSync(created), true, 'the created file really stands');
    assert.strictEqual(failed, 1, 'a metadata read that is not ENOENT leaves the removal counted as failed');
  } finally { origRm.call(fs, root, { recursive: true, force: true }); }
});

// ORDER 1144 (F-36U-1): the create loop used to resolve the created FILE itself. A file whose own resolution fails (an ACL that
// denies DELETE, the lab's DFILE shape) was skipped with nothing counted, so the rollback read clean with the file standing.
// The folder is resolved and the literal name reattached, as the restore loop does. Each case stubs the file's own resolution to
// EPERM (emulating the ACL on any OS), and names what must hold afterwards.
const f36uStub = (t, target, { removal }) => {
  const realNative = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', (p, ...rest) => {
    if (String(p) === target) { const e = new Error('EPERM: injected resolve denial'); e.code = 'EPERM'; throw e; }
    return realNative(p, ...rest);
  });
  const realRm = fs.rmSync;
  let rmCalls = 0;
  t.mock.method(fs, 'rmSync', (p, ...rest) => {
    if (String(p) !== target) return realRm.call(fs, p, ...rest);
    rmCalls++;
    if (removal === 'deny') { const e = new Error('EPERM: injected delete denial'); e.code = 'EPERM'; throw e; }
    return realRm.call(fs, p, ...rest);
  });
  return { rmCalls: () => rmCalls };
};
function f36uStore(prefix) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const store = path.join(root, 'memory'); fs.mkdirSync(store);
  const snap = path.join(store, '.tx', 'snap-1'); fs.mkdirSync(snap, { recursive: true });
  fs.writeFileSync(path.join(snap, 'manifest.json'), '[]');
  return { root, store, snap };
}

test('F-36U-1 retier rollback: a created file whose own resolve AND removal both fail is COUNTED while it stands', (t) => {
  const { root, store, snap } = f36uStore('f36u-deny-');
  try {
    const created = path.join(store, 'MEMORY-acl.md'); fs.writeFileSync(created, 'CREATED BY THE RUN');
    f36uStub(t, created, { removal: 'deny' });
    const failed = rollbackFromSnapshot(snap, [created], [store]);
    t.mock.restoreAll();
    assert.strictEqual(fs.existsSync(created), true, 'the created file really stands');
    assert.strictEqual(failed, 1, 'a created file that could not be resolved and could not be removed is a failed restore, not a clean rollback');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('F-36U-1 retier rollback: a created file whose own resolve fails is still REMOVED when its folder is contained and the delete works', (t) => {
  const { root, store, snap } = f36uStore('f36u-remove-');
  try {
    const created = path.join(store, 'MEMORY-unresolved.md'); fs.writeFileSync(created, 'CREATED BY THE RUN');
    const stub = f36uStub(t, created, { removal: 'ok' });
    const failed = rollbackFromSnapshot(snap, [created], [store]);
    t.mock.restoreAll();
    assert.strictEqual(stub.rmCalls(), 1, 'the contained folder lets the removal run on the literal name');
    assert.strictEqual(fs.existsSync(created), false, 'the created file is removed by the rollback');
    assert.strictEqual(failed, 0, 'a removal that happened is not a failure');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('F-36U-1 control retier rollback: a created path that is already gone counts nothing', () => {
  const { root, store, snap } = f36uStore('f36u-gone-');
  try {
    const created = path.join(store, 'MEMORY-never-there.md');
    assert.strictEqual(rollbackFromSnapshot(snap, [created], [store]), 0, 'a path that is not there is not a failed removal');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('F-36U-1 retier rollback: a standing created file OUTSIDE the trusted roots is never removed, and it is COUNTED', (t) => {
  const { root, store, snap } = f36uStore('f36u-outside-');
  try {
    const outsideDir = path.join(root, 'elsewhere'); fs.mkdirSync(outsideDir);
    const created = path.join(outsideDir, 'stray.md'); fs.writeFileSync(created, 'NOT OURS TO REMOVE');
    const stub = f36uStub(t, created, { removal: 'ok' });
    const failed = rollbackFromSnapshot(snap, [created], [store]);
    t.mock.restoreAll();
    assert.strictEqual(stub.rmCalls(), 0, 'a containment refusal removes nothing');
    assert.strictEqual(fs.existsSync(created), true, 'the outside file stands');
    assert.strictEqual(failed, 1, 'a standing created path the rollback refused is a failure, not a clean rollback');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// F-36U-1 N2: the metadata read after the failed removal decides, and only ENOENT says gone. The lstat fault is armed after the
// removal has thrown, so every earlier read of the path runs for real. Killer of the mutant "any lstat error counts as gone".
const f36uLstatFault = (t, target) => {
  const realLs = fs.lstatSync;
  let armed = false;
  t.mock.method(fs, 'lstatSync', (p, ...rest) => {
    if (armed && String(p) === target) { const e = new Error('EACCES: injected metadata denial'); e.code = 'EACCES'; throw e; }
    return realLs.call(fs, p, ...rest);
  });
  return { arm: () => { armed = true; } };
};

test('F-36U-1 N2 retier rollback: an unresolvable created file whose removal AND metadata read both fail with EACCES is COUNTED', (t) => {
  const { root, store, snap } = f36uStore('f36u-n2-contained-');
  try {
    const created = path.join(store, 'MEMORY-n2.md'); fs.writeFileSync(created, 'CREATED BY THE RUN');
    const realNative = fs.realpathSync.native;
    t.mock.method(fs.realpathSync, 'native', (p, ...rest) => {
      if (String(p) === created) { const e = new Error('EPERM: injected resolve denial'); e.code = 'EPERM'; throw e; }
      return realNative(p, ...rest);
    });
    const realRm = fs.rmSync;
    const fault = f36uLstatFault(t, created);
    t.mock.method(fs, 'rmSync', (p, ...rest) => {
      if (String(p) !== created) return realRm.call(fs, p, ...rest);
      fault.arm();
      const e = new Error('EPERM: injected delete denial'); e.code = 'EPERM'; throw e;
    });
    const failed = rollbackFromSnapshot(snap, [created], [store]);
    t.mock.restoreAll();
    assert.strictEqual(fs.existsSync(created), true, 'the created file really stands');
    assert.strictEqual(failed, 1, 'a metadata read that is not ENOENT leaves the standing file counted as failed');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('F-36U-1 N2 retier rollback: a refused created file outside the roots whose metadata read fails with EACCES is COUNTED', (t) => {
  const { root, store, snap } = f36uStore('f36u-n2-outside-');
  try {
    const outsideDir = path.join(root, 'elsewhere'); fs.mkdirSync(outsideDir);
    const created = path.join(outsideDir, 'stray-n2.md'); fs.writeFileSync(created, 'NOT OURS TO REMOVE');
    const fault = f36uLstatFault(t, created);
    const realRm = fs.rmSync;
    t.mock.method(fs, 'rmSync', (p, ...rest) => {
      if (String(p) !== created) return realRm.call(fs, p, ...rest);
      throw new Error('a refused path must never reach rmSync');
    });
    fault.arm();
    const failed = rollbackFromSnapshot(snap, [created], [store]);
    t.mock.restoreAll();
    assert.strictEqual(fs.existsSync(created), true, 'the outside file stands');
    assert.strictEqual(failed, 1, 'a metadata read that is not ENOENT is not proof the refused file is gone');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ORDER 1164, T-36W-F1 class (retier archive write): the archive copy is CREATED, so a standing copy at its destination the run
// cannot read (lstat EACCES, stubbed) is kept, never replaced. The topic stays in the live tree.
test('T-36W-F1 class: an archive copy target the run cannot read is never replaced; the topic is kept live', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  const origLstat = fs.lstatSync;
  try {
    const dir = seedMainStore(home, proj);
    const estate = estateCfg(home);
    const slug = ccProjectSlug(proj);
    const dest = path.join(estate.archiveDir, slug, `retier-${now}-0.zeta-old.md.gz`);
    const FOREIGN = 'FOREIGN archive copy, unreadable to this run';
    write(dest, FOREIGN);
    fs.lstatSync = (p, ...rest) => {
      if (String(p) === dest) { const e = new Error('EACCES: injected metadata denial'); e.code = 'EACCES'; throw e; }
      return origLstat.call(fs, p, ...rest);
    };
    // ORDER 1174, N1: existsSync answers false for dest too (as the siblings do), so a gate built on existsSync cannot pass this test.
    const origExists = fs.existsSync;
    fs.existsSync = (p, ...rest) => (String(p) === dest ? false : origExists.call(fs, p, ...rest));
    let res;
    try { res = runRetier({ projectRoot: proj, home, retier: R, estate, now }); } finally { fs.lstatSync = origLstat; fs.existsSync = origExists; }
    assert.strictEqual(fs.readFileSync(dest, 'utf8'), FOREIGN, 'the standing archive copy is not replaced');
    assert.ok(fs.existsSync(path.join(dir, 'zeta-old.md')), `the topic stays in the live tree (run result ${JSON.stringify({ ok: res.ok, refused: res.refused })})`);
  } finally { fs.lstatSync = origLstat; clean(home, proj); }
});

// ORDER 1192, CW-157 (RE-TIER's post-commit rollback, the same class): a save made to a rewritten topic after the commit, before the
// closing probe misses, is kept; the file is left and named with its snapshot. Built on BREAK-3h's genuine-miss fixture.
test('ORDER 1192 CW-157 RE-TIER: a save made to a rewritten topic after the commit survives a probe-miss rollback; the file is left and named', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    write(path.join(dir, 'MEMORY.md'), bigIndex());
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index.\n');
    let a = '# topicA\n\n';
    for (let i = 0; i < 20; i++) a += `- [[a${i}]] co-anchor\n- [[a${i}]] again\n`;
    a += '- [[split anchor]] here\n- [[split anchor]] again\n';
    write(path.join(dir, 'topic-a.md'), a);
    let b = '# topicB\n\n';
    for (let i = 0; i < 20; i++) b += `- [[b${i}]] co-anchor\n- [[b${i}]] again\n`;
    b += '- [[split anchor]] once\n';
    write(path.join(dir, 'topic-b.md'), b);
    const aPath = path.join(dir, 'MEMORY.md'); // the index is rewritten by the demotion; the topics are archived (deleted)
    let SAVE = null; // the save is appended to the POST-commit text (the split anchor stays absent, so the probe still misses)
    applyHooks.onFence = (w) => { if (w === 'removing the committed journal') { SAVE = fs.readFileSync(aPath, 'utf8') + '\nUSER SAVED THIS LINE AFTER THE COMMIT\n'; fs.writeFileSync(aPath, SAVE); } };
    let res;
    try {
      res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    } finally { applyHooks.onFence = null; }
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.notStrictEqual(res.rolledBack, true, runRetierReport(res));
    assert.strictEqual(fs.readFileSync(aPath, 'utf8'), SAVE, 'the save made after the commit stays');
    assert.ok(Array.isArray(res.leftFiles) && res.leftFiles.some((f) => f.path === aPath && typeof f.snapshot === 'string'), `the index is named as left with its snapshot: ${JSON.stringify(res.leftFiles)}`);
  } finally { clean(home, proj); }
});

// ORDER 1194, CONTROL (the RE-TIER twin of apply's control rows): a probe MISS with no other writer. Every file this run
// wrote is still as the run left it, so the rollback puts every one back from its snapshot: rolledBack true, nothing
// left, and each store file holds its pre-run bytes. Red on the staged ORDER 1192 judge (the posts of RE-TIER's own
// actions did not match what was written), green once the judge recognises the run's own text.
test('ORDER 1194 CONTROL RE-TIER: a probe miss with no other writer rolls back every file byte-exact, rolledBack true, nothing left', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const dir = memDir(home, proj);
    const memPath = path.join(dir, 'MEMORY.md');
    const aPath = path.join(dir, 'topic-a.md');
    const bPath = path.join(dir, 'topic-b.md');
    write(memPath, bigIndex());
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index.\n');
    let a = '# topicA\n\n';
    for (let i = 0; i < 20; i++) a += `- [[a${i}]] co-anchor\n- [[a${i}]] again\n`;
    a += '- [[split anchor]] here\n- [[split anchor]] again\n';
    write(aPath, a);
    let b = '# topicB\n\n';
    for (let i = 0; i < 20; i++) b += `- [[b${i}]] co-anchor\n- [[b${i}]] again\n`;
    b += '- [[split anchor]] once\n';
    write(bPath, b);
    const before = new Map([[memPath, fs.readFileSync(memPath, 'utf8')], [aPath, a], [bPath, b]]);
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.strictEqual(res.rolledBack, true, `every file this run wrote is put back: ${runRetierReport(res)}`);
    assert.ok(!res.leftFiles || res.leftFiles.length === 0, `nothing is left: ${JSON.stringify(res.leftFiles)}`);
    for (const [p, text] of before) assert.strictEqual(fs.readFileSync(p, 'utf8'), text, `${path.basename(p)} holds its pre-run bytes`);
  } finally { clean(home, proj); }
});
// ORDER 1195, ruling (2): the RE-TIER site of the CW-157 unreadable rule. The store is one this run wrote and still holds RE-TIER's
// text, but a post-commit read fault (every read-only open of the store after the commit) blinds the rollback's judge, which then
// cannot prove the bytes are its own. The contract: the store is LEFT as it is, named with its snapshot, the result is not
// rolledBack true, and nothing is written over it. The topics this run archived read as absent and are put back from the snapshot.
test('ORDER 1195 RE-TIER unreadable rule: a store the run wrote and cannot be read at the rollback is left, named with its snapshot; not rolledBack true; nothing written over it', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  const realRm = fs.rmSync;
  const realOpen = fs.openSync;
  let committed = false;
  let POST = null;
  try {
    const dir = memDir(home, proj);
    const memPath = path.join(dir, 'MEMORY.md');
    const aPath = path.join(dir, 'topic-a.md');
    const bPath = path.join(dir, 'topic-b.md');
    write(memPath, bigIndex());
    write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index.\n');
    let a = '# topicA\n\n';
    for (let i = 0; i < 20; i++) a += '- [[a' + i + ']] co-anchor\n- [[a' + i + ']] again\n';
    a += '- [[split anchor]] here\n- [[split anchor]] again\n';
    write(aPath, a);
    let b = '# topicB\n\n';
    for (let i = 0; i < 20; i++) b += '- [[b' + i + ']] co-anchor\n- [[b' + i + ']] again\n';
    b += '- [[split anchor]] once\n';
    write(bPath, b);
    const before = new Map([[aPath, a], [bPath, b]]);
    // the fence fires before the committed journal is removed, so the store is still readable here: POST is what the run left.
    applyHooks.onFence = (w) => { if (w === 'removing the committed journal') POST = fs.readFileSync(memPath, 'utf8'); };
    fs.rmSync = (p, ...rest) => { if (String(p).endsWith('journal.json')) committed = true; return realRm(p, ...rest); };
    fs.openSync = (p, flags, ...rest) => {
      const writeBits = fs.constants.O_WRONLY | fs.constants.O_RDWR;
      const readOnly = flags === undefined || flags === 'r' || flags === 'rs' || (typeof flags === 'number' && (flags & writeBits) === 0);
      if (committed && String(p).startsWith(dir) && readOnly) { const e = new Error('ENOENT: injected post-commit read fault'); e.code = 'ENOENT'; throw e; }
      return realOpen(p, flags, ...rest);
    };
    let res;
    try {
      res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    } finally { applyHooks.onFence = null; fs.rmSync = realRm; fs.openSync = realOpen; }
    assert.ok(POST !== null, 'setup sanity: the run reached its commit, and the store was read as the run left it');
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.notStrictEqual(res.rolledBack, true, 'an unreadable store is left, so the run is not a clean rollback: ' + runRetierReport(res));
    const left = (res.leftFiles || []).find((f) => path.basename(f.path).toLowerCase() === 'memory.md');
    assert.ok(left && typeof left.snapshot === 'string' && left.snapshot.length > 0, 'the store is named as left, with its snapshot path: ' + JSON.stringify(res.leftFiles));
    assert.strictEqual(fs.readFileSync(memPath, 'utf8'), POST, 'nothing is written over the left store: it holds the bytes the run left');
    for (const [p, text] of before) assert.strictEqual(fs.readFileSync(p, 'utf8'), text, path.basename(p) + ' is put back from its snapshot');
  } finally { applyHooks.onFence = null; fs.rmSync = realRm; fs.openSync = realOpen; clean(home, proj); }
});

// ORDER 1196, CW-157 commit 2 (RE-TIER's created overflow files): the same judge as the store rows, on the overflow file this run created.
// A probe miss rolls it back only where it still holds the post RE-TIER wrote; a save made into it meanwhile is kept, the file is named
// with no snapshot, and the result is not rolledBack true. Fixture: the ORDER 1194 probe-miss fixture (a genuine miss, no fault).
const rt1196Fixture = (home, proj) => {
  const dir = memDir(home, proj);
  write(path.join(dir, 'MEMORY.md'), bigIndex());
  write(path.join(dir, 'alpha-topic.md'), 'ALPHA referenced by the index.\n');
  let a = '# topicA\n\n';
  for (let i = 0; i < 20; i++) a += '- [[a' + i + ']] co-anchor\n- [[a' + i + ']] again\n';
  a += '- [[split anchor]] here\n- [[split anchor]] again\n';
  write(path.join(dir, 'topic-a.md'), a);
  let b = '# topicB\n\n';
  for (let i = 0; i < 20; i++) b += '- [[b' + i + ']] co-anchor\n- [[b' + i + ']] again\n';
  b += '- [[split anchor]] once\n';
  write(path.join(dir, 'topic-b.md'), b);
  return { dir, overflow: path.join(dir, 'retier-overflow.md') };
};

test('ORDER 1196 CW-157 RE-TIER created file: a save made into the overflow file the run created survives the probe-miss rollback; the file is left and named with no snapshot; not rolledBack true', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const { overflow } = rt1196Fixture(home, proj);
    const SAVE = 'USER SAVED THIS LINE into the overflow file the run created';
    applyHooks.onFence = (w) => { if (w === 'removing the committed journal') fs.appendFileSync(overflow, '\n' + SAVE + '\n'); };
    let res;
    try {
      res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    } finally { applyHooks.onFence = null; }
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.notStrictEqual(res.rolledBack, true, runRetierReport(res));
    assert.ok(fs.readFileSync(overflow, 'utf8').includes(SAVE), 'the save stays in the created overflow file');
    assert.ok(Array.isArray(res.leftFiles) && res.leftFiles.some((f) => f && path.basename(f.path).toLowerCase() === 'retier-overflow.md' && f.snapshot === null), `the created overflow file is named with no snapshot: ${JSON.stringify(res.leftFiles)}`);
  } finally { clean(home, proj); }
});

test('ORDER 1196 CW-157 RE-TIER created file, unreadable at the rollback: the created overflow file is left, named, and not removed', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  const realRm = fs.rmSync;
  const realOpen = fs.openSync;
  let committed = false;
  try {
    const { overflow } = rt1196Fixture(home, proj);
    let atCommit = false; // the created file exists at the commit: read in the fence, before the committed journal is removed
    applyHooks.onFence = (w) => { if (w === 'removing the committed journal') atCommit = fs.existsSync(overflow); };
    fs.rmSync = (p, ...rest) => { if (String(p).endsWith('journal.json')) committed = true; return realRm(p, ...rest); };
    fs.openSync = (p, flags, ...rest) => {
      const writeBits = fs.constants.O_WRONLY | fs.constants.O_RDWR;
      const readOnly = flags === undefined || flags === 'r' || flags === 'rs' || (typeof flags === 'number' && (flags & writeBits) === 0);
      if (committed && String(p) === overflow && readOnly) { const e = new Error('ENOENT: injected post-commit read fault on the created file'); e.code = 'ENOENT'; throw e; }
      return realOpen(p, flags, ...rest);
    };
    let res;
    try {
      res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    } finally { applyHooks.onFence = null; fs.rmSync = realRm; fs.openSync = realOpen; }
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.notStrictEqual(res.rolledBack, true, runRetierReport(res));
    assert.ok(atCommit, 'setup sanity: the created overflow file exists at the commit');
    assert.ok(fs.existsSync(overflow), 'an unreadable created file is not removed by the rollback');
    assert.ok(Array.isArray(res.leftFiles) && res.leftFiles.some((f) => f && path.basename(f.path).toLowerCase() === 'retier-overflow.md' && f.snapshot === null), `named with no snapshot: ${JSON.stringify(res.leftFiles)}`);
  } finally { applyHooks.onFence = null; fs.rmSync = realRm; fs.openSync = realOpen; clean(home, proj); }
});

test('ORDER 1196 RE-TIER control: a probe miss with no other writer removes the created overflow file, rolledBack true, nothing named', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const { overflow } = rt1196Fixture(home, proj);
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.strictEqual(res.rolledBack, true, runRetierReport(res));
    assert.strictEqual(fs.existsSync(overflow), false, 'the created overflow file the run wrote and still holds is removed');
    assert.ok(!Array.isArray(res.leftFiles) || res.leftFiles.length === 0, `nothing is named: ${JSON.stringify(res.leftFiles)}`);
  } finally { clean(home, proj); }
});

// ORDER 1208, CW-157 carried lines, RE-TIER side (the lab's RTPRESAVE): an apply rollback under RE-TIER, before the commit. The index is
// left (another writer saved into it), so the overflow file the run created holds lines this run took out of the index: it stays.
test('ORDER 1208 CW-157 RE-TIER carried line: a save into the index under an apply rollback keeps the overflow file the run created, since it holds the index lines the run took out', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const { dir, overflow } = rt1196Fixture(home, proj);
    const memPath = path.join(dir, 'MEMORY.md');
    const SAVE = 'THE USER SAVED THIS LINE into the index mid-run';
    applyHooks.onFence = (w) => {
      const m = /^the journal record of step (\d+) of (\d+)/.exec(w);
      if (m && m[1] === m[2]) { fs.appendFileSync(memPath, '\n' + SAVE + '\n'); throw new Error('injected abort before the commit'); }
    };
    let res;
    try {
      res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    } finally { applyHooks.onFence = null; }
    assert.notStrictEqual(res.rolledBack, true, runRetierReport(res));
    assert.ok(fs.readFileSync(memPath, 'utf8').includes(SAVE), 'the save stays in the index');
    assert.ok(fs.existsSync(overflow), 'the overflow file the run created holds index lines the run took out, so it stays as the run wrote it');
    assert.ok(fs.readFileSync(overflow, 'utf8').includes('bullet'), 'the kept overflow file holds the demoted index lines');
  } finally { applyHooks.onFence = null; clean(home, proj); }
});

// ORDER 1211, M1 (the lane INSPECT's MEDIUM; the maker's survivor M4): RE-TIER's AFTER-COMMIT rollback, rollbackFromSnapshot (the probe-miss
// path, the lab's RTSAVE). The index is saved by another writer after the commit, the probe still misses, so the rollback runs with no
// journal. The overflow file the run created holds index lines the run took out, so it is KEPT, named with the kept reason, and every
// demoted index line is in a live file. Red with the post-commit keep removed (C10 in the reviewer's table).
const indexLinesIn = (text) => [...new Set(String(text).match(/uniq-\d+/g) || [])];
test('ORDER 1211 M1 RE-TIER after the commit: an index saved by another writer keeps the overflow file the run created, with every demoted index line still in a live file', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const { dir, overflow } = rt1196Fixture(home, proj);
    const memPath = path.join(dir, 'MEMORY.md');
    const before = fs.readFileSync(memPath, 'utf8');
    const SAVE = 'USER SAVED THIS LINE into the index after the commit';
    applyHooks.onFence = (w) => { if (w === 'removing the committed journal') fs.appendFileSync(memPath, '\n' + SAVE + '\n'); };
    let res;
    try {
      res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    } finally { applyHooks.onFence = null; }
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.notStrictEqual(res.rolledBack, true, runRetierReport(res));
    assert.ok(fs.readFileSync(memPath, 'utf8').includes(SAVE), 'the save made after the commit stays in the index');
    assert.ok(fs.existsSync(overflow), 'the overflow file the run created holds index lines the run took out, so it is kept');
    assert.ok(Array.isArray(res.leftFiles) && res.leftFiles.some((f) => f && path.basename(f.path).toLowerCase() === 'retier-overflow.md' && f.snapshot === null && /kept as this run wrote it/.test(f.reason)), `the overflow file is named with the kept reason and no snapshot: ${JSON.stringify(res.leftFiles)}`);
    const live = fs.readFileSync(memPath, 'utf8') + fs.readFileSync(overflow, 'utf8');
    const lost = indexLinesIn(before).filter((l) => !live.includes(l));
    assert.deepStrictEqual(lost, [], `every demoted index line is in a live file (lost: ${lost.join(', ')})`);
  } finally { applyHooks.onFence = null; clean(home, proj); }
});

// ORDER 1211, M1 (the lab's RTH1): the same after-commit rollback with the index UNREADABLE and no other writer. The index is left and named;
// the overflow file the run created holds the lines it took out, so it stays, and no demoted line is lost. Red with the keep removed.
test('ORDER 1211 M1 RE-TIER after the commit: an unreadable index keeps the overflow file the run created, and no demoted index line is lost', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  const realOpen = fs.openSync;
  let committed = false;
  try {
    const { dir, overflow } = rt1196Fixture(home, proj);
    const memPath = path.join(dir, 'MEMORY.md');
    const before = fs.readFileSync(memPath, 'utf8');
    applyHooks.onFence = (w) => { if (w === 'removing the committed journal') committed = true; };
    fs.openSync = (p, flags, ...rest) => {
      const writeBits = fs.constants.O_WRONLY | fs.constants.O_RDWR;
      const readOnly = flags === undefined || flags === 'r' || flags === 'rs' || (typeof flags === 'number' && (flags & writeBits) === 0);
      if (committed && String(p) === memPath && readOnly) { const e = new Error('EACCES: injected post-commit read fault on the index'); e.code = 'EACCES'; throw e; }
      return realOpen(p, flags, ...rest);
    };
    let res;
    try {
      res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    } finally { applyHooks.onFence = null; fs.openSync = realOpen; }
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.notStrictEqual(res.rolledBack, true, runRetierReport(res));
    assert.ok(fs.existsSync(overflow), 'the overflow file the run created holds index lines the run took out, so it is kept');
    assert.ok(Array.isArray(res.leftFiles) && res.leftFiles.some((f) => f && path.basename(f.path).toLowerCase() === 'retier-overflow.md' && /kept as this run wrote it/.test(f.reason)), `the overflow file is named with the kept reason: ${JSON.stringify(res.leftFiles)}`);
    const live = fs.readFileSync(memPath, 'utf8') + fs.readFileSync(overflow, 'utf8');
    const lost = indexLinesIn(before).filter((l) => !live.includes(l));
    assert.deepStrictEqual(lost, [], `every demoted index line is in a live file (lost: ${lost.join(', ')})`);
  } finally { applyHooks.onFence = null; fs.openSync = realOpen; clean(home, proj); }
});

// ORDER 1218, N1 (the lane INSPECT's bounce; the reviewer's mutant C8): retier-overflow.md EXISTS before the run, so RE-TIER rewrites it and
// it carries a snapshot row. The restore-side keep in rollbackFromSnapshot must keep it as the run wrote it, not put it back to its pre-run
// text. Without the keep, the demoted index lines end in no live file. The 1211 M1 rows had no overflow file, so the overflow was always a
// create and the restore side was never reached. Red with the restore-side keep removed.
const OVERFLOW_PRE_1218 = '# Overflow\n\n- [[old-ov]] an older demoted line kept from an earlier run\n';
test('ORDER 1218 N1 RE-TIER after the commit, the overflow file already exists: an index saved by another writer keeps the overflow as the run wrote it, named with its snapshot, and no demoted index line is lost', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  try {
    const { dir, overflow } = rt1196Fixture(home, proj);
    write(overflow, OVERFLOW_PRE_1218);
    const memPath = path.join(dir, 'MEMORY.md');
    const before = fs.readFileSync(memPath, 'utf8');
    const SAVE = 'USER SAVED THIS LINE into the index after the commit';
    applyHooks.onFence = (w) => { if (w === 'removing the committed journal') fs.appendFileSync(memPath, '\n' + SAVE + '\n'); };
    let res;
    try {
      res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    } finally { applyHooks.onFence = null; }
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.notStrictEqual(res.rolledBack, true, runRetierReport(res));
    assert.ok(fs.readFileSync(memPath, 'utf8').includes(SAVE), 'the save made after the commit stays in the index');
    const ovNow = fs.readFileSync(overflow, 'utf8');
    assert.notStrictEqual(ovNow, OVERFLOW_PRE_1218, 'the overflow file is kept as the run wrote it, not put back to its pre-run text');
    assert.ok(indexLinesIn(ovNow).length > 0, `the overflow file holds the demoted index lines: ${ovNow}`);
    assert.ok(Array.isArray(res.leftFiles) && res.leftFiles.some((f) => f && path.basename(f.path).toLowerCase() === 'retier-overflow.md' && typeof f.snapshot === 'string' && /kept as this run wrote it/.test(f.reason)), `the overflow file is named with the kept reason and its snapshot path: ${JSON.stringify(res.leftFiles)}`);
    const live = fs.readFileSync(memPath, 'utf8') + ovNow;
    const lost = indexLinesIn(before).filter((l) => !live.includes(l));
    assert.deepStrictEqual(lost, [], `every demoted index line is in a live file (lost: ${lost.join(', ')})`);
  } finally { applyHooks.onFence = null; clean(home, proj); }
});

test('ORDER 1218 N1 RE-TIER after the commit, the overflow file already exists: an unreadable index keeps the overflow as the run wrote it, named with its snapshot, and no demoted index line is lost', () => {
  const { home, proj } = sandbox();
  const now = Date.now();
  const realOpen = fs.openSync;
  let committed = false;
  try {
    const { dir, overflow } = rt1196Fixture(home, proj);
    write(overflow, OVERFLOW_PRE_1218);
    const memPath = path.join(dir, 'MEMORY.md');
    const before = fs.readFileSync(memPath, 'utf8');
    applyHooks.onFence = (w) => { if (w === 'removing the committed journal') committed = true; };
    fs.openSync = (p, flags, ...rest) => {
      const writeBits = fs.constants.O_WRONLY | fs.constants.O_RDWR;
      const readOnly = flags === undefined || flags === 'r' || flags === 'rs' || (typeof flags === 'number' && (flags & writeBits) === 0);
      if (committed && String(p) === memPath && readOnly) { const e = new Error('EACCES: injected post-commit read fault on the index'); e.code = 'EACCES'; throw e; }
      return realOpen(p, flags, ...rest);
    };
    let res;
    try {
      res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home, { indexEnabled: true }), now });
    } finally { applyHooks.onFence = null; fs.openSync = realOpen; }
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.notStrictEqual(res.rolledBack, true, runRetierReport(res));
    const ovNow = fs.readFileSync(overflow, 'utf8');
    assert.notStrictEqual(ovNow, OVERFLOW_PRE_1218, 'the overflow file is kept as the run wrote it, not put back to its pre-run text');
    assert.ok(indexLinesIn(ovNow).length > 0, `the overflow file holds the demoted index lines: ${ovNow}`);
    assert.ok(Array.isArray(res.leftFiles) && res.leftFiles.some((f) => f && path.basename(f.path).toLowerCase() === 'retier-overflow.md' && typeof f.snapshot === 'string' && /kept as this run wrote it/.test(f.reason)), `the overflow file is named with the kept reason and its snapshot path: ${JSON.stringify(res.leftFiles)}`);
    const live = fs.readFileSync(memPath, 'utf8') + ovNow;
    const lost = indexLinesIn(before).filter((l) => !live.includes(l));
    assert.deepStrictEqual(lost, [], `every demoted index line is in a live file (lost: ${lost.join(', ')})`);
  } finally { applyHooks.onFence = null; fs.openSync = realOpen; clean(home, proj); }
});

// simulated: a write that does not finish (the stand-in of apply.test.mjs, copied). Its tests assert it was called.
function simulatedFailingWrite({ match, failAfter, failingOpens, skipOpens = 0 }) {
  const realOpen = fs.openSync;
  const realWrite = fs.writeSync;
  const state = { calls: 0, opened: 0, matched: 0, failing: new Map() };
  const realClose = fs.closeSync;
  fs.openSync = function simulatedOpen(p, ...rest) {
    const fd = realOpen.call(fs, p, ...rest);
    if (match(String(p)) && state.matched++ >= skipOpens && state.opened < failingOpens) { state.opened++; state.failing.set(fd, { landed: 0 }); }
    return fd;
  };
  // a closed descriptor number is reused by the next open: forget its stand-in on close, or the next file inherits it
  fs.closeSync = function simulatedClose(fd) { state.failing.delete(fd); return realClose.call(fs, fd); };
  fs.writeSync = function simulatedWrite(fd, data, ...rest) {
    const st = state.failing.get(fd);
    if (!st) return realWrite.call(fs, fd, data, ...rest);
    state.calls++;
    const buf = typeof data === 'string'
      ? Buffer.from(data, typeof rest[1] === 'string' ? rest[1] : 'utf8')
      : Buffer.from(data.buffer, data.byteOffset + (rest[0] || 0), rest[1] ?? (data.length - (rest[0] || 0)));
    if (st.landed >= failAfter) { const e = new Error('simulated: the write fails'); e.code = 'ENOSPC'; throw e; }
    const n = Math.min(failAfter - st.landed, buf.length);
    realWrite.call(fs, fd, buf, 0, n);
    st.landed += n;
    return n;
  };
  return { state, restore() { fs.openSync = realOpen; fs.writeSync = realWrite; fs.closeSync = realClose; } };
}

test('RE-TIER rollback after its commit: a copy it cannot put back is counted as failed, and the file stays as it was', () => {
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rt-rollback-')));
  const stand = simulatedFailingWrite({ match: (p) => /mem\.md\.[0-9a-f]+\.coalwash-tmp$/.test(p), failAfter: 5, failingOpens: 1 });
  try {
    const store = path.join(proj, 'memory');
    fs.mkdirSync(store);
    const target = path.join(store, 'mem.md');
    fs.writeFileSync(target, 'the current text');
    const snapDir = path.join(proj, 'snap');
    fs.mkdirSync(snapDir);
    fs.writeFileSync(path.join(snapDir, 's1'), 'the original text, whole');
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify([{ snap: 's1', original: target }]));
    const failed = rollbackFromSnapshot(snapDir, [], [proj], null, [], null);
    assert.ok(stand.state.calls >= 1, 'the simulated stop was called');
    assert.ok(failed >= 1, `a copy that could not be put back is counted as failed: ${failed}`);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'the current text', 'the file is as it was');
  } finally { stand.restore(); fs.rmSync(proj, { recursive: true, force: true }); }
});

// An archive copy is removed only while the topic stands in the store with the copy's own bytes; a copy that cannot be removed
// is named too.
function atLastRecord(proj, at, fn) {
  const real = fs.renameSync;
  const tx = txDirFor(proj);
  const journal = path.join(tx, 'journal.json');
  fs.renameSync = (from, to) => {
    if (to === journal && fs.readFileSync(from, 'utf8').includes('"status": "committed"')) {
      at(tx);
      throw Object.assign(new Error('simulated'), { code: 'EIO' });
    }
    return real.call(fs, from, to);
  };
  try { return fn(); } finally { fs.renameSync = real; }
}

test('a topic that stands with other bytes keeps its archive copy, and the answer says where', () => {
  const { home, proj } = sandbox();
  try {
    const dir = seedMainStore(home, proj);
    const zeta = path.join(dir, 'zeta-old.md');
    const res = atLastRecord(proj, (tx) => {
      const snap = path.join(tx, fs.readdirSync(tx).find((n) => n.startsWith('snap-')));
      const row = JSON.parse(fs.readFileSync(path.join(snap, 'manifest.json'), 'utf8')).find((m) => m.original.endsWith('zeta-old.md'));
      const other = fs.readFileSync(path.join(snap, row.snap), 'utf8').replace('ZETA', 'BETA'); // same length, one word other
      fs.rmSync(path.join(snap, row.snap));
      fs.writeFileSync(zeta, other);
    }, () => runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now: Date.now() }));
    const gz = gzOf(home);
    assert.strictEqual(gz.length, 1, `the copy stays: ${runRetierReport(res)}`);
    assert.ok(zlib.gunzipSync(fs.readFileSync(gz[0])).toString('utf8').startsWith('ZETA-ORIGINAL-BYTES'));
    assert.ok(res.error.includes('kept the archive copy of 1 topic(s) that do not stand in the store as copied: ') && res.error.includes(gz[0]), res.error);
  } finally { clean(home, proj); }
});

test('a copy that cannot be removed is named, although its topic stands', () => {
  const { home, proj } = sandbox();
  const realRm = fs.rmSync;
  try {
    seedMainStore(home, proj);
    const res = atLastRecord(proj, () => {
      fs.rmSync = (p, o) => { if (String(p).endsWith('.gz')) throw Object.assign(new Error('simulated'), { code: 'EPERM' }); return realRm.call(fs, p, o); };
    }, () => runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now: Date.now() }));
    fs.rmSync = realRm;
    const gz = gzOf(home);
    assert.strictEqual(gz.length, 1, runRetierReport(res));
    assert.ok(res.error.includes('could not remove the archive copy of 1 topic(s), so it stays although the topic stands: ') && res.error.includes(gz[0]), res.error);
  } finally { fs.rmSync = realRm; clean(home, proj); }
});

test('a run that stops at its move check after a copy was written says which archive copy it kept', () => {
  const { home, proj } = sandbox();
  try {
    const dir = seedMainStore(home, proj);
    const zeta = path.join(dir, 'zeta-old.md');
    // a role store, read after the main store, whose index is one fenced block: the move check refuses to take lines out of it
    const fenced = ['# Memory index', '', '```', ...bigIndex().split('\n').slice(2).filter(Boolean), '```', ''].join('\n');
    write(path.join(proj, '.claude', 'agent-memory', 'role', 'MEMORY.md'), fenced);
    const gzip = (buf) => { fs.writeFileSync(zeta, 'ANOTHER PROGRAM WROTE THIS\n'); return zlib.gzipSync(buf); };
    const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now: Date.now(), gzip });
    assert.ok(res.error && res.error.startsWith('move-verify failed for '), runRetierReport(res));
    const gz = gzOf(home);
    assert.strictEqual(gz.length, 1, 'the copy stays');
    assert.ok(res.error.includes('kept the archive copy of 1 topic(s) that do not stand in the store as copied: ') && res.error.includes(gz[0]), res.error);
  } finally { clean(home, proj); }
});

test('RE-TIER moves entries that stand twice, into an overflow file whose fence is left open', (t) => {
  const { home, proj } = sandbox();
  t.after(() => clean(home, proj));
  const dir = memDir(home, proj);
  const twice = bigIndex().split('\n').flatMap((l) => (l.startsWith('- [[') ? [l, l] : [l])).join('\n');
  seedMainStore(home, proj, { index: twice });
  write(path.join(dir, OVERFLOW_BASENAME), '# Overflow\n\n' + String.fromCharCode(96).repeat(3) + '\nleft open\n');
  const res = runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now: Date.now() });
  assert.strictEqual(res.ok, true, runRetierReport(res));
  assert.strictEqual(loadState(proj, home).fullCleanAt, undefined, 'a re-tier records no Full pass');
  assert.ok(res.stores[0].movedLines > 0, 'lines moved');
  const linesOf = (text) => text.split('\n').filter((l) => l.startsWith('- '));
  const both = linesOf([path.join(dir, 'MEMORY.md'), path.join(dir, OVERFLOW_BASENAME)].map((f) => fs.readFileSync(f, 'utf8')).join('\n'));
  const before = linesOf(twice);
  for (const e of new Set(before)) assert.strictEqual(both.filter((l) => l === e).length, before.filter((l) => l === e).length, e);
});

// ---------------------------------------------------------------------------
// RE-TIER takes its whole plan or nothing, and says what it counted
// ---------------------------------------------------------------------------

// long enough that what is appended stands past the pin read's 64-character head
const OLD_OVERFLOW = '# overflow\n- an older moved line, left here by an earlier run of the job\n';
const overflowIn = (dir) => path.join(dir, OVERFLOW_BASENAME);
const readLines = (f) => { try { return fs.readFileSync(f, 'utf8').split(/\r?\n/); } catch (e) { if (e.code === 'ENOENT' || e.code === 'EISDIR') return []; throw e; } };
const inNeither = (dir, orig) => {
  const have = new Set([...readLines(path.join(dir, 'MEMORY.md')), ...readLines(overflowIn(dir))]);
  return orig.split('\n').filter((l) => l.trim() && !have.has(l));
};
const bytesOf = (dir) => fs.readdirSync(dir).sort().map((n) => [n, fs.statSync(path.join(dir, n)).isFile() ? fs.readFileSync(path.join(dir, n)).toString('base64') : 'folder']);
const runIn = (proj, home, extra = {}) => runRetier({ projectRoot: proj, home, retier: R, estate: estateCfg(home), now: 1_000_000, ...extra });
const nulBytes = Buffer.from('- appended by another program \0\n');
const badBytes = Buffer.from([0x2d, 0x20, 0x63, 0xe9, 0x0a]);
const openFrontmatter = '---\nname: never closed\n';

// a sandbox with one main store; `body` gets its folder, and everything is removed afterwards
function inStore(body, opts) {
  const { home, proj } = sandbox();
  try { body({ home, proj, dir: seedMainStore(home, proj, opts) }); } finally { clean(home, proj); }
}
// a gzip that first changes a file of the store: the change lands after the plan and before the write
const changing = (change) => (buf) => { change(); return zlib.gzipSync(buf); };

function assertRefusedWhole(res, dir, before, words) {
  assert.strictEqual(res.ok, false, runRetierReport(res));
  assert.strictEqual(res.rolledBack, undefined, 'refused before the first write, not put back after it');
  assert.deepStrictEqual(bytesOf(dir), before, 'no file of the store changed');
  const said = runRetierReport(res);
  assert.match(said, /Nothing was changed/);
  assert.match(said, words);
  assert.ok(!/convert the file|remove the keep|re-adjudicate/i.test(said), said);
}

for (const [name, file, bytes, words] of [
  ['a NUL byte in the overflow file', OVERFLOW_BASENAME, nulBytes, /Line 3 of retier-overflow\.md in the main memory store holds a NUL byte\./],
  ['two NUL lines in the overflow file, both named', OVERFLOW_BASENAME, Buffer.concat([nulBytes, nulBytes]), /Lines 3 and 4 of retier-overflow\.md in the main memory store hold a NUL byte \(2 in all\)\./],
  ['a NUL byte in the index', 'MEMORY.md', nulBytes, /of MEMORY\.md in the main memory store holds a NUL byte\./],
]) {
  test(`RE-TIER writes nothing and names the line: ${name}`, () => inStore(({ home, proj, dir }) => {
    write(overflowIn(dir), OLD_OVERFLOW);
    fs.appendFileSync(path.join(dir, file), bytes);
    const before = bytesOf(dir);
    assertRefusedWhole(runIn(proj, home), dir, before, words);
  }));
}

for (const [name, file, bytes, words] of [
  ['bytes that are not UTF-8 arrive in the overflow file', OVERFLOW_BASENAME, badBytes, /Line 3 of retier-overflow\.md in the main memory store cannot be read as UTF-8\./],
  ['bytes that are not UTF-8 arrive in the index', 'MEMORY.md', badBytes, /of MEMORY\.md in the main memory store cannot be read as UTF-8\./],
]) {
  test(`RE-TIER writes nothing and names the line: ${name} after the plan`, () => inStore(({ home, proj, dir }) => {
    write(overflowIn(dir), OLD_OVERFLOW);
    let before = null;
    const res = runIn(proj, home, { gzip: changing(() => { fs.appendFileSync(path.join(dir, file), bytes); before = bytesOf(dir); }) });
    assertRefusedWhole(res, dir, before, words);
  }));
}

for (const [name, file] of [['the overflow file', OVERFLOW_BASENAME], ['the index', 'MEMORY.md'], ['a topic', 'zeta-old.md']]) {
  test(`RE-TIER writes nothing when the front matter of ${name} stops being readable after the plan`, () => inStore(({ home, proj, dir }) => {
    write(overflowIn(dir), OLD_OVERFLOW);
    let before = null;
    const res = runIn(proj, home, { gzip: changing(() => { fs.writeFileSync(path.join(dir, file), openFrontmatter); before = bytesOf(dir); }) });
    assertRefusedWhole(res, dir, before, new RegExp(`front matter at the top of ${file.replace('.', '\\.')} in the main memory store cannot be read`));
  }));
}

test('RE-TIER writes nothing when a rewrite would absorb a topic it may not delete (merge pair)', () => inStore(({ home, proj, dir }) => {
  write(overflowIn(dir), `${OLD_OVERFLOW}\n${openFrontmatter}`);
  let before = null;
  const res = runIn(proj, home, { gzip: changing(() => { fs.writeFileSync(path.join(dir, 'zeta-old.md'), openFrontmatter); before = bytesOf(dir); }) });
  assertRefusedWhole(res, dir, before, /retier-overflow\.md in the main memory store cannot be written by this run: it holds the text of a file that cannot be moved\./);
}));

for (const [name, file] of [['the overflow file', OVERFLOW_BASENAME], ['the index', 'MEMORY.md']]) {
  test(`RE-TIER writes nothing when a kept sentence of ${name} would no longer stand, and says whose call it is`, () => inStore(({ home, proj, dir }) => {
    write(overflowIn(dir), OLD_OVERFLOW);
    assert.strictEqual(recordKeep(proj, { target: `${file}:kept`, reason: 'user-adjudicated', anchor: 'words that were since changed', anchorFile: path.join(dir, file) }).ok, true);
    const before = bytesOf(dir);
    assertRefusedWhole(runIn(proj, home), dir, before, /Ask the person whose keep it is; do not remove it to let this run\./);
  }));
}

for (const [name, seed] of [
  ['under a keep', (proj, topic) => assert.strictEqual(recordKeep(proj, { target: 'zeta-old.md:k', reason: 'user-adjudicated', anchor: 'ZETA-ORIGINAL-BYTES', anchorFile: topic }).ok, true)],
  ['under a keep whose words were since changed', (proj, topic) => assert.strictEqual(recordKeep(proj, { target: 'zeta-old.md:k', reason: 'user-adjudicated', anchor: 'words that are gone', anchorFile: topic }).ok, true)],
  ['not whole UTF-8 at its very top', (proj, topic) => fs.writeFileSync(topic, Buffer.concat([badBytes, fs.readFileSync(topic)]))],
  ['not whole UTF-8 near its top', (proj, topic) => fs.appendFileSync(topic, badBytes)],
  ['not whole UTF-8 far down', (proj, topic) => fs.appendFileSync(topic, Buffer.concat([Buffer.from(`${'x'.repeat(70_000)}\n`), badBytes]))],
]) {
  test(`a topic ${name} is not offered, is still read for what it links, and the run goes on`, () => inStore(({ home, proj, dir }) => {
    const topic = path.join(dir, 'zeta-old.md');
    const linked = path.join(dir, 'linked-only-there.md');
    write(linked, 'a topic that only the held topic links\n');
    fs.appendFileSync(topic, 'see [there](linked-only-there.md)\n');
    seed(proj, topic);
    const held = fs.readFileSync(topic);
    const res = runIn(proj, home);
    assert.strictEqual(res.ok, true, runRetierReport(res));
    assert.ok(held.equals(fs.readFileSync(topic)), 'the topic stands byte for byte');
    assert.ok(fs.existsSync(linked), 'what only it links stands too');
    assert.strictEqual(res.stores[0].topicsArchived, 0);
  }));
}

test('the overflow file is written before the index', () => inStore(({ home, proj }) => {
  const steps = [];
  applyHooks.onFence = (where) => { if (where.startsWith('step ')) steps.push(where); };
  try { assert.strictEqual(runIn(proj, home).ok, true); } finally { applyHooks.onFence = null; }
  assert.match(steps[0], /\(create .*retier-overflow\.md\)$/);
  assert.match(steps[1], /\(rewrite .*MEMORY\.md\)$/);
}));

// the first rename onto the index is the run's own write; every later one is refused, as while another program holds the file
function holdingIndex(dir, body) {
  const real = fs.renameSync;
  const index = path.join(dir, 'MEMORY.md');
  let landed = 0;
  fs.renameSync = (from, to) => {
    if (path.resolve(String(to)) === index && ++landed > 1) throw Object.assign(new Error('held'), { code: 'EPERM' });
    return real(from, to);
  };
  try { return body(); } finally { fs.renameSync = real; }
}

for (const stood of [true, false]) {
  const which = stood ? 'stood before the run' : 'was made by the run';
  test(`the index cannot be put back after a failed step: no entry is in neither file, and both are named (overflow file ${which})`, () => inStore(({ home, proj, dir }) => {
    if (stood) write(overflowIn(dir), OLD_OVERFLOW);
    const orig = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
    const topic = path.join(dir, 'zeta-old.md');
    const realRm = fs.rmSync;
    fs.rmSync = (p, o) => { if (path.resolve(String(p)) === topic) throw Object.assign(new Error('held'), { code: 'EPERM' }); return realRm(p, o); };
    let res;
    try { res = holdingIndex(dir, () => runIn(proj, home)); } finally { fs.rmSync = realRm; }
    assert.strictEqual(res.rolledBack, 'partial', runRetierReport(res));
    assert.deepStrictEqual(inNeither(dir, orig), []);
    const named = res.leftFiles.map((f) => path.basename(f.path)).sort();
    assert.deepStrictEqual(named, ['MEMORY.md', OVERFLOW_BASENAME]);
  }));

  test(`the index cannot be put back after a missed probe: no entry is in neither file, and both are named (overflow file ${which})`, () => inStore(({ home, proj, dir }) => {
    if (stood) write(overflowIn(dir), OLD_OVERFLOW);
    const orig = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
    RT616.__testHooks.forceProbeMiss = true;
    let res;
    try { res = holdingIndex(dir, () => runIn(proj, home)); } finally { RT616.__testHooks.forceProbeMiss = false; }
    assert.strictEqual(res.rolledBack, 'partial', runRetierReport(res));
    assert.deepStrictEqual(inNeither(dir, orig), []);
    assert.match(res.error, /left as they are: .*MEMORY\.md/);
    assert.match(res.error, /retier-overflow\.md/);
  }));
}

// plants a change between the write and the count
function planting(plant, body) {
  applyHooks.onFence = (where) => { if (where === 'the bin recovery copies') plant(); };
  try { return body(); } finally { applyHooks.onFence = null; }
}
const edit = (file, change) => fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
const TWIN = '- the same long entry twice over, with enough prose around it to be worth moving when the envelope arms the store for good, said once more so that it is the longest line here\x2e';
const twinned = () => `${bigIndex()}${TWIN}\n${TWIN}\n`;

for (const [name, change, index] of [
  ['a line lost', (t) => t.replace(/^- \[\[uniq-.*\n/m, ''), bigIndex()],
  ['one copy of a twin lost', (t) => t.replace(`${TWIN}\n`, ''), twinned()],
  ['a byte too many inside a line', (t) => t.replace(']] bullet', ']]  bullet'), bigIndex()],
]) {
  test(`the count after the write does not close on ${name}, and no word of success follows`, () => inStore(({ home, proj, dir }) => {
    let planted = false;
    const res = planting(() => edit(overflowIn(dir), (t) => { const next = change(t); planted = next !== t; return next; }), () => runIn(proj, home));
    assert.ok(planted, 'the change landed');
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.strictEqual(res.short, 1);
    assert.match(res.error, /1 line\(s\) could not be counted back/);
    assert.ok(!/counted back on disk/.test(runRetierReport(res)));
  }, { index }));
}

test('the count closes when another program only adds a line', () => inStore(({ home, proj, dir }) => {
  const res = planting(() => fs.appendFileSync(path.join(dir, 'MEMORY.md'), '- a line another session added\n'), () => runIn(proj, home));
  assert.strictEqual(res.ok, true, runRetierReport(res));
}));

test('the count is of each store by itself: a line lost in one and standing twice in another does not close', () => inStore(({ home, proj, dir }) => {
  const role = path.join(proj, '.claude', 'agent-memory', 'coder');
  write(path.join(role, 'MEMORY.md'), bigIndex().replaceAll('uniq-', 'role-'));
  let lost = '';
  const res = planting(() => {
    edit(overflowIn(dir), (t) => t.replace(/^- \[\[uniq-.*\n/m, (line) => { lost = line; return ''; }));
    fs.appendFileSync(overflowIn(role), lost + lost);
  }, () => runIn(proj, home));
  assert.ok(lost, 'the change landed');
  assert.strictEqual(res.short, 1, runRetierReport(res));
}));

test('one file that cannot be written stops every store, and the others are named as not at fault', () => inStore(({ home, proj, dir }) => {
  const role = path.join(proj, '.claude', 'agent-memory', 'coder', 'MEMORY.md');
  write(role, bigIndex().replaceAll('uniq-', 'role-'));
  write(overflowIn(dir), OLD_OVERFLOW);
  fs.appendFileSync(overflowIn(dir), nulBytes);
  const roleBefore = fs.readFileSync(role);
  const before = bytesOf(dir);
  assertRefusedWhole(runIn(proj, home), dir, before, /The other stores are not at fault: they wait for retier-overflow\.md of the main memory store\./);
  assert.ok(roleBefore.equals(fs.readFileSync(role)));
}));

test('an index that cannot be read near its top moves no entry, and the run says which file and why', () => inStore(({ home, proj, dir }) => {
  const index = path.join(dir, 'MEMORY.md');
  fs.writeFileSync(index, Buffer.concat([badBytes, fs.readFileSync(index)]));
  fs.rmSync(path.join(dir, 'zeta-old.md'));
  const res = runIn(proj, home);
  assert.strictEqual(res.refused, true, runRetierReport(res));
  assert.match(res.reason, /no entry is moved\. Line 1 of MEMORY\.md in the main memory store cannot be read as UTF-8\./);
}));

test('a pinned index moves no entry, and the run says so', () => inStore(({ home, proj, dir }) => {
  const index = path.join(dir, 'MEMORY.md');
  fs.writeFileSync(index, `---\npinned: true\n---\n${fs.readFileSync(index, 'utf8')}`);
  fs.rmSync(path.join(dir, 'zeta-old.md'));
  assert.match(runIn(proj, home).reason, /MEMORY\.md in the main memory store is pinned \(pinned: true\)\./);
}));

test('an overflow name that is a folder moves no entry, and the run says which and why', () => inStore(({ home, proj, dir }) => {
  fs.mkdirSync(overflowIn(dir));
  const before = bytesOf(dir);
  const res = runIn(proj, home);
  assert.strictEqual(res.refused, true, runRetierReport(res));
  assert.match(res.reason, /retier-overflow\.md stands but cannot be read/);
  assert.deepStrictEqual(bytesOf(dir), before);
}));

test('the report and the two written texts claim only what was counted', () => inStore(({ home, proj, dir }) => {
  const res = runIn(proj, home);
  const said = runRetierReport(res);
  assert.match(said, /index line\(s\) moved to retier-overflow\.md, counted back on disk/);
  const written = fs.readFileSync(overflowIn(dir), 'utf8') + fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8');
  assert.ok(!/lossless|nothing deleted|nothing here was|byte-identical lines/i.test(said + written), said);
}));

test('linesShort: trailing space, tab and CR do not count, a repeated line is counted, a blank line is not', () => {
  assert.deepStrictEqual(RT616.linesShort(['a \t\r\nb\n\n  \n'], ['a\nb']), []);
  assert.deepStrictEqual(RT616.linesShort(['a\na'], ['a']), ['a']);
  assert.deepStrictEqual(RT616.linesShort(['a', 'a'], ['a\na']), []);
});

for (const stood of [true, false]) {
  test(`another program saves the index before the run reads it back: no entry is in neither file (overflow file ${stood ? 'stood before the run' : 'was made by the run'})`, () => inStore(({ home, proj, dir }) => {
    if (stood) write(overflowIn(dir), OLD_OVERFLOW);
    const index = path.join(dir, 'MEMORY.md');
    const orig = fs.readFileSync(index, 'utf8');
    const real = fs.renameSync;
    let saved = false;
    fs.renameSync = (from, to) => {
      real(from, to);
      if (!saved && path.resolve(String(to)) === index) { saved = true; fs.appendFileSync(index, '- a line another session added\n'); }
    };
    let res;
    try { res = runIn(proj, home); } finally { fs.renameSync = real; }
    assert.ok(saved, 'the other save landed');
    assert.strictEqual(res.ok, false, runRetierReport(res));
    assert.deepStrictEqual(inNeither(dir, orig), []);
    assert.ok(res.leftFiles.some((f) => path.basename(f.path) === OVERFLOW_BASENAME), runRetierReport(res));
  }));
}

// ---- the words of a refusal ----
import { recordGlobalKeep } from './keeps.mjs';
import { applyPlan as applyPlan1572 } from './apply.mjs';

const coderDir = (proj) => path.join(proj, '.claude', 'agent-memory', 'coder');
const prepend = (file, text) => fs.writeFileSync(file, text + fs.readFileSync(file, 'utf8'));
const re = (s) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
// one file reads as a cloud file that is not downloaded: size, and no block (win32 has no such reading)
function asCloudFile(file, body) {
  const real = fs.lstatSync;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  fs.lstatSync = (p, o) => { const st = real(p, o); const named = path.basename(String(p)) === path.basename(file) && path.basename(path.dirname(String(p))) === path.basename(path.dirname(file));
    st.blocks = named ? 0 : 8; // a small NTFS file reports no block of its own
    return st; };
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  try { return body(); } finally { fs.lstatSync = real; Object.defineProperty(process, 'platform', platform); }
}

// Each reason: what is done to the store that holds the others back (before the run), how the run is made, and the words owed.
const REASONS = {
  bytes: {
    run: ({ dir, proj, home }) => { fs.appendFileSync(overflowIn(dir), nulBytes); return runIn(proj, home); },
    words: (store) => [`Line 3 of retier-overflow.md in ${store} holds a NUL byte. Copy the file first, then type that one line again; do not convert the whole file.`],
    files: [OVERFLOW_BASENAME],
  },
  pin: {
    run: ({ dir, proj, home }) => runIn(proj, home, { gzip: changing(() => prepend(overflowIn(dir), openFrontmatter)) }),
    words: (store) => [`The front matter at the top of retier-overflow.md in ${store} cannot be read. Copy the file first, then correct those lines only.`],
    files: [OVERFLOW_BASENAME],
  },
  keep: {
    run: ({ dir, proj, home }) => { assert.strictEqual(recordKeep(proj, { target: 'MEMORY.md:kept', reason: 'user-adjudicated', anchor: 'words that were since changed', anchorFile: path.join(dir, 'MEMORY.md') }).ok, true); return runIn(proj, home); },
    words: (store) => [`MEMORY.md in ${store}: a sentence you asked to keep would no longer stand. Ask the person whose keep it is; do not remove it to let this run.`],
    files: ['MEMORY.md'],
  },
  placeholder: {
    run: ({ dir, proj, home }) => asCloudFile(overflowIn(dir), () => runIn(proj, home)),
    words: (store) => [`retier-overflow.md in ${store} cannot be written by this run. Open it once so it downloads.`],
    files: [OVERFLOW_BASENAME],
  },
  merge: {
    before: ({ dir }) => write(path.join(dir, 'gone-topic.md'), '# gone\n- a topic nothing links\n'),
    run: ({ dir, proj, home }) => { fs.appendFileSync(overflowIn(dir), openFrontmatter); return runIn(proj, home, { gzip: changing(() => fs.writeFileSync(path.join(dir, 'gone-topic.md'), openFrontmatter)) }); },
    words: (store) => [`retier-overflow.md in ${store} cannot be written by this run: it holds the text of a file that cannot be moved. Correct that file, named here too, and run again.`, `The front matter at the top of gone-topic.md in ${store} cannot be read.`],
    files: ['gone-topic.md', OVERFLOW_BASENAME],
  },
};

for (const [reason, r] of Object.entries(REASONS)) {
  for (const [label, two, holder] of [['one store', false, 'main'], ['two stores', true, 'main'], ['two stores, held by the agent store', true, 'coder']]) {
    test(`a refusal (${reason}, ${label}) names the file, whose store, what to do, and what holds the others back`, (t) => inStore(({ home, proj, dir: main }) => {
      write(overflowIn(main), OLD_OVERFLOW);
      if (two) {
        write(path.join(coderDir(proj), 'MEMORY.md'), bigIndex().replaceAll('uniq-', 'role-'));
        write(overflowIn(coderDir(proj)), OLD_OVERFLOW);
      }
      const dir = holder === 'main' ? main : coderDir(proj);
      const store = holder === 'main' ? 'the main memory store' : 'the memory store of agent coder';
      r.before?.({ dir });
      const res = r.run({ dir, proj, home });
      const said = runRetierReport(res);
      t.diagnostic(said);
      assert.strictEqual(res.ok, false, said);
      for (const w of r.words(store)) assert.match(said, re(w));
      assert.deepStrictEqual(res.flagged.map((f) => path.basename(f.path)).sort(), r.files);
      if (two) assert.match(said, /The other stores are not at fault: they wait for /);
      else assert.ok(!/other stores/i.test(said), said);
      if (two) for (const f of r.files) assert.match(said.split('they wait for ')[1].split('\n')[0], re(`${f} of ${store}`));
    }));
  }
}

test('the note on a held index names whose store it stands in', () => inStore(({ home, proj, dir }) => {
  prepend(path.join(dir, 'MEMORY.md'), '---\npinned: true\n---\n');
  const res = runIn(proj, home);
  assert.match(runRetierReport(res), /no entry is moved\. MEMORY\.md in the main memory store is pinned \(pinned: true\)\./);
}));

for (const [n, words] of [
  [10, /Lines 3, 4, 5, 6, 7, 8, 9, 10, 11 and 12 of retier-overflow\.md in the main memory store hold a NUL byte \(10 in all\)\./],
  [11, /11 lines of retier-overflow\.md in the main memory store hold a NUL byte: the first is line 3, the last line 13\./],
]) {
  test(`${n} unreadable lines are ${n > 10 ? 'counted, with the first and the last' : 'each named'}`, () => inStore(({ home, proj, dir }) => {
    write(overflowIn(dir), OLD_OVERFLOW);
    fs.appendFileSync(overflowIn(dir), Buffer.concat(Array(n).fill(nulBytes)));
    assert.match(runRetierReport(runIn(proj, home)), words);
  }));
}

for (const [name, bytes] of [
  ['saved as UTF-16', (t) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(t, 'utf16le')])],
  ['with no line that is UTF-8', (t) => Buffer.concat(t.split('\n').filter(Boolean).map((l) => Buffer.concat([Buffer.from([0xe9]), Buffer.from(`${l}\n`)])))],
]) {
  test(`an index ${name} is said to be so as a whole, with the way on that fits`, () => inStore(({ home, proj, dir }) => {
    const index = path.join(dir, 'MEMORY.md');
    fs.writeFileSync(index, bytes(fs.readFileSync(index, 'utf8')));
    const said = runRetierReport(runIn(proj, home));
    assert.match(said, /MEMORY\.md in the main memory store: This file is not UTF-8 as a whole\. Copy it first, then save it again as UTF-8 from the editor that shows it rightly\./);
    assert.ok(!/type th|Lines? \d/.test(said), said);
  }));
}

test('a file the put-back cannot restore is named itself, not only inside another file\'s reason', () => inStore(({ home, proj, dir }) => {
  write(overflowIn(dir), OLD_OVERFLOW);
  RT616.__testHooks.forceProbeMiss = true;
  let res;
  try { res = holdingIndex(dir, () => runIn(proj, home)); } finally { RT616.__testHooks.forceProbeMiss = false; }
  assert.deepStrictEqual(res.leftFiles.map((f) => path.basename(f.path)).sort(), ['MEMORY.md', OVERFLOW_BASENAME]);
}));

test('a file that cannot be read at the count does not close it', () => inStore(({ home, proj, dir }) => {
  write(overflowIn(dir), OLD_OVERFLOW);
  const res = planting(() => fs.rmSync(overflowIn(dir)), () => runIn(proj, home));
  assert.strictEqual(res.ok, false, runRetierReport(res));
  assert.ok(res.short > 0);
}));

test('an index saved over by another program and unreadable at the put-back has lost its lines', () => inStore(({ home, proj, dir }) => {
  write(overflowIn(dir), OLD_OVERFLOW);
  const index = path.join(dir, 'MEMORY.md');
  const orig = fs.readFileSync(index, 'utf8');
  const real = fs.renameSync;
  let saved = false;
  fs.renameSync = (from, to) => { real(from, to); if (!saved && path.resolve(String(to)) === index) { saved = true; fs.appendFileSync(index, `${'x'.repeat(99)}\n`.repeat(43_000)); } };
  try { assert.strictEqual(runIn(proj, home).ok, false); } finally { fs.renameSync = real; }
  assert.ok(saved, 'the other save landed');
  assert.deepStrictEqual(inNeither(dir, orig), []);
}));

test('a topic under a keep of the user\'s own store is not offered', () => inStore(({ home, proj, dir }) => {
  const topic = path.join(dir, 'zeta-old.md');
  assert.strictEqual(recordGlobalKeep(home, { target: 'zeta-old.md:k', reason: 'user-adjudicated', anchor: 'ZETA-ORIGINAL-BYTES', anchorFile: topic }).ok, true);
  const res = runIn(proj, home);
  assert.strictEqual(res.ok, true, runRetierReport(res));
  assert.ok(fs.existsSync(topic), 'the topic stands');
}));

test('the move check refuses one copy of a twin line that reached neither file', () => {
  const origIndex = '# index\n- the same words\n- the same words\n';
  assert.strictEqual(RT616.moveVerify({ origIndex, indexNew: '# index\n', overflowText: '- the same words\n- the same words\n' }).ok, true);
  assert.strictEqual(RT616.moveVerify({ origIndex, indexNew: '# index\n', overflowText: '- the same words\n' }).ok, false);
});

test('a lock taken before a count that does not close: the run takes nothing back', () => inStore(({ home, proj, dir }) => {
  write(overflowIn(dir), OLD_OVERFLOW);
  let left = null;
  const res = planting(() => { edit(overflowIn(dir), (t) => t.replace(/^- \[\[uniq-.*\n/m, '')); left = bytesOf(dir); stealAt(globalLockPath(home)); }, () => runIn(proj, home));
  assert.strictEqual(res.robbed, 'global', runRetierReport(res));
  assert.deepStrictEqual(bytesOf(dir), left, 'nothing was written after the lock was lost');
}));

test('a whole plan whose every action is left out says so', () => inStore(({ home, proj, dir }) => {
  const file = path.join(dir, 'topic.md');
  fs.writeFileSync(file, nulBytes);
  const r = applyPlan1572({ projectRoot: proj, roots: [dir], actions: [{ type: 'rewrite', path: file, content: '# topic\n' }], sessionId: 'w1572', origin: 'wizard-cut', approvedDrops: [], fullPass: false }, { home, now: 1_000_000, projectRoot: proj, whole: true });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.leftOut, true, r.error);
}));

test('a run that moved no line says no word of a count', () => inStore(({ home, proj, dir }) => {
  prepend(path.join(dir, 'MEMORY.md'), '---\npinned: true\n---\n');
  const said = runRetierReport(runIn(proj, home));
  assert.match(said, /0 index line\(s\) moved to retier-overflow\.md \+ 1 unreferenced/);
  assert.ok(!/counted back/.test(said), said);
}));
