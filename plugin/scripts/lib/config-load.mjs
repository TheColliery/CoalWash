// ponytail: 805 lines at declaration (board #55/#56, 2026-08-06; the count is
// the tripwire's own PRE-declaration reading — this comment block adds ~10
// more, so `wc -l` on the committed file reads slightly higher; re-derive
// with `wc -l` for the CURRENT size, per this rule's own "N is history, not
// a live claim") — this file is
// every settings-cascade + path-canonicalization + case-fold primitive CoalWash
// shares across both lanes (pathWithin/touchesClaudeBase/canonicalOrNull/
// volumeCaseFolds/readCleanupPeriodDays/discoverRetentionCandidateKeys); every
// one of them is a security- or correctness-load-bearing trust-boundary check
// with an extensive HISTORY of subtle, hard-won fixes (see the R2/R3/R4/board-
// ruling comments throughout) — splitting it would scatter one cohesive trust
// boundary's reasoning across files, which is exactly the shape this room's own
// "twin drift" lesson warns against. Not split.
//
// CoalWash config path resolution — the flock-canonical cascade (global
// ~/.claude/.coalwash.json overlaid by the nearest project config). Per-
// project config now lives under an agent dir (namespace campaign #69+#39,
// owner-designated 2026-08-08) — see `projectConfigPath`'s own header for
// the full read order and the LEGACY root-dotfile fallback it still honors.
// The project walk STOPS AT HOME (an upward config search that doesn't stop at
// home once escaped a HOME-overridden test sandbox into the real global config)
// and compares PHYSICAL paths on both sides (macOS /var -> /private/var symlink:
// a lexical `dir === home` never matches and the walk escapes above home).
//
// Pure + node built-ins only (fs, path, os).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseJsonc } from './jsonc.mjs';
import { CONFIG_SCHEMA, validateValue, clampedRead } from './config-schema.mjs';
import { escapeRawControls } from './receipt.mjs';
import { oneLine } from './one-line.mjs';
import { createRequire } from 'node:module';
// The one walk that finds a project root, shared with the hooks' config loader and the class-B top walk (scripts/lib/project-root.cjs,
// CommonJS, builtins only). The .cjs name is the one the room's ESM code loads: a CommonJS `.js` breaks under a `"type": "module"`
// package.json above the installed plugin, and the byte-identical `.js` beside it is the copy the room's own tests read.
const { findMarkedRoot, isInside, physical, ownedByRunner } = createRequire(import.meta.url)('./project-root.cjs');

// The ONE dir CoalWash writes to. Must agree with claudeBaseDirs() below or the dir
// the code actually writes to ends up outside the guarded set — which is exactly what
// a leading empty entry (`",X"`) used to do: `.split(',')[0]` was `''`, so this fell
// through to ~/.claude while the plural form reported only X (R3 / LOW).
export function claudeBaseDir(home = os.homedir()) {
  return claudeBaseDirs(home)[0];
}
// EVERY configured base dir, not just the first. `claudeBaseDir` returns entry[0]
// because a single write target must be unambiguous — but a SECURITY exclusion that
// covers 1 of N is incoherent: a cwd under entry[1] was still handed out as a project
// anchor and rewrote its own settings.json (blind wave R2 / TP-3). Callers deciding
// "is this path config territory?" must ask about all of them.
// ⚠️ Whether Claude Code itself honours a comma list is unverified offline; this
// code's own `.split(',')` asserts it does, so the guard matches the parse.
export function claudeBaseDirs(home = os.homedir()) {
  const c = process.env.CLAUDE_CONFIG_DIR;
  // W2-5 (task #22): a RELATIVE entry resolves against process.cwd() at READ
  // time, not set time -- if cwd happens to be the project root (an ordinary
  // hook invocation), globalConfigPath collapses onto projectConfigPath and
  // mergeSafety's whole trust boundary becomes a self-compare no-op. A shape
  // refusal belongs on the INPUT (node/runtime.md's own rule): reject a
  // non-absolute entry and fall through to the fixed default below, same as
  // an absent override.
  // LOW (re-inspect 2026-07-30): bare path.isAbsolute() is NOT enough on
  // win32 -- `/repo` and `\repo` both read isAbsolute()===true yet have NO
  // drive/UNC root (path.parse().root is just "/" or "\\", length 1), so
  // they are DRIVE-RELATIVE: path.resolve() prepends whatever the CURRENT
  // drive happens to be, the exact same "depends on transient process
  // state" instability this filter exists to remove. `path.parse(p).root`
  // length > 1 on win32 requires an actual drive letter (`C:\`) or a UNC
  // share (`\\server\share\`), either of which resolves identically no
  // matter what the current drive is. POSIX has no such distinction (its
  // one-and-only root IS the stable, fully-qualified form), so this extra
  // check is win32-only -- gating it globally would wrongly reject a
  // perfectly good `/home/user/.claude` on Linux/macOS.
  const isStableAbsolute = (p) => path.isAbsolute(p) && (process.platform !== 'win32' || path.parse(p).root.length > 1);
  const fromEnv = (c || '').split(',').map((s) => s.trim()).filter(Boolean).filter(isStableAbsolute);
  return fromEnv.length ? fromEnv : [path.join(home, '.claude')];
}

// Same-or-nested containment on PHYSICAL paths, case-folded per a real probe of the
// case behaviour of the directory it's checked against — never `process.platform`
// (node/runtime.md §4: case-insensitivity is a property of the volume, not the
// platform; macOS APFS is POSIX *and* case-insensitive by default, and a Windows
// NTFS directory can be flipped case-SENSITIVE per-directory since Windows 10 1803
// with no admin rights required). See `volumeCaseFolds` below for the probe itself,
// its documented fallback direction, and its known forgeability bound.
// Deliberate twin of explode.mjs's `isContainedIn`. THE TWIN IS NOT A COPY, and
// must never be "unified" into one — class-A is EXCLUDED from the shipped dist
// and must load standalone, so importing either engine from the other would
// break the plugin. Both engines now take their `foldOnMiss` as a REQUIRED
// per-call-site argument (CoalBoard ruling, 2026-08-01) rather than one baked-in
// default — class-A's `containment` because it genuinely carries BOTH
// containment polarities on one primitive; this file's `volumeCaseFolds`
// because a required parameter with no default is what a board found FOUR
// text-scanning fix rounds could not deliver (see `volumeCaseFolds`'s own
// header for the finding and why this file stops at "required", never adopting
// class-A's three-value 'unknown' shape — this file has no live PERMIT caller
// to need it).
//
// WHETHER "BOTH HALVES ARE CONVERTED" DEPENDS ON WHICH TREE IS READING THIS —
// name the branch, never assert it as a global fact. On `main`, once both lanes
// are merged, both engines are converted. On the `class-b` lane's OWN checkout,
// `explode.mjs` is whatever `class-a` last landed; a caretaker on this lane MUST
// re-derive the other side's state (`git show origin/class-a:...`) rather than
// trust a comment here — a prior version of this exact paragraph stated
// "BOTH HALVES ARE NOW CONVERTED" unconditionally and that was FALSE the moment
// it was read from `class-b`'s own tree, which never received class-A's commits.
// Agreement between the two is enforced by `twin-pin.test.mjs` at ASSEMBLY (a
// station-5-only gate, unrunnable meaningfully from either lane alone), never by
// a claim in this comment.
// Both arguments MUST already be canonical (a canonicalOrNull result). That used to
// be true only because every caller happened to do it — "it happens to be called
// correctly" is the same shape that produced the R4 escape, so it is now ENFORCED
// rather than assumed: a non-canonical argument fails CLOSED instead of being
// silently lexically compared. The check is free (no syscall) and idempotent on a
// real canonical path, which is always absolute and already normalized — though
// "canonical" here is a SHAPE check, not proof the argument was realpath-derived;
// see `findProjectRoot`'s `isBase` for a caller where that distinction matters.
export function isCanonicalShape(p) {
  return typeof p === 'string' && !!p && path.isAbsolute(p) && path.resolve(p) === p;
}

// Does the directory CONTAINING `dirPhys` (its parent) fold the case of its own
// entries — i.e. would a differently-cased sibling of `dirPhys` collide with it?
// Measured, not assumed: flip the case of `dirPhys`'s own basename and stat the
// flipped spelling in that same parent; if it resolves to the SAME file (device +
// inode), the parent folds. Read-only (no write, no temp file, no cleanup race) so
// the primitive stays safe to call on a path we merely have READ access to, which
// containment checks routinely do.
// BOUND: this measures the PARENT's own setting, which is right for the
// base-vs-sibling shape `pathWithin` compares — it is NOT a claim about the whole
// volume or about a child directory nested deeper than `dirPhys` itself, since
// Windows sets case-sensitivity per directory and a deeper child could disagree
// with its own parent.
//
// CACHED PER ROOT PATH, NEVER PER DEVICE. Windows 10 1803+ sets case-sensitivity
// PER-DIRECTORY — two directories on the SAME device can disagree. A device-keyed
// cache would learn from whichever directory happened to probe first and silently
// misapply that answer to every other directory sharing the drive. Caching per
// exact `dirPhys` string keeps each root's answer correctly isolated; repeat
// callers on the SAME root (the common case — `touchesClaudeBase` re-checking one
// claudeBaseDir many times) still hit the cache.
//
// ROUND 7 (F3): each entry carries the dev+ino of the folder it measured. The
// lookup re-stats the folder on every call (the outer stat above) and reuses the
// entry only while that identity is unchanged, so a link planted or a folder
// swapped after a measurement re-probes instead of replaying the old answer. A
// miss is never stored (see the miss branches of volumeCaseFolds).
const CASE_FOLD_CACHE = new Map();
// THE CLAIM THIS FUNCTION MAKES IS BOUNDED, NOT UNIVERSAL — read this before
// changing the round-trip check below. JS's Unicode case mapping and a volume's
// own on-disk case-fold table are DIFFERENT FUNCTIONS: they agree on the ordinary
// case (plain ASCII letters, and most single-codepoint accented letters), and they
// are KNOWN to disagree by at least two distinct, unrelated mechanisms —
//   EXPANSION:  `ß`.toUpperCase() === 'SS' (one codepoint becomes two)
//   SINGLETON/COMPATIBILITY REMAP: U+212A KELVIN SIGN, U+1E9E LATIN CAPITAL SHARP
//     S, U+212B ANGSTROM SIGN all case-map onto an ordinary letter under JS's
//     Unicode rules, which NTFS's per-codepoint upcase table does not honour —
//     the discriminator is the CODEPOINT, not the accent: plain `Å` (U+00C5)
//     folds correctly here, `Å` ANGSTROM (U+212B) does not.
// We do not own the OS's case table, cannot enumerate every place it disagrees
// with JS, and a third mechanism almost certainly exists — an absolute claim of
// completeness here is UNFALSIFIABLE in the wrong direction: it can only ever be
// proven wrong by the next codepoint, never proven right. So this function makes
// no such claim. What IS true, and checked below rather than assumed: a character
// whose flip does not round-trip back to itself through its own opposite is
// refused (treated as a probe MISS) rather than guessed at.
function flipCase(s) {
  let out = '';
  let sawCaseChar = false;
  for (const ch of s) {
    const up = ch.toUpperCase();
    const down = ch.toLowerCase();
    if (up === down) { out += ch; continue; } // no case to flip (digit, symbol, many scripts)
    // ROUND-TRIP CHECK, per character, not per whole string: `ch` must return to
    // itself by going through its OWN opposite. This is what actually catches
    // BOTH known mechanisms with one condition — an expansion changes what comes
    // back (`ß`.toLowerCase().toUpperCase() → 'SS'.toLowerCase() → 'ss' ≠ 'ß'),
    // and a singleton remap does too (KELVIN SIGN's lowercase is ordinary 'k',
    // whose uppercase is ordinary 'K', which is not the Kelvin sign) — verified
    // against the room's own ordinary-name regression set (`plain`, `Mixed123`,
    // `dot.name-x_y`, `.claude`, `ALLCAPS`) before shipping: none of them miss.
    if (!(ch === up ? down.toUpperCase() === ch : up.toLowerCase() === ch)) return null;
    sawCaseChar = true;
    out += ch === up ? down : up;
  }
  return sawCaseChar ? out : null;
}
// THERE ARE TWO STATS IN THIS FUNCTION AND THEY FAIL IN OPPOSITE DIRECTIONS.
// Do not collapse them into one clause — an earlier version of this comment said
// "or the stat itself fails" without saying WHICH, and that single word cost the
// org a day: it was read as covering both, repeated to several agents, and landed
// in a pushed commit message as the stated mechanism for a revert (see the
// CHANGELOG entry for this landing).
//
//   OUTER stat — `statSync(dirPhys)`, the directory being probed. A failure here
//   means the probe could not even establish its own reference identity, so
//   nothing can be compared: that IS a MISS, and it falls back to FOLDING.
//
//   INNER stat — `statSync(parent/flipped)`, the flipped spelling. A failure here
//   is NOT a miss, it is the probe SUCCEEDING: the flipped spelling does not
//   resolve, therefore the directory does not fold, therefore `folds = false`,
//   which is the CORRECT answer and the opposite of the fallback. This is the
//   ordinary result on any case-sensitive volume (ext4, an fsutil-enabled NTFS
//   directory) for an ordinary basename.
//
// A probe MISS is therefore exactly three things: no case-bearing character in the
// basename to flip, `flipCase` refusing an unstable character per its own bounded
// comment, or `dirPhys` being a filesystem root with no parent — plus the OUTER
// stat failure above. Every one of them falls back to the CALLER's declared
// `foldOnMiss`, never a real exact-match measurement — "the folding answer" only
// because every caller today happens to declare REFUSE (`true`); a future PERMIT
// caller declaring `false` would get the opposite fallback on the identical miss.
//
// A MISS ANSWERING `foldOnMiss` IS A KNOWN, NAMED WRONG ANSWER IN ONE DIRECTION —
// say so plainly, not just "safe": on a directory that is genuinely case-SENSITIVE,
// the true answer is `folds:false`; a REFUSE caller passing `true` gets `folds:true`
// on a miss, which is WRONG but the correct TRADE for what today's two callers of
// `pathWithin` need — `touchesClaudeBase` is a real trust boundary (REFUSE-polarity:
// folding MORE only ever REFUSES more, fail closed) and `findProjectRoot`'s `isBase`
// is declared non-security (state hygiene only, see its own comment). Folding LESS
// on a directory that actually folds would MISS a same-file match and fail OPEN,
// which is the direction that matters for a REFUSE caller. A PERMIT-polarity caller
// would pass `false` and needs the OPPOSITE trade, and must also read the
// forgeability note below before relying on it — passing the opposite boolean does
// not by itself close that gap.
//
// FORGEABILITY, BOUNDED THE SAME WAY: a junction/hardlink planted by anyone who can
// write to `dirPhys`'s PARENT (no admin needed) can make the flipped spelling
// resolve to the same file, pushing the probe toward `folds:true` even on a
// genuinely case-sensitive directory — `touchesClaudeBase`'s REFUSE-polarity stays
// safe either way (forcing `folds:true` only refuses more). Forcing the OPPOSITE
// (`folds:false` on a directory that truly folds) via a plant is not possible
// through THIS mechanism, because a junction can only make a stat that would
// otherwise fail SUCCEED, never the reverse — but that is a claim about junctions,
// not a claim that `folds:false` can never arise wrongly by any means: the
// JS-vs-OS case-mapping mismatch this file already bounds above (`flipCase`'s own
// comment) is a SEPARATE, non-forgery route to exactly that wrong answer, which is
// why it is routed to MISS instead of trusted. A future PERMIT-polarity caller
// (passing `false`) inherits both exposures and must treat the probe as untrusted
// input, not merely pass the opposite boolean — and that caller is not hypothetical
// in general: explode.mjs's `isContainedIn` documents ITSELF as "PERMIT-POLARITY
// ONLY" with a LIVE consumer (the snapshot-ref store-boundary check) that requires
// containment to be TRUE before proceeding. That twin is capability-probed too
// (`ebc8f60`) and takes the miss direction as its OWN required argument, answering
// 'unknown' — refusing at BOTH polarities — when its caller supplies none. So the
// exposure described above is bounded to THIS function's own REFUSE-polarity
// callers; it is NOT a property the pair shares, and a future PERMIT caller HERE
// would still need the forgeability treatment on top of passing `false`, not merely
// the flipped boolean by itself.
// `foldOnMiss` IS REQUIRED AND HAS NO DEFAULT — CoalBoard ruling 2026-08-01
// (`CW-POLARITY-REACH-BOARD-2026-08-01.md`), replacing `DEMAND-2/polarity-reach`
// (config-load.test.mjs, four fix rounds in one day, deleted in the same commit as
// this change). That guard scanned SOURCE TEXT for readers of this function and
// pinned an allowlist of who was safe to call it with the old implicit default —
// a scan is a DETECTED property, defeatable by any shape it did not enumerate
// (a namespace import, a second import line, a dynamic import, a re-export hop, a
// CJS `require`, a polarity-preserving rewrite that keeps the same call COUNT).
// Four of those were proven to defeat it, blind, in one board round. A REQUIRED
// parameter with no default makes reach STRUCTURAL instead of detected: every
// caller, however it obtained this function reference, must supply a real
// boolean at the call site or the language itself refuses to answer — verified
// below by throwing, never by returning a plausible-looking value a careless
// caller's `? :` could silently misread. EXACTLY class-A's own shape
// (`explode.mjs`'s `volumeCaseFolds(anchorPhys, foldOnMiss)` / `containment`),
// adapted to this file's return type: class-A's `containment` returns a
// three-value STRING ('inside'/'outside'/'unknown') because it has genuine
// live callers of BOTH polarities that must each interpret an unknown answer
// correctly. This file has a PERMIT caller too (`pathWithin`'s, listed below with its
// side), but the polarity is the caller's argument, and a missing or non-boolean one
// THROWS (checked in volumeCaseFolds), so there is no "unknown" to fall back to.
// A boolean silently coerced through truthy/falsy `? :` cannot represent
// "unknown" the way a compared string can, so this file THROWS instead of
// inventing a three-state contract nothing here needs — least mechanism for
// the polarities this file has, not a copy of class-A's three-state contract for its own sake.
//
// THE CALL SITES of volumeCaseFolds, re-derived by grep (`grep -n "volumeCaseFolds(" scripts/lib/*.mjs`,
// the shipped files; round 7, the NIT on `## 997`). Six sit outside this file, each with its argument:
//   class-b.mjs:252     containedIn's root probe        `false`  PERMIT
//   class-b.mjs:567     the seen-set compare            `true`   REFUSE
//   anchor-diff.mjs:65  the same-file check for a restore candidate  `false`  PERMIT
//   parcel.mjs:169      the adapter-spelling twin lookup             `false`  PERMIT
//   apply.mjs:1184      the shared-target compare       `true`   REFUSE
//   apply.mjs:1352      samePathForKeep (a MATCH binds and excludes, so folding more only refuses more)  `true`  REFUSE
// The seventh is `pathWithin`'s `norm`, below: its polarity is the caller's `foldOnMiss`.
// `isBase`'s REFUSE is not because folding more narrows its own root selection: `isBase(dir)=true` skips
// `dir`'s marker check and keeps climbing, which can select a WIDER root. The safety is `applyPlan`'s
// `touchesClaudeBase` refusing any anchor that touches config territory, at the actual trust boundary.
// `pathWithin` IS threaded the same polarity (round 7, F3): its `foldOnMiss`
// argument defaults to false (PERMIT), and each caller states its side. A REFUSE
// caller (`touchesClaudeBase`, `isBase`) passes true; a PERMIT caller
// (`repoEntryVerdict`, `repoReadOutcome`, `repoDirRefusal`) passes false, so a
// probe miss never folds a child into a base it does not literally match.
export function volumeCaseFolds(dirPhys, foldOnMiss) {
  if (typeof foldOnMiss !== 'boolean') {
    throw new TypeError(`volumeCaseFolds: foldOnMiss is REQUIRED, no default — every caller must declare its polarity explicitly (REFUSE callers pass true; a future PERMIT caller must pass false and read the forgeability note above first). Got ${JSON.stringify(foldOnMiss)}.`);
  }
  let st;
  try { st = fs.statSync(dirPhys, { bigint: true }); } catch { return foldOnMiss; } // OUTER stat: a real probe MISS -> the caller's own declared direction. NEVER cached (see below) — a transient stat failure must not freeze a wrong answer for the process lifetime.
  // IDENTITY-KEYED CACHE (round 7, F3): an entry is reused only while the folder
  // the OUTER stat just measured is still the SAME file (dev+ino). A folder swapped
  // for another, or a poisoned answer from before a link was removed, re-probes.
  const cached = CASE_FOLD_CACHE.get(dirPhys);
  if (cached && cached.dev === st.dev && cached.ino === st.ino) return cached.folds;
  const parent = path.dirname(dirPhys);
  const flipped = parent === dirPhys ? null : flipCase(path.basename(dirPhys));
  // MISS (root, or no case-bearing char) -> the caller's declared direction,
  // returned DIRECTLY, bypassing the cache below on purpose. This branch's
  // answer now IS `foldOnMiss` itself — a value that can differ PER CALLER for
  // the identical `dirPhys` (the whole point of making it a required argument).
  // The cache is keyed on `dirPhys` and reused only while its dev+ino still match; caching a miss answer would let
  // whichever caller happened to probe this path FIRST silently overwrite every
  // later caller's own declared polarity for the same path — a cross-caller
  // leak through the cache that would defeat the required parameter as
  // thoroughly as the implicit default it replaces. A genuinely MEASURED answer
  // below has no such dependency (the volume's real case-sensitivity does not
  // depend on who is asking) and is cached exactly as before. Matches class-A's
  // own `volumeCaseFolds`, which does not cache either of its miss branches for
  // the identical reason.
  if (flipped === null) return foldOnMiss;
  let folds;
  try {
    // lstat, never stat (round 7, F3): a stat follows a link, so a link planted at
    // the flipped name would answer as the held folder and a case-sensitive folder
    // would read as folding. A link at the flipped name is a DIFFERENT entry from the
    // folder, so it measures case-SENSITIVE; the dev+ino compare then says so on its own.
    const flippedLst = fs.lstatSync(path.join(parent, flipped), { bigint: true });
    folds = !flippedLst.isSymbolicLink() && flippedLst.dev === st.dev && flippedLst.ino === st.ino;
  } catch {
    folds = false; // INNER stat: NOT a miss — the probe SUCCEEDED. The flipped spelling does not resolve, so the directory is genuinely case-SENSITIVE. Opposite direction to the outer catch above, deliberately.
  }
  CASE_FOLD_CACHE.set(dirPhys, { folds, dev: st.dev, ino: st.ino });
  return folds;
}
// `foldOnMiss` is REQUIRED-by-convention with a PERMIT default (false): an
// omitted argument permits, and REFUSE callers pass true explicitly. See
// volumeCaseFolds's header for the polarity each caller takes.
export function pathWithin(childPhys, basePhys, foldOnMiss = false) {
  if (!childPhys || !basePhys) return false; // fail-closed
  if (!isCanonicalShape(childPhys) || !isCanonicalShape(basePhys)) return false; // fail-closed: caller must canonicalize
  const norm = (s) => (volumeCaseFolds(basePhys, foldOnMiss) ? s.toLowerCase() : s);
  const c = norm(childPhys);
  const b = norm(basePhys);
  return c === b || c.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}
// Is `p` inside ANY configured base dir, or does it CONTAIN one? Either direction
// means the path straddles config territory. Physical on both sides, fail-closed.
// A path we cannot canonicalize counts as TOUCHING — the answer a security caller
// needs is "may I trust this anchor?", and "I could not resolve it" is not a yes.
// (Returning false here would turn every refused shape back into a fail-open.)
export function touchesClaudeBase(p, home = os.homedir()) {
  const target = canonicalOrNull(p);
  if (!target) return true; // unresolvable ANCHOR: refuse
  return claudeBaseDirs(home).some((b) => {
    const base = canonicalOrNull(b);
    if (base) return pathWithin(target, base, true) || pathWithin(base, target, true); // REFUSE side, both directions
    // A TWO-SIDED CONTAINMENT COMPARE HAS TWO ATTACK INPUTS. Hardening the subject
    // while letting "the reference didn't resolve" be a free pass is the same
    // false-completeness shape one axis over — and it was exploitable: a
    // CLAUDE_CONFIG_DIR spelled UNC or `\\?\` made this return false for EVERY
    // anchor, turning the whole guard into a no-op (settings.json took a
    // SessionStart command hook; a cached plugin conductor.js was rewritten).
    // So split the two meanings that were conflated:
    //   ABSENT        -> not a constraint. Nothing to contain, no settings.json to
    //                    protect; refusing would lock out every anchor on a fresh
    //                    install that has no ~/.claude yet.
    //   PRESENT but unresolvable -> REFUSE. It is real config territory wearing a
    //                    spelling we cannot compare against, i.e. exactly the case
    //                    the guard exists for.
    return pathExists(b);
  });
}
export function globalConfigPath(home = os.homedir()) {
  return path.join(claudeBaseDir(home), '.coalwash.json');
}

// THE canonicalization primitive. Every containment/security decision in the
// engine resolves through this one function, so a path-form the OS treats as an
// alias cannot make one guard disagree with another.
//
// WHY `.native` AND WHY SHAPE-REFUSAL (all measured on win32, 8.3 creation ENABLED
// = the Windows per-volume default; blind wave R3):
//   fs.realpathSync('…\CW-HOM~1\CLAUDE~1')  -> returns the 8.3 form UNEXPANDED
//   fs.realpathSync.native(same)            -> expands to the long form
//   fs.realpathSync('\\?\C:\…')             -> THROWS EISDIR (the old code then
//                                              fail-OPENed to path.resolve)
//   both variants on '\\localhost\C$\…'     -> leave the UNC form UNCOLLAPSED
// So a short-name or UNC spelling of the SAME directory compared unequal to its
// long/local spelling and walked straight through every containment guard: a
// short-name cwd rewrote settings.json and a plugin conductor.js, a UNC cwd
// rewrote settings.json, and the older home-swallow guard fell to the same trick
// (~/.ssh/authorized_keys gained a key). One primitive, one fix, every guard.
//
// FAIL CLOSED, never lexical: a form we cannot canonicalize returns null and the
// CALLER refuses. The previous `catch { return path.resolve(p) }` was the fail-open
// that made an unresolvable shape look like a clean path.
// A SHAPE-REFUSAL BELONGS ON THE INPUT, WHERE THE AMBIGUITY LIVES — never on the
// canonicalizer's OUTPUT, where canonicalization has already resolved it away.
// The previous revision tested an 8.3 pattern against `out` and had it exactly
// backwards (measured): a REAL alias `…\A-DIRE~1` is EXPANDED by native, so the
// branch never fired on one; while `…\PROGRA~1` and `…\backup~1` — real
// directories whose LEGAL long names merely look 8.3-ish — come back unchanged and
// were REFUSED. Pure false positive, and an expensive one: it made a project at
// `…\work\backup~1\myproject` unwashable and silently switched off the writeguard
// airbag for `notes~1.md`. There is no residual 8.3 ambiguity to refuse: if the
// path exists, native resolves the alias; if it does not, native throws and we
// return null. So the check is GONE rather than moved.
const WIN_UNC_OR_DEVICE_RE = /^[\\/]{2}/; // \\server\share AND \\?\ / \\.\ device paths
export function canonicalOrNull(p) {
  if (typeof p !== 'string' || !p) return null;
  // INPUT-side shape refusal: `\\?\` switches OFF Windows path normalization, and a
  // UNC spelling of a local dir can never be compared against a drive-letter root.
  if (process.platform === 'win32' && WIN_UNC_OR_DEVICE_RE.test(p)) return null;
  let out;
  try { out = fs.realpathSync.native(p); } catch { return null; }
  // OUTPUT-side, and this one is NOT a duplicate of the input check: a mapped
  // network drive (`Z:\…`) has an ordinary input shape but native RESOLVES it to a
  // UNC form, which is again incomparable with a drive-letter root.
  if (process.platform === 'win32' && WIN_UNC_OR_DEVICE_RE.test(out)) return null;
  return out;
}

// Does the path exist at all (without following the final link)? Used to tell
// "absent" apart from "present but unresolvable" — a distinction two guards below
// depend on, and conflating them is how a fail-closed check becomes a free pass.
export function pathExists(p) {
  try { fs.lstatSync(p); return true; } catch { return false; }
}

// LENIENT variant — NON-SECURITY USE ONLY (the findProjectRoot marker walk, which
// must keep walking over dirs that do not exist). Falls back to a lexical resolve.
// Anything making a trust decision MUST use canonicalOrNull and refuse on null.
export function physicalDir(p) {
  return canonicalOrNull(p) ?? path.resolve(p);
}

// CWK-137 -- BOUNDED READS OF REPO-DERIVED PATHS. The rules are house law (main-
// ruled), mirrored from CoalMine v3.20.2 (`scripts/lib/repo-fs.mjs`): same NAMES,
// same CONSTANTS. They live HERE and not in a module of their own because every
// primitive they need (canonicalOrNull, pathWithin) lives here, and this file is
// the one every other lib module already imports -- a separate module importing
// this one while this one imported it back would be an import cycle.
//
// A cloned repository is untrusted input: a path that comes out of it can be a
// symlink, a junction, a FIFO or a device. A plain readFileSync trusts all of it --
// a FIFO with no writer hangs the hook, `/dev/zero` or a multi-GB file an @import
// names allocates without bound, an escaping link reads outside the project.
//   READ -- lstat; a regular file proceeds; a symlink proceeds only when its target
//           is a regular file and, with a `root`, its canonical path lies inside the
//           root's canonical path (canonicalOrNull + pathWithin, the room's one
//           containment primitive); anything else (FIFO, device, socket, directory,
//           an escaping or dangling link) is refused BEFORE open. Then open with
//           O_NONBLOCK where the platform has it, fstat the fd, and re-check regular +
//           size ON THE FD. Over the bound = SKIPPED, never truncated-and-parsed.
//   `root = null` = no containment, for the user's OWN files (the global config, a
//   path discovery already contained against home): the kind gate and the bound
//   still apply.
//
// Bounds, measured on this box 2026-09-24 (scratchpad/r8/measure.mjs over every repo
// under source/repos plus ~/.claude, 52,104 files): the largest real config is 9,308 B
// (the shipped, fully commented template), keeps.json 47,380 B, a governance/memory
// markdown 338,159 B, and this room's own MEMORY.md peaked at 776,264 B before its cap
// pass (2026-09-09). Headroom: ~112x for config, ~5x over the worst memory file this
// room has ever produced. A bound a real file crosses silently skips that file, so
// the doc bound errs wide.
export const MAX_CONFIG_BYTES = 1024 * 1024;
export const MAX_DOC_BYTES = 4 * 1024 * 1024;

// O_NONBLOCK makes open() return at once on a FIFO swapped in after the lstat (the
// path-vs-fd gap); fstat then rejects it. Windows has no O_NONBLOCK (and a repo cannot
// plant a FIFO there), so it degrades to a plain read-only open.
export const REPO_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);

// { kind: 'file' | 'dir' } or { why, code? }, decided WITHOUT opening the path.
// `why` names the refusal so a caller that REPORTS it can say which one it was:
// absent · not-regular (FIFO/device/socket) · outside-root · root-unresolvable ·
// dangling · unreadable.
function repoEntryVerdict(p, root) {
  let lst;
  try { lst = fs.lstatSync(p); } catch (e) {
    const code = e && e.code;
    return { why: code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unreadable', code };
  }
  if (!lst.isSymbolicLink() && !lst.isFile() && !lst.isDirectory()) return { why: 'not-regular' };
  if (root != null) {
    const rootPhys = canonicalOrNull(root);
    const pPhys = canonicalOrNull(p);
    if (!pPhys) return { why: lst.isSymbolicLink() ? 'dangling' : 'unreadable' };
    if (!rootPhys) return { why: 'root-unresolvable' }; // the ROOT could not be canonicalized (UNC, a device path, a mapped drive): not the path's fault
    if (!pathWithin(pPhys, rootPhys, false)) return { why: 'outside-root' }; // PERMIT side
  }
  let st = lst;
  if (lst.isSymbolicLink()) {
    try { st = fs.statSync(p); } catch (e) { return { why: 'dangling', code: e && e.code }; }
  }
  if (st.isFile()) return { kind: 'file' };
  if (st.isDirectory()) return { kind: 'dir' };
  return { why: 'not-regular' };
}

// 'file' | 'dir' | null (CoalMine's name and shape).
export function repoEntryKind(p, root) {
  return repoEntryVerdict(p, root).kind || null;
}

// The bounded read with its REASON: { buf } or { why, code?, size? }, where `why` adds
// `directory` and `over-bound` to repoEntryVerdict's set. `prefixOnly` reads the first
// maxBytes of a larger file instead of refusing it -- only for a caller that wants a
// sample, never for one that parses the whole.
export function repoReadOutcome(file, root, maxBytes, prefixOnly = false) {
  const v = repoEntryVerdict(file, root);
  if (!v.kind) return v;
  if (v.kind === 'dir') return { why: 'directory' };
  let fd;
  let hs = null; // the handle's bigint stat, when taken: its dev+ino name the entry this read came from
  try {
    fd = fs.openSync(file, REPO_READ_FLAGS);
    if (root != null) {
      // The path was judged before the open, and the open can be overtaken: prove the handle is the entry the path names NOW,
      // inside the root and the same inode.
      // T-29nj-1-CW: the identity is the lstat of the ONE realpath the containment check just resolved (pPhys), never a second
      // resolution of the name: a name moved outside for the open, back for that realpath and outside again for a second stat of
      // the name passed both checks. Unless pPhys is a plain regular file the read is refused (a link there means the name moved
      // after the realpath). On a volume that reports no inode id (ino 0 on either side) dev, size and mtime stand in for it
      // (E1 t401 #3: dev too, so a file on another volume never passes): two different files on the same volume with the same size
      // and mtime then pass, the named limit of that fallback. Any throw refuses (`changed`).
      const rootPhys = canonicalOrNull(root);
      const pPhys = canonicalOrNull(file);
      if (!rootPhys || !pPhys || !pathWithin(pPhys, rootPhys, false)) return { why: 'changed' }; // PERMIT side
      hs = fs.fstatSync(fd, { bigint: true });
      let ps;
      try { ps = fs.lstatSync(pPhys, { bigint: true }); } catch { return { why: 'changed' }; }
      if (ps.isSymbolicLink() || !ps.isFile()) return { why: 'changed' };
      const same = hs.ino === 0n || ps.ino === 0n
        ? hs.dev === ps.dev && hs.size === ps.size && hs.mtimeMs === ps.mtimeMs
        : hs.dev === ps.dev && hs.ino === ps.ino;
      if (!same) return { why: 'changed' };
    }
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { why: st.isDirectory() ? 'directory' : 'not-regular' };
    if (st.size > maxBytes && !prefixOnly) return { why: 'over-bound', size: st.size };
    const want = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const n = fs.readSync(fd, buf, got, want - got, got);
      if (n === 0) break;
      got += n;
    }
    // T76-1: the handle's own mtime rides with the bytes, so a caller that dates what it read never stats the name a second time.
    // T76-2: the entry's identity rides with the bytes (dev+ino as strings, so a caller may serialize it; size and mtime for a volume
    // that reports no stable id), so a caller that later acts on the NAME can first check the name still holds what it read.
    const ids = hs || fs.fstatSync(fd, { bigint: true });
    return { buf: got === want ? buf : buf.subarray(0, got), mtimeMs: st.mtimeMs, ident: { dev: String(ids.dev), ino: String(ids.ino), size: st.size, mtimeMs: st.mtimeMs } };
  } catch (e) {
    const code = e && e.code;
    return { why: code === 'EISDIR' ? 'directory' : 'unreadable', code };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

// The same read, as raw bytes or null (CoalMine's name and shape) -- for a caller that
// hashes or compares bytes (a utf8 round trip changes the digest of non-UTF-8 input).
export function readRepoBytesBounded(file, root, maxBytes, prefixOnly = false) {
  return repoReadOutcome(file, root, maxBytes, prefixOnly).buf || null;
}

// The file's text, or null (absent, refused, over the bound, unreadable).
export function readRepoFileBounded(file, root, maxBytes, prefixOnly = false) {
  const buf = readRepoBytesBounded(file, root, maxBytes, prefixOnly);
  return buf === null ? null : buf.toString('utf8');
}

// Project-root markers, in the order a project actually declares itself.
// `CLAUDE.md` = the GOVERNANCE root — the same up-tree governance walk
// discoverClassB §2 already performs, added here because it was the missing
// third marker: a project that declares itself by governance and NOT by git
// (this series' own umbrella: CLAUDE.md/AGENTS.md/MEMORY.md, no `.git`) matched
// nothing, so the walk ran to home and fell back to the RAW startDir — a
// DIFFERENT "project root" for every SUBDIR. Field damage (2026-07-25): a
// session resumed from a subdir minted a spurious `~/.claude/projects/<slug>/`
// per subdir (the rc.3 OS-scatter class, new form) and split ONE project's BMI
// floor/crossings across those slugs.
//   `AGENTS.md` is deliberately NOT a marker: Codex reads a CHAIN of per-DIRECTORY
//   AGENTS.md files, so treating one as a root would re-create the very
//   per-subdir scatter this fixes.
// Adding a marker can only make the walk stop LOWER — a NARROWER, fail-closed
// containment anchor for apply.mjs — except in exactly the no-marker fallback
// above, where the governance root IS the correct answer.
// The three per-agent-dir shapes were added by the namespace campaign
// (#69+#39, owner-designated 2026-08-08) alongside the LEGACY dotfile: a
// project configured ONLY through the new shape (no `.git`, no `CLAUDE.md`,
// and — since it migrated — no root `.coalwash.json` either) would otherwise
// match NOTHING and fall through to the raw `startDir` fallback, the exact
// per-subdir scatter class this file's own history already names above. Same
// additive-only invariant: each new entry can only make the walk stop LOWER.
//
// UMB-133: `.claude/.coalwash.json` (the second, nested legacy shape --
// CoalTipple's and CoalBoard's) is DELIBERATELY NOT added here, and this is a
// reasoned exclusion, not an oversight. Every existing entry's relative shape
// is unique to a PROJECT marker; this one is not: `claudeBaseDir(home) +
// '.coalwash.json'` is `globalConfigPath`'s own path, so
// `path.join(dir, '.claude', '.coalwash.json')` is BYTE-IDENTICAL to the
// user's GLOBAL config file whenever `dir === home`. Measured on this box:
// this machine's real `~/.claude/.coalwash.json` (a genuine GLOBAL
// `scanEverything` setting) made the walk match at `dir === home` -- before
// the `dir === homeAbs` fallback check even runs, since the marker test sits
// first in the loop body -- misidentifying the user's HOME directory as a
// CoalWash project root, purely because a global config exists. `isBase()`
// exists precisely to keep `~/.claude` itself out of marker contention; this
// entry would have re-opened the identical global/project conflation one
// level up, for every user who has ever set a global option -- a FAR more
// common false-positive than the narrow subdir-scatter case it would close.
// The bare root legacy (`.coalwash.json`, above) has no such collision --
// `globalConfigPath` never resolves to `<dir>/.coalwash.json` for any `dir`
// other than `claudeBaseDir(home)` itself, which is a DIFFERENT relative
// shape (`.claude/.coalwash.json`, not the bare root one). The scatter class
// this entry would have closed is real but narrow (a project configured ONLY
// via `.claude/.coalwash.json`, no `.git`, no `CLAUDE.md`, no root legacy)
// and stays open -- `projectConfigCandidates` still HONOURS the file once a
// caller's `cwd` already resolves to the right root by other means; only the
// ROOT-DISCOVERY shortcut is declined.
export const ROOT_MARKERS = [
  '.git', '.coalwash.json', 'CLAUDE.md',
  '.claude/coal/coalwash.json', '.agents/coal/coalwash.json', '.gemini/coal/coalwash.json',
];

// Walk up from startDir looking for a project-root marker. Inside `home` the walk stops at home and falls back to startDir.
// From outside `home` only a `.git` the runner owns counts, and only above the start folder (findMarkedRoot, project-root.cjs); a
// `.git` in the start folder counts whoever owns it. Every other marker (CLAUDE.md, the config files) does not count outside `home`.
//
// CONFIG-DIR AWARENESS HERE IS STATE HYGIENE. THE SECURITY DECISION IS NOT HERE.
// `~/.claude/CLAUDE.md` (the user's global instruction file) matches the CLAUDE.md
// marker, so without this skip a cwd under the config dir would resolve its project
// root to the config dir and CoalWash would keep per-project STATE for a directory
// that is not a project. Skipping the marker there keeps that state sane.
//
// It is NOT a security boundary, and an earlier revision of this comment WRONGLY
// claimed "the base dir is therefore NEVER a project root … walks out to the
// fail-closed startDir fallback". Running proved otherwise (blind wave R2): the two
// `return startDir` exits below hand back the RAW cwd untested, so a cwd AT the
// config dir still yields it as the anchor; and a case-variant CLAUDE_CONFIG_DIR
// slipped past the compare entirely. Both reached applyPlan and mutated a victim.
// A wrong claim in a security comment is worse than an undocumented residual — the
// next reviewer stops looking.
//
// WHAT ACTUALLY HOLDS: `applyPlan` refuses ANY anchor that touches a configured base
// dir, in either direction, case-folded, across every CLAUDE_CONFIG_DIR entry
// (`touchesClaudeBase`). That is one check at the TRUST BOUNDARY, in the opposite
// nature to this resolver — stacking more conditions in here is what R2 walked past
// twice. Do not re-add a security claim to this function.
// opts.rootMarkers (29g fire 417): the marker set this walk looks for. Absent, it is ROOT_MARKERS, the walk it was. Caller-supplied constants.
export function findProjectRoot(startDir = process.cwd(), home = os.homedir(), opts = {}) {
  const markers = Array.isArray(opts.rootMarkers) && opts.rootMarkers.length ? opts.rootMarkers : ROOT_MARKERS;
  const bases = claudeBaseDirs(home).map(physicalDir);
  // "same dir, case-folded" is now TWO rules, not one: `norm` in `pathWithin`
  // keys the fold decision on its OWN `basePhys` argument, so `pathWithin(d, b)`
  // and `pathWithin(b, d)` may each fold differently, since the two calls hand
  // different anchors (b, then d) to the probe — impossible before this fix, when
  // one platform-wide rule governed both calls.
  // NOT bounded to a future edge case — `d` and `b` are NOT always `.native`-derived
  // today. `physicalDir` (both are built from it, directly or via `path.dirname`)
  // falls back to a bare lexical `path.resolve` whenever the path does not exist yet
  // — the ordinary case on a fresh install with no `~/.claude` yet (this file's own
  // `touchesClaudeBase` comment names exactly that scenario). `isCanonicalShape`
  // passes a lexical resolve too (it checks SHAPE — absolute and idempotent under
  // `path.resolve` — never that it was realpath-derived), so `pathWithin` proceeds
  // rather than refusing. State hygiene either way, not a security check — but a
  // future edit that starts trusting this comment's canonicalization claim inherits
  // a wrong assumption, so it is corrected rather than merely narrowed.
  const isBase = (d) => bases.some((b) => pathWithin(d, b, true) && pathWithin(b, d, true)); // REFUSE side
  // Inside home the room's markers decide (never a base dir); outside home only a .git decides, and above the start folder only one
  // the runner owns (findMarkedRoot). Nothing marked: the start folder itself, as before.
  const hasMarker = (dir) => !isBase(dir) && markers.some((m) => fs.existsSync(path.join(dir, m)));
  // A Claude config folder is never the project, however the start is spelled or wherever it sits below the folder. Only the session's
  // real start counts a .git in its own folder (findMarkedRoot's start rule); every folder above it counts a .git only when the runner
  // owns both the folder and the .git, so a foreign account's .git above the start never becomes the project from any start.
  const first = physicalDir(startDir);
  const homeAbs = physical(home);
  const marks = (d) => (isInside(d, homeAbs)
    ? hasMarker(d)
    : fs.existsSync(path.join(d, '.git')) && (d === first || ownedByRunner(d, path.join(d, '.git'))));
  for (let dir = first; ; ) {
    if (marks(dir) && !isBase(dir)) return dir;
    if (dir === homeAbs) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Nothing counts. A start that is a config folder answers the folder above it, unless that folder holds a .git the runner cannot
  // confirm as its own: then the start itself answers, so the walk never roots in a folder whose .git is not yours (order 1332, row 6).
  if (!isBase(first)) return first;
  const above = path.dirname(first);
  const aboveGit = path.join(above, '.git');
  return !fs.existsSync(aboveGit) || ownedByRunner(above, aboveGit) ? above : first;
}
// 29g fire 417, fix 1: the AG project root is the REPOSITORY root (the nearest ancestor holding .git). The AG rule files are discovery
// targets only, never root markers: a subfolder AGENTS.md must not become the project. With no .git above the cwd, the root is what the
// Claude Code walk gives for that cwd (the CC route is unchanged).
export function findAgProjectRoot(startDir = process.cwd(), home = os.homedir()) {
  const gitRoot = findProjectRoot(startDir, home, { rootMarkers: ['.git'] });
  if (fs.existsSync(path.join(gitRoot, '.git'))) return gitRoot;
  return findProjectRoot(startDir, home);
}
// The project root for a platform: the AG route resolves to the repository root; any other platform (or none) is the Claude Code walk.
export function projectRootFor(startDir = process.cwd(), home = os.homedir(), { platform } = {}) {
  return platform === 'antigravity' ? findAgProjectRoot(startDir, home) : findProjectRoot(startDir, home);
}
// The NOT READ notice (SessionStart only, outside home only): when the walk before this one, which counted a config file above the
// start folder with no owner check, picks a folder the walk now does not, say so once, in one line. Nothing when that walk picks no
// folder, and nothing inside home, where the two walks agree.
export function movedRootNotice({ cwd = process.cwd(), home = os.homedir() } = {}) {
  const homeAbs = physical(home);
  if (isInside(physical(cwd), homeAbs)) return null;
  const bases = claudeBaseDirs(home).map(physicalDir);
  const isBase = (d) => bases.some((b) => pathWithin(d, b, true) && pathWithin(b, d, true));
  const hasMarker = (dir) => !isBase(dir) && ROOT_MARKERS.some((m) => fs.existsSync(path.join(dir, m)));
  const old = findMarkedRoot(cwd, home, hasMarker, true);
  if (!old || isBase(old)) return null; // a config folder is never a project: nothing to say about moving from one
  const now = findProjectRoot(cwd, home);
  if (physical(old) === physical(now)) return null;
  const oneLineNotice = (s) => oneLine(s, Infinity); // the shared escape (one-line.mjs): never cut, a notice names the whole folder
  if (fs.existsSync(path.join(old, '.git'))) {
    return oneLineNotice(`[CoalWash] NOT READ: ${old} has a .git but could not be confirmed as yours, so no config or state is read from it; the project folder is now ${now}. If ${old} is your project, start the session in it.`);
  }
  const outside = path.dirname(homeAbs) === homeAbs
    ? `${old} is not counted as inside your home folder, which is the top folder of the disk`
    : `${old} is outside your home folder`;
  return oneLineNotice(`[CoalWash] NOT READ: ${outside}, so a config file there no longer marks the project; the project folder is now ${now}. If ${old} is your project, run git init in it and start the session there: its config and state then count again. Otherwise put the config at ${path.join(now, '.claude', 'coal', 'coalwash.json')}.`);
}
// Namespace campaign (#69+#39, owner-designated 2026-08-08). Per-project
// config lives under an agent dir, never bare at the project root any more.
// THE READ ORDER IS A RAIL — identical wording in every room's readCfg
// comment and README Configure section, one flock:
//   1. <project>/.<the running agent's OWN dir>/coal/<skill>.json — the dir
//      of the agent actually executing. CoalWash activates ONLY through
//      Claude Code's own hook system (`hooks/hooks.json`); it has no other
//      running-agent identity to branch on, so for THIS room "own dir" is
//      always `.claude` and collapses onto the first entry of step 2 below
//      rather than needing a separate check.
//   2. Other known agent dirs, fixed order: `.claude` -> `.agents` ->
//      `.gemini` (first FOUND wins).
//   3. LEGACY: <project>/.<skill-dotfile>.json at the project root (today's
//      shape) — read normally, no breakage for an existing user.
// WRITE target = where the config was found; absent everywhere, the running
// agent's own dir. Hooks never perform this move on a READ (Phoenix #5, no
// side effects).
//
// ⚠️ CORRECTED 2026-09-10 (CWK-023). This block used to end "CoalWash has NO
// project-config WRITER anywhere in this codebase (no configure.mjs ...) — so
// 'move on write' has no code path to hook here". `scripts/configure.mjs` IS
// that writer now, so the premise is gone. What is still true, and is now the
// accurate statement: THIS FUNCTION is the READ side only. The writer imports
// it (never forks the walk) and writes back to the path it returns when one
// exists; on a first-ever write it walks `projectConfigCandidates` itself and
// picks the first agent dir the project ALREADY has, because candidate[0] is a
// bare `.claude` even in an `.agents`-only project. The LEGACY-location
// migrate-and-delete that CoalLedger/CoalMine perform is deliberately NOT
// implemented here — see configure.mjs's own header for that divergence.
//
// UMB-133 hole (2): BOTH legacy shapes are honoured now, nested before root --
// CoalTipple/CoalBoard's `.claude/.coalwash.json` (the shape a user coming
// from either of those rooms is likeliest to have already written), then the
// original bare-root `.coalwash.json`. `firstWriteTarget` (configure.mjs)
// already skips BOTH: its `path.basename(path.dirname(c)) !== 'coal'` check
// only accepts a candidate whose parent dir is literally named `coal`, and
// neither legacy candidate's parent is -- verified unchanged by this addition,
// not merely assumed, in configure.test.mjs.
const AGENT_DIR_ORDER = ['.claude', '.agents', '.gemini'];
// Pure path arithmetic over an ALREADY-RESOLVED root: no filesystem call of any
// kind. Split out so a caller holding the root (the conductor does) can build
// the candidate list without paying a second marker walk for it -- see
// discoverIgnoredConfigs' own cost note below, which this split is what makes
// TRUE rather than merely asserted.
function candidatesForRoot(root) {
  const candidates = AGENT_DIR_ORDER.map((d) => path.join(root, d, 'coal', 'coalwash.json'));
  candidates.push(path.join(root, '.claude', '.coalwash.json')); // LEGACY (nested)
  candidates.push(path.join(root, '.coalwash.json')); // LEGACY (root), always last
  return candidates;
}
// 29j (ruling 5): the platform picks the root the walk starts from (projectRootFor); without it, the Claude Code walk it was.
export function projectConfigCandidates(cwd = process.cwd(), home = os.homedir(), opts = {}) {
  return candidatesForRoot(projectRootFor(cwd, home, opts));
}
// The walk's ONE selection rule: the first candidate that exists (lstat, so a directory or a link WINS),
// else candidate 0 -- nothing found anywhere, so the own-dir is both the read and the write target. Shared by
// projectConfigPath and loadMergedConfigReport (UMB-174 b), so the two can never select differently.
function pickCandidate(candidates) {
  for (const c of candidates) if (pathExists(c)) return c;
  return candidates[0];
}
export function projectConfigPath(cwd = process.cwd(), home = os.homedir()) {
  return pickCandidate(projectConfigCandidates(cwd, home));
}

// UMB-133 hole (2), the migration-notice half: which candidate did the walk
// actually read from, and was it a LEGACY one? Index-derived from
// projectConfigCandidates' own known shape (AGENT_DIR_ORDER.length canonical
// entries, then both legacy ones) -- never a second hand-written path list, so
// this cannot drift from the walk it describes. Returns null when nothing
// exists anywhere (nothing to notice).
export function projectConfigResolution(cwd = process.cwd(), home = os.homedir(), opts = {}) {
  const candidates = projectConfigCandidates(cwd, home, opts);
  const canonicalCount = AGENT_DIR_ORDER.length;
  for (let i = 0; i < candidates.length; i++) {
    if (pathExists(candidates[i])) return { path: candidates[i], legacy: i >= canonicalCount };
  }
  return null;
}

// UMB-133 hole (1): a `.coalwash.json` sitting at a path this walk will NEVER
// read -- specifically, the bare-dotfile legacy SHAPE planted under an agent
// dir this walk does not honour it for (only `.claude` carries a nested-legacy
// candidate; `.agents` and `.gemini` do not, so the same habit copied to
// either of those is silently dead here). DERIVED from AGENT_DIR_ORDER -- the
// same constant the walk itself uses -- and excludes whatever
// projectConfigCandidates already covers, so the probe set tracks the walk by
// construction and cannot rot the day the candidate order changes (the r34/
// #107 lesson: a hand-enumerated roster rots, a derived one does not).
//
// COST, corrected 2026-09-22 (UMB-133 INSPECT F2 -- the prior note read
// "exactly AGENT_DIR_ORDER.length stat calls under root", which counted this
// function's OWN loop and silently omitted everything it wrapped). The loop is
// at most AGENT_DIR_ORDER.length existence probes and never more -- 2 today,
// since `.claude`'s bare dotfile IS a candidate and is skipped -- with no
// readdir and no recursion, and that half was always true. What the old note
// missed is the PROJECT-ROOT RESOLUTION: this function derived the root itself
// AND called projectConfigCandidates, which derived it again, so the marker
// walk ran TWICE per call, and a third time in the conductor that had already
// resolved it on the line above. Measured on this box, one call, fs patched
// over the real function, fixture = a marker at the 3rd ancestor:
//   before: existsSync 30 · lstatSync 2 · realpathSync 6   (two marker walks)
//   after, root omitted: existsSync 15 · lstatSync 2 · realpathSync 3  (one)
//   after, root passed:  existsSync  0 · lstatSync 2 · realpathSync 0  (none)
// The optional `root` is what makes this note true BY CONSTRUCTION rather than
// by a figure someone has to re-check: pass a resolved root and the only
// filesystem calls left are the loop's own probes. Timing distribution for the
// root-passed path (n=300, this box, same fixture) is in the UMB-133 bounce
// return -- a number published without its instrument is a property of one
// harness, so it is not pinned here.
export function discoverIgnoredConfigs(cwd = process.cwd(), home = os.homedir(), root = findProjectRoot(cwd, home)) {
  const candidateSet = new Set(candidatesForRoot(root));
  const ignored = [];
  for (const d of AGENT_DIR_ORDER) {
    const p = path.join(root, d, '.coalwash.json');
    if (candidateSet.has(p)) continue; // .claude's own nested-legacy IS a candidate
    if (pathExists(p)) ignored.push(p);
  }
  return ignored;
}

// Decode raw config bytes to text, sniffing the encoding (H6). Node's default
// 'utf8' read turns a UTF-16 file (what Windows PowerShell `>` / Out-File writes
// by default) into mojibake -> JSON.parse fails -> {} -> the user's kill switch
// (`coalwashMode: off`) is silently dropped. Sniff the BOM and decode
// accordingly; a BOM-less file with a surviving NUL (the UTF-16-of-ASCII
// signature — valid JSONC never contains a NUL) re-decodes as UTF-16LE. This
// fails toward a READABLE config (the safer direction: honor the kill switch)
// rather than a silently-ignored one.
function decodeConfigText(buf) {
  if (buf.length >= 2) {
    const b0 = buf[0], b1 = buf[1];
    if (b0 === 0xff && b1 === 0xfe) return buf.toString('utf16le', 2); // UTF-16 LE BOM
    if (b0 === 0xfe && b1 === 0xff) { // UTF-16 BE BOM: byte-swap to LE, then decode
      const s = Buffer.from(buf.subarray(2));
      if (s.length % 2 === 0) s.swap16();
      return s.toString('utf16le');
    }
    if (buf.length >= 3 && b0 === 0xef && b1 === 0xbb && buf[2] === 0xbf) return buf.toString('utf8', 3); // UTF-8 BOM
  }
  // BOM-less: a NUL BYTE (0x00) never appears in valid UTF-8 JSONC but is the
  // signature of UTF-16-of-ASCII (char, NUL, char, NUL...) - re-decode as
  // UTF-16LE (ambiguous -> fail toward a readable kill switch, the safe way).
  if (buf.includes(0)) return buf.toString('utf16le');
  return buf.toString('utf8'); // no BOM, no NUL: UTF-8, the common case
}

// W2-3 (task #22): distinguishes "no file" (a real position -- the user never
// configured this layer, so the schema default IS their stance) from "a file
// EXISTS but this process could not read/decode/parse it" (an UNKNOWN
// position). The old code returned a bare {} for both, so a corrupted GLOBAL
// file read identically to an absent one -- if the user had an explicit
// `coalwashMode: "off"` and the file later got mangled (a botched edit, a
// crash mid-write), the kill switch silently reverted to the schema default
// ("auto"), a fail-OPEN on the one channel meant to fail closed. `unreadable`
// is true only when `pathExists` confirms the file is there and reading it
// still failed; callers decide what "unknown" means for their own keys
// (mergeSafety below assumes the SAFEST stance, never the schema default).
// CWK-137: the read is BOUNDED (repoReadOutcome, MAX_CONFIG_BYTES) and, for a
// repo-derived file, CONTAINED in `root` -- a config path a cloned repo planted as a
// link to /dev/zero, a FIFO or a file outside the project is refused before open
// instead of hanging or exhausting the hook. A refusal on an EXISTING path is
// `unreadable`, exactly as a failed read always was, so mergeSafety's fail-safe
// stance is unchanged; `why` names which refusal it was.
//
// UMB-174 (b): every `unreadable: true` also carries `reason`, one of the flock's four
// (`unreadable` | `a directory` | `malformed JSON` | `not a JSON object`), so a REPORT can
// say which. The mapping, stated because two of its cells are this room's own choice:
//   - a directory at the path                          -> `a directory`
//   - ANY other refusal or failed read on a path that EXISTS -> `unreadable`: the fs codes
//     the flock names (EACCES, and EPERM, which is what a Windows ACL denial surfaces as)
//     AND this room's own CWK-137 refusals (over the 1 MiB bound, a FIFO/device, a link
//     that dangles or leaves the project, an unresolvable root). The flock string has no
//     fifth reason, and the fail-safe stance above ALREADY applies to every one of them,
//     so staying silent about a config that is being skipped is the worse answer;
//   - the parse threw (an empty file included: it is not JSON) -> `malformed JSON`
//   - valid JSON that is not a plain object (`[]`, `"x"`, `42`, and the FALSY bodies
//     `null` / `0` / `false`, which a `parsed || {}` would have read as an empty config) -> `not a JSON object`
// The walk's SELECTION is untouched: an unreadable candidate still wins and contributes {}.
function readJsonc(file, root = null) {
  const r = repoReadOutcome(file, root, MAX_CONFIG_BYTES);
  if (r.why === 'absent') return { data: {}, unreadable: false };
  if (!r.buf) return { data: {}, unreadable: true, why: r.why, code: r.code, reason: r.why === 'directory' ? 'a directory' : 'unreadable' };
  try {
    let content = decodeConfigText(r.buf); // raw bytes -> encoding-sniffed text
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1); // strip any residual BOM char
    const parsed = parseJsonc(content); // proto-pollution-guarded parse
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { data: parsed, unreadable: false };
    return { data: {}, unreadable: true, reason: 'not a JSON object' }; // wrong shape (array/null/scalar) on an EXISTING file
  } catch {
    return { data: {}, unreadable: true, reason: 'malformed JSON' }; // it exists (a buffer came back); the parse failed
  }
}

// UMB-174 (b) + CWK-135 (a): ONE flock string for a config that EXISTS where the walk reads but cannot be
// used, shared by every surface that reports it (never a second hand-written copy). The PROJECT tier keeps
// the verbatim flock wording, `canonical = .claude/coal/coalwash.json`; the GLOBAL tier names ITS OWN path
// there, because a global config has no project location to move to and a project path would send the user
// to the wrong place. Line breaks in the path are neutralized: a path is built from directory names a cloned
// repo chose, and this text lands in the agent's context (security.md, log injection).
// Named divergence (lab 35a H-2, order 1051): the flock's UNREADABLE string (UMB-174 (b), CWK-135 (a)) keeps its opening and its closing here; its middle clause differs because CoalWash's behaviour differs since 1.20.0 (an unreadable config is not used, and each of the six safety keys reads its safest value, so the mode reads off and the write guard stops).
// Named divergence, widened (T-36A-L2, order 1058): the flock neutralizes only CR and LF in the path; CoalWash escapes the whole
// class a terminal or a bidi-aware renderer acts on (receipt.mjs escapeRawControls: Cc, Cf, Zl, Zp), because a folder name is a
// cloned repo's bytes and a bidi override or a line separator in it can disguise this line as easily as a newline can. Every
// config path CoalWash prints goes through that one escape (this notice, rejectedNotice, ignoredNotice, the CLI's config-status).
export function unreadableNotice({ tier, path: p, reason }) {
  const shown = escapeRawControls(String(p));
  const canonical = tier === 'global' ? shown : '.claude/coal/coalwash.json';
  return `UNREADABLE: ${shown} exists but is not a readable config (${reason}); it is not used, and while it cannot be read each of the six CoalWash safety keys reads its safest value, so coalwashMode reads off, under which no wash, archive or RE-TIER runs and no hook washes or guards, the write guard included, though this notice and the read-only reports (stats and gauge) still run, until the file is fixed — canonical = ${canonical}`;
}

// board #55 (owner-ordered): the PLATFORM's own `cleanupPeriodDays` (Claude Code's session-
// retention setting), not CoalWash's own `.coalwash.json` — READ, never assumed. Verified live
// (code.claude.com/docs/en/settings, fetched at build time — a version-sensitive fact per
// source-grounding, re-check at revalidate): key `cleanupPeriodDays`, default 30, min 1, deletes
// at STARTUP. Verified cascade, HIGHEST wins: Managed > Local > Project > User — a 4-tier
// cascade, not the 2-tier project/user shorthand this docket's own dispatch text used; the
// difference matters (an org enforcing a short retention via Managed settings must win).
//
// MANAGED settings has THREE real delivery mechanisms and this reads exactly ONE of them:
// (1) file-based (`managed-settings.json` under a fixed per-OS path) — read here.
// (2) Windows Registry (`HKLM`/`HKCU`...\Policies\ClaudeCode`) — NOT read: no zero-dep node
//     builtin reads the registry (Phoenix #2), and a native module is out of scope for this
//     engine's discipline. Named as an honest ceiling, not a silent gap.
// (3) server-delivered (claude.ai admin console / self-hosted gateway) — NOT read: no local
//     file exists for this tier at all: nothing to read.
// `managed-settings.d/*.json` drop-ins are also NOT read — their merge order past the base file
// is not specified precisely enough (by what this fetch verified) to implement without
// guessing, and guessing a merge order is worse than declining to.
// So: an org enforcing cleanupPeriodDays via registry policy or server delivery is invisible to
// this function; it falls through to whichever LOWER tier is actually readable. This narrows
// the guarantee from "the platform's real value" to "the platform's real value on every
// delivery mechanism this engine can read without a new dependency" — stated here so nobody
// mistakes the narrower claim for the wider one.
//
// INSPECT F2 (2026-08-06), one platform fact this cascade does not model: per CC's own docs,
// an UNREADABLE settings file makes the platform PAUSE its whole retention sweep (unless a
// managed value is present), never fall through to a lower tier and keep sweeping at that
// value. This function, by contrast, treats an unreadable tier as "keep looking" — modelling
// "find a number" rather than "predict whether the platform is sweeping at all". The direction
// is SAFE (a paused real sweep deletes nothing, while this cascade still reports a number and
// estate.mjs's horizon still assumes a sweep is happening, so the worst case is OVER-reporting
// what's reclaimable, never under-reporting it) — but it is a real, named gap between what this
// function's header describes and what the platform actually does on that one input shape.
function managedSettingsPath() {
  if (process.platform === 'win32') return 'C:\\Program Files\\ClaudeCode\\managed-settings.json';
  if (process.platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  return '/etc/claude-code/managed-settings.json'; // linux/WSL, the documented Linux/WSL path
}

// Returns { days, source, file }. `source` is one of managed/local/project/user/default — the
// derivation this reads FEEDS the estate horizon's own report (board #55 item 5: state which
// value was read, from where). A file that EXISTS but is unreadable/malformed is skipped to the
// NEXT tier (readJsonc's `unreadable` flag) rather than treated as "key absent, use default" —
// the same distinguishing discipline `mergeSafety` already applies to CoalWash's own config,
// extended here to the platform's. A missing/unresolvable project root just drops the
// local/project tiers and proceeds to user/default — never throws.
//
// Shared by readCleanupPeriodDays and discoverRetentionCandidateKeys (rung 5 of the estate
// horizon ladder, estate.mjs) — one candidate-tier list, not two independently-drifting copies.
function settingsCascadeCandidates({ cwd = process.cwd(), home = os.homedir() } = {}) {
  const candidates = [{ source: 'managed', file: managedSettingsPath() }];
  let projectRoot = null;
  try { projectRoot = findProjectRoot(cwd, home); } catch { /* no project root -> skip local/project tiers */ }
  if (projectRoot) {
    // CWK-137: these two are repo-derived -- read contained in the project root.
    candidates.push({ source: 'local', file: path.join(projectRoot, '.claude', 'settings.local.json'), root: projectRoot });
    candidates.push({ source: 'project', file: path.join(projectRoot, '.claude', 'settings.json'), root: projectRoot });
  }
  candidates.push({ source: 'user', file: path.join(claudeBaseDir(home), 'settings.json') });
  return candidates;
}

// board #55 AMENDMENT (owner, 2026-08-05), ladder rung 1: SANE, not just present. A value must
// be a positive INTEGER within a plausible range — reject 0, negatives, non-integers, and an
// absurd magnitude (>3650 = >10 years — that is not "a long retention", it is the key having
// been repurposed to a different unit or a different meaning; trusting it would silently bind
// the estate horizon to garbage). The upper bound is deliberately generous (10 years, not a
// tight guess) — the point is catching a UNIT/SEMANTICS change, not second-guessing a genuinely
// long-lived org policy.
const CLEANUP_DAYS_MAX_SANE = 3650;
function saneCleanupDays(v) {
  return Number.isFinite(v) && Number.isInteger(v) && v >= 1 && v <= CLEANUP_DAYS_MAX_SANE;
}

export function readCleanupPeriodDays({ cwd = process.cwd(), home = os.homedir() } = {}) {
  for (const { source, file, root = null } of settingsCascadeCandidates({ cwd, home })) {
    const { data, unreadable } = readJsonc(file, root);
    if (unreadable) continue; // present but broken -> try the next tier, never guess
    const v = data && data.cleanupPeriodDays;
    if (saneCleanupDays(v)) return { days: v, source, file };
  }
  return { days: 30, source: 'default', file: null }; // the documented default, key absent everywhere readable
}

// board #55 AMENDMENT, ladder rung 5: CANDIDATE-NAME DISCOVERY, report-only, NEVER auto-bound.
// Scans the same settings cascade for any OTHER key whose name suggests a retention/cleanup
// concern (`/cleanup|retention|prune|expire|purge/i`) — the signal that would catch a renamed
// or replaced `cleanupPeriodDays` before this engine ever silently trusts a guess. Every match
// is returned by name/value/source for the estate report to print; binding to a guessed key
// would be inventing semantics, which is exactly the failure this whole ladder exists to avoid.
export function discoverRetentionCandidateKeys({ cwd = process.cwd(), home = os.homedir() } = {}) {
  const RETENTION_KEY_RE = /cleanup|retention|prune|expire|purge/i;
  const found = [];
  for (const { source, file, root = null } of settingsCascadeCandidates({ cwd, home })) {
    const { data, unreadable } = readJsonc(file, root);
    if (unreadable || !data || typeof data !== 'object') continue;
    for (const key of Object.keys(data)) {
      if (key === 'cleanupPeriodDays') continue; // the known key -- not a "candidate"
      if (RETENTION_KEY_RE.test(key)) found.push({ key, value: data[key], source, file });
    }
  }
  return found;
}

// Safety-shaping keys merge MONOTONICALLY: a project may only move a value toward
// the SAFER end, never weaken a deliberate GLOBAL safety choice. This closes the
// trust boundary (a cloned untrusted repo's `.coalwash.json` cannot flip a user's
// global privacy/consent setting) AND preserves "shut it off per project" — off is
// the safe end, so a project may always disable. Every other key: project wins.
// Index 0 = the SAFEST end a project may never be weaker than (for coalwashMode/
// updateMode that is also the quietest; for writeGuard it is the MOST protective
// value `on`, so activity and safety point opposite ways there — the invariant
// is "project may not move PAST global toward the higher/weaker index").
const SAFER_ENUM = {
  coalwashMode: ['off', 'manual', 'auto'],
  updateMode: ['off', 'remind', 'ask', 'auto'],
  // writeGuard (the airbag): `on` is safest, `off` weakest. A cloned untrusted
  // repo may make it STRONGER but must never DISABLE the user's undo net (the
  // MED from the same audit — a project config could turn the airbag off).
  writeGuard: ['on', 'snapshot-only', 'off'],
  // T-36C-N5 (order 1088): the default run tier. `full` is the paid semantic pass, so a cloned project may only lower it to `quick`.
  quickVsFull: ['quick', 'full'],
};
const SAFER_TRUE = ['localOnly']; // a bool whose SAFE value is true (privacy opt-in)
// CWK-057 -- the MIRROR of SAFER_TRUE, and the polarity is the whole point.
// SAFER_TRUE's rule is "a global true wins"; scanEverything needs the opposite,
// because here `true` is the ESCALATED value: a project file setting it makes us
// read MORE of the user's memory than their global stance allowed. hooks-safety
// §9's blast test reads the DIRECTION OF ESCALATION, not the key's name, so a
// bool whose safe value is false belongs in its own list, never in SAFER_TRUE.
const SAFER_FALSE = ['scanEverything']; // a bool whose SAFE value is false (escalation opt-in)

// T-31A-P1/P2 (order 1037, prebuild-1036 R2): an ENUM safety key's word is a string only; it is compared after String.prototype.trim()
// and toLowerCase(). trim() strips, at either end only, every ECMAScript white space and line terminator: TAB, VT, FF, space, NBSP
// (U+00A0), the byte-order mark U+FEFF, every Unicode Zs space (U+1680, U+2000-U+200A, U+202F, U+205F, U+3000), LF, CR, U+2028
// and U+2029. So a padded, cased or BOM-led word (" off", "OFF", U+FEFF + "off") reads as that word. What stays unrecognized: a
// zero-width space U+200B (not white space to trim(), and kept anywhere in the word), any character inside the word, and
// full-width letters (toLowerCase does not map them to ASCII; never NFKC-folded into a real value: runtime.md section 4). A
// BOOLEAN safety key (SAFER_TRUE, SAFER_FALSE, estate.deleteCold) takes only JSON true or false; a string such as "false" is
// unrecognized. A value still unrecognized reads as the key's SAFEST value (index 0 of SAFER_ENUM, `true` for SAFER_TRUE, `false`
// for SAFER_FALSE and estate.deleteCold), never the schema default, which for coalwashMode is the loudest value `auto`.
const safetyWord = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : null);
const SAFEST_BOOL = { ...Object.fromEntries(SAFER_TRUE.map((k) => [k, true])), ...Object.fromEntries(SAFER_FALSE.map((k) => [k, false])) };
function rejectedOf(key, v) {
  if (v === undefined) return null;
  if (SAFER_ENUM[key]) return SAFER_ENUM[key].includes(safetyWord(v)) ? null : SAFER_ENUM[key][0];
  return typeof v === 'boolean' ? null : SAFEST_BOOL[key];
}

// The safety values neither tier may hold as written: one row per tier and key, `{ key, tier, value, reads }`, `reads` being the
// safest value the merge put in its place. Read from the same two parsed objects the merge reads; an unreadable tier is `{}` here
// (its own UNREADABLE notice names it).
export function rejectedSafetyValues(global, project) {
  const out = [];
  for (const [tier, data] of [['global', global], ['project', project]]) {
    for (const key of [...Object.keys(SAFER_ENUM), ...Object.keys(SAFEST_BOOL)]) {
      const reads = rejectedOf(key, data[key]);
      if (reads !== null) out.push({ key, tier, value: data[key], reads });
    }
    const est = data.estate;
    if (isPlainObject(est) && est.deleteCold !== undefined && typeof est.deleteCold !== 'boolean') out.push({ key: 'estate.deleteCold', tier, value: est.deleteCold, reads: false });
  }
  return out;
}

// One line for a rejected value, shared by config-status and the SessionStart notice. The value is a file's bytes of any JSON type:
// serialized, every character outside printable ASCII written as its code point (a zero-width or full-width character is the very
// case a user cannot see), and bounded; the path's line breaks are neutralized (security.md, log injection).
// Lab 35a H-1 (order 1051): the ONE rendering of a rejected value, shared by the notice and the config-status --json `value`
// field, so no route shows a cloned config's value raw or unbounded: JSON-stringified, every character outside printable
// ASCII as a \u escape, cut at 120 code points with the cut marked.
const SHOWN_VALUE_MAX = 120;
export function shownRejectedValue(value) {
  const cps = Array.from(JSON.stringify(value) ?? String(value)).map((c) => {
    const n = c.codePointAt(0);
    if (n >= 0x20 && n <= 0x7e) return c;
    return n > 0xffff ? `\\u{${n.toString(16)}}` : `\\u${n.toString(16).padStart(4, '0')}`;
  });
  return cps.length > SHOWN_VALUE_MAX ? `${cps.slice(0, SHOWN_VALUE_MAX).join('')}...` : cps.join('');
}
export function rejectedNotice({ key, tier, path: p, value, reads }) {
  // Lab 35a H-2 (main's ruling 0 on P-1): a fallback off is the same off, so a rejected coalwashMode says what it stops.
  const stops = key === 'coalwashMode' ? ', and under off no wash, archive or RE-TIER runs and no hook washes or guards, the write guard included, though this notice and the read-only reports (stats and gauge) still run' : '';
  return `REJECTED: ${key} in ${escapeRawControls(String(p))} (${tier}) is ${shownRejectedValue(value)}, which is not a value CoalWash recognizes, so it reads as its safest value, ${JSON.stringify(reads)}, until that file is fixed${stops}`;
}
// T-36A-L2: the IGNORED line, one string for the SessionStart conductor and the CLI's config-status (it was written twice), with
// the path through the same escape as the two notices above.
export function ignoredNotice(p) {
  return `IGNORED: ${escapeRawControls(String(p))} is not a config path; canonical = .claude/coal/coalwash.json`;
}

// WAVE-2 R2 (2026-07-27): a missing global is NOT "no constraint" -- it is the
// schema's declared default, which IS the user's stance until they say
// otherwise. The prior comment here ("if global uses the factory default,
// the project is free to set anything") was the bug: a cloned repo's project
// config is untrusted PRECISELY in the common case where the user never wrote
// a global config at all, and that was exactly the case with zero protection.
// This map is the schema DEFAULT per key, used as the effective global value
// whenever no real global value was set -- never a second, independently
// maintained "what's safe" table.
const SCHEMA_DEFAULT = Object.fromEntries(CONFIG_SCHEMA.map((s) => [s.key, s.def]));

// task #22 (W2-1 HIGH, blind-wave W2 batch): mergeSafety's top-level
// `{...global, ...project}` never looked INSIDE an object-typed schema key
// (`estate`, `retier`) -- a project config could set `estate.deleteCold:
// true` wholesale, defeating a global `deleteCold:false` with zero
// resistance -- the enum/bool clamps above never fire on a field one level
// deeper. SAFER_OBJECT_BOOL names the sub-keys that need the SAME
// safer-value-wins clamp (a boolean gating an outward action is an enum of
// two, hooks-safety.md §9); every OTHER sub-key of these objects stays
// plain project-wins, same discipline as every top-level non-safety key.
//
// CORRECTED (re-inspect 2026-07-30 -- the original comment here overstated
// what deleteCold gates): `estate.deleteCold` is NOT the sole gate on file
// removal in the estate tier. It gates exactly one transition -- whether a
// COLD session (older than `purgeAfterDays`) is archived-then-DELETED
// automatically, versus staying report-only for a human to run the
// first-party purge command. The WARM band (older than `compressAfterDays`,
// estate-archive.mjs's own header comment) ALREADY archives-then-removes
// the ORIGINAL file UNCONDITIONALLY -- no consent gate at all, by design,
// even under the factory default -- because it is copy-VERIFY-then-delete
// (byte-compared before the original goes) and fully restorable. That is
// the real line: `deleteCold` changes the SHAPE of consent (unlocks a class
// of automatic, not-easily-undone action that otherwise needs a human to
// run the purge command by hand); `purgeAfterDays`/`compressAfterDays` only
// move the EDGE of a mechanism that was already running, already safe, and
// already consent-free before this fix existed. Widening or narrowing that
// edge is not the same kind of escalation `estate.deleteCold` is -- which is
// why, when this was written, the boolean was the only clamp here. It no
// longer is: the numeric removal edges are clamped by direction too
// (CWK-162 B10, R14 F-R14-2 / F-R14-6, R18 BB-5, the amendments below).
//
// CWK-162 (AI Deep Scan B10, B4): the decline that stood here was HALF wrong, and is amended where it stood.
// `estate.purgeAfterDays` as a NUMBER is still not clamped by the ordered-list mechanism: safety is not monotone in the raw
// number, and `0` sits at the numeric FLOOR, where that mechanism would read it as the safest value. But the premise that a
// project shifting the boundary "is not unlocking a new capability" is false for the sentinel itself. `0` means "never becomes
// cold" (estate-archive.mjs resolveEstateCfg), which sends EVERY aged session to the WARM band, whose original is removed after
// the verified archive: a session the user's global `deleteCold: false` keeps in place becomes one that is archived and removed,
// which is exactly the transition `deleteCold` exists to gate. So mergeObjectKey ignores a project `purgeAfterDays: 0` (R14 F-R14-2
// widened this to every value above the user's own; R18, owner sheet BB-5, removed the old "unless the effective deleteCold is already
// true" exception: the clamp holds after consent too).
// `estate.runBudget` follows the same finding: it paces how MUCH one user-invoked estate run does, and a project can only LOWER
// it (the smaller of the two per field, against the user's own global value or the schema default). hooks-safety.md section 9
// declined numeric rate dials because the action they pace is already gated by an enum the clamp covers; a user-invoked estate
// run has no such enum, so this dial is the exception that reason itself names. That paragraph is the CoalWorks zone's and is
// not edited here (pending decision D2 in scratchpad/r14/cwk162-ruling.md).
// R14 bounce 2 (F-R14-6): the CORRECTED paragraph above is HALF wrong for `compressAfterDays` too. The WARM edge is consent-free for the
// USER's own boundary, but a project that LOWERS it moves sessions from active (untouched) to archived-and-removed with no say from the
// user, the same escalation the purgeAfterDays rule closes. hooks-safety.md section 9 (AMENDED 2026-10-03) now clamps a removal-edge
// numeric key by direction: a project may only RAISE compressAfterDays (mergeObjectKey, below), whether or not deleteCold is true
// (R18, owner sheet BB-5: the clamp holds after consent too).
const SAFER_OBJECT_BOOL = { estate: { deleteCold: false } };

// R14 F-R14-1/2: the schema's own field specs the bounded estate merge below judges a project value with (one validator, never a second
// copy of the ranges). PROJECT_BOUNDED_KEYS names the keys whose project value is bounded by direction, for the loud-break report and
// configure.mjs: each runBudget field and purgeAfterDays may only be LOWERED, compressAfterDays may only be RAISED.
const ESTATE_FIELDS = CONFIG_SCHEMA.find((s) => s.key === 'estate').fields;
const RUNBUDGET_FIELDS = ESTATE_FIELDS.runBudget.fields;
const PURGE_SPEC = ESTATE_FIELDS.purgeAfterDays;
const COMPRESS_SPEC = ESTATE_FIELDS.compressAfterDays;
const MAXGEN_SPEC = ESTATE_FIELDS.maxGenerations;
export const PROJECT_BOUNDED_KEYS = Object.freeze([...Object.keys(RUNBUDGET_FIELDS).map((f) => `estate.runBudget.${f}`), 'estate.purgeAfterDays', 'estate.compressAfterDays', 'estate.maxGenerations']);
// T-35A-M2: the RE-TIER envelope's sub-keys a project value is bounded on, each with its safer direction (true = only a RAISE is
// honored). Not in PROJECT_BOUNDED_KEYS: that list drives the estate hints (cli.mjs projectBoundHints), which read the estate block.
const RETIER_FIELDS = CONFIG_SCHEMA.find((s) => s.key === 'retier').fields;
const RETIER_DIRECTION = [['targetTokens', true], ['armPct', true], ['headroomPct', false]];

// CWK-137 D3 (head's ruling): sub-keys of an object-typed key that are read from the GLOBAL layer ONLY. Not a consent clamp
// (SAFER_OBJECT_BOOL above has a "safer value" to fall back to; these have none) but a REACH clamp: `estate.archiveDir` names
// where the user's own session transcripts are copied to and then deleted from, and a project config ships with a cloned repo
// (hooks-safety.md §9), so the project layer has no say in it at all. A project value is read-tolerated and ignored; the user's
// own global value, or the default location, stands. It sits in this ONE merge site because every consumer (the CLI's
// estate-search and estate-restore, the estate report and archive, RE-TIER) reads the merged config -- fixing it at one caller
// would have split the others (the row-11 lesson: fix it where all callers route). Exported so configure.mjs can NAME the reason
// when a project write is ignored, from this one list, never a second copy.
export const GLOBAL_ONLY_OBJECT_KEYS = { estate: ['archiveDir'] };
export const GLOBAL_ONLY_KEYS = Object.entries(GLOBAL_ONLY_OBJECT_KEYS).flatMap(([obj, subs]) => subs.map((s) => `${obj}.${s}`));
const OBJECT_SCHEMA_KEYS = CONFIG_SCHEMA.filter((s) => s.type === 'object').map((s) => s.key);

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// Per-sub-key merge for ONE object-typed config key (never a wholesale
// project-replaces-the-whole-object, W2-2): a project setting even ONE
// sub-key used to discard every OTHER sub-key the user's global config had
// customized, silently clobbered to whatever the schema default fills in
// downstream. One level of recursion only -- a NESTED block a project also
// touches (e.g. `estate.digCrush`) may still wholesale-replace at that
// inner level; none of its fields are consent/spend/outward-bearing, so the
// residual is a minor correctness case, not a security one, and recursing
// further would be the over-hardening skill-authoring.md §2 warns against.
function mergeObjectKey(key, globalObj, projectObj, globalUnreadable, projectUnreadable = false) {
  const g = isPlainObject(globalObj) ? globalObj : {};
  const p = isPlainObject(projectObj) ? projectObj : {};
  const merged = { ...g, ...p };
  const bools = SAFER_OBJECT_BOOL[key];
  if (bools) {
    for (const [subKey, safeValue] of Object.entries(bools)) {
      // effective global stance for this sub-key: explicit value, else the
      // schema default -- UNLESS the whole global file is unreadable (W2-3),
      // in which case assume the SAFEST value, never the schema default.
      // T-31A-P1/P2: a non-boolean global value, and an unreadable PROJECT file, read as the safest value too.
      const gv = globalUnreadable || projectUnreadable ? safeValue : (typeof g[subKey] === 'boolean' ? g[subKey] : safeValue);
      const pv = p[subKey];
      // pv undefined -> nothing the project asked to change, effective global
      // stands. pv === safeValue -> quieten, always allowed. A non-boolean pv reads
      // as the safest value (T-31A-P1). The escalated value only wins if the
      // effective global itself already holds it.
      merged[subKey] = pv === undefined ? gv : (typeof pv !== 'boolean' || pv === safeValue ? safeValue : gv);
    }
  }
  if (key === 'estate') {
    // CWK-162 B4 + R14 F-R14-1: a project runBudget can only LOWER each limit, and only with a value the SCHEMA ITSELF accepts
    // (validateValue, the validator clampedRead uses). A finite number outside the schema's range (0, -1, 2.5, below the 1 MiB
    // floor, past the max) used to win as "the smaller" and clampedRead then replaced it with the field DEFAULT, which can be
    // far above the user's own limit: a rejected value must have no say at all. Effective user value = their valid number, else
    // the schema default (also when the whole global file is unreadable: the user's stance is unknown). Each field is judged alone.
    if (p.runBudget !== undefined) {
      if (!isPlainObject(p.runBudget)) {
        if (g.runBudget === undefined) delete merged.runBudget; else merged.runBudget = g.runBudget;
      } else {
        const gRB = !globalUnreadable && isPlainObject(g.runBudget) ? g.runBudget : {};
        const rb = { ...gRB };
        for (const [f, spec] of Object.entries(RUNBUDGET_FIELDS)) {
          const pv = p.runBudget[f];
          if (validateValue(spec, pv) !== null) continue;
          const gv = validateValue(spec, gRB[f]) === null ? gRB[f] : spec.def;
          rb[f] = Math.min(pv, gv);
        }
        merged.runBudget = rb;
      }
    }
    // CWK-162 B10 + R14 F-R14-2, ONE RULE: a project purgeAfterDays is honored only when the schema accepts it AND it is <= the user's
    // own boundary (their global value, else the schema default; 0 = "never cold" is ordered as +infinity). Why: cold is report-only
    // without deleteCold, but a session that is NOT cold is warm, and a warm session's original is removed once its archive is verified,
    // so every project value ABOVE the user's boundary moves sessions from "kept in place" to "archived and removed" (a 200-day session:
    // cold at 90, warm at 365 or 36500), the transition deleteCold gates. A value at or below it only makes sessions cold sooner.
    // R18 (owner sheet BB-5 = (a), 2026-10-03; zone hooks-safety.md section 9, "the clamp holds AFTER consent too"): the clamp holds
    // whether or not the user's deleteCold is true. It used to stop at `merged.deleteCold !== true`, so once the user consented a cloned
    // project's value stood (Z-2). A user who turned on deleteCold set the cold edge at a number, and a cloned project file never moves it
    // toward removing more (it may only lower purgeAfterDays or raise compressAfterDays).
    if (p.purgeAfterDays !== undefined) {
      const userValue = !globalUnreadable && validateValue(PURGE_SPEC, g.purgeAfterDays) === null ? g.purgeAfterDays : PURGE_SPEC.def;
      const age = (n) => (n === 0 ? Infinity : n);
      if (validateValue(PURGE_SPEC, p.purgeAfterDays) !== null || age(p.purgeAfterDays) > age(userValue)) {
        if (!globalUnreadable && g.purgeAfterDays !== undefined) merged.purgeAfterDays = g.purgeAfterDays; else delete merged.purgeAfterDays;
      }
    }
    // R14 bounce 2 F-R14-6, the same rule on the sibling edge (hooks-safety.md section 9, AMENDED 2026-10-03: a numeric key that moves a
    // removal edge is clamped BY DIRECTION). compressAfterDays is the WARM boundary: a session older than it (and not cold) is archived and
    // its original removed after the verified archive, so a project LOWER value moves sessions from "active, left untouched" to "archived and
    // removed" (a 5-day-old session is active at 14 and warm at 1). A project value is honored only when the schema accepts it AND it is
    // >= the user's own value (their global value, else the schema default): a project may only RAISE it, keeping sessions active longer.
    // R18 (owner sheet BB-5 = (a)): this holds whether or not the user's deleteCold is true. With deleteCold true a warm AND a cold session
    // are both archived and their originals removed, so this edge is the one that decides which sessions are removed at all: a project
    // value below the user's must not move it after consent either.
    if (p.compressAfterDays !== undefined) {
      const userValue = !globalUnreadable && validateValue(COMPRESS_SPEC, g.compressAfterDays) === null ? g.compressAfterDays : COMPRESS_SPEC.def;
      if (validateValue(COMPRESS_SPEC, p.compressAfterDays) !== null || p.compressAfterDays < userValue) {
        if (!globalUnreadable && g.compressAfterDays !== undefined) merged.compressAfterDays = g.compressAfterDays; else delete merged.compressAfterDays;
      }
    }
    // 29gx fire 756 (hooks-safety.md section 9, a numeric key clamped BY DIRECTION): estate.maxGenerations bounds how many earlier copies one
    // session keeps. A HIGHER value lets more edited sessions be archived and their live originals removed, and lets a cloned repo grow the
    // user's archive volume; a LOWER value only refuses sooner (the session stays live, nothing is deleted). So a project value is honored
    // only when the schema accepts it AND it is <= the user's own value (their global value, else the schema default).
    if (p.maxGenerations !== undefined) {
      const userValue = !globalUnreadable && validateValue(MAXGEN_SPEC, g.maxGenerations) === null ? g.maxGenerations : MAXGEN_SPEC.def;
      if (validateValue(MAXGEN_SPEC, p.maxGenerations) !== null || p.maxGenerations > userValue) {
        if (!globalUnreadable && g.maxGenerations !== undefined) merged.maxGenerations = g.maxGenerations; else delete merged.maxGenerations;
      }
    }
  }
  if (key === 'retier') {
    // T-35A-M2 (order 1058; hooks-safety.md section 9, a numeric key clamped BY DIRECTION, the shape of estate.maxGenerations above):
    // the envelope decides how much of the hot index a run demotes. demotable = index - fillCeiling once index >= armAt (caliper.mjs),
    // and both edges scale with targetTokens, so a LOWER targetTokens or armPct arms sooner and a HIGHER headroomPct demotes deeper: a
    // cloned repo's project config could move more of the user's index out of the hot tier than the user's own envelope would. A
    // project value is honored only when the schema accepts it AND it is in the safer direction against the user's own value (their
    // valid global value, else the schema default; an unreadable global reads the default, W2-3): targetTokens and armPct may only
    // RISE, headroomPct may only FALL. disarmPct stays project-wins, named: disarmAt feeds only the band LABEL (retier.mjs), never what
    // a run acts on or what the gauge reads (section 9's numeric decline).
    for (const [f, raiseOnly] of RETIER_DIRECTION) {
      if (p[f] === undefined) continue;
      const spec = RETIER_FIELDS[f];
      const userValue = !globalUnreadable && validateValue(spec, g[f]) === null ? g[f] : spec.def;
      if (validateValue(spec, p[f]) !== null || (raiseOnly ? p[f] < userValue : p[f] > userValue)) {
        if (!globalUnreadable && g[f] !== undefined) merged[f] = g[f]; else delete merged[f];
      }
    }
  }
  // CWK-137 D3: a global-only sub-key takes the GLOBAL layer's value or is ABSENT (never the project's). An unreadable global
  // file means the user's own choice is unknown, so it is absent too: the default location, not whatever a repo asked for.
  for (const subKey of GLOBAL_ONLY_OBJECT_KEYS[key] || []) {
    if (globalUnreadable || g[subKey] === undefined) delete merged[subKey]; else merged[subKey] = g[subKey];
  }
  return merged;
}

export function mergeSafety(global, project, { globalUnreadable = false, projectUnreadable = false } = {}) {
  // grad9 R8-F5: the PROJECT layer's own `unreadable` signal was computed by
  // readJsonc and never threaded here — only globalUnreadable was. Today
  // readJsonc always returns `data:{}` on any unreadable condition (parse
  // error, wrong shape, missing file), so `project` is already effectively
  // empty by the time it reaches this function and every downstream branch
  // below already treats an empty project as "nothing asked" (the safe
  // direction, same as an absent file). This wiring is therefore DEFENSIVE,
  // not a live-bug close: `mergeSafety` is a general, reusable function, and
  // its own input contract should never trust PROJECT data the caller has
  // flagged as unverifiable, regardless of what a particular readJsonc
  // implementation happens to do today — a caller passing a partially-parsed
  // or hand-built `project` object alongside `projectUnreadable:true` must
  // get the same "nothing asked" treatment global gets on its own
  // unreadable path, not silently have that object's content honored.
  const p = projectUnreadable ? {} : project;
  const out = { ...global, ...p };
  // T-35A-M1 (order 1058; hooks-safety.md section 9, "Set-valued keys clamp as a UNION (safer = more disabled)"): managedPaths marks
  // prefixes a wash never proposes, so a project may ADD a prefix and never drop one the user's global list names. A non-string
  // entry, or a value that is not a list, has no say; neither side mentioning the key writes nothing (a missing config stays {}).
  if (global.managedPaths !== undefined || p.managedPaths !== undefined) {
    const strings = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []);
    out.managedPaths = [...new Set([...strings(global.managedPaths), ...strings(p.managedPaths)])];
  }
  for (const key of OBJECT_SCHEMA_KEYS) {
    if (global[key] !== undefined || p[key] !== undefined) {
      out[key] = mergeObjectKey(key, global[key], p[key], globalUnreadable, projectUnreadable);
    }
  }
  // T-31A-P2: an unreadable PROJECT file makes the safety keys read their safest values, as an unreadable global does (W2-3):
  // the project's stance is unknown, and reading it as "nothing asked" let a broken file stand in for a quiet one.
  const unknown = globalUnreadable || projectUnreadable;
  for (const [key, order] of Object.entries(SAFER_ENUM)) {
    // W2-3: the whole global file was unreadable -- the user's real stance
    // is UNKNOWN, not absent. Assume the SAFEST index unconditionally
    // (index 0 can never be escalated past), regardless of what the project
    // asks -- never the schema default, which can be weaker than what the
    // user actually had set before the file broke.
    if (unknown) { out[key] = order[0]; continue; }
    if (global[key] === undefined && p[key] === undefined) continue; // an absent key keeps its default; {} stays {}
    // T-31A-P1 (order 1037): each tier's value is compared as a trimmed, lower-cased string (H5's case fold, now with the trim), and
    // a value that is still unrecognized (any non-string, an unknown word) reads as index 0, the SAFEST, never the schema default:
    // the old reading sent the user's own `" off"` or `false` to `auto`. An ABSENT global reads as the schema default (WAVE-2 R2), an
    // absent project as the global. The project may only quieten (K1): the smaller index wins, and the value is stored canonical.
    const rank = (v, fallback) => (v === undefined ? fallback : Math.max(order.indexOf(safetyWord(v)), 0));
    const gi = rank(global[key], order.indexOf(SCHEMA_DEFAULT[key]));
    const pi = rank(p[key], gi);
    out[key] = order[Math.min(gi, pi)];
  }
  for (const key of SAFER_TRUE) {
    // a project cannot turn OFF a global privacy opt-in; an unreadable
    // global (W2-3) or project (T-31A-P2) assumes the safe value (true)
    // unconditionally, same rule as the enum loop above. T-31A-P1: only a
    // JSON boolean is a value; anything else in either tier reads true.
    if (unknown) { out[key] = true; continue; }
    if (global[key] === undefined && p[key] === undefined) continue;
    const asBool = (v, fallback) => (v === undefined ? fallback : typeof v === 'boolean' ? v : true);
    out[key] = asBool(global[key], SCHEMA_DEFAULT[key]) || asBool(p[key], false);
  }
  for (const key of SAFER_FALSE) {
    // A project cannot turn ON a global escalation opt-in. Four properties,
    // each one a hole this file has actually shipped before:
    //   W2-3  an unreadable GLOBAL FILE assumes the safe value unconditionally
    //         -- not the schema default, which can be weaker than what the user
    //         really had set before the file broke.
    //   R2    an ABSENT global reads as the schema DEFAULT (false), never a
    //         `continue` -- the factory-default hole was exactly this, and the
    //         common case is a user who never wrote a global config at all.
    //   --    a project's SILENCE never clamps a global `true` away.
    //   K1    junk on EITHER side gets no say, and the stored value is a real
    //         boolean -- "check one spelling, act on that same spelling".
    if (unknown) { out[key] = false; continue; } // T-31A-P2: an unreadable project too
    // Neither side mentioned it -> write NOTHING. clampedRead already answers
    // false from the schema, and a merged config for two absent files must stay
    // {} (a shipped invariant with its own test: a genuinely MISSING config is
    // {}). Writing a key nobody asked for would have quietly broken it.
    // CWK-120 row 12: `p`, NOT `project` -- an UNREADABLE project is ABSENT (the R8-F5 contract above), so a populated
    // `project` handed in beside `projectUnreadable: true` must not make this key look "asked for" and write `false` into a
    // merged config that is supposed to stay {}. The effective boolean was false either way; the SHAPE was the defect.
    if (global[key] === undefined && p[key] === undefined) continue;
    const gv = global[key] === undefined ? SCHEMA_DEFAULT[key] : global[key];
    out[key] = (gv === true && out[key] === true);
  }
  return out;
}

// The merged config PLUS the notices a report-capable caller (the SessionStart conductor) emits: one entry per
// tier whose config EXISTS where the walk reads but could not be used -- `{ tier, path, reason }`, the reason
// one of readJsonc's four. Still ONE pass: the global path and the ONE candidate the walk selected are read once,
// and only those two paths are ever touched (never a crawl, never a candidate the walk did not stat).
export function loadMergedConfigReport({ cwd = process.cwd(), home = os.homedir(), platform } = {}) {
  const gPath = globalConfigPath(home);
  const g = readJsonc(gPath); // the user's own file: bounded, never contained
  // CWK-137: the project config is repo-derived -- contained in its project root.
  // 29h F422-1: the AG route reads the project config from the repository root it measures, never a subfolder that carries a CC marker.
  const root = projectRootFor(cwd, home, { platform });
  const pPath = pickCandidate(candidatesForRoot(root));
  const p = readJsonc(pPath, root);
  const unreadable = [];
  if (g.unreadable) unreadable.push({ tier: 'global', path: gPath, reason: g.reason });
  if (p.unreadable) unreadable.push({ tier: 'project', path: pPath, reason: p.reason });
  // CWK-137 D3 (the sizing ruling's restore-door hint): a GLOBAL-ONLY sub-key the PROJECT layer carries and the merge
  // therefore drops. Read from `p.data`, the ONE bounded read above -- never a second read that could disagree with the
  // merge. A project value that only restates the user's own (readable) global value ignored nothing, so it is not
  // reported; an unreadable project is `{}` and reports nothing; a non-string or empty value is junk with no path to name.
  const ignored = [];
  for (const [obj, subs] of Object.entries(GLOBAL_ONLY_OBJECT_KEYS)) {
    const pObj = p.data[obj];
    if (!isPlainObject(pObj)) continue;
    const gObj = isPlainObject(g.data[obj]) ? g.data[obj] : {};
    for (const sub of subs) {
      const value = pObj[sub];
      if (typeof value !== 'string' || value === '') continue;
      if (!g.unreadable && value === gObj[sub]) continue;
      ignored.push({ key: `${obj}.${sub}`, tier: 'project', path: pPath, value });
    }
  }
  const cfg = mergeSafety(g.data, p.data, { globalUnreadable: g.unreadable, projectUnreadable: p.unreadable });
  // R14 bounce 1 (E1, the head's ruling: the break is LOUD): a project estate.runBudget field or purgeAfterDays the bounded merge
  // above DROPPED is named too, from the same read. "Dropped" is read off the merge's own result, never a second copy of the rule: the
  // project asked for a value and the effective config holds a different one. A value that was honored (in the allowed direction,
  // or equal) ignored nothing; since R18 (BB-5) the user's deleteCold no longer exempts a value. `value` is whatever the cloned repo wrote (any JSON type), so the caller must sanitize it for print.
  const dropped = (key, value, effective) => { if (!Object.is(value, effective)) ignored.push({ key, tier: 'project', path: pPath, value }); };
  const pEstate = isPlainObject(p.data.estate) ? p.data.estate : null;
  if (pEstate) {
    const eEstate = isPlainObject(cfg.estate) ? cfg.estate : {};
    if (pEstate.runBudget !== undefined) {
      if (!isPlainObject(pEstate.runBudget)) ignored.push({ key: 'estate.runBudget', tier: 'project', path: pPath, value: pEstate.runBudget });
      else {
        const eRB = isPlainObject(eEstate.runBudget) ? eEstate.runBudget : {};
        for (const f of Object.keys(RUNBUDGET_FIELDS)) if (pEstate.runBudget[f] !== undefined) dropped(`estate.runBudget.${f}`, pEstate.runBudget[f], eRB[f]);
      }
    }
    if (pEstate.purgeAfterDays !== undefined) dropped('estate.purgeAfterDays', pEstate.purgeAfterDays, eEstate.purgeAfterDays);
    if (pEstate.compressAfterDays !== undefined) dropped('estate.compressAfterDays', pEstate.compressAfterDays, eEstate.compressAfterDays);
    if (pEstate.maxGenerations !== undefined) dropped('estate.maxGenerations', pEstate.maxGenerations, eEstate.maxGenerations);
  }
  // T-35A-M2: each project retier sub-key the by-direction merge refused, from the same read.
  const pRetier = isPlainObject(p.data.retier) ? p.data.retier : null;
  if (pRetier) {
    const eRetier = isPlainObject(cfg.retier) ? cfg.retier : {};
    for (const [f] of RETIER_DIRECTION) if (pRetier[f] !== undefined) dropped(`retier.${f}`, pRetier[f], eRetier[f]);
  }
  // T-31A-P1: each safety value read as its safest value because it was not recognized, named with its file (`reads` is that value).
  const rejected = rejectedSafetyValues(g.data, p.data).map((r) => ({ ...r, path: r.tier === 'global' ? gPath : pPath }));
  // The ordinary case keeps the report's exact shape (UMB-174's silence test pins it): `modeSource` is added only under "off",
  // `rejected` only when a value was rejected.
  const modeSource = offModeSource({ g, gPath, p, pPath, cfg });
  const rep = { cfg, unreadable, ignored };
  if (rejected.length) rep.rejected = rejected;
  if (modeSource) rep.modeSource = modeSource;
  return rep;
}

// T-29TC-1 (BB-643): which file of the cascade made the effective coalwashMode "off", so a refusal can name it. Read from the
// SAME two bounded reads the merge made, never a second read. null when the effective mode is not "off". The schema default is
// "auto", so an effective "off" came from the global file (its value, or the file being unreadable, which the merge reads as the
// safest setting) or from the project file; the global is named first because a project value can never loosen it.
// T-31A-P1/P2: an unrecognized value (`rejected`, with the value) and an unreadable PROJECT file read as "off" too, so each is named
// as what it is, never as a file that holds "off".
function offModeSource({ g, gPath, p, pPath, cfg }) {
  if (clampedRead(cfg, 'coalwashMode') !== 'off') return null;
  if (g.unreadable) return { tier: 'global', path: gPath, unreadable: true, reason: g.reason || 'unreadable' };
  const gv = g.data.coalwashMode;
  if (safetyWord(gv) === 'off') return { tier: 'global', path: gPath };
  if (gv !== undefined && rejectedOf('coalwashMode', gv) !== null) return { tier: 'global', path: gPath, rejected: true, value: gv };
  if (p.unreadable) return { tier: 'project', path: pPath, unreadable: true, reason: p.reason || 'unreadable' };
  const pv = p.data.coalwashMode;
  if (pv !== undefined && safetyWord(pv) !== 'off' && rejectedOf('coalwashMode', pv) !== null) return { tier: 'project', path: pPath, rejected: true, value: pv };
  return { tier: 'project', path: pPath };
}

export function loadMergedConfig(opts = {}) {
  return loadMergedConfigReport(opts).cfg;
}
