// Hermetic tests for estate-archive.mjs — the ULTRA estate tier (blueprint
// §19 P2 partial: compress + index + search + restore). Every test runs
// against a sandboxed HOME + project; the real ~/.claude is NEVER touched
// (the commission's hard boundary — the dir SHAPE is simulated, the one
// real-world check was the read-only `claude project --help` purge probe,
// documented in estate-archive.mjs's header).
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  resolveEstateCfg, resolveArchiveDir, chJournalGuard, listSessions,
  classifySessions, buildIndexRow, archiveSession, estateUltraScan,
  ultraBillLine, runEstate, runEstateReport, searchIndex, searchLines,
  restoreSession, ESTATE_INDEX_NAME, appendIndexRow, collectTombstones,
  readEstateKeyResolvedState, writeEstateKeyResolvedState,
} from './estate-archive.mjs';
import { ccProjectSlug } from './class-b.mjs';
import { acquireLock, globalLockPath, LOCK_STALE_MS } from './apply.mjs';
import { recordKeep } from './keeps.mjs';
import { CONFIG_SCHEMA, clampedRead, validateConfig } from './config-schema.mjs';

delete process.env.CLAUDE_CONFIG_DIR;

const DAY_MS = 86400000;
const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function sandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwea-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwea-proj-')));
  return { home, proj };
}
function clean(...dirs) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}
function write(p, content = 'x') {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}
function slugDirFor(home, proj) {
  return path.join(home, '.claude', 'projects', ccProjectSlug(proj));
}
function ageFile(p, ageDays, now = Date.now()) {
  const t = new Date(now - ageDays * DAY_MS);
  fs.utimesSync(p, t, t);
}
// A minimal CC-shaped transcript: timestamps + user/assistant turns.
function transcript(lines) {
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}
function fixtureTranscript() {
  return transcript([
    { type: 'user', timestamp: '2026-05-01T10:00:00Z', message: { role: 'user', content: 'Fix the Modloader wash pipeline in CoalWash please' }, cwd: 'x' },
    { type: 'assistant', timestamp: '2026-05-01T10:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Working on Modloader now. CoalWash gate holds.' }] } },
    { type: 'progress', timestamp: '2026-05-01T10:02:00Z' },
    { type: 'assistant', timestamp: '2026-05-01T10:03:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Modloader done.' }] } },
  ]);
}
// Seed one aged session (jsonl + meta sibling + tool-results overflow).
function seedSession(home, proj, id, ageDays, { content } = {}) {
  const slugDir = slugDirFor(home, proj);
  const jsonl = path.join(slugDir, `${id}.jsonl`);
  write(jsonl, content ?? fixtureTranscript());
  const meta = path.join(slugDir, `${id}.meta.json`);
  write(meta, '{"m":1}');
  const tool = path.join(slugDir, id, 'tool-results', 'r1.txt');
  write(tool, 'tool-output-'.repeat(10));
  for (const p of [jsonl, meta, tool]) ageFile(p, ageDays);
  return { jsonl, meta, tool };
}
function estateCfg(over = {}) {
  return { compressAfterDays: 14, purgeAfterDays: 180, deleteCold: false, archiveDir: '', indexEnabled: true, ...over };
}
// EXACTLY the key set CoalHearth's production writer persists (CoalHearth
// lib/state-snapshot.js buildStateSnapshot): status + checklist +
// modifiedFiles + inFlightAgents + activePlan — NO sessionId, ever. Nothing
// is imported from CH (hermetic); the shape is replicated so the fixture can
// never re-collude with a guard keyed on a field the sibling does not write
// (the MED-1 fixture-collusion lesson).
function chJournal(over = {}) {
  return JSON.stringify({
    status: 'in_progress',
    checklist: [{ step: 'wire the fix', done: false }],
    modifiedFiles: ['lib/thing.js'],
    inFlightAgents: [],
    activePlan: { goal: 'fix the thing', nextSteps: ['test it'], constraints: [] },
    ...over,
  });
}

// ---------------------------------------------------------------------------
// config: schema clamp + ordering guard + archive dir resolution
// ---------------------------------------------------------------------------

test('config: estate clamps per sub-key — partial object fills defaults, an invalid sub-key degrades alone, unknown sub-key is a validate error', () => {
  const spec = CONFIG_SCHEMA.find((s) => s.key === 'estate');
  assert.ok(spec, 'estate key present in the schema');
  assert.deepStrictEqual(clampedRead({}, 'estate'), spec.def, 'absent -> full defaults');
  assert.deepStrictEqual(
    clampedRead({ estate: { compressAfterDays: 7 } }, 'estate'),
    { ...spec.def, compressAfterDays: 7 },
    'partial object keeps the rest at defaults',
  );
  const clamped = clampedRead({ estate: { purgeAfterDays: -5, deleteCold: 'yes' } }, 'estate');
  assert.strictEqual(clamped.purgeAfterDays, 180, 'out-of-range int -> its own default');
  assert.strictEqual(clamped.deleteCold, false, 'wrong-typed bool -> its own default');
  assert.ok(validateConfig({ estate: { nope: 1 } }).some((e) => e.includes("unknown sub-key 'nope'")), 'unknown sub-key reported');
  assert.strictEqual(validateConfig({ estate: { compressAfterDays: 30 } }).length, 0, 'partial estate object is valid');
});

test('config: resolveEstateCfg ordering guard — an inverted purge<compress clamps purge UP (empty WARM band = less mutation, the safe direction); 0 stays never', () => {
  assert.strictEqual(resolveEstateCfg(estateCfg({ compressAfterDays: 100, purgeAfterDays: 50 })).purgeAfterDays, 100);
  assert.strictEqual(resolveEstateCfg(estateCfg({ purgeAfterDays: 0 })).purgeAfterDays, 0, '0 = never-COLD survives the guard');
});

test('config: resolveArchiveDir — "" and a RELATIVE dir both fall back to ~/.claude/coal/coalwash/estate-archive; an absolute dir is honored', () => {
  const { home, proj } = sandbox();
  try {
    const def = path.join(home, '.claude', 'coal', 'coalwash', 'estate-archive');
    assert.strictEqual(resolveArchiveDir(estateCfg(), home), def);
    assert.strictEqual(resolveArchiveDir(estateCfg({ archiveDir: 'rel/dir' }), home), def, 'relative -> default (fail-safe)');
    const abs = path.join(home, 'elsewhere');
    assert.strictEqual(resolveArchiveDir(estateCfg({ archiveDir: abs }), home), path.resolve(abs));
  } finally { clean(home, proj); }
});

// grad9 R8-F7: resolveArchiveDir used a bare path.resolve() -- lexical only,
// so a symlinked archiveDir (or symlinked ancestor) let the human-facing
// consent bill name one location while archiveSession's own physical
// write-containment resolved another. RED-FIRST at source: swap
// estate-archive.mjs to HEAD (pre-fix), this test must fail (the lexical
// link path returned, not the real target).
test('RED-FIRST/R8-F7: resolveArchiveDir resolves a symlinked archiveDir to its REAL target, not the lexical link path', (t) => {
  const { home, proj } = sandbox();
  try {
    const realTarget = path.join(home, 'real-archive-target');
    fs.mkdirSync(realTarget, { recursive: true });
    const link = path.join(home, 'archive-link');
    try {
      fs.symlinkSync(realTarget, link, 'junction');
    } catch {
      t.skip('this box cannot create a directory symlink/junction — capability absent');
      return;
    }
    const resolved = resolveArchiveDir(estateCfg({ archiveDir: link }), home);
    const trueReal = fs.realpathSync.native(realTarget);
    assert.strictEqual(resolved, trueReal, 'must be the REAL target, not the symlink\'s own lexical path');
    assert.notStrictEqual(resolved, path.resolve(link), 'the pre-fix lexical answer must NOT be what we return');
  } finally { clean(home, proj); }
});

test('RED-FIRST/R8-F7 control: an ordinary (non-symlinked) absolute archiveDir with no existing ancestor still resolves exactly as before (no over-refusal)', () => {
  const { home, proj } = sandbox();
  try {
    const abs = path.join(home, 'brand-new', 'nested', 'archive');
    const resolved = resolveArchiveDir(estateCfg({ archiveDir: abs }), home);
    assert.strictEqual(resolved, path.resolve(abs), 'an ordinary path with no symlinks resolves identically to the old path.resolve() behavior');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// band classification
// ---------------------------------------------------------------------------

test('bands: mtime classifies active/warm/cold; the current session is ACTIVE regardless of age', () => {
  const { home, proj } = sandbox();
  try {
    seedSession(home, proj, 'sess-fresh', 1);
    seedSession(home, proj, 'sess-warm', 30);
    seedSession(home, proj, 'sess-cold', 200);
    seedSession(home, proj, 'sess-current', 40); // old, but IS the caller's session

    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg(), currentSessionId: 'sess-current' });
    const band = Object.fromEntries(c.sessions.map((s) => [s.id, s.band]));
    assert.strictEqual(band['sess-fresh'], 'active', 'younger than compressAfterDays');
    assert.strictEqual(band['sess-warm'], 'warm');
    assert.strictEqual(band['sess-cold'], 'cold');
    assert.strictEqual(band['sess-current'], 'active', 'current-session guard is absolute');
  } finally { clean(home, proj); }
});

// --- board #55: the roster-sid hard-skip -----------------------------------

test('board #55: a session whose sid appears in the roster is hard-skipped regardless of age — a live seat, and WARM archiving is destructive to its accumulated experience (the 2026-08-05 NO-HANDOFF LAW)', () => {
  const { home, proj } = sandbox();
  try {
    const liveSid = '5ef08fe4-4065-4d48-a93c-d693a4132ec5';
    seedSession(home, proj, liveSid, 500); // older than purgeAfterDays(180) — would otherwise be COLD
    seedSession(home, proj, 'ordinary-sess', 500); // an equally-old sibling with no roster mention
    write(path.join(proj, '.claude', 'agent-roster.md'), `| CoalWash | coder | \`${liveSid}\` | sonnet · high | resident |\n`);
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    const band = Object.fromEntries(c.sessions.map((s) => [s.id, s.band]));
    assert.strictEqual(band[liveSid], 'active', 'roster-listed sid is protected regardless of age');
    assert.strictEqual(band['ordinary-sess'], 'cold', 'a sibling with no roster mention archives normally — the guard is not protect-everything');
    assert.strictEqual(c.roster.unreachable, false);
    assert.strictEqual(c.roster.protectedCount, 1);
  } finally { clean(home, proj); }
});

test('board #55: an unreadable/empty roster file fails toward protecting EVERY session this run — uncertainty fails toward ACTIVE, never compress on doubt', () => {
  const { home, proj } = sandbox();
  try {
    seedSession(home, proj, 'sess-a', 500);
    seedSession(home, proj, 'sess-b', 500);
    write(path.join(proj, '.claude', 'agent-roster.md'), ''); // present but empty — cannot confirm any sid's status
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    assert.strictEqual(c.roster.unreachable, true);
    const band = Object.fromEntries(c.sessions.map((s) => [s.id, s.band]));
    assert.strictEqual(band['sess-a'], 'active');
    assert.strictEqual(band['sess-b'], 'active');
  } finally { clean(home, proj); }
});

test('board #55: no roster file at all is the NORMAL case (no department-head convention adopted) — protects nothing, existing bands unchanged', () => {
  const { home, proj } = sandbox();
  try {
    seedSession(home, proj, 'sess-old', 200);
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    assert.strictEqual(c.roster.unreachable, false);
    assert.strictEqual(c.roster.protectedCount, 0);
    assert.strictEqual(c.sessions.find((s) => s.id === 'sess-old').band, 'cold');
  } finally { clean(home, proj); }
});

// --- board #55 AMENDMENT: the ladder's rung-6 transition marker ------------

test('readEstateKeyResolvedState: no marker written yet -> null (no history), never throws', () => {
  const { home, proj } = sandbox();
  try {
    assert.strictEqual(readEstateKeyResolvedState(home), null);
  } finally { clean(home, proj); }
});

test('writeEstateKeyResolvedState + readEstateKeyResolvedState round-trip both booleans; a corrupt marker degrades to null (no history), never throws', () => {
  const { home, proj } = sandbox();
  try {
    writeEstateKeyResolvedState(true, home);
    assert.strictEqual(readEstateKeyResolvedState(home), true);
    writeEstateKeyResolvedState(false, home);
    assert.strictEqual(readEstateKeyResolvedState(home), false, 'a second write overwrites cleanly, not merges');

    const p = path.join(home, '.claude', 'coal', 'coalwash', 'estate-cleanup-key.json');
    fs.writeFileSync(p, 'not valid json{{{', 'utf8');
    assert.strictEqual(readEstateKeyResolvedState(home), null, 'corrupt marker -> no history, never a thrown error');
  } finally { clean(home, proj); }
});

// --- MED-1: the CoalHearth guard, keyed on what CH ACTUALLY writes ---------

test('MED-1: a REAL-shaped CH in_progress journal (NO sessionId) with a FRESH mtime protects the newest session unit even when every transcript mtime reads old — and does NOT protect-everything', () => {
  const { home, proj } = sandbox();
  try {
    seedSession(home, proj, 'sess-idle', 40);   // live-but-idle: transcript mtime reads old
    seedSession(home, proj, 'sess-older', 100); // a genuinely old sibling — must STILL archive
    write(path.join(proj, '.claude', 'coalhearth', 'session_handoff.json'), chJournal()); // just written = fresh mtime
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    const band = Object.fromEntries(c.sessions.map((s) => [s.id, s.band]));
    assert.strictEqual(band['sess-idle'], 'active', 'fresh in_progress journal protects the NEWEST unit (fail toward protecting)');
    assert.strictEqual(band['sess-older'], 'warm', 'not protect-everything — older units still archive (ULTRA stays functional)');
    const g = chJournalGuard(proj);
    assert.strictEqual(g.inProgress, true);
    assert.strictEqual(g.sessionId, null, 'CH never persists sessionId — the guard must not require it');
  } finally { clean(home, proj); }
});

test('MED-1: a STALE in_progress journal (old mtime — a crashed months-old handoff) blocks nothing; the session archives end-to-end', () => {
  const { home, proj } = sandbox();
  try {
    seedSession(home, proj, 'sess-idle', 40);
    const j = path.join(proj, '.claude', 'coalhearth', 'session_handoff.json');
    write(j, chJournal());
    ageFile(j, 40); // the journal itself is 40 days old — no live claim
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    assert.strictEqual(c.sessions.find((s) => s.id === 'sess-idle').band, 'warm', 'a stale handoff must not freeze estate archiving forever');
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg() });
    assert.strictEqual(res.archived.length, 1, 'archives end-to-end');
  } finally { clean(home, proj); }
});

test('MED-1: a future CH that DOES write sessionId gets id-exact protection regardless of freshness or which unit is newest', () => {
  const { home, proj } = sandbox();
  try {
    seedSession(home, proj, 'sess-named', 40);
    seedSession(home, proj, 'sess-newer', 20);
    const j = path.join(proj, '.claude', 'coalhearth', 'session_handoff.json');
    write(j, chJournal({ sessionId: 'sess-named' }));
    ageFile(j, 40); // even stale: an id-NAMED in_progress handoff shields ITS session's resume material
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    const band = Object.fromEntries(c.sessions.map((s) => [s.id, s.band]));
    assert.strictEqual(band['sess-named'], 'active', 'id match protects the named session');
    assert.strictEqual(band['sess-newer'], 'warm', 'a stale journal grants no newest-unit protection');
  } finally { clean(home, proj); }
});

test('bands: a session unit = jsonl + flat <sid>.* siblings + the <sid>/ dir; an orphan dir with no jsonl is NOT a session; a completed CH journal guards nothing', () => {
  const { home, proj } = sandbox();
  try {
    const slugDir = slugDirFor(home, proj);
    seedSession(home, proj, 'sess-a', 30);
    write(path.join(slugDir, 'orphan-dir', 'subagents', 'x.jsonl'), 'orphan'); // GH #59248 shape
    write(path.join(proj, '.claude', 'coalhearth', 'session_handoff.json'),
      chJournal({ status: 'completed' }));

    const l = listSessions({ projectRoot: proj, home });
    assert.strictEqual(l.sessions.length, 1, 'only the jsonl-anchored unit');
    const rels = l.sessions[0].files.map((f) => f.rel.split(path.sep).join('/')).sort();
    assert.deepStrictEqual(rels, ['sess-a.jsonl', 'sess-a.meta.json', 'sess-a/tool-results/r1.txt']);
    assert.strictEqual(chJournalGuard(proj).inProgress, false, 'completed journal = no guard');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// copy-verify-then-delete
// ---------------------------------------------------------------------------

test('archive success: originals gone, every .gz decompresses byte-exact, index row appended with the dig fields', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-warm', 30);
    const origBytes = fs.readFileSync(files.jsonl);
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg() });

    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.archived.length, 1);
    assert.strictEqual(res.failed.length, 0);
    for (const p of Object.values(files)) assert.ok(!fs.existsSync(p), `original deleted: ${p}`);
    const slug = ccProjectSlug(proj);
    const gz = path.join(res.archiveDir, slug, 'sess-warm.jsonl.gz');
    assert.ok(fs.existsSync(gz), 'archive written under <archiveDir>/<slug>/');
    assert.ok(zlib.gunzipSync(fs.readFileSync(gz)).equals(origBytes), 'archive round-trips byte-exact');

    const rows = fs.readFileSync(path.join(res.archiveDir, ESTATE_INDEX_NAME), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.strictEqual(rows.length, 1);
    const r = rows[0];
    assert.strictEqual(r.sessionId, 'sess-warm');
    assert.strictEqual(r.projectSlug, slug);
    assert.strictEqual(r.startISO, '2026-05-01T10:00:00Z');
    assert.strictEqual(r.endISO, '2026-05-01T10:03:00Z');
    assert.strictEqual(r.msgCount, 3, 'user+assistant turns only (progress line skipped)');
    assert.ok(r.firstUserLine.startsWith('Fix the Modloader'), 'firstUserLine captured');
    assert.ok(r.topEntities.includes('Modloader') && r.topEntities.includes('CoalWash'), 'entities extracted');
    assert.strictEqual(r.bytes, res.archived[0].bytes);
  } finally { clean(home, proj); }
});

test('runBudget (maxSessionsPerRun): the ULTRA loop stops at a completed-unit boundary once the budget is reached — N archived, the rest budget-deferred, receipt names N/M, a SECOND run continues; every archived unit is whole (zero partial), every deferred original is untouched', () => {
  const { home, proj } = sandbox();
  try {
    const ids = ['w1', 'w2', 'w3', 'w4', 'w5'];
    const seeded = Object.fromEntries(ids.map((id) => [id, seedSession(home, proj, id, 30)]));
    const cfg = estateCfg({ runBudget: { maxSessionsPerRun: 2, maxBytesPerRun: 524288000 } });

    // run 1: budget 2 -> exactly 2 archived, 3 deferred, budgetReached
    const r1 = runEstate({ projectRoot: proj, home, estate: cfg });
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.archived.length, 2, 'stopped at 2 (the budget) — never mid-unit');
    assert.strictEqual(r1.budgetDeferred, 3, 'the remaining 3 eligible units are deferred, not touched');
    assert.strictEqual(r1.budgetReached, true);
    assert.match(runEstateReport(r1), /archived 2\/5 eligible/, 'the receipt names N/M honestly');
    // the 2 archived units are WHOLE (originals gone, .gz round-trips); the 3
    // deferred units are byte-untouched (zero partial anywhere).
    const archivedIds = new Set(r1.archived.map((a) => a.id));
    let touched = 0;
    for (const id of ids) {
      const present = fs.existsSync(seeded[id].jsonl);
      if (archivedIds.has(id)) { assert.ok(!present, `archived ${id} original gone`); touched++; }
      else assert.ok(present, `deferred ${id} original untouched`);
    }
    assert.strictEqual(touched, 2, 'exactly the budgeted count was archived');

    // run 2 continues where run 1 stopped (the 3 survivors) -> 2 more archived
    const r2 = runEstate({ projectRoot: proj, home, estate: cfg });
    assert.strictEqual(r2.archived.length, 2, 'the second run picks up the remainder');
    assert.strictEqual(r2.budgetDeferred, 1);
    // run 3 finishes the last one, no budget hit
    const r3 = runEstate({ projectRoot: proj, home, estate: cfg });
    assert.strictEqual(r3.archived.length, 1);
    assert.strictEqual(r3.budgetReached, false, 'the tail run is under budget');
    for (const id of ids) assert.ok(!fs.existsSync(seeded[id].jsonl), `all 5 eventually archived: ${id}`);
  } finally { clean(home, proj); }
});

test('runBudget (maxBytesPerRun): a byte ceiling also stops at a unit boundary — the first eligible unit archives (0 < budget), the rest defer once bytesFreed crosses it', () => {
  const { home, proj } = sandbox();
  try {
    for (const id of ['b1', 'b2', 'b3']) seedSession(home, proj, id, 30);
    // 1-byte budget: before unit 1, bytesFreed 0 < 1 -> archive; after, bytesFreed > 1 -> defer the rest.
    const r = runEstate({ projectRoot: proj, home, estate: estateCfg({ runBudget: { maxSessionsPerRun: 100000, maxBytesPerRun: 1 } }) });
    assert.strictEqual(r.archived.length, 1, 'exactly one unit before the byte budget bites');
    assert.strictEqual(r.budgetDeferred, 2);
    assert.strictEqual(r.budgetReached, true);
  } finally { clean(home, proj); }
});

test('corrupted archive (verify mismatch): originals KEPT, partial .gz removed, failure reported — never a delete on a failed verify', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-warm', 30);
    // Inject a gzip that emits VALID gzip of the WRONG bytes -> byte-compare fails.
    const badGzip = () => zlib.gzipSync(Buffer.from('tampered'));
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg(), gzip: badGzip });

    assert.strictEqual(res.archived.length, 0);
    assert.strictEqual(res.failed.length, 1);
    assert.ok(res.failed[0].reason.includes('verify mismatch'));
    for (const p of Object.values(files)) assert.ok(fs.existsSync(p), `original kept: ${p}`);
    const slugDir = path.join(res.archiveDir, ccProjectSlug(proj));
    const leftovers = fs.existsSync(slugDir)
      ? fs.readdirSync(slugDir, { recursive: true }).filter((n) => String(n).endsWith('.gz')) : [];
    assert.deepStrictEqual(leftovers, [], 'partial archive cleaned up');
    assert.ok(!fs.existsSync(path.join(res.archiveDir, ESTATE_INDEX_NAME)), 'no index row for a failed session');
  } finally { clean(home, proj); }
});

test('mid-run interrupt (gzip throws on the 2nd file): every original intact — deletes are the LAST step per session', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-warm', 30);
    let calls = 0;
    const dyingGzip = (buf) => { if (++calls === 2) throw new Error('interrupted'); return zlib.gzipSync(buf); };
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg(), gzip: dyingGzip });

    assert.strictEqual(res.archived.length, 0);
    assert.strictEqual(res.failed.length, 1);
    for (const p of Object.values(files)) assert.ok(fs.existsSync(p), `original intact: ${p}`);
  } finally { clean(home, proj); }
});

test('external-writer guard: an original that changes between listing and delete aborts the session (originals kept)', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-warm', 30);
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    const sess = c.sessions.find((s) => s.id === 'sess-warm');
    // Simulate a live writer landing AFTER the listing snapshot.
    fs.appendFileSync(files.jsonl, JSON.stringify({ type: 'user', message: { content: 'late write' } }) + '\n');
    const r = archiveSession(sess, { slug: c.slug, archiveDir: path.join(home, 'arch'), gzip: zlib.gzipSync });
    assert.strictEqual(r.ok, false);
    assert.ok(r.reason.includes('changed during run'));
    assert.ok(fs.existsSync(files.jsonl), 'original kept');
  } finally { clean(home, proj); }
});

test('H4 durability: archiveSession fsyncs every .gz (writeDurable) BEFORE deleting the sole-copy originals', () => {
  const { home, proj } = sandbox();
  const realFsync = fs.fsyncSync;
  let fsyncCount = 0;
  fs.fsyncSync = (...a) => { fsyncCount++; return realFsync.apply(fs, a); };
  try {
    const files = seedSession(home, proj, 'sess-warm', 30);
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    const sess = c.sessions.find((s) => s.id === 'sess-warm');
    const archiveDir = path.join(home, 'arch');
    const r = archiveSession(sess, { slug: c.slug, archiveDir, gzip: zlib.gzipSync });
    assert.strictEqual(r.ok, true, r.reason);
    const slugDir = path.join(archiveDir, ccProjectSlug(proj));
    const gz = fs.readdirSync(slugDir, { recursive: true }).map(String).filter((n) => n.endsWith('.gz'));
    assert.ok(gz.length >= 2, `.gz files written (${gz.length})`);
    // each .gz is fsync'd by writeDurable — file fsyncs dominate the count, so
    // >= gz.length holds only when the durable write is in place (the dir fsyncs
    // alone are fewer than the file count, and are a Windows no-op).
    assert.ok(fsyncCount >= gz.length, `every .gz fsync'd before delete (fsyncs ${fsyncCount} >= .gz ${gz.length})`);
    assert.strictEqual(fs.existsSync(files.jsonl), false, 'original deleted only after the durable archive');
  } finally { fs.fsyncSync = realFsync; clean(home, proj); }
});

test('#57(d) cloud-placeholder read poison (WARM): a session whose source is a dehydrated stub is SKIPPED (fail-closed), originals kept, nothing archived — never a copy-verify-delete on bytes we cannot truly read', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-warm', 30);
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    const sess = c.sessions.find((s) => s.id === 'sess-warm');
    const archiveDir = path.join(home, 'arch');
    // Inject the placeholder predicate (a real cloud placeholder cannot exist in
    // a sandbox): the jsonl reads as a dehydrated stub.
    const isPlaceholder = (p) => p === files.jsonl;
    const r = archiveSession(sess, { slug: c.slug, archiveDir, gzip: zlib.gzipSync, isPlaceholder });
    assert.strictEqual(r.ok, false, 'a placeholder source refuses the whole session');
    assert.ok(/cloud placeholder/.test(r.reason) && /#57d/.test(r.reason), r.reason);
    for (const p of Object.values(files)) assert.ok(fs.existsSync(p), `original kept: ${p}`);
    const slugDir = path.join(archiveDir, ccProjectSlug(proj));
    const anyGz = fs.existsSync(slugDir) ? fs.readdirSync(slugDir, { recursive: true }).map(String).filter((n) => n.endsWith('.gz')) : [];
    assert.deepStrictEqual(anyGz, [], 'nothing archived — no partial .gz left behind');
  } finally { clean(home, proj); }
});

// The ARCHIVE-side sibling of the external-writer guard above (originals side):
// a co-writer on a cross-volume / cloud-synced archiveDir clobbers an
// already-written+verified .gz in the wide write->delete window. ULTRA keeps
// NO snapshot, so the .gz is the SOLE handle — deleting the original with the
// .gz gone = silent byte loss. The delete-boundary re-verify must catch it.
test('archive-clobber TOCTOU (co-writer removes a verified .gz before the delete): the delete-boundary re-verify aborts — every original kept, no byte loss', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-warm', 30); // 3 files: jsonl + meta + tool overflow
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    const sess = c.sessions.find((s) => s.id === 'sess-warm');
    const archiveDir = path.join(home, 'arch');
    const slugDir = path.join(archiveDir, ccProjectSlug(proj));
    // A faithful stand-in for a sync client removing an already-verified .gz
    // between our synchronous fs calls: right after the commit renames the 1st
    // verified copy onto its .gz name, delete it. (In prod the co-writer acts at
    // the OS level in the same window; the seam makes the race deterministic.)
    // 29gx fire 756 moved the seam: a copy reaches its .gz name only at the
    // commit now (it is staged and verified beside it first), so the clobber
    // follows the first commit rename instead of the 2nd gzip.
    let renames = 0;
    const realRename = fs.renameSync;
    fs.renameSync = function clobberAfterRename(a, b) {
      const out = realRename.call(fs, a, b);
      if (++renames === 1 && String(b).endsWith('.gz')) fs.rmSync(b, { force: true });
      return out;
    };
    let r;
    try { r = archiveSession(sess, { slug: c.slug, archiveDir }); } finally { fs.renameSync = realRename; }
    assert.ok(renames >= 1, 'the seam fired: a copy was renamed onto its .gz name and then removed');
    assert.strictEqual(r.ok, false, 'aborts — the sole handle is gone, must not delete');
    assert.ok(/no longer verifies before delete/.test(r.reason), r.reason);
    for (const p of Object.values(files)) assert.ok(fs.existsSync(p), `original kept: ${p}`);
    // fail-closed cleanup: the surviving partial archive is swept too (nothing
    // half-written masquerades as a complete archive on a later restore).
    const leftovers = fs.existsSync(slugDir)
      ? fs.readdirSync(slugDir, { recursive: true }).map(String).filter((n) => n.endsWith('.gz')) : [];
    assert.deepStrictEqual(leftovers, [], 'partial archive cleaned up on abort');
  } finally { clean(home, proj); }
});

test('#56 loss class (delete_scope == verified_set): a file in <sid>/ NOT in the enumerated set SURVIVES the archive delete; the container is kept + the survivor surfaces in unpruned — never a whole-tree rm -rf', () => {
  const { home, proj } = sandbox();
  try {
    seedSession(home, proj, 'sess-warm', 30);
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    const sess = c.sessions.find((s) => s.id === 'sess-warm');
    // A file lands under <sid>/ AFTER the listing snapshot (a walk that hit
    // SESSION_FILE_CAP, a post-listing writer, or a stat-skipped symlink): it is
    // NOT in sess.files, so enumerate+verify+delete never covers it. The old
    // rm -rf of <sid>/ destroyed it un-archived + unrecoverable.
    const slugDir = slugDirFor(home, proj);
    const survivor = path.join(slugDir, 'sess-warm', 'unindexed.jsonl');
    write(survivor, 'un-enumerated bytes that must survive');
    const r = archiveSession(sess, { slug: c.slug, archiveDir: path.join(home, 'arch'), gzip: zlib.gzipSync });
    assert.strictEqual(r.ok, true, 'the enumerated originals archive + delete normally');
    assert.ok(fs.existsSync(survivor), 'the un-enumerated file SURVIVES (delete-scope == verified-set)');
    assert.strictEqual(fs.readFileSync(survivor, 'utf8'), 'un-enumerated bytes that must survive', 'byte-exact, untouched');
    assert.ok(
      Array.isArray(r.unpruned) && r.unpruned.some((u) => u.split(path.sep).join('/').endsWith('sess-warm/unindexed.jsonl')),
      `the survivor is surfaced in unpruned (got ${JSON.stringify(r.unpruned)})`,
    );
    assert.ok(fs.existsSync(path.join(slugDir, 'sess-warm')), 'the <sid>/ container is kept because it is non-empty');
  } finally { clean(home, proj); }
});

test('#56: when <sid>/ ends fully empty after the enumerated deletes, the container AND its now-empty subdirs are swept (bottom-up rmdir), unpruned is [] — shared by WARM and deleteCold', () => {
  const { home, proj } = sandbox();
  try {
    // seedSession lays down <sid>/tool-results/r1.txt (all enumerated) — after the
    // deletes, tool-results/ and <sid>/ are empty and must be removed cleanly.
    seedSession(home, proj, 'sess-warm', 30);
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg() });
    assert.strictEqual(res.archived.length, 1);
    assert.deepStrictEqual(res.archived[0].unpruned, [], 'no survivors — every file was enumerated');
    assert.ok(!fs.existsSync(path.join(slugDirFor(home, proj), 'sess-warm')), 'empty container + empty subdirs swept');
    // deleteCold shares the SAME archiveSession removal code -> same guarantee.
    seedSession(home, proj, 'sess-cold', 200);
    const res2 = runEstate({ projectRoot: proj, home, estate: estateCfg({ deleteCold: true }) });
    const cold = res2.archived.find((a) => a.id === 'sess-cold');
    assert.deepStrictEqual(cold.unpruned, [], 'deleteCold path prunes the same way');
    assert.ok(!fs.existsSync(path.join(slugDirFor(home, proj), 'sess-cold')), 'cold container swept when empty');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// #57 write-side containment — archive DESTINATIONS (the GHSA-2hvf-7c8p-28fx
// mechanism: source enumeration contained, destination derivation not)
// ---------------------------------------------------------------------------

test('#57 (FILESYSTEM-SEMANTICS-ASSUMPTION / loss class #57): a session whose derived dest escapes the archive root is REFUSED before any write — nothing lands outside, originals kept, reason reported', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-warm', 30);
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    const sess = c.sessions.find((s) => s.id === 'sess-warm');
    // Craft the side-artifact escape: a rel that climbs OUT of <archiveDir>/<slug>/.
    // listSessions cannot produce this shape, but archiveSession must hold its
    // OWN invariant regardless of caller (the git lesson: the main target was
    // checked, the side-artifact path was not).
    sess.files[0] = { ...sess.files[0], rel: path.join('..', '..', 'outside', 'evil.jsonl') };
    const archiveDir = path.join(home, 'arch');
    const r = archiveSession(sess, { slug: c.slug, archiveDir, gzip: zlib.gzipSync });
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /escapes the archive root/);
    assert.ok(!fs.existsSync(path.join(home, 'outside')), 'nothing landed outside the archive root');
    for (const p of Object.values(files)) assert.ok(fs.existsSync(p), `original kept: ${p}`);
  } finally { clean(home, proj); }
});

test('#57: a symlinked slug dir INSIDE the archive root redirecting outside is caught by the physical resolve — refused, nothing written through the link (junction = the unprivileged Windows shim)', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-warm', 30);
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    const sess = c.sessions.find((s) => s.id === 'sess-warm');
    const archiveDir = path.join(home, 'arch');
    const outside = path.join(home, 'outside-target');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.symlinkSync(outside, path.join(archiveDir, c.slug), 'junction');
    const r = archiveSession(sess, { slug: c.slug, archiveDir, gzip: zlib.gzipSync });
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /escapes the archive root/);
    assert.deepStrictEqual(fs.readdirSync(outside), [], 'nothing written through the link');
    for (const p of Object.values(files)) assert.ok(fs.existsSync(p), `original kept: ${p}`);
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// #56639-class pin — deleteCold safe-default regression (the Archive-button
// drift: a UI/call-site layer silently hardcoding the destructive override)
// ---------------------------------------------------------------------------

test('#56639-class pin: the literal deleteCold:true appears in NO code line under scripts/ or skills/ outside test files — only the user config may flip it (comments/docs may NAME the lever; config-schema derives the default)', () => {
  const re = /deleteCold\s*:\s*true/;
  const walk = (dir, out) => {
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    for (const d of names) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) walk(p, out);
      else if (/\.(mjs|js|cjs)$/.test(d.name) && !/\.test\.mjs$/.test(d.name)) out.push(p);
    }
    return out;
  };
  const files = [...walk(path.join(repoDir, 'scripts'), []), ...walk(path.join(repoDir, 'skills'), [])];
  assert.ok(files.length > 0, 'the walk found code files');
  for (const p of files) {
    const offenders = fs.readFileSync(p, 'utf8').split('\n')
      .map((line, i) => ({ line, i }))
      .filter(({ line }) => !line.trim().startsWith('//') && re.test(line))
      .map(({ i }) => `${p}:${i + 1}`);
    assert.deepStrictEqual(offenders, [], `deleteCold:true hardcoded in code (the destructive override belongs to the USER config alone): ${offenders.join(', ')}`);
  }
});

// ---------------------------------------------------------------------------
// COLD band — report-only by default, archive-then-delete only on explicit deleteCold
// ---------------------------------------------------------------------------

test('deleteCold=false (default): a COLD session is NEVER touched — listed in the report, which names the first-party purge lever', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-cold', 200);
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg() });
    assert.strictEqual(res.coldListed.length, 1);
    assert.strictEqual(res.archived.length, 0);
    for (const p of Object.values(files)) assert.ok(fs.existsSync(p), `cold original untouched: ${p}`);
    assert.ok(runEstateReport(res).includes('claude project purge'), 'report names the first-party lever');
  } finally { clean(home, proj); }
});

test('deleteCold=true (explicit): COLD archives-then-deletes with a death-certificate line and a cold-flagged index row', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-cold', 200);
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg({ deleteCold: true }) });
    assert.strictEqual(res.archived.length, 1);
    assert.strictEqual(res.archived[0].cold, true);
    for (const p of Object.values(files)) assert.ok(!fs.existsSync(p), 'cold original deleted after verified archive');
    const cert = fs.readFileSync(path.join(res.archiveDir, ccProjectSlug(proj), 'death.log'), 'utf8');
    assert.ok(cert.includes('destroyed-cold sess-cold') && cert.includes('archived+verified first'), 'death certificate appended');
    const row = JSON.parse(fs.readFileSync(path.join(res.archiveDir, ESTATE_INDEX_NAME), 'utf8').trim());
    assert.strictEqual(row.cold, true);
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// lock + run-gate + localOnly
// ---------------------------------------------------------------------------

test('lock: the global CoalWash lock held elsewhere -> deferred, nothing touched', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-warm', 30);
    const other = acquireLock(globalLockPath(home), { sessionId: 'other-run' });
    assert.strictEqual(other.acquired, true);
    try {
      const res = runEstate({ projectRoot: proj, home, estate: estateCfg() });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.deferred, true);
      assert.ok(fs.existsSync(files.jsonl), 'nothing touched while deferred');
    } finally { other.release(); }
  } finally { clean(home, proj); }
});

test('platform gate (armor #2): a non-Claude-Code home no-ops estateUltraScan + runEstate (conservative flag, nothing scanned); creating ~/.claude flips it back to scanning — keyed on detectPlatform, not a hardcode', () => {
  const { home, proj } = sandbox(); // sandbox() does NOT create ~/.claude
  const now = Date.now();
  try {
    // non-CC: detectPlatform === 'unknown' → explicit conservative no-op.
    const scan = estateUltraScan({ projectRoot: proj, home, now, estate: estateCfg() });
    assert.strictEqual(scan.platform, 'unknown');
    assert.ok(scan.flags.some((f) => f.includes('never auto-delete')), 'the verbatim conservative flag is surfaced');
    assert.strictEqual(scan.sessions, 0, 'no CC layout assumed — nothing scanned');
    const run = runEstate({ projectRoot: proj, home, now, estate: estateCfg() });
    assert.strictEqual(run.ok, true, 'a no-op is not an error');
    assert.strictEqual(run.platform, 'unknown');
    assert.strictEqual(run.archived.length, 0, 'nothing archived on a non-CC home');

    // flip: create ~/.claude + a WARM session → the gate now keys CC and scans/archives.
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const { jsonl } = seedSession(home, proj, 'flip-sess', 30);
    const scan2 = estateUltraScan({ projectRoot: proj, home, now, estate: estateCfg() });
    assert.notStrictEqual(scan2.platform, 'unknown', 'a CC home is no longer gated');
    assert.ok(scan2.warm >= 1, 'the WARM session is now scanned');
    const run2 = runEstate({ projectRoot: proj, home, now, estate: estateCfg() });
    assert.ok(run2.archived.length >= 1, 'CC home: the session is archived');
    assert.strictEqual(fs.existsSync(jsonl), false, 'archived + deleted on the CC path');
  } finally { clean(home, proj); }
});

test('run-gate: no hook ever wires the estate mutators (0h-GUARD sibling — grep hooks/ must stay clean)', () => {
  const hooksDir = path.join(repoDir, 'hooks');
  for (const f of fs.readdirSync(hooksDir)) {
    if (!/\.(js|mjs|cjs)$/.test(f)) continue;
    const src = fs.readFileSync(path.join(hooksDir, f), 'utf8');
    for (const name of ['estate-archive', 'runEstate', 'archiveSession', 'estateUltraScan']) {
      assert.ok(!src.includes(name), `${f} must not reference ${name} — ULTRA is wizard-consented only, never ambient`);
    }
  }
});

test('localOnly does NOT block ULTRA: a localOnly:true config still archives (no content-bearing sub exists; the engine never reads the key)', () => {
  const { home, proj } = sandbox();
  try {
    write(path.join(home, '.claude', '.coalwash.json'), JSON.stringify({ localOnly: true }));
    const files = seedSession(home, proj, 'sess-warm', 30);
    // The real CLI path (config load + clamp + run) via a child process, like the shipped commands run.
    const r = spawnSync(process.execPath, [path.join(repoDir, 'scripts', 'lib', 'cli.mjs'), 'estate-run'], {
      cwd: proj,
      env: { ...process.env, USERPROFILE: home, HOME: home, CLAUDE_CONFIG_DIR: '' },
      encoding: 'utf8',
    });
    assert.strictEqual(r.status, 0, `estate-run exits 0 (stderr: ${r.stderr})`);
    assert.ok(r.stdout.includes('1 session(s) archived'), 'archived despite localOnly');
    assert.ok(!fs.existsSync(files.jsonl), 'original gone');
    // By-construction proof: the engine has no localOnly consumer — every
    // mention in estate-archive.mjs is a comment line, never code.
    const src = fs.readFileSync(path.join(repoDir, 'scripts', 'lib', 'estate-archive.mjs'), 'utf8');
    for (const line of src.split('\n')) {
      if (line.includes('localOnly')) assert.ok(line.trim().startsWith('//'), `localOnly must appear in comments only: ${line.trim()}`);
    }
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// the dig doors — search + restore
// ---------------------------------------------------------------------------

test('estate-search: finds by entity and by firstUserLine text, case-insensitive; no match = the neutral line', () => {
  const { home, proj } = sandbox();
  try {
    seedSession(home, proj, 'sess-warm', 30);
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg() });
    assert.strictEqual(res.archived.length, 1);

    const byEntity = searchIndex('modloader', { archiveDir: res.archiveDir });
    assert.strictEqual(byEntity.length, 1, 'entity hit');
    const byFirstLine = searchIndex('wash pipeline', { archiveDir: res.archiveDir });
    assert.strictEqual(byFirstLine.length, 1, 'firstUserLine hit');
    assert.strictEqual(searchIndex('no-such-thing-xyz', { archiveDir: res.archiveDir }).length, 0);
    assert.ok(searchLines(byEntity).includes('sess-warm'));
    assert.ok(searchLines([]).includes('no match'));
  } finally { clean(home, proj); }
});

test('estate-restore: round-trips every file byte-exact to a scratch dir OUTSIDE the live tree; --to is honored; a traversal id is a clean error', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-warm', 30);
    const origJsonl = fs.readFileSync(files.jsonl);
    const origTool = fs.readFileSync(files.tool);
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg() });

    const r = restoreSession('sess-warm', { archiveDir: res.archiveDir });
    try {
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.files.length, 3);
      assert.ok(!r.dir.startsWith(path.join(home, '.claude')), 'default target is a scratch dir, never the live tree');
      assert.ok(fs.readFileSync(path.join(r.dir, 'sess-warm.jsonl')).equals(origJsonl), 'transcript byte-exact');
      assert.ok(fs.readFileSync(path.join(r.dir, 'sess-warm', 'tool-results', 'r1.txt')).equals(origTool), 'overflow byte-exact');
    } finally { clean(r.dir); }

    const to = path.join(home, 'chosen-restore');
    const r2 = restoreSession('sess-warm', { archiveDir: res.archiveDir, to });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.dir, path.resolve(to));
    assert.ok(fs.existsSync(path.join(to, 'sess-warm.jsonl')));

    const bad = restoreSession('..' + path.sep + 'escape', { archiveDir: res.archiveDir });
    assert.strictEqual(bad.ok, false, 'traversal-shaped id rejected');
    assert.strictEqual(restoreSession('sess-unknown', { archiveDir: res.archiveDir }).ok, false, 'unknown session -> clean not-found');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// the bill (pre-consent scan) + index determinism
// ---------------------------------------------------------------------------

test('estateUltraScan + ultraBillLine: counts per band, MB now -> ~est after, names the archive dir; scan mutates nothing', () => {
  const { home, proj } = sandbox();
  try {
    const warm = seedSession(home, proj, 'sess-warm', 30);
    seedSession(home, proj, 'sess-fresh', 1);
    seedSession(home, proj, 'sess-cold', 200);
    const scan = estateUltraScan({ projectRoot: proj, home, estate: estateCfg() });
    assert.deepStrictEqual(
      { sessions: scan.sessions, active: scan.active, warm: scan.warm, cold: scan.cold },
      { sessions: 3, active: 1, warm: 1, cold: 1 },
    );
    assert.ok(scan.warmBytes > 0 && scan.estAfterBytes === Math.round(scan.warmBytes / 10));
    const line = ultraBillLine(scan);
    assert.ok(line.includes('~est 10:1') && line.includes(scan.archiveDir) && line.includes('report-only'));
    assert.ok(fs.existsSync(warm.jsonl), 'scan is read-only');
  } finally { clean(home, proj); }
});

test('buildIndexRow is deterministic and null-safe: same buffer -> same row; an unparseable/empty transcript degrades to null fields', () => {
  const buf = Buffer.from(fixtureTranscript());
  const a = buildIndexRow({ sessionId: 's', projectSlug: 'p', transcriptBuf: buf, totalBytes: 9, now: 0 });
  const b = buildIndexRow({ sessionId: 's', projectSlug: 'p', transcriptBuf: buf, totalBytes: 9, now: 0 });
  assert.deepStrictEqual(a, b, 'deterministic extraction');
  assert.ok(a.topEntities.length <= 10);
  const junk = buildIndexRow({ sessionId: 's', projectSlug: 'p', transcriptBuf: Buffer.from('not json\n{broken'), totalBytes: 2, now: 0 });
  assert.strictEqual(junk.msgCount, 0);
  assert.strictEqual(junk.firstUserLine, null);
  assert.strictEqual(junk.startISO, null);
  assert.deepStrictEqual(junk.topEntities, []);
});

test('#6 dig-index record-weighting: topEntities + firstUserLine are built from text/answer content ONLY — a thinking-part entity is DE-WEIGHTED TO ZERO (search noise), a text-part entity is kept (index/search quality; treatment stays whole-file byte-identity)', () => {
  const buf = Buffer.from(transcript([
    { type: 'user', timestamp: '2026-05-01T10:00:00Z', message: { role: 'user', content: 'Please help with ProjectAlpha' } },
    { type: 'assistant', timestamp: '2026-05-01T10:01:00Z', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'weighing ThinkingSecret versus DeepReasoning before I answer' },
      { type: 'text', text: 'Working on ProjectAlpha with the AnswerToken approach now.' },
    ] } },
  ]), 'utf8');
  const row = buildIndexRow({ sessionId: 's', projectSlug: 'slug', transcriptBuf: buf, totalBytes: buf.length, now: 0 });
  assert.ok(row.topEntities.includes('ProjectAlpha') && row.topEntities.includes('AnswerToken'), 'text/answer entities ARE indexed');
  assert.ok(!row.topEntities.includes('ThinkingSecret') && !row.topEntities.includes('DeepReasoning'), 'thinking-part entities are de-weighted to ZERO — never indexed (search noise)');
  assert.ok(row.firstUserLine.includes('ProjectAlpha'), 'firstUserLine is the user text');
  assert.ok(!row.firstUserLine.includes('ThinkingSecret'), 'no thinking leaks into the searchable first line');
});

test('#58 deletion-unaware restore (search): a dug-up row whose wording matches a gate-adjudicated keep anchor is ANNOTATED laterRemoved (advisory, STILL returned); an un-cut row is clean; the search never blocks', () => {
  const { home, proj } = sandbox();
  try {
    const archiveDir = path.join(home, 'arch');
    appendIndexRow(archiveDir, { sessionId: 'hit', projectSlug: 'p', firstUserLine: 'Investigate the SECRETLEGACYTOKEN rollback behavior', topEntities: ['SECRETLEGACYTOKEN'], bytes: 10, msgCount: 2 });
    appendIndexRow(archiveDir, { sessionId: 'clean', projectSlug: 'p', firstUserLine: 'Unrelated session about the login flow', topEntities: ['LoginFlow'], bytes: 10, msgCount: 2 });
    // the user later DELETED that fact — recorded as an adjudicated keep carrying the verbatim anchor.
    // grad10 F4 raised the meaningful-anchor floor (20 stripped chars, 2+ words) —
    // the bare token alone no longer clears it, so the recorded anchor is a real
    // substring of the row's own text (still a genuine literal match for
    // matchTombstones' case-insensitive substring compare, never a token that
    // merely CONTAINS the secret).
    recordKeep(proj, { target: 'MEMORY.md#legacy', anchor: 'the SECRETLEGACYTOKEN rollback', reason: 'removed', date: '2026-07-16' });
    const tombstones = collectTombstones({ projectRoot: proj, home });
    assert.ok(tombstones.anchors.some((a) => a.text === 'the SECRETLEGACYTOKEN rollback'), 'the keep anchor is in the registry');

    const hits = searchIndex('SECRETLEGACYTOKEN', { archiveDir, tombstones });
    assert.strictEqual(hits.length, 1, 'the search RETURNS the row — recovery is never blocked');
    assert.ok(Array.isArray(hits[0].laterRemoved) && hits[0].laterRemoved[0].anchor === 'the SECRETLEGACYTOKEN rollback', 'the row is annotated with the tombstone match');
    assert.match(searchLines(hits, { hasDeathLog: tombstones.hasDeathLog }), /later-removed\?.*SECRETLEGACYTOKEN/, 'the rendered line carries the advisory');

    const cleanRows = searchIndex('login', { archiveDir, tombstones });
    assert.strictEqual(cleanRows.length, 1);
    assert.strictEqual(cleanRows[0].laterRemoved, undefined, 'an un-cut fact is clean — no signal');
  } finally { clean(home, proj); }
});

test('#58 (restore): recovering a session whose FULL content holds pre-cut wording surfaces laterRemoved; recovery still succeeds; without a registry the restore is unannotated (backward-compatible)', () => {
  const { home, proj } = sandbox();
  try {
    const content = transcript([
      { type: 'user', timestamp: '2026-05-01T10:00:00Z', message: { role: 'user', content: 'do the thing' } },
      { type: 'assistant', timestamp: '2026-05-01T10:01:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'the SECRETLEGACYTOKEN was set to abc123 in that run' }] } },
    ]);
    seedSession(home, proj, 'sess-warm', 30, { content });
    const run = runEstate({ projectRoot: proj, home, estate: estateCfg() });
    assert.strictEqual(run.archived.length, 1);
    // grad10 F4: same floor-raise as the search test above — anchor lengthened to
    // a real substring of the transcript's own text.
    recordKeep(proj, { target: 'MEMORY.md', anchor: 'the SECRETLEGACYTOKEN was set', date: '2026-07-16' });
    const tombstones = collectTombstones({ projectRoot: proj, home });

    const r = restoreSession('sess-warm', { archiveDir: run.archiveDir, to: path.join(home, 'restore-out'), tombstones });
    assert.strictEqual(r.ok, true, 'recovery succeeds byte-exact');
    assert.ok(Array.isArray(r.laterRemoved) && r.laterRemoved[0].anchor === 'the SECRETLEGACYTOKEN was set', 'the restore is flagged laterRemoved');

    const r2 = restoreSession('sess-warm', { archiveDir: run.archiveDir, to: path.join(home, 'restore-out2') });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.laterRemoved, undefined, 'without a registry the restore is unannotated (unchanged behavior)');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// CWK-162 unit C7 (AI Deep Scan B3 + B6): restoreSession wrote nested files through whatever sits under the destination, and it
// inflated a gzip into one buffer with no output limit. Witnesses on the 0cde430 source (scratchpad/r14/witness-prefix.txt): a
// junction planted at <to>/<sid> made the restored file land OUTSIDE the destination with ok:true; a 130,478-byte .gz expanded to
// 134,217,728 bytes (1029:1) with ok:true. Real archives on this box (read-only probe, n=9): ratio min 2.1, median 2.3, max 3.1,
// largest inflated 49,544,480 bytes.
// ---------------------------------------------------------------------------
import * as EA from './estate-archive.mjs'; // namespace import: a name the pre-fix tree never exported fails an ASSERTION, not the link

const SID_C7 = 'cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee';
const C7_FLOOR = EA.RESTORE_FLOOR_BYTES ?? 64 * 1024 * 1024; // fallbacks keep a pre-fix tree failing on an ASSERTION, not on a NaN size
const C7_GZCAP = EA.RESTORE_MAX_GZ_BYTES ?? 256 * 1024 * 1024;
function c7Archive(files) { // files: { 'rel/under/slug': Buffer } -> an archive dir holding each gzipped under slug/
  const arch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc7-arch-')));
  for (const [rel, buf] of Object.entries(files)) {
    const p = path.join(arch, 'slug', `${rel}.gz`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, zlib.gzipSync(buf));
  }
  return arch;
}
function c7Dir(tag) { return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `cwc7-${tag}-`))); }

test('CWK-162 B3: a link planted at <to>/<sid> is refused, and nothing lands outside the destination (witness: ok:true, file written outside)', (t) => {
  const arch = c7Archive({ [`${SID_C7}/sub.jsonl`]: Buffer.from('RESTORED-BYTES\n') });
  const to = c7Dir('to');
  const outside = c7Dir('out');
  t.after(() => { for (const d of [arch, to, outside]) fs.rmSync(d, { recursive: true, force: true }); });
  try { fs.symlinkSync(outside, path.join(to, SID_C7), 'junction'); } catch (e) { t.skip(`link creation unavailable here: ${e.code}`); return; }
  const r = restoreSession(SID_C7, { archiveDir: arch, to });
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.match(r.error, /is a link/);
  assert.deepStrictEqual(fs.readdirSync(outside), [], 'the directory the link points at is untouched');
});

test('CWK-162 B3: a link planted deeper (<to>/<sid>/subagents) is refused the same way', (t) => {
  const arch = c7Archive({ [`${SID_C7}/subagents/a.jsonl`]: Buffer.from('DEEP\n') });
  const to = c7Dir('to');
  const outside = c7Dir('out');
  t.after(() => { for (const d of [arch, to, outside]) fs.rmSync(d, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(to, SID_C7));
  try { fs.symlinkSync(outside, path.join(to, SID_C7, 'subagents'), 'junction'); } catch (e) { t.skip(`link creation unavailable here: ${e.code}`); return; }
  const r = restoreSession(SID_C7, { archiveDir: arch, to });
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.match(r.error, /is a link/);
  assert.deepStrictEqual(fs.readdirSync(outside), []);
});

// fire 67 (PR #18, thread r4231603560): the directory components were checked, the FINAL file path was not. A link already sitting at
// <to>/<sid>.jsonl was replaced by the rename rather than written through, but the contract says a restore refuses links under its
// destination. Each link kind is its own leg, decided by probing what this volume and user can create, skipped visibly otherwise.
function c7Plant(t, to, kind) {
  const outside = c7Dir('out');
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const dest = path.join(to, `${SID_C7}.jsonl`);
  const target = path.join(outside, 'victim.txt');
  fs.writeFileSync(target, 'OUTSIDE\n');
  try {
    if (kind === 'file symlink') fs.symlinkSync(target, dest, 'file');
    else if (kind === 'dangling file symlink') fs.symlinkSync(path.join(outside, 'gone.txt'), dest, 'file');
    else if (kind === 'junction') fs.symlinkSync(outside, dest, 'junction');
    else fs.linkSync(target, dest); // a hard link
  } catch (e) { t.skip(`a ${kind} cannot be made here (${e.code})`); return null; }
  return { outside, dest, target };
}
for (const kind of ['file symlink', 'dangling file symlink', 'junction', 'hard link']) {
  test(`fire 67: a ${kind} already at <to>/<sid>.jsonl is refused, and what it points at is untouched`, (t) => {
    const arch = c7Archive({ [`${SID_C7}.jsonl`]: Buffer.from('RESTORED-BYTES\n') });
    const to = c7Dir('to');
    t.after(() => { for (const d of [arch, to]) fs.rmSync(d, { recursive: true, force: true }); });
    const p = c7Plant(t, to, kind);
    if (!p) return;
    const before = fs.lstatSync(p.dest);
    const r = restoreSession(SID_C7, { archiveDir: arch, to });
    assert.strictEqual(r.ok, false, JSON.stringify(r));
    assert.match(r.error, kind === 'hard link' ? /restore refused on .*\.jsonl: the destination entry is not a single-link regular file/ : /restore refused on .*\.jsonl: the destination file is a link/, r.error);
    assert.strictEqual(fs.readFileSync(p.target, 'utf8'), 'OUTSIDE\n', 'the link target keeps its bytes');
    assert.deepStrictEqual(fs.readdirSync(p.outside).sort(), ['victim.txt'], 'nothing new lands outside the destination');
    const after = fs.lstatSync(p.dest);
    assert.strictEqual(after.ino, before.ino, 'the planted entry is left in place for a human to look at');
  });
}

test('fire 67 control: an ordinary single-link file already at <to>/<sid>.jsonl is still replaced by the restored bytes', (t) => {
  const bytes = Buffer.from('RESTORED-BYTES\n');
  const arch = c7Archive({ [`${SID_C7}.jsonl`]: bytes });
  const to = c7Dir('to');
  t.after(() => { for (const d of [arch, to]) fs.rmSync(d, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(to, `${SID_C7}.jsonl`), 'an older restore\n');
  const r = restoreSession(SID_C7, { archiveDir: arch, to });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(fs.readFileSync(path.join(to, `${SID_C7}.jsonl`)).equals(bytes));
});

test('CWK-162 B3 control: a plain destination restores byte-exactly, and a destination ROOT that is itself a link (the user\'s own choice) still works -- only components BELOW it are checked', (t) => {
  const bytes = Buffer.from('line one\nline two\n');
  const arch = c7Archive({ [`${SID_C7}/sub.jsonl`]: bytes, [`${SID_C7}/subagents/a.jsonl`]: bytes });
  const real = c7Dir('real');
  const holder = c7Dir('holder');
  t.after(() => { for (const d of [arch, real, holder]) fs.rmSync(d, { recursive: true, force: true }); });
  const plain = restoreSession(SID_C7, { archiveDir: arch, to: path.join(real, 'plain') });
  assert.strictEqual(plain.ok, true, JSON.stringify(plain));
  assert.ok(fs.readFileSync(path.join(real, 'plain', SID_C7, 'sub.jsonl')).equals(bytes));
  assert.ok(fs.readFileSync(path.join(real, 'plain', SID_C7, 'subagents', 'a.jsonl')).equals(bytes));
  const linkRoot = path.join(holder, 'rootlink');
  try { fs.symlinkSync(real, linkRoot, 'junction'); } catch { return; /* the control's second half needs a link; the first half ran */ }
  const viaLink = restoreSession(SID_C7, { archiveDir: arch, to: linkRoot });
  assert.strictEqual(viaLink.ok, true, JSON.stringify(viaLink));
  assert.ok(fs.readFileSync(path.join(real, SID_C7, 'sub.jsonl')).equals(bytes), 'it landed in the real directory the root pointed at');
});

test('CWK-162 B6: the restore bounds exist (floor, ratio, ceiling, compressed-size cap)', () => {
  for (const n of ['RESTORE_FLOOR_BYTES', 'RESTORE_MAX_RATIO', 'RESTORE_CEIL_BYTES', 'RESTORE_MAX_GZ_BYTES']) assert.ok(Number.isInteger(EA[n]) && EA[n] > 0, `${n} = ${EA[n]}`);
  assert.strictEqual(typeof EA.restoreInflateBound, 'function');
  assert.strictEqual(EA.restoreInflateBound(1000), EA.RESTORE_FLOOR_BYTES, 'a tiny archive gets the floor');
  assert.strictEqual(EA.restoreInflateBound(10 * 1024 * 1024), 10 * 1024 * 1024 * EA.RESTORE_MAX_RATIO, 'a mid-size archive gets the ratio');
  assert.strictEqual(EA.restoreInflateBound(EA.RESTORE_MAX_GZ_BYTES), EA.RESTORE_CEIL_BYTES, 'and never more than the ceiling');
  assert.ok(EA.RESTORE_MAX_RATIO >= 20 * 3.1, 'the ratio bound leaves at least 20x headroom over the largest ratio measured on real archives (3.1)');
});

test('CWK-162 B6: an archive that inflates past the bound is REFUSED, not expanded (witness: 130 KB -> 128 MiB, ok:true)', (t) => {
  const over = C7_FLOOR + 16 * 1024 * 1024; // past the floor, and a ratio of ~1000:1
  const arch = c7Archive({ [`${SID_C7}.jsonl`]: Buffer.alloc(over) });
  const to = c7Dir('to');
  t.after(() => { for (const d of [arch, to]) fs.rmSync(d, { recursive: true, force: true }); });
  const r = restoreSession(SID_C7, { archiveDir: arch, to });
  assert.strictEqual(r.ok, false, JSON.stringify(r).slice(0, 200));
  assert.match(r.error, /inflate/);
  assert.strictEqual(fs.existsSync(path.join(to, `${SID_C7}.jsonl`)), false, 'nothing was written');
});

test('CWK-162 B6 control: the FLOOR is a real term -- a high-ratio archive that inflates to less than the floor still restores', (t) => {
  const under = 24 * 1024 * 1024; // ~1000:1, but well under the floor
  const arch = c7Archive({ [`${SID_C7}.jsonl`]: Buffer.alloc(under) });
  const to = c7Dir('to');
  t.after(() => { for (const d of [arch, to]) fs.rmSync(d, { recursive: true, force: true }); });
  const r = restoreSession(SID_C7, { archiveDir: arch, to });
  assert.strictEqual(r.ok, true, JSON.stringify(r).slice(0, 200));
  assert.strictEqual(fs.statSync(path.join(to, `${SID_C7}.jsonl`)).size, under);
});

// R14 INSPECT NIT 3, reworked at R15 (CodeQL #47/#50): the size bound used to read the size with statSync and then read the file by path, so a
// file that grew (or was swapped) between the two was read whole; NIT 3 added a length check AFTER the read. The archive is now opened first
// and its size is judged on the HANDLE, and only that many bytes plus one probe byte are read through it. Witness: the handle reports 1 byte
// and the file is one byte over the cap; a read of 1 byte plus the probe finds more, and the restore is refused without reading the file.
test('R14 NIT 3 / R15 (B6): a compressed file that grew past the size its handle reported is refused, and only that many bytes plus one probe byte are read', (t) => {
  const arch = c7Dir('arch');
  const to = c7Dir('to');
  t.after(() => { for (const d of [arch, to]) fs.rmSync(d, { recursive: true, force: true }); });
  const gz = path.join(arch, 'slug', `${SID_C7}.jsonl.gz`);
  fs.mkdirSync(path.dirname(gz), { recursive: true });
  const fd = fs.openSync(gz, 'w');
  try { fs.ftruncateSync(fd, C7_GZCAP + 1); } finally { fs.closeSync(fd); }
  const realOpen = fs.openSync;
  const realFstat = fs.fstatSync;
  const realReadSync = fs.readSync;
  let gzFd = null;
  const asked = [];
  fs.openSync = function spy(p, ...rest) { const h = realOpen.call(fs, p, ...rest); if (String(p) === gz) gzFd = h; return h; };
  fs.fstatSync = function spy(h, ...rest) { return h === gzFd ? { size: 1, isFile: () => true } : realFstat.call(fs, h, ...rest); };
  fs.readSync = function spy(h, buf, off, len, ...rest) { if (h === gzFd) asked.push(len); return realReadSync.call(fs, h, buf, off, len, ...rest); };
  let r;
  try { r = restoreSession(SID_C7, { archiveDir: arch, to }); } finally { fs.openSync = realOpen; fs.fstatSync = realFstat; fs.readSync = realReadSync; }
  assert.strictEqual(r.ok, false, JSON.stringify(r).slice(0, 200));
  assert.match(r.error, /compressed/, 'refused as longer than the handle reported, not as a gzip parse error');
  assert.match(r.error, /grew/);
  assert.deepStrictEqual(asked, [1, 1], 'one byte for the 1 reported, one probe byte, never the whole file');
});

// 29jo fire 849 (INSPECT 818 L818-2): a compressed file that SHRANK after its handle reported its size (a read ends early) is refused
// by name, as one that grew is; it was once read short and handed to the gunzip. Witness: the handle reports 5 bytes more than the
// valid gzip holds, so the read stops short and the restore is refused, never restored from the bytes that were there.
test('L818-2: a compressed file that shrank below the size its handle reported is refused as changed, never restored', (t) => {
  const arch = c7Dir('arch');
  const to = c7Dir('to');
  t.after(() => { for (const d of [arch, to]) fs.rmSync(d, { recursive: true, force: true }); });
  const gz = path.join(arch, 'slug', `${SID_C7}.jsonl.gz`);
  fs.mkdirSync(path.dirname(gz), { recursive: true });
  fs.writeFileSync(gz, zlib.gzipSync(Buffer.from('{"type":"user"}\n')));
  const realOpen = fs.openSync;
  const realFstat = fs.fstatSync;
  let gzFd = null;
  fs.openSync = function spy(p, ...rest) { const h = realOpen.call(fs, p, ...rest); if (String(p) === gz) gzFd = h; return h; };
  fs.fstatSync = function spy(h, ...rest) { const st = realFstat.call(fs, h, ...rest); return h === gzFd ? { size: st.size + 5, isFile: () => true } : st; };
  let r;
  try { r = restoreSession(SID_C7, { archiveDir: arch, to }); } finally { fs.openSync = realOpen; fs.fstatSync = realFstat; }
  assert.strictEqual(r.ok, false, JSON.stringify(r).slice(0, 200));
  assert.match(r.error, /shrank/, 'refused as shorter than the handle reported');
});

test('CWK-162 B6: a compressed file over RESTORE_MAX_GZ_BYTES is refused by its size, before it is read', (t) => {
  const arch = c7Dir('arch');
  const to = c7Dir('to');
  t.after(() => { for (const d of [arch, to]) fs.rmSync(d, { recursive: true, force: true }); });
  const gz = path.join(arch, 'slug', `${SID_C7}.jsonl.gz`);
  fs.mkdirSync(path.dirname(gz), { recursive: true });
  const fd = fs.openSync(gz, 'w');
  try { fs.ftruncateSync(fd, C7_GZCAP + 1); } finally { fs.closeSync(fd); }
  const real = fs.readFileSync;
  const realReadSync = fs.readSync;
  const realOpen = fs.openSync;
  let readIt = false;
  let gzFd = null;
  fs.readFileSync = function spy(p, ...rest) { if (String(p) === gz) readIt = true; return real.call(fs, p, ...rest); };
  fs.openSync = function spy(p, ...rest) { const h = realOpen.call(fs, p, ...rest); if (String(p) === gz) gzFd = h; return h; };
  fs.readSync = function spy(h, ...rest) { if (h === gzFd) readIt = true; return realReadSync.call(fs, h, ...rest); };
  let r;
  try { r = restoreSession(SID_C7, { archiveDir: arch, to }); } finally { fs.readFileSync = real; fs.openSync = realOpen; fs.readSync = realReadSync; }
  assert.strictEqual(r.ok, false, JSON.stringify(r).slice(0, 200));
  assert.match(r.error, /compressed/);
  assert.strictEqual(readIt, false, 'its bytes were never read, by path or through the handle');
});

// ---------------------------------------------------------------------------
// fire 119 (18a): THE LOCK FENCE on the ULTRA run. Its global lock can be taken over once it is LOCK_STALE_MS old; before each
// write the run re-reads it and a robbed run stops, removing nothing. Each leg steals the lock the way a second run would
// (mtime backdated past the stale window, then a real acquireLock) at one point of the session's archive, and proves what
// the robbed run left.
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
function stealGlobal(home) {
  const old = new Date(Date.now() - LOCK_STALE_MS - 60000);
  fs.utimesSync(globalLockPath(home), old, old);
  const thief = acquireLock(globalLockPath(home), { sessionId: 'thief' });
  assert.ok(thief.acquired && thief.stale, `the thief took the stale lock over (${JSON.stringify(thief)})`);
  return thief;
}
// Runs one warm session's ULTRA pass with fs[fn] patched so `after(nth call on a matching path)` fires once.
function robbedEstate(fn, match, nth, { age = 40, estate = estateCfg() } = {}) {
  const { home, proj } = sandbox();
  const files = seedSession(home, proj, 'sess-f119', age);
  const originals = [files.jsonl, files.meta, files.tool].map((p) => path.resolve(p));
  const real = fs[fn];
  let calls = 0;
  let shot = null;
  let thief = null;
  fs[fn] = function patched(p, ...rest) {
    const out = real.call(fs, p, ...rest);
    if (!shot && match(path.resolve(String(p)), originals) && ++calls === nth) { thief = stealGlobal(home); shot = treeOf([home, proj]); }
    return out;
  };
  let res;
  try { res = runEstate({ projectRoot: proj, home, estate }); } finally { fs[fn] = real; }
  return { home, proj, files, originals, res, shot, thief };
}

test('fire 119: an ULTRA run robbed of its global lock stops before its next archive copy: nothing more is written, every original kept, and the thief\'s write survives', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-f119', 40);
    let shot = null;
    let thief = null;
    const thiefFile = path.join(home, 'thief.txt');
    const gzip = (buf) => {
      if (!shot) { thief = stealGlobal(home); write(thiefFile, 'THIEF'); shot = treeOf([home, proj]); }
      return zlib.gzipSync(buf);
    };
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg(), gzip });
    assert.ok(shot, 'the theft happened inside the run');
    assert.strictEqual(res.ok, false, JSON.stringify(res));
    assert.strictEqual(res.robbed, 'global');
    assert.strictEqual(res.lockLost, 'stolen', 'a foreign token is a theft (fire 122)');
    assert.ok(res.error.includes('lock stolen') && res.error.includes('stopped before the archive copy of') && res.error.includes('every original of this session is kept'), res.error);
    assert.deepStrictEqual(treeOf([home, proj]), shot, 'the robbed run wrote and removed nothing after the theft');
    for (const p of [files.jsonl, files.meta, files.tool]) assert.strictEqual(fs.existsSync(p), true, `${path.basename(p)} kept`);
    assert.strictEqual(fs.readFileSync(thiefFile, 'utf8'), 'THIEF');
    assert.strictEqual(thief.owns(), true, 'the robbed run\'s release left the thief\'s lock in place');
    assert.ok(runEstateReport(res).includes('STOPPED: lock stolen'), runEstateReport(res));
  } finally { clean(home, proj); }
});

test('fire 119: an ULTRA run robbed between two deletes stops before the next one: the other originals stay beside their archive copies', () => {
  const r = robbedEstate('rmSync', (p, o) => o.includes(p), 1);
  try {
    assert.ok(r.shot, 'the theft happened after the first delete');
    assert.strictEqual(r.res.robbed, 'global', JSON.stringify(r.res));
    assert.ok(r.res.error.includes('stopped before deleting') && r.res.error.includes('1 original(s) had been deleted (or tried) and the other 2 stay'), r.res.error);
    assert.deepStrictEqual(treeOf([r.home, r.proj]), r.shot, 'nothing written or removed after the theft');
    assert.strictEqual(r.originals.filter((p) => fs.existsSync(p)).length, 2, 'two originals kept');
  } finally { clean(r.home, r.proj); }
});

test('fire 119: an ULTRA run robbed after its last delete stops before removing the emptied session folder', () => {
  const r = robbedEstate('rmSync', (p, o) => o.includes(p), 3);
  try {
    assert.ok(r.shot, 'the theft happened after the last delete');
    assert.strictEqual(r.res.robbed, 'global', JSON.stringify(r.res));
    assert.ok(r.res.error.includes('stopped before removing the emptied session folder'), r.res.error);
    assert.deepStrictEqual(treeOf([r.home, r.proj]), r.shot, 'nothing written or removed after the theft');
    assert.strictEqual(fs.existsSync(path.join(slugDirFor(r.home, r.proj), 'sess-f119')), true, 'the emptied session folder stays');
  } finally { clean(r.home, r.proj); }
});

test('fire 119: an ULTRA run robbed after a session is archived stops before its index row (the session stays restorable from the archive)', () => {
  const r = robbedEstate('rmdirSync', () => true, 1);
  try {
    assert.ok(r.shot, 'the theft happened while the emptied folder was being removed');
    assert.strictEqual(r.res.robbed, 'global', JSON.stringify(r.res));
    assert.ok(r.res.error.includes('stopped before the index row of session sess-f119'), r.res.error);
    assert.strictEqual(r.res.archived.length, 1, 'the archived session is still reported');
    const idx = path.join(resolveArchiveDir(estateCfg(), r.home), ESTATE_INDEX_NAME);
    assert.strictEqual(fs.existsSync(idx) && fs.readFileSync(idx, 'utf8').includes('sess-f119'), false, 'no index row was appended');
    assert.ok(restoreSession('sess-f119', { archiveDir: resolveArchiveDir(estateCfg(), r.home), to: path.join(r.proj, 'restored') }).ok, 'the archive alone restores it');
  } finally { clean(r.home, r.proj); }
});

test('fire 119: an archive failure after a theft removes nothing: the partial copies stay (the new holder may own copies at those paths)', () => {
  const { home, proj } = sandbox();
  try {
    const files = seedSession(home, proj, 'sess-f119', 40);
    let calls = 0;
    let shot = null;
    const gzip = (buf) => {
      if (++calls === 2) { stealGlobal(home); shot = treeOf([home, proj]); throw new Error('simulated gzip failure'); }
      return zlib.gzipSync(buf);
    };
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg(), gzip });
    assert.ok(shot, 'the theft happened between two archive copies');
    assert.strictEqual(res.robbed, 'global', JSON.stringify(res));
    assert.ok(res.error.includes('stopped before removing the partial archive (after: archive failed') && res.error.includes('1 archive copy(ies) of this session already written stay in place'), res.error);
    assert.deepStrictEqual(treeOf([home, proj]), shot, 'the partial copy was not removed, and nothing else changed');
    for (const p of [files.jsonl, files.meta, files.tool]) assert.strictEqual(fs.existsSync(p), true, `${path.basename(p)} kept`);
  } finally { clean(home, proj); }
});

test('fire 119: a cold-session ULTRA run robbed after its deletes stops before the death-log record', () => {
  const r = robbedEstate('rmdirSync', () => true, 1, { age: 200, estate: estateCfg({ deleteCold: true }) });
  try {
    assert.ok(r.shot, 'the theft happened while the emptied folder was being removed');
    assert.strictEqual(r.res.robbed, 'global', JSON.stringify(r.res));
    assert.ok(r.res.error.includes('stopped before the death-log record of session sess-f119'), r.res.error);
    const log = path.join(resolveArchiveDir(estateCfg(), r.home), ccProjectSlug(r.proj), 'death.log');
    assert.strictEqual(fs.existsSync(log), false, 'no death-log record was written');
  } finally { clean(r.home, r.proj); }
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

test('fire 122: an ULTRA run whose global lock file stays unreadable stops with an honest refusal (no theft claimed), keeps every original, and names the lock it left', () => {
  const { home, proj } = sandbox();
  const fault = faultLockReads(globalLockPath(home));
  try {
    const files = seedSession(home, proj, 'sess-f122', 40);
    const gzip = (buf) => { fault.armed = true; return zlib.gzipSync(buf); };
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg(), gzip });
    fault.restore();
    assert.strictEqual(res.robbed, 'global', JSON.stringify(res));
    assert.strictEqual(res.lockLost, 'unreadable');
    assert.ok(res.error.startsWith(`lock unreadable: this ULTRA run could not read its own lock file ${globalLockPath(home)} for about 1 second(s) (EBUSY)`), res.error);
    assert.ok(!res.error.includes('took over'), res.error);
    for (const p of [files.jsonl, files.meta, files.tool]) assert.strictEqual(fs.existsSync(p), true, `${path.basename(p)} kept`);
    assert.ok(res.lockLeft && res.lockLeft.includes('so it was left in place'), JSON.stringify(res));
    assert.ok(runEstateReport(res).includes(`LOCK LEFT: ${res.lockLeft}`), runEstateReport(res));
    assert.strictEqual(fs.existsSync(globalLockPath(home)), true, 'a lock it cannot prove is its own is never deleted');
  } finally { fault.restore(); clean(home, proj); }
});

test('fire 122: an ULTRA run whose global lock file turns unreadable after a session is archived stops before its index row with the honest refusal', () => {
  const { home, proj } = sandbox();
  const fault = faultLockReads(globalLockPath(home));
  const real = fs.rmdirSync;
  try {
    seedSession(home, proj, 'sess-f122i', 40);
    fs.rmdirSync = function patched(p, ...rest) { fault.armed = true; return real.call(fs, p, ...rest); };
    let res;
    try { res = runEstate({ projectRoot: proj, home, estate: estateCfg() }); } finally { fs.rmdirSync = real; fault.restore(); }
    assert.strictEqual(res.lockLost, 'unreadable', JSON.stringify(res));
    assert.ok(res.error.startsWith('lock unreadable: this ULTRA run') && res.error.includes('stopped before the index row of session sess-f122i'), res.error);
    assert.strictEqual(res.archived.length, 1);
  } finally { fs.rmdirSync = real; fault.restore(); clean(home, proj); }
});

test('fire 123: an unexpected error inside an ULTRA run still names a lock its release had to leave behind', () => {
  const { home, proj } = sandbox();
  const fault = faultLockReads(globalLockPath(home));
  try {
    seedSession(home, proj, 'sess-f123', 40);
    // the seam: the estate config throws on its first read, inside the locked run, and the lock then cannot be read
    const estate = estateCfg();
    Object.defineProperty(estate, 'compressAfterDays', { get() { fault.armed = true; throw new Error('simulated failure'); } });
    let caught = null;
    try { runEstate({ projectRoot: proj, home, estate }); } catch (e) { caught = e; }
    fault.restore();
    assert.ok(caught, 'the error still leaves the run as a throw');
    assert.ok(caught.lockLeft && caught.lockLeft.includes(`The lock file ${globalLockPath(home)} could not be read to confirm it is this run's own (EBUSY), so it was left in place`), String(caught && caught.message));
    assert.strictEqual(caught.message, `simulated failure. ${caught.lockLeft}`, 'the note is its own sentence (N125-2)');
    assert.strictEqual(fs.existsSync(globalLockPath(home)), true);
  } finally { fault.restore(); clean(home, proj); }
});

// 29g fire 412 step 6 (unit D): an AG-only box has no Claude Code session estate. The estate engine refuses by name, archives nothing,
// and does not crash.
test('D6 estate: an AG-only home is refused with the platform flag, archives nothing, and does not crash', () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwea-ag-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwea-ag-proj-')));
  try {
    fs.writeFileSync(path.join(proj, 'GEMINI.md'), '# rules\n', 'utf8');
    const scan = EA.estateUltraScan({ projectRoot: proj, home, estate: estateCfg() });
    assert.ok(scan.flags.some((f) => /unknown platform/.test(f)), 'the scan names the platform flag');
    const r = EA.runEstate({ projectRoot: proj, home, estate: estateCfg() });
    assert.strictEqual(r.ok, true, 'the no-op is ok:true, the documented shape for a box with nothing to do');
    assert.strictEqual(r.platform, 'unknown');
    assert.deepStrictEqual(r.archived, [], 'nothing archived');
  } finally { clean(home, proj); }
});

// 29j fire 450, (d) F442-2 (ruling 4): estate-search takes its query from the words only. The --platform flag and its value are not part of it,
// so an indexed hit is still found. Today the value joins the query and the search misses.
test('F442-2 estate-search: --platform claude-code is not part of the query, so an indexed hit is still found', () => {
  const { home, proj } = sandbox();
  try {
    seedSession(home, proj, 'sess-warm', 30);
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg() });
    assert.strictEqual(res.archived.length, 1);
    const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
    const r = spawnSync(process.execPath, [cli, 'estate-search', 'modloader', '--platform', 'claude-code'], {
      cwd: proj, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: '' },
    });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes('sess-warm'), `the indexed hit is found with the flag beside the query: ${r.stdout.slice(0, 200)}`);
  } finally { clean(home, proj); }
});

// 29n fire 470 (T-E row 22, T-D row 21): printed keep fields are escaped; a keep anchor written twice is one anchor.
import { collectTombstones as f470Collect, searchLines as f470Search } from './estate-archive.mjs';
import { keepsPath as f470KeepsPath } from './keeps.mjs';

test('F470-a the tombstone line prints a keep anchor and date with control characters escaped (CWE-117)', () => {
  const rows = [{ sessionId: 's1', projectSlug: 'p', startISO: 'a', endISO: 'b', bytes: 10, msgCount: 1, firstUserLine: 'x' + String.fromCharCode(0x202e) + 'y',
    laterRemoved: [{ anchor: 'bad\nFORGED line ' + String.fromCharCode(0x202e) + 'end', target: null, date: '2026-01-01\r\nfake' }] }];
  const out = f470Search(rows, { hasDeathLog: false });
  const lines = out.split('\n');
  assert.ok(!lines.some((l) => l.startsWith('FORGED') || l.startsWith('fake')), `no raw line break from a keep text: ${JSON.stringify(out)}`);
  assert.ok(!out.includes(String.fromCharCode(0x202e)), 'the bidi control is escaped on every printed field, not printed as itself');
});

test('F470-c a keep anchor written twice is one anchor, not two', () => {
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwe-f470c-')));
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwe-f470h-')));
  try {
    const kp = f470KeepsPath(proj);
    fs.mkdirSync(path.dirname(kp), { recursive: true });
    const keep = { target: 'a.md:3', anchor: 'the same adjudicated span', date: '2026-01-01' };
    fs.writeFileSync(kp, JSON.stringify({ v: 1, keeps: [keep, { ...keep, date: '2026-01-02' }] }), 'utf8');
    const t = f470Collect({ projectRoot: proj, home });
    assert.strictEqual(t.anchors.length, 1, `one anchor for one text: ${JSON.stringify(t.anchors.map((a) => a.text))}`);
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 29n fire 473 (F472-1, RED first): the keep-name renderer, shared by estate-search and estate-restore, escapes what a keep carries.
import * as f472Estate from './estate-archive.mjs';

test('F472-1 the shared keep-name renderer escapes a line break and a bidi control in an anchor and a date', () => {
  const named = f472Estate.namedKeeps([{ anchor: 'bad\nFORGED ' + String.fromCharCode(0x202e), date: '2026-01-01\r\nfake' }]);
  assert.ok(!/[\r\n]/.test(named), `no raw line break from a keep: ${JSON.stringify(named)}`);
  assert.ok(!named.includes(String.fromCharCode(0x202e)), 'no raw bidi control from a keep');
});

// 29bs fire 590 §3: a restore has a SESSION budget as well as a per-file one: min(RESTORE_SESSION_CEIL_BYTES, max(RESTORE_FLOOR_BYTES,
// sum of the compressed sizes * RESTORE_MAX_RATIO)). Past it the restore stops, names the session bound, and keeps the files already written.
const SID_F590 = 'f5900590-bbbb-cccc-dddd-eeeeeeeeeeee';
test('fire 590 restore: the session ceiling is exported at 4 GiB beside the per-file floor of 64 MiB', () => {
  assert.strictEqual(EA.RESTORE_SESSION_CEIL_BYTES, 4 * 1024 * 1024 * 1024, 'the session ceiling is 4 GiB');
  assert.strictEqual(C7_FLOOR, 64 * 1024 * 1024, 'the per-file floor is 64 MiB');
});

test('fire 590 restore: a session whose inflated files pass the session bound is refused by name, and the files already written stay', (t) => {
  const big = Buffer.alloc(1024 * 1024, 'a'); // 1 MiB inflated, compresses to a few hundred bytes
  const arch = c7Archive({ [`${SID_F590}/one.jsonl`]: big, [`${SID_F590}/two.jsonl`]: big, [`${SID_F590}/three.jsonl`]: big });
  const to = c7Dir('f590');
  t.after(() => { for (const d of [arch, to]) fs.rmSync(d, { recursive: true, force: true }); });
  const r = restoreSession(SID_F590, { archiveDir: arch, to, sessionCeilBytes: 1.5 * 1024 * 1024 }); // the seam: a 1.5 MiB session bound
  assert.strictEqual(r.ok, false, JSON.stringify(r));
  assert.match(r.error, /session bound/, 'the refusal names the session bound: ' + r.error);
  assert.strictEqual(r.files.length, 1, 'one 1 MiB file fits 1.5 MiB, the second does not: ' + r.files.length);
  assert.ok(fs.existsSync(path.join(to, r.files[0].rel)), 'the file already written stays');
});

test('fire 590 restore: an ordinary multi-file session restores whole under the default session budget', (t) => {
  const big = Buffer.alloc(1024 * 1024, 'b');
  const arch = c7Archive({ [`${SID_F590}/one.jsonl`]: big, [`${SID_F590}/two.jsonl`]: big, [`${SID_F590}/three.jsonl`]: big });
  const to = c7Dir('f590-ok');
  t.after(() => { for (const d of [arch, to]) fs.rmSync(d, { recursive: true, force: true }); });
  const r = restoreSession(SID_F590, { archiveDir: arch, to });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.files.length, 3, 'all three files restore');
});

// 29bs fire 599: the session bound is the session ceiling, not the per-file floor added to the sum. Two compressible entries that each
// pass the per-file bound restore whole when their inflated sum passes 64 MiB (real sizes: 40 MiB each, compressed to tens of KB).
test('fire 599 restore: two compressible entries that each pass the per-file bound restore whole when their sum passes 64 MiB', (t) => {
  const forty = Buffer.alloc(40 * 1024 * 1024, 'a');
  const arch = c7Archive({ [`${SID_F590}/one.jsonl`]: forty, [`${SID_F590}/two.jsonl`]: forty });
  const to = c7Dir('f599');
  t.after(() => { for (const d of [arch, to]) fs.rmSync(d, { recursive: true, force: true }); });
  const r = restoreSession(SID_F590, { archiveDir: arch, to });
  assert.strictEqual(r.ok, true, String(r.error || JSON.stringify(r).slice(0, 200)));
  assert.strictEqual(r.files.length, 2, 'both entries restore');
  assert.ok(r.files.every((f) => f.bytes === 40 * 1024 * 1024), 'each restores whole');
});

// 29bt fire 604: the archive side and the restore side read one set of bounds. Every test runs in a sandbox root; the bounds are lowered
// through the seams, and no test builds a gigabyte fixture.
function f604Root(tag) { return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `cwf604-${tag}-`))); }
function f604Session(root, id, bufs) {
  const dir = path.join(root, 'projects', id);
  fs.mkdirSync(dir, { recursive: true });
  const files = bufs.map((buf, i) => {
    const name = i === 0 ? `${id}.jsonl` : `${id}.${i}.jsonl`;
    const p = path.join(dir, name);
    fs.writeFileSync(p, buf);
    const st = fs.statSync(p);
    return { path: p, rel: name, bytes: st.size, mtimeMs: st.mtimeMs };
  });
  return { id, files, bytes: files.reduce((n, f) => n + f.bytes, 0), newestMtimeMs: Math.max(...files.map((f) => f.mtimeMs)) };
}
function f604ListGz(dir) {
  const out = [];
  const walk = (d) => { if (!fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.gz')) out.push(p); } };
  walk(dir);
  return out;
}

test('fire 604 archive: a session whose compressed copy is past the restore bound keeps every original and leaves no archive', () => {
  const root = f604Root('a');
  try {
    const sess = f604Session(root, 'sess604a', [Buffer.alloc(200000, 'a')]);
    const archiveDir = path.join(root, 'archive');
    const r = EA.archiveSession(sess, { slug: 'slug', archiveDir, bounds: { ...EA.RESTORE_BOUNDS, maxGzBytes: 10 } });
    assert.strictEqual(r.ok, false, JSON.stringify(r).slice(0, 200));
    assert.match(String(r.reason), /compressed bound/, String(r.reason));
    assert.ok(sess.files.every((f) => fs.existsSync(f.path)), 'every original stays');
    assert.deepStrictEqual(f604ListGz(archiveDir), [], 'no archive copy remains');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('fire 604 archive: a session past the inflate bound, or past the session bound, is refused and nothing is deleted', () => {
  const root = f604Root('b');
  try {
    const archiveDir = path.join(root, 'archive');
    const one = f604Session(root, 'sess604b', [Buffer.alloc(5000, 'b')]);
    const r1 = EA.archiveSession(one, { slug: 'slug', archiveDir, bounds: { ...EA.RESTORE_BOUNDS, floorBytes: 1, maxRatio: 1, ceilBytes: 1 } });
    assert.strictEqual(r1.ok, false, JSON.stringify(r1).slice(0, 200));
    assert.match(String(r1.reason), /inflates to/, String(r1.reason));
    assert.ok(one.files.every((f) => fs.existsSync(f.path)), 'inflate refusal: every original stays');
    const two = f604Session(root, 'sess604c', [Buffer.alloc(40, 'c'), Buffer.alloc(40, 'd')]);
    const r2 = EA.archiveSession(two, { slug: 'slug', archiveDir, bounds: { ...EA.RESTORE_BOUNDS, sessionCeilBytes: 60 } });
    assert.strictEqual(r2.ok, false, JSON.stringify(r2).slice(0, 200));
    assert.match(String(r2.reason), /session bound/, String(r2.reason));
    assert.ok(two.files.every((f) => fs.existsSync(f.path)), 'session refusal: every original stays');
    assert.deepStrictEqual(f604ListGz(archiveDir), [], 'no archive copy remains for either session');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('fire 604 archive: an in-bound session archives, deletes its originals, and restores whole', () => {
  const root = f604Root('c');
  try {
    const archiveDir = path.join(root, 'archive');
    const sess = f604Session(root, 'sess604d', [Buffer.from('one\n'), Buffer.from('two\n')]);
    const r = EA.archiveSession(sess, { slug: 'slug', archiveDir });
    assert.strictEqual(r.ok, true, String(r.reason));
    assert.ok(sess.files.every((f) => !fs.existsSync(f.path)), 'the originals are deleted');
    const back = EA.restoreSession('sess604d', { archiveDir, to: path.join(root, 'to') });
    assert.strictEqual(back.ok, true, String(back.error));
    assert.strictEqual(fs.readFileSync(path.join(back.dir, 'sess604d.jsonl'), 'utf8'), 'one\n');
    assert.strictEqual(fs.readFileSync(path.join(back.dir, 'sess604d.1.jsonl'), 'utf8'), 'two\n');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('fire 604 drift pin: the archive side and the restore side refuse the same sessions, for one table of sizes', () => {
  const B = { maxGzBytes: 1e9, floorBytes: 1000, maxRatio: 2, ceilBytes: 5000, sessionCeilBytes: 3000 };
  // The last two rows reach the exact ceiling and then read the transcript (sid.jsonl) last: an empty one restores whole, a one-byte one is refused.
  const cases = [[500], [2000], [900, 900, 900], [1000, 1000, 1000, 1000], [3000], [800, 800, 800, 1], [0, 1000, 1000, 1000], [1, 1000, 1000, 1000]];
  cases.forEach((sizes, i) => {
    const root = f604Root(`d${i}`);
    try {
      const sid = `sess604e${i}`;
      const bufs = sizes.map((n) => Buffer.alloc(n, 'e'));
      const predicted = EA.restoreBoundReason(bufs.map((b) => ({ gzBytes: zlib.gzipSync(b).length, inflatedBytes: b.length })), B);
      const sess = f604Session(root, sid, bufs);
      const archiveDir = path.join(root, 'archive');
      const ar = EA.archiveSession(sess, { slug: 'slug', archiveDir, bounds: B });
      assert.strictEqual(ar.ok, predicted === null, `archive side for [${sizes}]: predicted ${predicted}; got ${JSON.stringify(ar).slice(0, 160)}`);
      const archive2 = path.join(root, 'archive2');
      bufs.forEach((b, k) => {
        const name = k === 0 ? `${sid}.jsonl.gz` : `${sid}.${k}.jsonl.gz`;
        fs.mkdirSync(path.join(archive2, 'slug'), { recursive: true });
        fs.writeFileSync(path.join(archive2, 'slug', name), zlib.gzipSync(b));
      });
      const rs = EA.restoreSession(sid, { archiveDir: archive2, to: path.join(root, 'to'), bounds: B });
      assert.strictEqual(rs.ok, predicted === null, `restore side for [${sizes}]: predicted ${predicted}; got ${JSON.stringify(rs).slice(0, 160)}`);
      if (predicted === null) bufs.forEach((b, k) => { // an accepted session comes back whole, empty files included
        const name = k === 0 ? `${sid}.jsonl` : `${sid}.${k}.jsonl`;
        assert.ok(fs.readFileSync(path.join(rs.dir, name)).equals(b), `round trip whole: ${name}`);
      });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

test('fire 604 tombstones: an anchor that crosses a window boundary is found, and the file is scanned in windows', () => {
  // A six-byte anchor gives an overlap of 22 bytes, so 100-byte windows start at 0, 78, 156, 234 and 312. The first anchor starts at byte 95
  // and crosses the end of window 0; the second sits wholly inside window 2 and in no other window.
  const tsw = { anchors: [{ text: 'ZZ-TAB', textLc: 'zz-tab', target: 't', date: 'd' }, { text: 'QQ-TBB', textLc: 'qq-tbb', target: 't', date: 'd' }] };
  const bufw = Buffer.from('x'.repeat(95) + 'ZZ-TAB' + 'y'.repeat(99) + 'QQ-TBB' + 'z'.repeat(150));
  const rw = EA.scanBufferForTombstones(bufw, tsw, 100);
  assert.strictEqual(rw.windows, 5, `five windows: ${rw.windows}`);
  const labels = rw.hits.map((h) => h.anchor).sort();
  assert.deepStrictEqual(labels, ['QQ-TBB', 'ZZ-TAB'], 'both anchors found: ' + JSON.stringify(labels));
});

test('fire 604 tombstones: a restore reports the scan it covered, byte for byte', () => {
  const root = f604Root('e');
  try {
    const archiveDir = path.join(root, 'archive');
    const body = 'head ' + 'x'.repeat(200) + ' ZZ-TOMB-ANCHOR-ZZ tail\n';
    const sess = f604Session(root, 'sess604f', [Buffer.from(body)]);
    assert.strictEqual(EA.archiveSession(sess, { slug: 'slug', archiveDir }).ok, true);
    const anchor = 'ZZ-TOMB-ANCHOR-ZZ';
    const ts = { anchors: [{ text: anchor, textLc: anchor.toLowerCase(), target: 'tgt', date: '2026-01-01' }] };
    const back = EA.restoreSession('sess604f', { archiveDir, to: path.join(root, 'to'), tombstones: ts, tombstoneWindowBytes: 64 });
    assert.strictEqual(back.ok, true, String(back.error));
    assert.ok((back.laterRemoved || []).some((h) => h.anchor === anchor), 'the restore finds the anchor: ' + JSON.stringify(back.laterRemoved));
    assert.strictEqual(back.tombstoneScan.bytes, Buffer.byteLength(body), 'the scan covered every byte');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// 29bt fire 604: the refusal reaches the run report with its reason, and the session stays on disk.
test('fire 604 run: a session the restore could not return is reported as failed with its bound, and it stays on disk', () => {
  const { home, proj } = sandbox();
  try {
    seedSession(home, proj, 'sess-bound', 40);
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg(), bounds: { ...EA.RESTORE_BOUNDS, maxGzBytes: 10 } });
    assert.strictEqual(res.archived.length, 0, 'nothing was archived');
    const f = res.failed.find((x) => x.id === 'sess-bound');
    assert.ok(f, 'the session is in the failed list: ' + JSON.stringify(res.failed));
    assert.match(String(f.reason), /compressed bound/, String(f.reason));
    assert.match(EA.runEstateReport(res), /compressed bound/, 'the printed report says why');
    const still = classifySessions({ projectRoot: proj, home, estate: estateCfg() }).sessions.some((s) => s.id === 'sess-bound');
    assert.ok(still, 'the session is still on disk');
  } finally { clean(home, proj); }
});

// 29bt fire 606: two long anchors that share their first 77 characters have the same printed label. Both must be reported, from the scan
// and from a restore.
test('fire 606 labels: two long anchors sharing their first 77 characters are both reported, by the scan and by a restore', () => {
  const head = 'P'.repeat(77);
  const a = head + 'AAA-END';
  const b = head + 'BBB-END';
  const ts = { anchors: [
    { text: a, textLc: a.toLowerCase(), target: 'ta', date: 'd1' },
    { text: b, textLc: b.toLowerCase(), target: 'ta', date: 'd1' },
  ] };
  const buf = Buffer.from(a + ' ' + b);
  const r = EA.scanBufferForTombstones(buf, ts);
  assert.strictEqual(r.hits.length, 2, 'the scan reports both anchors: ' + JSON.stringify(r.hits.map((h) => h.anchor)));
  const root = f604Root('f');
  try {
    const archiveDir = path.join(root, 'archive');
    const sess = f604Session(root, 'sess606a', [Buffer.from(a + ' ' + b + '\n')]);
    assert.strictEqual(EA.archiveSession(sess, { slug: 'slug', archiveDir }).ok, true);
    const back = EA.restoreSession('sess606a', { archiveDir, to: path.join(root, 'to'), tombstones: ts });
    assert.strictEqual(back.ok, true, String(back.error));
    assert.strictEqual((back.laterRemoved || []).length, 2, 'the restore reports both anchors: ' + JSON.stringify(back.laterRemoved));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// the legs the drift pin did not hold. The exact compressed size on both sides, a multi-byte anchor at every window edge,
// a copy longer than its original, and a session the listing alone rules out.
test('bounds: the archive and the restore agree at the exact compressed size', () => {
  const root = f604Root('g');
  try {
    const buf = Buffer.alloc(3000, 'g');
    const gzLen = zlib.gzipSync(buf).length;
    for (const [maxGzBytes, want] of [[gzLen, true], [gzLen - 1, false]]) {
      const B = { ...EA.RESTORE_BOUNDS, maxGzBytes };
      const sid = `sess608g${maxGzBytes}`;
      const sess = f604Session(root, sid, [buf]);
      assert.strictEqual(EA.archiveSession(sess, { slug: 'slug', archiveDir: path.join(root, `a${maxGzBytes}`), bounds: B }).ok, want, `archive side at ${maxGzBytes}`);
      const arch2 = path.join(root, `b${maxGzBytes}`);
      fs.mkdirSync(path.join(arch2, 'slug'), { recursive: true });
      fs.writeFileSync(path.join(arch2, 'slug', `${sid}.jsonl.gz`), zlib.gzipSync(buf));
      assert.strictEqual(EA.restoreSession(sid, { archiveDir: arch2, to: path.join(root, `to${maxGzBytes}`), bounds: B }).ok, want, `restore side at ${maxGzBytes}`);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tombstones: a three-byte anchor is found at every offset, in a window it outgrows', () => {
  const text = String.fromCharCode(0x6f22).repeat(20); // 20 UTF-16 units, 60 UTF-8 bytes
  const ts = { anchors: [{ text, textLc: text, target: 't', date: 'd' }] };
  for (let off = 0; off < 200; off++) {
    const buf = Buffer.concat([Buffer.alloc(off, 0x2e), Buffer.from(text), Buffer.alloc(200, 0x2e)]);
    assert.strictEqual(EA.scanBufferForTombstones(buf, ts, 16).hits.length, 1, `offset ${off}`);
  }
});

test('archive: a copy that inflates past its original is refused by the bounded verify', () => {
  const root = f604Root('i');
  try {
    const sess = f604Session(root, 'sess608i', [Buffer.alloc(1000, 'i')]);
    const r = EA.archiveSession(sess, { slug: 'slug', archiveDir: path.join(root, 'archive'), gzip: (b) => zlib.gzipSync(Buffer.concat([b, b])) });
    assert.strictEqual(r.ok, false);
    assert.match(String(r.reason), /archive failed/, String(r.reason)); // an unbounded gunzip reads the whole copy and reports a mismatch instead
    assert.ok(sess.files.every((f) => fs.existsSync(f.path)), 'the original stays');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('archive: a session the listing alone rules out is refused before any gzip', () => {
  const root = f604Root('h');
  try {
    const sess = f604Session(root, 'sess608h', [Buffer.alloc(5000, 'h')]);
    const r = EA.archiveSession(sess, { slug: 'slug', archiveDir: path.join(root, 'archive'), bounds: { ...EA.RESTORE_BOUNDS, floorBytes: 100, ceilBytes: 100 }, gzip: () => { throw new Error('gzip ran'); } });
    assert.strictEqual(r.ok, false);
    assert.match(String(r.reason), /inflates to/, String(r.reason));
    assert.ok(sess.files.every((f) => fs.existsSync(f.path)), 'the original stays');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ── fire 619: the indexed tombstone search (text-index.mjs) ────────────────
// The reference below is the pre-619 matchTombstones: an includes() per anchor
// over the lowered window. The differential holds the indexed version to it,
// hit for hit and in the same order.
import { matchTombstones as mt619 } from './estate-archive.mjs';

function refMatch619(text, tombstones) {
  const anchors = tombstones && Array.isArray(tombstones.anchors) ? tombstones.anchors : [];
  const hay = String(text || '').toLowerCase();
  if (!anchors.length || !hay) return [];
  const hits = [];
  for (const a of anchors) {
    if (a.textLc && hay.includes(a.textLc)) {
      hits.push({ anchor: a.text.length > 80 ? `${a.text.slice(0, 77)}...` : a.text, identity: JSON.stringify([a.textLc, a.target, a.date]), target: a.target, date: a.date });
    }
  }
  return hits;
}

test('fire 619 differential: matchTombstones equals the includes() reference hit for hit, in order, short and long anchors alike', () => {
  let seed = 619;
  const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) | 0; return (seed >>> 8) / 16777216; };
  const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
  const pieces = ['aaaa', 'aaa', 'ab', 'the plan', 'anc-1-zz', 'x', 'é', ' ', 'the-plan', 'aaaaa', 'zzzz', 'bb bb'];
  for (let round = 0; round < 200; round++) {
    const anchors = [];
    const n = Math.floor(rnd() * 8);
    for (let i = 0; i < n; i++) {
      const textLc = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(pieces)).join('').toLowerCase();
      anchors.push({ text: textLc.toUpperCase(), textLc, target: `t${i}`, date: `d${i % 2}` });
    }
    if (rnd() < 0.2) anchors.push({ text: '', textLc: '', target: 'empty', date: 'd' });
    const text = Array.from({ length: 1 + Math.floor(rnd() * 20) }, () => pick(pieces)).join(pick(['', ' ', '\n']));
    const tomb = { anchors };
    assert.deepStrictEqual(mt619(text, tomb), refMatch619(text, tomb), `round ${round} text=${JSON.stringify(text)}`);
  }
});

test('fire 619 counted: an anchor whose prefix is absent costs no lookup, and a present one stops at its first hit', () => {
  // 2100 anchors clear the index gate; the one present prefix occurs once, so its bucket is walked
  const text = 'the filler text ' + 'q'.repeat(100000);
  const absent = Array.from({ length: 2100 }, (_, i) => ({ text: `anc-${i}-zz`, textLc: `anc-${i}-zz`, target: 't', date: 'd' }));
  const present = { text: 'filler text', textLc: 'filler text', target: 'p', date: 'd' };
  const c = { visits: 0 };
  const hits = mt619(text, { anchors: [...absent, present] }, c);
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].anchor, 'filler text');
  assert.ok(c.visits > 0, 'the indexed lookup is wired: the counter moved');
  assert.ok(c.visits <= 10, `visits ${c.visits}: 2000 absent anchors must add none, the present one stops at its first position`);
});

// Under the gate: a window with fewer anchors than the index gate builds no index at all.
test('a window with fewer anchors than the index gate builds no index', () => {
  const text = 'the filler text '.repeat(5000);
  const tomb = { anchors: Array.from({ length: 10 }, (_, i) => ({ text: `anc-${i}`, textLc: `anc-${i}`, target: 't', date: 'd' })) };
  const c = { positions: 0, visits: 0 };
  assert.deepStrictEqual(mt619(text, tomb, c), []);
  assert.strictEqual(c.positions, 0, 'no index was built');
  assert.strictEqual(c.visits, 0);
});

// At the index gate (2,048 anchors) the indexed tombstone search must return the hits the includes() reference returns, in the same order.
test('fire 628 at 2048 anchors, matchTombstones returns the hits the includes() reference returns, in the same order', () => {
  const anchors = [];
  for (let i = 0; i < 2100; i++) anchors.push({ text: `Anchor ${i}`, textLc: `anchor ${i}`, target: `t${i}`, date: 'd' });
  const text = ['filler line one', 'the ANCHOR 7 is here', 'and anchor 1500 too', 'anchor 2099', 'nothing matches here'].join('\n');
  const tomb = { anchors };
  const got = mt619(text, tomb);
  const want = refMatch619(text, tomb);
  assert.ok(want.length >= 3, `the reference finds the planted anchors: ${want.length}`);
  assert.deepStrictEqual(got, want);
});

// 917 SWEEP (the class "a gate reads could-not-read as nothing to protect"): chJournalGuard read a CoalHearth journal that EXISTS
// but does not parse (a torn write, a hand edit) as "no session in progress", so the newest session banded WARM and the archive
// (copy, then DELETE) could take a live transcript. A journal it cannot judge now counts as in progress, dated by the file's own
// mtime: a fresh one protects the newest unit, a stale one (a months-old leftover) freezes nothing, as an in_progress journal does.
for (const [name, bytes] of [['a torn write', '{"status":"in_progr'], ['not a JSON object', '["in_progress"]']]) {
  test(`917 sweep: a FRESH CoalHearth journal that does not parse (${name}) protects the newest session, as an in-progress one does`, () => {
    const { home, proj } = sandbox();
    try {
      seedSession(home, proj, 'sess-idle', 40);
      seedSession(home, proj, 'sess-older', 100);
      write(path.join(proj, '.claude', 'coalhearth', 'session_handoff.json'), bytes);
      const band = Object.fromEntries(classifySessions({ projectRoot: proj, home, estate: estateCfg() }).sessions.map((s) => [s.id, s.band]));
      assert.strictEqual(band['sess-idle'], 'active', 'a journal it cannot judge protects the newest unit (fail toward protecting)');
      assert.strictEqual(band['sess-older'], 'warm', 'older units still archive');
      assert.strictEqual(chJournalGuard(proj).inProgress, true);
    } finally { clean(home, proj); }
  });
}
test('917 sweep: a STALE CoalHearth journal that does not parse blocks nothing (a months-old leftover never freezes archiving)', () => {
  const { home, proj } = sandbox();
  try {
    seedSession(home, proj, 'sess-idle', 40);
    const j = path.join(proj, '.claude', 'coalhearth', 'session_handoff.json');
    write(j, '{"status":"in_progr');
    ageFile(j, 40);
    const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
    assert.strictEqual(c.sessions.find((s) => s.id === 'sess-idle').band, 'warm');
  } finally { clean(home, proj); }
});

// T76-1 (INSPECT 920): chJournalGuard read the journal's CONTENT through a handle but its AGE by a second stat of the NAME, so a file
// renamed over the name in between dated the read content with the other file's mtime (a 30-day-old copy made a FRESH torn journal
// read as stale, and the newest session lost its protection before the archive's copy-then-DELETE). The age now comes from the same
// handle. Seam: the swap lands when the guard closes the handle it read (after the read, before any later stat), on both trees.
test('T76-1: a journal swapped for an old file right after its read is dated by the file that was READ, not the one swapped in', () => {
  const { home, proj } = sandbox();
  try {
    const dir = path.join(proj, '.claude', 'coalhearth');
    const p = path.join(dir, 'session_handoff.json');
    write(p, '{"status":"in_progr'); // a torn, FRESH journal: counts as in progress, dated by its mtime
    const old = path.join(dir, 'old-copy.json');
    write(old, '{"status":"done"}');
    const thirty = (Date.now() - 30 * 86400000) / 1000;
    fs.utimesSync(old, thirty, thirty);
    const readMtime = fs.statSync(p).mtimeMs; // E1 NIT #17: the read file's own mtime, captured before the swap
    const target = path.resolve(p);
    const realOpen = fs.openSync;
    const realClose = fs.closeSync;
    const fds = new Set();
    let swapped = false;
    fs.openSync = function (q, ...rest) { const fd = realOpen.call(fs, q, ...rest); if (path.resolve(String(q)) === target) fds.add(fd); return fd; };
    fs.closeSync = function (fd) { const r = realClose.call(fs, fd); if (!swapped && fds.has(fd)) { swapped = true; fs.renameSync(old, p); } return r; };
    let g;
    try { g = chJournalGuard(proj); } finally { fs.openSync = realOpen; fs.closeSync = realClose; }
    assert.ok(swapped, 'the seam fired');
    assert.strictEqual(g.inProgress, true);
    assert.strictEqual(g.mtimeMs, readMtime, `the age is the read file's, not the swapped-in file's (${g.mtimeMs} vs ${readMtime})`);
  } finally { clean(home, proj); }
});

// T-31A-Cv-2, the estate half (ORDER 1037, item 2 (v); node/runtime.md §5, testing.md's interrupted-write MUST): the key-resolved
// marker is written through a temp and a rename in its own folder (one folder, so the rename never crosses a device), never in
// place. A write that lands half its bytes and then throws must leave the marker that was there, readable.
test('T-31A-Cv-2: an interrupted key-resolved marker write keeps the marker that was there (never torn in place)', (t) => {
  const { home, proj } = sandbox();
  try {
    writeEstateKeyResolvedState(true, home);
    const orig = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', function (target, data, ...rest) {
      if (typeof data === 'string' && data.includes('"resolved"')) {
        orig.call(fs, target, data.slice(0, Math.floor(data.length / 2)), ...rest);
        const e = new Error('injected EIO mid-write'); e.code = 'EIO'; throw e;
      }
      return orig.call(fs, target, data, ...rest);
    });
    writeEstateKeyResolvedState(false, home); // fail-silent by contract: it never throws
    t.mock.restoreAll();
    assert.strictEqual(readEstateKeyResolvedState(home), true, 'the marker that was there survives a torn write');
    const dir = path.join(home, '.claude', 'coal', 'coalwash');
    assert.deepStrictEqual(fs.readdirSync(dir).filter((n) => n.startsWith('estate-cleanup-key.json') && n !== 'estate-cleanup-key.json'), [], 'no temp is left beside the marker');
  } finally { clean(home, proj); }
});

// F-1106-1, fourth site (archiveSession's delete loop). A failed removal is counted as deleted only when a metadata read
// says the path is gone (lstat throws ENOENT). fs.existsSync answers "not there" on ANY failed access, so these tests stub
// it to answer false while the original really stands. The control removes the file for real before throwing.
function deleteLoopSession(t) {
  const { home, proj } = sandbox();
  t.after(() => clean(home, proj));
  const files = seedSession(home, proj, 'sess-warm', 30);
  const c = classifySessions({ projectRoot: proj, home, estate: estateCfg() });
  const sess = c.sessions.find((s) => s.id === 'sess-warm');
  return { files, sess, slug: c.slug, archiveDir: path.join(home, 'arch') };
}

test('F-1106-1 delete loop: a removal that throws while the original STANDS is reported failed, even when existsSync answers false', (t) => {
  const { files, sess, slug, archiveDir } = deleteLoopSession(t);
  const origRm = fs.rmSync; const origEx = fs.existsSync;
  fs.rmSync = (p, ...rest) => {
    if (String(p) === files.jsonl) { const e = new Error('EIO: i/o error'); e.code = 'EIO'; throw e; }
    return origRm.call(fs, p, ...rest);
  };
  fs.existsSync = (p) => (String(p) === files.jsonl ? false : origEx.call(fs, p));
  let r;
  try { r = archiveSession(sess, { slug, archiveDir, gzip: zlib.gzipSync }); } finally { fs.rmSync = origRm; fs.existsSync = origEx; }
  assert.strictEqual(r.ok, true, r.reason);
  assert.ok(fs.existsSync(files.jsonl), 'the original still stands on disk');
  assert.ok(r.deleteFailed.some((rel) => rel.endsWith('sess-warm.jsonl')), `failed delete reported: ${JSON.stringify(r.deleteFailed)}`);
  assert.strictEqual(r.deleted, 2, 'the two other originals are counted as deleted; the stuck one is not');
});

test('F-1106-1 delete loop: a removal that throws and whose lstat fails with a code other than ENOENT is reported failed', (t) => {
  const { files, sess, slug, archiveDir } = deleteLoopSession(t);
  const origRm = fs.rmSync; const origEx = fs.existsSync; const origLs = fs.lstatSync;
  fs.rmSync = (p, ...rest) => {
    if (String(p) === files.jsonl) { const e = new Error('EIO: i/o error'); e.code = 'EIO'; throw e; }
    return origRm.call(fs, p, ...rest);
  };
  fs.existsSync = (p) => (String(p) === files.jsonl ? false : origEx.call(fs, p));
  fs.lstatSync = (p, ...rest) => {
    if (String(p) === files.jsonl) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; }
    return origLs.call(fs, p, ...rest);
  };
  let r;
  try { r = archiveSession(sess, { slug, archiveDir, gzip: zlib.gzipSync }); } finally { fs.rmSync = origRm; fs.existsSync = origEx; fs.lstatSync = origLs; }
  assert.strictEqual(r.ok, true, r.reason);
  assert.ok(r.deleteFailed.some((rel) => rel.endsWith('sess-warm.jsonl')), `an lstat error other than ENOENT counts as not removed: ${JSON.stringify(r.deleteFailed)}`);
  assert.strictEqual(r.deleted, 2);
});

test('F-1106-1 delete loop control: a removal that throws AFTER the file is gone is counted as deleted (lstat ENOENT)', (t) => {
  const { files, sess, slug, archiveDir } = deleteLoopSession(t);
  const origRm = fs.rmSync;
  fs.rmSync = (p, ...rest) => {
    if (String(p) === files.jsonl) {
      origRm.call(fs, p, ...rest);
      const e = new Error('EIO: reported after the unlink'); e.code = 'EIO'; throw e;
    }
    return origRm.call(fs, p, ...rest);
  };
  let r;
  try { r = archiveSession(sess, { slug, archiveDir, gzip: zlib.gzipSync }); } finally { fs.rmSync = origRm; }
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(fs.existsSync(files.jsonl), false, 'the original really is gone');
  assert.ok(!r.deleteFailed.some((rel) => rel.endsWith('sess-warm.jsonl')), 'a gone file is not reported failed');
  assert.strictEqual(r.deleted, 3);
});

// F1 (order 1134): a session whose original could not be removed is NAMED in the estate report, is not counted as freed,
// and (cold) gets no destroyed-cold record while the original stands. A later run finishes the job. The removal is stubbed to
// throw EIO for the transcript only; lstat stays real, so the file really stands after the failed removal.
function stuckRun({ age = 40, deleteCold = false, stuck = true, extra = null } = {}) {
  const { home, proj } = sandbox();
  const files = seedSession(home, proj, 'sess-stuck', age);
  if (extra) seedSession(home, proj, 'sess-ok', extra);
  const origRm = fs.rmSync;
  if (stuck) {
    fs.rmSync = (p, ...rest) => {
      if (String(p) === files.jsonl) { const e = new Error('EIO: i/o error'); e.code = 'EIO'; throw e; }
      return origRm.call(fs, p, ...rest);
    };
  }
  let res;
  try { res = runEstate({ projectRoot: proj, home, estate: estateCfg({ deleteCold }) }); } finally { fs.rmSync = origRm; }
  return { home, proj, files, res, deathLog: path.join(res.archiveDir, ccProjectSlug(proj), 'death.log') };
}

test('F1 report: a warm session whose original could not be removed is named as NOT-DELETED, not counted as freed', (t) => {
  const { home, proj, files, res } = stuckRun();
  t.after(() => clean(home, proj));
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.ok(fs.existsSync(files.jsonl), 'the stuck original still stands on disk');
  const rep = runEstateReport(res);
  assert.ok(rep.includes('NOT-DELETED sess-stuck: 1 original(s) could not be removed'), rep);
  assert.ok(rep.includes('the next estate-run tries again'), `the transcript stands, so a retry is promised: ${rep}`);
  assert.strictEqual(res.bytesFreed, 0, 'a session with a stuck original adds nothing to freed');
});

test('F1 report: a cold session (deleteCold) whose original stands writes NO destroyed-cold record and is named NOT-DELETED', (t) => {
  const { home, proj, files, res, deathLog } = stuckRun({ age: 200, deleteCold: true });
  t.after(() => clean(home, proj));
  assert.ok(fs.existsSync(files.jsonl), 'the stuck original still stands on disk');
  const rep = runEstateReport(res);
  assert.ok(rep.includes('NOT-DELETED sess-stuck'), rep);
  const log = fs.existsSync(deathLog) ? fs.readFileSync(deathLog, 'utf8') : '';
  assert.ok(!log.includes('destroyed-cold sess-stuck'), `no destroyed record while the original stands: ${log}`);
  assert.strictEqual(res.bytesFreed, 0);
});

test('F1 report: two sessions, one stuck: the other is freed as before and only the stuck one is named', (t) => {
  const { home, proj, files, res } = stuckRun({ extra: 41 });
  t.after(() => clean(home, proj));
  const ok = res.archived.find((a) => a.id === 'sess-ok');
  assert.ok(ok, JSON.stringify(res.archived.map((a) => a.id)));
  assert.strictEqual(res.bytesFreed, ok.bytes, 'freed counts only the session whose originals all went');
  const rep = runEstateReport(res);
  assert.ok(rep.includes('NOT-DELETED sess-stuck'), rep);
  assert.ok(!rep.includes('NOT-DELETED sess-ok'), rep);
  assert.ok(fs.existsSync(files.jsonl), 'the stuck original stands');
});

// F-A (order 1140): the transcript is the one thing a later run lists a session by. A stuck original that is NOT the transcript is
// left behind when the transcript is removed, so the line must not promise a retry for it; it says so and says it can be removed by hand.
test('F-A words: a stuck original that is not the transcript is not promised a retry; the line says it stays and can be removed by hand', (t) => {
  const { home, proj } = sandbox();
  t.after(() => clean(home, proj));
  const files = seedSession(home, proj, 'sess-meta', 40);
  const origRm = fs.rmSync;
  fs.rmSync = (p, ...rest) => {
    if (String(p) === files.meta) { const e = new Error('EIO: i/o error'); e.code = 'EIO'; throw e; }
    return origRm.call(fs, p, ...rest);
  };
  let res;
  try { res = runEstate({ projectRoot: proj, home, estate: estateCfg() }); } finally { fs.rmSync = origRm; }
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(fs.existsSync(files.jsonl), false, 'the transcript was removed');
  assert.ok(fs.existsSync(files.meta), 'the metadata file stands');
  const rep = runEstateReport(res);
  assert.ok(rep.includes('NOT-DELETED sess-meta: 1 original(s) could not be removed'), rep);
  assert.ok(!rep.includes('tries again'), `the line must not promise a retry a later run will not make: ${rep}`);
  assert.ok(rep.includes('will not retry') && rep.includes('by hand'), rep);
});

// F-C (order 1140): the run budget counts every archived session's bytes, stuck or not. A stuck session adds 0 to freed, so a
// budget on freed bytes would let the next session through; this test pins the budget on what the run processed.
test('F-C budget: a stuck session still counts its bytes against maxBytesPerRun, so the next session is deferred', (t) => {
  const { home, proj } = sandbox();
  t.after(() => clean(home, proj));
  const a = seedSession(home, proj, 'sess-b1', 40);
  const b = seedSession(home, proj, 'sess-b2', 40);
  const origRm = fs.rmSync;
  fs.rmSync = (p, ...rest) => {
    if (String(p) === a.jsonl || String(p) === b.jsonl) { const e = new Error('EIO: i/o error'); e.code = 'EIO'; throw e; }
    return origRm.call(fs, p, ...rest);
  };
  let res;
  try { res = runEstate({ projectRoot: proj, home, estate: estateCfg({ runBudget: { maxSessionsPerRun: 100000, maxBytesPerRun: 1 } }) }); } finally { fs.rmSync = origRm; }
  assert.strictEqual(res.archived.length, 1, 'one unit before the byte budget bites, stuck or not');
  assert.strictEqual(res.budgetDeferred, 1, 'the second session is deferred');
  assert.strictEqual(res.budgetReached, true);
});

test('F1 later run: the next estate-run retries a stuck cold original, deletes it, and only then writes destroyed-cold', (t) => {
  const first = stuckRun({ age: 200, deleteCold: true });
  const { home, proj, files, deathLog } = first;
  t.after(() => clean(home, proj));
  assert.ok(fs.existsSync(files.jsonl), 'run 1 left the original standing');
  assert.ok(!fs.existsSync(deathLog) || !fs.readFileSync(deathLog, 'utf8').includes('destroyed-cold sess-stuck'), 'run 1 wrote no destroyed record');
  const res2 = runEstate({ projectRoot: proj, home, estate: estateCfg({ deleteCold: true }) });
  assert.strictEqual(res2.ok, true, JSON.stringify(res2));
  assert.ok(!fs.existsSync(files.jsonl), 'run 2 removed the original');
  assert.ok(!runEstateReport(res2).includes('NOT-DELETED'), 'run 2 reports no leftover');
  assert.ok(res2.bytesFreed > 0, 'run 2 counts the freed bytes');
  const log = fs.readFileSync(deathLog, 'utf8');
  assert.ok(log.includes('destroyed-cold sess-stuck'), 'the destroyed record is written by the run that destroyed it');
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

test('estate-restore: a file it cannot write whole is refused with the reason, nothing stands at the target, and a later restore writes it whole', () => {
  const { home, proj } = sandbox();
  const stand = simulatedFailingWrite({ match: (p) => /sess-warm\.jsonl\.[0-9a-f]+\.coalwash-tmp$/.test(p), failAfter: 10, failingOpens: 1 });
  try {
    const files = seedSession(home, proj, 'sess-warm', 30);
    const orig = fs.readFileSync(files.jsonl);
    const res = runEstate({ projectRoot: proj, home, estate: estateCfg() });
    const to = path.join(home, 'restore-target');
    const r = restoreSession('sess-warm', { archiveDir: res.archiveDir, to });
    assert.ok(stand.state.calls >= 1, 'the simulated stop was called');
    assert.strictEqual(r.ok, false, JSON.stringify(r));
    assert.match(String(r.error), /restore failed on sess-warm\.jsonl/, 'the refusal names the file');
    assert.strictEqual(fs.existsSync(path.join(to, 'sess-warm.jsonl')), false, 'nothing stands at the target');
    stand.restore();
    const r2 = restoreSession('sess-warm', { archiveDir: res.archiveDir, to: path.join(home, 'restore-target-2') });
    assert.strictEqual(r2.ok, true, JSON.stringify(r2));
    assert.ok(fs.readFileSync(path.join(r2.dir, 'sess-warm.jsonl')).equals(orig), 'a later restore is byte-exact');
  } finally { stand.restore(); clean(home, proj); }
});
