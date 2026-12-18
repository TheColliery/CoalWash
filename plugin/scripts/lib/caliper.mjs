// ponytail: 1147 lines at declaration — one hysteresis state machine: the verdict logic (Schmitt trigger, econ latch, crossings) defines the SEMANTICS of the persisted fields it reads back, and the STATE_SCHEMA reset discipline audits field meaning against rulings; splitting verdict from state separates each field's writer from the logic that gives it meaning.
// caliper.mjs — footprint measurement + the ceiling verdict + the economic
// break-even math.
//
// TASK #4 (USER ruling, 2026-08-03) — THE FULL DEFINITION TRACKS MUSCLE 1:1,
// CONTINUOUSLY, and it SUPERSEDES both prior wall models (beta.12's
// BMI-vs-stamped-floor Schmitt AND 0r's fatMultiple x floor growable wall).
// Verbatim: "กล้ามโต 10 หน่วย นิยาม FULL โต 10 หน่วย" — muscle grows 10 units,
// the FULL definition grows 10 units. Not a multiplier, not a re-stamp, not
// event-driven: the threshold is a FUNCTION of current muscle mass recomputed
// at every gauge, so no "waiting for a successful clean" state can exist to
// get stuck in. The stamped lean floor is RETIRED as a band driver — the live
// defect this fixes: BMI = footprint / install-floor with the floor written
// once and `setLeanFloor` carrying ZERO production callers meant every token
// of legitimate muscle growth was silently attributed to FAT, latching an
// all-muscle store into FULL forever (measured on the umbrella store:
// footprint 28,833 -> 58,836 tok of real campaign history, band FULL every
// session, force firing and cutting nothing — the cry-wolf failure).
//
// THE NEW AXIS — CERTAIN FAT, measured from CONTENT at every gauge:
//   mechFatTokens — what the mechanical tier can PROVE is fat right now
//                   (see mechFatFromText: exact-duplicate substance lines +
//                   blank-run excess). A LOWER BOUND by construction: code
//                   counts only what it can prove; semantic fat is invisible
//                   to it (it always was — the old definition merely
//                   PRETENDED to see it by attributing all growth to fat).
//   muscleTokens  — footprint − mechFat: everything not provably fat is
//                   muscle until a human/semantic tier says otherwise. The
//                   fail direction of an estimator miss is toward MUSCLE =
//                   toward silence, the direction this fix exists to force.
//   the 1:1 line  — a store enters OBESE exactly when footprint exceeds
//                   muscleTokens + FAT_ARM_TOKENS. d(line)/d(muscle) = 1:
//                   muscle +10 => threshold +10, continuously, no stamp.
// Hysteresis stays a Schmitt trigger, re-axed onto mechFat (never a clock):
//   armed OFF -> ON  requires mechFat >= FAT_ARM_TOKENS
//   armed ON  -> OFF requires mechFat <= FAT_REARM_TOKENS
//   the dead zone between the marks holds whatever state it already had.
// Bands (nesting unchanged, LEAN < OBESE < FULL):
//   LEAN  — no provable fat worth acting on. Silent.
//   OBESE — certain fat armed but carry < wash: auto-Quick-silent, never asks (a return is asked; see the return branch).
//   FULL/economic — certain fat armed AND **BOTH** break-evens hold (task #4
//           condition 2): (a) cutting the CERTAIN FAT pays (breakEven over
//           mechFat) AND (b) reorganising NON-COMPACT MUSCLE pays (breakEven
//           over the retier envelope's demotable mass — the wizard tier this
//           ask opens is "Fat + reorganize muscle", and the reorganize half
//           was never costed before; a fat-only payoff must not open a
//           two-part paid run). Both proofs fresh, both shown.
//           Q2's per-episode latch survives (econLatched) — and its escape is
//           now CONTINUOUS: Quick removing the certain fat drops mechFat
//           under FAT_REARM_TOKENS and the band falls to LEAN by measurement,
//           not by any post-clean stamp (the old comment here documented "the
//           post-clean floor stamp collapsing BMI" as the escape — that stamp
//           was an uncalled function; the escape it described did not exist).
// The WALL is the REAL capacity line only — footprint >= capacityTokens, or
// the CC index caps: capHit while armed = FULL/'absolute-cap' (certain fat
// exists — wash first); capHit while un-armed = FULL/'externalize' (~all
// muscle; washing cannot help, advise externalizing/splitting). The
// fullPercent x capacity heuristic and the fatMultiple x floor wall are both
// RETIRED (each was a stamp/percent proxy that false-FULLed on muscle);
// their config keys are read-tolerated and ignored, the forceMode precedent.
//
// FORCE AT FULL IS UNCONDITIONAL (0m "FORCE = THE FREE TIER, NO PROOF
// NEEDED" + "FORCE IS A DICTATOR, NO OFF SWITCH"): every FULL crossing —
// economic AND absolute-cap, never externalize — force-runs the FREE
// mechanical Quick pass under the same standing consent as OBESE's
// auto-Quick; the deterministic break-even proof is NOT a gate on that free
// tier (it governs the PAID wizard — it still DEFINES the economic band
// above and backs the wizard ask's shown numbers). No FULL flag is
// persisted beyond the two episode bits (MEMORY.md "NO FULL FLAG AT ALL"):
// the wall is a STATELESS check recomputed fresh at every gauge call from
// the current footprint alone; only the ceiling's hysteresis bit (`over`,
// cached as `overCeiling`) and the economic latch (`econLatched`, 0g Q2) are
// carried between gauges — each a fact about its own trigger's state, not an
// "armed forever" residue (both fall with the band: LEAN writes them false).
//
// Token counts are ESTIMATES (chars heuristic: ~4 chars/token ASCII, ~1.5
// chars/token non-ASCII) — always label them "~est"; bytes/chars are the
// deterministic, reproducible measures.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto'; // U7: CSPRNG suffix for the write temp below (zero-dep builtin)
// findProjectRoot/physicalDir: the room's ONE root resolver — the stray-state
// detector re-uses it rather than hand-rolling a second walk.
import { claudeBaseDir, claudeBaseDirs, findProjectRoot, physicalDir, readRepoFileBounded, repoReadOutcome, MAX_DOC_BYTES, MAX_CONFIG_BYTES, ROOT_MARKERS } from './config-load.mjs';
import { parseJsonc } from './jsonc.mjs';
// task #13 (OS-citizen state): the per-project state path RIDES the CC memory
// dir, so we reuse the SAME adapter discovery computes (ccMemoryDir/ccProjectSlug)
// + the SAME realpath containment primitives (physicalOrNull/containedIn) the
// write path uses — never a re-hardcoded path or a hand-rolled containment.
import { ccMemoryDir, ccProjectSlug, physicalOrNull, containedIn, heldPath } from './class-b.mjs';
import { openPlainFile, escapesRoot, writeOwnTemp, renameOwnTemp, replaceFile } from './repo-fs.mjs';

// ---------------------------------------------------------------------------
// constants — PLACEHOLDERS, calibrate at the fidelity benchmark (2026-07-08
// amendment: "Numbers = placeholder constants in code, calibrate at benchmark")
// ---------------------------------------------------------------------------
// LEGACY (task #4): CEILING_BMI / CEILING_REARM_BMI drove the retired
// BMI-vs-stamped-floor Schmitt. Exported still (state migration comments +
// history cite them by name — config-schema.mjs's own ordering-clamp note
// among others); no band logic reads them any more.
// FAT_MULTIPLE_DEFAULT (the sibling that drove the 0r floor-multiple wall)
// was cut here (board #72 ponytail-audit finding #1, 2026-08-08): unlike
// these two, nothing anywhere — code, test, or comment — cited it by name;
// the "history cites it" reason this comment used to claim for all three
// never actually applied to this one.
export const CEILING_BMI = 1.5;
export const CEILING_REARM_BMI = 1.2;
// TASK #4 — the certain-fat Schmitt marks (tokens, not a ratio). PLACEHOLDERS
// like every constant in this block, calibrate at the benchmark. The arm mark
// deliberately reuses REGAUGE_DELTA_TOKENS' own "a REAL content change" scale
// (~500 tok ~ a genuine MEMORY.md crystallize append): certain fat below the
// scale of one real append is noise the sweep should not churn on. Re-arm at
// 200 keeps the Schmitt's dead zone (a 40% margin below the 500-tok arm
// mark — standard hysteresis sizing, not a claim that any pass reaches it
// automatically: the mechanical tier has no cutter for this fat class, see
// method.md §1; the dead zone only clears when someone — agent, human, or
// the wizard — actually edits the file down).
export const FAT_ARM_TOKENS = 500;
export const FAT_REARM_TOKENS = 200;
// mechFatFromText's substance threshold: a trimmed line must carry at least
// this many chars before an exact repeat of it counts as duplicate FAT —
// shorter repeats are markdown STRUCTURE (table separators, fence markers,
// list bullets, `---` rules) that legitimately recurs. Placeholder, same
// convention.
export const MECH_DUP_MIN_CHARS = 24;
// Floor-sanity lower bound ("<~10KB no-measure", the beta.6 floor-guard
// family's other half — sanitizeLeanFloor below already guards the UPPER
// bound): a floor this small can't support a trustworthy RATIO — a trivial
// absolute difference reads as a huge BMI swing on a near-empty project.
// ~10KB of ASCII text -> ~2500 tok (the tokensEstFromBytes heuristic, /4).
export const FLOOR_MIN_TOKENS = 2500;
// CWK-081 — THE CONSERVATIVE CAPACITY DEFAULT, DERIVED, not inherited. This is
// the "unknown -> conservative estimate + flag" branch of the blueprint's own
// capacity contract (COALWASH_BLUEPRINT.md:115); the DISCOVERY branch is
// discoverCapacity() below, and every caller that can reach it should.
//
// THE TWO TERMS, each sourced rather than guessed:
//   (a) 200,000 — the window this code DEFAULTS to when it discovers none
//       (CAPACITY_TOKENS, 167,000 usable). Discovery itself accepts a
//       reported raw window from 133,000 (100,000 usable) up to 5,000,000:
//       CAPACITY_DISCOVERY_MIN_TOKENS/_MAX_TOKENS and usableFromRawWindow,
//       below. The default is still a live window: Opus 4.8 and later can run
//       with a 200K context window on platforms such as Amazon Bedrock,
//       Google Cloud's Agent Platform and Microsoft Foundry, and
//       CLAUDE_CODE_DISABLE_1M_CONTEXT=1 holds the native-1M models at the
//       200K boundary (Claude Code's model configuration page, read
//       2026-10-08). It is NOT the smallest window a session can compact at:
//       a user may set a smaller auto-compact window
//       (/autocompact and --autocompact accept 100K to 1M; the
//       autoCompactWindow setting and CLAUDE_CODE_AUTO_COMPACT_WINDOW set the
//       same window), and this code does not read that setting today, so on
//       such a session this default overstates the room. That residual is
//       named, not closed.
//       History: this file's earlier comment recorded the range as "a 200k
//       standard to a 1M-token beta ceiling depending on tier/org". On the
//       Anthropic API the current models now run the 1M window on every plan.
//       The smaller window is the conservative direction for a CEILING:
//       assuming a 1M window on a 200k session leaves CoalWash silent while
//       the session is genuinely out of room (the CWK-086 shape — a governance
//       layer that grew past what the platform could load, with nothing
//       warning), whereas assuming 200k on a 1M session costs one early FULL
//       band, which routes to a free mechanical sweep and one ask, never to
//       data loss.
//   (b) 33,000 — the AUTO-COMPACT RESERVE, measured by this room's own record:
//       a 1M-window model reports 967k usable in the platform's own /context
//       readout. The denominator is the USABLE window, never the raw one, so
//       the reserve is subtracted here once and every consumer inherits it —
//       INCLUDING discoverCapacity()'s discovery branch, which takes the same
//       absolute figure off whatever raw window it finds.
//       THE TRANSFER IS THE UNTRACEABLE STEP, and INSPECT M1 is right that
//       calling both terms "sourced" hid it. The reserve is TREATED AS ABSOLUTE
//       — the same 33,000 subtracted from a 200,000 window as from a 1,000,000
//       one — and the evidence for absoluteness is n=1, AT 1M. Nothing in the
//       cited source establishes that the reserve does not scale with the
//       window. If it were instead PROPORTIONAL (~3.3%), the usable 200k window
//       would be ~193,400 and this default is ~26,400 tok more conservative
//       than its own arithmetic implies. That is the SAFE direction (it
//       over-fires FULL, which routes to a free sweep and one ask, never to
//       data loss), so it is not a live defect — it is a step a reader must be
//       able to trace, and now can. Re-derive it the moment a second window
//       size can be measured; until then this term is a HYPOTHESIS exactly as
//       the constant below already says of itself.
//
// WHY 600000 IS RETIRED AND THIS IS NOT "GUESSING LOWER". The 2026-07-09
// recalibration raised the stand-in to 600k because the 200k-era number
// "false-FULLed on plain muscle forever" — but that false-FULL came through the
// `fullPercent x capacity` PROXY (6% of 200k = 12k, which a healthy ~29k floor
// clears trivially), and task #4 RETIRED that proxy: the wall is now the RAW
// capacity line (`footprintTokens >= capacityTokens`). So the reason the number
// was raised no longer exists, and 600k was left standing as an unexamined
// inheritance — the thing this row was opened to stop.
//
// STILL A HYPOTHESIS. It is a DEFAULT, not a measurement, which is exactly why
// discoverCapacity() reports its `source` and callers surface it (gaugeLine).
export const CAPACITY_STANDARD_WINDOW_TOKENS = 200000;
export const CAPACITY_AUTOCOMPACT_RESERVE_TOKENS = 33000;
export const CAPACITY_TOKENS = CAPACITY_STANDARD_WINDOW_TOKENS - CAPACITY_AUTOCOMPACT_RESERVE_TOKENS;
// The memory-index caps, in the PLATFORM's own units (CWK2-067). Claude Code 2.1.310, measured 2026-10-25
// (scratchpad/18a/cwk2-067-evidence.md): the index check compares the TRIMMED text's JavaScript string length
// (UTF-16 code units) against 25,000, and its line count (the trimmed text's newlines + 1) against 200. Bytes
// are not the unit of this cap. Version-bound: re-read at the next major Claude Code change.
export const CC_INDEX_CAP_CHARS = 25000;
export const CC_INDEX_CAP_LINES = 200;
// The platform reads the index with a 4 x 25,000 = 100,000-byte bound. A UTF-8 character is at most 4 bytes, and a
// 4-byte one is 2 UTF-16 units, so 100,000 bytes always hold at least 25,000 units: an index past this bound trips
// without being read. That holds for the untrimmed read. Trimming can drop whitespace, so a whitespace-heavy head can
// leave fewer than 25,000 units inside the bound; the saturation is then an over-trip, the fire-safe direction, never
// an under-trip (INSPECT 178 L178-2).
export const CC_INDEX_READ_CAP_BYTES = 4 * CC_INDEX_CAP_CHARS;
export const RUN_COST_MULTIPLIER = 3; // one Full run ~ store read x2 (outsider+insider) + rewrite
export const ECON_HORIZON_DAYS = 14; // carry-cost horizon the break-even is judged against
export const STAMP_RING_MAX = 60; // per-project session-stamp ring buffer cap
// WARP-HOLE (beta.13 item 3, MEMORY.md "WARP-HOLE + WARM COST"): the Stop
// hook's cheap gate re-stats the always-loaded paths cached at the last gauge
// and only pays for a full re-gauge once the byte delta implies a REAL
// content change. PLACEHOLDER, reasoned not measured (same convention as
// CAPACITY_TOKENS/FLOOR_MIN_TOKENS): ~500 tok (~2KB ASCII) is small enough to
// catch a genuine MEMORY.md crystallize append (the scenario this feature
// exists for) but large enough to ignore incidental noise (a timestamp edit,
// a few words). Recalibrate at the benchmark once real Stop-tick data exists.
export const REGAUGE_DELTA_TOKENS = 500;
// Defensive cap on the always-loaded PATH LIST cached for the re-stat gate —
// state-size hygiene, the same discipline as STAMP_RING_MAX/RULES_FILE_CAP. A
// truncated list only narrows the delta gate's visibility (a missed file
// among the excess never widens past the existing next-SessionStart catch),
// never breaks anything.
export const ALWAYS_LOADED_PATHS_CAP = 200;

// CWK-057 -- the two SCAN-scope cuts this room actually has, and the ONE place
// the "ON = no cut" rule lives. Kept as a pure function of a BOOLEAN (never of
// the config object) so caliper stays free of a config-schema import, and so a
// caller is forced to have already read the key through the clamped cascade.
// Strict `=== true`: only a real boolean arms it, never truthy junk.
export const READ_BUDGET_DEFAULT = 262144;
export function readBudgetFor(scanEverything, fallback = READ_BUDGET_DEFAULT) {
  return scanEverything === true ? Infinity : fallback;
}
const DAY_MS = 86400000;

// ---------------------------------------------------------------------------
// measurement
// ---------------------------------------------------------------------------

// ~est token count from text: ASCII ~4 chars/token, non-ASCII ~1.5 chars/token.
export function tokensEst(text) {
  const s = String(text);
  let ascii = 0;
  let non = 0;
  for (let i = 0; i < s.length; i++) (s.charCodeAt(i) < 128 ? ascii++ : non++);
  return Math.round(ascii / 4 + non / 1.5);
}

// ~est token count from a byte size alone (ASCII assumption — used when the
// content is deliberately not read, e.g. the recall store on the hook path).
export function tokensEstFromBytes(bytes) {
  return Math.round(bytes / 4);
}

// gzip ratio (compressed/raw, 0..1] — a cheap redundancy proxy: LOW = highly
// compressible = repetitive content (a fat signal). Purely informational.
export function gzipRatio(text) {
  const buf = Buffer.from(String(text), 'utf8');
  if (!buf.length) return 1;
  return zlib.gzipSync(buf).length / buf.length;
}

// TASK #4 — the CERTAIN-FAT estimator: what the mechanical tier can PROVE is
// fat in this text, right now, from content alone. Two classes only, both
// deterministic:
//   (a) exact-duplicate SUBSTANCE lines — a trimmed line of >=
//       MECH_DUP_MIN_CHARS chars repeating verbatim within the file; every
//       occurrence beyond the first counts (the broom's own flagship certain
//       cut: an exact dup is provable garbage, its first copy is the content).
//       WITHIN-file only, by design: a byte-identical copy ACROSS files is a
//       policy decision (the KoharuTH managed-pack lesson — deleting a local
//       copy of a global pack changes future load behavior), never certain.
//   (b) blank-run excess — blank lines beyond 2 consecutive (pure spacing;
//       the Quick tier's whitespace class).
// Everything else is MUSCLE to this estimator. That is the honest direction:
// this is a LOWER BOUND on fat, so a miss reads as muscle and the band stays
// SILENT — the task-#4 fail direction. Semantic fat (verbose wrapping,
// restatement in different words) is invisible here and stays the wizard's
// judgment; the old definition never saw it either, it only pretended to by
// billing all growth as fat.
export function mechFatFromText(text) {
  const lines = String(text).split(/\r?\n/);
  const seen = new Map();
  let dupTokens = 0;
  let blankTokens = 0;
  let blankRun = 0;
  for (const raw of lines) {
    const t = raw.trim();
    if (!t) {
      blankRun++;
      if (blankRun > 2) blankTokens += 1; // ~1 tok per excess blank line (a newline's worth)
      continue;
    }
    blankRun = 0;
    if (t.length >= MECH_DUP_MIN_CHARS) {
      const n = seen.get(t) || 0;
      if (n >= 1) dupTokens += tokensEst(raw);
      seen.set(t, n + 1);
    }
  }
  return { tokensEst: dupTokens + blankTokens, dupTokens, blankTokens };
}

// The memory index's cap units from its TRIMMED text, as the platform counts them (CWK2-067): characters are the
// trimmed JavaScript string length, lines are its newlines + 1. tokens is RE-TIER's own measure of the whole text
// (retier.mjs planStore: tokensEst of the index file), which the reorg proof uses too (INSPECT 178 L178-4). One helper,
// both read paths.
function indexUnitsOf(text) {
  const trimmed = text.trim();
  return { chars: trimmed.length, lines: trimmed.split('\n').length, tokens: tokensEst(text) };
}

// Measure a discovered class-B entry set. Reads content ONLY for always-loaded
// entries (small by definition) up to `readBudgetBytes`; recall entries are
// sized from stat bytes (deterministic) with the ASCII token heuristic.
// TASK #4: the same read now also feeds the certain-fat estimator — m.mechFat
// accumulates mechFatFromText over every always-loaded text actually read.
// An entry NOT read (over the read budget, or a read error) contributes 0
// certain fat: can't see it -> can't prove it's fat -> counts as muscle ->
// the band stays quiet (the fail-toward-silence direction, deliberately).
export function measureEntries(entries, { readBudgetBytes = 262144, withGzip = false } = {}) {
  const m = {
    files: entries.length,
    totalBytes: 0,
    totalTokensEst: 0,
    alwaysLoaded: { files: 0, bytes: 0, tokensEst: 0 },
    index: { bytes: 0, chars: 0, lines: 0, tokens: null }, // chars + lines: the platform's units (CC_INDEX_CAP_CHARS, CC_INDEX_CAP_LINES); bytes: a stat fact; tokens: RE-TIER's measure, null until read
    mechFat: { tokensEst: 0, dupTokens: 0, blankTokens: 0 }, // task #4 — certain fat, accumulated from the texts read below
    gzipRatio: null,
    est: true, // token numbers are estimates — receipt must label "~est"
  };
  let readSoFar = 0;
  const gzParts = [];
  for (const e of entries) {
    m.totalBytes += e.bytes;
    let tok = tokensEstFromBytes(e.bytes);
    // CWK2-067: an index past the platform's read bound is never read, so the cap trips without a read.
    const indexPastReadBound = e.kind === 'memory-index' && e.bytes > CC_INDEX_READ_CAP_BYTES;
    if (e.alwaysLoaded) {
      m.alwaysLoaded.files++;
      m.alwaysLoaded.bytes += e.bytes;
      // CWK2-029 (b): a statOnly entry (a class-B file OUTSIDE the project, ~/.claude and its ancestor governance) is
      // sized from stat and never read, whatever the budget or scanEverything says.
      if (!e.statOnly && !indexPastReadBound && readSoFar + e.bytes <= readBudgetBytes) {
        try {
          // CWK-137: bounded and kind-gated. The budget above is judged on a STAT size
          // taken at discovery; the read itself trusted the path, so a file swapped or
          // grown in between -- or scanEverything's lifted budget -- read without limit.
          // A refusal takes the catch below: the stat estimate stands, 0 certain fat.
          const text = readRepoFileBounded(e.path, null, MAX_DOC_BYTES); // E2-4: root null kept: a class-B entry discovery already realpath-checked inside the home/project trees
          if (text === null) throw new Error('refused or unreadable');
          readSoFar += e.bytes;
          tok = tokensEst(text);
          if (withGzip) gzParts.push(text);
          const mf = mechFatFromText(text);
          m.mechFat.tokensEst += mf.tokensEst;
          m.mechFat.dupTokens += mf.dupTokens;
          m.mechFat.blankTokens += mf.blankTokens;
          if (e.kind === 'memory-index') {
            m.index.bytes = e.bytes;
            Object.assign(m.index, indexUnitsOf(text));
          }
        } catch {
          // stat-based estimate stands; unread => 0 certain fat (muscle).
          // The index CAP legs are a different question from fat, though: bytes
          // is a stat fact, knowable without reading. Setting it here keeps the
          // bytes leg alive on a read error instead of silently zeroing BOTH
          // index legs (a capacity wall that dies quietly is worse than one
          // that fires); lines stays 0, which is the safe direction for the
          // one leg we genuinely cannot compute.
          // CWK2-067: the characters of an index we could not read are unknown; its stat bytes are an UPPER bound
          // (a character is at least one byte), so the cap stays fire-safe, the direction this leg has always taken.
          if (e.kind === 'memory-index') { m.index.bytes = e.bytes; m.index.chars = e.bytes; }
        }
      } else if (e.kind === 'memory-index') {
        // THE CAP LEGS MUST NOT DEPEND ON DISCOVERY ORDER. `bytes` was always
        // set here; `lines` was not, so the `indexLines >= CC_INDEX_CAP_LINES`
        // leg of capHit silently read 0 and could never fire for an index
        // entry sitting past the read budget. That is exactly backwards: the
        // memory-index entry is LAST in discovery order, so it is the FIRST
        // pushed out as the corpus grows — the leg died precisely as the
        // corpus grew toward the wall it guards.
        //
        // The line count is recovered with a BOUNDED read, never by widening
        // the global budget: an index past CC_INDEX_READ_CAP_BYTES already
        // trips the cap unconditionally (CWK2-067), so the read happens only
        // BELOW that bound — which bounds it at 100,000 bytes, once,
        // for the single memory-index entry. `readSoFar` is deliberately not
        // charged: this is a cap check, not part of the fat scan, and the
        // overage is bounded by construction rather than by inspection.
        // The text is used for newlines ONLY and never reaches
        // mechFatFromText — the fat definition is untouched.
        m.index.bytes = e.bytes;
        // Not measured in characters here, so the stat bytes stand as the fire-safe upper bound (see the read-error
        // path above); past the read bound the index is saturated and trips without being read (CWK2-067).
        m.index.chars = indexPastReadBound ? CC_INDEX_CAP_CHARS : e.bytes;
        // INSPECT 99 L99-2: a statOnly index keeps its stat bytes and is never read, not even for its line count.
        if (!e.statOnly && !indexPastReadBound) {
          try {
            const t = readRepoFileBounded(e.path, null, CC_INDEX_READ_CAP_BYTES); // CWK-137: bounded. CWK2-067: the platform's own read bound, not MAX_DOC_BYTES
            if (t !== null) Object.assign(m.index, indexUnitsOf(t));
          } catch { /* unreadable: chars keeps its stat bound, lines stays 0 — the same fire-safe direction as the read-error path above */ }
        }
      }
      m.alwaysLoaded.tokensEst += tok;
    }
    m.totalTokensEst += tok;
  }
  if (withGzip && gzParts.length) {
    try { m.gzipRatio = Number(gzipRatio(gzParts.join('\n')).toFixed(3)); } catch { /* informational only */ }
  }
  return m;
}

// WARP-HOLE (beta.13 item 3) — the CHEAP half of the Stop-hook re-gauge gate:
// sums CURRENT byte sizes for an already-discovered path list via fs.statSync
// ONLY (no directory walk, no content read). MEASURED ad-hoc during dev
// (reproduce by timing statOnlyFootprintBytes vs discoverClassB+measureEntries;
// the WARP-HOLE BEHAVIOR is pinned in conductor.test.mjs — the timing itself is
// deliberately NOT a flaky in-suite ms-assertion): ~0.15-0.3ms on the
// flock's heaviest room (CoalWash's own, 11 always-loaded files) — cheap enough
// to run on EVERY Stop call, unlike a full discoverClassB+measureEntries
// re-gauge, which blows the Phoenix #3 <=5ms happy-path budget if paid
// unconditionally.
// ⚠ THE FULL-PASS FIGURE THAT USED TO SIT HERE (~7-18ms) IS RETIRED AS A LIVE
// CLAIM (CWK-082 F4): re-measured on the REAL call at this box, discoverClassB
// alone runs several times that. The numbers, their n and their derivation live
// in the findings-back record, never pinned in a comment where they rot — and
// the re-measurement only strengthens the design, since the full pass is even
// more worth gating than the old figure suggested. The RATIO is the point here,
// not either number: the stat-only gate is cheap, the full pass is not. A
// path that no longer exists contributes 0 (folds naturally into the delta —
// a legitimate shrink signal, never a special case).
export function statOnlyFootprintBytes(paths) {
  let bytes = 0;
  for (const p of Array.isArray(paths) ? paths : []) {
    try { bytes += fs.statSync(p).size; } catch { /* gone -> contributes 0 */ }
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// band verdict
// ---------------------------------------------------------------------------

// wasOver: the ceiling's hysteresis state as of the LAST recorded verdict
// (cached `overCeiling` — see recordVerdict below). Defaults false (a fresh
// project starts un-armed, the same as the old bootstrap LEAN default).
//
// economical / wasEconLatched (0g + 0g-RESOLUTION): the fresh
// breakEven().economical for THIS gauge (Q4 — the caller computes economics
// BEFORE the band now, because the band depends on it) and the latch as of
// the LAST recorded verdict (cached `econLatched`). Both default false, so
// every pre-0g caller/test gets the pre-0g band behavior unchanged. The
// latch (Q2) sets whenever the band lands FULL with the ceiling armed and
// the economic proof fresh-true, holds through armed sessions where the
// fresh proof dips (boundary drift must not flap the band — no second
// Schmitt threshold), and falls the moment the ceiling itself disarms
// (LEAN — the episode reset; FULL ⊂ OBESE means an un-armed store can never
// stay FULL on a stale latch).
// floorProvisional (0j): the floor on file is the install-time PROVISIONAL
// baseline, not a gate-passed lean proof. One behavioral consequence, in the
// capHit branch below: a provisional baseline cannot certify "~all muscle"
// (pre-existing fat is baked into it), so an over-the-wall store keeps the
// wash-first 'absolute-cap' diagnosis instead of 'externalize' until a real
// clean has proven what the muscle actually is.
export function bandVerdict({
  footprintTokens,
  mechFatTokens = 0,
  capacityTokens = CAPACITY_TOKENS,
  indexChars = 0,
  indexLines = 0,
  wasOver = false,
  economical = false,
  wasEconLatched = false,
} = {}) {
  // TASK #4 — muscle is MEASURED at every gauge, never stamped: everything
  // the certain-fat estimator cannot prove is fat is muscle. The 1:1 line
  // (the file-top ruling, "กล้ามโต 10 หน่วย นิยาม FULL โต 10 หน่วย"): the
  // fat band arms exactly when footprint exceeds muscle + FAT_ARM_TOKENS,
  // so d(threshold)/d(muscle) = 1 — muscle +10 => threshold +10,
  // continuously, with no stamp to lag behind and no event to miss.
  const fat = Math.max(0, Math.round(mechFatTokens));
  const muscleTokens = Math.max(0, Math.round(footprintTokens - fat));
  // The WALL is the REAL capacity line only (the raw working-window
  // placeholder + the CC index caps, both person-independent machine
  // limits). The fullPercent%-of-capacity heuristic and the 0r
  // fatMultiple x floor wall are RETIRED — each was a proxy that read
  // muscle growth as capacity pressure (the task-#4 false positive).
  const capHit =
    footprintTokens >= capacityTokens ||
    indexChars >= CC_INDEX_CAP_CHARS || // CWK2-067: the platform's unit, characters of the trimmed index
    indexLines >= CC_INDEX_CAP_LINES;
  // bmi survives as an INFORMATIONAL ratio only — footprint over MEASURED
  // muscle, no longer footprint over a stamped floor and no longer a band
  // driver. Kept because stats/receipts render it.
  //
  // IT DOES NOT MEAN "provably-pure muscle", which is what this comment used
  // to claim. muscle = footprint - fat, so fat=0 forces bmi to exactly 1.00 by
  // arithmetic — 1.00 reports that the estimator PROVED NOTHING, never that the
  // corpus was proven clean. The distinction matters because the estimator's
  // floor is a lower bound: unread and unprovable content counts as muscle, so
  // a store full of semantic bloat also lands on 1.00. gaugeLine suppresses the
  // ratio at fat=0 for exactly this reason.
  const bmi = muscleTokens > 0 ? footprintTokens / muscleTokens : null;
  // Schmitt-trigger hysteresis, re-axed onto CERTAIN FAT (tokens, not a
  // ratio): once armed, fat must fall to the LOW mark to disarm; once
  // disarmed, fat must reach the HIGH mark to arm again. Anti-flap lives in
  // the metric, never a clock — unchanged discipline, new axis.
  const over = wasOver ? fat > FAT_REARM_TOKENS : fat >= FAT_ARM_TOKENS;
  // 0g Q1+Q2 survive on the new axis: FULL/economic = armed AND (fresh
  // proof OR the per-episode latch). `economical` here is the CALLER's
  // combined proof — task #4 condition 2: BOTH break-evens (certain fat AND
  // demotable muscle) must hold; gaugeVerdict ANDs them before this call.
  // The latch's escape is continuous now: whatever actually cuts the
  // certain fat (a hand edit, the wizard — Quick itself has no cutter for
  // this class, see method.md §1) drops the re-measured fat under
  // FAT_REARM_TOKENS, and the next LEAN gauge writes the latch false.
  const econFull = over && (economical || wasEconLatched);
  // hardCeilingTokens: the display "wall" — the real capacity line when that
  // is what fired, else the 1:1 fat line (muscle + arm mark), which moves
  // with muscle by construction.
  const fatLineTokens = muscleTokens + FAT_ARM_TOKENS;

  if (capHit) {
    // The one PERSON-INDEPENDENT line. Certain fat present -> wash first
    // ('absolute-cap' — it may not be enough, but it helps and it is free);
    // ~all muscle -> 'externalize' (a wash cannot shrink muscle; advise
    // moving muscle out / splitting, never "wash harder").
    return over
      ? { band: 'FULL', reason: 'absolute-cap', bmi, over, econLatched: econFull, muscleTokens, hardCeilingTokens: capacityTokens }
      : { band: 'FULL', reason: 'externalize', bmi, over, econLatched: false, muscleTokens, hardCeilingTokens: capacityTokens };
  }
  if (econFull) return { band: 'FULL', reason: 'economic', bmi, over, econLatched: true, muscleTokens, hardCeilingTokens: fatLineTokens };
  return over
    ? { band: 'OBESE', reason: 'fat', bmi, over, econLatched: false, muscleTokens, hardCeilingTokens: fatLineTokens }
    : { band: 'LEAN', reason: 'fat', bmi, over, econLatched: false, muscleTokens, hardCeilingTokens: fatLineTokens };
}

// ---------------------------------------------------------------------------
// economic break-even (deterministic — CODE computes, numbers are SHOWN)
// ---------------------------------------------------------------------------

// cost(one CW run) vs cost(carrying `fatTokens` over the horizon).
// TASK #4: the reclaimable mass is now an INPUT — the caller passes what it
// MEASURED (certain fat, or the envelope's demotable muscle), never a
// footprint-minus-stamped-floor inference (the retired formula that billed
// all growth as fat). One arithmetic, two proofs: gaugeVerdict runs this
// once over mechFat (condition 2a — is the CERTAIN FAT worth a run?) and
// once over the retier envelope's demotable mass (condition 2b — is the
// NON-COMPACT MUSCLE worth a run?); the wizard ask needs BOTH to hold. Each
// half is charged the FULL run cost deliberately — conservative by design:
// the ask this proof arms opens a two-part paid run, and the fix's whole
// direction is fewer, better-grounded asks.
export function breakEven({
  fatTokens = 0,
  footprintTokens = 0,
  totalStoreTokens = 0,
  sessionsPerDay = 1,
  horizonDays = ECON_HORIZON_DAYS,
} = {}) {
  const fat = Math.max(0, Math.round(fatTokens));
  const perDay = Math.round(fat * sessionsPerDay);
  const runCostTokens = Math.round(Math.max(totalStoreTokens, footprintTokens) * RUN_COST_MULTIPLIER);
  const horizonCarryTokens = perDay * horizonDays;
  const breakEvenDays = perDay > 0 ? runCostTokens / perDay : Infinity;
  return {
    fatTokens: fat,
    perDay,
    runCostTokens,
    horizonCarryTokens,
    horizonDays,
    breakEvenDays,
    economical: horizonCarryTokens > runCostTokens,
  };
}

// Sessions/day from the stamp ring (deterministic given stamps). < 2 stamps ->
// 1/day (conservative bootstrap). Clamped to [0.1, 20] against degenerate spans.
export function sessionsPerDay(stamps, now = Date.now()) {
  if (!Array.isArray(stamps) || stamps.length < 2) return 1;
  const ts = stamps.map((s) => s.t).filter((t) => Number.isFinite(t));
  if (ts.length < 2) return 1;
  const spanDays = Math.max((now - Math.min(...ts)) / DAY_MS, 1);
  const rate = ts.length / spanDays;
  return Math.min(20, Math.max(0.1, rate));
}

// gaugeVerdict — the pure "measurement -> economics -> verdict" composition
// shared by SessionStart (the primary chokepoint) and the Stop hook's gated
// re-gauge (beta.13 item 3, "WARP-HOLE"): both callers already have a fresh
// `measure` (measureEntries' output) and only need this one shot of glue
// instead of re-deriving it by hand at a second call site — the hook's own
// header names exactly this class of bug as the reason to share code: "a
// hook that reimplements X silently diverged once in a sibling; never
// again." ORDER (0g Q4, approved internal refactor): breakEven runs BEFORE
// bandVerdict now, because the band DEPENDS on the economic proof (0g: the
// proof IS the band); the outward return shape is unchanged — payback
// numbers still surface only where a wash could actually help (never LEAN —
// nothing to pay back; never externalize — a wash cannot shrink muscle),
// and `economical` still arms only on FULL. No fs access of its own (pure
// over its inputs) — discovery (class-b.mjs) and state persistence
// (recordVerdict/recordCrossing) stay the CALLER's job, the same module
// boundaries as before.
// TASK #4 signature: the stamped floor and its knobs (rawLeanFloorTokens /
// floorProvisional / fullPercent / fatMultiple) are GONE from the flow — fat
// comes from the measure's own certain-fat scan, muscle is footprint minus
// that, and no state has to have HAPPENED for either number to be current.
// `envelope` = retier.mjs's envelopeFor() output ({armAt, fillCeiling}), the
// caller's to supply (conductor/cli resolve it from config; caliper does not
// import retier — retier imports caliper, and a cycle here would be the
// same-module-boundary bug the room's own import rules exist to stop).
// ABSENT envelope => demotable 0 => condition 2b FAILS => the wizard ask
// cannot arm. Fail-closed toward SILENCE, the task-#4 direction: a missing
// input must never manufacture an ask.
// `capacity` (CWK-081) = discoverCapacity()'s output, the CALLER's to supply —
// the same module boundary as `envelope` above: caliper stays free of the I/O
// decision about WHEN to probe (Phoenix #3: the probe rides the two FULL-gauge
// sites that already pay for a measure, never the Stop hot path). ABSENT =>
// the derived conservative default, which is what every pre-CWK-081 caller and
// test already gets by construction.
export function gaugeVerdict({ measure, wasOver = false, wasEconLatched = false, stamps, envelope = null, capacity = null } = {}) {
  const capacityTokens = (capacity && Number.isFinite(capacity.capacityTokens)) ? capacity.capacityTokens : CAPACITY_TOKENS;
  const capacitySource = (capacity && typeof capacity.source === 'string') ? capacity.source : 'conservative-default';
  const footprintTokens = measure.alwaysLoaded.tokensEst;
  const mechFatTokens = (measure.mechFat && Number.isFinite(measure.mechFat.tokensEst)) ? measure.mechFat.tokensEst : 0;
  const spd = sessionsPerDay(stamps);
  // Condition 2a — the CERTAIN FAT worth: carry-vs-run over what the
  // mechanical tier can prove is fat right now.
  const econFat = breakEven({
    fatTokens: mechFatTokens,
    footprintTokens,
    totalStoreTokens: measure.totalTokensEst,
    sessionsPerDay: spd,
  });
  // Condition 2b — the NON-COMPACT MUSCLE worth: what the retier envelope
  // would demote from the always-loaded index (the mechanically-computable
  // core of the wizard's "reorganize muscle" half — the envelope DECIDES
  // placement, so its overflow IS the demotable mass; the outsider's
  // semantic judgments beyond that are unquantifiable and deliberately not
  // counted). Under the envelope's arm mark = dead zone = nothing to demote.
  // INSPECT 178 L178-4: the index is sized the way RE-TIER sizes it (tokensEst of its text), so this proof and
  // retier-run agree on over/under the arm. Bytes / 4 is the fallback only for an index we did not read (ASCII-only).
  const indexTokens = measure.index.tokens ?? tokensEstFromBytes(measure.index.bytes);
  const demotableTokens = (envelope && Number.isFinite(envelope.armAt) && Number.isFinite(envelope.fillCeiling) && indexTokens >= envelope.armAt)
    ? Math.max(0, indexTokens - envelope.fillCeiling)
    : 0;
  const econReorg = breakEven({
    fatTokens: demotableTokens,
    footprintTokens,
    totalStoreTokens: measure.totalTokensEst,
    sessionsPerDay: spd,
  });
  // BOTH must hold (task #4 condition 2) before the economic FULL — the band
  // the wizard ask rides — can arm. The band function receives the AND.
  const bothEconomical = econFat.economical && econReorg.economical;
  const verdict = bandVerdict({
    footprintTokens,
    mechFatTokens,
    capacityTokens,
    indexChars: measure.index.chars,
    indexLines: measure.index.lines,
    wasOver,
    economical: bothEconomical,
    wasEconLatched,
  });
  const fatTokens = econFat.fatTokens;
  let economical = false;
  let perDay = 0, breakEvenDays = null;
  let reorgPerDay = 0, reorgBreakEvenDays = null;
  if (verdict.band !== 'LEAN' && verdict.reason !== 'externalize') {
    perDay = econFat.perDay;
    breakEvenDays = econFat.breakEvenDays;
    reorgPerDay = econReorg.perDay;
    reorgBreakEvenDays = econReorg.breakEvenDays;
    // FRESH proof only, deliberately NOT `|| latched` (economic-dominance
    // clause: the forced spend needs the deterministic numbers to hold AND
    // be shown at every fire) — a latched-FULL session whose fresh proof
    // dipped keeps the BAND (Q2, no flap) but disarms the FORCE for that
    // session; a pending crossing then degrades to the plain ask (never
    // silent, never a forced run on numbers that don't hold today).
    if (verdict.band === 'FULL') economical = bothEconomical;
  }
  return {
    verdict, fatTokens, mechFatTokens, muscleTokens: verdict.muscleTokens, demotableTokens,
    economical, perDay, breakEvenDays, reorgPerDay, reorgBreakEvenDays,
    // CWK-081: the capacity actually used for THIS verdict, and where it came
    // from. Returned so the flag reaches a surface a reader can act on
    // (gaugeLine) instead of dying inside the band arithmetic.
    capacityTokens, capacitySource,
  };
}

// CWK-082 L2 — THE EXTERNALIZABLE RESIDUE. The FULL(externalize) advisory tells
// a user to relocate muscle out of the always-loaded set BY HAND, and that is
// doctrine, not a defect: prohibition #31 (SKILL.md:37/:157, method.md:30) says
// externalize is pure INFORMATION because CoalWash owns nothing in the estate.
// SKILL.md:157 already states the exposure in ship-text — "content moved by hand
// leaves the always-loaded set with no report line". So the missing half was
// never a GUARD on the move; it was that nothing COUNTED or NAMED the residue
// afterwards. This is that accounting: which always-loaded entries actually
// carry the weight a hand-move would have to come out of, largest first.
//
// Deliberately ALWAYS-LOADED ONLY. A recall-tier file already costs the session
// nothing, so naming it would invite a move that saves zero tokens and only
// makes the store harder to find things in.
//
// A DISPLAY field with no decision branching on it, so it rides lastVerdict the
// same way capacitySource does; the cap is small because that cache is
// persisted state, not a report.
export function externalizableResidue(entries, { top = 3 } = {}) {
  const src = Array.isArray(entries) ? entries : [];
  const out = [];
  for (const e of src) {
    if (!e || e.alwaysLoaded !== true || typeof e.path !== 'string') continue;
    const bytes = Number(e.bytes);
    // An unreadable size is DROPPED, never rendered as "~0 tok" — a zero on
    // this surface reads as "nothing to move here", which is a claim.
    if (!Number.isFinite(bytes) || bytes <= 0) continue;
    out.push({ path: e.path, tokensEst: tokensEstFromBytes(bytes) });
  }
  out.sort((a, b) => b.tokensEst - a.tokensEst);
  return out.slice(0, Math.max(0, Number(top) || 0));
}
// ---------------------------------------------------------------------------
// OS-CITIZEN STATE LAYOUT (task #13, "well-behaved OS citizen — one namespace").
// PER-PROJECT state RIDES the CC memory dir: it lives BESIDE the platform's own
// per-project memory folder — <claudeBase>/projects/<slug>/coalwash/state.json —
// anchored to the SAME dir discoverClassB already resolves (ccMemoryDir), never
// a re-hardcoded path. Two free wins fall out of riding CC's own directory: CC
// auto-deletes the slug dir when the project is removed (free orphan-prune — no
// shared-map to hand-prune any more), and if CC ever relocates projects/, our
// state rides inside the data CC migrates. CC-FIRST: ccMemoryDir is the Claude
// Code adapter (class-b.mjs); a future AG/Codex port swaps it for that platform's
// own memory-dir resolver — the per-platform recipe stays DATA in class-b's
// adapters, never re-hardcoded here.
//
// Atomic writes, fail-silent: state loss degrades to bootstrap behavior, never
// misbehaves. (The old time-based snooze this section once held died at the
// beta.12 band collapse — nothing here is a clock.)
// ---------------------------------------------------------------------------

// Contain a to-be-CREATED path under `base` (the write path does not exist yet,
// so realpath returns null FOR it). Two gates, both must pass:
//   (1) LEXICAL — `target` sits under `base` with no '..' escape. Both sides
//       pre-realpath, so a symlinked home (macOS /var→/private/var) stays
//       consistent (the walk-stops-at-home hazard).
//   (2) PHYSICAL — the nearest EXISTING ancestor of `target`, realpath-resolved,
//       sits inside realpath(base) (apply.mjs's parent-realpath pattern,
//       generalized because more than the leaf can be missing on a first write).
//       This is the real security check: it catches an already-existing sub-dir
//       (e.g. projects/<slug>) symlinked OUT of the sandbox. It only runs when
//       base itself physically exists — a base that does not exist yet (a fresh
//       install's ~/.claude) has no existing sub-tree to escape THROUGH, so the
//       lexical gate alone governs and the real dirs get created under it.
// Fail-closed: any doubt → false → the caller uses the sandbox fallback (Phoenix
// #10 — a derived path never writes outside ~/.claude).
export function containedNewPath(target, base) {
  const relLex = path.relative(base, target);
  if (relLex !== '' && escapesRoot(relLex)) return false; // lexical escape
  const basePhys = physicalOrNull(base);
  if (!basePhys) return true; // base not created yet: no existing sub-tree to escape; lexical suffices
  let anc = path.resolve(target);
  while (!physicalOrNull(anc)) {
    const parent = path.dirname(anc);
    if (parent === anc) return false; // walked to the fs root with nothing existing
    anc = parent;
  }
  return containedIn(physicalOrNull(anc), [basePhys]);
}

// 29g fire 412 (unit D): the state NAMESPACE, process-scoped. Antigravity sets it to 'ag' so its per-project state never shares a file
// with Claude Code's. The namespace is a SUBDIRECTORY (coalwash/ag/, coal/coalwash/ag/), never a filename suffix: a suffix collides
// (the CC project slug "foo-ag" and the AG slug "foo" both name state-foo-ag.json). With no namespace every path is the one it was.
let STATE_NAMESPACE = null;
export function setStateNamespace(ns) {
  if (ns !== null && !(typeof ns === 'string' && /^[a-z]+$/.test(ns))) throw new Error(`setStateNamespace: invalid namespace ${JSON.stringify(ns)}`);
  STATE_NAMESPACE = ns;
}
// 29g fire 417, fix 2: the AG namespace's state lives under ~/.gemini (AG's own dir), never under ~/.claude, so an AG-only box never gets a
// Claude Code base dir (detectPlatform would read claude-code there). Every AG state path is under this folder.
function agStateBase(home) { return path.join(home, '.gemini', 'coal', 'coalwash', 'ag'); }
// The per-project state path — beside the CC memory dir. Fail-closed to the
// global coal/coalwash/ namespace (still inside ~/.claude) if the derived path
// somehow escapes the sandbox (task #13 pt 2). Never throws: ccMemoryDir is a
// pure path.join (existence-independent), so a slug-rotted / absent memory dir
// yields a deterministic path here and simply an empty read downstream (pt 5).
// The fail-closed home: the global coal/ namespace, still inside ~/.claude.
export function stateFallbackPath(projectRoot, home = os.homedir()) {
  if (STATE_NAMESPACE) return path.join(agStateBase(home), `state-${ccProjectSlug(projectRoot)}.json`);
  return path.join(claudeBaseDir(home), 'coal', 'coalwash', `state-${ccProjectSlug(projectRoot)}.json`);
}

// NEVER-CREATE GUARD (2026-07-25 field fix, layer 2 — independent of the layer-1
// derivation fix in config-load's ROOT_MARKERS). CW may write its `coalwash/`
// state ONLY INTO a slug dir that ALREADY EXISTS — CC creates that dir, and its
// existence is CC's own ground truth that this path is a real project. CW never
// mkdirs a slug dir itself, so even a FUTURE derivation bug cannot manufacture a
// phantom `~/.claude/projects/<slug>/`: prevention by construction, not by
// correctness. (Creating the `coalwash/` SUBDIR inside an existing slug dir is
// still fine — that one is ours.) Absent slug dir → the rc.3 coal/ fallback.
function isExistingDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}
export function statePath(projectRoot, home = os.homedir()) {
  if (STATE_NAMESPACE) return stateFallbackPath(projectRoot, home); // the AG namespace never uses a Claude Code slug folder (fire 417)
  const base = claudeBaseDir(home);
  const slugDir = path.dirname(ccMemoryDir(projectRoot, home)); // <base>/projects/<slug>
  const derived = path.join(slugDir, 'coalwash', 'state.json');
  if (isExistingDir(slugDir) && containedNewPath(derived, base)) return derived;
  return stateFallbackPath(projectRoot, home);
}

// The OLD single-file, project-keyed state (pre-relocation). Read as a migration
// fallback; drained + deleted on the first per-project write (dropOldRootEntry).
export function oldStatePath(home = os.homedir()) {
  return path.join(claudeBaseDir(home), '.coalwash-state.json');
}

// ---------------------------------------------------------------------------
// CWK-081 — THE CAPACITY ADAPTER. The blueprint's own contract, verbatim
// (COALWASH_BLUEPRINT.md:115): "The skill DISCOVERS the platform's context
// capacity (adapter) -> converts % to a concrete KB ceiling for that machine;
// unknown -> conservative estimate + flag." Both branches are here, and the
// UNKNOWN branch is FLAGGED rather than silent — a silent guess is the defect
// this replaces, not a fallback it is allowed to keep.
//
// THE PROBE ORDER IS WRITTEN DOWN so a platform that starts exposing a window
// is picked up BY CONSTRUCTION rather than by someone remembering to look:
//   P0  the session's AUTO-COMPACT WINDOW (fire 32, at probeCompactWindow below):
//       read beside P1/P2 and the default, and taken whenever it is smaller.
//   P1  <claudeBase>/stats-cache.json -> modelUsage[<model>].contextWindow.
//       Real, structured, in-sandbox (Phoenix #10: ~/.claude/), zero-dep, no
//       network, one small JSON. MEASURED ON THIS BOX 2026-09-10: the field
//       EXISTS for all 9 models the cache knows and every value is 0 — the
//       platform aggregates the key but never populates it here. So the probe
//       is correct and finds nothing, which is a RESULT, not a failure.
//   P2  <claudeBase>/coal/coalwash/capacity.json (CWK-099, the gauge-file
//       pattern). A `claude -p --output-format json` receipt DOES carry a real
//       contextWindow, but it is a PARENT-SIDE artefact a hook can never see —
//       so whoever DOES see a receipt (main's runner, a room head after its own
//       dispatch) writes it down here, and this probe reads it. The adapter is
//       a READER only: it never writes this file. Shape, all required:
//       { stateSchema: CAPACITY_FILE_SCHEMA, rawWindowTokens, capacityTokens }
//       (`source`/`at` are the writer's own labels and are not consulted — a
//       window size does not age). Any doubt — a missing or non-numeric field,
//       a non-positive or out-of-range number, a stale OR newer stateSchema, a
//       capacityTokens that disagrees with the re-derivation below — ignores the
//       file and falls through. Never guessed from. A leading U+FEFF is not
//       doubt (stripped, as every state file here is).
//       WRITER CONTRACT — MIN: the file holds the SMALLEST raw window of any
//       model this box runs, never the last receipt's. It is ONE number standing
//       for every session on the box, and a hook cannot tell which model its
//       session runs, so only the smallest is safe for all of them. THE RESIDUAL,
//       stated: this adapter CANNOT verify that the writer honoured MIN — the
//       file is trusted to BE the MIN, and a writer that records a larger window
//       (a 1M receipt on a box that also runs a 200k model) makes every smaller
//       session gauge against a wall it does not have, the unsafe direction
//       TRUST-OR-RE-DERIVE below names.
//       P2 is consulted ONLY when P1 found no populated window at all: a window
//       P1 found but cannot use is answered by the default, never by this file.
//   ..  Deliberately NOT probed, each for a stated reason: ~/.claude.json is
//       UNTOUCHABLE (AR-40 — a human-consent surface, read or write); the
//       session transcripts carry no modelUsage record at all (swept: every
//       `contextWindow` hit in them is prose from the injected governance
//       text); and a network/model-registry lookup is barred outright
//       (Phoenix #7).
//   ->  CAPACITY_TOKENS, the DERIVED conservative default, when P1 found a
//       window it cannot use OR neither probe found anything — with
//       `discovered:false` so a reader can act on the distinction.
//
// MIN, not the current model's: a hook has no model identity to key on, and the
// smallest window any model on this box runs at is the conservative reading
// (see CAPACITY_TOKENS' own note on why smallest is the safe direction here).
// WHERE THAT HOLDS, scoped: P1 takes the MIN itself, over the in-range windows of
// every model the cache knows. P2 holds one number and cannot take a MIN — it
// inherits the obligation through its writer contract above, unverifiable here.
// And positive evidence of a small window (any populated P1 window) never yields
// to a larger P2 file, in a cache this adapter can read: an absent, corrupt,
// BOM-prefixed or array-shaped stats-cache reads as nothing found, and then the
// file answers.
// SANITY-BOUND both ends — a discovered figure outside [100k, 5M] is a poisoned
// or unit-confused cache, not a window; any doubt falls back (fail-closed, the
// sanitizeLeanFloor discipline). Phoenix #4: every failure path is silent.
export const CAPACITY_DISCOVERY_MIN_TOKENS = 100000;
export const CAPACITY_DISCOVERY_MAX_TOKENS = 5000000;
export const CAPACITY_FILE_SCHEMA = 1;
export function capacityFilePath(home = os.homedir()) {
  return path.join(claudeBaseDir(home), 'coal', 'coalwash', 'capacity.json');
}
// THE ONE usable-from-raw DERIVATION, shared by both probes. The RAW window is
// what a platform reports; the denominator every band decision uses is the
// AUTO-COMPACT window, so the reserve comes off here, once, exactly as
// CAPACITY_TOKENS' own derivation does (1,000,000 - 33,000 = 967,000 — the
// reserve is the measured /context readout recorded at CAPACITY_TOKENS above,
// TheColliery AGENTS.md ORG STRUCTURE's fuel-gauge denominator correction).
// null = not a usable window.
function usableFromRawWindow(raw) {
  if (!Number.isFinite(raw) || raw < CAPACITY_DISCOVERY_MIN_TOKENS || raw > CAPACITY_DISCOVERY_MAX_TOKENS) return null;
  const usable = raw - CAPACITY_AUTOCOMPACT_RESERVE_TOKENS;
  return usable < CAPACITY_DISCOVERY_MIN_TOKENS ? null : usable;
}
function probeStatsCache(home) {
  try {
    const j = parseJsonc(fs.readFileSync(path.join(claudeBaseDir(home), 'stats-cache.json'), 'utf8'));
    const usage = j && typeof j === 'object' && !Array.isArray(j) ? j.modelUsage : null;
    // INSPECT L1: `typeof [] === 'object'`, so an ARRAY used to pass this guard
    // and Object.values() would happily yield its elements. No measured
    // exposure — the platform emits an object and every value stays bounded by
    // the range check below — but this function's own comment promises "any
    // doubt falls back (fail-closed)", and an array is doubt. Fixed rather than
    // bounded, because the fix is four tokens.
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
    let smallest = null;
    let found = false;
    for (const v of Object.values(usage)) {
      const w = Number(v && v.contextWindow);
      if (!Number.isFinite(w) || w <= 0) continue; // 0 = present-but-unpopulated, the live case here
      found = true;
      if (w < CAPACITY_DISCOVERY_MIN_TOKENS || w > CAPACITY_DISCOVERY_MAX_TOKENS) continue;
      if (smallest === null || w < smallest) smallest = w;
    }
    const usable = smallest === null ? null : usableFromRawWindow(smallest);
    if (usable !== null) return { capacityTokens: usable, source: 'stats-cache', discovered: true, rawWindowTokens: smallest };
    // F-R34-1: a window P1 FOUND but cannot use (usable below the floor, or out of
    // range) is ANSWERED here, by the default, exactly as before P2 existed. Only a
    // cache with no populated window at all falls through to P2 — so a larger file
    // can never override a smaller window the platform itself reported in a cache
    // this adapter can read (an absent, corrupt, BOM-prefixed or array-shaped cache reads
    // as nothing found, and then the file answers).
    return found ? conservativeCapacity() : null;
  } catch {
    return null; // unreadable/absent/corrupt -> the next probe, never a throw (Phoenix #4)
  }
}
// TRUST OR RE-DERIVE, answered: RE-DERIVE from rawWindowTokens, and hold the
// file's own capacityTokens to it as a CHECK. The reserve has one home — this
// module — and it is still a HYPOTHESIS (see CAPACITY_TOKENS). Trusting the
// file's number would install a second derivation, written outside this
// codebase, that nothing here can see drift. A disagreement means writer and
// reader hold different reserves, which is doubt, so the file is ignored and
// the conservative default answers, with its provenance line. That is the safe
// direction: an early FULL, never a store judged against a window it lacks.
function probeCapacityFile(home) {
  try {
    // readStateFile: the one reader here that strips a leading U+FEFF (a PowerShell
    // 5.1 writer adds one — F-R34-2) and refuses a non-object; absent/unreadable/
    // corrupt/a directory all come back null.
    const j = readStateFile(capacityFilePath(home));
    if (!j) return null;
    if (j.stateSchema !== CAPACITY_FILE_SCHEMA) return null; // stale or newer: never guess what it means
    if (typeof j.rawWindowTokens !== 'number' || typeof j.capacityTokens !== 'number') return null;
    const usable = usableFromRawWindow(j.rawWindowTokens);
    if (usable === null || j.capacityTokens !== usable) return null;
    return { capacityTokens: usable, source: 'capacity-file', discovered: true, rawWindowTokens: j.rawWindowTokens };
  } catch {
    return null; // absent (the common case) / unreadable / corrupt -> fall through, silently (Phoenix #4)
  }
}
function conservativeCapacity() {
  return { capacityTokens: CAPACITY_TOKENS, source: 'conservative-default', discovered: false };
}
// P0 (08c/08d unit 2, fire 32): THE SESSION'S AUTO-COMPACT WINDOW. Claude Code compacts when the conversation reaches it ("how full
// the context window can get before Claude Code compacts", cc-model-config), so it IS the denominator, with no reserve to take off: a
// session compacting at 100K read a 167,000 wall here, or 967,000 with a 1M cache, before this probe (scratchpad/08b/cap100k.mjs).
// Read from:
//   - CLAUDE_CODE_AUTO_COMPACT_WINDOW in the hook's environment (measured 2026-10-09, Claude Code 2.1.295: a session launched with it
//     hands it to a hook, and the settings value never reaches a hook's env), as Claude Code reads it: its leading digits (`500k` is
//     500, env-vars.md), clamped to 100K..1M. When it is readable it is the session's window ALONE: it "takes precedence over the
//     command, the flag, and the setting" (cc-model-config), so the settings are not read (fire 33, R27-2);
//   - otherwise the top-level `autoCompactWindow` of the user settings (<claudeBase>/settings.json) and of the project's
//     .claude/settings.json and .claude/settings.local.json, and every `modelSettings.<model>.autoCompactWindow` (v2.1.288+) of the
//     USER settings only: a project file, which a cloned repo writes, keeps only its top-level key (fire 34, P1 (B)). Every file is
//     read bounded (MAX_CONFIG_BYTES; the user file too, fire 34, AS1 (a)), the project files inside the root findProjectRoot
//     resolves (the gauge's own anchor). A settings value counts only as the vendor's settings
//     type, an integer from 100,000 to 1,000,000; "auto", any string, a non-integer or an out-of-range number is no window (R27-1).
// The window is taken against the one the other probes found: a readable smaller window wins, a larger one never raises it (Claude
// Code also caps the window at the model's). Across the settings, the MIN, as P1 takes it. That MIN IS the direction clamp
// hooks-safety section 9 asks of a cloned project: a project window above the user's, or above the default an absent user window
// leaves, changes nothing; a lower one wins. Unparseable, absent or unreadable = no window, never a guess.
// THE RESIDUAL, named: a launch's --autocompact flag (Claude Code's own argv, which a hook cannot read), a managed-settings scope, and
// a window given only in a launch's --settings file are unread; on such a session the wall stays where the other probes put it.
// And a hook has no reliable model identity, so a per-model value, read from the USER settings only, is taken as a MIN across models:
// a session on a model with a larger per-model window, or with none, reads the smallest window the user saved for any model; a
// project's modelSettings is not read at all, so a per-model window saved only in a project file is unread too.
export const AUTO_COMPACT_WINDOW_MIN_TOKENS = 100000;
export const AUTO_COMPACT_WINDOW_MAX_TOKENS = 1000000;
function envCompactWindow(v) {
  const n = typeof v === 'string' ? Number.parseInt(v, 10) : Number.NaN;
  return Number.isFinite(n) ? Math.min(AUTO_COMPACT_WINDOW_MAX_TOKENS, Math.max(AUTO_COMPACT_WINDOW_MIN_TOKENS, n)) : null;
}
function settingsCompactWindow(v) {
  return Number.isInteger(v) && v >= AUTO_COMPACT_WINDOW_MIN_TOKENS && v <= AUTO_COMPACT_WINDOW_MAX_TOKENS ? v : null;
}
function settingsWindows(j, perModel) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return [];
  const raw = [j.autoCompactWindow];
  const ms = j.modelSettings;
  if (perModel && ms && typeof ms === 'object' && !Array.isArray(ms)) {
    for (const m of Object.values(ms)) if (m && typeof m === 'object' && !Array.isArray(m)) raw.push(m.autoCompactWindow);
  }
  return raw.map(settingsCompactWindow).filter((w) => w !== null);
}
// A settings file, read bounded (MAX_CONFIG_BYTES) and parsed; null when absent, refused, over the bound or unparseable. `root` null = the
// user's own file, which no project root contains (a project file is read inside its root).
function readSettings(file, root) {
  const text = readRepoFileBounded(file, root, MAX_CONFIG_BYTES);
  try { return text === null ? null : parseJsonc(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text); } catch { return null; } // unparseable = no window
}
function probeCompactWindow(home, projectRoot, env) {
  try {
    const fromEnv = envCompactWindow(env ? env.CLAUDE_CODE_AUTO_COMPACT_WINDOW : undefined);
    if (fromEnv !== null) return fromEnv; // the env takes precedence over every setting
    const found = settingsWindows(readSettings(path.join(claudeBaseDir(home), 'settings.json'), null), true);
    const root = projectRoot ?? findProjectRoot(process.cwd(), home);
    for (const name of ['settings.json', 'settings.local.json']) found.push(...settingsWindows(readSettings(path.join(root, '.claude', name), root), false));
    return found.length ? Math.min(...found) : null;
  } catch {
    return null; // any doubt -> no window, the other probes answer (Phoenix #4)
  }
}
export function discoverCapacity({ home = os.homedir(), projectRoot, env = process.env, platform } = {}) {
  // 29h F415-4: the AG route exposes no window (29g ruling 3), so none of Claude Code's window sources is read there.
  if (platform === 'antigravity') return conservativeCapacity();
  const found = probeStatsCache(home) || probeCapacityFile(home) || conservativeCapacity();
  const window = probeCompactWindow(home, projectRoot, env);
  return window !== null && window < found.capacityTokens ? { capacityTokens: window, source: 'auto-compact-window', discovered: true } : found;
}

function projKey(projectRoot) {
  return path.resolve(projectRoot);
}

// Parse a state JSON file → a plain object, or null on any doubt (missing,
// corrupt, wrong-shape, unreadable). Shared by the new-path + old-root reads and
// the capacity adapter's P2 file.
// `root`, when given, holds the read to that folder in the same call that opens it (F957-3: the stray sweep passes the Claude base).
function readStateFile(p) {
  // Kind-gated and bounded: a special file at a fallback state name cannot block the read (the fallback path is project-named).
  return parseStateOutcome(repoReadOutcome(p, null, MAX_CONFIG_BYTES));
}
// A state record from a reader's outcome ({ buf } or a refusal), or null.
function parseStateOutcome(o) {
  try {
    if (!o || !o.buf) return null;
    let raw = o.buf.toString('utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    const parsed = parseJsonc(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// T-WHOLESAVE (F899-1): a state path read as one of four answers, so "no record" is never confused with "could not read".
// 'absent' (ENOENT/ENOTDIR: nothing there) · 'unreadable' (the file is there and the open or read failed: a lock, EBUSY, EPERM, a
// non-file, over the bound) · 'foreign' (read, but holds no record this project owns: another project's, or content that is not a
// JSON object, which a save may repair) · 'owned' (with `rec`). A throw anywhere reads as 'unreadable', the side that writes nothing.
function readStateAt(p, projectRoot) {
  try {
    const o = repoReadOutcome(p, null, MAX_CONFIG_BYTES);
    if (!o.buf) return o.why === 'absent' || o.code === 'ENOENT' || o.code === 'ENOTDIR' ? { kind: 'absent' } : { kind: 'unreadable', why: o.why };
    let raw = o.buf.toString('utf8');
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    let parsed = null;
    try { parsed = parseJsonc(raw); } catch { parsed = null; }
    const rec = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? ownedRecord(parsed, projectRoot) : null;
    return rec ? { kind: 'owned', rec, ident: o.ident } : { kind: 'foreign', ident: o.ident };
  } catch {
    return { kind: 'unreadable' };
  }
}

// rc.2 STATE SCHEMA VERSION — the "no-old-version-leftover" standard applied to
// the state layer: a reinstall/upgrade must never carry VERSION-STALE state (a
// consumed crossing from a pre-0m version is meaningless under force-dictator; a
// stale cached verdict band suppresses re-evaluation). Bump this integer whenever
// a state field's SEMANTICS change, and add that field to SCHEMA_RESET_FIELDS
// below. migrateProjSchema() applies the reset lazily on every read; saveState
// stamps the current schema on every write. (task #13's LOCATION relocation is
// NOT a schema change — no field's meaning changed — so STATE_SCHEMA stays 1; the
// location move is its own read-old/write-new mechanism, orthogonal to this reset.
// 0r's growable WALL is ALSO not a schema change: the only persisted field it
// touches is lastVerdict.hardCeilingTokens, a pure per-gauge DISPLAY number
// (ask.mjs's force/externalize headline text). Scoped claim, corrected by
// labtest G1 2026-07-30: hardCeilingTokens ITSELF never gates a decision —
// unlike its sibling lastVerdict.reason, which IS a live Stop-path branch
// input (the ask templates branch on it directly -- externalizeAdvisory's
// own crossing check -- and via forceAuto's `reason` param, which ask.mjs
// branches on for its absolute-cap headline) -- hardCeilingTokens itself
// only decorates whichever message the OTHER fields already selected. It is
// NOT guaranteed fresh on every Stop call, though: the Stop handler's
// re-gauge sits inside `if (!crossing)` (conductor.js:323), so a Stop call
// with an ALREADY-PENDING crossing skips re-gauging and renders the CACHED
// value verbatim — a number a pre-0r version wrote (or a poisoned one) can
// surface once more before self-healing. Worst cross-version case: ONE stale
// informational number in a force/externalize message (the wall figure
// shown may be wrong); which branch fires and whether force runs is
// unaffected (neither depends on hardCeilingTokens), and the next
// SessionStart re-gauges unconditionally and corrects it. No bump: a
// single-turn cosmetic line, never a decision made on stale data.)
// 720 (F718-1): stays 1. postWash never shipped (born after v1.17.1, at edec626), so no released state holds its meaning. It is an
// additive field read by shape: returnMatches reads only postWash.removed, so a dev-era postWash with no `removed` reads as no
// return and never asks. A bump would reset eleven fields for every upgrading user for nothing.
export const STATE_SCHEMA = 1;
// VERSION-SENSITIVE — reset when the stored schema is stale. Their meaning
// changed across versions, so a value an older version wrote is not trustworthy
// now. The crossing/edge state changed at 0m (force-dictator); `lastVerdict` is a
// pure per-gauge CACHE whose stale cached band would otherwise suppress the
// re-evaluation rise that re-enrolls the store (dropping it costs nothing — the
// next SessionStart recomputes it, and prevBand→LEAN lets a still-FULL store
// re-arm via the tested "qualifying past" rise). Resetting these is the SAFE
// direction: a spurious reset just re-offers, never strands.
// `lastObeseFat` (the OBESE re-loop watermark) joins the reset for the same
// reason `lastEscalationFat` is here — it is crossing-family state, and a
// watermark written by a version with different re-arm semantics is not
// trustworthy. Resetting it is the SAFE direction (worst case: one extra FREE
// mechanical sweep). Its ADDITION is not itself a schema bump — no existing
// field's meaning changed, per this file's own rule above.
// CWK-081 (b): the judged-file SCOPE rides a small cap for the same reason
// ALWAYS_LOADED_PATHS_CAP exists — this is persisted state, not a report, and
// the advisory renders only the first few anyway. Truncation narrows what the
// advisory can NAME; it never widens what the stamp CLAIMS, so the cut is in
// the safe direction.
export const FULL_CLEAN_FILES_CAP = 12;
// CWK-081 adds `fullCleanAt`/`fullCleanSession` (the episode's Full-tier pass) and `externalizeSession`/`externalizeAt` (the once-per-session dedup)
// for the SAME reason `lastObeseFat` is here: they are episode/crossing-family
// state, and a value written by a version with different eligibility semantics
// is not trustworthy. Resetting is the SAFE direction — a spurious reset makes
// the capacity surface route to the Full-tier ASK instead of asserting muscle,
// i.e. it asks rather than claims. Their ADDITION is not a STATE_SCHEMA bump:
// no EXISTING field's meaning changed, per this file's own rule above and the
// `lastObeseFat` precedent.
export const SCHEMA_RESET_FIELDS = Object.freeze(['lastCrossing', 'quickTried', 'quickTriedAt', 'lastEscalationFat', 'lastObeseFat', 'lastVerdict', 'fullCleanAt', 'fullCleanSession', 'fullCleanFiles', 'externalizeSession', 'externalizeAt', 'postWash', 'returnAsk', 'returnSaidSession', 'returnAskedSession']);
// VERSION-STABLE — PRESERVED across a schema bump AND across the location move:
// the project's real footprint BASELINE + history. Must survive a reinstall/
// upgrade, or every version bump false-FULLs the store until the next clean. NOT
// reset: leanFloorTokens · leanFloorProvisional · leanFloorAt · stamps ·
// subSpawns · subParcelTokensAccum · lastSubSpawnAt. (A future ruling that
// changes another field's semantics bumps STATE_SCHEMA + adds it to the reset.)

// Pure schema migration: given a raw per-project state object, return the view
// the current code should act on — reset the version-SENSITIVE fields when the
// stored schema is MISSING/OLDER/CORRUPT (any doubt → older → reset, the safe
// direction), preserve the version-stable baseline. Returns a NEW object; never
// mutates the input, never writes (the stamp lands on the next saveState, so
// loadState stays a pure read for the CLI/every direct reader).
function migrateProjSchema(proj) {
  if (!proj || typeof proj !== 'object' || Array.isArray(proj)) return {};
  const stored = Number(proj.stateSchema);
  if (Number.isInteger(stored) && stored >= STATE_SCHEMA) return proj; // current/newer → untouched
  const out = { ...proj };
  for (const f of SCHEMA_RESET_FIELDS) delete out[f];
  return out;
}

// Read THIS project's entry out of the OLD single-file state (the migration
// fallback when the new per-project file does not exist yet). Inherits the OLD
// file's top-level schema stamp onto the entry (the old layout stamped the
// schema at the top level, not per-entry) so migrateProjSchema resets ONLY a
// genuinely pre-schema store — an rc.2-era crossing is PRESERVED across the pure
// LOCATION move (a move is not a version change).
function readOldRootEntry(projectRoot, home) {
  if (STATE_NAMESPACE) return null; // the legacy file is Claude Code's: an AG namespace never adopts its entry (29g fire 412, D2b)
  const all = readStateFile(oldStatePath(home));
  if (!all || !all.projects || typeof all.projects !== 'object') return null;
  const entry = all.projects[projKey(projectRoot)];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const rootSchema = Number(all.stateSchema);
  return Number.isInteger(rootSchema) ? { ...entry, stateSchema: rootSchema } : entry;
}

// Drop dead-project entries from an old-root projects map. keep-on-doubt is
// NARROW here: only a stat that THROWS keeps the entry. `existsSync` returns
// false (not throw) for an offline/UNC path, so a transiently-unreachable
// project's LEGACY entry CAN be dropped in this drain — safe because it drains
// only the old file's own recomputable bookkeeping (never memory content), and a
// wrongly-drained project simply re-stamps a provisional floor next session (0j).
// The old shared-map orphan-prune, now scoped to draining the LEGACY file only
// (the new per-project files ride CC's own dir lifecycle — free orphan-prune).
function pruneDeadEntries(projects) {
  for (const key of Object.keys(projects)) {
    let exists;
    try { exists = fs.existsSync(key); } catch { exists = true; }
    if (!exists) delete projects[key];
  }
  return projects;
}

// On the first per-project write, delete THIS project's entry from the old-root
// file (no-old-version-leftover). Also drains dead entries so the legacy file
// empties out and gets removed even when a since-deleted project still has a
// stale entry. Touches ONLY CoalWash's OWN old-root file — never a wildcard
// sweep (the recovery-paths lesson). Fail-silent (best-effort migration).
function dropOldRootEntry(projectRoot, home) {
  if (STATE_NAMESPACE) return; // the legacy file is Claude Code's: an AG namespace never drops, prunes or rewrites it (29g fire 412, D2b)
  try {
    const p = oldStatePath(home);
    const all = readStateFile(p);
    if (!all || !all.projects || typeof all.projects !== 'object') return;
    delete all.projects[projKey(projectRoot)];
    pruneDeadEntries(all.projects);
    if (Object.keys(all.projects).length === 0) {
      fs.rmSync(p, { force: true }); // last entry gone → drop the legacy file
    } else {
      // U7: UNPREDICTABLE temp + O_EXCL, the same cure apply.mjs's writeDurable
      // carries (read its comment for the full reasoning; this module cannot import
      // it -- apply.mjs imports THIS one, so the dependency runs only one way). A
      // derivable `<dest>.tmp` can be pre-placed by anyone able to write that
      // directory, and a plain writeFileSync FOLLOWS an alias sitting there. Random
      // naming removes the precondition; 'wx' is the cross-nature second belt. No
      // fsync is added here on purpose: this closes a security hole, it does not
      // change this path's durability posture.
      const tmp = `${p}.${crypto.randomBytes(12).toString('hex')}.tmp`;
      writeOwnTemp(tmp, JSON.stringify(all)); // fire 807 L806-5: a throwing write removes its temp
      renameOwnTemp(tmp, p); // fire 813 L808-2: a refused rename removes its temp
    }
  } catch { /* fail-silent — migration is best-effort, never blocks a write */ }
}

// Two project paths can fold to one slug, so the slug path alone does not say whose record it is. A record is THIS project's when
// the root it recorded (saveState stamps `projectRoot`) names the same folder; a record another project wrote is treated as absent.
// A record with no recorded root is accepted: records written before the stamp existed never carried one, and dropping them
// would strand a user's lean floor. Both sides go through the realpath helper, so a project reached through a link keeps its own
// record; a side that cannot be resolved (a moved or deleted project) compares as path.resolve. Never keyed on the platform.
function sameFolder(a, b) {
  if (path.resolve(a) === path.resolve(b)) return true;
  const pa = physicalOrNull(a);
  const pb = physicalOrNull(b);
  if (pa !== null && pb !== null) return pa === pb;
  return path.resolve(a) === path.resolve(b);
}
function ownedRecord(rec, projectRoot) {
  if (!rec) return null;
  if (typeof rec.projectRoot !== 'string') return rec;
  return sameFolder(rec.projectRoot, projectRoot) ? rec : null;
}

// Load THIS project's flat state (the SCHEMA-migrated view): the new per-project
// file if present, else the old-root entry (LOCATION fallback), else {}. Always
// returns the migrated view so every reader — the read-only CLI + Stop paths
// included — acts on version-clean state without a write. The location move +
// the schema stamp persist on the next saveState.
export function loadState(projectRoot, home = os.homedir()) {
  // Read the ACTIVE path first, then the coal/ fallback: under the never-create
  // guard a project whose slug dir did not exist yet wrote to coal/, and the slug
  // dir can appear later (CC's first real session) — reading both keeps that
  // state (the lean-floor baseline) from stranding on the location flip. A record
  // another project wrote into either path is skipped, and the next source tried.
  const r = loadStateFrom(projectRoot, home);
  if (r.blocked) UNSAVABLE.add(r.proj);
  return r.proj;
}
// T-RD-HOOKSTATE (29mm item R): a record loadState handed back from a load that could not read a state file it would write over.
// The hook-side savers mutate that same object and pass it to saveState, which then writes nothing and answers false: fail-silent
// (no throw, no output), the unread bytes stand, and the next hook whose read succeeds saves as before. Keyed on the object, so
// a reader that only reads is unaffected; a record a save path builds anew (the CLI edits' saveChangedFields) carries its own guard.
const UNSAVABLE = new WeakSet();
// F2 (cw-lab-1199): which of the two state paths is newer is read from `saveRev`, a per-project revision counter each save raises
// from the highest it read, never from a wall clock (a clock set ahead stamped a stale fallback newer than a main file written
// later). A record with no counter (every record written before this version) or a counter that is not a safe non-negative integer
// reads as null.
function revOf(rec) {
  const v = rec && rec.saveRev;
  return Number.isSafeInteger(v) && v >= 0 ? v : null;
}
// The fallback-side record is newer than the main-side one only when BOTH carry a counter and its counter is higher. A tie, a missing
// or unreadable counter prefers the MAIN file, as 1.19.8 always did: the main record is the base, so none of its fields is dropped.
function fallbackNewer(f, m) {
  const a = revOf(f);
  const b = revOf(m);
  return a !== null && b !== null && a > b;
}
// The highest counter among the records given (null: none carries one), so the next save raises from every record this call read.
function maxRev(...recs) {
  let hi = null;
  for (const r of recs) { const v = revOf(r); if (v !== null && (hi === null || v > hi)) hi = v; }
  return hi;
}
const withRev = (rec, rev) => (rev === null ? rec : { ...rec, saveRev: rev });
// loadState, also naming the file the record came from (null: the old root entry, or nothing), so a save can re-read THAT file.
// T-NEWERFB: both state paths are read; the fallback is taken over an owned main record only when its counter is HIGHER (fallbackNewer:
// a record with no counter never wins over the main file, so a stale fallback copy stays unread, as lab F1 needs). The record handed
// back carries the highest counter read at either path, so its save raises past both.
// T-RD-HOOKSTATE: `blocked` is true when a whole-state save of this record would write over bytes the load never saw: the main file
// (the one a save writes) exists and could not be read, or no owned record was readable and the fallback FILE (which the save reaps)
// could not be read. A directory or special file at the fallback path holds no record and the reap cannot remove it, so it never
// blocks (the lab's "not stranded" row: after a hook save the CLI edit applies). The same four answers the CLI save reads.
function loadStateFrom(projectRoot, home) {
  const pm = statePath(projectRoot, home);
  const pf = stateFallbackPath(projectRoot, home);
  const M = readStateAt(pm, projectRoot);
  const F = path.resolve(pf) === path.resolve(pm) ? { kind: 'absent' } : readStateAt(pf, projectRoot);
  const m = M.kind === 'owned' ? M.rec : null;
  const f = F.kind === 'owned' ? F.rec : null;
  const fbHeldFile = F.kind === 'unreadable' && F.why !== 'directory' && F.why !== 'not-regular';
  const blocked = M.kind === 'unreadable' || (!m && !f && fbHeldFile);
  const hi = maxRev(m, f);
  const fbUnreadAtLoad = fbHeldFile; // F915-1: the CLI save never takes over a fallback this load could not read
  // F915-1: a main record marked `fallbackUnread` was saved while a fallback stood beside it unread; that fallback is a leftover
  // whose counter the save could not pass, so it never wins the load while the mark stands. Its counter still feeds `hi`, so the next
  // save, which can read it, raises past it and reaps it.
  if (f && (!m || (fallbackNewer(f, m) && m.fallbackUnread !== true))) return { proj: migrateProjSchema(withRev(f, hi)), from: pf, blocked, fbUnreadAtLoad };
  if (m) return { proj: migrateProjSchema(withRev(m, hi)), from: pm, blocked, fbUnreadAtLoad };
  return { proj: migrateProjSchema(readOldRootEntry(projectRoot, home) || {}), from: null, blocked, fbUnreadAtLoad };
}

// Persist THIS project's flat state to the new per-project path (atomic
// tmp→rename), stamp the current schema, and drain the old-root entry. The dir
// (<claudeBase>/projects/<slug>/coalwash/) sits inside ~/.claude — a data area,
// not a git tree — so no self-ignore is needed (unlike the project bins).
function rmdirIfEmpty(dir) {
  try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch { /* not empty / gone */ }
}

// Test-only perf-regression counter (press 2: wall-clock -> count conversion,
// the fidelity-gate.mjs __testHooks precedent — parseNumTokenCalls et al.).
// R2/TP-6 (Phoenix #3): the O(dirs in projects/) sweep below must run AT MOST
// ONCE per project across its whole write history, not once per write. A
// wall-clock bound on ONE call is the wrong instrument (an environment
// property, not a code one, board #24) and a state-effect assert on the
// SWEEP'S OWN fixture proves nothing when that fixture is never a delete
// candidate in the first place (CWK-012 INSPECT F1, verified by mutation —
// the planted stray's `projectRoot` resolves to itself under
// `findProjectRoot`, so guard 4 in pruneStrayStateDirs skips it whether or
// not the sweep runs at all). Counting INVOCATIONS of the function is the
// one thing that is both load-independent and cannot pass vacuously.
export const __testHooks = {
  strayPruneCalls: 0,
  deadStateSweepCalls: 0, // CWK-157: the dead-root sweep below is bounded by a stamp; counting calls is the load-independent pin
  reset() { this.strayPruneCalls = 0; this.deadStateSweepCalls = 0; },
  fallbackEntrySame: (fb, FB) => fallbackEntrySame(fb, FB), // E1 t401 #3: the reap's identity compare, reached directly by its test
};

// Self-clean CW's OWN pre-fix scatter (no-old-version-leftover, rc.3 precedent):
// slug dirs minted for a NON-root cwd before the layer-1/layer-2 fix.
//
// THE DISCRIMINATOR IS THE RECORDED ROOT, NEVER THE DIR CONTENTS. Verified on the
// live tree 2026-07-25: `projects/<slug-of-a-REAL-project>/` can legitimately hold
// ONLY `coalwash/` with 0 transcripts (CC sweeps transcripts at
// `cleanupPeriodDays`) — so an "only coalwash/, no .jsonl" heuristic would delete a
// LIVE project's lean-floor baseline. Instead: a state file records the root it was
// written for; if the CURRENT resolver does not resolve that root TO ITSELF, the
// path is not a project root, so the file is ours and spurious.
// A file with NO recorded root (written before this fix) is KEPT — keep-on-doubt,
// the same stance pruneDeadEntries takes. That leftover class is bounded: the
// never-create guard means no new one can ever be minted.
//
// OWNERSHIP IS NEVER TESTED BY SLUG-STRING PREFIX. `ccProjectSlug` maps EVERY
// non-alphanumeric char to '-', so the slug of the SIBLING project `work/proj-notes`
// is byte-identical in shape to that of the SUBDIR `work/proj/notes` — a
// `startsWith(mine + '-')` test cannot tell them apart and deleted a sibling
// project's gate-passed lean floor (blind wave R1 / TP-2: its baseline reset to
// provisional → BMI 1.00 → CW goes silent on that project). Ownership is decided by
// the RECORDED ROOT alone, with the dir name required to be that root's own slug so
// a planted state file cannot nominate someone else's directory for deletion.
//
// Every rm is realpath-contained first (TP-3): a junction planted under
// `projects/` otherwise makes the delete land OUTSIDE ~/.claude, which is the one
// thing every other CoalWash write/delete already guards (realpath BOTH sides).
// Touches ONLY `coalwash/state.json` + the dirs it leaves empty — never a foreign
// file, never a non-empty dir (the recovery-paths lesson). Fail-silent.
// N6 (order 1328): a state folder is removed as a stray only when it really is a stray of this project: strictly inside the project's
// root, with no root marker of its own, not a Claude config folder, and the project root itself marked (the walk found it). A folder
// that a root rule moved away from keeps its state, because nothing here can tell it from a real project.
function isRealStray(recPhys, mineRoot, home) {
  // This session's root is a Claude configuration folder: the folder is the project, so state recorded below it is not a stray of it (F1, order 1340).
  if (claudeBaseDirs(home).map(physicalDir).includes(mineRoot)) return false;
  if (!recPhys.startsWith(mineRoot + path.sep)) return false;
  if (ROOT_MARKERS.some((m) => fs.existsSync(path.join(recPhys, m)))) return false;
  if (claudeBaseDirs(home).map(physicalDir).includes(recPhys)) return false;
  return ROOT_MARKERS.some((m) => fs.existsSync(path.join(mineRoot, m)));
}

function pruneStrayStateDirs(projectRoot, home) {
  __testHooks.strayPruneCalls++;
  if (STATE_NAMESPACE) return; // the AG namespace never reads or removes Claude Code's slug folders (fire 417)
  try {
    const base = claudeBaseDir(home);
    const basePhys = physicalOrNull(base); // 29pt fire 963, row 4: the trusted root, resolved once; every act below is held to <base>/projects/<name>/coalwash/
    if (!basePhys) return;
    const projectsDir = path.join(base, 'projects');
    const mineRoot = physicalDir(projectRoot);
    const mine = ccProjectSlug(projectRoot);
    if (!heldPath(basePhys, ['projects'], projectsDir)) return; // row 4 (round 5): <base>/projects held before it is listed
    for (const name of fs.readdirSync(projectsDir)) {
      if (name === mine) continue;
      const slugDir = path.join(projectsDir, name);
      const f = path.join(slugDir, 'coalwash', 'state.json');
      const held = ['projects', name, 'coalwash'];
      const rec = parseStateOutcome(heldPath(basePhys, held, f, { maxBytes: MAX_CONFIG_BYTES }))?.projectRoot; // row 4: never read through a link at projects/<name> or coalwash
      if (typeof rec !== 'string' || !rec) continue;            // legacy/unknown → keep-on-doubt
      if (name !== ccProjectSlug(rec)) continue;                // the dir must BE that root's slug (anti-plant)
      if (physicalDir(findProjectRoot(rec, home)) !== mineRoot) continue; // not a stray cwd of THIS project → not ours to touch
      if (physicalDir(rec) === mineRoot) continue;              // that IS this project's root, not a stray
      if (!isRealStray(physicalDir(rec), mineRoot, home)) continue; // N6: a folder a root rule moved away from keeps its state
      if (!heldPath(basePhys, held, f)) continue;               // row 4: held to its own coalwash/ folder before ANY rm
      fs.rmSync(f, { force: true });                            // ours, and spurious
      if (heldPath(basePhys, held, path.join(slugDir, 'coalwash'))) rmdirIfEmpty(path.join(slugDir, 'coalwash'));
      if (heldPath(basePhys, ['projects', name], slugDir)) rmdirIfEmpty(slugDir);
    }
  } catch { /* fail-silent — cleanup is best-effort, never blocks a write */ }
}

// CWK-157 -- the writer's self-clean for a state file keyed by a project root that has VANISHED (hooks-safety.md section 8:
// self-clean the tool's own stray state on write). pruneStrayStateDirs above covers a stray cwd INSIDE a live project; a state
// file for a root that no longer exists at all (a deleted worktree, a removed checkout, a temp fixture) was never collected,
// and the coal/coalwash/ namespace carried 16 such tombstones of 20 (main's survey 2026-09-26).
//
// NARROW BY CONSTRUCTION -- every clause below is a reason a file is LEFT ALONE:
//   - only a regular file (lstat: never a link) in OUR directory, named `state-<slug>.json`, at most 1 MiB;
//   - it must parse as an object carrying OUR shape: an integer `stateSchema` and an absolute `projectRoot` string, and its
//     name must BE that root's own slug (the anti-plant check pruneStrayStateDirs uses: a planted file cannot nominate
//     another file for deletion). Foreign, unparseable, oversized or shapeless = untouched;
//   - the root is DEAD only by rootIsGone's three-part test below (absent, nearest live ancestor reachable, and that ancestor
//     inside the user's home or the OS temp dir). EACCES, EPERM, EIO, a timeout, a missing drive, an unmounted volume or an
//     offline share all read "cannot check", and cannot check means ALIVE: keep.
// Read-only half (deadProjectStateFiles) is exported so the head can list what WOULD go without deleting anything.
const STATE_FILE_RE = /^state-[A-Za-z0-9-]+\.json$/;
const STATE_FILE_MAX_BYTES = 1048576;
const STATE_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0); // openPlainFile's flags for a state file: no hang on a FIFO, no followed link where the platform has O_NOFOLLOW
// What stat says about a path: 'present', 'absent' (ENOENT/ENOTDIR only) or 'unknown' (EACCES, EPERM, EIO, a timeout ...).
// `statSyncFn` is a test seam (an injected EACCES cannot be built portably); production passes nothing.
// R14 F-R14-4: stat FOLLOWS a link, so a root that is a link (a junction or a mount-point folder) whose target is gone answers ENOENT.
// The root itself is THERE; what is missing is what it points at (a detached drive, an unmounted volume), which is "cannot tell it from
// deleted", and cannot check means ALIVE. So an ENOENT/ENOTDIR from stat is confirmed with lstat (which does not follow): found = present.
export function rootState(root, statSyncFn = fs.statSync) {
  try { statSyncFn(root); return 'present'; } catch (e) {
    if (!(e && (e.code === 'ENOENT' || e.code === 'ENOTDIR'))) return 'unknown';
  }
  try { fs.lstatSync(root); return 'present'; } catch (e) {
    return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? 'absent' : 'unknown';
  }
}
// The nearest EXISTING DIRECTORY above an absent path, or null when the walk meets an 'unknown' answer, a non-directory,
// or the top of the tree.
function nearestLiveAncestor(root) {
  let cur = root;
  for (;;) {
    const up = path.dirname(cur);
    if (up === cur) return null;
    const st = rootState(up);
    if (st === 'unknown') return null;
    if (st === 'present') { try { return fs.statSync(up).isDirectory() ? up : null; } catch { return null; } }
    cur = up;
  }
}
// DEAD means three things at once, and anything less keeps the file: (1) the root itself is 'absent'; (2) walking up, the
// nearest directory that still exists is reachable; (3) that directory sits INSIDE one of `anchors` (the user's home and the
// OS temp dir -- the places this tool's roots live). Clause (3) is how "deleted" is told from "detached": a missing drive
// letter, an unmounted /Volumes entry or an offline share leaves its nearest live ancestor at (or above) a filesystem root,
// outside both anchors, so it can never read as dead. NAMED RESIDUAL, the safe direction: a project deleted outright from a
// second internal drive is kept forever (a ~300-byte file), because that cannot be told from a drive that is not mounted.
export function rootIsGone(root, anchors, statSyncFn = fs.statSync) {
  if (rootState(root, statSyncFn) !== 'absent') return false;
  const anc = nearestLiveAncestor(root);
  const ancPhys = anc && physicalOrNull(anc);
  if (!ancPhys) return false;
  // `roots` = the caller-derived anchors parameter (the user's home and the OS temp dir), physical forms; never read from a file.
  const roots = (Array.isArray(anchors) ? anchors : []).map(physicalOrNull).filter(Boolean);
  return containedIn(ancPhys, roots);
}
// 29pt fire 963, row 5: the state folder as a trusted root (resolved once) and the literal names below it, the same folder agStateBase and
// the coal/coalwash/ path name; each state file is opened and deleted only inside that hand-joined folder.
function stateFolderHeld(home) {
  return STATE_NAMESPACE
    ? { rootPhys: physicalOrNull(home), names: ['.gemini', 'coal', 'coalwash', 'ag'] }
    : { rootPhys: physicalOrNull(claudeBaseDir(home)), names: ['coal', 'coalwash'] };
}
export function deadProjectStateFiles(home = os.homedir()) {
  const dir = STATE_NAMESPACE ? agStateBase(home) : path.join(claudeBaseDir(home), 'coal', 'coalwash'); // the namespace's own folder: a CC sweep never lists an AG file, nor the reverse
  const { rootPhys, names: heldNames } = stateFolderHeld(home);
  const out = [];
  const anchors = [home, os.tmpdir()];
  let names;
  if (!heldPath(rootPhys, heldNames, dir)) return out; // row 5 (round 5): the state folder held before it is listed
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (!STATE_FILE_RE.test(name)) continue;
    const file = path.join(dir, name);
    if (!heldPath(rootPhys, heldNames, file)) continue; // row 5: a state folder swapped for a link after its listing is not read through
    let fd;
    try {
      // R15 (CodeQL #46/#49 js/file-system-race): the state file is OPENED first, through the room's openPlainFile (a link, a special file, a
      // second name, or a name swapped after the open is refused on the handle and the path TOGETHER; on a filesystem that reports no file id
      // it cannot be proved plain and is kept), and its size is bounded on the HANDLE, never on an earlier lstat of the path.
      const opened = openPlainFile(file, STATE_READ_FLAGS);
      if (opened.fd === undefined) continue; // unopenable or not provably a plain file: not ours to judge, keep
      fd = opened.fd;
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > STATE_FILE_MAX_BYTES) continue;
      const raw = Buffer.alloc(st.size);
      let got = 0;
      while (got < st.size) {
        const n = fs.readSync(fd, raw, got, st.size - got, got);
        if (n === 0) break;
        got += n;
      }
      const j = JSON.parse(raw.toString('utf8', 0, got));
      if (!j || typeof j !== 'object' || Array.isArray(j) || !Number.isInteger(j.stateSchema)) continue;
      const rec = j.projectRoot;
      if (typeof rec !== 'string' || !rec || !path.isAbsolute(rec)) continue;
      if (name !== `state-${ccProjectSlug(rec)}.json`) continue; // the file must BE that root's own state file
      if (rootIsGone(rec, anchors)) out.push({ file, name, projectRoot: rec });
    } catch { /* unreadable / unparseable / vanished: not ours to judge, keep */ } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    }
  }
  return out;
}
// BOUND (Phoenix #3): a sweep is a readdir plus one small read and one stat per candidate, so it runs at most once per
// DEAD_SWEEP_EVERY_MS per project -- the stamp rides the state record saveState already holds (zero extra reads on the
// ordinary write). Two projects alternating on one slug re-run it at each flip: the stamp lives in the record the other project
// treats as absent (loadState). Version-STABLE bookkeeping, no field's semantics change, so no STATE_SCHEMA bump.
const DEAD_SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;
function sweepDeadProjectStates(home, projectRoot) {
  __testHooks.deadStateSweepCalls++;
  try {
    const { rootPhys, names: heldNames } = stateFolderHeld(home);
    const mine = `state-${ccProjectSlug(projectRoot)}.json`;
    for (const c of deadProjectStateFiles(home)) {
      if (c.name === mine) continue;                       // never the project being written
      if (!heldPath(rootPhys, heldNames, c.file)) continue; // row 5: held to the state folder itself before ANY rm (junction escape)
      try { fs.rmSync(c.file, { force: true }); } catch { /* best-effort */ }
    }
  } catch { /* fail-silent -- cleanup is best-effort, never blocks a write */ }
}

// T-29LD-2: a load-edit-save made from the CLI (restore, return-leave, dig-gauge) while a hook may save the same file. No lock is
// shared with the hooks' writers, so the save re-loads the file and writes only what THIS call changed, each field only while it
// still holds the value this call loaded: a field another writer saved meanwhile keeps that writer's value, and every field this
// call did not touch is the fresh one. The window left is the re-load to the rename, inside saveState (a stated limit).
// F880-1: the merge base is only a record this project OWNS, read again at save time from either state path (the same two reads
// loadState makes). loadState answers {} for a failed read (an open error, a transient EBUSY) and for a record another project
// wrote; merging onto that would keep this call's few fields and drop every other one. With no owned record read and both paths
// absent or holding no owned record, save what this call loaded, whole (T-WHOLESAVE: never when a path could not be read).
// Lab F1 (cw-lab-1198): the re-read is of the SAME file the load read (`from`), never the other path: a stale fallback copy beside a
// main file that failed its re-read would read every field it lacks as another writer's change. Returns { saved, notApplied }: the
// fields this call changed that another writer changed meanwhile (theirs stands, so this call's change is not applied).
// T-HOMEMOVE: the OTHER state path is read too, and taken only when its revision counter is higher than every counter the load read
// (a hook that moved the state's home to the main file mid-edit saved a raised counter there). A stale copy, or one with no counter,
// at the other path never qualifies, so lab F1 stands. A path that could not be read (T-WHOLESAVE): nothing is saved, saved: false.
// Row 13 is closed by the counter (F2): a save that follows another raises past its counter, so two ordered saves never tie; two
// saves made from the same read carry the same counter, are concurrent, and the main file wins the tie.
// T-RISESKIP: a load that found no owned record (from null: a failed read, a later-whole file) computed its edit on an empty base,
// so its edit is replayed with `step` onto the record found at save time; `step` returns false when it cannot apply there.
function saveChangedFields(projectRoot, home, from, before, after, step, fbUnreadAtLoad = false) {
  // A load that found no owned record read the main file first and found nothing there, so the re-read is of the main file: a
  // record that is whole again there (a lock released, a rename done) is merged onto, never overwritten with the empty load.
  const pm = statePath(projectRoot, home);
  const own = from || pm;
  const out = {}; // M3a: saveState sets out.reconciled = false when its rename landed but the fallback changed after the compare
  const done = (saved, notApplied) => ({ saved, notApplied, reconciled: out.reconciled !== false });
  const same = (a, b) => path.resolve(a) === path.resolve(b);
  const other = same(own, pm) ? stateFallbackPath(projectRoot, home) : pm;
  const A = readStateAt(own, projectRoot);
  const O = same(other, own) ? { kind: 'absent' } : readStateAt(other, projectRoot);
  // T-WHOLESAVE (F899-1, t363 #4): the save writes the main file, so a main file this call could not read is never written over.
  if ((same(own, pm) ? A : O).kind === 'unreadable') return { saved: false, notApplied: [] };
  let owned = A.kind === 'owned' ? A.rec : null;
  if (O.kind === 'owned') {
    // t363 #14: a load that found no owned record takes any owned record now readable, whatever its counter (`own` is the main file
    // here, so the fallback only on a higher counter: newer first, the main file on a tie or a missing counter).
    // F915-1: the fallback is never taken over a main record marked `fallbackUnread`, nor when the load could not read it (its
    // counter was never seen, so a higher one says nothing about being newer): the main file wins on that doubt.
    const fbDoubt = !same(other, pm) && ((owned && owned.fallbackUnread === true) || fbUnreadAtLoad === true);
    if (from === null) { if (!owned || (fallbackNewer(O.rec, owned) && !fbDoubt)) owned = O.rec; }
    else {
      // A load that found one takes the other path only when a save wrote it since the load: it carries a counter higher than
      // every counter the load read (`before` holds the highest), so a stale copy never qualifies (lab F1); against the record
      // re-read at `own`, the main side wins a tie or a missing counter (F2), the fallback side only on a higher counter.
      const r = revOf(O.rec);
      const sinceLoad = r !== null && (revOf(before) === null || r > revOf(before));
      const ownBeats = owned !== null && (same(other, pm) ? fallbackNewer(owned, O.rec) : !fallbackNewer(O.rec, owned));
      if (sinceLoad && !ownBeats && !fbDoubt) owned = O.rec;
    }
  }
  if (!owned) {
    // No owned record at either path: write the loaded state only where neither path failed to read (absent or foreign); a path
    // that could not be read may hold the record this call never saw, so nothing is written and the edit says so.
    if (A.kind === 'unreadable' || O.kind === 'unreadable') return { saved: false, notApplied: [] };
    return done(saveState(after, projectRoot, home, out), []);
  }
  const fresh = migrateProjSchema(withRev(owned, maxRev(A.rec, O.rec, before))); // the save raises past every counter read
  if (from === null && typeof step === 'function') {
    const re = JSON.parse(JSON.stringify(fresh));
    if (step(re) === false) return { saved: null, notApplied: [] }; // not applicable there, never a failed save (L887-1)
    return done(saveState(re, projectRoot, home, out), []);
  }
  const notApplied = [];
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = JSON.stringify(before[k]);
    if (JSON.stringify(after[k]) === was) continue; // not changed by this call: the fresh value stands
    if (JSON.stringify(fresh[k]) !== was) { notApplied.push(k); continue; } // changed by another writer since this call's load: theirs stands
    if (after[k] === undefined) delete fresh[k]; else fresh[k] = after[k];
  }
  return done(saveState(fresh, projectRoot, home, out), notApplied);
}
// The three CLI edits' answer: true only when the save landed AND every field the call changed was applied; `report.notApplied` names
// the fields another writer kept (lab F1 (b)), so the CLI can say what was not applied instead of its success line.
// L887-1: `report.saved` says whether the save landed (false: the state file could not be saved; absent: the edit never reached a
// save, or its step could not apply), so the CLI says "(the rest was applied)" only when something was.
function appliedResult(r, report) {
  if (report && typeof report === 'object') {
    report.notApplied = r.notApplied;
    if (typeof r.saved === 'boolean') report.saved = r.saved;
    if (r.reconciled === false) report.reconciled = false; // M3a: saved, but a state record beside it changed during the save
  }
  return r.saved === true && r.notApplied.length === 0;
}

// T76-2: does the fallback NAME still hold the entry saveState read? 'gone' (nothing there now), 'same' (the entry read, by dev+ino, or by
// dev, size and mtime where the volume reports no inode id (E1 t401 #3: dev too, so a fallback on another volume is never reaped); or something that holds no record: a directory or special file), else 'changed':
// written after the read (it was absent then), replaced, or an lstat that failed for any reason but ENOENT.
function fallbackEntrySame(fb, FB) {
  let st;
  try { st = fs.lstatSync(fb, { bigint: true }); } catch (e) { return e && e.code === 'ENOENT' ? 'gone' : 'changed'; }
  if (!st.isFile()) return 'same';
  const id = FB && FB.ident;
  if (!id) return 'changed';
  if (id.ino !== '0' && st.ino !== 0n) return String(st.dev) === id.dev && String(st.ino) === id.ino ? 'same' : 'changed';
  return String(st.dev) === id.dev && Number(st.size) === id.size && Number(st.mtimeMs) === Math.trunc(id.mtimeMs) ? 'same' : 'changed'; // a bigint stat's mtimeMs is whole milliseconds
}
// M3a / F928-1: `out`, when given, receives `reconciled: false` when the one rename onto main LANDED but the fallback changed after
// the pre-rename compare (kept unread, main unmarked); the save then returns true, since the record is on disk. E1 t401 #2: what
// follows is the next LOAD's choice: it keeps the record with the higher save counter (main on a tie, fallbackNewer) and drops the
// other record's changes; no later save brings them back (merging two writers' records would re-open lab F1). With no `out` that
// case still returns false (the hook callers, who read only the boolean, keep "the mark is missing, said").
function saveState(proj, projectRoot, home, out = null) {
  if (proj && typeof proj === 'object' && UNSAVABLE.has(proj)) return false; // T-RD-HOOKSTATE: never over a file the load could not read
  try {
    const p = statePath(projectRoot, home);
    fs.mkdirSync(path.dirname(p), { recursive: true }); // the coalwash/ subdir only — the slug dir must already exist (never-create guard)
    // `projectRoot` is the stray-detector's key (above), and since loadState's identity check it is also the record's identity. Version-STABLE metadata,
    // no field's SEMANTICS change → no STATE_SCHEMA bump (this file's own rule).
    const base = (proj && typeof proj === 'object' && !Array.isArray(proj)) ? proj : {};
    // ONE-SHOT, not per-write (Phoenix #3). The stray sweep is a ONE-TIME migration
    // for a condition the never-create guard makes unrepeatable, but it ran on EVERY
    // saveState at O(dirs in ~/.claude/projects), on a PostToolUse(Agent) path that
    // fires on every spawn (blind wave R2 / TP-6). The suite never saw it because
    // every fixture starts with an empty projects/.
    // HONEST NUMBERS, re-measured with a REAL state.json in each sibling dir (the
    // first figures were taken against EMPTY siblings, so the per-dir read never
    // happened — an under-measurement, corrected here): the ONE-SHOT migration write
    // costs 9.4 ms @ N=21 · 14.5 ms @ N=100 · 107.6 ms @ N=1000. Steady state is flat
    // at ~3.2-3.5 ms regardless of N, which is the property that matters: only the
    // single migration write pays, and only once per project (two projects alternating on one slug pay it at each flip). The flag is
    // version-STABLE bookkeeping — no field's semantics
    // change, so no STATE_SCHEMA bump (this file's own rule).
    const alreadySwept = base.strayPruneDone === true;
    const nowMs = Date.now();
    const sinceSweep = nowMs - Number(base.deadStateSweepAt);
    const deadSweepDue = !(Number.isFinite(sinceSweep) && sinceSweep >= 0 && sinceSweep < DEAD_SWEEP_EVERY_MS); // CWK-157; a future stamp (clock skew) is "due"
    // `saveRev` (F2): one above the highest counter the caller read (loadState and the CLI save hand it on the record), read to pick
    // the newer of the two state paths. An additive field read by shape, no field's meaning changed: STATE_SCHEMA stays 1, and an
    // older binary never reads it, only carries it through its own `...base` spread. `savedAt`, the clock stamp it replaces, was
    // never released (born and dropped inside 1.19.9), so a dev-era copy is dropped here rather than carried.
    // F915-1 (with T-REAPUNREAD, F906-1): the fallback is read before the write. One that exists and could not be read is never
    // reaped (it may hold a record this save never saw) and the main record says so (`fallbackUnread: true`), so the load keeps the
    // main file while it stands; one that could be read lends its counter, so this save outranks it even if the reap fails. A
    // directory or special file there holds no record and is left to the reap's best effort, as before. Additive, read by shape:
    // STATE_SCHEMA stays 1, and an older binary carries the field through its `...base` spread and never reads it.
    const fb = stateFallbackPath(projectRoot, home);
    const fbDistinct = path.resolve(p) !== path.resolve(fb);
    const FB = fbDistinct ? readStateAt(fb, projectRoot) : { kind: 'absent' };
    const fbUnread = FB.kind === 'unreadable' && FB.why !== 'directory' && FB.why !== 'not-regular';
    const { savedAt: _clockStamp, fallbackUnread: _priorMark, ...kept } = base;
    const r = maxRev(base, FB.kind === 'owned' ? FB.rec : null);
    const saveRev = r === null ? 1 : Number.isSafeInteger(r + 1) ? r + 1 : r;
    // F924-1: the `fallbackUnread` mark is decided BEFORE the one rename onto main, never by a second write after it (a second rename
    // over main lost a record another writer saved there in between). The fallback is compared with what this save read just before the
    // rename (fallbackEntrySame): one written or replaced since the read is kept and marked in this same record.
    const fbChanged = fbDistinct && !fbUnread && fallbackEntrySame(fb, FB) === 'changed';
    const toWrite = { ...kept, stateSchema: STATE_SCHEMA, projectRoot: path.resolve(projectRoot), strayPruneDone: true, saveRev, ...(fbUnread || fbChanged ? { fallbackUnread: true } : {}), ...(deadSweepDue ? { deadStateSweepAt: nowMs } : {}) };
    // U7: UNPREDICTABLE temp + O_EXCL, the same cure apply.mjs's writeDurable
    // carries (read its comment for the full reasoning; this module cannot import
    // it -- apply.mjs imports THIS one, so the dependency runs only one way). A
    // derivable `<dest>.tmp` can be pre-placed by anyone able to write that
    // directory, and a plain writeFileSync FOLLOWS an alias sitting there. Random
    // naming removes the precondition; 'wx' is the cross-nature second belt. No
    // fsync is added here on purpose: this closes a security hole, it does not
    // change this path's durability posture.
    const tmp = `${p}.${crypto.randomBytes(12).toString('hex')}.tmp`;
    writeOwnTemp(tmp, JSON.stringify(toWrite)); // fire 807 L806-5: a throwing write removes its temp
    renameOwnTemp(tmp, p); // fire 813 L808-2: a refused rename removes its temp
    dropOldRootEntry(projectRoot, home); // no-old-version-leftover (the rc.2-era legacy file)
    // EXACTLY ONE LIVE HOME. loadState reads the slug-dir path then the coal/
    // fallback, so a fallback copy left behind after the home flips is not merely
    // stale — when the slug dir later disappears (project removed /
    // cleanupPeriodDays) the read silently RESURRECTS it and the lean floor
    // reverts to a pre-flip value (blind wave R1 / TP-5). Reap our own old copy on
    // the write that moves home; same no-old-version-leftover mechanism as above.
    // T76-2: the reap acts on the NAME only while the name still holds what this save read (fallbackEntrySame). A fallback written
    // after the read, or one the check cannot inspect, is kept. F924-1: main is renamed over ONCE. A fallback that changed before the
    // rename is already marked in the record just written (fbChanged); one that changes after the pre-rename compare is kept without the
    // mark (main is never written a second time) and the save returns false: the mark is missing, said, never silent. The load then
    // picks between the two records by their counters.
    let markMissing = false;
    if (fbDistinct && !fbUnread && !fbChanged) {
      const same = fallbackEntrySame(fb, FB);
      if (same === 'same') { try { fs.rmSync(fb, { force: true }); } catch { /* best-effort: its counter is already outranked */ } }
      else if (same === 'changed') markMissing = true;
    }
    if (!alreadySwept) pruneStrayStateDirs(projectRoot, home);
    if (deadSweepDue) sweepDeadProjectStates(home, projectRoot); // CWK-157: after our own write, so a failed sweep never costs the write
    if (markMissing && out && typeof out === 'object') { out.reconciled = false; return true; }
    return !markMissing;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// GLOBAL (not project-bound) state → the coal/coalwash/ namespace (task #13
// pt 3). CW's state is otherwise per-project; the self-update scheduler's
// throttle stamp is the one global piece. Same read-new/fallback-old +
// write-new/delete-old migration as the per-project state above.
// ---------------------------------------------------------------------------
export function updateStampPath(home = os.homedir()) {
  return path.join(claudeBaseDir(home), 'coal', 'coalwash', 'update-check');
}
export function oldUpdateStampPath(home = os.homedir()) {
  return path.join(claudeBaseDir(home), '.coalwash-update-check');
}
// Read the update-check timestamp: the new location, else the old root stamp
// (migration read). 0 when neither exists / is unreadable.
export function readUpdateStamp(home = os.homedir()) {
  for (const p of [updateStampPath(home), oldUpdateStampPath(home)]) {
    try {
      const n = Number(String(fs.readFileSync(p, 'utf8')).trim());
      if (Number.isFinite(n) && n > 0) return n;
    } catch { /* try the next location */ }
  }
  return 0;
}
// Write the update-check timestamp to the new location + delete the old stamp
// (no-old-version-leftover). Fail-silent.
export function writeUpdateStamp(now, home = os.homedir()) {
  try {
    const p = updateStampPath(home);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    replaceFile(p, String(now)); // T-31A-Cv-2: a temp then a rename (node/runtime.md §5), never written in place
    try { fs.rmSync(oldUpdateStampPath(home), { force: true }); } catch { /* best-effort */ }
    return true;
  } catch {
    return false;
  }
}

// Append a session stamp {t, fp} (ring-capped) and return the updated project
// state. Fail-silent: on any write failure the in-memory view is still returned.
// 0o session boundary: this is the once-per-session heartbeat (SessionStart's
// gauge calls it exactly once), so the sub-spawn true-bill counters reset
// HERE — the stats line is a session figure, not a lifetime ledger. The
// counters that then accumulate belong to THIS session's spawns.
export function recordStamp(home, projectRoot, footprintTokens, now = Date.now()) {
  const proj = loadState(projectRoot, home);
  proj.stamps = Array.isArray(proj.stamps) ? proj.stamps : [];
  proj.stamps.push({ t: now, fp: Math.round(footprintTokens) });
  if (proj.stamps.length > STAMP_RING_MAX) proj.stamps = proj.stamps.slice(-STAMP_RING_MAX);
  delete proj.subSpawns;
  delete proj.subParcelTokensAccum;
  saveState(proj, projectRoot, home);
  return proj;
}

// 0o "SUBAGENT BLIND SPOT" — the TRUE-BILL COUNTER: every sub spawned from
// this room carries the full parcel at spawn time, and the cost is incurred
// AT THE SPAWN SITE (main) — so the meter lives here, fed by the PostToolUse
// Agent-tool hook. Silent, write-only bookkeeping (the NOISE RULE, pinned):
// N spawns = N silent increments; the accumulated figure surfaces ONLY
// through the voices that already exist (/coalwash:stats · the FULL
// force/wizard directive numbers). The parcel cost = the CACHED verdict's
// alwaysLoadedBytes (stat-cheap, NO re-gauge, NO discovery walk); a project
// never gauged counts the spawn at cost 0 — never compute at spawn time.
// Cross-room honesty (named approximation, deliberately NOT "fixed"): a sub
// spawned with a different cwd still bills the CURRENT room's cached parcel
// — conservative, no cwd-detection machinery (no over-engineering per 0o).
export function recordSubSpawn(home, projectRoot, now = Date.now()) {
  const proj = loadState(projectRoot, home);
  const bytes = Number(proj.lastVerdict && proj.lastVerdict.alwaysLoadedBytes);
  const parcelTokens = Number.isFinite(bytes) && bytes > 0 ? tokensEstFromBytes(bytes) : 0;
  proj.subSpawns = (Number.isFinite(Number(proj.subSpawns)) ? Number(proj.subSpawns) : 0) + 1;
  proj.subParcelTokensAccum = (Number.isFinite(Number(proj.subParcelTokensAccum)) ? Number(proj.subParcelTokensAccum) : 0) + parcelTokens;
  proj.lastSubSpawnAt = now;
  return saveState(proj, projectRoot, home);
}

// LEGACY (task #4) — the stamped lean floor is RETIRED as a band driver: no
// gauge reads it any more (fat and muscle are measured from content at every
// gauge). This stamp, ensureProvisionalFloor, and sanitizeLeanFloor survive
// only as state-history writers/readers (the floor fields already persisted
// in real stores stay harmless bytes; SKILL.md's post-clean step may still
// invoke this for the receipt's history line). Task #4's own audit measured
// this function at ZERO production callers across scripts/ and hooks/ while
// the band's documented "post-clean floor stamp" escape depended on it — the
// uncalled release valve that let an all-muscle store latch FULL forever.
export function setLeanFloor(home, projectRoot, tokens, now = Date.now()) {
  const proj = loadState(projectRoot, home);
  proj.leanFloorTokens = Math.round(tokens);
  proj.leanFloorAt = now;
  delete proj.leanFloorProvisional;
  return saveState(proj, projectRoot, home);
}

// 0j "BMI ON AT INSTALL — provisional floor" (MEMORY.md): the first gauge of
// a never-seen store stamps a PROVISIONAL floor = the current footprint, so
// BMI runs from day one (1.00 at install) and every flow (growth -> OBESE ->
// economic FULL -> force -> wizard) measures GROWTH-SINCE-INSTALL instead of
// sleeping until the first clean. Pre-existing fat is baked into the
// baseline (accepted per the ruling — the WALL still catches already-over-
// cap stores, and bandVerdict's floorProvisional input keeps their day-one
// diagnosis 'absolute-cap', never a false 'externalize'). Rules enforced
// here, the ONE stamping site the conductor's gauge flows share: an EXISTING
// floor (real or provisional — even a poisoned raw value; read-time
// sanitizing stays sanitizeLeanFloor's job) is NEVER touched (no ratchet;
// only a gate-passed clean's setLeanFloor overwrites it); a footprint under
// FLOOR_MIN_TOKENS stamps nothing (a tiny store's ratio is noise — that
// guard unchanged). Returns { floorTokens, provisional } — the effective RAW
// floor for THIS gauge, ready for gaugeVerdict. The CLI gauge deliberately
// does NOT call this (read-only by contract, pinned by test); it CONSUMES
// whatever floor the conductor's gauges have stamped.
export function ensureProvisionalFloor(home, projectRoot, footprintTokens, now = Date.now()) {
  const proj = loadState(projectRoot, home);
  const existing = Number(proj.leanFloorTokens);
  if (Number.isFinite(existing) && existing > 0) {
    return { floorTokens: existing, provisional: proj.leanFloorProvisional === true };
  }
  const fp = Number(footprintTokens);
  if (!Number.isFinite(fp) || fp < FLOOR_MIN_TOKENS) return { floorTokens: 0, provisional: false };
  proj.leanFloorTokens = Math.round(fp);
  proj.leanFloorAt = now;
  proj.leanFloorProvisional = true;
  saveState(proj, projectRoot, home);
  return { floorTokens: Math.round(fp), provisional: true };
}

// A stored leanFloorTokens that is non-finite/non-positive, OR that GROSSLY
// exceeds the CURRENTLY measured footprint, is discarded rather than trusted
// (the #1 poison point: this one persisted value distorts bmi/breakEven for
// every session downstream, silently, until a real clean overwrites it — which
// itself may never arm while the poisoned value keeps bmi looking artificially
// LEAN). Any doubt collapses to 0 (the existing "floor-unmeasured, whole
// footprint is an upper bound" path) — never throws, never trusts the raw
// value. Fail direction is conservative: this can only WIDEN the alert surface
// (false-OBESE/FULL is acceptable), never hide real fat (false-LEAN is not).
export const LEAN_FLOOR_MAX_MULTIPLE = 10;
export function sanitizeLeanFloor(rawLeanFloorTokens, footprintTokens) {
  const floor = Number(rawLeanFloorTokens);
  if (!Number.isFinite(floor) || floor <= 0) return 0;
  const fp = Number(footprintTokens);
  if (Number.isFinite(fp) && fp > 0 && floor > fp * LEAN_FLOOR_MAX_MULTIPLE) return 0;
  return floor;
}

// ---------------------------------------------------------------------------
// cached verdict (built at beta.8 #2 for the since-retired UserPromptSubmit
// hot path; beta.10 REPOINTS it at the Stop hook instead). beta.12
// band-collapse: the snooze mechanism this cache used to sit beside is GONE
// (MEMORY.md — a time-based throttle is banned; the ceiling's own hysteresis,
// `overCeiling` below, is the anti-flapping guard now) and the payload grows
// two payback fields (`perDay`/`breakEvenDays`) so the Stop
// hook can show break-even numbers without re-measuring the store (Phoenix
// #3). SessionStart already computes the ceiling verdict; recordVerdict
// stores just enough of it so the Stop conductor branch (no discovery/
// measureEntries there) can dispatch on the cached band/reason from a single
// state read. (0m note: the old `sanitizeVerdict` FULL+economical force gate
// that lived here is GONE with the forceMode knob — force at FULL is
// unconditional now, keyed on the sanitized CROSSING + the cached reason;
// the crossing sanitizer below carries the doubt-collapses-to-silence duty.)
// ---------------------------------------------------------------------------

// Record the SessionStart-computed verdict. Called every time a verdict is
// computed (whatever the band), so a store that goes LEAN this session
// overwrites a stale FULL left by a prior one immediately, not just eventually.
// `verdict.over` (bandVerdict's hysteresis output) is cached as `overCeiling`
// — read back as the NEXT gauge call's `wasOver` input (the Schmitt-trigger
// memory); `econLatched` (0g Q2, bandVerdict's per-episode economic latch) is
// cached the same way — read back as `wasEconLatched` — and, like
// `overCeiling`, is simply OVERWRITTEN fresh each gauge (LEAN computes it
// false, so the LEAN reset clears it with no special code);
// `perDay`/`breakEvenDays` (breakEven()'s output,
// optional) back the Stop hook's payback line on ANY ask, not just FULL's.
export function recordVerdict(home, projectRoot, verdict, now = Date.now(), { scanEverything = false } = {}) {
  const proj = loadState(projectRoot, home);
  const perDay = Number(verdict && verdict.perDay);
  const breakEvenDays = Number(verdict && verdict.breakEvenDays);
  const hardCeilingTokens = Number(verdict && verdict.hardCeilingTokens);
  const alwaysLoadedBytes = Number(verdict && verdict.alwaysLoadedBytes);
  const storeTotalBytes = Number(verdict && verdict.storeTotalBytes);
  const rawPaths = (verdict && Array.isArray(verdict.alwaysLoadedPaths)) ? verdict.alwaysLoadedPaths : [];
  proj.lastVerdict = {
    band: String((verdict && verdict.band) || ''),
    reason: String((verdict && verdict.reason) || ''),
    economical: !!(verdict && verdict.economical),
    fatTokens: Number.isFinite(verdict && verdict.fatTokens) ? Math.round(verdict.fatTokens) : 0,
    overCeiling: !!(verdict && verdict.overCeiling),
    econLatched: !!(verdict && verdict.econLatched),
    perDay: Number.isFinite(perDay) ? Math.round(perDay) : 0,
    breakEvenDays: Number.isFinite(breakEvenDays) ? breakEvenDays : null,
    // task #4 — the measured pair + condition 2b's own proof numbers, cached
    // for the Stop ask (additive fields on a per-gauge cache overwritten
    // fresh every gauge; no schema bump — absence on an old cache degrades to
    // zeros, which the ask template renders as "no reorg case").
    muscleTokens: Number.isFinite(verdict && verdict.muscleTokens) ? Math.round(verdict.muscleTokens) : 0,
    demotableTokens: Number.isFinite(verdict && verdict.demotableTokens) ? Math.round(verdict.demotableTokens) : 0,
    reorgPerDay: Number.isFinite(verdict && verdict.reorgPerDay) ? Math.round(verdict.reorgPerDay) : 0,
    reorgBreakEvenDays: Number.isFinite(verdict && verdict.reorgBreakEvenDays) ? verdict.reorgBreakEvenDays : null,
    hardCeilingTokens: Number.isFinite(hardCeilingTokens) ? Math.round(hardCeilingTokens) : 0,
    // CWK-081: WHERE that ceiling came from — a discovered window and a
    // conservative default are different claims, and the Stop hook renders the
    // number without re-probing, so the provenance has to ride the cache with
    // it. Same class as hardCeilingTokens itself: a per-gauge DISPLAY field, no
    // decision branches on it, absence degrades to the conservative label.
    capacitySource: String((verdict && verdict.capacitySource) || 'conservative-default'),
    // WARP-HOLE (beta.13 item 3): the always-loaded path list + its byte total
    // AT this gauge — the Stop hook's cheap re-stat baseline
    // (statOnlyFootprintBytes above). Capped defensively (state-size hygiene);
    // a truncated list only narrows the delta gate's visibility, never breaks
    // anything (fail-safe: undercounting just delays a re-gauge to the next
    // SessionStart, the EXISTING behavior this feature is additive to).
    // CWK-057: ON lifts the truncation. Note precisely WHAT this cut hides, so
    // nobody re-reads it as a report cut: this list is the Stop hook's cheap
    // re-stat baseline (statOnlyFootprintBytes), so a path past #200 is never
    // re-stat'd and a size change there is invisible to the CHEAP gate -- the
    // next SessionStart's full gauge still catches it. Lifting it grows the
    // persisted array; that is the declared cost of the mode, and the field's
    // MEANING is unchanged, so no stateSchema bump (this file's own rule).
    alwaysLoadedPaths: rawPaths.filter((p) => typeof p === 'string').slice(0, scanEverything === true ? Infinity : ALWAYS_LOADED_PATHS_CAP),
    alwaysLoadedBytes: Number.isFinite(alwaysLoadedBytes) ? Math.round(alwaysLoadedBytes) : 0,
    // The WHOLE measured class-B store (measureEntries m.totalBytes: always-
    // loaded + recall tiers) — the bin-retention budget base (P5/P8 fix: the
    // bins shadow what washes cut, which is store-wide; the always-loaded
    // slice under-based the budget by the lab's measured ~62x). Absent on an
    // old-schema state -> apply's sweep reads 0 -> horizon-only until the
    // next gauge writes it (keep-on-doubt; no stateSchema bump needed — no
    // existing field changed meaning, and the absence self-heals in one
    // SessionStart).
    storeTotalBytes: Number.isFinite(storeTotalBytes) ? Math.round(storeTotalBytes) : 0,
    // CWK-082 L2: the externalizable residue AT this gauge, so the Stop hook can
    // NAME where the weight is without re-measuring (Phoenix #3 — the same class
    // as hardCeilingTokens/capacitySource: a per-gauge DISPLAY field, no branch
    // reads it, and absence degrades to an advisory that omits the section rather
    // than inventing one). Shape-filtered on the way IN: this is persisted state,
    // and a malformed cache must never reach a user-facing template.
    externalizable: (Array.isArray(verdict && verdict.externalizable) ? verdict.externalizable : [])
      .filter((e) => e && typeof e.path === 'string' && Number.isFinite(Number(e.tokensEst)))
      .slice(0, 3)
      .map((e) => ({ path: e.path, tokensEst: Math.round(Number(e.tokensEst)) })),
    at: now,
  };
  return saveState(proj, projectRoot, home);
}

// 29fd (fire 694): a committed wash records its POST-WASH reading. Without it the
// next Stop compares the disk against the pre-wash bytes, so a copy of the
// pre-wash file brought back from outside (sync client, backup) shows delta 0,
// and the OBESE watermark still holds the pre-wash fat, so nothing re-arms.
// Called only from applyPlan's commit (apply.mjs): the Stop continuation a wash
// runs in returns at stop_hook_active (conductor), so nothing else reads the
// store after the cut. A rolled-back or torn run never reaches that commit and
// records nothing. Any failure is a silent no-op (Phoenix #4).
// 717 (BB-474): a RETURN is judged by the TEXT the last wash removed, counted per line, never by a whole-file hash. A line is
// normalised before it is counted: trailing spaces, tabs and CR are dropped, and a line empty after that is ignored (blank
// lines carry no removed text). The key is the first 16 hex of sha1 of the normalised line.
export const REMOVED_LINE_CAP = 1000; // BOUND: distinct removed-line keys kept per washed file; the rest (in key order) are not tracked
function lineKey(line) { return crypto.createHash("sha1").update(line).digest("hex").slice(0, 16); }
export function lineCounts(text) {
  const s = Buffer.isBuffer(text) ? text.toString("utf8") : String(text);
  const counts = new Map();
  for (const raw of s.split("\n")) {
    const line = raw.replace(/[ \t\r]+$/, "");
    if (!line) continue;
    const k = lineKey(line);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return counts;
}
// 717: the removed text of one washed file: each key whose count the wash LOWERED, mapped to its post-wash count. A return is
// a count above that value: the removed occurrence itself is back.
// 720 (F718-2): returns the kept keys and how many removed keys went untracked past the cap. The untracked count is recorded
// beside the keys (postWash.untracked), never inside the key space.
function removedKeys(preCounts, postCounts) {
  const out = {};
  const all = [...preCounts.keys()].filter((k) => preCounts.get(k) > (postCounts.get(k) || 0)).sort();
  for (const k of all.slice(0, REMOVED_LINE_CAP)) out[k] = postCounts.get(k) || 0;
  return { keys: out, untracked: Math.max(0, all.length - REMOVED_LINE_CAP) };
}
// 711/717: THE ONE RETURN CHECK, read-only. The conductor's Stop runs it once, before any delivery that could run a pass. The
// arms only arm a crossing; deciding whether a return happened is this check's, and no arm drops the episode. Growth that
// brings none of the removed text back is not a return.
export function returnMatches(proj) {
  const removed = (proj && proj.postWash && proj.postWash.removed && typeof proj.postWash.removed === "object") ? proj.postWash.removed : {};
  for (const file of Object.keys(removed)) {
    let cur;
    try { cur = lineCounts(fs.readFileSync(file)); } catch { continue; }
    const want = removed[file];
    for (const k of Object.keys(want)) if ((cur.get(k) || 0) > Number(want[k])) return true;
  }
  return false;
}
// 711: a return that finds no crossing pending is armed here, so the Stop delivery is the same path as any crossing. Only an
// OBESE or FULL band can deliver a pass or an ask; a LEAN store arms nothing and stays silent.
export function armReturn(home, projectRoot, now = Date.now(), session) {
  try {
    const proj = loadState(projectRoot, home);
    const band = proj.lastVerdict && proj.lastVerdict.band;
    if (band !== 'OBESE' && band !== 'FULL') return false;
    proj.lastCrossing = session !== undefined ? { band, at: now, consumed: false, session } : { band, at: now, consumed: false };
    return saveState(proj, projectRoot, home);
  } catch { return false; }
}
// 711: the delivery asked (or said) once; the mark stays until growth or a new wash clears it.
// 719 row 9: the mark is the episode's record of an ask; the session stamp paces the re-ask. An unanswered ask is asked again at the next session's look.
export function returnAskedThisSession(projectRoot, home, session) {
  try {
    const proj = loadState(projectRoot, home);
    return proj.returnAsk === true && proj.returnAskedSession === (session ?? null);
  } catch { return false; }
}
export function markReturnAsked(home, projectRoot, session) {
  try {
    const proj = loadState(projectRoot, home);
    proj.returnAsk = true;
    proj.returnAskedSession = session ?? null;
    return saveState(proj, projectRoot, home);
  } catch { return false; }
}
// 709 (ruling 2): an unattended return's line is said once per session. The stamp is one field in project state; no schema bump.
export function returnSaidThisSession(home, projectRoot, session) {
  try { return loadState(projectRoot, home).returnSaidSession === (session ?? null); } catch { return false; }
}
export function markReturnSaid(home, projectRoot, session) {
  try {
    const proj = loadState(projectRoot, home);
    proj.returnSaidSession = session ?? null;
    return saveState(proj, projectRoot, home);
  } catch { return false; }
}
export function recordPostWash(home, projectRoot, preCounts = {}) {
  try {
    const proj = loadState(projectRoot, home);
    const lv = (proj.lastVerdict && typeof proj.lastVerdict === 'object') ? proj.lastVerdict : null;
    const paths = lv && Array.isArray(lv.alwaysLoadedPaths) ? lv.alwaysLoadedPaths : null;
    const preBytes = lv ? Number(lv.alwaysLoadedBytes) : NaN;
    if (!paths || !paths.length || !Number.isFinite(preBytes)) return false;
    const postBytes = statOnlyFootprintBytes(paths);
    lv.alwaysLoadedBytes = Math.round(postBytes);
    // The watermark only ever LOWERS here (a wash removes text); a rise is never recorded.
    const hasWatermark = proj.lastObeseFat != null && Number.isFinite(Number(proj.lastObeseFat));
    if (hasWatermark) {
      const removedBytes = Math.max(0, preBytes - postBytes);
      const cutTokens = tokensEstFromBytes(removedBytes);
      proj.lastObeseFat = Math.max(0, Math.round(Number(proj.lastObeseFat) - cutTokens));
    }
    // 717: the episode this commit made. The removed text of each washed file is what a later look must find back for a RETURN.
    const removed = {};
    const untracked = {};
    for (const p of Object.keys(preCounts)) {
      let post;
      try { post = lineCounts(fs.readFileSync(p)); } catch { post = new Map(); } // a file the wash deleted left no text behind
      const { keys, untracked: n } = removedKeys(preCounts[p], post);
      if (Object.keys(keys).length) removed[path.resolve(p)] = keys;
      if (n > 0) untracked[path.resolve(p)] = n;
    }
    // 720 (F718-2): the untracked count per file, beside the keys; present only where the cap was hit.
    proj.postWash = Object.keys(untracked).length ? { at: Date.now(), removed, untracked } : { at: Date.now(), removed };
    delete proj.returnAsk; // a new wash replaces any pending return
    return saveState(proj, projectRoot, home);
  } catch { return false; }
}

// 29fd fire 696 (F695-1): RE-TIER rolls back AFTER applyPlan commits, and that
// rollback puts back the FILES only. RE-TIER reads these two fields before the
// commit and restores them on its own rollback branches; a robbed run that
// committed keeps its reading, because its store did change. Fail-silent.
export function postWashSnapshot(home, projectRoot) {
  try {
    const proj = loadState(projectRoot, home);
    return { lastObeseFat: proj.lastObeseFat ?? null, alwaysLoadedBytes: proj.lastVerdict ? (proj.lastVerdict.alwaysLoadedBytes ?? null) : null, postWash: proj.postWash ?? null, returnAsk: proj.returnAsk ?? null };
  } catch { return null; }
}
export function restorePostWashSnapshot(home, projectRoot, snap) {
  try {
    if (!snap) return false;
    const proj = loadState(projectRoot, home);
    if (snap.lastObeseFat == null) delete proj.lastObeseFat; else proj.lastObeseFat = snap.lastObeseFat;
    if (snap.postWash == null) delete proj.postWash; else proj.postWash = snap.postWash;
    if (snap.returnAsk == null) delete proj.returnAsk; else proj.returnAsk = snap.returnAsk;
    if (snap.alwaysLoadedBytes != null && proj.lastVerdict && typeof proj.lastVerdict === "object") proj.lastVerdict.alwaysLoadedBytes = snap.alwaysLoadedBytes;
    return saveState(proj, projectRoot, home);
  } catch { return false; }
}
// 699 (BB-469): "leave it" answered for a pending return. The current fat becomes the plateau, the crossing is consumed, and the return and wash marks clear: the next look is silent, and growth past +500 re-arms as today.
export function answerReturnLeave(home, projectRoot, report) {
  try {
    const { proj, from, fbUnreadAtLoad } = loadStateFrom(projectRoot, home);
    const before = JSON.parse(JSON.stringify(proj));
    const step = (p) => {
      const fat = p.lastVerdict ? Number(p.lastVerdict.fatTokens) : NaN;
      if (!Number.isFinite(fat)) return false; // 702 (F700-3): change nothing without a finite fat
      p.lastObeseFat = Math.round(fat);
      if (p.lastCrossing && typeof p.lastCrossing === "object") p.lastCrossing = { ...p.lastCrossing, consumed: true };
      delete p.returnAsk;
      delete p.postWash;
      return true;
    };
    if (!step(proj)) return false;
    return appliedResult(saveChangedFields(projectRoot, home, from, before, proj, step, fbUnreadAtLoad), report); // T-29LD-2, lab F1, T-RISESKIP
  } catch { return false; }
}
// 29fd (fire 694): the bin door (cli.mjs restore) hands an item's bytes back for
// the user to write. Those bytes are text the wash removed coming home, so the
// OBESE watermark rises by the same amount: the restore returns to an
// acknowledged plateau and does not re-arm the nudge. Fail-silent like recordPostWash.
export function acknowledgeRestore(home, projectRoot, bytes, original = null, report) {
  try {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return false;
    const { proj, from, fbUnreadAtLoad } = loadStateFrom(projectRoot, home);
    const before = JSON.parse(JSON.stringify(proj));
    const step = (p) => {
      // 711 (F703-1): the bin door hands back the wash's own text, so the restored file leaves the episode. An episode with no
      // washed file left is closed, so later growth is never read as a return.
      if (p.postWash && p.postWash.removed && original) {
        const want = path.resolve(String(original));
        const rem = {};
        for (const k of Object.keys(p.postWash.removed)) if (path.resolve(k) !== want) rem[k] = p.postWash.removed[k];
        const unt = {};
        for (const k of Object.keys(p.postWash.untracked || {})) if (path.resolve(k) !== want) unt[k] = p.postWash.untracked[k];
        if (Object.keys(rem).length) {
          const next = { ...p.postWash, removed: rem };
          if (Object.keys(unt).length) next.untracked = unt; else delete next.untracked;
          p.postWash = next;
        } else { delete p.postWash; delete p.returnAsk; }
      }
      if (p.lastObeseFat != null && Number.isFinite(Number(p.lastObeseFat))) {
        p.lastObeseFat = Math.round(Number(p.lastObeseFat) + tokensEstFromBytes(n));
      }
      return true;
    };
    step(proj);
    return appliedResult(saveChangedFields(projectRoot, home, from, before, proj, step, fbUnreadAtLoad), report); // T-29LD-2, lab F1, T-RISESKIP
  } catch { return false; }
}

// 0d/0f (MEMORY.md "AUTHORITATIVE 3-FLOW" — supersedes 0e "THE OBESE LOOP"):
// mark that a mechanical Quick pass was auto-triggered this episode — from
// EITHER the OBESE auto-Quick directive (queue 0d) or a FULL force-run
// (which also always runs Quick). Read back at the next SessionStart (or a
// Stop-triggered re-gauge, beta.13 item 3) as the gate for arming a
// same-band FULL "escalation" crossing (the wizard ask) once mechanical
// cutting proves insufficient — see recordCrossing below. OBESE itself never
// escalates any more (0f moved the trigger band to FULL; OBESE stays
// auto-Quick-silent, full stop — 0d). Cleared automatically the moment the
// band returns to LEAN (recordCrossing's own reset), never by a clock.
export function markQuickTried(home, projectRoot, now = Date.now()) {
  const proj = loadState(projectRoot, home);
  proj.quickTried = true;
  proj.quickTriedAt = now;
  return saveState(proj, projectRoot, home);
}

// dig-gauge once-per-session arm (ULTRA trigger #2, dig-gauge.mjs): a CRUSHING
// pre-read dig surfaces the ULTRA offer ONCE per session, then stays silent
// until a NEW session — the same session-keyed shape as recordCrossing's
// `session` guard (a re-run inside one session is ONE surface, not two).
// Returns { surface } — true when THIS call should emit the offer. No session
// id → always surface (fail TOWARD surfacing: a missed crush warning is worse
// than a repeated one, and declining is free so a repeat never blocks — and
// with no session id there is nothing to dedup on, so no write happens either).
// This is the ONE state write the dig-gauge CLI path makes, and it touches ONLY
// its own dedup flag — never a stamp/verdict/crossing (those stay the
// SessionStart conductor's session/economics bookkeeping; a dig-gauge call is a
// measurement, not a session event). Called ONLY on a CRUSHING verdict, so a
// CLEAR dig writes nothing at all.
export function armDigGauge(home, projectRoot, session, now = Date.now()) {
  if (session == null) return { surface: true };
  const { proj, from, fbUnreadAtLoad } = loadStateFrom(projectRoot, home);
  if (proj.digGaugeSession === session) return { surface: false }; // already surfaced this session
  const before = JSON.parse(JSON.stringify(proj));
  const step = (p) => { p.digGaugeSession = session; p.digGaugeAt = now; return true; };
  step(proj);
  // lab F1 (b): `applied` false when the once-per-session mark was not saved, so the CLI can say the offer may show again.
  const r = saveChangedFields(projectRoot, home, from, before, proj, step, fbUnreadAtLoad); // T-29LD-2, T-RISESKIP
  return { surface: true, applied: r.saved === true && r.notApplied.length === 0, notApplied: r.notApplied, reconciled: r.reconciled !== false };
}

// CWK-081 (1) — THE EPISODE'S FULL-TIER PASS, recorded. The externalize advisory
// steers a user into relocating real content, and the ONLY instrument in this
// system that judges text semantically is the Full tier's pass; the mechanical
// estimator proves a LOWER BOUND and nothing else. So the advisory becomes
// eligible only after a Full pass has actually landed this episode, and this is
// the fact that records one.
//
// WHAT THIS FACT DOES NOT CARRY, and the header used to imply it did (round-2
// F1): it is per-TRANSACTION, never per-STORE. It says a pass ran and removed
// something. It says nothing about how much of the store that pass covered, and
// applyPlan — the one writer — is handed a PLAN, so it has no input that could.
// The advisory's own sentence was NARROWED to match rather than this record
// widened toward a coverage figure nothing here can compute.
//
// WHAT COUNTS AS ONE — and the FIRST version of this paragraph got it WRONG, so
// the correction is written where the wrong argument stood rather than quietly
// swapped out. It used to read: "applyPlan runs checkFidelity over every rewrite
// and ABORTS on any unapproved drop, so an `ok:true` return from a wizard-cut
// plan IS a Full-tier transaction that passed the gate, exactly and not
// approximately." That proves the gate did not REFUSE. It never proved anything
// was ADJUDICATED — the fidelity loop skips every non-rewrite, and a rewrite that
// drops nothing BECAUSE IT CHANGES NOTHING passes it vacuously. MEASURED through
// the real applyPlan (INSPECT H1): a pure-create plan, a no-op rewrite and an
// append-only rewrite all returned ok:true and all stamped this record, none of
// them forgery, all of them shapes an honest wizard emits.
//
// So the WRITER (apply.mjs) now calls this only when the transaction actually
// REMOVED something — at least one action whose baseline carried content the
// result does not. A semantic pass that judged text and acted on it removes
// something by construction. This function does not re-check that: the predicate
// lives at the one call site that can see it, and this note exists so a reader
// here is not told the retired story.
//
// EPISODE-SCOPED, not permanent: recordCrossing's LEAN branch clears it with the
// rest of the episode state. A store that was cleaned, drifted back up and is
// FULL again has not been cleaned THIS episode, and the advisory is ineligible
// again — which is the ruling's own "in the same episode" clause, mechanized.
//
// STILL KNOWN AND NAMED, and NARROWED rather than closed: `plan.origin` is
// untrusted plan data (apply.mjs already
// routes the recovery bin on it), so a forged plan can set this flag. Blast is
// bounded to WHICH ADVISORY TEXT one FULL crossing renders — never a delete,
// never a spend; the alternative (a second trusted channel for a cosmetic
// routing bit) costs more than the thing it protects.
// CWK-081 (b) — `files` is the SCOPE of the stamp: the paths applyPlan actually
// removed content from. It is a FACT that function observed, not an inference
// about store coverage, and recording it is what lets the advisory name what
// the pass touched instead of only disclaiming what it cannot vouch for.
//
// ALWAYS SET, never left absent when omitted: an absent field reads as "no
// scope recorded", which a future consumer could take for "unbounded" — the
// exact over-read this residue is about. An omitted list is an EMPTY scope.
// Shape-filtered and capped on the way IN because this is persisted state that
// reaches a user-facing template; a malformed cache must never get there.
export function markFullClean(home, projectRoot, now = Date.now(), session, files) {
  const proj = loadState(projectRoot, home);
  proj.fullCleanAt = now;
  if (session !== undefined) proj.fullCleanSession = session;
  proj.fullCleanFiles = (Array.isArray(files) ? files : [])
    .filter((f) => typeof f === 'string' && f)
    .slice(0, FULL_CLEAN_FILES_CAP);
  return saveState(proj, projectRoot, home);
}

// CWK-081 (3) — ONCE PER SESSION for the FULL(capacity) surface. MEASURED: the
// advisory fired on 4 consecutive Stops during one live wizard run, because the
// crossing re-arm branches can re-arm a consumed FULL crossing inside the SAME
// session (`quickTried` satisfies the same-session leg) and the capacity branch
// is checked FIRST, so every re-arm re-renders it. Consume-at-emission alone
// therefore does NOT bound this surface to once, and this dedup does.
//
// Shape lifted verbatim from armDigGauge above rather than re-invented: no
// session id -> always surface (nothing to dedup on, and a repeated advisory is
// a smaller harm than a missed one), and the ONLY field it touches is its own.
export function armExternalize(home, projectRoot, session, now = Date.now()) {
  if (session == null) return { surface: true };
  const proj = loadState(projectRoot, home);
  if (proj.externalizeSession === session) return { surface: false };
  proj.externalizeSession = session;
  proj.externalizeAt = now;
  saveState(proj, projectRoot, home);
  return { surface: true };
}

// ---------------------------------------------------------------------------
// edge-crossing state (beta.10 — MEMORY.md "NORMAL-MODE ASK REDESIGN: ONCE-
// TIME EDGES"). Retires the beta.8/9 per-turn UserPromptSubmit bar (a REQUEST
// channel a busy agent proved able to ignore, "ROUND 4 POSTMORTEM") in favor
// of the Stop hook's BLOCKING channel: instead of nagging every turn, the ask
// fires ONCE per RISE across a band ceiling, then stays silent until the next
// rise. Bands rank LEAN < OBESE < FULL (beta.12 band-collapse: PLUMP is gone,
// merged into the single OBESE ceiling); a rise (new rank > previous
// rank) arms an unconsumed crossing at the new (highest) band reached. This
// also covers the "qualifying past" case: a project with no verdict on record
// yet defaults its previous rank to LEAN(0), so a first-ever scan that already
// lands above LEAN fires immediately, first opportunity, same as a live rise
// (the Modloader-shaped case). A same-or-falling band does nothing — an
// existing pending crossing, if any, is left exactly as it is (never
// re-armed; two SessionStarts at the same band are ONE crossing, not two).
// LEAN clears any pending crossing outright: the store is clean, nothing left
// to ask about.
// ---------------------------------------------------------------------------
export const BAND_RANK = { LEAN: 0, OBESE: 1, FULL: 2 };

// Called every SessionStart alongside recordVerdict, comparing the NEW band
// against the band on record from BEFORE this session's recordVerdict call
// (the caller reads it off the pre-overwrite proj.lastVerdict.band).
//
// opts.quickTried / opts.fatTokens (beta.13 "0e THE OBESE LOOP"; SUPERSEDED
// beta.14 by 0f "AUTHORITATIVE 3-FLOW" [trigger band OBESE→FULL]; SHARPENED
// rc.2 by USER decision B [FORCE-THEN-ASK on every growth]): a plain RISE
// arms exactly as before (`{band, at, consumed:false}`, no new key — every
// rise-arm assertion holds byte-for-byte) → the case-b FREE Quick force runs.
// After that force is CONSUMED and the store is STILL over, two branches take
// over, sequenced ENTIRELY by the consumed crossing's shape (no extra state):
//   • ASK — the consumed crossing is PLAIN (`!escalation`): a force just ran →
//     arm the wizard escalation (`escalation:true`), one of two ask sites (0f; the return ask is the other).
//   • FORCE-on-growth — the consumed crossing is an ESCALATION (an ask already
//     fired) and fat GREW past `lastEscalationFat`: arm a fresh PLAIN crossing
//     so the FREE Quick force re-runs on the new lump FIRST; the ask follows
//     via ASK on the next tick. USER decision B: every fat lump may carry NEW
//     mechanical fat the free code sweeps at ~0 token — never ask the agent to
//     judge fat the sweep could have cut. Growth-gated (never a plateau
//     re-nag; "ask frequency tracks fat-growth rate, never a clock"). OBESE is
//     UNTOUCHED (0f/0d: auto-Quick-silent, never asks at any fat; a return is the one exception, asked by the return branch).
export function recordCrossing(home, projectRoot, newBand, prevBand, now = Date.now(), opts = {}) {
  // `session` (rc.2): the CURRENT session id (opts.session; the conductor
  // passes input.session_id). Recorded ON the crossing so a re-arm can tell a
  // NEW session from a same-session re-run. Added to the crossing object ONLY
  // when provided — a caller that passes no session keeps the exact
  // pre-existing 2-key/3-key shape (the shape the unit pins assert).
  const { quickTried = false, fatTokens = 0, session } = opts || {};
  const withSession = (o) => (session !== undefined ? { ...o, session } : o);
  const proj = loadState(projectRoot, home);
  if (newBand === 'LEAN') {
    delete proj.lastCrossing;
    // 0f: LEAN is the episode's clean reset — a FUTURE FULL plateau gets a
    // fresh, unconditional escalation gate, never treated as "already
    // tried" leftover from a store that has since been cleaned.
    delete proj.quickTried;
    delete proj.quickTriedAt;
    delete proj.lastEscalationFat;
    delete proj.lastObeseFat;
    // CWK-081: the Full-clean fact is EPISODE-scoped for the same reason
    // quickTried is — "a Full clean ran this episode" is exactly the claim the
    // externalize advisory rests on, and a store that has since drifted back up
    // to FULL has not been cleaned in the episode it is now in. The
    // once-per-session dedup goes too: a new episode is entitled to say it once.
    delete proj.fullCleanAt;
    delete proj.fullCleanSession;
    // CWK-081 (b): the SCOPE dies with the stamp it scopes. A file list
    // outliving its own fact would be a claim with nothing behind it.
    delete proj.fullCleanFiles;
    delete proj.externalizeSession;
    delete proj.externalizeAt;
  } else if ((BAND_RANK[newBand] ?? 0) > (BAND_RANK[prevBand] ?? 0)) {
    delete proj.returnAsk; // 711: a new arm clears a standing mark; the one return check runs at the Stop delivery
    proj.lastCrossing = withSession({ band: newBand, at: now, consumed: false });
    // OBESE RE-LOOP watermark (see the branch at the end): stamp the fat level
    // this sweep was armed at, so the re-arm below needs GENUINE new inflow and
    // not merely a re-read of the same fat. Stamped on the CROSSING's own state,
    // never on the crossing OBJECT — the crossing shape is pinned by tests.
    if (newBand === 'OBESE') proj.lastObeseFat = fatTokens;
  } else if (
    // ASK (the wizard escalation, one of 0f's two ask sites): a PLAIN force was JUST
    // consumed (case-b Quick ran this episode → quickTried set) and the store is
    // STILL over → ask the wizard. Keyed on the consumed crossing being PLAIN
    // (`!escalation`): this fires EXACTLY ONCE after a force, because the
    // escalation crossing it arms carries `escalation:true`, which this same
    // guard then blocks on the next tick — no re-nag on a plateau. Growth-gated
    // with the day-one exemption: the FIRST ask of an episode arms at any fat
    // (?? -1 → fat≡0 over-wall store included, provisional floor = footprint);
    // a later ask needs fat GENUINELY GROWN past the last-flagged level. The
    // real flow always REACHES this after a rise→force or a FORCE-on-growth→force
    // (both arm a plain crossing that case-b consumes) — a bare quickTried with
    // no consumed crossing no longer short-circuits to an ask (that skipped the
    // free force; USER decision B).
    newBand === 'FULL' && quickTried &&
    proj.lastCrossing && proj.lastCrossing.consumed === true && !proj.lastCrossing.escalation &&
    fatTokens > (proj.lastEscalationFat ?? -1)
  ) {
    delete proj.returnAsk; // 711: a new arm clears a standing mark; the one return check runs at the Stop delivery
    proj.lastCrossing = withSession({ band: newBand, at: now, consumed: false, escalation: true });
    proj.lastEscalationFat = fatTokens;
  } else if (
    // FORCE-on-growth (arms a PLAIN crossing → the case-b FREE Quick force
    // re-fires): fat GREW past the last-asked level on a CONSUMED crossing →
    // re-run the free mechanical sweep FIRST, and only if it leaves the store
    // over does the ASK branch above deliver the wizard ask on the next tick
    // (USER decision B — force-THEN-ask on every growth: each new fat lump may
    // carry NEW mechanical fat the free code sweeps at ~0 token; asking the
    // agent to judge fat the sweep could have cut is the waste we refuse. "The
    // program sweeps certainty, cannot judge" — certainty is swept before every
    // ask). This is the ONE re-arm branch; the consumed-crossing SHAPE sequences
    // force↔ask with no extra state:
    //   - a PLAIN-consumed crossing + quickTried = a force just ran, ask pending
    //     → taken by the ASK branch above, never here (so this never loops back
    //     into another force before the ask — the ask is never starved);
    //   - an ESCALATION-consumed crossing = an ask already fired at the old
    //     level → new growth reaches HERE → arm a fresh PLAIN force → (case b) →
    //     re-gauge still over → ASK arms the next escalation. Force→ask, once
    //     per growth lump.
    //   - the pre-0m STRAND (consumed, quickTried never set → the escalation
    //     path was historically unreachable) → also arms plain here → force,
    //     THEN ask (point e), across a NEW session.
    // FULL band ONLY (OBESE auto-Quick-fires on its own crossing and never asks,
    // 0d/0f; gating >= OBESE also breaks no-nag — lastEscalationFat is FULL-only,
    // so an OBESE plateau would read `fat > -1` = re-arm forever).
    // SAME-SESSION re-arm is allowed ONLY once a force ran (`quickTried` — the
    // long-session drag: a user riding ONE session past every growth still gets
    // force→ask per lump); a raw same-session consumed crossing with no force
    // history (the strand shape) keeps the no-nag session guard so it never
    // re-offers within the session that armed it. Growth-gated → a plateau at
    // the same fat stays silent; lastEscalationFat climbs monotonic (set by ASK).
    newBand === 'FULL' &&
    proj.lastCrossing && proj.lastCrossing.consumed === true &&
    fatTokens > (proj.lastEscalationFat ?? -1) &&
    (quickTried || proj.lastCrossing.session !== session)
  ) {
    delete proj.returnAsk; // 711: a new arm clears a standing mark; the one return check runs at the Stop delivery
    proj.lastCrossing = withSession({ band: newBand, at: now, consumed: false });
  } else if (
    // OBESE RE-LOOP on new fat inflow (USER 2026-07-25). BEFORE: OBESE armed
    // exactly ONCE, on the RISE — branches 3 and 4 above are both FULL-only, so
    // a store sitting at OBESE while it kept accreting mechanical garbage was
    // swept once and then went silent until it either rose to FULL or fell back
    // to LEAN. Every new wave of free-to-cut fat just rode along. NOW: each new
    // inflow re-arms the FREE mechanical sweep, and the accumulated fat is what
    // eventually carries the store into FULL, where the wizard ask lives.
    //
    // OBESE STILL NEVER ASKS. This arms a PLAIN crossing only; `escalation:true`
    // remains FULL-only (0d/0f), so the auto-Quick loop can never turn into a
    // question. The consent is the same standing config that already authorizes
    // OBESE's auto-Quick — nothing costed became automatic here.
    //
    // THE PLATEAU GUARD is what makes this branch safe to add at all. rc.2 (g)
    // was right that a bare `>= OBESE` gate "re-armed every flat plateau
    // forever" — because OBESE had no watermark of its own and borrowed FULL's
    // absent `lastEscalationFat` (`fat > -1` = always true). The fix is a
    // watermark of its OWN, not a wider gate: `lastObeseFat` is stamped every
    // time an OBESE crossing is armed, so an unchanged plateau compares equal
    // and stays SILENT. Growth, never a clock — the 0e frequency law.
    //
    // NAMED DIVERGENCE from the FULL watermark above, which uses a strict `>`:
    // this one carries a REGAUGE_DELTA_TOKENS cushion. FULL's re-arm fires only
    // after a wizard ask (rare); this fires on ordinary accretion at every Stop
    // tick, so jitter — a timestamp edit, a few reworded words — must not buy a
    // whole sweep. Same constant and same meaning as the WARP-HOLE gate that
    // decides "did anything real change": below it, nothing meaningful did.
    newBand === 'OBESE' &&
    proj.lastCrossing && proj.lastCrossing.consumed === true &&
    fatTokens > (proj.lastObeseFat ?? 0) + REGAUGE_DELTA_TOKENS
  ) {
    proj.lastCrossing = withSession({ band: newBand, at: now, consumed: false });
    proj.lastObeseFat = fatTokens;
    delete proj.returnAsk; // 711: a new arm clears a standing mark; the one return check runs at the Stop delivery
  }
  return saveState(proj, projectRoot, home);
}

// Sanitize a project's cached lastCrossing for the Stop hot path: any doubt —
// a malformed shape, an unknown/LEAN band, a future timestamp, or an
// already-consumed crossing — collapses to null (silent), mirroring
// sanitizeLeanFloor's "any doubt -> the safe default" rule (0m: this is now
// the ONE hot-path sanitizer — the force leg keys on the crossing it
// returns, plus the cached reason). No age-based staleness cutoff: a
// crossing records a fact ("a rise happened at time T"), which does not go
// stale the way a cached footprint measurement does — see the ponytail note
// on consumeCrossing for why nothing here can go unconsumed forever
// regardless. `escalation` (0f) passes through ONLY when explicitly true, so
// a plain rise-crossing keeps the EXACT pre-existing 2-key shape.
export function sanitizeCrossing(rawCrossing, now = Date.now()) {
  if (!rawCrossing || typeof rawCrossing !== 'object') return null;
  if (rawCrossing.consumed === true) return null;
  if (!(rawCrossing.band in BAND_RANK) || rawCrossing.band === 'LEAN') return null;
  const at = Number(rawCrossing.at);
  if (!Number.isFinite(at) || at > now) return null;
  return rawCrossing.escalation === true ? { band: rawCrossing.band, at, escalation: true } : { band: rawCrossing.band, at };
}

// ponytail: consumption happens at EMISSION time — the Stop hook calls this
// the instant it surfaces (ask/force) a pending crossing, not on a
// downstream "the user picked X" signal. There is no CLI surface today for
// the agent to report the
// user's choice back into state, so gating consumption on one would leave a
// crossing pending indefinitely whenever the user never invokes it. This
// mirrors the crossing's own once-per-rise design (nothing snoozes by clock
// any more, beta.12 band-collapse — the ceiling's hysteresis, not a timer, is
// the anti-flapping guard). Consequence: nothing can go unconsumed forever,
// so a TTL/re-arm-once fallback is unnecessary and not implemented here; add
// one only if emission-time consumption proves too eager in practice (e.g. a
// session killed before the Stop hook's feedback ever reached the user).
export function consumeCrossing(home, projectRoot, now = Date.now()) {
  const proj = loadState(projectRoot, home);
  if (proj.lastCrossing && typeof proj.lastCrossing === 'object') {
    proj.lastCrossing = { ...proj.lastCrossing, consumed: true, consumedAt: now };
  }
  return saveState(proj, projectRoot, home);
}
