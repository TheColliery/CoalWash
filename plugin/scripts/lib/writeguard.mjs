// writeguard.mjs — the WRITE-PATH SEATBELT + AIRBAG (ruling 0p). The gate
// follows the KNIFE: the fidelity gate blocks a STRUCTURED-token drop only on
// CoalWash's OWN wash, but the governance store is edited by every hand (main,
// subs, other tools) — a gate on CW's knife alone is HALF a constraint. Two
// advisory-grade nets for those OTHER hands:
//
//   AIRBAG (PreToolUse, snapshot-on-first-write) — CHANNEL-BOUND, see the limit
//   at the end of this block. MEMORY.md/CLAUDE.md are
//   gitignored = zero undo net when any agent misedits them. On the FIRST
//   write to a guarded file this session, ms-copy it once into
//   .claude/coalwash/writeguard/<session>/ (the existing sandbox root,
//   self-ignored) = the orig baseline. Subsequent writes to the same file
//   skip (already snapshotted). Write-only, no output.
//
//   SEATBELT (PostToolUse, advisory drop-detector) — after a guarded write,
//   diff {airbag-snapshot orig, current disk} through the wash's own
//   fidelity gate (gateFiles); on a structured-token drop, emit ONE advisory
//   line. ADVISORY ONLY — never blocks, never {decision:'block'} (a deliberate
//   delete/crystallize is legitimate; an ambient gate has no approvedDrops
//   channel, so blocking = sabotage). FP DECISION (0p prereq, option ii):
//   the advisory ALWAYS fires on any structured drop, FYI-framed + a snapshot
//   pointer — NO deliberate-vs-careless heuristic (which would misclassify);
//   an FP costs ONE ignorable line, never a blocked edit, and every fire is a
//   usable undo hint. Reaches subs natively (tool hooks fire in subs — proven
//   by the 0o spawn meter). Clean edits = silent (no per-edit output).
//
// PHOENIX: the cheap path-shape prefilter (isGuardedTarget) runs first, so
// near-all Edit/Write calls (source code, configs) skip FREE — no discovery
// walk EVER on the write path (unlike SessionStart's gauge), just one realpath
// + string checks. Fail-silent throughout (a guard failure must never block a
// write). 0h-GUARD untouched: writeguard is NOT a bin — no retention.mjs, no
// bin sweep; stale session dirs are cleaned run-gated at SessionStart (event,
// never a clock), keeping only the current session's.
//
// NAMED divergence (one-flock: name it where it lives): this module re-inlines
// txDir rather than importing it from apply.mjs (the self-ignore comes from
// repo-fs.mjs, the module apply.mjs takes it from since fire 55), to
// stay OFF apply.mjs's heavy WAL/bins/keeps import graph on the PreToolUse
// CHANNEL LIMIT (CWK-082 L3), stated here because this module is where a reader
// comes to learn what the net covers: the airbag rides PreToolUse on the
// FILE-EDIT tools only (Edit/Write/MultiEdit — hooks.json's matcher plus the
// conductor's in-code WRITE_TOOLS belt, two independent gates). A write made
// through the SHELL (mv, sed, a heredoc, a script) takes NO snapshot and fires
// NO seatbelt advisory — measured, not assumed (INSPECT §3b: Write/Edit/
// MultiEdit produce 3 snapshot files each, Bash produces 0 and the writeguard/
// dir is never created). This is DELIBERATE, not a gap awaiting a patch — the
// reason and the rejected alternative live at the conductor's touchedPath.
// The externalize template discloses it to the user and steers toward the
// covered channel; nothing else in the room states it, so do not delete it here
// without moving it somewhere a reader of this module will still find.
//
// hot path (the airbag fires on every governance write). physicalOrNull/
// containedIn come from class-b.mjs (pure, light); gateFiles from
// fidelity-gate.mjs (zero-dep).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { physicalOrNull, containedIn, heldPath } from './class-b.mjs';
import { claudeBaseDir, repoReadOutcome, readRepoBytesBounded, readRepoFileBounded, MAX_DOC_BYTES } from './config-load.mjs';
import { ownSandboxDir, replaceFile, ensureCatchAllIgnore, fileModeOr600, provablyAbsent } from './repo-fs.mjs';
import { gateFiles } from './fidelity-gate.mjs';

// The root governance basenames, guarded anywhere in the trees. Memory-store
// and rules markdown are caught by the ".md under a .claude tree" clause below.
const GOV_BASENAMES = new Set(['CLAUDE.md', 'AGENTS.md', 'MEMORY.md']);

// Birth certificate (0p perf prereq + the no-undeclared-default rule): the
// SEATBELT diff (gateFiles' inventory scans) scales with file size; over this
// cap the airbag still snapshots but the diff is SKIPPED (degrade to a
// "snapshot taken, diff skipped, oversize" note, never an inline scan of a
// pathological file). 256KB = the READ_BUDGET_BYTES scale already used on the
// gauge hot path; a governance file over it is pathological (CW's own whale
// measured 157KB in the estate-wash finding). Not measured-in-CI (the
// warp-gate lesson: a perf DECISION is recorded data, never a wall-clock
// assertion) — the STRUCTURAL claim (non-guarded path does zero work; oversize
// skips the diff) is what the hermetic tests pin.
export const SEATBELT_MAX_BYTES = 262144;

// `txDir` stays LEXICAL: it is only ever an exclusion (isGuardedTarget) and the
// parent of a directory ownSandboxDir already walked. The two dirs this module
// WRITES and DELETES in go through ownSandboxDir (CWK-137): a link a cloned repo
// committed anywhere between the project root and them throws, and every caller
// below is inside its own fail-silent try -- so a planted link means no snapshot and
// no sweep, never a write or a recursive delete in the link's target.
function txDir(projectRoot) { return path.join(projectRoot, '.claude', 'coalwash'); }
function writeguardRoot(projectRoot) { return ownSandboxDir(projectRoot, '.claude', 'coalwash', 'writeguard'); }
function sanitizeSession(sessionId) {
  // Traversal-safe (the CoalMine session-id lesson): a hostile session_id like
  // '../../x' can never escape the writeguard root.
  return String(sessionId || '').replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 120) || 'nosession';
}
function sessionDir(projectRoot, sessionId) {
  return ownSandboxDir(projectRoot, '.claude', 'coalwash', 'writeguard', sanitizeSession(sessionId));
}
// grad7 ruling Root C (F3, worse than named): the OLD djb2 hash below was a
// 32-bit, path-only, deliberately-invertible checksum. A round-8 worker
// constructed a REAL collision between two distinct governed files (two
// role directories both ending `MEMORY.md`) in 4.4M brute-force tries — a
// plain for-loop, no cryptographic effort. sha256 of the full physical path
// closes that SPECIFIC attack (brute-forcing a 256-bit collision is not a
// for-loop), but per the ruling's own model (explode.mjs's snapshotSource:
// "content-addressed dedup MUST VERIFY the existing blob really belongs to
// it before trusting it") a stronger hash alone is still trust-by-name. The
// sidecar below (`recordOrigPath`/`verifyOrigPath`) is the verification: it
// answers "does the snapshot AT this name actually belong to THIS phys",
// which no hash strength alone can — two independently-CORRECT hashes could
// still theoretically collide, and a future weakening of the hash function
// must not silently reopen this.
function hash(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}
function snapName(phys) {
  const base = path.basename(phys).replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 80);
  return `${base}--${hash(phys)}`;
}
// Self-ignore: keep the snapshots out of VCS even when the project tracks .claude/.
// Fire 55: the catch-all is REPLACED when a cloned repo shipped it permissive
// (ensureCatchAllIgnore, repo-fs.mjs), and the airbag takes NO snapshot when the
// tx dir's catch-all cannot be put in place (the snapshot is a copy of memory
// content). The two deeper folders sit under that catch-all; theirs is a belt.
function selfIgnore(dir) { return ensureCatchAllIgnore(dir); }

// The cheap class-B shape prefilter + realpath-and-contain, fail-closed.
// Returns the guarded file's PHYSICAL path, or null (skip free). Honest
// ceiling (0l undercount-is-safe): covers the governance/memory-markdown
// shapes (the 4 live header-clobber incidents were all MEMORY/CLAUDE .md); a
// user's exotic custom @import living OUTSIDE a .claude tree with a
// non-governance basename is NOT caught by this cheap prefilter — the
// full-discovery version would be, at a per-edit budget we deliberately refuse
// to pay (unseen = unguarded = safe; the airbag/seatbelt are a best-effort
// net, not a correctness guarantee).
export function isGuardedTarget(touchedPath, { projectRoot, home, extraBasenames, platform } = {}) {
  if (typeof touchedPath !== 'string' || !touchedPath || !projectRoot) return null;
  const phys = physicalOrNull(touchedPath);
  if (!phys) return null; // unresolvable / missing -> fail-closed
  const base = claudeBaseDir(home);
  const roots = [physicalOrNull(home), physicalOrNull(projectRoot), physicalOrNull(base)].filter(Boolean);
  if (!roots.length || !containedIn(phys, roots)) return null; // realpath-and-contain, both sides physical
  // NEVER guard CW's OWN sandbox (snapshots / bins / writeguard / state) —
  // 0h-GUARD: the write guard must never operate on a bin, and snapshotting
  // our own snapshots would recurse. discoverClassB already excludes
  // .claude/coalwash/ from class-B; mirror that here.
  const tx = physicalOrNull(txDir(projectRoot)) || txDir(projectRoot);
  if (containedIn(phys, [tx])) return null;
  // 29h F415-2: the AG route guards project-scope files only (head ruling 5). A rule file under ~/.gemini is measured, never snapshotted.
  if (platform === 'antigravity') {
    const projPhys = physicalOrNull(projectRoot);
    if (!projPhys || !containedIn(phys, [projPhys])) return null;
  }
  // Admit: a root governance basename anywhere, OR any markdown under a
  // .claude tree (global governance/rules + the per-project memory store).
  if (GOV_BASENAMES.has(path.basename(phys))) return phys;
  // 29g fire 412 (unit D): the AG route names its own project rule file (GEMINI.md) as one more governance basename, but ONLY inside
  // the project it sits in. A GEMINI.md under HOME is AG's global rule file and is never guarded here (no reach into ~/.gemini).
  if (Array.isArray(extraBasenames) && extraBasenames.includes(path.basename(phys))) {
    const projPhys = physicalOrNull(projectRoot);
    if (projPhys && containedIn(phys, [projPhys])) return phys;
  }
  if (/\.md$/i.test(phys)) {
    const trees = [physicalOrNull(base), physicalOrNull(path.join(projectRoot, '.claude'))].filter(Boolean);
    if (containedIn(phys, trees)) return phys;
  }
  return null;
}

// IDENTITY SIDECAR — grad9 F1: round 8 named the defect "no content-verify-
// before-trust". The sha256 upgrade above closed the NAME-collision route
// (infeasible to forge a colliding snapName), but the sidecar this comment
// used to describe as "the content-verify-before-trust the ruling names"
// compared a PATH STRING only — it never read, hashed, or otherwise looked
// at the blob's own bytes. Coordinator's fixture proved the gap live: take a
// legit snapshot, overwrite the BLOB in place (no hash work, no collision
// search — just a write to a file the engine's own listWriteguard already
// enumerates), call snapshotOnFirstWrite again -> the slot was reused with
// the tampered bytes trusted as "already snapshotted this session". The
// label and the mechanism disagreed inside one comment block; the mechanism
// is now upgraded to MATCH the label. The sidecar carries the recorded orig
// PATH on its first line (still needed — a genuine collision is a different
// phys entirely, and content-hashing alone can't distinguish "same file,
// tampered" from "different file, same bytes") and the sha256 of the blob's
// content, AS WRITTEN, on its second line. Reusing a slot now requires BOTH:
// the recorded path matches AND the blob's CURRENT on-disk bytes still hash
// to what was recorded at creation.
//
// grad10 F2 [CRITICAL against this repair's OWN stated purpose, NOT CLOSED
// AT THIS LAYER — stated plainly rather than papered over]: the sidecar is
// a PLAIN FILE in the SAME unprotected directory as the blob it attests,
// and its two-line format is documented in this shipped source. An actor
// who overwrites the blob can recompute sha256 of THEIR OWN bytes and
// rewrite the sidecar to match — `verifyOrigPath`/`verifyBlobIntegrity`
// both return `true`, and the forgery becomes the trusted baseline. A
// self-attesting hash stored beside the content it attests, writable by
// the same actor, proves SELF-consistency (these two files were meant to
// go together), never PROVENANCE (the pair was ever honest). What this
// repair bought, honestly stated: two consistent writes instead of one
// inconsistent one (F1's slot-reuse and restore-door bypasses, both real,
// both closed). What it did not buy, and cannot buy at this layer: a trust
// model.
//
// THREE CANDIDATE FIXES CONSIDERED AND KILLED, so "not closable here" is a
// checked claim, not an assumption:
//   (1) HMAC with a secret key stored elsewhere. Fails because there is no
//       PRIVILEGE boundary in this tool's actual deployment between "the
//       legitimate writeguard writer" and "the actor this finding is
//       about" — per this file's own header, that actor is explicitly
//       "main, subs, other tools" running with the SAME OS-user privilege
//       as the code that would need to read the key to verify. Anywhere
//       this process can read a key, so can whatever wrote the rogue blob.
//   (2) OS file permissions / ACLs restricting write to the writeguard
//       dir. Fails for the same reason (same UID can chmod its own files
//       back), is not zero-dependency-portable (Phoenix #2), and POSIX
//       permissions and Windows ACLs are not the same primitive — this
//       file already treats cross-platform parity as binding elsewhere.
//   (3) Move the trust record OUTSIDE the project tree (e.g. under
//       ~/.claude/), reasoning a project-tree-scoped attacker (a cloned
//       malicious repo's own content) could not reach it. Fails because
//       nothing in this deployment scopes an agent/tool's WRITE access to
//       project-tree-only — a Write/Edit call reaches wherever the OS user
//       can, home included; there is no evidence of a narrower-scoped
//       actor in this tool's actual threat surface to make the boundary
//       real, only a hypothetical one.
// All three fail on the identical root cause: closing F2 needs a trust
// boundary this store does not have (a genuinely separate privilege level,
// or a credential store the writer cannot also read) — not a cleverer
// check inside the same unprotected directory. Building one would be
// building a weaker check that LOOKS like a fix, which is precisely what
// this finding is about. Routed up, same standing as class-A's own F2 on
// the snapshot manifest (`explode.mjs`) — a board there enumerated and
// killed seven candidates before reaching the same disposition.
function origPathSidecar(snap) { return `${snap}.origpath`; }
function contentDigest(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function recordOrigPath(snap, phys, blobBuf) {
  replaceFile(origPathSidecar(snap), `${phys}\n${contentDigest(blobBuf)}`); // CWK-137: temp + rename, never through a link
}
// Returns the verified BYTES (E2-4: a Buffer, not `true` -- the caller uses the
// very bytes that were hashed, never a second read of the same path; path matches
// AND the blob's bytes, hashed right now, still match what was recorded at write
// time), false (either a
// DIFFERENT phys owns this name — the collision case — or the SAME phys's
// blob was altered after the fact; either way, never trust it), or null
// (unverifiable — no sidecar at all, a pre-content-hash legacy sidecar
// carrying only a path with no second line, or the blob itself is
// unreadable; the caller treats null the same as false: never assume
// identity that was never recorded). Consequence, right direction but worth
// stating: a session in flight across the FIRST upgrade (the path-only
// sidecar) loses its seatbelt BASELINE for a file it already snapshotted
// pre-fix (the advisory goes silent, never a false one — fail-silent, not
// fail-wrong).
// CORRECTED grad10 F1: the sentence that used to close this comment claimed
// "the human RESTORE path is untouched, since readWriteguardSnapshot
// resolves by NAME... not through this identity check" — true of the CODE
// at the time, and the wrong design. `readWriteguardSnapshot` searched
// EVERY session dir by NAME ONLY and returned the newest by mtime; `snapName`
// is a pure public function of the physical path, so a rogue blob planted
// under the same name in ANY session dir (no access to the live session's
// slot, no access to the governed file) with a newer mtime won over the
// real snapshot. See `verifyBlobIntegrity` below, now wired into
// `readWriteguardSnapshot` — the restore door the round-10 dispatch names
// as "the one a human actually presses" is gated too.
// `root` is the session dir sessionDir() derived through ownSandboxDir: both reads are contained to it ITSELF (E2-4), so a
// sidecar or blob planted as a link that resolves anywhere else is unverifiable (null).
function verifyOrigPath(snap, phys, root) {
  try {
    const raw = readRepoFileBounded(origPathSidecar(snap), root, MAX_DOC_BYTES); // CWK-137: bounded
    if (raw === null) return null;
    const nl = raw.indexOf('\n');
    if (nl === -1) return null; // legacy path-only sidecar, or malformed — unverifiable
    if (raw.slice(0, nl) !== phys) return false;
    const recordedHash = raw.slice(nl + 1).trim();
    const blobBuf = readRepoBytesBounded(snap, root, MAX_DOC_BYTES); // CWK-137: bounded
    if (!blobBuf) return null; // blob unreadable — can't verify content
    return contentDigest(blobBuf) === recordedHash ? blobBuf : false;
  } catch { return null; }
}
// Walk the disambiguation chain for `phys` inside `dir`: the FIRST candidate
// that is either (a) verified as already belonging to phys, or (b) does not
// exist at all yet, is the correct slot. A genuine collision (or a legacy
// snapshot with no sidecar) is never reused — it is skipped to the next
// candidate, so two distinct files sharing snapName's hash each still get
// their own real, independently-verifiable snapshot.
// ORDER 1174, H1: the walk is bounded. When every slot is unreadable the old walk never ended, inside the user's edit hook; past the bound
// there is no slot, so the caller writes no snapshot. Both callers test for null by name.
const MAX_SNAP_SLOTS = 64;
function resolveSnapPath(dir, phys) {
  const base = snapName(phys);
  for (let n = 0; n < MAX_SNAP_SLOTS; n++) {
    const candidate = path.join(dir, n === 0 ? base : `${base}-${n}`);
    // T-36W-F1: a slot is free only when lstat proves it absent; an unreadable slot is verified like any other occupant, never overwritten
    if (provablyAbsent(candidate)) return { path: candidate, existing: false };
    const bytes = verifyOrigPath(candidate, phys, dir);
    if (Buffer.isBuffer(bytes)) return { path: candidate, existing: true, bytes };
    // occupied by something else (collision or legacy, unverifiable) — try the next slot
  }
  return null;
}

// AIRBAG — snapshot-on-FIRST-write per file per session. Returns the snapshot
// path (or the existing one), or null (not guarded / new file with no orig /
// guard failure). Fail-silent: the airbag's own failure never blocks the write.
export function snapshotOnFirstWrite(projectRoot, sessionId, touchedPath, { home, extraBasenames, platform } = {}) {
  try {
    const phys = isGuardedTarget(touchedPath, { projectRoot, home, extraBasenames, platform });
    if (!phys) return null;
    if (provablyAbsent(phys)) return null; // a Write CREATING a new file: no orig to snapshot (T-36W-F1: an unreadable file is an orig, so it is snapshotted or the copy fails closed)
    const dir = sessionDir(projectRoot, sessionId);
    const slot = resolveSnapPath(dir, phys);
    if (slot === null) return null; // ORDER 1174, H1: no free or verifiable slot within the bound: no snapshot
    const { path: snap, existing } = slot;
    if (existing) return snap; // FIRST-write only, VERIFIED as this file's own baseline — already snapshotted this session
    fs.mkdirSync(dir, { recursive: true });
    if (selfIgnore(txDir(projectRoot))) return null;
    selfIgnore(writeguardRoot(projectRoot));
    selfIgnore(dir);
    // CWK-137: a BOUNDED read of the file about to be edited, then a temp + rename
    // into the snapshot slot -- copyFileSync opened `phys` with no kind check (a FIFO
    // hangs the agent's Edit, a device copies without end) and wrote THROUGH a link at
    // the destination. Over MAX_DOC_BYTES, or not a regular file, there is no snapshot
    // (the airbag was always best-effort, never a gate on the write).
    // E2-4: root null kept: `phys` is the governed file itself, the realpath isGuardedTarget contained to the class-B trees.
    const bytes = readRepoBytesBounded(phys, null, MAX_DOC_BYTES);
    if (!bytes) return null;
    replaceFile(snap, bytes, fileModeOr600(phys)); // 29n F470-f: the snapshot keeps the file's own mode (0600 if unreadable)
    // hash what's ACTUALLY on disk at `snap` now (not `phys` before the
    // copy) — this guards the copy step itself, not just a promise about
    // the source.
    // CWK-137: bounded re-read of the copy just written. A refusal here means there is
    // nothing to attest -- never record the digest of an EMPTY buffer for a blob that
    // holds real bytes (a false sidecar that no later verification could ever satisfy).
    // E2-4: contained to the session dir ITSELF, like every read of a snapshot.
    const written = readRepoBytesBounded(snap, dir, MAX_DOC_BYTES);
    if (!written) return null;
    recordOrigPath(snap, phys, written);
    return snap;
  } catch { return null; }
}

// Read the airbag baseline for the seatbelt's diff. Returns { phys,
// snapshotPath, orig } or null (no baseline — not guarded, new file, or the
// airbag was off/failed → the seatbelt stays silent).
// ANALYSIS PATH, DECLARED — the rule G3-3 set (recovery moves BYTES, analysis
// may decode to TEXT and must say so at the call). `orig` is decoded on purpose:
// it exists only to be compared with the current disk through the fidelity gate,
// and BOTH sides take the same transform, so a lossy decode cannot manufacture a
// drop. It is never written anywhere and never handed to a human as "the
// original" — RECOVERY reads the same snapshot through readWriteguardSnapshot
// below, which returns a Buffer.
export function readSnapshot(projectRoot, sessionId, touchedPath, { home } = {}) {
  try {
    const phys = isGuardedTarget(touchedPath, { projectRoot, home });
    if (!phys) return null;
    const slot = resolveSnapPath(sessionDir(projectRoot, sessionId), phys);
    if (slot === null) return null; // ORDER 1174, H1: no slot within the bound: nothing to read
    const { path: snap, existing, bytes } = slot;
    if (!existing) return null;
    // E2-4: the very bytes resolveSnapPath read (contained, bounded) and verified -- never a second read of the path.
    return { phys, snapshotPath: snap, orig: bytes.toString('utf8') };
  } catch { return null; }
}

// SEATBELT — diff the airbag baseline against the current (post-edit) disk
// through the wash's fidelity gate. Returns:
//   null                                    — silent (not guarded / no baseline / clean edit)
//   { file, snapshotPath, oversize:true }   — snapshot stands, diff skipped (file over the cap)
//   { file, snapshotPath, classes:[...] }   — structured-token drop(s) detected (advise)
// A clean edit returns { classes: [] } which the caller treats as silent.
// READ-ONLY: reads the snapshot + the current disk, writes NOTHING.
export function seatbeltCheck(projectRoot, sessionId, touchedPath, { home } = {}) {
  const b = readSnapshot(projectRoot, sessionId, touchedPath, { home });
  if (!b) return null;
  // CWK-137: bounded. Over MAX_DOC_BYTES is the oversize note (it always was, one
  // step later); any other refusal stays silent, as a failed read always did.
  const r = repoReadOutcome(b.phys, null, MAX_DOC_BYTES); // E2-4: root null kept: the governed file, isGuardedTarget's contained realpath
  if (r.why === 'over-bound') return { file: b.phys, snapshotPath: b.snapshotPath, oversize: true, classes: [] };
  if (!r.buf) return null; // gone/unreadable/not regular -> silent
  const cur = r.buf.toString('utf8');
  if (Buffer.byteLength(b.orig, 'utf8') > SEATBELT_MAX_BYTES || Buffer.byteLength(cur, 'utf8') > SEATBELT_MAX_BYTES) {
    return { file: b.phys, snapshotPath: b.snapshotPath, oversize: true, classes: [] };
  }
  const { drops } = gateFiles([{ path: b.phys, orig: b.orig, next: cur }]);
  const classes = [...new Set(drops.map((d) => d.type))].sort();
  return { file: b.phys, snapshotPath: b.snapshotPath, oversize: false, classes };
}

// Bare-id allowlist (the F1 restore-door lesson: allowlist the shape, never
// segment-scan) — a snapshot name is a flat token; anything else is a plain
// not-found before a path is ever built.
function isBareId(id) {
  return typeof id === 'string' && !!id && id !== '.' && id !== '..' && path.basename(id) === id;
}
// The shape a snapshot name takes, as snapName() and resolveSnapPath() write it: the file's basename with every character
// outside [A-Za-z0-9_.-] turned to a hyphen (at most 80), then `--` and the sha256 hex of the full path, then an optional
// `-N` slot suffix. Held where a name is listed and where it is restored, so a planted name never reaches a shell line
// (653: a name with a command substitution is not a snapshot, and is never listed).
export const SNAP_NAME_SHAPE = /^[A-Za-z0-9_.-]{1,80}--[0-9a-f]{64}(?:-\d+)?$/;

// PULL-ONLY listing — METADATA ONLY, never content (the 0p recovery-by-
// reference law): the agent POINTS at a snapshot by this metadata (name /
// session / bytes / mtime / original path), it never reproduces the bytes.
// Every writeguard snapshot currently on disk. Fail-silent -> [].
// E2-4: lstat at both levels -- CoalWash never makes a link here, so a session dir or an entry that is one (a cloned repo
// can commit either) is skipped: its target's names and sizes are never listed.
// 29pt fire 963, row 28: each session folder, and each entry in it, is held to <project>/.claude/coalwash/writeguard/<session>/,
// hand-joined from the resolved project root, right before it is listed or lstat'd: a session folder swapped for a link after its lstat
// lists nothing of the link's target.
function sessionHeld(session) { return ['.claude', 'coalwash', 'writeguard', session]; }
export function listWriteguard(projectRoot, { home: _home } = {}) {
  const out = [];
  try {
    const root = writeguardRoot(projectRoot);
    if (!fs.existsSync(root)) return out;
    const projPhys = physicalOrNull(projectRoot);
    for (const session of fs.readdirSync(root)) {
      const sdir = path.join(root, session);
      let st; try { st = fs.lstatSync(sdir); } catch { continue; }
      if (!st.isDirectory()) continue;
      const held = sessionHeld(session);
      if (!heldPath(projPhys, held, sdir)) continue;
      for (const name of fs.readdirSync(sdir)) {
        if (!SNAP_NAME_SHAPE.test(name)) continue; // 653: only a name in the shape snapName writes is a snapshot; a sidecar, a temp or a planted name is not
        if (name === '.gitignore' || name.endsWith('.origpath')) continue; // sidecars are identity metadata, never a listable/restorable snapshot
        try {
          const p = path.join(sdir, name);
          if (!heldPath(projPhys, held, p)) continue;
          const fst = fs.lstatSync(p);
          if (fst.isFile()) out.push({ session, name, snapshotPath: p, bytes: fst.size, mtimeMs: fst.mtimeMs });
        } catch { /* skip unreadable */ }
      }
    }
  } catch { /* fail-silent */ }
  return out;
}

// grad10 F1 [CRITICAL]: round 9's digest closed slot-REUSE at the WRITE path
// (resolveSnapPath/verifyOrigPath) but the RESTORE door — the one a human
// actually presses — went through no identity check of any kind (see the
// correction above `verifyOrigPath`). Coordinator's own reproduction, built
// from the repair's stated claim, confirmed it live: a rogue blob planted
// under the SAME canonical name in a DIFFERENT (unswept) session dir, with a
// newer mtime, was served over the real snapshot — no access to the live
// session's own slot needed, none to the governed file itself. The rogue in
// that reproduction even COPIED the legit sidecar verbatim (the lazy
// attack — reusing the true content's hash without re-signing for its own
// bytes), which is exactly what this check catches: the blob's CURRENT
// bytes must still hash to what its OWN sidecar recorded.
//
// Deliberately NARROWER than `verifyOrigPath` at the write path: restore has
// no independently-trusted `phys` to compare the sidecar's recorded path
// against (the caller supplies only a bare snapName, by design — that is
// the whole point of "point at a snapshot, never reproduce bytes"), so this
// checks SELF-consistency (has this blob been altered since this sidecar
// was last written), not PROVENANCE (was the sidecar itself ever honest).
// It closes the reproduced attack. It does NOT close an attacker who
// recomputes a matching hash for their OWN forged bytes and writes a fresh,
// internally-consistent sidecar to match — that is co-tampering, F2's
// finding, and applies here exactly as it applies at the write path.
//
// A legacy (pre-F1) sidecar carries no hash line and is UNVERIFIABLE, not
// merely absent — treated the SAME as a failed verification (skip, never
// silently serve unverified content), the identical fail-closed polarity
// `resolveSnapPath` already applies at write time. The cost: a session in
// flight across THIS upgrade loses restorability for a snapshot it already
// took pre-fix, via this door specifically (the write-path's own legacy-
// sidecar cost, documented above, was scoped to a NEW baseline never being
// taken; this is the restore-side twin of that same trade).
// Returns the verified BYTES or null (E2-4: the restore door hands back the very bytes it hashed, never a second read of the
// path). `root` is writeguardRoot's ownSandboxDir answer: both reads are contained to it ITSELF, so a session dir, a sidecar
// or a blob planted as a link that resolves anywhere else is unverifiable.
function verifyBlobIntegrity(snapPath, root) {
  try {
    const raw = readRepoFileBounded(origPathSidecar(snapPath), root, MAX_DOC_BYTES); // CWK-137: bounded
    if (raw === null) return null;
    const nl = raw.indexOf('\n');
    if (nl === -1) return null; // legacy path-only sidecar — unverifiable, never trusted
    const recordedHash = raw.slice(nl + 1).trim();
    const blobBuf = readRepoBytesBounded(snapPath, root, MAX_DOC_BYTES); // CWK-137: bounded bytes
    if (!blobBuf) return null;
    return contentDigest(blobBuf) === recordedHash ? blobBuf : null;
  } catch { return null; }
}

// Read ONE snapshot's ORIGINAL bytes by its bare snapName. THE RECOVERY DOOR
// (0p law, USER-reaffirmed "ต้องทำให้ ai ลงไปเก็บกู้ ห้ามเสกของใหม่เข้า"):
// CODE moves the bytes — they never pass through an agent's context; the AI
// only names WHICH snapshot, code copies the REAL bytes. An AI re-authoring a
// "recovery" from memory is the ADD-01 hallucination-twin (a fake that looks
// original); undo is trustworthy ONLY because the bytes are the real bytes,
// model-untouched. isBareId-contained (F1); searches every session dir,
// VERIFIES each candidate's blob-vs-sidecar integrity (grad10 F1), and
// returns the newest VERIFIED match — never the newest match outright
// (post-sweep only the current session survives, so a cross-session name
// collision, verified or not, is the exception the sweep exists to close;
// this check is the net for the window before that sweep runs). null on a
// non-bare id, a miss, or every candidate failing verification (fail
// closed — a human pressing restore gets a refusal, never unverified bytes).
export function readWriteguardSnapshot(projectRoot, snapName, { home } = {}) {
  if (!isBareId(snapName) || !SNAP_NAME_SHAPE.test(snapName)) return null;
  const rows = listWriteguard(projectRoot, { home }).filter((r) => r.name === snapName);
  if (!rows.length) return null;
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let root;
  try { root = writeguardRoot(projectRoot); } catch { return null; } // CWK-137: a linked sandbox restores nothing
  for (const r of rows) {
    // BYTES (G3-3's twin, same commit — the bins and this door are one concept
    // with two implementations, and when one learns the other changes or the
    // "same law" comment is a lie). The snapshot on disk is byte-exact (a
    // copyFileSync), but reading it back through 'utf8' re-encoded every
    // non-UTF-8 byte as U+FFFD — so the CLI's own words, "byte-exact original on
    // stdout", were FALSE for exactly the files this net exists to save. `bytes`
    // already comes from a stat, so it was right while the content was wrong.
    // E2-4: the content is the very bytes verifyBlobIntegrity hashed, contained to the write-guard root ITSELF.
    const content = verifyBlobIntegrity(r.snapshotPath, root);
    if (content) return { ...r, content };
  }
  return null;
}

// 29f F306-1: a session folder whose newest entry is younger than this is another LIVE session's undo net, and the sweep keeps it.
// 24 hours outlives a working day. A session idle longer than that loses its undo net: that is the residual, and storage stays
// bounded by one day of snapshots.
export const WRITEGUARD_LIVE_MS = 24 * 60 * 60 * 1000;

// The newest mtime over a session folder: its own, and its direct entries'. A link is read by lstat and never followed into its target.
// 29pt fire 963, row 29: `projPhys` + `held` hand-join the session folder; it, and each entry, must resolve inside it before it is
// listed or lstat'd, or this throws and the sweep keeps the folder for the next pass.
function newestSessionMtime(dir, projPhys, held) {
  const st = fs.lstatSync(dir);
  let newest = st.mtimeMs;
  if (st.isSymbolicLink() || !st.isDirectory()) return newest;
  if (!heldPath(projPhys, held, dir)) throw new Error('session folder not inside its own writeguard folder');
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    if (!heldPath(projPhys, held, p)) throw new Error('entry not inside its own writeguard folder');
    newest = Math.max(newest, fs.lstatSync(p).mtimeMs);
  }
  return newest;
}

// Run-gated cleanup (SessionStart, event-driven — NEVER a clock; 0h-GUARD
// spirit): drop every writeguard session dir except the current one and any
// younger than WRITEGUARD_LIVE_MS. NOT a bin sweep, NOT retention.mjs. Fail-silent.
export function sweepWriteguard(projectRoot, currentSessionId, { home: _home } = {}) {
  try {
    const root = writeguardRoot(projectRoot);
    if (!fs.existsSync(root)) return;
    const keep = sanitizeSession(currentSessionId);
    const projPhys = physicalOrNull(projectRoot);
    for (const name of fs.readdirSync(root)) {
      if (name === keep || name === '.gitignore') continue;
      const dir = path.join(root, name);
      let newest;
      try { newest = newestSessionMtime(dir, projPhys, sessionHeld(name)); } catch { continue; } // unreadable, or not its own folder: keep it, the next pass decides
      if (Date.now() - newest < WRITEGUARD_LIVE_MS) continue;
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* leftover waits for the next pass */ }
    }
  } catch { /* fail-silent */ }
}
