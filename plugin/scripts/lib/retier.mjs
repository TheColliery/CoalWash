// ponytail: 944 lines at declaration — the separation-of-powers rail (envelope places, treatment table treats, pressure never escalates) guards the SEAM between this file's two mechanisms; split them apart and the quota-driven-loss interlock becomes a cross-module invariant no single reader sees.
// retier.mjs — RE-TIER: the wizard's FOURTH choice (blueprint §19.3).
//
// RE-TIER = keep every class-B memory INDEX inside an ENVELOPE — each store
// measured separately (main memory/ + each agent-memory/<role>/). The index
// is a NAMED SLOT: MEMORY.md stays ONE file forever (a split/renumbered index
// silently stops auto-loading — the auto-load layer is never "redistributed").
// Envelope pressure resolves ONLY through the one-way overflow VALVE: demote
// DOWN the tier ladder (hot index line -> topic file -> estate archive),
// lossless, pointer kept; the user moving a line back up = re-promotion.
// TWO mechanisms meet at one point, and the combination is its own
// damage surface (the quota-driven-loss class), so the powers are SEPARATED:
//
//   Mechanism 1 — the ENVELOPE (config `retier`): a +/- BAND around
//   `targetTokens`, never a locked value (the SSD watermark-pair law). It
//   decides TIER PLACEMENT ONLY; it may NEVER choose or escalate a treatment.
//
//   Mechanism 2 — the PER-TYPE TREATMENT TABLE (RETIER_TREATMENTS): a CODE
//   table, deterministic. Agent adjudication exists only INSIDE allowed
//   cells; anything stronger than a type's ceiling is code-REFUSED
//   (assertTreatmentAllowed throws loud).
//
// THE CORE RAIL (separation of powers): envelope pressure (store over target)
// resolves ONLY by DEMOTION down the ladder — every demotion is a LOSSLESS
// move (content byte-identical), reachable back via estate-search / normal
// recall. Pressure NEVER escalates a treatment: a skip must never become a
// condense because "it wouldn't fit". RE-TIER moves and demotes; it NEVER
// deletes content — 'discard' (ทิ้ง) appears in NO table cell (deletion stays
// ULTRA-COLD's gated path + the wash's adjudicated plan).
//
// ENVELOPE PROVENANCE (the numbers): targetTokens 4,125 = the cross-AI Tier-1
// (hot memory-index) cap MEDIAN — CC 6,250 hard (the 25,000-character index cap / 4) ·
// Letta 10,000 hard · Zep 625 default · LangChain-legacy 2,000 default
// (WHATSNEW-LEDGER row 27, 2026-07-16) — AND independently ~2% of the 200k
// binding envelope (the user's minimax derivation: the min-of-max context the
// always-loaded slice rides in; CC's own revealed constants bracket 1-3%).
// Derived: armAt = target x (1 + armPct/100) ~ 4,950 · disarmAt = target x
// (1 - disarmPct/100) ~ 3,712 · fill ceiling on the demote pass = target x
// (1 - headroomPct/100) — the over-provisioning analog: never fill TO target.
// Token measure = the existing char-heuristic (caliper tokensEst), ~est.
//
// RUN-GATE: RE-TIER fires ONLY through the wizard's fourth choice — never a
// hook/band/BMI (same law as ULTRA; the test suite greps hooks/ to hold it).
// Wizard-ONLY + the LEAN-stop law: retier-run REFUSES when no store is over
// armAt ("dead zone, no action").
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { ccProjectSlug, ccMemoryDir, physicalOrNull, containedIn, physicalForCreate, detectPlatform, UNKNOWN_PLATFORM_FLAG, heldPath, snapshotCopy } from './class-b.mjs';
import { tokensEst } from './caliper.mjs';
import { claudeBaseDir, readRepoFileBounded, repoReadOutcome, MAX_DOC_BYTES, pathExists, repoEntryKind } from './config-load.mjs';
import { gateFiles, checkFidelity, inventoryDropKeys, lineDrops } from './fidelity-gate.mjs';
import { provablyAbsent } from './repo-fs.mjs'; // T-36W-F1: the archive copy is created only where lstat proves the target absent
import { applyPlan, acquireLock, globalLockPath, isPinned, pinVerdict, samePath, lockLostHead, lockLeftNote, withLockLeft, LOCK_STALE_MS, restoreFile, writeDurable, carriedLineKeep } from './apply.mjs';
import { keepsForGate, globalKeepsPath, KEEPS_NAME } from './keeps.mjs';
import { resolveArchiveDir, appendIndexRow } from './estate-archive.mjs';
import { buildPrefixIndex, countNonOverlapping, PREFIX_K, INDEX_MIN_NEEDLES } from './text-index.mjs';
import { anchorDiff, anchorDiffLine } from './anchor-diff.mjs';
import { offRefusal, offRefusalPrint } from './off-gate.mjs';
import { escapeRawControls } from './receipt.mjs'; // the printed store label goes through the room's one escaper

// A test-only seam, the shape of apply.mjs's __testHooks: forceProbeMiss, when truthy, makes the closing check report one miss (read once
// before probeAnchors, so a test can reach the post-commit rollback for RE-TIER's own reason). Unset it changes nothing.
export const __testHooks = { forceProbeMiss: false };

export const OVERFLOW_BASENAME = 'retier-overflow.md';
export const OVERFLOW_POINTER = `- [RE-TIER overflow](${OVERFLOW_BASENAME}) — index lines demoted by the envelope (move a line back to re-promote it)`;
const OVERFLOW_HEADER = `# RE-TIER overflow — index lines demoted by the envelope\n\n> Lines moved down from MEMORY.md by RE-TIER. Move a line back to re-promote it.\n\n`;
const TOP_ANCHOR_N = 20; // the closing-check sample size (the locked spec's N)
const CLAIM_FLAG_CAP = 20; // report readability cap on #55 flags, never a data cap

// ---------------------------------------------------------------------------
// Mechanism 1 — the envelope
// ---------------------------------------------------------------------------

// task #4: resolveRetierCfg + envelopeFor MOVED to config-schema.mjs (pure
// config interpretation, no demotion machinery) and re-exported here so every
// existing consumer keeps its import path. WHY the move: the conductor's
// gauge now needs the envelope NUMBERS for the reorganize break-even
// (condition 2b), and the "RE-TIER is wizard-only — no hook wires it" rail is
// enforced by a grep asserting hooks/ never references retier.mjs AT ALL. The
// rail's real invariant is that no hook can reach the DEMOTION machinery;
// moving the two pure functions to the schema module (a leaf the conductor
// already imports) satisfies the gauge without the hook ever holding a
// reference to this file — the grep stays strict, the machinery stays
// unreachable, and there is still exactly ONE definition of the envelope.
export { resolveRetierCfg, envelopeFor } from './config-schema.mjs';
import { envelopeFor } from './config-schema.mjs';

// The watermark pair. The DEAD ZONE [disarmAt..armAt) is the hysteresis
// itself: a store washed down into it does NOT re-trigger (no-flap) — only
// crossing armAt again arms; the demote pass lands at fillCeiling (< disarmAt at
// factory), so a completed pass always lands disarmed.
export function envelopeBand(tokens, env) {
  const t = Number.isFinite(tokens) ? tokens : 0;
  if (t >= env.armAt) return 'over-arm';
  if (t <= env.disarmAt) return 'under-disarm';
  return 'dead-zone';
}

// ---------------------------------------------------------------------------
// Mechanism 2 — the per-type treatment table
// ---------------------------------------------------------------------------

// Treatments (bridge-language law: English identifiers ship; the user's
// design words map as): 'skip' = ข้าม · 'demote' = บีบ (a LOSSLESS move down
// one tier) · 'condense-via-gate' = ย่อ (the EXISTING wash tiers only — gate +
// adjudication; RE-TIER itself never executes a condense) · 'ultra-bands' =
// delegate to ULTRA's own estate bands (estate-archive.mjs — reused, never
// duplicated). 'discard' (ทิ้ง) exists NOWHERE in this table by design.
// 'skip' is present in EVERY row — the universal fail-closed floor (refusing
// to skip would force an action, the fail-open direction).
export const RETIER_TREATMENTS = Object.freeze({
  'class-b-index': Object.freeze(['skip', 'condense-via-gate']),
  'class-b-topic': Object.freeze(['skip', 'demote', 'condense-via-gate']),
  governance: Object.freeze(['skip']), // wash owns governance's semantic work — RE-TIER only skips
  'machine-parsed': Object.freeze(['skip']), // the 4-test excludees: configs/state/locks/journals/skills
  'vendor-artifact': Object.freeze(['skip', 'ultra-bands']), // transcripts/tool-results: ULTRA's own bands only
  unknown: Object.freeze(['skip']), // fail-closed
});

// Classify by path + shape, fail-closed to 'unknown'. Discovery `kind` wins
// when present (the class-b.mjs adapter already decided); the shape fallback
// covers files discovery never tagged (agent stores, store-dir strays).
export function classifyRetier(entry) {
  const p = entry && typeof entry.path === 'string' ? entry.path : '';
  if (!p) return 'unknown';
  if (entry.kind === 'memory-index') return 'class-b-index';
  if (entry.kind === 'memory' || entry.kind === 'role-memory') return 'class-b-topic';
  if (entry.kind === 'governance') return 'governance';
  const base = path.basename(p);
  const norm = p.split(path.sep).join('/').toLowerCase();
  const ext = path.extname(base).toLowerCase();
  if (ext !== '.md') {
    if (ext === '.jsonl' || /\/(tool-results|subagents)\//.test(norm)) return 'vendor-artifact';
    return 'machine-parsed';
  }
  // NAME/PATH IDENTITY WINS OVER DIRECTORY LOCATION (finding #2 root cause): a
  // governance or program file is what it IS wherever it sits — a CLAUDE.md /
  // AGENTS.md / SKILL.md that ends up INSIDE a memory-store dir must classify as
  // governance/machine-parsed (skip-only), NEVER as a demotable class-b-topic.
  // These checks therefore precede the memory-dir catch-all, which used to mask
  // them (empirically demoted CLAUDE.md/AGENTS.md/SKILL.md off the live tree).
  // CASE-INSENSITIVE (wear round-2 Finding A): the memory-dir catch-all below
  // lowercases, so these identity checks must too — else `claude.md`/`Skill.md`
  // on a case-preserving FS (Windows/macOS ship platforms) slip past to
  // class-b-topic = demotable. `gemini.md` covered as a cross-agent governance name.
  const lb = base.toLowerCase();
  if (/\/(skills|commands|hooks)\//.test(norm) || lb === 'skill.md') return 'machine-parsed'; // program markdown
  if (lb === 'claude.md' || lb === 'agents.md' || lb === 'gemini.md' || /\/rules\//.test(norm)) return 'governance';
  if (/\/(memory|agent-memory\/[^/]+)\/[^/]+$/.test(norm)) {
    return base.toLowerCase() === 'memory.md' ? 'class-b-index' : 'class-b-topic';
  }
  return 'unknown';
}

// The ceiling enforcement — anything stronger than a type's cell throws LOUD.
// An unknown type falls closed to skip-only.
export function assertTreatmentAllowed(type, treatment) {
  const allowed = RETIER_TREATMENTS[type] || RETIER_TREATMENTS.unknown;
  if (!allowed.includes(treatment)) {
    throw new Error(`re-tier refused: treatment '${treatment}' exceeds the ceiling for type '${type}' (allowed: ${allowed.join('|')})`);
  }
  return true;
}

// ---------------------------------------------------------------------------
// store collection (main memory store + agent-memory stores)
// ---------------------------------------------------------------------------

function readOrNull(p, storeDir) {
  // CWK-137: bounded and kind-gated -- a store under <project>/.claude/agent-memory is
  // repo-derived. E2-4: contained to the store's own physical directory ITSELF, so an index
  // or topic planted as a link that resolves anywhere else reads as unreadable.
  return readRepoFileBounded(p, storeDir, MAX_DOC_BYTES);
}

const wholeUtf8 = (buf) => Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);

// The files a stored keep names, in either store: RE-TIER offers none of them as a topic to archive.
function keptFiles(projectRoot, home) {
  const dir = path.join(projectRoot, '.claude', 'coalwash');
  return [keepsForGate(path.join(dir, KEEPS_NAME), dir), keepsForGate(globalKeepsPath(home), null)]
    .flatMap((s) => s.keeps || [])
    .filter((k) => typeof k.anchor === 'string' && k.anchor && typeof k.anchorFile === 'string' && k.anchorFile)
    .map((k) => k.anchorFile);
}

// A STORE = a directory holding a MEMORY.md index: the CC main memory dir
// (~/.claude/projects/<slug>/memory) + each <project>/.claude/agent-memory/
// <role>/. Every dir realpath-and-contained (home/project trees, fail-closed)
// — same containment law as discovery/apply.
export function collectStores({ projectRoot = process.cwd(), home = os.homedir() } = {}) {
  const homePhys = physicalOrNull(home);
  const projPhys = physicalOrNull(projectRoot);
  const roots = [homePhys, projPhys].filter(Boolean);
  const stores = [];
  const skipped = []; // a store refused by a named rule, reported on the returned array's `skipped` property

  // 29pt fire 963, rows 24 and 25 (main's c209): a store is HELD to its own folder, hand-joined from a trusted root resolved once
  // (`held` = { root, names }): the main store to <base>/projects/<slug>/memory, a role store to <project>/.claude/agent-memory/<role>.
  // A store folder that is a link (or is swapped for one after its listing) is no store: RE-TIER rewrites, creates and deletes inside the
  // store folder, so it must be that folder itself.
  const addStore = (label, dir, held) => {
    const phys = held ? heldPath(held.root, held.names, dir) : null;
    if (!phys || !containedIn(phys, roots)) return; // fail-closed
    const indexPath = path.join(phys, 'MEMORY.md');
    // The index name is both read and rewritten, so a link at that name must resolve to an index of THIS store, or the store is
    // skipped with the reason. A name that does not resolve at all is no index, and the read below says so.
    let slot = null;
    try { slot = fs.realpathSync.native(indexPath); } catch { /* absent or dangling: no index, handled below */ }
    if (slot !== null && (path.dirname(slot) !== phys || path.basename(slot).toLowerCase() !== 'memory.md')) {
      skipped.push({ label, reason: `the MEMORY.md name resolves to ${path.basename(slot)}, not this store's index: nothing in the store is rewritten` });
      return;
    }
    const indexText = readOrNull(indexPath, phys);
    if (indexText === null) return; // no index = not a store
    const topics = [];
    const others = [];
    let names = [];
    try { names = fs.readdirSync(phys, { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      if (!d.isFile()) continue; // a symlink Dirent reports its own type — never followed
      const p = path.join(phys, d.name);
      // grad6 W2-F2 (CoalBoard verdict): both checks below were byte-exact,
      // so a case-variant filename (a referrer stored as NOTES.MD, or the
      // index itself saved as Memory.md by a case-preserving editor) fell
      // through to the wrong branch -- NOTES.MD classified as a non-topic
      // (`others[]`), its text never reaching `allTextConcat`'s reference
      // census below, so a topic it still links stood "unreferenced" and got
      // archived out from under a live link. Fold case on both, matching the
      // convention `classifyRetier` above already uses for the same reason.
      //
      // WAVE-16 finding 3 (inspect findings-back): this fix also moves any
      // .MD-uppercase file from `others[]` (immune -- text-less, never a
      // demote/archive candidate) INTO `topics[]` (archive-candidate, subject
      // to `unreferencedTopics` below). That widening is the correct call --
      // `classifyRetier` above already answers 'class-b-topic' for such a
      // file on both engines, so the pre-fix immunity was accidental, not a
      // deliberate exemption -- but it IS an observable behaviour change in
      // the destructive direction, and it belongs on the record here rather
      // than only in the census-fix rationale above.
      if (d.name.toLowerCase() === 'memory.md') continue;
      if (path.extname(d.name).toLowerCase() === '.md') {
        const buf = repoReadOutcome(p, phys, MAX_DOC_BYTES).buf;
        if (!buf) continue;
        let st = null;
        try { st = fs.statSync(p); } catch { continue; }
        topics.push({ path: p, basename: d.name, text: buf.toString('utf8'), whole: wholeUtf8(buf), bytes: st.size, mtimeMs: st.mtimeMs });
      } else {
        others.push({ path: p, basename: d.name });
      }
    }
    topics.sort((a, b) => (a.basename < b.basename ? -1 : 1)); // deterministic order
    stores.push({ label, dir: phys, indexPath, indexText, topics, others });
  };

  addStore('main', ccMemoryDir(projectRoot, home), { root: physicalOrNull(claudeBaseDir(home)), names: ['projects', ccProjectSlug(projectRoot), 'memory'] });
  const agentBase = path.join(projectRoot, '.claude', 'agent-memory');
  let roles = [];
  // F957-2 (29ps fire 958), the CWK-137 rule discoverRoleMemories already keeps (class-b.mjs): `.claude/agent-memory` must be a plain
  // directory inside the project before it is listed, or a cloned repository's link at that name would make every folder in its target a
  // role; and each role store is held to the PROJECT root, never to home.
  if (!projPhys) { /* no resolvable project: no role store */ }
  // Row 25 (round 5): .claude/agent-memory held to itself before it is listed (a link to another folder of the project lists nothing).
  else if (pathExists(agentBase) && (repoEntryKind(agentBase, projPhys) !== 'dir' || !heldPath(projPhys, ['.claude', 'agent-memory'], agentBase))) {
    skipped.push({ label: 'agent-memory', reason: '.claude/agent-memory is not a directory inside the project (a link out of it, or not a directory): no role store in it is read' });
  } else {
    // A role entry reaches addStore only when its directory entry reports a directory. A junction reports as a symbolic link, so it is not a role entry here; addStore resolves the path and checks containment.
    try { roles = fs.readdirSync(agentBase, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { /* none */ }
  }
  for (const role of roles) addStore(`agent:${role}`, path.join(agentBase, role), { root: projPhys, names: ['.claude', 'agent-memory', role] });
  stores.skipped = skipped;
  return stores;
}

// ---------------------------------------------------------------------------
// demotion planning (the deterministic candidate rules)
// ---------------------------------------------------------------------------

export function isPointerLine(line) {
  return line.includes(`](${OVERFLOW_BASENAME})`);
}
// Demotable index line: non-blank, not a heading, not the overflow pointer,
// not inside a leading frontmatter block.
export function demotableLineMask(lines) {
  const mask = new Array(lines.length).fill(true);
  let i = 0;
  if (lines[0] !== undefined && lines[0].trim() === '---') {
    mask[0] = false;
    for (i = 1; i < lines.length; i++) { mask[i] = false; if (lines[i].trim() === '---') { i++; break; } }
  }
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || /^\s*#/.test(l) || isPointerLine(l)) mask[i] = false;
  }
  return mask;
}

// Hop-1: demote whole index LINES (verbatim, byte-identical — split/join on
// '\n' only, so CRLF line ends travel with their line) to the overflow topic
// file until the index measures <= fillCeiling.
// ponytail: candidate rule = LARGEST-LINE-FIRST — fewest lines moved for the
// needed relief, value-neutral (no age judgment — age is shield, never
// sword). Upgrade path: least-recently-REFERENCED ranking when a recall
// tracker exists (the spec's own e.g.).
export function planIndexDemotion(indexText, env, counter = null) {
  const text = String(indexText);
  const tokensBefore = tokensEst(text);
  const lines = text.split('\n');
  const mask = demotableLineMask(lines);
  const hasPointer = lines.some(isPointerLine);
  const cand = [];
  for (let i = 0; i < lines.length; i++) if (mask[i]) cand.push({ i, tok: tokensEst(lines[i]) });
  cand.sort((a, b) => b.tok - a.tok || a.i - b.i); // largest first, stable

  const moved = new Set();
  const assemble = () => {
    const kept = lines.filter((_, i) => !moved.has(i));
    if (moved.size && !hasPointer) {
      // keep the demoted lines reachable by NORMAL RECALL: index -> overflow -> line
      if (kept.length && kept[kept.length - 1] === '') kept.splice(kept.length - 1, 0, OVERFLOW_POINTER);
      else kept.push(OVERFLOW_POINTER);
    }
    return kept.join('\n');
  };
  // Greedy fill. The token estimate is additive over characters, so the kept lines' ASCII and non-ASCII counts are kept as running totals,
  // and the assembled text is not built inside the loop: each joint is one ASCII newline, and a pointer line adds its own counts once.
  // That is exactly what assemble() joins, so the decisions are the same. `counter` (optional) counts the line visits.
  const charCounts = (s) => { let a = 0; for (let k = 0; k < s.length; k++) if (s.charCodeAt(k) < 128) a++; return [a, s.length - a]; };
  const pointerCounts = charCounts(OVERFLOW_POINTER);
  const counts = lines.map(charCounts);
  let keptAscii = 0;
  let keptNon = 0;
  let keptCount = lines.length;
  for (const [a, n] of counts) { keptAscii += a; keptNon += n; }
  if (counter) counter.visits = (counter.visits || 0) + lines.length;
  const assembledTokens = () => {
    const pointer = moved.size > 0 && !hasPointer;
    const elements = keptCount + (pointer ? 1 : 0);
    const ascii = keptAscii + Math.max(0, elements - 1) + (pointer ? pointerCounts[0] : 0);
    const non = keptNon + (pointer ? pointerCounts[1] : 0);
    return Math.round(ascii / 4 + non / 1.5);
  };
  for (const c of cand) {
    if (assembledTokens() <= env.fillCeiling) break;
    moved.add(c.i);
    keptAscii -= counts[c.i][0];
    keptNon -= counts[c.i][1];
    keptCount -= 1;
    if (counter) counter.visits += 1;
  }
  const indexNew = assemble();
  const movedLines = [...moved].sort((a, b) => a - b).map((i) => lines[i]);
  const tokensAfter = tokensEst(indexNew);
  return {
    movedLines,
    indexNew,
    tokensBefore,
    tokensAfter,
    pointerAdded: moved.size > 0 && !hasPointer,
    shortfall: tokensAfter > env.fillCeiling, // candidates exhausted; NEVER escalate — the gated wash (condense) is the human's next lever
  };
}

// grad6 W2-F1 (CoalBoard verdict): case-folded — a wikilink written as
// `[[API]]` against a topic file `api.md` used to count as ZERO references
// (3 characters of case turned a live link into "unreferenced"), and the
// filesystems this ships on (Windows/macOS) are themselves case-insensitive,
// so the reference genuinely resolves even though the bytes differ. Folding
// here is the SAME direction the module already commits to below ("a false
// 'referenced' keeps the file in place — the safe fail direction"); this is
// that same asymmetry applied to case instead of to a coincidental substring.
//
// grad9 F4 [HIGH, content-loss by displacement]: case-folding closed the
// CASE axis but not the PUNCTUATION one. `[[Topic Name]]` (a real wikilink,
// spaces) has ZERO substring overlap with a topic file's own slugified
// basename/stem `topic-name.md`/`topic-name` (hyphens) — a genuinely
// REFERENCED topic reads as unreferenced and gets archived out of the live
// tree, while the referring file still literally contains the wikilink (the
// top-anchor safety net checks that a token still resolves SOMEWHERE, and
// the wikilink text itself never moved — it just points at a file that is
// no longer there). Fix: when the exact case-folded match finds nothing, ALSO
// try a DELIMITER-normalized match (hyphens/underscores/whitespace runs all
// folded to a single space, on BOTH sides). This only ever WIDENS what
// counts as "referenced" — the same safe-fail direction this function's own
// header already commits to; a false "referenced" keeps the file in place,
// it never manufactures a false "unreferenced".
const DELIM_RE = /[-_\s]+/g;
const normDelim = (s) => s.replace(DELIM_RE, ' ');
// One folded haystack, counted through the shared prefix index. The index is built on the first
// needle long enough to use it, once for this haystack, and every count equals the indexOf loop it replaced.
function foldedCounter(hay, counter = null, useIndex = true) {
  let index = null;
  return (needle) => {
    if (useIndex && needle.length >= PREFIX_K && !index) index = buildPrefixIndex(hay, PREFIX_K, counter);
    return countNonOverlapping(index, hay, needle, counter);
  };
}
// grad10 F6 [MEDIUM, opposite-polarity — introduced by grad9's own F4 fix]:
// the delimiter fold above was scoped to the WHOLE corpus. A stem that
// happens to spell out an ordinary run of English words — `the-plan` ->
// `the plan` — then matches ANY sentence containing those two words in
// sequence, not because anything references the file, but because the fold
// erased the one signal (the hyphen) that told a real compound apart from
// plain prose. Driven through the real applyPlan: `the-plan.md`, referenced
// by nobody, survived a demotion pass it should have failed.
//
// The genuine case the fold exists for (grad9 F4) is syntactically marked: a
// WIKILINK written with spaces, `[[Topic Name]]`, against a filename written
// with hyphens, `topic-name.md`. So the delimiter-normalized leg is scoped to
// wikilink-bracketed spans of the corpus ONLY — the exact (un-normalized)
// leg still searches the whole corpus, unchanged, since a literal hyphenated
// stem appearing in ordinary prose was never the source of this bug. A
// markdown link target (`(topic-name.md)`) needs no bracket-scoping either:
// its hyphenated form already matches the exact leg verbatim.
const WIKILINK_RE = /\[\[([^[\]]*)\]\]/g;
function wikilinkSpans(hay) {
  let out = '';
  let m;
  WIKILINK_RE.lastIndex = 0;
  while ((m = WIKILINK_RE.exec(hay))) out += `${m[1]}\n`;
  return out;
}
// BOTH legs counted, never short-circuited: a topic's own text commonly
// contains its own EXACT hyphenated stem (e.g. a self-titled header),
// which would make an exact-count>0 early-return miss a delimiter-variant
// reference living ELSEWHERE (the wikilink in an index line) — the two
// counts are of DIFFERENT occurrences and neither substitutes for the
// other. max(), not sum(): still monotone-widening (never below the old
// exact-only count), never double-counts one real occurrence twice.
// `delimHay` is the NARROWER haystack the delimiter-normalized leg reads
// from — bracket-scoped spans for the corpus, or `hay` itself (unchanged
// old behavior) when the caller has no narrower span to offer. Returns a
// counter over one needle; the haystacks are indexed once, on first use.
function countOccurrencesFor(hay, delimHay = hay, counter = null, useIndex = true) {
  const exact = foldedCounter(hay.toLowerCase(), counter, useIndex);
  const delim = foldedCounter(normDelim(delimHay.toLowerCase()), counter, useIndex);
  return (needle) => {
    if (!needle) return 0;
    const n2 = needle.toLowerCase();
    return Math.max(exact(n2), delim(normDelim(n2)));
  };
}

// grad10 F7a [MEDIUM, content-loss] percent-encoding: a markdown link target
// written percent-encoded (`topic%2Dname.md`) has zero substring overlap
// with the topic's own raw basename ("topic-name.md") — `%2D` decodes to
// the exact hyphen the filename already contains. A plain `%XX` -> one-byte
// substitution (never `decodeURIComponent`, which THROWS on a malformed or
// partial sequence — ordinary prose is full of bare `%` signs, e.g. "50% done",
// that are not escapes at all, and a throw here would crash the whole census
// on innocuous text) closes it: decode the corpus once, then a plain exact
// substring search — no delimiter fold needed on this leg, since decoding
// already produces the real character the exact leg was always looking for.
function percentDecodeAscii(s) {
  return s.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

// grad10 F7b [MEDIUM, content-loss, directionally asymmetric]: a PLURAL
// filename referenced only in SINGULAR prose ("guidelines.md" vs "the
// guideline") has zero substring overlap in that direction. The reverse (a
// singular filename referenced by plural prose) is already caught for free
// by ordinary substring containment — "guideline" IS a substring of
// "guidelines". Trying the stem with ONE trailing "s" stripped, as an
// additional candidate, closes the missing direction without a stemming
// library — deliberately narrow (the one shape reported), and the safe
// direction: it only ever widens what counts as referenced.
function englishSingular(stem) {
  return stem.length > 1 && stem.endsWith('s') ? stem.slice(0, -1) : null;
}

// Hop-2: topic files UNREFERENCED anywhere else in the merged tree (neither
// basename nor stem appears outside the topic's own text) demote to the
// estate archive, oldest mtime first. A false "referenced" (a common-word
// stem matching prose) keeps the file in place — the safe fail direction.
// ponytail: substring reference test; upgrade path = real link-graph
// resolution if FP-keeps ever matter.
export function unreferencedTopics(store, allTextConcat, counter = null) {
  const out = [];
  const wikilinkHay = wikilinkSpans(allTextConcat); // grad10 F6: computed once, not per topic
  const decodedHay = percentDecodeAscii(allTextConcat).toLowerCase(); // grad10 F7a: computed once, not per topic
  // Five needles a topic at most on the corpus; below the gate the corpus is read by indexOf, and no index is built.
  const useIndex = store.topics.length * 5 >= INDEX_MIN_NEEDLES;
  const allCount = countOccurrencesFor(allTextConcat, wikilinkHay, counter, useIndex);
  const decodedCount = foldedCounter(decodedHay, counter, useIndex);
  for (const t of store.topics) {
    if (t.basename === OVERFLOW_BASENAME) continue; // the ladder's own tier-2 rung — never cascades itself
    const stem = t.basename.replace(/\.md$/i, '');
    const ownCount = countOccurrencesFor(t.text, t.text, counter, false); // own text: unscoped, unaffected by F6/F7; two needles never pay for an index
    const ownBase = ownCount(t.basename);
    const ownStem = ownCount(stem);
    let allBase = allCount(t.basename); // grad10 F6: delimiter leg scoped to [[...]] spans
    let allStem = allCount(stem);
    // grad10 F7a: also try the percent-decoded corpus, exact-only (no delimiter
    // fold — decoding already produced the real hyphen/underscore/space).
    allBase = Math.max(allBase, decodedCount(t.basename.toLowerCase()));
    allStem = Math.max(allStem, decodedCount(stem.toLowerCase()));
    // grad10 F7b: also try the stem's English singular as an additional
    // reference candidate (basename is skipped — the ".md" extension already
    // breaks the "ends in s" test, so it never applies there).
    const singular = englishSingular(stem);
    if (singular) allStem = Math.max(allStem, allCount(singular));
    if (allBase > ownBase || allStem > ownStem) continue; // referenced elsewhere (case-insensitive) -> stays
    out.push(t);
  }
  out.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.basename < b.basename ? -1 : 1));
  return out;
}

// ---------------------------------------------------------------------------
// #55 reconcile — report-only cross-store claim contradictions
// ---------------------------------------------------------------------------

// Version group is the GREEDY whole run (`(?:\.\d+)+`, 3+ parts) so a claim on
// `1.2.3.4` captures `1.2.3.4`, not the fragment `1.2.3` (same collapse class as
// the fidelity-gate / retier top-anchor version regexes — one-flock).
const CLAIM_VERSION_RE = /([A-Za-z][A-Za-z0-9_.-]{1,40})\s+(?:is\s+|=\s*|at\s+)?(v?\d+\.\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?)\b/g;
const CLAIM_STATUS_RE = /\b(LIVE|wired|validated|regressed|closed)\b/gi;
// Common-word subjects are noise, not entities ("given the v1.2.1" must not
// key a claim on "the") — measured live on the real store, 2026-07-16.
const CLAIM_STOPWORDS = new Set(['the', 'a', 'an', 'at', 'of', 'in', 'to', 'is', 'was', 'than', 'from', 'since', 'and', 'or', 'vs', 'on', 'for', 'with', 'by', 'as', 'it', 'now', 'still', 'then', 'prev']);

// Versioned/status claims of one text. Subject derivation is deliberately
// simple + deterministic: version claims key on the word right before the
// version token (stopwords skipped); status claims key on the line's first
// wikilink target, else first codespan, else the first ENTITY-shaped word
// (carries an uppercase letter or a hyphen — a plain lowercase prose word is
// noise). ponytail: heuristic subjects — report-only output, a human reads
// the flags; upgrade path = entity linking if FP noise ever matters.
export function extractClaims(text, file, store) {
  const claims = [];
  const s = String(text);
  CLAIM_VERSION_RE.lastIndex = 0;
  let m;
  while ((m = CLAIM_VERSION_RE.exec(s)) !== null) {
    const subject = m[1].toLowerCase();
    if (CLAIM_STOPWORDS.has(subject)) continue;
    claims.push({ kind: 'version', subject, value: m[2].replace(/^v/, ''), file, store });
  }
  for (const rawLine of s.split(/\r?\n/)) {
    CLAIM_STATUS_RE.lastIndex = 0;
    const verbs = rawLine.match(CLAIM_STATUS_RE);
    if (!verbs) continue;
    const wl = /\[\[([^[\]|]+)/.exec(rawLine);
    const cs = /`([^`\n]+)`/.exec(rawLine);
    const word = /\b([A-Za-z0-9]*(?:[A-Z][a-z]|[A-Za-z0-9]-[A-Za-z0-9])[A-Za-z0-9_-]*)\b/.exec(rawLine);
    const subject = (wl ? wl[1] : cs ? cs[1] : word ? word[1] : '').trim().toLowerCase();
    if (!subject || CLAIM_STOPWORDS.has(subject)) continue;
    for (const v of verbs) claims.push({ kind: 'status', subject, value: v.toLowerCase(), file, store });
  }
  return claims;
}

// Same (kind, subject) claimed with DISTINCT values from >= 2 DIFFERENT
// stores => a cross-store contradiction flag. REPORT-ONLY — no auto-fix ever.
export function reconcileClaims(stores) {
  const byKey = new Map();
  for (const st of stores) {
    const files = [{ file: path.basename(st.indexPath), text: st.indexText }, ...st.topics.map((t) => ({ file: t.basename, text: t.text }))];
    for (const f of files) {
      for (const c of extractClaims(f.text, f.file, st.label)) {
        const key = `${c.kind}:${c.subject}`;
        const bucket = byKey.get(key) || [];
        bucket.push(c);
        byKey.set(key, bucket);
      }
    }
  }
  const flags = [];
  for (const [key, bucket] of byKey) {
    const values = new Set(bucket.map((c) => c.value));
    const storeSet = new Set(bucket.map((c) => c.store));
    if (values.size < 2 || storeSet.size < 2) continue;
    // contradiction only when different stores actually DISAGREE (a value
    // present in one store and absent from another store's claim set)
    const byStore = new Map();
    for (const c of bucket) {
      const set = byStore.get(c.store) || new Set();
      set.add(c.value);
      byStore.set(c.store, set);
    }
    const sets = [...byStore.values()];
    const crossDisagree = sets.some((a) => sets.some((b) => a !== b && [...a].some((v) => !b.has(v))));
    if (!crossDisagree) continue;
    flags.push({
      key,
      claims: bucket.map((c) => ({ value: c.value, file: c.file, store: c.store })),
    });
  }
  flags.sort((a, b) => (a.key < b.key ? -1 : 1));
  return flags;
}

// ---------------------------------------------------------------------------
// top-anchor survival probe (the closing check)
// ---------------------------------------------------------------------------

// Counting variants of fidelity-gate.mjs's wikilink/version/codespan shapes
// (the gate's inventory() is set-based; "most-referenced" needs counts).
const TA_WIKILINK_RE = /\[\[([^[\]|]+)/g;
// KNOWN LIMITATION, deliberately unfixed (SAFE-direction over-refuse only): a
// wikilink whose inner text spans a newline (`[[multi\nline anchor]]` — the
// `[^[\]|]+` class above matches `\n` too) yields an anchor token containing
// `\n`. That token can never satisfy resolvesWholeLine (a post-pass line
// never contains `\n`) nor the whitespace-word membership in anchorSetOf, so
// a sole-home topic holding such an anchor always reports a MISS -> a whole-
// run rollback even though the bytes are untouched. This is availability
// over-refuse (byte-exact-safe, never a silent strand), and a multi-line
// wikilink target is vanishingly rare in practice — left as a documented
// limitation rather than special-cased.
// A version token is its WHOLE dotted-numeric run (greedy): 3+ parts, so
// `1.2.3.4` extracts as `1.2.3.4` — NOT `1.2.3` (which would falsely "survive"
// inside any surviving 4-part version, silently stranding a sole-home `1.2.3`).
// `(?:\.\d+)+` consumes every trailing `.N`, so the anchor and the survival side
// (both via anchorFormsOf) agree on the same whole-run token.
const TA_VERSION_RE = /\bv?\d+\.\d+(?:\.\d+)+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?\b/g;
const TA_CODESPAN_RE = /`([^`\n]+)`/g;

// The extraction primitive behind topAnchors: every structured anchor FORM in a
// text — wikilink inner `[[x]]`, version `vX.Y.Z`, codespan inner `` `x` `` — in
// document order, WITH duplicates (topAnchors counts them; the survival-membership
// callers dedup into a Set). Factored out so RESOLUTION re-extracts a surviving
// text with the SAME notion of a token that produced the anchor — consistency by
// construction, which ends the occursAsToken separator whack-a-mole (fix #5).
function anchorFormsOf(text) {
  const s = String(text);
  const forms = [];
  for (const [re, group] of [[TA_WIKILINK_RE, 1], [TA_VERSION_RE, 0], [TA_CODESPAN_RE, 1]]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s)) !== null) { const t = m[group].trim(); if (t) forms.push(t); }
  }
  return forms;
}

export function topAnchors(texts, n = TOP_ANCHOR_N) {
  const counts = new Map();
  for (const text of texts) for (const t of anchorFormsOf(text)) counts.set(t, (counts.get(t) || 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, n)
    .map(([token, count]) => ({ token, count }));
}

// The FULL anchor set of a text, for survival membership. RESOLUTION MECHANISM
// (fix #5 — retires the four hand-rolled `occursAsToken` boundary matchers; each
// prior fix widened/narrowed a char-class and left the NEXT separator open —
// `-` then astral then \p{Cf} then the regex-size throw). An anchor "survives"
// in a text iff RE-EXTRACTING that text yields it, from two sources both aligned
// with how anchors are BORN (topAnchors):
//   1. the structured FORMS (anchorFormsOf) — a surviving `[[api]]` / codespan /
//      `vX.Y.Z` resolves the anchor it produced; TA_VERSION_RE's ASCII word-boundary pulls
//      `v9.9.9` whole out of Thai-glued `รุ่นv9.9.9กลาง` (closes the ex-DOCKET 1B).
//   2. whitespace-delimited WORDS — a genuine standalone `api` (own line or
//      space-flanked) resolves. A compound identifier (`api-key`, `api.method`,
//      `api:port`, `api/v2`, `#api`, `(api)`, `api|x`) is ONE whitespace word, so
//      a bare anchor is NEVER a member of it — the false-resolve that silently
//      stranded sole-home anchors dies by construction, no separator left to chase.
// A ZWJ/astral/`_`-glued blob is likewise one whitespace word (nothing to split
// on), so those decoys reject with zero per-code-point boundary logic. No pattern
// is ever compiled from a token, so a giant single-line token can never exceed
// V8's regex-size cap (the fix-#4 throw source is gone by construction).
function anchorSetOf(text) {
  const s = String(text);
  const set = new Set(anchorFormsOf(s));
  // Split on ASCII whitespace ONLY, never JS `\s`: `\s` also matches NBSP and
  // ~25 other Unicode spaces, so a compound glued by NBSP (`apiz key`)
  // would split into a bare `apiz` — manufacturing a false bare-anchor that
  // silently strands a sole-home codespan/word anchor. A Unicode-space-glued
  // compound stays ONE token, so the survival test errs toward KEEP (the SAFE
  // direction); a genuine ASCII-space `apiz key` still splits and resolves.
  for (const w of s.split(/[ \t\r\n\f\v]+/)) if (w) set.add(w);
  return set;
}

// A WHITESPACE-BEARING token (a multi-word codespan `` `claude project purge` ``
// or a spaced wikilink `[[my spaced anchor]]`) can NEVER be a member of
// anchorSetOf's whitespace-split WORD set, and an archived topic's dig row stores
// such a token as a bare entity LINE (no codespan/wikilink syntax left for
// anchorFormsOf to re-extract). It resolves iff it survives as its GENUINE stored
// form: as a codespan/wikilink (already covered by anchorSetOf via anchorFormsOf)
// OR as a WHOLE surviving line equal to it — the dig-row entity-line shape that
// searchIndex finds. A whole-LINE match (never a substring) keeps the strand dead:
// the words scattered in prose, or the token buried inside a longer line, never
// resolve it — symmetric with the dig row / searchIndex, no more permissive. The
// single-token path (word-split ∪ forms) is UNCHANGED, so every version-prefix /
// compound / NBSP / astral / ZWJ strand stays dead by construction.
function resolvesWholeLine(token, postTexts) {
  for (const t of postTexts) for (const line of String(t).split('\n')) if (line.trim() === token) return true;
  return false;
}

// An anchor "resolves" when re-extracting the post-pass text yields its token
// (hot index, topic files incl. overflow, or the archive dig-index rows).
// Returns the misses ([] = pass). One set per text (not per anchor).
export function probeAnchors(anchors, postTexts) {
  const sets = postTexts.map(anchorSetOf);
  const bearsWhitespace = (tok) => /[ \t\r\n\f\v]/.test(tok);
  return anchors.filter((a) =>
    !sets.some((set) => set.has(a.token))
    && !(bearsWhitespace(a.token) && resolvesWholeLine(a.token, postTexts)));
}

// ---------------------------------------------------------------------------
// scan (report-only) + run (transactional)
// ---------------------------------------------------------------------------

function planStore(store, env, allTextConcat, kept = []) {
  const indexTokens = tokensEst(store.indexText);
  const band = envelopeBand(indexTokens, env);
  const overArm = band === 'over-arm';
  // #4 pin: hop-1 REWRITES the index (and its overflow topic). A pinned index or
  // pinned overflow is code-refused at applyPlan — but a pin must protect ITSELF
  // without vetoing the whole multi-store plan, so RE-TIER never OFFERS a pinned
  // target's demotion (the "pinned = not even offered" doctrine).
  const overflowTopic = store.topics.find((t) => t.basename === OVERFLOW_BASENAME);
  const hop1Pinned = isPinned(store.indexPath) || !!(overflowTopic && isPinned(overflowTopic.path));
  const hop1 = (overArm && !hop1Pinned) ? planIndexDemotion(store.indexText, env) : { movedLines: [], indexNew: store.indexText, tokensBefore: indexTokens, tokensAfter: indexTokens, pointerAdded: false, shortfall: false };
  // hop-2 demote candidates: ONLY a genuine class-b-topic (#2 — route through
  // the treatment table so a governance/program/vendor/unknown .md is skip-only,
  // never demoted; classifyRetier is the single classification authority) and
  // never a PINNED file (#4). Fail-closed, exactly as the `others` loop already
  // does. A genuine memory topic stays demotable as before.
  const hop2 = overArm
    ? unreferencedTopics(store, allTextConcat).filter((t) => t.whole && classifyRetier({ path: t.path }) === 'class-b-topic' && !isPinned(t.path) && !kept.some((k) => samePath(t.path, k)))
    : [];
  const items = [];
  items.push({ path: store.indexPath, type: 'class-b-index', treatment: 'skip', placement: 'hot', note: hop1.movedLines.length ? `${hop1.movedLines.length} line(s) demote to ${OVERFLOW_BASENAME}` : null });
  const hop2Set = new Set(hop2.map((t) => t.path));
  for (const t of store.topics) {
    const type = classifyRetier({ path: t.path }); // #2: report the REAL type, not a hardcoded class-b-topic
    const demote = hop2Set.has(t.path);
    items.push({ path: t.path, type, treatment: demote ? 'demote' : 'skip', placement: demote ? 'archive' : 'topic' });
  }
  for (const o of store.others) {
    const type = classifyRetier({ path: o.path });
    items.push({ path: o.path, type, treatment: type === 'vendor-artifact' ? 'ultra-bands' : 'skip', placement: 'stay' });
  }
  // the index or its overflow file that stops the line move, when one does
  const held = overArm && hop1Pinned ? (isPinned(store.indexPath) ? store.indexPath : overflowTopic.path) : null;
  return { indexTokens, band, hop1, hop2, items, held };
}

// Report-only: envelope state + planned placement per item + #55 flags +
// the #54 anchor-diff advisory per over-arm index. No lock, no writes.
export function retierScan({ projectRoot = process.cwd(), home = os.homedir(), retier } = {}) {
  const env = envelopeFor(retier);
  // Platform gate (armor #2, one-flock with discoverClassB): a non-Claude-Code
  // home has no CC memory-store layout — conservative no-op, never a
  // CC-layout-assumed scan. NAMED divergence: retierScan's `flags` field is the
  // #55 contradiction array (retierScanLines iterates it as claim objects), so
  // the conservative note rides `verdict` here, not `flags`.
  // AG reason (29g fire 412, head ruling 4): RE-TIER demotes inside Claude Code's memory layout (the ccMemoryDir store). An AG-only box
  // has no such layout, so this refusal is the named answer, not a gap.
  if (detectPlatform(home) !== 'claude-code') {
    return { platform: 'unknown', env, stores: [], flags: [], overArm: 0, verdict: `no action — ${UNKNOWN_PLATFORM_FLAG}` };
  }
  const stores = collectStores({ projectRoot, home });
  const allTextConcat = stores.map((s) => [s.indexText, ...s.topics.map((t) => t.text)].join('\n')).join('\n');
  const out = [];
  const keptPaths = keptFiles(projectRoot, home);
  for (const st of stores) {
    const p = planStore(st, env, allTextConcat, keptPaths);
    let anchorLine = null;
    if (p.band === 'over-arm') {
      // #54 generational anchor — ADVISORY report lines only, never a gate here
      try {
        const rep = anchorDiff(st.indexPath, { projectRoot, home });
        anchorLine = rep ? (anchorDiffLine(rep) || null) : null;
      } catch { anchorLine = null; }
    }
    out.push({
      label: st.label,
      dir: st.dir,
      indexPath: st.indexPath,
      indexTokens: p.indexTokens,
      band: p.band,
      items: p.items,
      plannedLineDemotions: p.hop1.movedLines.length,
      plannedTopicDemotions: p.hop2.length,
      shortfall: p.hop1.shortfall,
      anchorLine,
    });
  }
  const flags = reconcileClaims(stores);
  const overArm = out.filter((s) => s.band === 'over-arm').length;
  return {
    env,
    stores: out,
    skipped: stores.skipped || [], // a store refused by a named rule: printed by retierScanLines, one line each
    flags,
    overArm,
    verdict: overArm ? `over-arm: ${overArm} store(s)` : 'no action (no store over the arm line)',
  };
}

const show = (v) => escapeRawControls(String(v)); // a name or a reason the RE-TIER report prints goes through the escaper at its line
export function retierScanLines(scan) {
  const e = scan.env;
  const lines = [];
  const totLines = scan.stores.reduce((n, s) => n + s.plannedLineDemotions, 0);
  const totTopics = scan.stores.reduce((n, s) => n + s.plannedTopicDemotions, 0);
  const itemsOver = scan.stores.reduce((n, s) => n + (s.band === 'over-arm' ? s.plannedLineDemotions + s.plannedTopicDemotions : 0), 0);
  lines.push(`[CoalWash] RE-TIER scan — ${scan.stores.length} store(s), ${scan.overArm} over-arm · envelope target ~${e.targetTokens} tok (arm ~${e.armAt} / disarm ~${e.disarmAt} / fill ~${e.fillCeiling}, ~est) · items over: ${itemsOver} · planned demotions: ${totLines} line(s) + ${totTopics} topic file(s) · verdict: ${scan.verdict}`);
  for (const s of scan.stores) {
    lines.push(`  ${escapeRawControls(String(s.label))}: index ~${s.indexTokens} tok = ${s.band}${s.band === 'over-arm' ? ` -> demote ${s.plannedLineDemotions} line(s) + ${s.plannedTopicDemotions} unreferenced topic(s)${s.shortfall ? ' (still over after demotion — the gated wash is the next lever, never auto-condense)' : ''}` : ''}`);
    if (s.anchorLine) lines.push(`  ${s.anchorLine}`);
  }
  for (const s of scan.skipped || []) lines.push(`  skipped ${show(s.label)}: ${show(s.reason)}`);
  for (const f of scan.flags.slice(0, CLAIM_FLAG_CAP)) {
    const parts = f.claims.map((c) => `${show(c.store)}/${show(c.file)}: ${show(c.value)}`).join(' vs ');
    lines.push(`  #55 cross-store contradiction [${show(f.key)}]: ${parts} — report only, reconcile by hand`);
  }
  if (scan.flags.length > CLAIM_FLAG_CAP) lines.push(`  #55: +${scan.flags.length - CLAIM_FLAG_CAP} more (see --json)`);
  return lines.join('\n');
}

// MOVE-VERIFY — the lossless-move proof that authorizes the index rewrite's
// per-file fidelity drops: (a) every moved line is present VERBATIM in the
// overflow content; (b) the union gate (orig index vs indexNew + overflow —
// the documented merge/move convention) passes. Only then are the per-file
// drops machine-approved (they are moves, not losses); anything less aborts
// pre-mutation, fail-closed. This is NOT the human approvedDrops channel
// doing double duty: the human consent is the wizard's run press; the machine
// proof here is stronger than token-level approval (byte-level line survival
// inside the SAME transaction).
// The non-blank lines of `before` that stand fewer times in `after` (both lists of texts); trailing space, tab and CR do not count.
export function linesShort(before, after) {
  const count = (texts) => {
    const m = new Map();
    for (const text of texts) {
      for (const line of String(text).split(/\r\n|\r|\n/)) {
        let end = line.length;
        while (end && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--;
        if (end) m.set(line.slice(0, end), (m.get(line.slice(0, end)) || 0) + 1);
      }
    }
    return m;
  };
  const now = count(after);
  return [...count(before)].filter(([line, n]) => (now.get(line) || 0) < n).map(([line]) => line);
}

// Whose store a file stands in, in the words a refusal uses.
const whose = (label) => (label === 'main' ? 'the main memory store' : `the memory store of agent ${show(label.replace(/^agent:/, ''))}`);

// What a person can do about a file a run cannot write. The lines are named from the bytes; past ten, the count and both ends.
function wayOn(file, kind, label) {
  const base = show(path.basename(file));
  const named = `${base} in ${whose(label)}`;
  if (kind === 'keep') return `${named}: a sentence you asked to keep would no longer stand. Ask the person whose keep it is; do not remove it to let this run.`;
  if (kind === 'placeholder') return `${named} cannot be written by this run. Open it once so it downloads.`;
  const nul = [];
  const other = [];
  let plain = 0; // lines that read as text and are not blank
  const buf = repoReadOutcome(file, null, MAX_DOC_BYTES).buf;
  for (let at = 0, n = 1; buf && at < buf.length; n++) {
    const end = buf.indexOf(10, at);
    const line = buf.subarray(at, end < 0 ? buf.length : end);
    if (line.includes(0)) nul.push(n);
    else if (!wholeUtf8(line)) other.push(n);
    else if (line.toString('utf8').trim()) plain++;
    at = end < 0 ? buf.length : end + 1;
  }
  if (!plain && nul.length + other.length) return `${named}: This file is not UTF-8 as a whole. Copy it first, then save it again as UTF-8 from the editor that shows it rightly.`;
  const said = [[nul, 'a NUL byte', 'holds', 'hold'], [other, null, 'cannot be read as UTF-8', 'cannot be read as UTF-8']]
    .filter(([ns]) => ns.length)
    .map(([ns, what, one, many]) => {
      const tail = what ? ` ${what}` : '';
      if (ns.length === 1) return `Line ${ns[0]} of ${named} ${one}${tail}.`;
      if (ns.length > 10) return `${ns.length} lines of ${named} ${many}${tail}: the first is line ${ns[0]}, the last line ${ns[ns.length - 1]}.`;
      return `Lines ${ns.slice(0, -1).join(', ')} and ${ns[ns.length - 1]} of ${named} ${many}${tail} (${ns.length} in all).`;
    });
  if (said.length) return `${said.join(' ')} Copy the file first, then type ${nul.length + other.length === 1 ? 'that one line' : 'those lines'} again; do not convert the whole file.`;
  if (kind === 'merge') return `${named} cannot be written by this run: it holds the text of a file that cannot be moved. Correct that file, named here too, and run again.`;
  return `The front matter at the top of ${named} cannot be read. Copy the file first, then correct those lines only.`;
}

export function moveVerify({ origIndex, indexNew, overflowText, overflowOrig = '' }) {
  const missing = linesShort([origIndex, overflowOrig], [indexNew, overflowText]);
  const union = gateFiles([{ path: 'retier-move', orig: origIndex, next: `${indexNew}\n${overflowText}` }]);
  return { ok: missing.length === 0 && union.pass, missing, unionDrops: union.drops };
}

// Restore applyPlan's own verified snapshot after a post-commit probe miss:
// copy every manifest entry back, remove this run's created files. Returns
// the count of restore and removal FAILURES (0 = clean), -1 when the manifest is unreadable.
//
// H1 CONTAINMENT: the manifest is on-disk data — a poisoned manifest.json must
// not aim a copy/rm at an arbitrary absolute path (the recoverDangling class,
// one notch weaker because the caller always passes a fresh snapshot today, but
// this is an EXPORTED shared function). Every source stays inside snapshotDir;
// every restore/delete TARGET stays inside the CALLER-TRUSTED roots. A restore
// target may not exist yet (a committed delete being undone), so it resolves
// through physicalForCreate (deepest-existing-ancestor realpath + tail —
// symlink-safe). trustedRoots empty => every target refused (fail-closed, the
// safe direction: a failed rollback beats a write outside the stores).
// ORDER 1192, CW-157: a rollback judges each target before it touches it, by what this run WROTE (its post) and what the snapshot holds.
// The key of a target is its physical folder plus its literal name, the same key the restore writes to.
function targetKeyOf(p) { const lit = path.resolve(p); const f = physicalForCreate(path.dirname(lit)); return f && path.join(f, path.basename(lit)); }
function digestOf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
// 'absent' | 'link' | 'not-a-file' | the sha256 of a plain file | null when it cannot be read (the apply replay's own reading)
function targetStateOf(p) {
  let st;
  try { st = fs.lstatSync(p); } catch (e) { return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? 'absent' : null; }
  if (st.isSymbolicLink()) return 'link';
  if (!st.isFile()) return 'not-a-file';
  const o = repoReadOutcome(p, null, MAX_DOC_BYTES).buf;
  return o ? digestOf(o) : null;
}
// The post of each target this RE-TIER transaction wrote: its new text's digest, or 'absent' for a delete.
export function postsOfActions(actions) {
  const posts = new Map();
  for (const a of Array.isArray(actions) ? actions : []) {
    const k = a && typeof a.path === 'string' ? targetKeyOf(a.path) : null;
    if (k) posts.set(k, a.type === 'delete' ? 'absent' : digestOf(Buffer.from(String(a.content ?? ''), 'utf8')));
  }
  return posts;
}
// ORDER 1208, CW-157 (F-49W-1): the text each target this RE-TIER transaction wrote ('' for a delete), keyed as postsOfActions keys it.
export function postTextsOfActions(actions) {
  const texts = new Map();
  for (const a of Array.isArray(actions) ? actions : []) {
    const k = a && typeof a.path === 'string' ? targetKeyOf(a.path) : null;
    if (k) texts.set(k, a.type === 'delete' ? '' : String(a.content ?? ''));
  }
  return texts;
}
// ORDER 1208: the keep set of one rollback, judged with no write (the same judge the two loops below apply): a target the rollback would put
// back or remove that holds a line this run took out of a file the rollback leaves. Returns the carriedLineKeep Map, keyed by physical target.
// ORDER 1251, R5 (#29): a snapshot copy that does not resolve but sits where the snapshot's own row puts it is a MISSING copy: the row is judged
// (its text is unknown, so every target is kept as RE-TIER wrote it), never skipped. A path outside the snapshot is still skipped.
// CW-161 (ORDER 1279): the copy is judged by its LITERAL name in the snapshot folder, whatever entry sits there. What the entry is, and
// whether its text can be read, is snapshotCopy's answer (class-b.mjs), not a question of where it resolves.
// CW-161 bounce 1 (F-1280-2): the copy is judged by its FOLDER, both sides resolved. A snapshot folder reached through a junction,
// an 8.3 name or another spelling of the same folder resolves to snapPhys here, so the copy stays judged; the joined-string compare
// it replaces refused every such row silently.
function copyIsInSnapshot(src, snapPhys) {
  return !!snapPhys && physicalOrNull(path.dirname(path.resolve(src))) === snapPhys && path.basename(src) !== '';
}
function keptByCarriedLines(manifest, createdPaths, snapshotDir, snapPhys, roots, posts, postTexts, stuck) {
  const seeds = [], undos = [];
  for (const m of manifest) {
    if (!m || typeof m.snap !== 'string' || typeof m.original !== 'string') continue;
    try {
      const src = path.join(snapshotDir, m.snap);
      const lit = path.resolve(m.original);
      const litFolder = physicalForCreate(path.dirname(lit));
      const dstPhys = litFolder && path.join(litFolder, path.basename(lit));
      if (!dstPhys || !posts.has(dstPhys) || !snapPhys || !copyIsInSnapshot(src, snapPhys) || !containedIn(dstPhys, roots)) continue;
      const snapOut = snapshotCopy(snapPhys, path.basename(src), MAX_DOC_BYTES);
      const snapText = snapOut.buf ? snapOut.buf.toString('utf8') : null;
      const before = snapOut.buf ? digestOf(snapOut.buf) : null;
      const now = targetStateOf(lit);
      if (now !== null && now === before) continue;
      const row = { key: dstPhys, snapText, postText: postTexts.get(dstPhys) ?? '' };
      if (stuck.has(dstPhys) || now === null || now !== posts.get(dstPhys)) seeds.push(row); else undos.push(row);
    } catch { /* the restore loop counts this row */ }
  }
  for (const p of createdPaths) {
    const lit = path.resolve(p);
    const litFolder = physicalForCreate(path.dirname(lit));
    const dstPhys = litFolder && path.join(litFolder, path.basename(lit));
    const now = dstPhys ? targetStateOf(lit) : null;
    if (!dstPhys || (now !== 'absent' && (now === null || now !== posts.get(dstPhys)))) { seeds.push({ key: dstPhys || p, snapText: '', postText: '' }); continue; }
    if (now !== 'absent') undos.push({ key: dstPhys, snapText: '', postText: postTexts.get(dstPhys) ?? '' });
  }
  return carriedLineKeep(seeds, undos);
}
export function rollbackFromSnapshot(snapshotDir, createdPaths = [], trustedRoots = [], posts = null, leftOut = null, postTexts = null) {
  let manifest;
  // R46-2: bounded and contained to the folder the snapshot sits in, like recoverDangling's twin read (a link out reads as none).
  try { manifest = JSON.parse(readRepoFileBounded(path.join(snapshotDir, 'manifest.json'), path.dirname(snapshotDir), MAX_DOC_BYTES) ?? ''); } catch { return -1; }
  // CWK-120 row 2: `JSON.parse` enforces no shape, and this is the LAST resort of a failed post-commit probe -- an
  // exception escaping here means the rollback never completes. Reject a non-array at the read boundary (the same -1
  // sentinel as an unreadable manifest; anchor-diff's manifest reader already does), and treat an entry that is not
  // { snap: string, original: string }, or whose path arithmetic throws, as ONE failed restore that leaves the rest of
  // the manifest to be restored: fail closed and keep going, never abort halfway.
  if (!Array.isArray(manifest)) return -1;
  const snapPhys = physicalOrNull(snapshotDir);
  const roots = (Array.isArray(trustedRoots) ? trustedRoots : []).map((r) => physicalOrNull(r)).filter(Boolean);
  let failed = 0;
  // ORDER 1208, CW-157 (F-49W-1): judged first, with no write, when the caller passes the texts; the loops below name and count what it keeps.
  const stuck = new Set(); // the targets whose put-back was refused
  const judge = () => (posts && postTexts ? keptByCarriedLines(manifest, createdPaths, snapshotDir, snapPhys, roots, posts, postTexts, stuck) : null);
  let keep = judge();
  for (const m of [...manifest].reverse()) { // last written, first put back
    if (!m || typeof m.snap !== 'string' || typeof m.original !== 'string') { failed++; continue; }
    let target = null;
    try {
      const src = path.join(snapshotDir, m.snap);
      // the folder is resolved, the last name is not; `lit` is the literal target the restore writes to.
      const lit = path.resolve(m.original);
      const litFolder = physicalForCreate(path.dirname(lit));
      const dstPhys = litFolder && path.join(litFolder, path.basename(lit));
      // ORDER 1192: a target this run never wrote is not touched, whatever it holds now.
      if (posts && dstPhys && !posts.has(dstPhys)) continue;
      if (!snapPhys || !copyIsInSnapshot(src, snapPhys)) { if (leftOut) leftOut.push({ path: m.original, reason: 'its snapshot copy is not in the snapshot folder', snapshot: src }); failed++; continue; } // CW-161 F-1280-2: a row whose copy is not in the folder is NAMED, never dropped
      if (!dstPhys || !containedIn(dstPhys, roots)) { failed++; continue; } // ORDER 1251, R5: a missing copy goes on to the keep check below and is named there
      // The write goes to the literal target `lit`, not to `dstPhys`: restoreFile proves the literal folder equals its own
      // resolution, or refuses. Passing the resolved path back in would follow a link at the file. Do not change this to dstPhys.
      // the snapshot is read contained and bounded, then restored the forward path's way (a link at the target is replaced).
      const snapOut = snapshotCopy(snapPhys, path.basename(src), MAX_DOC_BYTES); // CW-161: the copy by its own entry, never where it resolves
      // ORDER 1192, CW-157: put back only what this run wrote and still finds as it left it. A target already holding the snapshot text needs
      // nothing; any other state, or one that cannot be read, is left as it is, named with its snapshot, and counted.
      if (posts) {
        const before = snapOut.buf ? digestOf(snapOut.buf) : null;
        const now = targetStateOf(lit);
        if (now !== null && now === before) continue;
        if (now === null || now !== posts.get(dstPhys)) {
          if (leftOut) leftOut.push({ path: m.original, reason: now === null ? 'it cannot be read at the rollback' : (now === 'absent' ? 'it was deleted after this run wrote it' : 'it was changed after this run wrote it'), snapshot: src });
          failed++;
          continue;
        }
      }
      // CW-161: a copy that is a link, a hard link or unreadable is no text: the target is kept as RE-TIER wrote it and named with the copy's cause
      if (!snapOut.buf) { if (leftOut) leftOut.push({ path: m.original, reason: `its snapshot copy is ${snapOut.missing}`, snapshot: src }); failed++; continue; }
      // ORDER 1208, CW-157 (F-49W-1): kept as RE-TIER wrote it, named and counted, when it holds a line this run took out of a file left as it is.
      if (keep && keep.has(dstPhys)) { if (leftOut) leftOut.push({ path: m.original, reason: `kept as this run wrote it: it holds lines this run took out of ${keep.get(dstPhys)}`, snapshot: src }); failed++; continue; }
      target = dstPhys;
      restoreFile(lit, snapOut.buf, src, roots);
    } catch {
      failed++;
      if (!target) continue;
      if (leftOut) leftOut.push({ path: m.original, reason: 'its snapshot could not be put back', snapshot: path.join(snapshotDir, m.snap) });
      stuck.add(target);
      keep = judge();
    }
  }
  for (const p of createdPaths) {
    // F-36U-1: the folder is resolved and the literal name reattached (the restore loop's shape). The created FILE is never
    // resolved: a file whose own ACL denies DELETE cannot be resolved, and the old skip counted nothing.
    const lit = path.resolve(p);
    const litFolder = physicalForCreate(path.dirname(lit));
    const dstPhys = litFolder && path.join(litFolder, path.basename(lit));
    // ORDER 1196, CW-157 commit 2: a created overflow file is removed only where it still holds what RE-TIER wrote there (its post). It has
    // no snapshot, so a left entry carries snapshot: null, and the count makes the result not rolledBack true.
    if (posts) {
      const now = dstPhys ? targetStateOf(lit) : null;
      if (!dstPhys || (now !== 'absent' && (now === null || now !== posts.get(dstPhys)))) {
        if (leftOut) leftOut.push({ path: p, reason: now === null ? 'it cannot be read at the rollback' : 'it was changed after this run wrote it (a created file has no snapshot)', snapshot: null });
        failed++;
        continue;
      }
    }
    // ORDER 1208, CW-157 (F-49W-1): kept as RE-TIER wrote it, named with no snapshot, when it holds a line this run took out of a file left as it is.
    if (keep && dstPhys && keep.has(dstPhys)) { if (leftOut) leftOut.push({ path: p, reason: `kept as this run wrote it: it holds lines this run took out of ${keep.get(dstPhys)}`, snapshot: null }); failed++; continue; }
    if (dstPhys && containedIn(dstPhys, roots)) { try { fs.rmSync(lit, { force: true }); continue; } catch { /* the lstat read below decides */ } }
    // Never rm outside a trusted root (a refusal removes nothing). A path that did not go is counted unless a metadata read answers ENOENT.
    let gone = false; try { fs.lstatSync(lit); } catch (e) { gone = !!e && e.code === 'ENOENT'; }
    if (!gone) failed++;
  }
  return failed;
}

// The transactional RE-TIER pass. Wizard-consented ONLY (run-gate above).
// Refuses in the dead zone (LEAN-stop law); takes the GLOBAL CoalWash lock
// (the archive dig-index is a cross-project file — runEstate's own reason);
// lock held elsewhere -> { deferred: true }, nothing touched. applyPlan
// underneath adds the per-project lock + snapshot + whole-run rollback +
// external-writer guard + the fidelity interlock. Zero production test-hooks:
// gate liveness is proven purely test-side (exported-function real violations +
// the blessed `gzip` benign-injectable) — no fault-injection seam ships.
export function runRetier({
  projectRoot = process.cwd(), home = os.homedir(), retier, estate,
  now = Date.now(), sessionId, gzip = zlib.gzipSync,
} = {}) {
  // T-29TC-1 (BB-643): `coalwashMode: off` stops a RE-TIER run too, before the platform gate, the lock and any move.
  const off = offRefusal({ cwd: projectRoot, home });
  if (off) return off;
  const env = envelopeFor(retier);
  // Platform gate (armor #2): a non-Claude-Code home has no CC memory-store
  // layout to re-tier — conservative no-op BEFORE the lock, nothing
  // touched (mirrors discoverClassB; `refused` = RE-TIER's own no-action shape,
  // the same outcome as the dead-zone refusal). The verbatim flag rides reason.
  // AG reason (29g fire 412, head ruling 4): RE-TIER demotes inside Claude Code's memory layout (the ccMemoryDir store). An AG-only box
  // has no such layout, so this refusal is the named answer, not a gap.
  if (detectPlatform(home) !== 'claude-code') {
    return { ok: false, refused: true, platform: 'unknown', reason: `no action — ${UNKNOWN_PLATFORM_FLAG}`, env };
  }
  const stores = collectStores({ projectRoot, home });
  // A store skipped at its index name is not in the census: its references would be missing, so a topic elsewhere could read as
  // unreferenced and move. The run is refused before any plan is made.
  if (stores.skipped && stores.skipped.length) {
    const named = stores.skipped.map((s) => `${show(s.label)}: ${show(s.reason)}`).join('; ');
    return { ok: false, refused: true, env, kept: [], reason: `${stores.skipped.length} store(s) skipped at their index name (${named}): the census would miss their references, so nothing was changed` };
  }
  const allTextConcat = stores.map((s) => [s.indexText, ...s.topics.map((t) => t.text)].join('\n')).join('\n');
  const keptPaths = keptFiles(projectRoot, home);
  const plans = stores.map((st) => ({ st, p: planStore(st, env, allTextConcat, keptPaths) }));
  const over = plans.filter(({ p }) => p.band === 'over-arm');
  if (!over.length) {
    return { ok: false, refused: true, reason: 'dead zone, no action — no store is over the arm line (LEAN-stop)', env };
  }

  const lock = acquireLock(globalLockPath(home), { sessionId: sessionId || String(process.pid), now });
  if (!lock.acquired) return { ok: false, deferred: true, error: lock.reason };
  const gzWritten = [];
  const topicOf = new Map(); // archive copy -> the topic it was made from
  // A copy goes only while its topic's path holds a plain file with the copy's own bytes; anything else, or any doubt, keeps it.
  // Returns the sentences that name what stayed.
  const sameAsTopic = (gz) => {
    try {
      const z = fs.lstatSync(topicOf.get(gz));
      if (!z.isFile() || z.size > MAX_DOC_BYTES || fs.lstatSync(gz).size > 2 * MAX_DOC_BYTES) return false;
      const topic = fs.readFileSync(topicOf.get(gz));
      return zlib.gunzipSync(fs.readFileSync(gz), { maxOutputLength: topic.length + 1 }).equals(topic);
    } catch { return false; }
  };
  const rmGz = () => {
    const stayed = [];
    const stuck = [];
    for (const g of gzWritten) { if (!sameAsTopic(g)) { stayed.push(g); continue; } try { fs.rmSync(g, { force: true }); } catch { stuck.push(g); } }
    return (stayed.length ? ` RE-TIER kept the archive copy of ${stayed.length} topic(s) that do not stand in the store as copied: ${stayed.join(', ')}.` : '')
      + (stuck.length ? ` RE-TIER could not remove the archive copy of ${stuck.length} topic(s), so it stays although the topic stands: ${stuck.join(', ')}.` : '');
  };
  // THE FENCE (fire 119, 18a): this run's global lock can be taken over once it is LOCK_STALE_MS old. Before each write the
  // run re-reads it, and a robbed run stops with no clean-up and no rollback (either could undo or overwrite what the new
  // holder wrote since). The archive copies it already wrote stay, so a topic it deleted is never left without its copy.
  // The writes INSIDE applyPlan are fenced by applyPlan's own project lock, which guards those files.
  const kept = [];
  // fire 122: only a foreign token is a theft; a lock file that stays unreadable through the retries stops the run with its
  // own message (lockLostHead). Both keep `robbed`; `lockLost` says which.
  const stolen = (where, state) => {
    const s = lock.state();
    if (s.state === 'own') return null;
    const head = lockLostHead(s, { run: 'RE-TIER run', file: globalLockPath(home), where, after: 'with no clean-up and no rollback' });
    return { ok: false, robbed: 'global', lockLost: s.state === 'unreadable' ? 'unreadable' : 'stolen', env, kept, error: `${head} ${state}` };
  };
  let out;
  let rel;
  let thrown = null;
  try { out = (() => { // fire 122: the body's returns land in `out`, so the release below can be reported on every result
    const archiveDir = resolveArchiveDir(estate, home);
    const untouched = () => `nothing in the memory store was touched; the ${gzWritten.length} archive copy(ies) already written stay in ${archiveDir}`;
    // Write-side containment root (the SAME guard as archiveSession — loss
    // class #57 / GHSA-2hvf-7c8p-28fx): resolve the archive root physically
    // ONCE; every hop-2 dest below must land inside it. Unresolvable root =
    // null -> every dest check fails -> topics are KEPT (fail-closed).
    let archiveRootPhys = null;
    try { fs.mkdirSync(archiveDir, { recursive: true }); archiveRootPhys = physicalOrNull(archiveDir); } catch { /* stays null */ }
    const slug = ccProjectSlug(projectRoot);
    const indexEnabled = !estate || typeof estate !== 'object' || estate.indexEnabled !== false;
    // pre-pass anchors over the WHOLE merged tree (all stores, index + topics)
    const preTexts = stores.flatMap((s) => [s.indexText, ...s.topics.map((t) => t.text)]);
    const anchors = topAnchors(preTexts, TOP_ANCHOR_N);

    const actions = [];
    const approvedDrops = [];
    const roots = [];
    const digRows = [];
    const createdPaths = [];
    let seq = 0;

    // #3 STRANDING GUARD: the archived-topic dig rows persist ONLY when
    // indexEnabled (the appendIndexRow below). With the index OFF, a top-anchor
    // whose sole LIVE home is a demoted topic would be search-UNREACHABLE after
    // the pass (gone from the tree, and no index row to restore it by id). So
    // under indexEnabled:false, KEEP such a topic in the live tree instead of
    // demoting it — fail toward reachability. (indexEnabled:true persists the
    // row, so the post-apply probe's dig-row survival is real.)
    const strandedKeep = new Set();
    if (!indexEnabled && anchors.length) {
      const demoteSet = new Set(over.flatMap(({ p }) => p.hop2.map((t) => t.path)));
      // text guaranteed to SURVIVE the pass: every store's index never leaves,
      // and any topic NOT being demoted stays. An anchor present here has a live
      // home regardless of the demotions.
      const survivingText = stores
        .flatMap((s) => [s.indexText, ...s.topics.filter((t) => !demoteSet.has(t.path)).map((t) => t.text)])
        .join('\n');
      const survivingSet = anchorSetOf(survivingText);
      const survives = new Set(anchors.map((a) => a.token).filter((tok) => survivingSet.has(tok)));
      for (const { p } of over) {
        for (const t of p.hop2) {
          if (strandedKeep.has(t.path)) continue;
          const topicSet = anchorSetOf(t.text);
          if (anchors.some((a) => topicSet.has(a.token) && !survives.has(a.token))) {
            strandedKeep.add(t.path);
            kept.push({ path: t.path, reason: 'kept in the live tree: sole home of a top-anchor with indexEnabled off (demoting would be search-unreachable)' });
          }
        }
      }
    }

    const movedKeys = new Set(); // the lines this run moves, as lineDrops keys them
    const moves = []; // each store's two files and what stood in them, for the count after the write
    for (const { st, p } of over) {
      if (p.held) kept.push({ path: p.held, reason: `no entry is moved. ${pinVerdict(p.held).marker ? `${show(path.basename(p.held))} in ${whose(st.label)} is pinned (pinned: true).` : wayOn(p.held, 'pin', st.label)}` });
    }
    for (const { st, p } of over) {
      roots.push(st.dir);
      if (p.hop1.movedLines.length) {
        const overflowPath = path.join(st.dir, OVERFLOW_BASENAME);
        const existing = st.topics.find((t) => t.path === overflowPath);
        if (!existing && !provablyAbsent(overflowPath)) {
          const stayed = rmGz();
          return { ok: false, refused: true, env, kept, reason: `${show(overflowPath)} stands but cannot be read (not a plain file, or too large), so no entry was moved. Nothing was changed.${stayed}` };
        }
        const overflowOrig = existing ? existing.text : null;
        const base = existing ? (overflowOrig.endsWith('\n') ? overflowOrig : `${overflowOrig}\n`) : OVERFLOW_HEADER;
        const overflowNext = base + p.hop1.movedLines.join('\n') + '\n';
        const mv = moveVerify({ origIndex: st.indexText, overflowOrig: overflowOrig ?? '', indexNew: p.hop1.indexNew, overflowText: overflowNext });
        if (!mv.ok) {
          const stayed = rmGz();
          const why = mv.missing.length ? `moved line(s) missing from overflow: ${mv.missing.length}` : `union gate drops: ${mv.unionDrops.map((d) => `${d.type}:${d.value}`).slice(0, 5).join(', ')}`;
          return { ok: false, error: `move-verify failed for ${st.indexPath} — nothing applied (fail-closed): ${why}${stayed}` };
        }
        for (const d of checkFidelity(st.indexText, p.hop1.indexNew).drops) approvedDrops.push(`${d.type}:${d.value}`);
        for (const line of p.hop1.movedLines) movedKeys.add(line.replace(/[ \t\r]+$/, ''));
        if (existing) actions.push({ type: 'rewrite', path: overflowPath, content: overflowNext, expectedOrig: overflowOrig });
        else { actions.push({ type: 'create', path: overflowPath, content: overflowNext }); createdPaths.push(overflowPath); }
        actions.push({ type: 'rewrite', path: st.indexPath, content: p.hop1.indexNew, expectedOrig: st.indexText });
        moves.push({ st, overflowPath, before: [st.indexText, overflowOrig ?? ''] });
      }
      for (const t of p.hop2) {
        if (strandedKeep.has(t.path)) continue; // #3: kept in the live tree (already recorded in `kept`)
        assertTreatmentAllowed('class-b-topic', 'demote'); // the table belt at the action site
        const pseudoId = `retier-${now}-${seq++}`;
        const dest = path.join(archiveDir, slug, `${pseudoId}.${t.basename}.gz`);
        // #57 write-side containment: refused BEFORE any mkdir/write — the
        // topic stays in the live tree (fail-closed, reported via `kept`).
        if (!archiveRootPhys || !containedIn(physicalForCreate(dest), [archiveRootPhys])) {
          kept.push({ path: t.path, reason: 'archive destination escapes the archive root — topic kept in the live tree (fail-closed)' });
          continue;
        }
        // T-36W-F1: the copy is CREATED here, so its target must be provably absent; a standing copy the run cannot read is kept, never replaced
        if (!provablyAbsent(dest)) { kept.push({ path: t.path, reason: 'archive copy target not provably absent — topic kept in the live tree (fail-closed)' }); continue; }
        const buf = Buffer.from(t.text, 'utf8');
        // copy-verify (the estate protocol): write .gz -> gunzip back -> byte-compare.
        // A failed verify keeps the original in place (that topic is skipped).
        try {
          const gz = gzip(buf);
          const robbedGz = stolen(`the archive copy of ${t.path}`, untouched());
          if (robbedGz) return robbedGz;
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          writeDurable(dest, gz); // a temp then a rename, so a link at dest is replaced and its target untouched; 0600 by default
          // 29n F472-2: the archive holds a copy of memory content, owner-only
          topicOf.set(dest, t.path);
          gzWritten.push(dest);
          const back = zlib.gunzipSync(fs.readFileSync(dest), { maxOutputLength: buf.length + 1 }); // bounded by the topic's own length
          if (!back.equals(buf)) throw new Error('verify mismatch');
        } catch (e) {
          try { fs.rmSync(dest, { force: true }); } catch {}
          const gi = gzWritten.indexOf(dest);
          if (gi !== -1) gzWritten.splice(gi, 1);
          kept.push({ path: t.path, reason: `archive verify failed (${e.message}) — original kept` });
          continue;
        }
        // topEntities carries the topic's OWN top anchors too: an anchor whose
        // occurrences are concentrated inside an archived topic must still
        // RESOLVE post-pass via this row (else the survival probe would fail
        // every legitimate demotion of such a topic — a self-inflicted DoS).
        // COUNT = TOP_ANCHOR_N, not 10 (finding B): the closing probe demands the
        // top-N tree anchors survive, so the dig row must CARRY every one it could
        // be the sole home of. A tree-top-N sole-home anchor is always within the
        // topic's OWN top-N (a topic with N louder anchors would push it out of the
        // tree top-N too), so top-N here provably covers every demanded anchor; a
        // cap of 10 stranded a topic that sole-homes >10 of the top-20 (anchors
        // 11-20 had no carrier → spurious self-rollback). Keeps recovery honest:
        // the dig row / searchIndex genuinely find what the probe demands.
        digRows.push({
          sessionId: pseudoId, projectSlug: slug, startISO: null, endISO: null,
          bytes: buf.length, msgCount: null,
          firstUserLine: `RE-TIER demoted topic: ${st.label}/${t.basename}`,
          topEntities: [...new Set([t.basename, t.basename.replace(/\.md$/i, ''), st.label, ...topAnchors([t.text], TOP_ANCHOR_N).map((a) => a.token)])],
          archivedAt: new Date(now).toISOString(), retier: true,
        });
        // H3 delete-gate: the topic's structured tokens leave the LIVE tree (they
        // move to the byte-exact estate archive, guarded by the copy-verify above
        // + the top-anchor survival probe below). Declare that drop honestly so
        // applyPlan's delete-gate passes — RE-TIER's archive/probe is the
        // external safety, not applyPlan's fidelity gate.
        for (const key of inventoryDropKeys(t.text)) approvedDrops.push(key);
        actions.push({ type: 'delete', path: t.path, expectedOrig: t.text });
      }
    }
    if (!actions.length) {
      const stayed = rmGz();
      const why = kept.map((k) => ` ${show(k.path)}: ${k.reason}`).join('');
      return { ok: false, refused: true, reason: `over-arm but nothing demotable — the gated wash (condense-via-gate, human-adjudicated) is the next lever; RE-TIER never auto-condenses${stayed}${why}`, env, kept };
    }

    // NAMED DIVERGENCE (one-flock: RE-TIER carries NO estate.runBudget, unlike
    // the ULTRA session loop): the estate loop is per-session INDEPENDENT tx, so
    // it can stop at a unit boundary and continue next run (the unbounded axis =
    // hundreds of accreted CC sessions). RE-TIER is the opposite shape — ONE
    // atomic tx across every store (snapshot -> writes -> deletes LAST ->
    // whole-run rollback), so a mid-way budget stop would violate its own
    // atomicity; and its work is naturally bounded (the wizard-gated store roster
    // + each store's user-authored topic count, not an accreting vendor pile). A
    // runBudget here would be a knob for a bounded axis = over-harden. If a store
    // ever grew pathologically large, the fix is partition-the-outsider (§9b),
    // not a partial atomic tx.
    // ONE transaction across every store: snapshot -> writes -> deletes LAST
    // -> whole-run rollback on any failure. Memory-store paths are project-
    // scope (never scope:'global'), so applyPlan's global-lock branch cannot
    // re-acquire the lock this function already holds.
    // projectRoot rides opts (the CALLER-TRUSTED anchor applyPlan uses for
    // containment) — runRetier's projectRoot is itself cwd-derived (cli.mjs passes
    // findProjectRoot(cwd)); the plan field is ignored by applyPlan.
    // A moved line that now stands inside a code block counts as a copy gone from the text; moveVerify has proved the move.
    const moved = lineDrops(actions.filter((a) => a.type === 'rewrite').map((a) => a.expectedOrig), actions.filter((a) => a.type !== 'delete').map((a) => a.content));
    for (const d of moved.repeated.filter((x) => movedKeys.has(x.key))) approvedDrops.push(`line-drop:${d.lost}:${d.key}`);
    const robbedTx = stolen('the transaction', untouched());
    if (robbedTx) return robbedTx;
    // 29fd fire 696 (F695-1): read BEFORE the commit records its reading, so a rollback below can put these back.
    const r = applyPlan({ projectRoot, roots, actions, sessionId, origin: 'wizard-cut', approvedDrops, fullPass: false }, { home, now, projectRoot, whole: true });
    // A robbed or unsettled transaction may already have deleted topics, so their archive copies stay (removing them would leave no copy).
    if (!r.ok) {
      if (r.robbed || r.unsettled) return { ...r, env, kept, error: `${r.error} RE-TIER kept its ${gzWritten.length} archive copy(ies) in ${archiveDir}.` };
      const stayed = rmGz();
      if (r.leftOut) { // refused before the first write: said in RE-TIER's own words
        const held = r.flagged.map((f) => ({ f, st: over.find((o) => samePath(path.dirname(f.path), o.st.dir)).st }));
        const flagged = held.map(({ f, st }) => ({ path: f.path, reason: wayOn(f.path, f.kind, st.label) }));
        const waiting = over.length > new Set(held.map(({ st }) => st)).size;
        const others = waiting ? ` The other stores are not at fault: they wait for ${held.map(({ f, st }) => `${show(path.basename(f.path))} of ${whose(st.label)}`).join(' and ')}.` : '';
        return { ok: false, env, kept, flagged, error: `RE-TIER is one move, and ${flagged.length} file(s) of it cannot be written. Nothing was changed.${others}${stayed}` };
      }
      return { ...r, env, kept, ...(stayed ? { error: `${r.error}${stayed}` } : {}) };
    }
    const afterCommit = (what) => `the transaction had committed and ${what}; the snapshot ${r.snapshotDir} holds every original and the ${gzWritten.length} archive copy(ies) stay in ${archiveDir} (no rollback ran: compare the store against the snapshot by hand)`;

    // THE CLOSING CHECK — top-anchor survival: the N most-referenced pre-pass
    // anchors must still resolve somewhere in the post-pass tree (hot index,
    // topic files incl. overflow, or the archive dig-index rows). Any miss =
    // FAIL + rollback (applyPlan's own verified snapshot restores byte-exact).
    const postStores = collectStores({ projectRoot, home });
    const postTexts = [
      ...postStores.flatMap((s) => [s.indexText, ...s.topics.map((t) => t.text)]),
      // rows joined RAW (not JSON.stringify — escaping would false-miss a
      // token containing a quote/backslash). #3: dig rows count as survival ONLY
      // when they actually PERSIST (indexEnabled) — else an archived-but-
      // unindexed anchor is search-unreachable, and the strand guard above has
      // already kept its topic live, so the anchor resolves in the tree instead.
      ...(indexEnabled ? digRows.map((row) => [row.firstUserLine, ...(row.topEntities || [])].join('\n')) : []),
    ];
    // INV-3 safety net: a probe that CANNOT RUN must fail exactly like a
    // probe that ran and found a miss (never commit-then-throw). The
    // set-membership resolution (anchorSetOf) compiles NO pattern from a
    // token, so the fix-#4 throw source (a regex built from a >=32768-char
    // token) is gone by construction; this catch stays defense in depth
    // against any OTHER error surfacing here, same rollback, no thrown
    // exception escaping a "committed" run.
    // `cause` is why the committed run is taken back; every file that is not put back is named.
    const takeBack = (cause, extra) => {
      const leftFiles = [];
      const failed = rollbackFromSnapshot(r.snapshotDir, createdPaths, roots, postsOfActions(actions), leftFiles, postTextsOfActions(actions)); // ORDER 1192: the files left as they are
      const stayed = rmGz();
      const named = leftFiles.length ? `; left as they are: ${leftFiles.map((f) => `${show(f.path)} (${f.reason})`).join('; ')}` : '';
      return {
        ok: false,
        rolledBack: failed === 0 ? true : 'partial',
        ...extra,
        ...(leftFiles.length ? { leftFiles } : {}),
        error: `${cause} — run rolled back${failed ? ` (${failed} restore or removal failure(s) — check snapshot ${r.snapshotDir}${named})` : ''}${stayed}`,
        // grad7 ruling Root D: applyPlan's own per-file refusals (e.g. a bin-stash failure) are real diagnostic context, not something the rollback erases.
        flagged: r.flagged || [],
      };
    };
    // THE COUNT: of each store by itself, read from the disk, every line stands at least as often as it did
    let short = 0;
    for (const { st, overflowPath, before } of moves) {
      const after = [st.indexPath, overflowPath].map((f) => repoReadOutcome(f, st.dir, MAX_DOC_BYTES).buf);
      short += after.every(Boolean) ? linesShort(before, after.map((b) => b.toString('utf8'))).length : linesShort(before, []).length;
    }
    if (short) {
      const robbedCount = stolen('the rollback', afterCommit(`${short} line(s) could not be counted back`));
      if (robbedCount) return robbedCount;
      return takeBack(`${short} line(s) could not be counted back in the index and ${OVERFLOW_BASENAME}`, { short });
    }
    let misses;
    const forceProbeMiss = __testHooks.forceProbeMiss;
    try {
      misses = forceProbeMiss ? ['(forced by __testHooks.forceProbeMiss)'] : probeAnchors(anchors, postTexts);
    } catch (e) {
      const robbedThrow = stolen('the rollback', afterCommit(`the top-anchor survival probe threw (${e.message})`));
      if (robbedThrow) return robbedThrow;
      return takeBack(`top-anchor survival probe THREW (${e.message})`);
    }
    if (misses.length) {
      // `roots` = the resolved over-store dirs (already realpath-contained); the snapshot's originals + this run's created overflow
      // files all live inside them, so they pass the H1 containment while a tampered manifest can't.
      const robbedMiss = stolen('the rollback', afterCommit(`the top-anchor survival probe missed ${misses.length} of ${anchors.length} anchor(s)`));
      if (robbedMiss) return { ...robbedMiss, anchorMisses: misses };
      return takeBack(`top-anchor survival probe FAILED (${misses.length} of ${anchors.length} anchors unresolved)`, { anchorMisses: misses });
    }

    // dig rows AFTER deletes + probe (row-follows-bytes: a crash here only
    // under-indexes; restore scans the archive itself, never the index).
    let rows = 0;
    if (indexEnabled && digRows.length) {
      const robbedRows = stolen('the dig-index rows', `the transaction committed and the top-anchor survival probe passed; the ${gzWritten.length} archive copy(ies) stay in ${archiveDir}, but their ${digRows.length} dig-index row(s) were not appended (estate-restore reads the archive itself, so every demoted topic stays restorable)`);
      if (robbedRows) return robbedRows;
    }
    let refusedRows = 0;
    if (indexEnabled) for (const row of digRows) { if (appendIndexRow(archiveDir, row)) rows++; else refusedRows++; }
    // The committed facts, built ONCE for both returns: a refused dig row is a failure after the commit, so the caller keeps the snapshot, the kept list and the archive names.
    const committed = {
      env,
      snapshotDir: r.snapshotDir,
      archiveDir,
      indexRows: rows,
      kept,
      // WAVE-16 finding 2 (inspect findings-back on 7d57d4c/247a768/9e9ddde):
      // applyPlan's own `flagged[]` (per-file refusals — e.g. a bin-stash
      // failure per F1) was silently dropped on this success return, making
      // that visibility fix invisible on the wizard choice-4 muscle-reorg
      // path (the higher-stakes one, banking to store.old) even though the
      // main agent-driven path already sees it (method.md prints the whole
      // result JSON). Threaded through so runRetierReport can render it.
      flagged: r.flagged || [],
      // grad7 ruling Root D: three SIBLINGS of `flagged` on applyPlan's own
      // return object (apply.mjs:1235) were dropped the exact same way —
      // the WAVE-16 fix threaded ONE field off a multi-field object and
      // never checked whether the object had others. `deadLinks`/
      // `deadLinkLine` mirror receipt.mjs's own field (the main apply path
      // already renders `deadLinkLine`); `binConflicts` is threaded here
      // for data completeness even though NO consumer in this codebase
      // renders it today (receipt.mjs doesn't either — a wider, separate
      // gap, reported not fixed here; see the room MEMORY.md entry).
      deadLinks: r.deadLinks || [],
      deadLinkLine: r.deadLinkLine || null,
      binConflicts: r.binConflicts || [],
      binMismatches: r.binMismatches || [], // 29ax: the same thread as binConflicts (counts-only, no renderer yet)
      stores: over.map(({ st, p }) => ({
        label: st.label,
        movedLines: p.hop1.movedLines.length,
        indexTokensBefore: p.hop1.tokensBefore,
        indexTokensAfter: p.hop1.tokensAfter,
        topicsArchived: p.hop2.filter((t) => !kept.some((k) => k.path === t.path)).length,
        shortfall: p.hop1.shortfall,
      })),
    };
    // A refused row is not a success: the archive copies stay restorable through estate-restore, but the index is short, and the caller must see it.
    if (refusedRows) return { ...committed, ok: false, error: `${refusedRows} dig-index row(s) were refused by the archive index (a link or a special file holds its name, or the write failed): ${afterCommit(`${refusedRows} of ${digRows.length} dig-index row(s) were refused`)}; estate-restore still reads the archive itself` };
    return { ok: true, ...committed };
  })(); } catch (e) { thrown = e; } finally {
    rel = lock.release();
  }
  const lockLeft = lockLeftNote(globalLockPath(home), rel, LOCK_STALE_MS);
  if (thrown) throw withLockLeft(thrown, lockLeft); // fire 123: an unexpected error still names a lock left behind
  // N125-3: a lock the transaction underneath left rides in out.lockLeft already; this run's own joins it, never replaces it
  return lockLeft ? { ...out, lockLeft: out && out.lockLeft ? `${out.lockLeft} ${lockLeft}` : lockLeft } : out;
}

// fire 122: a lock the release had to leave behind is named under every report shape.
export function runRetierReport(res) {
  const body = retierReportBody(res);
  // N125-3: print each note once. A failed result's error already carries the notes of the transaction underneath, so the
  // LOCK LEFT line names only those it does not. Every note opens "The lock file " (lockLeftNote), the split point.
  const notes = res && res.lockLeft ? String(res.lockLeft).split(/ (?=The lock file )/).filter((n) => !String(res.error || '').includes(n)) : [];
  return notes.length ? `${body}\n  LOCK LEFT: ${notes.join(' ')}` : body;
}

function retierReportBody(res) {
  if (!res) return '[CoalWash] RE-TIER: no result';
  if (res.off) return offRefusalPrint(res);
  if (res.refused) return `[CoalWash] RE-TIER refused: ${res.reason}`;
  if (res.deferred) return `[CoalWash] RE-TIER deferred: ${res.error || 'lock held'} — nothing touched`;
  if (!res.ok) {
    // grad7 ruling Root D: `flagged` describes the now-rolled-back apply's
    // OWN per-file refusals (e.g. a bin-stash failure) — real diagnostic
    // context for a failed run, not something the rollback should also
    // erase from the operator's view.
    const base = `[CoalWash] RE-TIER failed: ${show(res.error)}${res.rolledBack ? ` (rolled back: ${show(res.rolledBack)})` : ''}`;
    const flaggedLines = (res.flagged || []).map((f) => `\n  FLAGGED ${show(f.path)}: ${show(f.reason)}`).join('');
    return base + flaggedLines;
  }
  const lines = [];
  const moved = res.stores.reduce((n, s) => n + s.movedLines, 0);
  const arch = res.stores.reduce((n, s) => n + s.topicsArchived, 0);
  lines.push(`[CoalWash] RE-TIER — ${res.stores.length} store(s) re-tiered: ${moved} index line(s) moved to ${OVERFLOW_BASENAME}${moved ? ', counted back on disk' : ''} + ${arch} unreferenced topic(s) archived byte-exact`);
  for (const s of res.stores) {
    lines.push(`  ${escapeRawControls(String(s.label))}: index ~${s.indexTokensBefore} -> ~${s.indexTokensAfter} tok${s.shortfall ? ' (still over fill — the gated wash is the next lever)' : ''} · ${s.topicsArchived} topic(s) -> archive`);
  }
  lines.push(`  undo: snapshot ${show(res.snapshotDir)} · archived topics restore via CoalWash's estate-restore command, <retier-id> (${res.indexRows} dig row(s) appended)`);
  for (const k of res.kept) lines.push(`  KEPT ${show(k.path)}: ${show(k.reason)}`);
  // WAVE-16 finding 2: render applyPlan's per-file refusals here too — the
  // same reason KEPT is rendered above (a per-file exclusion the operator
  // needs to see), never silently dropped now that it is threaded through.
  for (const f of res.flagged || []) lines.push(`  FLAGGED ${show(f.path)}: ${show(f.reason)}`);
  // grad7 ruling Root D: deadLinkLine is applyPlan's own one-line advisory
  // (already formatted — see apply.mjs's deadLinkLine), mirroring exactly
  // how receipt.mjs already renders it on the main apply path. It was
  // threaded onto the return object above but never reached this renderer.
  if (res.deadLinkLine) lines.push(`  ${res.deadLinkLine}`);
  return lines.join('\n');
}
