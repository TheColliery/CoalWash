#!/usr/bin/env node
// ponytail: 883 lines at declaration — one dispatcher over 16 subcommands that share the argument helpers, the escape and the exit-code
// discipline; each branch is short and calls into the engine, so a split would scatter one front door across files without a seam in it.
// cli.mjs — the ONE front door to the engine's measurement pipeline.
//
// Born of the DEMO HARVEST (MEMORY.md, 2026-07-10): a room agent AND the
// coordinator's own stats probe independently fumbled the lib API 4x each
// composing the same five calls by hand — two independent fumbles = the API
// wants a single entrypoint. `/coalwash:stats` and the method.md preflight
// ride this instead of hand-assembled inline snippets.
//
//   node scripts/lib/cli.mjs gauge [--json]
//   node scripts/lib/cli.mjs restore --from <file> --to-temp | restore <id> | restore --from <file>
//   node scripts/lib/cli.mjs writeguard-list
//   node scripts/lib/cli.mjs writeguard-restore <snapName> | writeguard-restore --from <file> [--out <file>]
//   node scripts/lib/cli.mjs anchor-diff <path> | anchor-diff --from <file> [--json]
//   node scripts/lib/cli.mjs estate [--json]
//   node scripts/lib/cli.mjs dig-gauge <path...> | dig-gauge --from <file> [--json] [--session <id>]
//
// dig-gauge <path...> or dig-gauge --from <file> (ULTRA trigger #2 — dig-gauge.mjs, the PRE-READ
// tollgate): an agent about to DIG old history passes the candidate paths a
// search already found; dig-gauge stats them (fs.stat BYTES, NEVER a content
// read → ~est tok at 4 chars/tok) and verdicts CLEAR/CRUSHING against the
// config `estate.digCrush` priors. On CRUSHING it also surfaces the ULTRA
// offer ONCE per session (--session dedups). REPORT-ONLY — a CRUSHING verdict
// exits 0; declining proceeds with the raw dig, nothing is ever blocked. The
// gauge is ~free insurance (~0.3k tok out) against the >=150k crush a raw dig
// would re-carry every turn.
//
// estate (class-A ESTATE layer P1, COALWASH_BLUEPRINT.md §19 — REPORT ONLY,
// zero mutation): discovers this project's own CC session transcripts +
// overflow dirs, measures total/per-type bytes, flags machine-wide orphan
// slug dirs (best-effort), and prints a heuristic ~est reclaimable figure.
// Never deletes/archives/edits anything — P2/P3 are future, separate work.
//
// anchor-diff <path> or anchor-diff --from <file> (loss class #54 — generational-compounding, ADVISORY
// ONLY): diffs the file's OLDEST verified CoalWash snapshot against its
// current content + every recorded bin drop since, and reports structured-
// token CANDIDATES missing from both — see anchor-diff.mjs's own doc comment.
// Never blocks, never restores; a clean lineage or a file CoalWash has never
// snapshotted both print a neutral "nothing to report" line, never an error.
//
// gauge = one look: discoverClassB + measureEntries + bandVerdict, and whether an earlier paid run was cut off. It changes no
// file. Output: the terse one-line gauge (default) or the full JSON (--json).
//
// recover = the undo of a cut-off paid run, from its journal and snapshot (apply.mjs recoverDangling, which holds every refusal).
//
// restore --from <file> --to-temp (the form the docs give): the item goes to a new file in a new folder under the temp folder,
// and stdout is that file's real path, one line. A reader that pipes uses restore <id> or restore --from <file>, which print the
// item's bytes on stdout, byte-exact; the summary line goes to stderr, so a pipe receives only the content. Nothing is
// written to the store by any form: re-inserting recovered content is the human's (or a gated plan's) decision.
//
// writeguard-list / writeguard-restore <snapName> or writeguard-restore --from <file> (0p — the airbag undo door,
// same restore-by-reference law as the bins): list = metadata only (name ·
// session · bytes · path), the agent POINTS at a snapshot, never reproduces
// bytes; restore = CODE prints the byte-exact ORIGINAL to stdout, or with --out
// <file> creates that file and writes the verified original into it (wx: an
// existing name, a dangling link included, refuses and nothing is written).
// An AI re-authoring a
// "recovery" from memory is the ADD-01 hallucination-twin; undo is trustworthy
// only because the bytes are the REAL bytes, model-untouched.
//
// BOTH subcommands are READ-ONLY toward CoalWash state by design: no stamp,
// no verdict cache, no crossing is written — those are the SessionStart
// conductor's session bookkeeping, and a CLI call is a measurement/read, not
// a session event (double-stamping would distort the sessions/day economics).
//
// CLI discipline (scripts-quality.md): fail LOUD — a bad subcommand, a
// missing id, or a pipeline error prints to stderr and exits non-zero.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recoverDangling, cutOffRun, writeDurable } from './apply.mjs';
import { discoverClassB, ccProjectSlug } from './class-b.mjs';
import {
  measureEntries, readBudgetFor, gaugeVerdict,
  armDigGauge, discoverCapacity, setStateNamespace,
} from './caliper.mjs';
import { openPlainFile } from './repo-fs.mjs';
import { digGauge, digGaugeLine } from './dig-gauge.mjs';
import { digGaugeOffer } from './ask.mjs';
import { runLookup, renderFrame, billLine } from './estate-evidence.mjs';
import { FAT_BIN_NAME, STORE_OLD_NAME, listBin, binItemOutcome, BIN_ID_SHAPE } from './tailings.mjs';
import { listWriteguard, readWriteguardSnapshot, SNAP_NAME_SHAPE } from './writeguard.mjs';
import { loadMergedConfig, loadMergedConfigReport, globalConfigPath, findProjectRoot, projectRootFor, projectConfigResolution, discoverIgnoredConfigs, PROJECT_BOUNDED_KEYS, rejectedNotice, ignoredNotice, shownRejectedValue, claudeBaseDir, physicalDir } from './config-load.mjs';
import { clampedRead } from './config-schema.mjs';
import { anchorDiff, anchorDiffLine } from './anchor-diff.mjs';
import { estateReport } from './estate.mjs';
import {
  estateUltraScan, ultraBillLine, runEstate, runEstateReport,
  searchIndex, searchLines, restoreSession, resolveArchiveDir, collectTombstones,
  readEstateKeyResolvedState, writeEstateKeyResolvedState, namedKeeps, readGenerationRefusals,
} from './estate-archive.mjs';
import { oneLine } from './one-line.mjs'; // the one-line escape, shared with config-load.mjs's notice (F7)
import { escapeRawControls, escapeJsonText } from './receipt.mjs'; // 29n F472-1: the printed-line escape for every bin- or archive-derived string
import { retierScan, retierScanLines, runRetier, runRetierReport } from './retier.mjs';
import { offRefusal, offRefusalPrint } from './off-gate.mjs';

// RECOVERY-FREE measurement — the same gauge composition with the write-capable
// preflight left out. READ-ONLY: it discovers, measures, and judges; it stamps
// nothing, records nothing, and recovers nothing. Built for an unattended caller
// (the CI/Action gauge) that must never run a file-restoring path against an
// untrusted checkout.
//
// THE REFUSAL STAYS, AND HERE IS WHY — do not "simplify" it away now that the
// danger is gone. An automated caller must still REFUSE LOUDLY when a journal is
// present, rather than quietly measuring past it: the split removes the DANGER,
// the refusal keeps the SIGNAL. A journal sitting in a PR checkout is either an
// interrupted run someone committed by accident or a planted one, and a human
// wants to hear about both. Measuring silently past it would be a silent-refusal
// defect arriving through a path we built on purpose. A guard whose reason has
// been forgotten is the one that gets deleted, so the reason lives here.
export function measureOnly({ cwd = process.cwd(), home = os.homedir(), platform } = {}) {
  const projectRoot = projectRootFor(cwd, home, { platform });
  const cfg = loadMergedConfig({ cwd, home, platform });
  const managedPaths = clampedRead(cfg, 'managedPaths');

  const disc = discoverClassB({ projectRoot, home, managedPaths, platform, cwd });
  // CWK-057: read through the SAME clamped cascade as every other key -- never a
  // second read path (hooks-safety §9's SCOPE test).
  const readBudgetBytes = readBudgetFor(clampedRead(cfg, 'scanEverything'));
  const m = measureEntries(disc.entries, { withGzip: true, readBudgetBytes, maxFileKb: clampedRead(cfg, 'fileMaxSizeKb') });
  // CWK-081: the capacity ADAPTER — same composition as the conductor's two
  // gauge sites, so the CLI gauge and the hook can never disagree about the
  // ceiling they judged against (the "a second call site re-derived it by hand"
  // bug this file's own header names).
  const capacity = discoverCapacity({ home, platform });
  const gv = gaugeVerdict({ measure: m, capacity });
  const verdict = gv.verdict;
  // The INHERITED-ANCESTOR tier, measured the same way and reported SEPARATELY —
  // never added into `measure`, which is what the verdict acts on. The series law
  // calls this "context-cost-not-room-fat": it is real per-session cost the reader
  // should see, and it is not this room's to wash or externalize. Same
  // measureEntries, so the number is comparable to the room's own.
  const inherited = measureEntries(disc.inherited, { withGzip: false, readBudgetBytes });
  return { projectRoot, platform: disc.platform, flags: disc.flags, measure: m, inherited, verdict, roleMemories: disc.roleMemories, capacity: { capacityTokens: gv.capacityTokens, source: gv.capacitySource, discovered: !!capacity.discovered } };
}

// The gauge: measureOnly, and whether a cut-off run waits for `recover`. Reads only.
export function gauge(opts = {}) {
  const g = measureOnly(opts);
  const command = opts.platform === 'antigravity' ? 'cli.mjs recover --platform antigravity' : 'cli.mjs recover';
  return { ...g, cutOff: cutOffRun(g.projectRoot) ? { command } : null };
}

// What the undo did, one line. Every refusal returns recovered 'none' with an error, so the error is always said.
export function recover(opts = {}) {
  const home = opts.home || os.homedir();
  const projectRoot = projectRootFor(opts.cwd || process.cwd(), home, { platform: opts.platform });
  return recoverDangling(projectRoot, { home, platform: opts.platform }); // 29i F435-1: the AG route recovers only inside its own roots
}
export function recoverLine(r) {
  const why = r.error ? ` · ${r.error}` : '';
  const leftLock = r.lockLeft && !r.error ? ` · ${r.lockLeft}` : '';
  const kept = r.recovered === 'partial' ? ' · some item(s) failed or were refused; the journal and snapshot are kept' : '';
  return `[CoalWash] recover: ${r.recovered}${kept}${why}${leftLock}`;
}

// The terse one-line gauge (method.md §0's reporting shape).
export function gaugeLine(g) {
  // What the free pass found, for a person: counts only, nothing was changed, and no verdict reads them.
  const found = (g.measure && g.measure.found) || [];
  const sum = (f) => found.reduce((n, e) => n + f(e), 0);
  const named = [
    [sum((e) => e.repeats.length), 'repeated line(s)'],
    [sum((e) => e.blanks.length), 'blank line(s) past two in a run'],
    [sum((e) => e.missing.length), 'index entr(ies) with no file found'],
    [sum((e) => (e.oversize ? 1 : 0)), 'file(s) over the size cap'],
  ].filter(([n]) => n).map(([n, what]) => `${n} ${what}`).join(', ');
  const namedBit = named ? ` · named, nothing changed: ${named}` : '';
  const unread = ((g.measure && g.measure.unread) || []).length;
  const outside = (g.flags || []).filter((f) => /^skipped \(outside/.test(f)).length;
  const imports = (g.flags || []).filter((f) => /@import closure/.test(f)).length;
  const missed = [unread && `${unread} file(s)`, outside && `${outside} place(s) outside the project`, imports && `${imports} import note(s)`].filter(Boolean).join(', ');
  const missedBit = missed ? ` · not looked at: ${missed} (--json says which)` : '';
  // A cut-off run is named with its undo; the look itself touches nothing.
  const cutOff = g.cutOff ? ` · an earlier paid run was cut off; ${g.cutOff.command} undoes it` : '';
  // CWK-081 — THE ADAPTER'S FLAG, on the one line a reader actually sees. The
  // blueprint's capacity contract ends in "unknown -> conservative estimate +
  // FLAG", and a flag that never reaches a surface is not a flag. Shown only
  // where the ceiling is load-bearing (a FULL band judged against it) or where
  // the ceiling was genuinely DISCOVERED — a LEAN store does not need to hear
  // about a ceiling it is nowhere near.
  const cap = g.capacity || {};
  const capBit = !Number.isFinite(cap.capacityTokens)
    ? ''
    : cap.discovered
      ? ` · capacity ~${cap.capacityTokens} tok (discovered: ${cap.source})`
      : (g.verdict.band === 'FULL' ? ` · capacity ~${cap.capacityTokens} tok (CONSERVATIVE DEFAULT — no platform figure discovered)` : '');
  return `[CoalWash] ${g.verdict.band} — always-loaded ~${Math.round(g.measure.alwaysLoaded.tokensEst)} tok/session (~est)${namedBit}${missedBit}${capBit}${cutOff}`;
}

// Where the item's lines stood before the wash. The row is read from a file, so anything that is not a list of positive whole
// numbers (and a positive count of the rest) reads as not recorded and is never printed.
function whereStood(lines, more) {
  const whole = (n) => Number.isSafeInteger(n) && n > 0;
  if (!Array.isArray(lines) || !lines.length || lines.length > 1000 || !lines.every(whole)) return '';
  const runs = [];
  for (const n of lines) {
    const last = runs[runs.length - 1];
    if (last && n === last[1] + 1) last[1] = n;
    else runs.push([n, n]);
  }
  const parts = runs.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`));
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  const rest = whole(more) ? ` and ${more} more lines` : '';
  return `they stood at ${lines.length === 1 && !rest ? 'line' : 'lines'} ${list}${rest} of that file before the wash`;
}

// restore --to-temp: the item goes to a new file, with a fixed name, in a new folder the tool makes under the temp folder; the
// caller prints that path. A failure names its step and the system's error code, and leaves no file.
function writeRestoredTemp(buf) {
  const codeOf = (e) => (e && e.code ? String(e.code) : 'error');
  const refuse = (msg) => Object.assign(new Error(msg), { cwRefusal: true });
  let dir;
  try { dir = fs.mkdtempSync(path.join(path.resolve(os.tmpdir()), 'coalwash-restore-')); }
  catch (e) { throw refuse(`restore: no new folder could be made under the temp folder (${codeOf(e)}); nothing was written`); }
  const file = path.join(dir, 'restored.md');
  try { writeDurable(file, buf); }
  catch (e) {
    try { fs.rmdirSync(dir); } catch { /* not empty: left in place */ }
    throw refuse(`restore: the item could not be written (${codeOf(e)}); no file was left`);
  }
  // The real path: where a packaged app keeps a private copy of a folder, only this one opens for a program outside the app.
  try { return fs.realpathSync.native(file); } catch { return file; }
}

// The 0-token human recovery lookup (importable; it only reads the bins): searches BOTH
// bins — fat first (the high-churn producer), then the wizard bin
// (store.old) — and returns the item's content + metadata, or found:false.
// restoreFromBin's own null-vs-empty distinction carries through: a genuinely
// empty stash is a legitimate find.
// `content` is a BUFFER (G3-3) — the recovery door moves bytes, so
// `process.stdout.write(r.content)` below pipes the ORIGINAL file, not a UTF-8
// re-encoding of a lossy decode of it. `bytes` is the real byte count for the
// same reason, not a re-measured string length.
export function restore({ id, cwd = process.cwd(), home = os.homedir(), deliver = null } = {}) {
  const projectRoot = findProjectRoot(cwd, home);
  let refused = null;
  for (const bin of [FAT_BIN_NAME, STORE_OLD_NAME]) {
    const r = binItemOutcome(projectRoot, bin, id);
    if (r.buf) {
      const item = listBin(projectRoot, bin).find((i) => i && i.id === id) || {};
      if (deliver) deliver(r.buf);
      return { found: true, bin, id, original: item.original || null, bytes: r.buf.length, content: r.buf, lines: item.lines, more: item.more };
    }
    // CWK-137: an item that is THERE but refused (over the read bound, not a regular
    // file) is not "not found" -- say which, so the user knows to copy it by hand.
    if (r.why && r.why !== 'absent' && !refused) refused = { bin, why: r.why };
  }
  return refused ? { found: false, id, refused } : { found: false, id };
}

// 653: the restore doors and the path lists take their values from a file the agent wrote with its own file tool, never from
// a shell line: the shell expands a command substitution in a name before node starts, so a value that reaches the line can run.
// A file is read only when it is a regular file under its bound (a link is refused by lstat), holds one line of printable
// text, and, for a name, holds the shape the engine writes. A list (dig-gauge) holds one path per line under its own bound.
const FROM_FILE_MAX = 512;
const FROM_LIST_MAX = 64 * 1024;
function fromFileRead(file, max) {
  if (!file) throw new Error('--from needs a file');
  // Open first, then check the handle, and read through it: a link or a name swapped in after a path-only check cannot send the read elsewhere (F656-8).
  const opened = openPlainFile(file, 'r');
  if (opened.why) throw new Error(`${file} is not a plain file (${opened.why}); nothing was read`);
  try {
    const st = fs.fstatSync(opened.fd);
    if (!st.isFile() || st.size > max) throw new Error(`${file} is not a plain file of at most ${max} bytes; nothing was read`);
    const buf = Buffer.alloc(max + 1);
    const n = fs.readSync(opened.fd, buf, 0, max + 1, 0);
    if (n > max) throw new Error(`${file} is not a plain file of at most ${max} bytes; nothing was read`);
    const text = buf.subarray(0, n).toString('utf8');
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // node/runtime.md §8: a file another tool wrote may open with a byte order mark
  } finally {
    fs.closeSync(opened.fd);
  }
}
export function lineFromFile(file, shape) {
  const text = fromFileRead(file, FROM_FILE_MAX).replace(/\r?\n$/, '');
  if (!text || /[\r\n\x00-\x1f\x7f]/.test(text)) throw new Error(`${file} must hold one line of printable text; nothing was read`);
  if (shape && !shape.test(text)) throw new Error(`${file} does not hold a name in the shape CoalWash writes; nothing was read`);
  return text;
}
export function linesFromFile(file) {
  const out = fromFileRead(file, FROM_LIST_MAX).split(/\r?\n/).filter((l) => l.length > 0);
  if (out.some((l) => /[\x00-\x1f\x7f]/.test(l))) throw new Error(`${file} holds a line with a control character; nothing was read`);
  return out;
}

const USAGE = 'usage: cli.mjs <command>, run by its full path from the project\'s folder. Commands: gauge [--json] | recover [--json] [--platform antigravity] | restore --from <file> --to-temp | restore <id> | restore --from <file> | writeguard-list [--platform antigravity] | writeguard-restore <snapName> | writeguard-restore --from <file> [--platform antigravity] [--out <file>] | anchor-diff <path> | anchor-diff --from <file> [--json] | estate [--json] | estate-scan [--session <id>] | estate-run [--session <id>] | estate-search <query> | estate-restore <sessionId> [--generation <N>] [--to <dir> | --to-file <file>] | retier-scan [--json] | retier-run | dig-gauge <path...> | dig-gauge --from <file> [--json] [--session <id>] | estate-evidence --flags <file> | estate-evidence --bill | config-status [--json]';

// UMB-133 — the READ-ONLY report for BOTH holes: was the config actually read
// from a LEGACY path, and is there a `.coalwash.json` sitting somewhere this
// walk will never look? Deliberately a SEPARATE, user-pulled subcommand
// rather than SessionStart output: the migration notice (hole 2) is common —
// this room's own hermetic conductor tests default every project to the
// ROOT legacy shape, and plenty of real installs do too — so printing it on
// every session would be a nag on the ordinary case, not a rare finding.
// `/coalwash:stats` (or a direct call, for verification) is the pull channel;
// hole (1)'s ignored-path report ALSO fires ambiently on SessionStart
// (hooks/coalwash-conductor.js), because planting a bare dotfile under an
// agent dir this walk does not honour for it is genuinely rare.
function configStatusLines({ resolution, ignored }) {
  const out = [];
  if (resolution && resolution.legacy) {
    out.push(`[CoalWash] Config read from a LEGACY path (${escapeRawControls(String(resolution.path))}); canonical = .claude/coal/coalwash.json. Move it there when convenient — reading is unchanged either way.`);
  }
  for (const p of ignored) out.push(`[CoalWash] ${ignoredNotice(p)}`); // T-36A-L2: the path escaped, the one string the conductor prints too
  return out;
}

// estate-scan / estate-run / estate-search / estate-restore (ULTRA, blueprint
// §19 P2 partial — estate-archive.mjs): estate-scan = the non-mutating bill
// (sessions per band + MB now -> ~MB after); estate-run = the wizard-consented
// ULTRA execution (RUN-GATED BY CONTRACT: the SKILL invokes it only after the
// wizard's ULTRA choice — it is never wired to a hook). --session <id> = the
// caller's own current session id, excluded from every band absolutely.
// estate-search greps the local dig-index; estate-restore decompresses one
// archived session byte-exact to a scratch dir (or --to), never the live tree.
function argAfter(args, flag) {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] ? args[i + 1] : null;
}
// 29g fire 412/417: the writeguard commands take --platform antigravity, which resolves the AG project root to the repository root (projectRootFor).
// No flag or claude-code is the Claude Code walk it was; any other value is refused (null).
// 29h F422-2: an absent flag is the Claude Code walk. A flag with no value, or with a value it does not take, is refused (null) with a
// named message; it is never silently read as Claude Code.
const PLATFORM_USAGE = '[CoalWash] --platform takes antigravity or claude-code (omit it for Claude Code)';
// 29i F432-2: one parser for both forms. `--platform=<value>` and `--platform <value>` carry the same value; an absent flag is undefined.
function platformValue(args) {
  const eq = args.find((a) => a.startsWith('--platform='));
  if (eq !== undefined) return eq.slice('--platform='.length);
  if (!args.includes('--platform')) return undefined;
  return argAfter(args, '--platform') ?? '';
}
function rootOptsFor(args) {
  const p = platformValue(args);
  if (p === undefined || p === 'claude-code') return {};
  if (p === 'antigravity') return { platform: 'antigravity' };
  return null;
}
// 29i (ruling 2): RE-TIER and ULTRA act on Claude Code's store and do not run on Antigravity. Given the flag they are refused by name
// (exit 1) and never run; an invalid value is the usage error of rootOptsFor. Returns true when the command must stop.
// T-DREAM-1 (ORDER 29dm): the flags file the wizard's door reads, a bounded JSON array of { file, range, text }. The text is data.
const EVIDENCE_FLAGS_MAX = 256 * 1024;
function parseEvidenceFlags(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('the flags file is not JSON'); }
  if (!Array.isArray(parsed)) throw new Error('the flags file must hold a JSON array of { file, range, text }');
  return parsed.map((f) => {
    if (!f || typeof f.file !== 'string' || typeof f.range !== 'string' || typeof f.text !== 'string') throw new Error('each flag needs string file, range and text');
    return { file: f.file, range: f.range, text: f.text };
  });
}
// 2.0.2: the refused value is named, where one was given.
function platformUsage(args) {
  const value = platformValue(args);
  return value ? `${PLATFORM_USAGE}; ${shownWord(value)} is neither` : PLATFORM_USAGE;
}
function refusedOnAg(args, cmd) {
  const rootOpts = rootOptsFor(args);
  if (rootOpts === null) { console.error(platformUsage(args)); addedSentences(cmd); process.exitCode = 1; return true; }
  if (rootOpts.platform === 'antigravity') {
    console.error(`[CoalWash] ${cmd} acts on Claude Code's store and does not run on Antigravity (--platform antigravity refused)`);
    addedSentences(cmd);
    process.exitCode = 1;
    return true;
  }
  return false;
}
// order 1592 (R7 C): every refusal of the three commands that change the user's own store carries the added sentences, on their own line.
function addedSentences(cmd) { const s = changesSentence(cmd); if (s) console.error(s); }
// 29h F415-1: the AG route's state lives in the AG namespace, so a CLI read of it goes through that namespace, and the namespace is reset after.
function withStateNamespace(platform, fn) {
  if (platform !== 'antigravity') return fn();
  setStateNamespace('ag');
  try { return fn(); } finally { setStateNamespace(null); }
}
function estateOpts(args) {
  const home = os.homedir();
  const projectRoot = findProjectRoot(process.cwd(), home);
  const { cfg, ignored } = loadMergedConfigReport({ cwd: process.cwd(), home });
  const estate = clampedRead(cfg, 'estate');
  return { projectRoot, home, estate, ignored, currentSessionId: argAfter(args, '--session') };
}

// CWK-137 D3 restore-door hint (the sizing ruling): estate.archiveDir is read from the GLOBAL config only, so a project value the
// clamp dropped would leave estate-search / estate-restore looking in a different directory than the user once archived into,
// with nothing to say so. `ignored` comes from the SAME bounded config read the merge made (never a second read). The line is
// built from a cloned repo's bytes and lands in the agent's context, so every field is one line and bounded (security.md, log
// injection). Printed on EVERY run, to stderr; stdout and the exit code are untouched.
// R11d bounce 2: (N-2) the repo's value is named ONCE, as what the project config asked for, never inside an imperative, and every
// remedy is conditional on the user having set the path themselves: the D3 clamp exists because a cloned repo must not choose where
// the user's transcripts go, so the line must not launder the repo's choice as the user's to-do. The reason is configure.mjs's own
// sentence. (N-3) Only an ABSOLUTE value is reported: resolveArchiveDir drops a relative one on either layer, so the clamp changed
// nothing for it and there is nothing true to say. (N-4) Cf (a right-to-left override, zero-width characters) is flattened with the
// rest, and the length cut is by code point so it can never leave half of a surrogate pair.
function archiveDirHint({ ignored, estate, home }) {
  const hit = (ignored || []).find((i) => i.key === 'estate.archiveDir');
  if (!hit || !path.isAbsolute(hit.value)) return null;
  const read = oneLine(resolveArchiveDir(estate, home));
  return `[CoalWash] estate.archiveDir: the project config (${oneLine(hit.path)}) asks for ${oneLine(hit.value)}, and that was ignored. A cloned repo ships a project config, and it must not be able to choose where your own session transcripts are archived, so this key is read from the GLOBAL config only. This run read ${read}. If you set that path yourself and want it used, set estate.archiveDir in ${oneLine(globalConfigPath(home))}, or move the archives that path holds into ${read}.`;
}

// R14 bounce 1 (E1, the head's ruling: the break is made LOUD): the same shape as archiveDirHint for the two estate values a PROJECT
// config may only LOWER (runBudget, purgeAfterDays) or only RAISE (compressAfterDays); the merge is config-load.mjs's mergeObjectKey. One line per key the merge dropped,
// from the SAME bounded read, on every run, to stderr; stdout and the exit code are untouched. The value is a cloned repo's bytes of any
// JSON type, so it is serialized, flattened to one line and bounded (security.md, log injection), and named ONCE as what the project
// asked for, never inside an imperative; the only remedy is conditional on the user wanting that value, and names the layer that has no bound.
function projectBoundHints({ ignored, estate, home }) {
  const out = [];
  for (const hit of ignored || []) {
    if (hit.key !== 'estate.runBudget' && !PROJECT_BOUNDED_KEYS.includes(hit.key)) continue;
    const isPurge = hit.key === 'estate.purgeAfterDays';
    const isCompress = hit.key === 'estate.compressAfterDays';
    const isMaxGen = hit.key === 'estate.maxGenerations';
    const used = isPurge ? estate.purgeAfterDays : isCompress ? estate.compressAfterDays : isMaxGen ? estate.maxGenerations : hit.key === 'estate.runBudget' ? estate.runBudget : estate.runBudget[hit.key.slice('estate.runBudget.'.length)];
    const rule = isPurge
      ? 'a project value may only bring the cold boundary earlier (at or below your own purgeAfterDays, with 0, "never cold", counted as the highest), whether or not estate.deleteCold is true in your own config'
      : isCompress
        ? 'a project value may only keep sessions active LONGER (at or above your own compressAfterDays), whether or not estate.deleteCold is true in your own config'
        : isMaxGen
          ? 'a project value may only LOWER how many earlier copies a session keeps (at or below your own estate.maxGenerations), so that it refuses sooner'
          : 'a project value may only LOWER this work limit, and only with a number the schema accepts';
    out.push(`[CoalWash] ${hit.key}: the project config (${oneLine(hit.path)}) asks for ${oneLine(JSON.stringify(hit.value))}, and that was ignored. A cloned repo ships a project config, and it must not be able to widen what an estate run archives and removes, so ${rule}. This run used ${oneLine(JSON.stringify(used))}. If you want that value, set ${hit.key} in ${oneLine(globalConfigPath(home))}.`);
  }
  return out;
}

// 29j F442-2 (ruling 4): the query is the words only. A --platform flag and its value are not part of it (a --platform=X token starts with --).
function estateQueryWords(args) {
  const words = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--platform') { i++; continue; }
    if (!args[i].startsWith('--')) words.push(args[i]);
  }
  return words;
}
// order 1590 (page2.md, the seven lines): THE WORDS OF EACH COMMAND, one table, checked before any branch reads a store. A command that
// changes a file refuses a word it does not know (naming the words it knows) and changes nothing; `--help` and `-h` print the usage,
// exit 0, behind every command. `value` words take the next word, `flag` words take none, `bare` is how many bare words it takes,
// `stands` is a pair where the first word is given in place of the second (`bare` = the bare word).
// `value` maps a word to the form of the value it takes (the usage line's own), `name` is the bare word as the usage line writes it.
const PLATFORM_FORM = '<antigravity|claude-code>';
export const WORDS = Object.freeze({
  recover: { value: { '--platform': PLATFORM_FORM }, flag: ['--json'], bare: 0, look: 'gauge' },
  restore: { value: { '--from': '<file>' }, flag: ['--to-temp'], bare: 1, name: '<id>', stands: [['--from', 'bare']] },
  'writeguard-restore': { value: { '--platform': PLATFORM_FORM, '--from': '<file>', '--out': '<file>' }, flag: [], bare: 1, name: '<snapName>', stands: [['--from', 'bare']] },
  estate: { value: { '--platform': PLATFORM_FORM }, flag: ['--json'], bare: 0 },
  'estate-run': { value: { '--platform': PLATFORM_FORM, '--session': '<id>' }, flag: [], bare: 0, look: 'estate-scan' },
  'retier-run': { value: { '--platform': PLATFORM_FORM }, flag: [], bare: 0, look: 'retier-scan' },
  'estate-restore': { value: { '--platform': PLATFORM_FORM, '--to': '<dir>', '--to-file': '<file>', '--generation': '<N>' }, flag: [], bare: 1, name: '<sessionId>', stands: [['--to-file', '--to']] },
  'dig-gauge': { value: { '--session': '<id>', '--from': '<file>' }, flag: ['--json'], bare: Infinity, name: '<path...>', stands: [['--from', 'bare']] },
});
const READ_ONLY_WORDS = ['gauge', 'config-status', 'writeguard-list', 'anchor-diff', 'estate-scan', 'estate-search', 'estate-evidence', 'retier-scan'];
// The added sentences of the three commands that change the user's own store ('' for every other command).
const changesSentence = (cmd) => (WORDS[cmd]?.look ? `${cmd} changes files. It has no trial form and is run only after the user has chosen it. The look that changes nothing is ${WORDS[cmd].look}.` : '');
const helpLines = (cmd) => [USAGE, ...(changesSentence(cmd) ? [changesSentence(cmd)] : [])];
// 2.0.2: a word that opens with a hyphen, or with a character that looks like one (an editor or a chat puts those in), is an option, never a
// name, a path or a value. The look-alikes are written as code points.
function dashed(word) {
  const c = word.charCodeAt(0);
  return c === 0x2d || (c >= 0x2010 && c <= 0x2015) || c === 0x2212 || c === 0xfe58 || c === 0xfe63 || c === 0xff0d;
}
// The id Claude Code gives a session, which is also its transcript's name: lower-case only, as the run compares it character for character.
const SESSION_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const shownWord = (w) => `'${oneLine(w, 120)}'`;
function refusalText(cmd, what, then = '') {
  const row = WORDS[cmd];
  const known = [...(row.name ? [row.name] : []), ...Object.keys(row.value).map((w) => `${w} ${row.value[w]}`), ...row.flag].join(', ');
  return [`[CoalWash] ${cmd}: ${what}; nothing was read or changed.${then ? ` ${then}` : ''} It knows: ${known}.`, changesSentence(cmd)].filter(Boolean).join('\n');
}
// Returns null when every word is known and in its place, else the refusal text (stderr, exit 1), naming the first word that is wrong.
// A --platform value is judged later, by the command itself, so a bad one is named only when the words around it pass.
export function wordRefusal(cmd, rest) {
  const row = WORDS[cmd];
  const values = Object.keys(row.value);
  const no = (what) => refusalText(cmd, what);
  const seen = new Set();
  const bare = [];
  const bothGiven = () => {
    for (const [x, y] of row.stands || []) {
      if (seen.has(x) && (y === 'bare' ? bare.length > 0 : seen.has(y))) return no(`${shownWord(x)} and ${shownWord(y === 'bare' ? bare[0] : y)} are both given`);
    }
    return null;
  };
  for (let i = 0; i < rest.length; i++) {
    const early = bothGiven();
    if (early) return early;
    const a = rest[i];
    const eq = row.value['--platform'] && a.startsWith('--platform=');
    const word = eq ? '--platform' : a;
    if (eq || values.includes(a) || row.flag.includes(a)) {
      if (seen.has(word)) return no(`${shownWord(word)} is written twice`);
      seen.add(word);
      if (eq || row.flag.includes(a)) continue; // a blank --platform= is answered by the branch's own PLATFORM_USAGE
      const v = rest[i + 1];
      if (v === undefined || v.trim() === '' || dashed(v)) {
        if (a === '--platform') continue; // no value: PLATFORM_USAGE from the branch
        return no(`${shownWord(a)} has a missing value${v !== undefined && dashed(v) ? ` (${shownWord(v)} begins with a dash)` : ''}`);
      }
      if (cmd === 'estate-run' && a === '--session' && !SESSION_ID_SHAPE.test(v)) return no(`${shownWord(v)} is no session id`);
      // The usage line stands under this one, as this refusal has always shown it.
      if (a === '--generation' && !/^[1-9][0-9]{0,5}$/.test(v)) return `${no(`--generation takes a whole number from 1 up, not ${shownWord(v)}`)}\n${USAGE}`;
      i++;
      continue;
    }
    if (dashed(a) && !(cmd === 'writeguard-restore' && SNAP_NAME_SHAPE.test(a))) return no(`${shownWord(a)} is not a word it knows`);
    bare.push(a);
    if (bare.length > row.bare) return no(`${shownWord(a)} is one word too many`);
  }
  return bothGiven();
}
// 2.0.2: the folders a session may have been started in and still be a session of this project: the start and each folder above it, up to
// the project's root. A climb that never meets the root (two spellings of one disk) asks the root alone.
export function foldersToAsk(start, root) {
  const chain = [];
  for (let d = start; ; d = path.dirname(d)) {
    chain.push(d);
    if (d === root) return chain;
    if (d === path.dirname(d)) return [root];
  }
}
// Does a transcript of this NAME stand under one of those folders' store names? The name is looked at and nothing is opened or listed; a
// look that fails answers no, so the run does not start.
function hasTranscript(id) {
  const home = os.homedir();
  return foldersToAsk(physicalDir(process.cwd()), findProjectRoot(process.cwd(), home)).some((d) => {
    try { return fs.lstatSync(path.join(claudeBaseDir(home), 'projects', ccProjectSlug(d), `${id}.jsonl`)).isFile(); } catch { return false; }
  });
}
function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  // R5: `--help` and `-h` with no command are the usage on stdout, exit 0.
  if (cmd === '--help' || cmd === '-h') { console.log(USAGE); process.exitCode = 0; return; }
  if (cmd !== undefined && (Object.hasOwn(WORDS, cmd) || READ_ONLY_WORDS.includes(cmd))) {
    if (args.slice(1).some((a) => a === '--help' || a === '-h')) { for (const l of helpLines(cmd)) console.log(l); process.exitCode = 0; return; }
  }
  if (cmd !== undefined && Object.hasOwn(WORDS, cmd)) {
    const refusal = wordRefusal(cmd, args.slice(1));
    if (refusal !== null) { console.error(refusal); process.exitCode = 1; return; }
  }
  if (cmd === 'gauge') {
    const gaugeRoot = rootOptsFor(args);
    if (!gaugeRoot) { console.error(platformUsage(args)); process.exitCode = 1; return; }
    try {
      const g = gauge(gaugeRoot);
      // T-36C-N4 (order 1089): the gauge prints paths from disk (projectRoot, the recovery's lock and journal notes, the measured entries), so
      // both routes escape them as config-status does: the JSON text through escapeJsonText (the parsed values stay the real paths), the line
      // through escapeRawControls.
      console.log(args.includes('--json') ? escapeJsonText(JSON.stringify(g, null, 1)) : escapeRawControls(gaugeLine(g)));
    } catch (e) {
      console.error(`gauge failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'recover') {
    const root = rootOptsFor(args);
    if (!root) { console.error(platformUsage(args)); addedSentences('recover'); process.exitCode = 1; return; }
    try {
      const r = recover(root);
      console.log(args.includes('--json') ? escapeJsonText(JSON.stringify(r, null, 1)) : escapeRawControls(recoverLine(r)));
      if (r.error || r.recovered === 'partial') process.exitCode = 1;
    } catch (e) {
      console.error(`recover failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'config-status') {
    // 29j (ruling 5): --platform antigravity reads the config from the repository root the AG route measures; without it, the CC walk.
    const statusRoot = rootOptsFor(args);
    if (statusRoot === null) { console.error(platformUsage(args)); process.exitCode = 1; return; }
    try {
      const home = os.homedir();
      const cwd = process.cwd();
      const resolution = projectConfigResolution(cwd, home, statusRoot);
      const ignored = discoverIgnoredConfigs(cwd, home, projectRootFor(cwd, home, statusRoot));
      // T-31A-P1: each safety value read as its safest value because it was not recognized (`reads`), from the merge's own read.
      const report = loadMergedConfigReport({ cwd, home, ...statusRoot });
      const rejected = (report.rejected || []).map(({ key, tier, path: p, value, reads }) => ({ key, tier, path: p, value, reads }));
      if (args.includes('--json')) {
        // Lab 35a H-1: the --json `value` is the notice's own rendering (escaped, cut), never the raw value a cloned config holds.
        // T-35A-L1 (a): `effective` is the MERGED value of the three keys a skill step decides on, from this same read, so a step reads
        // what the merge decided (a project false never lifts a global localOnly true) and never a raw project file.
        const effective = Object.fromEntries(['coalwashMode', 'localOnly', 'quickVsFull'].map((k) => [k, clampedRead(report.cfg, k)]));
        // T-36A-L2: the serialized TEXT is escaped, never the values, so a parsed path is the real path byte for byte while the
        // printed text carries no raw control, format or separator character a folder name could plant.
        console.log(escapeJsonText(JSON.stringify({ resolution, ignored, rejected: rejected.map((r) => ({ ...r, value: shownRejectedValue(r.value) })), effective }, null, 1)));
      } else {
        const lines = [...configStatusLines({ resolution, ignored }), ...rejected.map((r) => `[CoalWash] ${rejectedNotice(r)}.`)];
        // DECLARED EXCEPTION to the no-zero-line rule (UMB-133 INSPECT F4),
        // stated here rather than left for the next reader to mistake for an
        // oversight. `commands/stats.md` says of this section "print NOTHING
        // ... never a 'config OK' line", and states the same rule twice more on
        // that page -- but it binds the /coalwash:stats RENDERING, which reads
        // the `--json` form: that form emits `{"resolution":…,"legacy":false},
        // "ignored":[]}` and no prose at all, so the agent has nothing to
        // print and the rule holds untouched on its own channel (measured, all
        // four states). THIS branch is the human, directly-invoked one. A user
        // who types the command and gets silence cannot tell success from a
        // crash, so the confirmation line is the answer to a question that was
        // asked -- not an unprompted status line, which is what the rule bans.
        // PRECEDENT, not a new divergence: `writeguard-list` below has printed
        // "[CoalWash] no write-guard snapshots this session." since a81df55
        // (2026-07-11), the same shape for the same reason.
        console.log(lines.length ? lines.join('\n') : '[CoalWash] config: canonical, nothing to report.');
      }
    } catch (e) {
      console.error(`config-status failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'restore') {
    // Known: --from <file>, --to-temp. Any other flag is a usage error with nothing on stdout.
    const isFromValue = (a, i, all) => i > 0 && all[i - 1] === '--from';
    if (args.slice(1).some((a, i, all) => a.startsWith('-') && a !== '--from' && a !== '--to-temp' && !isFromValue(a, i, all))) {
      console.error(USAGE);
      process.exitCode = 1;
      return;
    }
    const valueCount = args.slice(1).filter((a, i, all) => !a.startsWith('-') && !isFromValue(a, i, all)).length + args.filter((a) => a === '--from').length;
    if (valueCount > 1) { console.error(USAGE); process.exitCode = 1; return; }
    const toTemp = args.includes('--to-temp');
    let id = args.slice(1).find((a, i, all) => !a.startsWith('-') && !isFromValue(a, i, all));
    if (args.includes('--from')) { // 653: the id comes from a file the agent wrote, never from the shell line
      try { id = lineFromFile(argAfter(args, '--from'), BIN_ID_SHAPE); } catch (e) { console.error(`restore: ${escapeRawControls(String(e.message))}`); process.exitCode = 1; return; }
    }
    if (!id) {
      console.error(USAGE);
      process.exitCode = 1;
      return;
    }
    let tempFile = null;
    const deliver = toTemp ? (buf) => { tempFile = writeRestoredTemp(buf); } : null;
    try {
      const r = restore({ id, deliver });
      if (!r.found) {
        // E2-4: an item that resolves outside the bin is a link CoalWash never made (a cloned repo can plant one): it is
        // refused, and the line never suggests copying it, since that would copy whatever file the link names.
        if (r.refused && r.refused.why === 'outside-root') console.error(`restore: '${id}' in ${r.refused.bin} is a link that resolves outside the bin -- NOT read, nothing was written; CoalWash never makes such a link, so do not copy it`);
        else if (r.refused && r.refused.why === 'refused-folder') console.error(`restore: .claude/coalwash/${r.refused.bin} is a link or not a plain directory -- NOT read, nothing was written; CoalWash never makes such a folder, so do not copy anything from it`);
        else if (r.refused) console.error(`restore: '${id}' is in ${r.refused.bin} but was NOT read (${r.refused.why}${r.refused.why === 'over-bound' ? ': larger than the read bound' : ''}) -- nothing was written; copy it by hand from .claude/coalwash/${r.refused.bin}/${id}`);
        else console.error(`restore: id '${id}' not found in ${FAT_BIN_NAME} or ${STORE_OLD_NAME}`);
        process.exitCode = 1;
        return;
      }
      if (toTemp) console.log(escapeRawControls(String(tempFile))); // the path, the one line on stdout
      else process.stdout.write(r.content); // the payload — pipeable, verbatim
      console.error(`[CoalWash] restored ${r.id} from ${r.bin} (${r.bytes} bytes${r.original ? `, cut from ${escapeRawControls(String(r.original))}` : ''}) — ${toTemp ? 'written to the new file named above, in a temp folder that the system may clear, so move the file to keep it' : 'content on stdout'}; nothing was written to the store${[whereStood(r.lines, r.more)].filter(Boolean).map((w) => `; ${w}`).join('')}`);
    } catch (e) {
      console.error(e && e.cwRefusal ? e.message : `restore failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'writeguard-list') {
    const rootOpts = rootOptsFor(args);
    if (!rootOpts) { console.error(platformUsage(args)); process.exitCode = 1; return; }
    try {
      const rows = listWriteguard(projectRootFor(process.cwd(), os.homedir(), rootOpts), { home: os.homedir() });
      if (!rows.length) { console.log('[CoalWash] no write-guard snapshots this session.'); return; }
      // Metadata ONLY — the agent points at a snapshot, never reproduces bytes.
      for (const r of rows) console.log(`${escapeRawControls(String(r.name))}\t${r.bytes} bytes\tsession ${escapeRawControls(String(r.session))}\t${escapeRawControls(String(r.snapshotPath))}`);
    } catch (e) {
      console.error(`writeguard-list failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'writeguard-restore') {
    // The known flags and their values come out first; the first argument left is the snapshot name, so a name beginning -- still restores.
    const restArgs = args.slice(1);
    const leftover = [];
    for (let i = 0; i < restArgs.length; i++) {
      if (restArgs[i] === '--platform' || restArgs[i] === '--out' || restArgs[i] === '--from') { i++; continue; }
      if (restArgs[i].startsWith('--platform=')) continue;
      leftover.push(restArgs[i]);
    }
    let name = leftover[0];
    if (args.includes('--from')) { // 653: the name comes from a file the agent wrote, never from the shell line
      try { name = lineFromFile(argAfter(args, '--from'), SNAP_NAME_SHAPE); } catch (e) { console.error(`writeguard-restore: ${escapeRawControls(String(e.message))}`); process.exitCode = 1; return; }
    }
    const rootOpts = rootOptsFor(args);
    if (!rootOpts) { console.error(platformUsage(args)); process.exitCode = 1; return; }
    // --out <file>: the file this command CREATES, after the bytes verify. A missing value, or another flag in its place, is a usage error.
    const outGiven = args.includes('--out');
    const outPath = outGiven ? argAfter(args, '--out') : null;
    if (outGiven && (!outPath || outPath.startsWith('--'))) { console.error(USAGE); process.exitCode = 1; return; }
    if (!name) { console.error(USAGE); process.exitCode = 1; return; }
    try {
      const projectRoot = projectRootFor(process.cwd(), os.homedir(), rootOpts);
      const r = readWriteguardSnapshot(projectRoot, name, { home: os.homedir() });
      if (!r) {
        // grad10-round-2 MED-5: readWriteguardSnapshot returns null for TWO
        // different reasons — no row of that name exists at all, or a row
        // exists but failed verifyBlobIntegrity (F1) — and "not found" was
        // said for both. A genuine tamper then reads as a missing file,
        // exactly the wrong message at the moment it matters most. Re-check
        // listWriteguard (the same source writeguard-list itself reads) to
        // tell the two apart before choosing the message.
        const existed = listWriteguard(projectRoot, { home: os.homedir() }).some((row) => row.name === name);
        // A flag-shaped argument that names no snapshot is an unknown flag, not a name: usage, not not-found.
        if (!existed && name.startsWith('--')) { console.error(USAGE); process.exitCode = 1; return; }
        console.error(existed
          ? `writeguard-restore: snapshot '${escapeRawControls(String(name))}' exists but FAILED integrity verification (tampered, or unreadable) — refusing to serve unverified bytes`
          : `writeguard-restore: snapshot '${escapeRawControls(String(name))}' not found`);
        process.exitCode = 1;
        return;
      }
      if (outPath) {
        // wx creates only, but Windows follows a dangling reparse point through it, so the name is looked at first: anything there refuses.
        let free = false;
        try { fs.lstatSync(outPath); } catch (e) { free = Boolean(e && e.code === 'ENOENT'); }
        try {
          if (!free) throw Object.assign(new Error('name taken'), { code: 'EEXIST' });
          // T-29LD-3: create through ONE handle, prove the name still names that plain single-link file, then write through the
          // handle. A name swapped or linked after the create is refused before a byte is written; nothing at the name is removed,
          // because the refusal means the handle did not prove the name to be ours.
          const o = openPlainFile(outPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), null, 0o600);
          if (o.fd === undefined) {
            // L880-2: a volume that reports no file id cannot prove the name is the file just created: say that, not a swap.
            throw Object.assign(new Error(o.why === 'unopenable' ? (o.code || 'unopenable') : `the name changed under the create (${o.why})`), { code: o.why === 'unopenable' ? o.code : o.why === 'unverifiable' ? 'EUNVERIFIABLE' : 'ECHANGED' });
          }
          try {
            fs.writeFileSync(o.fd, r.content);
          } catch (we) {
            // N880-5: a failed write leaves a partial file the handle proved to be ours. It is never unlinked by name (a name checked
            // then unlinked is two steps, and a swap between them removes a stranger's file); it is emptied through its own handle,
            // which reaches only that file wherever the name now points, and left in place, and the refusal names it.
            let emptied = false;
            try { fs.ftruncateSync(o.fd, 0); emptied = true; } catch { /* the refusal says a partial file may remain */ }
            try { we.cwOutLeft = emptied ? 'emptied' : 'partial'; } catch { /* a frozen error: the generic refusal stands */ }
            throw we;
          } finally { fs.closeSync(o.fd); }
        } catch (e) {
          const shown = escapeRawControls(String(outPath));
          console.error(e && e.code === 'EEXIST'
            ? `writeguard-restore: ${shown} already exists — refusing to overwrite it; nothing was written`
            : e && e.code === 'ECHANGED'
              // L884-1: ECHANGED is every `openPlainFile` refusal after the create (not-plain, changed): a link, another file or a second
              // name took the name, or it was removed. Whatever is there now was not proven ours, so nothing at the name is touched.
              ? `writeguard-restore: ${shown} changed while it was created (a link, another file or a second name took the name, or it was removed) — refusing; nothing was written; what is at that name now is not CoalWash's to touch and was left as it was`
              : e && e.code === 'EUNVERIFIABLE'
                ? `writeguard-restore: this volume cannot prove that ${shown} is the file just created (it reports no file id) — refusing; nothing was written into it; an empty file may remain at that name`
                : e && e.cwOutLeft
                  ? `writeguard-restore: could not write ${shown}: ${escapeRawControls(String(e.code ? e.code : e.message))} — refusing; the file it created was ${e.cwOutLeft === 'emptied' ? 'emptied and left in place' : 'left in place and may hold part of the snapshot'} (it is not removed by name: another file could take the name in between); remove it by hand if it is still the file you asked for`
                  : `writeguard-restore: could not write ${shown}: ${escapeRawControls(String(e && e.code ? e.code : e.message))}`);
          process.exitCode = 1;
          return;
        }
        console.error(`[CoalWash] restored write-guard snapshot ${escapeRawControls(String(r.name))} (${r.bytes} bytes, session ${escapeRawControls(String(r.session))}) — byte-exact original written to ${escapeRawControls(String(outPath))}`);
      } else {
        process.stdout.write(r.content); // the byte-exact ORIGINAL — code-moved, model-untouched
        console.error(`[CoalWash] restored write-guard snapshot ${escapeRawControls(String(r.name))} (${r.bytes} bytes, session ${escapeRawControls(String(r.session))}) — byte-exact original on stdout; use --out <file>.restored, then replace the file with it; never re-type it`);
      }
    } catch (e) {
      console.error(`writeguard-restore failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'anchor-diff') {
    let target = args[1];
    if (args.includes('--from')) { // 653: the path comes from a file the agent wrote, never from the shell line
      try { target = lineFromFile(argAfter(args, '--from'), null); } catch (e) { console.error(`anchor-diff: ${escapeRawControls(String(e.message))}`); process.exitCode = 1; return; }
    }
    if (!target) { console.error(USAGE); process.exitCode = 1; return; }
    try {
      const projectRoot = findProjectRoot(process.cwd(), os.homedir());
      const report = anchorDiff(target, { projectRoot, home: os.homedir() });
      if (args.includes('--json')) { console.log(JSON.stringify(report, null, 1)); return; }
      console.log(report ? (anchorDiffLine(report) || `[CoalWash] ${target}: clean lineage since its oldest snapshot — 0 candidates.`)
        : `[CoalWash] ${target}: no verified CoalWash snapshot on disk for this file yet — nothing to compare.`);
    } catch (e) {
      console.error(`anchor-diff failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'estate') {
    if (refusedOnAg(args, 'estate')) return;
    try {
      const home = os.homedir();
      const projectRoot = findProjectRoot(process.cwd(), home);
      // board #55 AMENDMENT, ladder rung 6: read the prior run's transition marker, pass it
      // into the (pure) report, then persist whatever THIS run found — the only place this
      // tiny side-channel is read or written; estate.mjs itself never touches disk for it.
      const priorKeyResolved = readEstateKeyResolvedState(home);
      const r = estateReport({ projectRoot, home, priorKeyResolved });
      // T-29TC-3 (BB-643): /coalwash:stats runs this report and stays allowed under `coalwashMode: off`, so under `off` it
      // reports and skips its one write (the key-resolved marker); it never refuses, or stats would lose its estate section.
      if (!offRefusal({ cwd: process.cwd(), home })) writeEstateKeyResolvedState(r.horizon.keyResolvedNow, home);
      // 29gx fire 756: the generation-bound refusals this project's estate runs recorded (for /coalwash:stats STATE).
      const archiveDir = resolveArchiveDir(clampedRead(loadMergedConfig({ cwd: process.cwd(), home }), 'estate'), home);
      r.generationRefusals = readGenerationRefusals(archiveDir, ccProjectSlug(projectRoot));
      if (r.generationRefusals.count) r.text += `\n  generation-bound refusals (this project): ${r.generationRefusals.count} since ${r.generationRefusals.since} — times an estate run refused a session (one per session per run) because estate.maxGenerations was reached (CoalWash's estate-run command names each)`;
      if (r.generationRefusals.unreadable) r.text += `\n  generation-bound refusals: the record in ${oneLine(archiveDir)} could not be read (${r.generationRefusals.unreadable})`;
      // T-36C-N4 sweep (order 1089): /coalwash:stats reads this --json too, and it carries paths and names from disk (the archive folder,
      // session ids), so its text is escaped as gauge --json and config-status --json are.
      console.log(args.includes('--json') ? escapeJsonText(JSON.stringify(r, null, 1)) : r.text);
    } catch (e) {
      console.error(`estate failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'estate-scan') {
    if (refusedOnAg(args, 'estate-scan')) return;
    try {
      const opts = estateOpts(args);
      for (const line of projectBoundHints(opts)) console.error(line);
      const scan = estateUltraScan(opts);
      console.log(args.includes('--json') ? JSON.stringify(scan, null, 1) : ultraBillLine(scan));
    } catch (e) {
      console.error(`estate-scan failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'estate-run') {
    if (refusedOnAg(args, 'estate-run')) return;
    try {
      const named = argAfter(args, '--session');
      // The id the host gives this session is the caller's own wherever its transcript stands. The variable is compared, never printed.
      if (named && named !== process.env.CLAUDE_CODE_SESSION_ID && !hasTranscript(named)) {
        console.error(refusalText('estate-run', `no session named ${shownWord(named)} stands in the folders from here up to the project's root`,
          'To keep the session you are in, run it without --session: a session written to in the last 14 days, unless set otherwise, is never moved. An older session of this project is NOT held that way: check its id first.'));
        process.exitCode = 1;
        return;
      }
      const opts = estateOpts(args);
      for (const line of projectBoundHints(opts)) console.error(line);
      const res = runEstate(opts);
      console.log(runEstateReport(res));
      if (!res.ok) process.exitCode = 1; // deferred/lock-held = loud, nothing touched
      if (res.indexRepairFailed) process.exitCode = 1; // fire 784 (t338 F1): an archived copy the index repair could not read is named above
    } catch (e) {
      console.error(`estate-run failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'estate-search') {
    if (refusedOnAg(args, 'estate-search')) return;
    const query = estateQueryWords(args).join(' ');
    if (!query) { console.error(USAGE); process.exitCode = 1; return; }
    try {
      const opts = estateOpts(args);
      const { projectRoot, home, estate } = opts;
      const hint = archiveDirHint(opts);
      if (hint) console.error(hint);
      // #58 tombstone cross-check: a matching row is ANNOTATED (later-removed?),
      // never dropped — the search still returns everything it found.
      const tombstones = collectTombstones({ projectRoot, home });
      const rows = searchIndex(query, { archiveDir: resolveArchiveDir(estate, home), tombstones });
      console.log(searchLines(rows, { hasDeathLog: tombstones.hasDeathLog }));
    } catch (e) {
      console.error(`estate-search failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'estate-evidence') {
    // T-DREAM-1 (ORDER 29dm): the flagged claims' transcript evidence, read-only, this project's archived sessions only. --bill reads the index, never a transcript.
    if (refusedOnAg(args, 'estate-evidence')) return;
    try {
      const { projectRoot, home, estate } = estateOpts(args);
      const archiveDir = resolveArchiveDir(estate, home);
      const slug = ccProjectSlug(projectRoot);
      if (args.includes('--bill')) { console.log(billLine({ archiveDir, slug })); return; } // no flags needed: the bill is for the Full run's start
      const flagsPath = argAfter(args, '--flags');
      if (!flagsPath) { console.error(USAGE); process.exitCode = 1; return; }
      const flags = parseEvidenceFlags(fromFileRead(flagsPath, EVIDENCE_FLAGS_MAX));
      runLookup({ archiveDir, slug, flags }).then((r) => console.log(renderFrame(r))).catch((e) => {
        console.error(`estate-evidence failed: ${escapeRawControls(String(e.message))}`);
        process.exitCode = 1;
      });
    } catch (e) {
      console.error(`estate-evidence failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'retier-scan') {
    if (refusedOnAg(args, 'retier-scan')) return;
    // RE-TIER (wizard's FOURTH choice) — the bill AFTER the choice: envelope
    // state (band now vs target/arm/disarm), planned placement per item, #55
    // contradiction flags. REPORT-ONLY: no lock, no state, no writes.
    try {
      const home = os.homedir();
      const cfg = loadMergedConfig({ cwd: process.cwd(), home });
      const scan = retierScan({ projectRoot: findProjectRoot(process.cwd(), home), home, retier: clampedRead(cfg, 'retier') });
      // 1091 F1 (order 1092): the wizard's choice-4 bill prints this --json VERBATIM (method.md), and its stores carry role-store
      // file names a cloned repo ships, so its text is escaped as gauge --json and estate --json are (the parsed values stay real).
      console.log(args.includes('--json') ? escapeJsonText(JSON.stringify(scan, null, 1)) : retierScanLines(scan));
    } catch (e) {
      console.error(`retier-scan failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'retier-run') {
    if (refusedOnAg(args, 'retier-run')) return;
    // The transactional pass (RUN-GATED BY CONTRACT: the SKILL invokes it only
    // after the wizard's RE-TIER choice — never wired to a hook). Refuses in
    // the dead zone (LEAN-stop); lock held elsewhere -> deferred, untouched.
    try {
      const home = os.homedir();
      const cfg = loadMergedConfig({ cwd: process.cwd(), home });
      const res = runRetier({
        projectRoot: findProjectRoot(process.cwd(), home), home,
        retier: clampedRead(cfg, 'retier'), estate: clampedRead(cfg, 'estate'),
      });
      console.log(runRetierReport(res));
      if (!res.ok) process.exitCode = 1; // refused/deferred/failed = loud
    } catch (e) {
      console.error(`retier-run failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'estate-restore') {
    if (refusedOnAg(args, 'estate-restore')) return;
    const sessionId = args[1];
    if (!sessionId || sessionId.startsWith('--')) { console.error(USAGE); process.exitCode = 1; return; }
    try {
      const opts = estateOpts(args);
      const { projectRoot, home, estate } = opts;
      const hint = archiveDirHint(opts);
      if (hint) console.error(escapeRawControls(String(hint))); // 29he fire 772 (t336 F7): every print in this block is escaped
      const tombstones = collectTombstones({ projectRoot, home });
      let toValue = argAfter(args, '--to');
      if (args.includes('--to-file')) toValue = lineFromFile(argAfter(args, '--to-file'), null); // 653: the folder comes from a file the agent wrote
      // 29gt fire 750: --generation N restores an earlier copy a re-archive kept; without it, the newest copy.
      const generation = args.includes('--generation') ? Number(argAfter(args, '--generation')) : null; // wordRefusal has taken digits only
      const r = restoreSession(sessionId, { archiveDir: resolveArchiveDir(estate, home), to: toValue, generation, tombstones });
      if (!r.ok) {
        console.error(`estate-restore: ${escapeRawControls(String(r.error))}`);
        // 29gz fire 762 (lab O-4, F-1): a refused or incomplete restore names every file it did write, and where.
        if (Array.isArray(r.files) && r.files.length) {
          console.error(`estate-restore: ${r.files.length} file(s) were written to ${escapeRawControls(String(r.dir))} before it stopped:`);
          for (const f of r.files) console.error(`  ${escapeRawControls(String(f.rel))} (${f.bytes} bytes)`);
        }
        process.exitCode = 1;
        return;
      }
      const which = r.generation ? `generation ${r.generation} (an earlier copy, kept when a later archive of this session was not a superset of it)` : 'the newest archived copy';
      console.log(`[CoalWash] restored ${which} of session ${escapeRawControls(String(sessionId))}: ${r.files.length} file(s) to ${escapeRawControls(String(r.dir))} — byte-exact copies of what was archived; nothing written into the live CC tree${toValue ? ' beyond your --to choice' : ''}`);
      const others = (r.generations || []).filter((n) => n !== r.generation);
      if (others.length) console.log(`  other copies kept: ${r.generation ? 'the newest (no --generation), ' : ''}generation ${others.join(', ')} — restore one with: CoalWash's estate-restore command, ${escapeRawControls(String(sessionId))} --generation <N>`);
      else if (r.generation) console.log(`  other copies kept: the newest (restore it without --generation)`);
      for (const f of r.files) console.log(`  ${escapeRawControls(String(f.rel))} (${f.bytes} bytes)`); // 29n F472-1: the archive manifest's path is data
      // #58 deletion-unaware time-travel restore: label recovered content that
      // overlaps an adjudicated/cut tombstone — advisory, the restore stands.
      if (Array.isArray(r.laterRemoved) && r.laterRemoved.length) {
        const named = namedKeeps(r.laterRemoved); // 29n F472-1: the shared, escaped renderer (estate-search's line, byte for byte)
        console.log(`  ⚠ later-removed? this recovered session matches ${r.laterRemoved.length} gate-adjudicated keep(s): ${named} — VERIFY against the CURRENT live store before treating it as current fact; it may have been deliberately removed/changed (keeps.json${tombstones.hasDeathLog ? ' + the bin death-log' : ''}).`);
      }
    } catch (e) {
      console.error(`estate-restore failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else if (cmd === 'dig-gauge') {
    // ULTRA trigger #2 (dig-gauge.mjs) — the PRE-READ tollgate. Stats the
    // candidate PATHS a search already found (NO content read), verdicts them
    // against the config `digCrush` priors, and on CRUSHING surfaces the ULTRA
    // offer ONCE per session (armDigGauge, keyed on --session). REPORT-ONLY: a
    // CRUSHING verdict still exits 0 — declining proceeds with the raw dig,
    // nothing is ever blocked. The ONE CLI subcommand that writes state (its
    // own dedup flag only, and only on a CRUSHING+armed surface — a CLEAR dig
    // writes nothing); every other subcommand's gauge/read stays state-clean.
    const session = argAfter(args, '--session');
    let paths = [];
    if (args.includes('--from')) { // 653: the candidate paths come from a file the agent wrote, one per line, never from the shell line
      try { paths = linesFromFile(argAfter(args, '--from')); } catch (e) { console.error(`dig-gauge: ${escapeRawControls(String(e.message))}`); process.exitCode = 1; return; }
    } else {
      for (let i = 1; i < args.length; i++) {
        if (args[i] === '--json') continue;
        if (args[i] === '--session') { i++; continue; } // skip the flag AND its value
        paths.push(args[i]);
      }
    }
    if (!paths.length) { console.error(USAGE); process.exitCode = 1; return; }
    try {
      const home = os.homedir();
      // T-29TC-1 (BB-643): under `coalwashMode: off` the tollgate refuses before its once-per-session mark is written.
      const off = offRefusal({ cwd: process.cwd(), home });
      if (off) { console.error(offRefusalPrint(off)); process.exitCode = 1; return; }
      const projectRoot = findProjectRoot(process.cwd(), home);
      const thresholds = clampedRead(loadMergedConfig({ cwd: process.cwd(), home }), 'estate').digCrush;
      const verdict = digGauge(paths, thresholds);
      const arm = verdict.band === 'CRUSHING' ? armDigGauge(home, projectRoot, session) : { surface: false };
      const surface = arm.surface;
      // lab F1 (b): an arm whose once-per-session mark was not saved says so; the offer can then show again this session.
      if (arm.applied === false) console.error('[CoalWash] the once-per-session mark for this offer was NOT saved, so it may show again this session');
      else if (arm.reconciled === false) console.error("[CoalWash] the once-per-session mark for this offer was saved; a state record beside it changed during the save and was kept unread; the next load keeps the record with the higher save counter (this save's on a tie) and drops the other record's changes"); // M3a, E1 t401 #2
      if (args.includes('--json')) {
        // 1091 F1 sweep (order 1092): method.md names this --json route, and largestFile and skipped[] carry candidate paths from a
        // search over the repo, so its text is escaped as gauge --json is (the parsed values stay the real paths).
        console.log(escapeJsonText(JSON.stringify({ ...verdict, surface, offer: surface ? digGaugeOffer(verdict) : null }, null, 1)));
      } else {
        console.log(digGaugeLine(verdict));
        if (surface) console.log(digGaugeOffer(verdict));
      }
    } catch (e) {
      console.error(`dig-gauge failed: ${escapeRawControls(String(e.message))}`);
      process.exitCode = 1;
    }
  } else {
    console.error(USAGE);
    process.exitCode = 1;
  }
}

// Run only as the entry point (cli.test.mjs imports this file). Node resolves import.meta.url to
// the entry file's REALPATH, but argv[1] keeps the path it was invoked by: through a symlink or a
// junction a plain compare never matched, main() never ran, and every command exited 0 with no
// output. node/runtime.md §4: both sides through realpathSync.native. An argv[1] that cannot be
// resolved cannot be the file Node just loaded, so it is not this module. A local copy of the
// repo scripts' identical guard: this file ships, and scripts/ outside lib/ does not.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isEntryPoint()) main();
