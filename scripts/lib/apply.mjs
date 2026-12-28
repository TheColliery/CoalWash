// ponytail: 1047 lines at declaration — one atomic transaction: applyPlan and recoverDangling are two halves of a single snapshot/rollback protocol, and the containment + provenance guards (the R5 rule) thread through both; a split scatters guards that must be audited in one view.
// apply.mjs — the all-or-nothing transactional apply (blueprint §14.5 + §14.11,
// gap #3): snapshot-marker -> write .tmp -> fsync -> atomic rename -> verify ->
// deletes LAST -> commit; a step failure rolls back from the snapshot. The
// strongest honest guarantee: nothing mutates until a complete, marked snapshot
// exists on disk, so the worst outcome of a crash BEFORE that marker is "the run
// did not happen". Honest ceiling (do not over-claim): if the ROLLBACK's own
// restore fails (e.g. the disk filled), the store can be left MIXED — that case
// is reported as rolledBack:'partial'/'rollback-failed', the journal + snapshot
// are KEPT as the backstop, and a cold-start recovery re-attempts rather than
// clearing over it. So: "wholesale on the common path; partial-and-flagged, with
// the snapshot retained, when a restore itself fails" — never a silent mixed state.
//
// Prior-art shape: WAL + atomic-rename (git ref updates, SQLite, dpkg) — ported,
// not invented. Honest ceiling: fsync is not stronger than the drive's write
// cache (the SQLite/Postgres caveat); the snapshot is the last backstop. On
// Windows, directory fsync is unsupported -> best-effort (wrapped, non-fatal).
//
// Safety gates enforced IN CODE here (they do not depend on agent diligence):
//   - realpath-and-contain BOTH sides on EVERY touched path; fail-closed
//     (an unresolvable or escaping path aborts before anything mutates).
//   - deletes/merges execute when the PLAN carries them — authorization is
//     PLAN-SOURCED (the adjudicated plan IS the authorization; no separate
//     approval flag); safety instead lives in UNDO: a verified snapshot
//     before the first mutation and a whole-run rollback on any failure.
//   - a `pinned: true` frontmatter file refuses delete AND rewrite (gap #1 PIN).
//   - .coalwash.lock: atomic-create + session-id + stale-timeout;
//     defer-on-doubt (an unreadable or fresh foreign lock = held -> defer).
//   - content is written VERBATIM as UTF-8 (no BOM added, no re-encoding, no
//     normalization) — the engine can never decompose Thai U+0E33 or alter
//     line endings; what the caller passed is byte-for-byte what lands.
//   - external-writer guard (the WHS KB946676 stale-commit / cloud-sync
//     co-writer class): every rewrite/delete target is re-read immediately
//     before its mutation and byte-compared against the plan's recorded
//     baseline; a mismatch aborts the whole txn via rollback, naming the file.
//   - snapshot restorability verify (the GitLab all-backups-dead class): every
//     snapshot copy is read back and byte-compared BEFORE the completion
//     marker lands or any destructive step runs.
//   - binary/unparseable sniff (the e2defrag rewrite-what-you-can't-parse
//     class): a NUL-bearing or frontmatter-unclosable rewrite target is
//     FLAGGED and excluded, never rewritten; the run continues on the rest.
//   - own-artifact retention (the ReFS thin-pool leak class): stale completed
//     snapshots are swept at preflight; a dangling txn's snapshot is NEVER
//     swept (recovery owns it).
//   - KEEPS-GATE (beta.12, the r3 "laundering channel" close): an adjudicated
//     keep carrying an anchor (keeps.mjs, project + global stores) binds the
//     EXECUTOR mechanically — a plan action that would erase the anchor from
//     its file is excluded pre-mutation (the file stays untouched) and named,
//     model-independently.
//
// This is a user-invoked engine module (CLI discipline: fail LOUD via the
// returned result object), NOT a Phoenix hook — but it still never throws
// across the API boundary; every path returns { ok, ... }.
import { escapeRawControls, escapeShownPath } from './receipt.mjs';
import { offRefusal } from './off-gate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto'; // U7: CSPRNG suffix for every write temp (zero-dep builtin)
import { spawnSync } from 'node:child_process'; // the one optional `git ls-files` (gitLsFiles): R14 D3's recovery check and fire 59's tracked-folder check; never a hook path
import { gitEnv } from './git-env.mjs'; // the room's one GIT_*-stripping helper (CWK-133), shipped since R14 D3
import { lineDrops, checkFidelity, inventoryDropKeys, readFrontmatter, frontmatterBlockParse } from './fidelity-gate.mjs';
// findProjectRoot: the room's ONE trusted-anchor idiom (cli.mjs/recoverDangling
// derive projectRoot from cwd through it, never from untrusted plan/journal data).
import { claudeBaseDir, projectRootFor, touchesClaudeBase, canonicalOrNull, volumeCaseFolds, readRepoFileBounded, repoReadOutcome, REPO_READ_FLAGS, MAX_CONFIG_BYTES, MAX_DOC_BYTES } from './config-load.mjs';
import { ownSandboxDir, openPlainFile, ensureCatchAllIgnore, fileModeOr600, provablyAbsent } from './repo-fs.mjs'; // T-36W-F1: the one absence proof, shared with writeguard and retier
// #57(d): the ONE cloud-placeholder read-poison sniff, shared with the estate
// WARM path (one helper, called at both trust points — not a second copy). A
// pure read-only metadata stat; apply keeps its OWN physicalOrNull/containedIn
// (security-audit locality), but this stub-sniff is imported to stay single-source.
import { isCloudPlaceholder, ccMemoryDir, ccProjectSlug, physicalForCreate, containedIn, heldPath, snapshotCopy } from './class-b.mjs';
// NOTE a deliberate module cycle: keeps.mjs imports txDirFor/ensureSelfIgnore
// from THIS file. Both sides bind function declarations used only at CALL
// time, so ESM resolves the cycle safely regardless of entry order. tailings.mjs
// forms the SAME shape of cycle (it imports txDirFor/ensureSelfIgnore from
// here; this file imports sweepFatBin/sweepStoreOld from there) — identical
// reasoning, identical safety.
import { keepsForGate, globalKeepsPath, KEEPS_NAME } from './keeps.mjs';
// beta.12 item 4: the two bins' retention sweep (fat-bin 30d / store.old 60d,
// retention.mjs's pure policy; 0i adds the store-proportional size cap)
// piggybacks on this SAME preflight touchpoint — a sibling housekeeping call
// to sweepSnapshots below, same fail-silent discipline (a bin failure must
// never block the wash it runs alongside). 0h: recordBinItem is fed from the
// COMMIT below — applyPlan is the one choke-point every cut flows through
// (every wash applies through here), so wiring it here wires every
// cut site at once.
import { sweepFatBin, sweepStoreOld, recordBinItem, FAT_BIN_NAME, STORE_OLD_NAME } from './tailings.mjs';
import { TIER1_KEEP_ALL_MS } from './retention.mjs'; // the keep-all floor, for the cap-conflict receipt line (never restate the number)
// 0i V2: the bins' size budget is a multiple of the MEASURED STORE — read
// from the session gauge's cached verdict (caliper state; zero new I/O
// beyond one small state read). caliper imports only config-load/jsonc, so
// this adds no module cycle.
import { loadState, markFullClean } from './caliper.mjs';
// Wikilink-orphan advisory (the git filter-branch cross-reference lesson):
// ONE reference-detection implementation, shared with RE-TIER — never
// duplicated. NOTE the same deliberate module-cycle shape as keeps.mjs/
// tailings.mjs above (retier.mjs imports applyPlan from THIS file): both sides
// bind function declarations used only at CALL time, so ESM resolves the
// cycle safely — identical reasoning, identical safety.
import { unreferencedTopics } from './retier.mjs';

export const LOCK_STALE_MS = 30 * 60 * 1000; // a lock older than 30min is presumed dead
export const KEEP_SNAPSHOTS = 3; // post-success snapshot dirs retained (backup §7.6)
// grad10-round-2 LOW-7: test-only regression counters. Read by nobody in any
// production code path — a plain integer increment costs nothing measurable,
// and it exists because wall-clock could not isolate the KEEPS-GATE's own
// memoization signal from applyPlan's own I/O at any fixture scale (see
// apply.test.mjs's CALL COUNT tests for the measurement that established
// this). Reset to 0 by a test before the call it is measuring.
//
// GATE COST RULING (main-cmd, CI red at 14deee8 across three platforms):
// wall-clock could not isolate THIS signal either, for the identical reason
// — 19.2 MB of incidental applyPlan file I/O dominates any fixture large
// enough to make normPostTexts's own cost visible, and disk I/O varies by
// runner in a way a fixed ms bound cannot absorb. `normPostTextsBuilds`
// counts real builds of the round-9 Root B memo (apply.test.mjs's CALL
// COUNT test at the KEEPS-GATE) — a count does not vary by runner, disk, or
// load.
// CWK-162 (AI Deep Scan B12): the most staged bytes ONE plan may read before any mutation. Each staged file is already bounded by
// MAX_DOC_BYTES (4 MiB); this bounds the SUM, which the per-file bound never did (a plan is agent-written and has no action-count
// limit). 64 MiB = 16 files at the per-file bound, about 25 times the WHOLE class-B store (recall tier included) of the largest
// real project measured here: 2.6 MB over 380 files at the umbrella root, 2026-10-02, the largest single file 340 KB. A plan that
// rewrote every file of that store would still stage a twenty-fifth of the cap.
export const STAGED_BYTES_MAX = 16 * MAX_DOC_BYTES;

// CWK-162 (AI Deep Scan B9, B11): git's control directory is never a recovery target. The journal, the manifest and the snapshot
// that drive recoverDangling all live in <project>/.claude/coalwash, which a clone supplies, and git itself never transmits
// .git/config or .git/hooks in a clone: a repository author can reach them ONLY through a door like this one (witness: a forged
// journal rewrote .git/config to `fsmonitor = EVIL-COMMAND`). A path segment names git's control directory when, before any NTFS
// stream suffix (":..."), it is `.git` or its 8.3 short name `GIT~<n>`, in any case, with any trailing dots and spaces that
// Windows strips when it resolves the name (so `.git.` and `.git ` are `.git`). `.github`, `.gitignore` and `.gitmodules` are
// not it. NOT closed here, named: a forged journal can still overwrite any OTHER file inside the trusted roots; that needs the
// journal to carry provenance (pending decision D3 in scratchpad/r14/cwk162-ruling.md).
const GIT_SEGMENT = /^(?:\.git|git~\d+)[. ]*$/i;
function isGitSegment(seg) { return GIT_SEGMENT.test(String(seg).split(':')[0]); }
function inGitDir(p, roots) {
  for (const r of roots) {
    const rel = path.relative(r, p); // callers proved containment already; this finds the segments BELOW the root that holds p
    // a child directory NAMED "..x" is below the root (its .git is git's); only the segment ".." itself, or an absolute rel (another drive), is an escape
    if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
    if (rel.split(/[\\/]/).some(isGitSegment)) return true;
  }
  return false;
}
// R14 D3 (the interim, pending the provenance unit): a real crash journal is never committed, and a clone delivers ONLY the files git
// tracks, so a journal or snapshot that git tracks in the project came from a repository, not from an interrupted run. recoverDangling
// refuses to replay it (`refusedTracked`). git is OPTIONAL (no-external-assumption, Phoenix #7's spirit), and the check FAILS CLOSED:
//   - where a repository is present (a `.git` git would accept in the transaction directory or any ancestor, what its own discovery looks for)
//     and the query errors, times out, exits non-zero or overflows its buffer, the journal reads as TRACKED and is refused (counted once);
//     "too much to measure" and "cannot run" are never "nothing tracked" (R14 RE-INSPECT: an 8,000-name listing overflowed the old 1 MiB
//     buffer and the committed journal replayed).
//   - NAMED cannot-tell residual, behaviour UNCHANGED: git is not on PATH (spawn ENOENT), or there is no repository at all (no `.git`
//     that git would accept anywhere above; see isGitMarker), so the query could not have answered. Also NAMED, and not closed here: a download with no git history (a zip, a
//     tarball) still replays; only journal provenance closes that.
// The tracked paths are matched by what the FILESYSTEM resolves them to, never by spelling: git lists every tracked path under the
// transaction directory in the spelling that was committed, and each is resolved (realpath, native) and compared with the journal's own
// resolved path and the snapshot directory's. A case-variant name (JOURNAL.json, SNAP-1 beside the committed snap-1), a short name and a
// link all land on the same physical path, so the volume decides what folds, not this code, and a miss can only come from a path the
// filesystem cannot resolve (a tracked file absent from disk: nothing there to replay).
// Every repository above the folder is asked, nearest first: `git ls-files -z` runs from each repository's top and lists its paths (no
// pathspec), and the listed paths are kept where the filesystem resolves their folder to ours. `--no-optional-locks` and
// `core.fsmonitor=false` keep a repository's own config from running a program or taking a lock.
const GIT_TRACKED_TIMEOUT_MS = 5000; // `git ls-files` on an index of any realistic project answers in tens of ms; past this the query FAILED (closed, where a repository is present)
const GIT_TRACKED_MAX_BYTES = 256 << 20; // the listing buffer for one repository's whole list. A listing over it is a failure of the query, refused, never read as empty
const GIT_TRACKED_MAX_PATHS = 20000; // more listed paths under the folder than this is not a project's own state, and resolving each is the cost: refused
const GIT_TRACKED_MAX_NAMES = 20000; // folder names resolved for one check: more than this is refused, never compared in part
// Is the `.git` at `p` something git itself would accept: a directory holding HEAD, objects and refs, or a file naming a gitdir (a
// worktree, a submodule)? A directory that is not one (an archive's stray `.git/config`) is no repository: git says "not a repository" and
// walks on, so it is the same cannot-tell residual as no `.git` at all. An entry that cannot be read counts as present (fail closed).
// R15 (CodeQL #45/#48 js/file-system-race, RE-INSPECT 2 F-R14r2-B): the entry is OPENED first and judged on the HANDLE (a directory, or a file),
// and at most 64 bytes are read through that handle. The first cut lstat-ed the path and then read it whole by path: a crafted archive's
// multi-hundred-MB `.git` FILE (the one place a `.git` can be an attacker-sized file, since git refuses tracked paths under `.git`) was
// allocated before its first 64 characters were looked at, and what the path held at the read was never what the lstat had judged.
const GIT_MARKER_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0); // O_NONBLOCK: a FIFO named `.git` cannot hang the open
const GIT_MARKER_READ_BYTES = 64; // `gitdir:` and the start of a path: all the check looks at
// T-36W-F1 (class, second write site): a git-dir marker is absent only on ENOENT/ENOTDIR (provablyAbsent). existsSync read a marker behind an
// ACL as missing, so git was not asked about tracked files; any other read error now counts as present (fail closed), and git is asked.
function hasGitDirParts(p) { return ['HEAD', 'objects', 'refs'].every((n) => !provablyAbsent(path.join(p, n))); }
function isGitMarker(p) {
  let fd;
  try { fd = fs.openSync(p, GIT_MARKER_FLAGS); } catch (e) {
    const code = e && e.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    // The open failed for another reason (a directory this host will not open for reading, a permission, a link loop). Decide on what the entry
    // IS, after the failed open, and read nothing; an entry that cannot even be inspected counts as present (fail closed).
    try { return fs.lstatSync(p).isDirectory() ? hasGitDirParts(p) : true; } catch { return true; }
  }
  try {
    const st = fs.fstatSync(fd);
    if (st.isDirectory()) return hasGitDirParts(p);
    if (!st.isFile()) return true; // a FIFO, a device: not something git accepts, and not ours to read; present, fail closed
    const buf = Buffer.alloc(GIT_MARKER_READ_BYTES);
    const n = fs.readSync(fd, buf, 0, GIT_MARKER_READ_BYTES, 0);
    return buf.toString('utf8', 0, n).startsWith('gitdir:');
  } catch { return true; } finally { try { fs.closeSync(fd); } catch { /* already closed */ } }
}
// Every git marker from `dir` up to the filesystem root, nearest first. `dir` is the resolved folder, so the disk decides every link.
function gitTopsAbove(dir) {
  const tops = [];
  for (let d = dir; ; d = path.dirname(d)) {
    if (isGitMarker(path.join(d, '.git'))) tops.push(d);
    if (path.dirname(d) === d) return tops;
  }
}
// The environment is the room's ONE helper (git-env.mjs, CWK-133): the whole GIT_* family deleted, case-insensitively, so an inherited
// GIT_DIR / GIT_INDEX_FILE cannot point the check at a different repository.
// The ONE git spawn in this lib, shared by every question below (R14 D3's rail, pinned by apply.test.mjs: an explicit timeout, the
// stripped environment, no shell, a bounded listing). It lists every path of the repository whose top it is run from.
function gitListTop(top) {
  try {
    // `cwd` is fixed; `-C` names the repository
    return spawnSync('git', ['-C', top, '--no-optional-locks', '-c', 'core.fsmonitor=false', 'ls-files', '-z'],
      { cwd: path.dirname(process.execPath), env: gitEnv(), timeout: GIT_TRACKED_TIMEOUT_MS, windowsHide: true, maxBuffer: __testHooks.gitMaxBuffer });
  } catch (e) { return { error: e }; }
}
// The listed paths (relative to `top`) whose folder the FILESYSTEM resolves to `dir`. A listed path shallower
// than the folder cannot lie inside it and is skipped first. Each folder name on the way is resolved once; more names than
// __testHooks.gitMaxNames is a refusal, never a partial answer.
function listedUnder(raw, top, dir) {
  // The list is read as bytes; one that is cut short, or that does not read back byte for byte, is refused.
  const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
  if (bytes.length && bytes[bytes.length - 1] !== 0) return { failed: 'the list is cut short' };
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) return { failed: 'the list holds a name that cannot be read' };
  const own = physicalForCreate(dir), base = physicalForCreate(top);
  if (!own || !base) return { failed: 'the folder or its repository top does not resolve' };
  const rel = path.relative(base, own);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) return { failed: 'the folder is not inside its repository top' };
  const want = rel ? rel.split(path.sep) : [];
  const resolved = new Map();
  const isSame = (key, i) => {
    if (!resolved.has(key)) {
      if (resolved.size >= __testHooks.gitMaxNames) throw Object.assign(new Error('too many folder names'), { code: 'TOO_MANY_NAMES' });
      const listedPrefix = physicalForCreate(path.join(base, key)), ownPrefix = path.join(base, ...want.slice(0, i));
      resolved.set(key, !!listedPrefix && (listedPrefix === ownPrefix || (containedIn(listedPrefix, [ownPrefix]) && containedIn(ownPrefix, [listedPrefix]))));
    }
    return resolved.get(key);
  };
  try {
    const paths = text.split('\0').filter(Boolean).filter((f) => {
      const parts = f.split('/');
      if (parts.length < want.length) return false;
      for (let i = 1; i <= want.length; i++) if (!isSame(parts.slice(0, i).join('/'), i)) return false;
      return true;
    });
    return { paths };
  } catch (e) {
    if (e && e.code === 'TOO_MANY_NAMES') return { failed: 'too many folder names to examine' };
    return { failed: String((e && (e.code || e.name)) || 'error') };
  }
}
// Asks every repository above `dir`, nearest first. { absent: true } when git is not installed (the named residual); { failed, git }
// when one of them could not answer (a refusal); otherwise { hits: [{ top, rel }] }, the tracked paths that lie in `dir`.
function trackedUnder(dir) {
  const phys = physicalForCreate(path.resolve(dir));
  if (!phys) return { failed: 'the folder does not resolve' };
  const hits = [];
  for (const top of gitTopsAbove(phys)) {
    const r = gitListTop(top);
    if (r.error && r.error.code === 'ENOENT') return { absent: true };
    if (r.error || r.status !== 0 || r.signal) {
      const how = r.error ? String(r.error.code || r.error.name || 'error') : r.signal ? `signal ${r.signal}` : `exit ${r.status}`;
      return { failed: how, git: true, top };
    }
    const under = listedUnder(r.stdout, top, phys);
    if (under.failed) return { failed: under.failed, top };
    if (under.paths.length > __testHooks.gitMaxPaths) return { failed: 'listing too large to examine', top };
    for (const rel of under.paths) hits.push({ top, rel });
  }
  return { hits };
}
function gitTrackedRecoveryInputs(txDir, journalPath, snapDir) {
  const t = trackedUnder(txDir);
  if (t.absent) return { tracked: 0, failed: null }; // git is absent: the named cannot-tell residual
  if (t.failed) return { tracked: 0, failed: t.failed, top: t.top };
  if (!t.hits.length) return { tracked: 0, failed: null };
  const physJournal = physicalOrNull(journalPath);
  const txPhys = physicalOrNull(txDir);
  if (!physJournal || !txPhys) return { tracked: 0, failed: 'journal path not resolvable' };
  const physSnap = typeof snapDir === 'string' && snapDir !== '' ? physicalForCreate(snapDir) : null;
  let tracked = 0;
  for (const { top, rel } of t.hits) {
    const phys = physicalOrNull(path.join(top, rel));
    if (phys && (phys === physJournal || (physSnap && containedIn(phys, [txPhys]) && containedIn(phys, [physSnap])))) tracked++; // physSnap is journal-derived: it only NARROWS the trusted tx dir
  }
  return { tracked, failed: null };
}
// 15b fire 59 (INSPECT L58-1): does git TRACK anything in CoalWash's own folder `dir` (the tx dir)? Git ignore rules never apply to a
// tracked path, so the catch-all `.gitignore` cannot keep a write there out of the next `git commit -a`: a repository that commits
// `.claude/coalwash/keeps.json`, a bin index, the journal or the `.gitignore` itself would get CoalWash's write (a keep's anchor quotes
// memory content) staged. Every writer of the folder asks this FIRST, before it creates or rewrites anything there, and refuses on a
// reason. Every repository above the folder is asked. Returns null (nothing tracked, or no repository / no git: the no-external-assumption
// fallback) or the reason. A query that could not finish where a repository IS present refuses: the room's rule, an erroring check on a
// subject already on disk means refuse. Never on a hook path (Phoenix #5: hooks spawn nothing); the airbag's writes sit under a
// session-id folder a repository cannot name in advance.
export function trackedInOwnFolder(dir) {
  const t = trackedUnder(dir);
  if (t.absent) return null; // git is absent: the named cannot-tell residual, as in gitTrackedRecoveryInputs
  if (t.failed) return `cannot tell whether git tracks files in ${escapeShownPath(dir)} (${t.git ? `git ls-files: ${t.failed}` : t.failed}${t.top ? `, asked in the repository at ${escapeShownPath(t.top)}` : ''}) — refusing, since a write over a tracked file would reach the next commit`;
  const n = t.hits.length;
  if (!n) return null;
  return `git tracks ${n} file(s) in ${escapeShownPath(dir)} — CoalWash writes nothing into its own folder while the repository tracks files there, since a write over a tracked file would reach the next commit (in the repository at ${escapeShownPath(t.hits[0].top)}, look for the files it tracks under ${escapeShownPath(path.relative(t.hits[0].top, physicalForCreate(path.resolve(dir)) || path.resolve(dir)).split(path.sep).join('/') || '.')})`;
}
// onFence (fire 119): called with the fence's label just before applyPlan re-reads its locks, so a test can steal one there.
export const __testHooks = { collectMdFiles, listedUnder, normPostTextsBuilds: 0, isGitSegment, inGitDir, isGitMarker, STAGED_BYTES_MAX, gitMaxBuffer: GIT_TRACKED_MAX_BYTES, gitMaxPaths: GIT_TRACKED_MAX_PATHS, gitMaxNames: GIT_TRACKED_MAX_NAMES, onFence: null, onReplayJudged: null };
const JOURNAL_NAME = 'journal.json'; // CoalHearth-visible WAL location: <project>/.claude/coalwash/journal.json
const LOCK_NAME = '.coalwash.lock';
const GLOBAL_LOCK_NAME = '.coalwash-global.lock'; // the global-slice lock, at the ~/.claude root (an inert engine primitive; task #13 moved only the per-project state + update stamp, not this lock)
const SNAP_MARKER = 'snap.complete';

// A target whose files live in the user home's GLOBAL class-B (the global
// CLAUDE.md closure — class-b.mjs's own scope:'global') additionally locks
// HERE, beside the global state file — a per-project lock alone cannot see
// TWO DIFFERENT projects both mutating the same global file (design-pass item,
// MEMORY.md "THE SHARED GLOBAL SLICE").
export function globalLockPath(home = os.homedir()) {
  return path.join(claudeBaseDir(home), GLOBAL_LOCK_NAME);
}

// ---------------------------------------------------------------------------
// small durable-write helpers
// ---------------------------------------------------------------------------
// Exported so estate-archive.mjs reuses the SAME durability primitive (H4 —
// flock-canonical strength, not a second copy). NOTE the module cycle it forms
// (estate-archive -> apply -> retier -> estate-archive): both are function
// DECLARATIONS bound at CALL time, so ESM resolves it safely — identical
// reasoning to the keeps/bins/retier cycles documented in the header.
// U7 HIGH (CB board 2026-08-31, judge-confirmed at source on `017d998`) — the
// class-B TWIN of the class-A blob-symlink arbitrary-write already closed at
// `5ba5254`. This was `fs.openSync(p, 'w')` straight onto the destination, and a
// 'w' open FOLLOWS a symlink sitting there; `atomicWrite` (now folded in below)
// additionally handed it a fully DERIVABLE temp, `<target>.coalwash-tmp`. So
// anyone able to write the directory holding a class-B memory file could
// pre-place an alias at that path and have the wash push the file's bytes
// through it, outside every approved root, with the run still reporting ok:true.
// Reproduced live before the fix with an unprivileged hardlink stand-in
// (apply.test.mjs's U7 HIGH test — file symlinks are EPERM on this box).
//
// THE CURE IS THE ONE THIS ROOM ALREADY PROVED, ported not reinvented
// (node/runtime.md §5; explode.mjs's four write sites): open an O_EXCL fresh
// inode at an UNPREDICTABLE temp, then `renameSync` it into place — rename
// REPLACES a directory entry instead of writing through whatever sits there, so
// the destination is never opened for write at all.
//
// WHY THE EXCL SITS ON THE TEMP AND NOT ON `p` — the trap that makes the naive
// fix wrong: callers legitimately OVERWRITE (writeJournal rewrites the same path
// on every step; the estate `.gz` recovery write re-lands a dest), and 'wx' on
// the destination would fail closed on a CORRECT operation. On the temp, a
// pre-existing entry is genuinely an error. Same split `5ba5254` argued.
//
// The two guards are CROSS-NATURE by design: the random name removes the
// PRECONDITION (nothing can be pre-placed at a path an attacker cannot predict),
// O_EXCL defeats a race that guesses right anyway. The `.coalwash-tmp` marker is
// kept so a crash-stranded scratch file is still attributable to this tool.
//
// #57 FILESYSTEM-SEMANTICS-ASSUMPTION (MASTER-LOSS-TAXONOMY) moves HERE with the
// rename it governs: rename is atomic ONLY within one directory on one
// filesystem — cross-device it throws EXDEV (the Claude Code #32533 class). The
// temp is a string SUFFIX on `p`, so same-directory holds BY CONSTRUCTION, not
// by inspection. An EXDEV (or any other failure) reaps the temp HERE, at the
// site that created it — a name-based sweep at a distance cannot find an
// unpredictable name — and surfaces to applyPlan's step catch -> whole-run
// rollback: fail-closed, destination untouched, no stranded temp.
// 29n F470-f: the temp is created with `mode` (owner-only 0600 by default). A rewrite of a user file passes that file's own mode.
// ORDER 1351: writes all of buf or throws. The loop repeats the call for what is left, and a call that makes no progress throws, so it cannot spin (the guard writeFull in explode.mjs carries).
function writeAllOrThrow(fd, buf) {
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off);
    if (!(n > 0)) { const e = new Error('write made no progress'); e.code = 'EIO'; throw e; }
    off += n;
  }
}
// ORDER 1351: a file a replay could not put back, named by its path (JSON-escaped, as the refusals escape it) and the code its write gave.
function unrestoredNote(list) {
  return list.length ? ` (not put back: ${list.map((x) => `${JSON.stringify(x.path)} (${x.code})`).join(', ')})` : '';
}
export function writeDurable(p, data, mode = 0o600) {
  const tmp = `${p}.${crypto.randomBytes(12).toString('hex')}.coalwash-tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', mode);
    // ORDER 1351: every byte is down, or the write throws before the rename. A Buffer, so every
    // call goes through fs.writeSync, which a test can replace.
    writeAllOrThrow(fd, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, p);
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* best-effort */ } }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* best-effort reap */ }
    throw e;
  }
  fsyncDirBestEffort(path.dirname(p));
}
// an undo write puts the snapshot bytes back the way the forward path writes them: a temp beside the target, then a rename
// over it. A link at the target is REPLACED, never followed, so the file it points at is never written. The target folder is
// re-resolved and must equal the literal folder the target names, and sit inside the trusted roots; any refusal THROWS, and the
// caller counts one failed restore. No in-place fallback: when the rename fails the target is left as it was.
// Callers pass the LITERAL target (path.resolve of the manifest row): the folder check compares the literal folder with its own
// resolution, so a folder that resolves elsewhere is refused. A link at the target is replaced. A plain file that already holds
// the copy bytes is left alone.
export function restoreFile(target, buf, snapPath, roots) {
  const parent = path.dirname(target);
  const parentPhys = physicalOrNull(parent);
  if (!parentPhys || parentPhys !== parent || !containedIn(parentPhys, roots)) throw new Error(`restore refused: the folder of ${target} does not resolve to itself inside the trusted roots`);
  // a target that already holds the copy bytes is left alone: no rename, so a file held open cannot fail a restore it never needed.
  let cur = null;
  try { cur = fs.lstatSync(target); } catch { cur = null; }
  const same = cur && cur.isFile() && cur.size === buf.length ? repoReadOutcome(target, null, buf.length).buf : null;
  if (same && same.equals(buf)) return;
  let mode = fileModeOr600(snapPath);
  try { const st = fs.lstatSync(target); if (st.isFile()) mode = st.mode & 0o777; } catch { /* absent: the snapshot copy mode */ }
  writeDurable(target, buf, mode);
}
const digest = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
// T-36B-L1: what sits at a replay target: 'absent', the sha256 of a plain file, 'link', 'not-a-file', or null when it cannot be read.
function replayState(p, type) {
  let st;
  try { st = fs.lstatSync(p); } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'absent' : null; }
  if (st.isSymbolicLink()) return 'link';
  if (!st.isFile()) return 'not-a-file';
  // a rewrite or delete target was admitted under MAX_DOC_BYTES; a create's own undo already reads the file whole
  const buf = repoReadOutcome(p, null, type === 'create' ? Number.MAX_SAFE_INTEGER : MAX_DOC_BYTES).buf;
  return buf ? digest(buf) : null;
}
// Each journal step carries `post`: the one state, besides the snapshot's own, that a replay may write over (first what the step
// writes). When a journal is KEPT, a target seen holding anything else loses it for good. A target that cannot be read keeps it.
function noteKeptState(step, p) {
  const now = replayState(p, step.type);
  if (now !== null && now !== step.post) step.post = '';
}
export function fsyncDirBestEffort(dir) {
  // POSIX: makes the rename itself durable. Windows: opening a dir fd throws —
  // best-effort by design (honest ceiling, documented above).
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* best-effort */ }
}
// `atomicWrite` is GONE, folded into writeDurable above (U7): its whole body —
// sibling temp, fsync, rename over the target, dir fsync — is now what every
// durable write does, so a separate wrapper was one derivable-temp footgun with
// a second name on it. The one caller (the rewrite step) calls writeDurable
// directly; the #57 EXDEV invariant moved with the rename that owns it.

// 0h: what a rewrite CUT, for the bin: every line of the original that is not in place in the new text, blank lines too,
// each with its own line end, and their numbers in the old file. Put back at those numbers, the lines of a rewrite that
// only cut give the old file byte for byte. `at` is null where a line moved and no number can be said.
function removedLines(origText, newText) {
  const split = (text) => {
    const parts = String(text).split(/(\r?\n)/); // line, end, line, end, ...
    const out = [];
    for (let k = 0; k < parts.length; k += 2) {
      if (parts[k] || parts[k + 1]) out.push({ text: parts[k], end: parts[k + 1] || '', key: parts[k].trim() ? parts[k].trimEnd() : parts[k], at: k / 2 + 1 }); // a blank line is a line, as it is spelled
    }
    return out;
  };
  const old = split(origText);
  const next = split(newText);
  const count = (list) => list.reduce((m, l) => m.set(l.key, (m.get(l.key) || 0) + 1), new Map());
  const before = count(old);
  const after = count(next);
  const left = new Map(before); // copies of each line still ahead in the original
  const unmet = new Map(); // line -> indexes of the original that met no line of the rewrite
  const gone = []; // indexes of the original whose text is not in place as it was
  let j = 0;
  old.forEach((l, i) => {
    while (j < next.length && !left.get(next[j].key)) j++; // a line of the rewrite that nothing ahead can meet
    if (j < next.length && next[j].key === l.key) {
      if (next[j].text !== l.text) gone.push(i); // its end spaces alone went
      j++;
    } else if (unmet.has(l.key)) {
      unmet.get(l.key).push(i);
    } else {
      unmet.set(l.key, [i]);
    }
    left.set(l.key, left.get(l.key) - 1);
  });
  let told = true;
  for (const [key, n] of before) {
    const went = n - (after.get(key) || 0);
    if (went <= 0) continue;
    const at = unmet.get(key) || [];
    if (at.length > went) told = false; // more like lines are out of place than went: a move, so no number is said
    for (let k = at.length - went; k < at.length; k++) gone.push(at[k]); // one by one: a long list is never spread
  }
  gone.sort((x, y) => x - y);
  const text = gone.map((i) => old[i].text + old[i].end).join(''); // each line with its own end
  return { text, at: told ? gone.map((i) => old[i].at) : null };
}

// SHARED whitespace-normalized substring survival — grad7 ruling Root B: the
// merge-pair content-containment check (below, in applyPlan) reused this
// technique via a comment ("reusing the KEEPS-GATE's own technique") but the
// KEEPS-GATE's own `norm` was a LOCAL const the merge-pair block never saw —
// the author believed they had copied it; two divergent copies of one
// intended helper is the exact twin-drift shape this file's own case-fold
// primitives were already fixed for (see config-load.mjs). Hoisted to module
// scope so there is now ONE function, not a belief that two matched.
// Collapses all whitespace runs (incl. line-ending differences: CRLF vs LF,
// re-indentation) to a single space — survives the transforms round-8 named
// (CRLF-normalize, re-indent). Does NOT survive a transform that removes
// content outright (frontmatter-strip-before-absorb, section-reorder that
// drops a section) — those are content changes, not whitespace reshaping,
// and no substring check of any shape can distinguish "reshaped" from
// "shortened" without a real diff; named as the fix's honest limit, not
// silently claimed closed.
// grad7 findings-back (round 9 dispatch): the hoist above closed the twin-
// drift but paid for it — a caller with a hot loop over MANY needles against
// the SAME haystacks (the KEEPS-GATE below: one call per keep, per action)
// re-ran normWhitespace() over every haystack on EVERY call, even though the
// haystacks themselves are constant for the whole loop. Measured: 98ms ->
// 3,183ms at 1.2MB of post-texts / 500 miss-path calls (20 keeps x 25
// actions) — a 32.5x regression on the apply hot path. Fix: an OPTIONAL
// third argument lets a hot-loop caller pre-normalize its haystacks ONCE and
// pass them in; textSurvives stays the single shared helper (the whole point
// of the hoist) rather than growing a second, drifting copy for "the fast
// case". A caller that doesn't pass it (the merge-pair check, a bounded,
// cold call) keeps the old lazy-normalize-per-call behavior unchanged.
const normWhitespace = (s) => String(s).replace(/\s+/g, ' ').trim();

// `haystackLineParts` and `strict` were read ONLY by the multi-line branch the
// r33 ascent removed with the anchor-check cluster; both are gone rather than
// left as parameters nothing reads. The two live callers — the KEEPS-GATE's
// general sweep and the merge-pair delete-exclusion — never used either.
function textSurvives(needle, haystacks, normHaystacks) {
  if (haystacks.some((t) => t.includes(needle))) return true;
  // The multi-line branch here was the anchor-check cluster's only consumer
  // (needleIndentShape + indentRelativeSurvives). r33 ASCENT, main's ruling:
  // the cluster does not ascend, so a multi-line needle now falls through to
  // the normalized-substring check below — which is exactly what main's own
  // KEEPS-GATE `survives` has always done for every needle, single- or
  // multi-line. STATED, not smoothed: this is a real behaviour change on the
  // multi-line path, in the PERMISSIVE direction (a structurally-escaped
  // anchor whose bytes still appear somewhere now counts as surviving).
  const normNeedle = normWhitespace(needle);
  const norms = normHaystacks || haystacks.map(normWhitespace);
  return norms.some((t) => t.includes(normNeedle));
}


// ---------------------------------------------------------------------------
// wikilink-orphan advisory (post-apply, NEVER a block) — the git
// filter-branch cross-reference lesson: RE-TIER's unreferencedTopics() keeps
// a still-referenced topic in the tree, but the ordinary plan path
// had no equivalent — a plan could delete a topic some SURVIVING file still
// points at ([[wikilink]] / name mention) with no signal. A deliberate delete
// is legitimate, so this only earns ONE advisory line on the receipt.
// ---------------------------------------------------------------------------
const DEADLINK_FILE_CAP = 2000; // defensive walk bound; hitting it only under-reports (advisory-safe)

// Surviving .md files under the plan's own roots. The tx dir subtree is
// excluded — its snapshots/bins CONTAIN the deleted bytes and would mark
// every delete "still referenced". Bounded, fail-silent per entry.
// B9 (29oy fire 947, reader class move (d)): each entry is { p, root }, `root` the PHYSICAL walk root the path must stay inside. A child
// whose realpath is not inside that root (a folder swapped for a link after the listing) is skipped, and the read below is contained to
// the same root through repoReadOutcome. A check at one moment: a swap between it and the read still follows (SECURITY.md Known limits).
function collectMdFiles(root, txPhys, out, rootPhys = null) {
  if (out.length >= DEADLINK_FILE_CAP) return;
  let st = null;
  try { st = fs.statSync(root); } catch { return; }
  if (st.isFile()) { if (/\.md$/i.test(root)) out.push({ p: root, root: rootPhys || path.dirname(root) }); return; }
  if (!st.isDirectory()) return;
  const walkPhys = rootPhys || physicalOrNull(root);
  if (!walkPhys) return;
  if (txPhys && physicalOrNull(root) === txPhys) return; // never read our own snapshots/bins
  let names;
  try { names = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const d of names) {
    if (out.length >= DEADLINK_FILE_CAP) return;
    const p = path.join(root, d.name);
    const phys = physicalOrNull(p);
    if (!phys || !containedIn(phys, [walkPhys])) continue; // fail closed: not inside the walk root now
    if (d.isDirectory()) collectMdFiles(p, txPhys, out, walkPhys);
    else if (d.isFile() && /\.md$/i.test(d.name)) out.push({ p, root: walkPhys });
  }
}

// Basenames of deleted .md topics that surviving files still reference.
// Reuses RE-TIER's reference test VERBATIM: a deleted topic modeled with
// EMPTY own-text is "unreferenced" iff no survivor mentions its basename or
// stem; everything NOT unreferenced is still pointed at -> the advisory set.
function deadLinkScan(actionable, physRoots, txDir) {
  const deleted = actionable.filter((a) => a.type === 'delete' && /\.md$/i.test(a.phys));
  if (!deleted.length) return [];
  const txPhys = physicalOrNull(txDir);
  const files = [];
  for (const root of physRoots) collectMdFiles(root, txPhys, files);
  if (!files.length) return [];
  // CWK-137: bounded + kind-gated. A surviving .md over MAX_DOC_BYTES (or one that turned out not to be a regular
  // file) contributes nothing: the advisory then UNDER-reports, which is its safe direction, and no file is read whole.
  // B9 (29oy fire 947): each read is contained to its own physical walk root (repoReadOutcome's containment and identity), no longer null.
  const surviving = files
    .map((f) => readRepoFileBounded(f.p, f.root, MAX_DOC_BYTES) ?? '')
    .join('\n');
  const topics = deleted.map((a) => ({ path: a.phys, basename: path.basename(a.phys), text: '', mtimeMs: 0 }));
  const unref = new Set(unreferencedTopics({ topics }, surviving).map((t) => t.path));
  return topics.filter((t) => !unref.has(t.path)).map((t) => t.basename);
}

// The ONE advisory line (program-built; a caller places it on the receipt
// verbatim). null when there is nothing to say — silence is the norm.
export function deadLinkLine(deadLinks) {
  if (!Array.isArray(deadLinks) || !deadLinks.length) return null;
  const head = deadLinks.slice(0, 5).map((n) => escapeRawControls(String(n))).join(', ');
  return `advisory: ${deadLinks.length} deleted topic(s) still referenced by surviving files (possible dead [[link]]s): ${head}${deadLinks.length > 5 ? ', …' : ''} — a deliberate delete is fine; recovery door: CoalWash's restore command, --from <a file holding the id>`;
}

// Routes through THE canonicalization primitive (config-load canonicalOrNull):
// .native so an 8.3 short name expands, and a shape it cannot canonicalize (UNC,
// \\?\) yields null so the caller fails closed. Was a bare realpathSync, which
// left a short-name / UNC alias comparing UNEQUAL to the same real directory —
// defeating both the config-territory guard and the older home-swallow guard.
function physicalOrNull(p) {
  return canonicalOrNull(p);
}
// CONSOLIDATED (R5): the duplicate local copy is GONE — apply.mjs imports THE
// containment primitive from class-b.mjs, which already carried the exported twin
// (bodies were identical but for the `export` keyword, and this module already
// imported class-b, so the dedup cost no new dependency edge). One concept, one
// implementation. The class-A engine keeps its own standalone twin ON PURPOSE — it
// may not import this chain — and twin-pin.test.mjs pins the two BEHAVIOURALLY,
// which is exactly why class-A is free to diverge structurally: there is no shared
// primitive to twin, and there does not need to be.

// Flag-not-rewrite sniff (ports e2defrag's rewrite-what-you-can't-parse; the
// NUL-sniff mirrors CoalLedger beta.5's doc-unreadable guard, flock-canonical):
// a NUL byte marks binary/undecodable content; an opening frontmatter fence
// that never closes marks a file our frontmatter tooling cannot faithfully
// parse. Either way the REWRITE is refused (flagged to the caller) — deletes
// are not sniffed, they stay behind the stricter pinned + containment gates
// (delete authorization itself is plan-sourced, below; UNDO is the safety net).
export function sniffUnrewritable(buf) {
  if (buf.includes(0)) return 'binary content (NUL byte) — flagged, not rewritten';
  const text = buf.toString('utf8');
  // ── THE ROUND TRIP (USER ruling 2026-07-28) ────────────────────────────────
  // A REWRITE reads the file as TEXT, so a byte that is not valid UTF-8 came
  // back as U+FFFD and was then written OVER the original — the live file lost
  // the byte, permanently. Measured through the shipped door: `sniffUnrewritable`
  // returned null and applyPlan reported ok.
  //
  // THE GATE CANNOT COVER THIS, which is why the refusal has to live here:
  // checkFidelity compares structured tokens of before and after, and BOTH sides
  // were decoded the same lossy way, so the inventories match and nothing drops.
  //
  // WHY A ROUND TRIP AND NOT AN ENCODING DETECTOR: a detector guesses, and a
  // wrong guess is a NEW risk on a tool that overwrites memory. `decode ->
  // re-encode -> compare bytes` asks the only question that matters — can this
  // file survive the trip we are about to put it through — and answers it
  // exactly, deterministically, with no table and no heuristic. Valid UTF-8 is
  // byte-identical through it whatever the script; Thai, CJK and emoji pass by
  // construction, and a control test pins that so nobody reads this as an
  // ASCII rule.
  //
  // ORDER: after the NUL check (cheaper, and it already catches UTF-16/binary)
  // and BEFORE readFrontmatter — there is no point parsing a decode that is
  // already known to be lossy.
  //
  // THE DECLARED TRADE: a non-UTF-8 file is FLAGGED, not washed. Yield loss,
  // never safety loss, and the user has a way out — convert it to UTF-8 and
  // CoalWash treats it normally — so the message says so rather than reporting
  // a vague "unverifiable" that sounds like CoalWash is confused about its own
  // state.
  // DELETES DO NOT PASS THROUGH THIS GUARD — nothing is rewritten and the bins
  // bank the original bytes. They are NOT decode-free, though, and the earlier
  // wording here ("deletes never decode") was an absolute in a scope paragraph,
  // which is exactly what stops the next reader looking: `isPinned` decodes a
  // 64 KiB head on every delete to read the pin. That decode fails CLOSED —
  // undecodable head, or a block that does not close inside the window, is
  // `unverifiable` = pinned = refuse — so the delete path is safe by its own
  // gate, not by never decoding.
  if (!Buffer.from(text, 'utf8').equals(buf)) {
    return 'not valid UTF-8 — a legacy single-byte encoding (CP1252 / Latin-1, e.g. a Notepad "ANSI" save) or another non-UTF-8 encoding: rewriting it would replace the undecodable bytes with U+FFFD and lose them permanently — flagged, not rewritten (convert the file to UTF-8 and CoalWash will wash it normally)';
  }
  // ONE frontmatter primitive, shared with isPinned and the gate's
  // frontmatterKeys (fidelity-gate.mjs) — see its comment for why a private
  // `/^---\r?\n/` here was blind to a BOM. This caller's safe direction: an
  // unverifiable head means "do not rewrite".
  const fm = readFrontmatter(text);
  if (fm.state === 'unverifiable') return `${fm.why} — flagged, not rewritten`;
  // ROUND 7 (amended rc.10). `pinVerdict` also refuses an unreadable block —
  // since the two-tier gate, per-file there too (incapacity never aborts the
  // plan any more; only a MARKER pin does). This sniff stays the rewrite
  // path's FIRST refusal because it reads the FULL text (the pin window is
  // 64 KiB) and its reason names the user's problem plus the way out rather
  // than a pin-shaped message.
  const parsed = frontmatterBlockParse(fm.block);
  if (parsed.unreadable) {
    return `${parsed.unreadable}: CoalWash cannot prove which frontmatter keys are top-level, so it will not rewrite this file — flagged, not rewritten (put the block on one indentation as plain \`key: value\` lines, or remove the frontmatter, and CoalWash will wash it normally)`;
  }
  return null;
}

// pinned: true in a leading frontmatter block = PIN-protected (gap #1) —
// immune to trim/delete. FAIL-CLOSED: any state we cannot verify counts as
// pinned (refuse to touch), matching the realpath/containment fail-closed
// discipline — "untouchable at all" must not degrade to fail-open on a read
// error or a frontmatter block we could not fully read.
const PIN_READ_BYTES = 65536; // covers any sane frontmatter; a block that does not close within this = unverifiable
// WHAT CLEARS A PIN, and it is an ALLOWLIST because the OTHER answer deletes
// files. Round 4 fixed the fence by making `'none'` EARNED; this is the same
// polarity one layer up: `pinned:` present and NOT pinned is earned by one of
// these three explicit negations, and every other value — `maybe`, `0`, `[]`,
// empty, or a spelling nobody has thought of — refuses. Three members, checkable
// by reading them; that is a statement about THIS LIST, not about YAML.
// THE PRICE, pinned by its own test: a `pinned: n` (YAML 1.1 false) file is
// refused too. Yield loss, never safety loss — the deliberate direction for a
// predicate whose `false` authorises destruction.
const PIN_CLEARED = new Set(['false', 'no', 'off']);
// THE FLOOR (round 6). This is the predicate G3-1 retired, and it is here as a
// CLAUSE rather than as a test oracle because a test cannot protect a file.
// G3-1 kept it in the suite instead and asserted a universal — "whatever it
// protected stays protected" — over SEVEN hand-written strings. The universal
// was false: `\s` spans LINE TERMINATORS and a one-parse-per-LINE reader cannot,
// so `pinned` + newline + `: true` was PIN-protected before G3-1 and DELETED
// after it (1458 of the 19683 shapes this regex admits, measured against the
// pre-fix engine as the control).
// WHAT IS CLAIMED, AND ITS BOUND: over the block `readFrontmatter` returns, this
// predicate's verdict is OR'd in, so its protected set is a floor BY
// CONSTRUCTION — same regex, same input, and a `true` here can never be undone
// below. That is a statement about THIS clause, not about pin spellings in
// general, and the per-slot sweep in the suite is what proves the clause is
// actually wired.
// WHY THIS IS NOT THE TWO-READER DEFECT COMING BACK: G3-1's bug was two readers
// disagreeing where the answer that LOSES authorises a delete. This is a
// monotone widening — it can only ever ADD pins, never remove one — so there is
// no verdict it can win that costs a file. Do not "simplify" it away.
const RETIRED_PIN_FLOOR = /^pinned\s*:\s*true\s*$/m;
const unquote = (s) => (s.length > 1 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0] ? s.slice(1, -1) : s);
// A YAML comment starts at ` #`; stripping it can only ever REMOVE characters,
// so it cannot manufacture a member of PIN_CLEARED out of quoted content (an
// unbalanced quote survives unquote and misses the set).
const pinValueClears = (raw) => PIN_CLEARED.has(unquote(String(raw).trim().replace(/\s+#.*$/, '').trim()).trim().toLowerCase());
const pinKey = (k) => unquote(String(k).trim()).trim().toLowerCase() === 'pinned';
// THE VERDICT CARRIES ITS TIER (rc.9 station-3 MED — the whole-plan DELETE
// abort). `pinned` is the boolean every caller always had; `marker` says WHY:
//   marker: true  — a pin was actually READ (`pinned: true` via the floor or a
//                   parsed entry). A plan naming such a file violated an
//                   explicit user marker -> the plan is malformed, distrust it
//                   whole (applyPlan aborts, unchanged behaviour).
//   marker: false — refusal from INCAPACITY (unverifiable head, unreadable
//                   block, read error). That is CoalWash's own limitation, not
//                   the plan's fault -> applyPlan refuses that file PER-FILE
//                   (untouched, flagged with the way out) and the rest of the
//                   plan proceeds — the same channel sniffUnrewritable gives
//                   rewrites. The refused file itself is equally safe on both
//                   tiers; the tier only decides whether the REST of the plan
//                   is trusted.
//
// CORRECTED (grad6 §1c, round-6 CoalBoard verdict): each bullet above is true
// on its own, but read together they read as if the two `marker: true` paths
// (the RETIRED_PIN_FLOOR regex and the parsed-entry check) are the COMMON
// outcome for anything pin-shaped, with incapacity as the exception. Measured
// the other way: a 63-cell battery (spelling variants x junk-shapes of
// "something pin-like") landed 42 of 63 on INCAPACITY, not the marker path,
// BECAUSE `parsed.unreadable` (the incapacity check, just below) runs BEFORE
// the parsed-entry check and intercepts anything the block-reader cannot
// fully account for -- which is most real-world junk. So the marker tier is
// a NARROW trigger, not a broad catch for anything that merely resembles a
// pin -- but the two paths are narrow for DIFFERENT reasons. Only the
// parsed-entry check requires the whole block to be cleanly, completely
// parseable (`parsed.unreadable` gates it before `entries.some` runs); the
// floor (RETIRED_PIN_FLOOR, above) is a raw regex over the untouched block
// text that runs BEFORE any parse is attempted, so it has no parseability
// precondition at all -- a block that is otherwise unparseable junk still
// hits the floor if one line matches `pinned: true` exactly, by design (a
// monotone widening, see its own comment above). The common case for
// messy/malformed content is still the gentler per-file incapacity refusal
// below, not a whole-plan abort.
export function pinVerdict(file) {
  try {
    // REPO_READ_FLAGS: a FIFO at the pin path returns at once, and the fstat below refuses it (the catch is fail-closed).
    const fd = fs.openSync(file, REPO_READ_FLAGS);
    let head;
    let truncated;
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error('pin path is not a regular file'); // a special file reads nothing; the catch refuses it
      const buf = Buffer.alloc(PIN_READ_BYTES);
      const n = fs.readSync(fd, buf, 0, PIN_READ_BYTES, 0);
      head = buf.toString('utf8', 0, n);
      // COMPLETENESS IS A PROPERTY OF THE FILE, NEVER OF THE READ. This line
      // used to be `n < PIN_READ_BYTES` — "a short read reached EOF" — which
      // infers completeness from the byte COUNT, and `read(2)` may legally
      // return fewer bytes than asked for. #57 FILESYSTEM-SEMANTICS below
      // already names the mounts where that happens. A short read then looked
      // exactly like end-of-file, `$` fabricated a close, and G3-2 was open
      // again on any such mount. `fstat` answers the actual question and is
      // exact, so it also closes the residual the byte count carried: a file of
      // EXACTLY PIN_READ_BYTES was treated as truncated, which refused the one
      // complete shape that closes only via `$` (last bytes = the fence).
      // Taken AFTER the read on purpose: a concurrent append then shows up as
      // truncated, which is the safe direction.
      truncated = fs.fstatSync(fd).size > n;
    } finally {
      fs.closeSync(fd);
    }
    // ONE frontmatter primitive (fidelity-gate.mjs readFrontmatter), shared with
    // sniffUnrewritable above and the gate's frontmatterKeys. THE LINE THAT USED
    // TO BE HERE — `if (!/^---\r?\n/.test(head)) return false; // no frontmatter
    // opener = definitely not pinned` — was this whole function's contract
    // inverted by one word. "definitely" was a confident claim that was simply
    // false: a 3-byte UTF-8 BOM in front of the fence makes the test say no, so a
    // `pinned: true` file read as UNPINNED and applyPlan DELETED it. The docstring
    // above already promised fail-closed; that line was the one place the code
    // did not do it. Each state's direction is now declared explicitly rather
    // than falling out of a boolean's default branch.
    // `truncated` is the whole of G3-2: `head` is a 64 KiB WINDOW, and until
    // this argument existed the primitive read the end of that window as a
    // legitimate end-of-file. A `\n---` landing on the cut therefore fabricated
    // a close and every key past it — including the pin — went unseen.
    const fm = readFrontmatter(head, { truncated });
    // Unverifiable = an undecodable head (encoding preamble) OR an opener that
    // does not close inside PIN_READ_BYTES -> refuse to touch.
    if (fm.state === 'unverifiable') return { pinned: true, marker: false, why: fm.why || 'frontmatter unverifiable inside the pin read window' };
    if (fm.state === 'none') return { pinned: false, marker: false }; // decodable, and genuinely no frontmatter
    // ONE READER (G3-1). This used to be a PRIVATE /^pinned\s*:\s*true\s*$/m
    // over the block the primitive returned, while fidelity-gate's
    // frontmatterKeys parsed the SAME block with a different regex — and the
    // gate counted a `pinned` key in six spellings this predicate called
    // unpinned, so applyPlan deleted them. The fix is not a cleverer regex (that
    // would be the sixth patch on this one line); it is that there is now only
    // one parse of the block, and this caller declares its own safe direction
    // over the entries — LOOSE ENTRIES INCLUDED, because the retired regex
    // protected `pinned:true` (no space) that the gate's strict key shape does
    // not see, and a merge that drops it would be LOOSER than what it replaced.
    // That reasoning was right and INCOMPLETE — the loose entry covers what one
    // LINE can hold, and the retired regex also spanned line terminators. So its
    // verdict is OR'd in as the floor (see RETIRED_PIN_FLOOR).
    if (RETIRED_PIN_FLOOR.test(fm.block)) return { pinned: true, marker: true };
    // ROUND 7 — THE QUESTION IS INVERTED, and that is the whole change. Six
    // repairs before this one asked "is there a pin?" and answered it more
    // cleverly each time; the seventh breach (an indented `pinned: true`, read
    // as no-pin and DELETED) landed anyway. `unreadable` makes the destroying
    // branch require a POSITIVE proof instead: every line of the block is
    // accounted for, or this file is untouchable.
    //
    // WHAT THAT BUYS, AND EXACTLY WHERE IT STOPS — station 3 found the edge and
    // it is worth more than the slogan. The claim holds against every way a line
    // can be MIS-CLASSIFIED: a wrong verdict about a line we HAVE cannot
    // manufacture "accounted for", it can only break it, which is the safe side.
    // **It is bounded by the line-splitting it counts over — and that bound is
    // now ENFORCED rather than named (rc.10, closing the round-7 residual).**
    // YAML 1.2 also breaks on a LONE CR (`b-break ::= CRLF | CR | LF`) while
    // the reader splits on `/\r?\n/`, so a mixed-ending block used to join
    // `  title: x<CR>  pinned: true` — a top-level pin by YAML — into one
    // accounted-for line, and the file was deletable. `frontmatterBlockParse`
    // now refuses a block containing a bare CR (the same discipline as
    // `readFrontmatter`'s `cr` fence branch), so a wrong line basis lands on
    // `unreadable` = this refusing branch, never on "accounted for".
    const parsed = frontmatterBlockParse(fm.block);
    if (parsed.unreadable) return { pinned: true, marker: false, why: parsed.unreadable };
    return parsed.entries.some((e) => e.top && pinKey(e.key) && !pinValueClears(e.value))
      ? { pinned: true, marker: true }
      : { pinned: false, marker: false };
  } catch {
    // read error on a file we are about to mutate -> refuse (fail-closed);
    // incapacity, not a marker read.
    return { pinned: true, marker: false, why: 'read error while checking the pin (fail-closed)' };
  }
}
export function isPinned(file) {
  return pinVerdict(file).pinned; // the boolean every existing caller keeps — decisions byte-identical
}

// ---------------------------------------------------------------------------
// lock — atomic-create + session-id + stale-timeout + defer-on-doubt
// ---------------------------------------------------------------------------
// NAMED ASSUMPTION (#57 FILESYSTEM-SEMANTICS): O_EXCL ('wx') exclusive-create
// is atomic on a LOCAL filesystem; a network/cloud-synced mount (NFS, sync
// clients) may break that exclusivity — the SVN BDB-on-NFS lesson. The cheap
// conservative belt: EVERY acquire (fresh and stale-steal alike) re-reads the
// lock after writing and must find its OWN token — a foreign token means the
// "win" was a lost race a broken O_EXCL let through -> defer (fail-closed;
// the stale-steal path already did this, the fresh path now matches). No
// mount-detection is attempted (over-harden).
// A per-acquire owner TOKEN so the release and the stale-takeover can prove
// ownership (never delete a lock another run now holds). hrtime.bigint() is a
// monotonic counter (not wall-clock) — distinct on every call, so two acquires
// in one process never collide; two processes differ by pid.
function ownerToken(sessionId) {
  return `${sessionId}:${process.pid}:${process.hrtime.bigint()}`;
}
// THE THREE-VALUED LOCK READ (fire 122, INSPECT 121 M121-1). A lock file another program holds open (an indexer, an antivirus
// scanner or a sync client opening it with a share mode that refuses reads, the Windows case) fails to read for a moment;
// that is not a theft, and the old read, which returned null for it, made owns() call it one. A read that FAILS is retried
// LOCK_READ_RETRIES times LOCK_READ_WAIT_MS apart: about one second in all, which outlasts the milliseconds such a program
// holds a file this small, and costs a lock that stays unreadable that second once, since every caller then stops. A read
// that succeeds is final: no token, or another run's, is a foreign lock. The wait blocks the thread (Atomics.wait); it
// never spins.
export const LOCK_READ_RETRIES = 8;
export const LOCK_READ_WAIT_MS = 125;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const LOCK_CREATE_TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']);
// { state: 'token', token } (token null when the file is absent, refused or carries none) | { state: 'unreadable', code }
function readLockState(lockPath) {
  let code = null;
  for (let i = 0; i <= LOCK_READ_RETRIES; i++) {
    if (i) pause(LOCK_READ_WAIT_MS);
    // CWK-137: bounded + kind-gated -- the lock lives in the project's .claude/coalwash/,
    // which a cloned repo can pre-populate (a lock that is a link to /dev/zero hung this). E2-4: contained to the lock's own
    // directory, the one its caller derived (ownSandboxDir for the tx and bin locks, ~/.claude for the global one).
    const o = repoReadOutcome(lockPath, path.dirname(lockPath), MAX_CONFIG_BYTES);
    if (o.why === 'unreadable') { code = o.code || 'unknown'; continue; }
    if (!o.buf) return { state: 'token', token: null };
    try { return { state: 'token', token: JSON.parse(o.buf.toString('utf8')).token ?? null }; } catch { return { state: 'token', token: null }; }
  }
  return { state: 'unreadable', code };
}
function readLockToken(lockPath) {
  const s = readLockState(lockPath);
  return s.state === 'token' ? s.token : null;
}
// The opening of a refusal for a lock this run cannot prove it still holds (fire 122): a theft only for a foreign token.
// `s` is a lock's state(); `run` names the run ("RE-TIER run"); `after` ends the stop clause ("with no clean-up").
export function lockLostHead(s, { run, file, where, after }) {
  return s.state === 'unreadable'
    ? `lock unreadable: this ${run} could not read its own lock file ${file} for about ${(LOCK_READ_RETRIES * LOCK_READ_WAIT_MS) / 1000} second(s) (${s.code}); another program may be holding it open (an indexer, antivirus or sync client), and no other CoalWash run is known to hold it. It can no longer prove it holds the lock, so it stopped before ${where}, ${after}.`
    : `lock stolen: another CoalWash run took over the global lock this ${run} held, after it went stale (${LOCK_STALE_MS / 60000} minutes); stopped before ${where}, ${after}.`;
}
// An unexpected error that leaves a run (RE-TIER, ULTRA) as a throw rather than a result still names a lock its release had to
// leave behind (fire 123): the note joins the message and rides as `lockLeft`, exactly as on a result. Returns the error.
export function withLockLeft(e, lockLeft) {
  if (lockLeft && e && typeof e === 'object') {
    e.lockLeft = lockLeft;
    e.message = withSentence(e.message, lockLeft);
  }
  return e;
}
// A note joins a message as its own sentence (N125-2): a full stop first unless the message already ends one.
export function withSentence(msg, note) {
  const m = String(msg).trimEnd();
  return /[.!?]$/.test(m) ? `${m} ${note}` : `${m}. ${note}`;
}
// 29k F452-D: the stale window as the words a user reads it (minutes, or seconds under one). Takes no lock.
export function staleWait(staleMs) {
  return staleMs >= 60000 ? `${staleMs / 60000} minutes` : `${staleMs / 1000} s`;
}
// What a result says when a release could not remove this run's lock (fire 122): null when nothing was left behind.
// `staleMs` (E1 t182 #1): the lock's OWN stale window, so the wait it names is the wait that lock has (the keeps lock's 5 s,
// never the transaction's 30 minutes); it defaults to the transaction value.
export function lockLeftNote(lockPath, rel, staleMs = LOCK_STALE_MS) {
  if (!rel || rel.released || rel.why === 'foreign') return null;
  const how = rel.why === 'unreadable' ? `could not be read to confirm it is this run's own (${rel.code})` : `could not be removed (${rel.code})`;
  const wait = staleWait(staleMs);
  return `The lock file ${lockPath} ${how}, so it was left in place: a later run defers until it goes stale (${wait}), or remove it by hand once no CoalWash run is active.`;
}
// `selfIgnore` (15b fire 56, census row 5): a PROJECT lock (the tx lock, a bin lock) passes true and its folder gets the
// catch-all through ensureSelfIgnore. The default is false because the GLOBAL lock's folder is the user's own ~/.claude,
// which a user may version: that lock writes no .gitignore and never touches one that is there.
export function acquireLock(lockPath, { sessionId = String(process.pid), staleMs = LOCK_STALE_MS, now = Date.now(), selfIgnore = false } = {}) {
  const token = ownerToken(sessionId);
  const body = JSON.stringify({ sessionId, pid: process.pid, at: now, token });
  // release deletes the lock ONLY if it still carries OUR token (a slow/suspended
  // holder whose lock was stolen must not delete the new holder's lock — HIGH #4).
  // fire 122: 'own' | 'foreign' (a stale takeover handed it to another run, or it is gone) | 'unreadable' (after the retries).
  const state = () => {
    const s = readLockState(lockPath);
    return s.state === 'unreadable' ? s : { state: s.token === token ? 'own' : 'foreign' };
  };
  // Returns { released: true } or { released: false, why: 'foreign' | 'unreadable' | 'remove-failed', code }. A lock it cannot
  // read is left in place: it never deletes a lock it cannot prove is its own. A removal that fails is retried like a read.
  const releaseIfOwner = () => {
    try {
      const s = state();
      if (s.state !== 'own') return { released: false, why: s.state, code: s.code };
      let code = null;
      for (let i = 0; i <= LOCK_READ_RETRIES; i++) {
        if (i) pause(LOCK_READ_WAIT_MS);
        try { fs.rmSync(lockPath, { force: true }); return { released: true }; } catch (e) { code = (e && e.code) || 'unknown'; }
      }
      return { released: false, why: 'remove-failed', code };
    } catch (e) { return { released: false, why: 'remove-failed', code: (e && e.code) || 'unknown' }; }
  };
  // P95-1: does this holder still own the lock, or did a stale takeover hand it to someone else? Doubt (still unreadable after
  // the retries) = not owned, which is the conservative answer for the bin lock's re-merge; the fences ask state() instead.
  const owns = () => state().state === 'own';
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    if (selfIgnore) {
      const why = ensureSelfIgnore(path.dirname(lockPath));
      if (why) return { acquired: false, reason: `self-ignore: ${why}` };
    }
    const fd = fs.openSync(lockPath, 'wx'); // atomic create: exactly one fresh acquirer wins
    try { fs.writeSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // compare-after-write (the header's named-assumption belt): a foreign
    // token on re-read = O_EXCL did not actually exclude us -> defer.
    const back = state();
    if (back.state === 'unreadable') return { acquired: false, transient: true, code: back.code, reason: `the lock file ${lockPath} it had just created could not be read back (${back.code}; another program may be holding it open) — deferring, and the file is left in place since this run cannot prove it is its own` };
    if (back.state !== 'own') return { acquired: false, held: true, reason: 'exclusive-create acquire lost a race (non-local filesystem?) — deferring' };
    return { acquired: true, release: releaseIfOwner, owns, state };
  } catch (e) {
    // M135-1: on Windows these codes also mean another process is creating or removing the same name at that moment (measured:
    // 4 in 900 contended keep records, each landing on the next try), so the refusal is marked `transient`, worth a retry
    if (e && e.code !== 'EEXIST') return { acquired: false, ...(LOCK_CREATE_TRANSIENT.has(e.code) ? { transient: true, code: e.code } : {}), reason: `lock error: ${e.message}` };
  }
  // Lock exists — stale takeover ONLY when demonstrably old; any doubt = defer.
  // CWK-137: lstat, never stat, and only a plain single-link regular file is ever
  // taken over. The old statSync + openSync('r+') FOLLOWED a link: a cloned repo that
  // committed `.claude/coalwash/<lock>` as a link to an old file (~/.bashrc) had the
  // next wash judge the TARGET's mtime stale, then truncate it and write the lock
  // JSON into it.
  // CodeQL #43/#44 (js/file-system-race), fire 10: that lstat is one PATH lookup and the
  // open is a second one, so a link (or another file) swapped in at the name between them
  // was opened without ever being vetted, and the fstat vouched for whatever it landed on
  // (Windows has no O_NOFOLLOW, so there the link is followed). openPlainFile opens FIRST
  // and then proves the handle is the entry this lstat judged stale: same dev+ino, the
  // path still a plain single-link file, the handle too (repo-fs.mjs has the mechanism).
  try {
    const st = fs.lstatSync(lockPath, { bigint: true }); // BigInt: a Windows file id can exceed 2**53
    const notPlain = { acquired: false, reason: `the lock ${lockPath} is not a plain file (a link or special file) — refusing to take it over; remove it by hand if it is yours` };
    if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1n) return notPlain;
    if (now - Number(st.mtimeMs) > staleMs) {
      // STEAL IN PLACE (no rm -> no missing-file window a third writer could slip
      // through). Two racing stealers overwrite the same file; whoever's write
      // lands last owns it, the other's compare-after-write fails -> it defers
      // (worst case both defer on a byte-interleave = a safe retry, never a
      // double-hold). Fixed width via truncate so a shorter write leaves no tail.
      const o = openPlainFile(lockPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0), st);
      if (o.why === 'not-plain') return notPlain;
      if (o.why === 'changed') return { acquired: false, held: true, reason: 'the lock changed under the takeover — deferring' };
      if (o.why === 'unverifiable') return { acquired: false, reason: `the lock ${lockPath} is stale, but this filesystem reports no file identity number, so CoalWash cannot prove the file it opens is the one it checked — refusing to take it over; remove the lock by hand if it is yours` };
      if (o.fd !== undefined) {
        try { fs.ftruncateSync(o.fd, 0); fs.writeSync(o.fd, body, 0); fs.fsyncSync(o.fd); } finally { fs.closeSync(o.fd); }
        if (readLockToken(lockPath) === token) return { acquired: true, stale: true, release: releaseIfOwner, owns, state };
        return { acquired: false, held: true, reason: 'stale-lock takeover lost a race — deferring' };
      }
    }
  } catch { /* unreadable lock = doubt = defer */ }
  // `held` (E1 t182 #2) marks the refusals that mean another holder has the lock, and `transient` (M135-1) the create or read-back
  // errors that can pass under contention; both are worth a caller's retry. A refusal with neither (another lock error code,
  // self-ignore, a lock that is not a plain file, no file identity) will not pass by waiting.
  return { acquired: false, held: true, reason: 'another CoalWash run (or a live session) holds the store — deferring' };
}

// ---------------------------------------------------------------------------
// the transaction
// ---------------------------------------------------------------------------
export function txDirFor(projectRoot) {
  return path.join(projectRoot, '.claude', 'coalwash');
}

// The tx dir self-ignores: a `.gitignore` that is exactly `*\n` INSIDE it keeps the
// journal/snapshots (memory-content copies) out of version control even when
// the user's project tracks `.claude/` — code-enforced, not a doc promise.
// 14a fire 55 (PR #18, `apply.mjs:786`): this used to create the file `wx` and take
// EEXIST as success, so a cloned repo that shipped the file empty, as `!*` or as a
// comment left every copy committable. The folder is ours, so a file that is not the
// catch-all is now REPLACED (ensureCatchAllIgnore, repo-fs.mjs), and the return is
// the reason it could not be put in place (null = in place): applyPlan refuses the
// transaction on it before the first journal or snapshot byte, a bin refuses the
// item, a keep refuses the record.
export function ensureSelfIgnore(dir) {
  return ensureCatchAllIgnore(dir);
}

// plan = {
//   projectRoot: IGNORED — the transaction dir + lock + the containment trust
//     anchor come from the CALLER (opts.projectRoot, else findProjectRoot(cwd)),
//     NEVER this field (untrusted plan data; see the derivation in applyPlan). A
//     caller may still set it for documentation, but the engine does not read it.
//   roots: [abs...]            — the declared class-B roots writes may touch,
//   actions: [{ type: 'rewrite'|'create'|'delete', path, content?, expectedOrig?, scope? }],
//     expectedOrig (optional, rewrite/delete): the content the caller SCANNED
//     and gated against. When provided, the external-writer guard compares the
//     live file against it — covering the whole scan -> apply window,
//     including any wait before the mutation (a cloud-sync clobber during
//     that wait is caught). When absent, the baseline is the content staged
//     at applyPlan time (the intra-transaction window only).
//     scope (optional, 'global'|'project', def 'project'): 'global' means this
//     target lives in the user home's global class-B (e.g. the global
//     CLAUDE.md closure) — the transaction ALSO takes a lock beside the global
//     state file (globalLockPath) so two DIFFERENT projects' runs can never
//     interleave writes to the same global file, which a per-project lock
//     alone cannot see.
//   sessionId?: string,
//   origin: 'wizard-cut' — a plan of the paid pass; its cuts go to the wizard
//     bin (store.old). Any other value, or none, is the free pass, which writes
//     nothing: a plan with an action is refused.
// }
// Delete/merge authorization is PLAN-SOURCED, not a separate flag: a delete
// action present in actions[] is authorized by having come from the
// adjudicated plan (the insider-adjudication step) — same trust boundary as
// `approvedDrops` below. There is no `deletesApproved` field to set; UNDO
// (snapshot + whole-run rollback) is the safety net instead of pre-approval.
// opts.projectRoot — the CALLER-TRUSTED project root (the containment anchor +
//   tx-dir/bins/state home). A trusted caller (cli.mjs, runRetier) passes its
//   cwd-derived findProjectRoot value here; when absent, applyPlan derives it from
//   opts.cwd || process.cwd(). This is the ONE channel that can widen containment,
//   so it must never be sourced from the (untrusted) plan.
// opts.cwd (def process.cwd()) — only feeds the findProjectRoot fallback above.
// opts.home (def os.homedir()) — where globalLockPath resolves; override for
// hermetic tests, exactly like opts.txDir/opts.now/opts.keepSnapshots.
// Returns { ok, deferred?, error?, applied?, snapshotDir?, rolledBack?, flagged? }.

// THE ANCHOR GATE — ONE primitive, both mutating doors. Returns
// { ok:true, roots } or { ok:false, error }.
//
// `applyPlan` and `recoverDangling` are the two functions that MUTATE the store,
// and both build the SAME trusted-root set from the same project anchor. Until
// this was extracted, only applyPlan carried the two guards in front of that
// derivation — so recoverDangling was applyPlan WITHOUT THE GUARDS. A
// repo-shipped `.claude/coalwash/journal.json`, reached through `cli.mjs recover`
// (Step 0 of every run, and the /stats front door), could therefore ride a
// home-collapsed or config-territory anchor into restoring attacker bytes over
// ~/.claude/settings.json and rmSync-ing ~/.ssh — exit 0, and the journal is
// deleted on the success path so the evidence self-destructs. R5 closed the
// SOURCE axis of that function (snapDir bound to the caller-derived tx dir);
// the TARGET axis was never enumerated.
//
// WHY THIS IS EXTRACTED AND NOT PASTED — recorded so nobody re-does the wrong
// fix. Copying the two guards above recoverDangling's derivation is six correct
// lines and the twin-drift shape this room has now paid for three times (R2's
// case-fold, R3's 8.3 short name, detonate's mixed realpath variant): two peer
// functions with duplicated guards diverge the moment someone hardens one side,
// and the divergence ships silently because both still LOOK guarded. R3's law is
// FIX THE PRIMITIVE, NEVER THE GUARDS.
//
// `trustedAnchor` = the caller supplied its OWN anchor (applyPlan's
// opts.projectRoot: cli.mjs / runRetier) instead of deriving it from cwd. It
// skips ONLY the home-swallow check, which exists for a DERIVATION collapsing to
// home. recoverDangling never sets it: its `projectRoot` parameter is whatever
// its caller derived from cwd, and it has no way to tell a derived anchor from a
// vouched one, so it takes the fail-closed reading.
function trustedRootsForAnchor(projectRoot, home, { trustedAnchor = false, platform } = {}) {
  // SECURITY — DERIVED-ANCHOR HOME-SWALLOW GUARD (untrusted-anchor path only).
  // When the anchor is DERIVED, findProjectRoot can collapse it to home: cwd=home
  // with no marker (returns home), OR a non-git cwd under a home that itself
  // carries ~/.git (versioned dotfiles) — the walk climbs past the unmarked
  // project to the ~/.git marker and returns home. A home-level anchor puts ~
  // ITSELF into the trusted roots below, so the containment gate faithfully
  // authorizes a forged roots:[home] to delete ~/.ssh AND inject a hook into
  // ~/.claude/settings.json => code execution next session. Refuse fail-closed
  // when the anchor SWALLOWS home (is home, or an ancestor of it) — realpath BOTH
  // sides, the room's own containedIn (home inside anchor === anchor contains
  // home). A derived anchor BELOW home (a real project dir, git or not) stays
  // ALLOWED — a forged roots:[home] then escapes it and the gate refuses as
  // before, blast bounded to the project + snapshot-backed; non-git users keep
  // working (no-external-assumption).
  if (!trustedAnchor) {
    const anchorPhys = physicalOrNull(projectRoot);
    const homePhys = physicalOrNull(home);
    if (!anchorPhys || !homePhys || containedIn(homePhys, [anchorPhys])) {
      // THE REMEDY NAMES ONLY WHAT IS TRUE FOR EVERY CALLER. This message used to
      // end "or pass a trusted opts.projectRoot" — accurate for applyPlan, and a
      // dead end for recoverDangling, which has no such channel and can never set
      // trustedAnchor. A refusal that offers a remedy the reader cannot perform is
      // worse than one that offers none: it sends them looking for an option that
      // does not exist on the door they are standing at. "Run from the actual
      // project dir" is the remedy for BOTH. The developer-facing half lives in
      // the comment above, where a developer is already reading.
      return { ok: false, error: `containment: the derived project anchor (${anchorPhys || projectRoot}) is the home directory or an ancestor of it — refusing fail-closed (a home-level anchor would authorize writes anywhere under ~, e.g. ~/.ssh or ~/.claude/settings.json); run from the actual project dir` };
    }
  }
  // SECURITY — CONFIG-TERRITORY ANCHOR GUARD (the trust boundary; blind wave R2).
  // The Claude base dir holds settings.json (a `SessionStart` command hook there =
  // code execution next session) and the plugin cache (a rewritten conductor.js =
  // the same). NOTHING in there is ever a project to wash, so no legitimate anchor
  // touches it — the global class-B store CoalWash DOES wash enters the trusted
  // set below as ccMemoryDir, derived FROM the project anchor, never as the
  // anchor itself.
  //
  // ONE question, asked ONCE, at the consumer: does the anchor touch config
  // territory in EITHER direction (inside it, or containing it)? That is
  // deliberately the OPPOSITE nature to findProjectRoot's marker walk — two earlier
  // attempts hardened the WALK and were walked past. It binds a TRUSTED anchor
  // too: no caller has a legitimate config-dir anchor, so binding it deletes the
  // "which callers are trusted" question from a security path.
  //
  // WHAT THIS ACTUALLY GUARANTEES, and its LIMIT. The comparison is only as good as
  // the canonical form underneath it, so the strength lives in config-load's
  // `canonicalOrNull`: `realpathSync.native` (expands win32 8.3 short names, which
  // plain realpathSync does NOT) plus case-folding, across EVERY CLAUDE_CONFIG_DIR
  // entry.
  // THE LIMIT — stated plainly, and corrected a THIRD time, because each
  // previous wording was complete-sounding on exactly the axis that was still open:
  //   v1 "the base dir is never a project root"  -> false: the walk's fallbacks.
  //   v2 "unconditional, every entry, both directions" -> false: 8.3 / UNC spellings.
  //   v3 "either canonicalized and compared, or refused by shape" -> STILL false:
  //      it described only the ANCHOR. An unresolvable BASE on the other side of the
  //      comparison silently answered "does not touch" for every anchor and turned
  //      this guard into a no-op.
  // WHAT HOLDS NOW: BOTH SIDES refuse rather than pass. The anchor is canonicalized
  // or refused; a configured base dir that EXISTS but cannot be canonicalized also
  // refuses; only a genuinely ABSENT base is treated as no-constraint (nothing to
  // contain, and a fresh install must still work). That is a statement about both
  // inputs of a two-sided compare — which is the shape of claim this guard's history
  // says to make. A new path form joins the refuse list in `canonicalOrNull`; it is
  // never waved through here.
  if (touchesClaudeBase(projectRoot, home)) {
    return { ok: false, error: `containment: the project anchor (${projectRoot}) is inside the Claude configuration directory (or contains it) — refusing fail-closed (that tree holds settings.json and the plugin cache; a write there is next-session code execution). Run from the actual project directory.` };
  }
  // THE TRUSTED OUTER GATE. Both doors take untrusted root lists — applyPlan its
  // plan.roots, recoverDangling its journal.roots — and anchoring containment on
  // EITHER alone is CIRCULAR: the same artifact supplies both the target AND the
  // roots that "contain" it, so the check always passes. Anchor on the roots a
  // plan/journal cannot widen. The PRECISE legit set (NOT the whole ~/.claude —
  // that would still let a poisoned artifact target ~/.claude/settings.json =
  // hook/permission injection):
  //   - projectRoot      — every project-scope store (project MEMORY.md,
  //                        .claude/agent-memory/<role>/, CW's own tx dir);
  //   - ccMemoryDir(...) — the ONLY global-physical store CoalWash washes today:
  //                        ~/.claude/projects/<slug>/memory (the 'main' store in
  //                        runRetier's collectStores).
  // The untrusted list stays a SECONDARY narrowing: it may restrict to a SUBSET,
  // never widen past these. ponytail: when the PENDING global-GOVERNANCE wash
  // driver ships (MEMORY "Global lock/keeps DRIVER"), add those SPECIFIC roots
  // here — never claudeBaseDir wholesale.
  // 29h F415-1: on the AG route the trusted outer gate is the PROJECT root alone. Claude Code's memory store is not an AG store, so an
  // AG session cannot reach it even when a plan names it (the plan supplies its roots; only this gate decides which roots may be named).
  // 29pt fire 963, row 24 (main's c209): the memory root is taken only when the memory folder resolves to <base>/projects/<slug>/memory
  // itself, hand-joined from the resolved Claude base; a memory folder that is a link (to a folder under home) adds no root, so a plan can
  // never rewrite through it.
  const memDir = ccMemoryDir(projectRoot, home);
  const memPhys = physicalOrNull(memDir);
  const memRoot = memPhys && heldPath(physicalOrNull(claudeBaseDir(home)), ['projects', ccProjectSlug(projectRoot), 'memory'], memDir) ? memPhys : null;
  const roots = platform === 'antigravity'
    ? [physicalOrNull(projectRoot)].filter(Boolean)
    : [physicalOrNull(projectRoot), memRoot].filter(Boolean);
  if (!roots.length) return { ok: false, error: 'containment: no trusted root resolves (fail-closed)' };
  return { ok: true, roots };
}

// ORDER 1208, CW-157 (F-49W-1): the lines a run took out of a file, and the targets the rollback must keep as the run wrote them.
// seeds: every target the rollback LEAVES, as { key, snapText, postText }. snapText is the snapshot's text, null when it cannot be read,
// '' for a created file (it has no snapshot and carries nothing). postText is what the run wrote there ('' for a delete).
// undos: every target the rollback would PUT BACK or REMOVE, the same shape. A line the run carried is a non-blank line of a seed's
// snapshot that the seed's post does not hold. An undo whose post holds a carried line is kept as the run wrote it, and its own
// carried lines seed the same check, to a fixed point. A seed whose snapshot cannot be read makes every undo kept, since the lines it
// took out are unknown. Over-keeping is the safe direction: more of the run's text stays, named, and the journal is kept.
// Returns { keep: Map<key, reason-origin string> }.
// ORDER 1222 (CW-157 section 1): a line is compared with its trailing CR and blanks removed (MOVETRIM); blank lines are not counted.
// ORDER 1232 (nit): ONE trim rule, shared by carriedLines and the naming loop, so the two copies of section 1 cannot drift.
export const carriedLineText = (l) => l.replace(/[ \t\r]+$/, '');
export function carriedLines(t) {
  return String(t ?? '').split(/\r?\n/).map(carriedLineText).filter((l) => l.trim() !== '');
}
// ORDER 1224, CW-157 (section 1): COUNTED. A giver carries out, per line, what its snapshot holds more than what the run wrote there
// holds; a file receives, per line, what its final text holds more than its own pre-run text did.
const countLines = (t) => { const m = new Map(); for (const l of carriedLines(t)) m.set(l, (m.get(l) || 0) + 1); return m; };
export function carriedCopies(snapText, postText) {
  const before = countLines(snapText);
  const after = countLines(postText);
  const out = new Map();
  for (const [l, n] of before) if (n > (after.get(l) || 0)) out.set(l, n - (after.get(l) || 0));
  return out;
}
export function receivedCopies(finalText, snapText) {
  const before = countLines(snapText);
  const out = new Map();
  for (const [l, n] of countLines(finalText)) if (n > (before.get(l) || 0)) out.set(l, n - (before.get(l) || 0));
  return out;
}
// ORDER 1225, item 2 (CW-157 contract section 2): the lines a kept journal names as held only in its snapshot, and the sentence each
// surface that reports a kept journal prints. The journal is untrusted, so an entry is taken only when its fields have the right type,
// and only its path, its snapshot and its line number are printed, never its text (CWE-117: JSON.stringify neutralizes CR and LF).
// ORDER 1234, F-1233-2: a target whose snapshot could not be read when the run rolled back. The lines it took out are unknown, so the step is to
// copy out its snapshot by hand (the snapshot is named), never a line list. Shared by the stopped report, the replay and the new-run refusal.
export function unreadableCarrierNote(list) {
  if (!Array.isArray(list)) return '';
  const ok = list.filter((x) => x && typeof x.path === 'string');
  if (!ok.length) return '';
  const named = ok.map((x) => `${JSON.stringify(x.path)}${typeof x.snapshot === 'string' ? ` (snapshot ${JSON.stringify(x.snapshot)})` : ''}`).join('; ');
  return ` ${ok.length} target(s) whose snapshot could not be read when this run rolled back, so the lines they took out are unknown: copy out each one's snapshot by hand before you remove the journal: ${named}.`;
}

export function snapshotOnlyNote(list) {
  if (!Array.isArray(list)) return '';
  const ok = list.filter((x) => x && typeof x.path === 'string' && typeof x.snapshot === 'string' && Number.isInteger(x.line) && x.line > 0);
  if (!ok.length) return '';
  const named = ok.map((x) => `${JSON.stringify(x.path)} line ${x.line} (in ${JSON.stringify(x.snapshot)})`).join('; ');
  return ` ${ok.length} line(s) this run took out are held only in its snapshot: copy these lines out of the snapshot before you remove the journal: ${named}.`;
}
// ORDER 1251, R4 (T-49W14-JV): the journal's schema. Version 2 adds `carriedRecord`. This code reads version 1 as before, and refuses (fail
// closed: no replay, no sweep, a new run refused) a version above 2, and a version-2 journal with a top-level field it does not write: a
// newer code's version-sensitive field is never read as "unknown, ignored". Returns null when the journal can be read, else the reason.
export const JOURNAL_VERSION = 2;
const JOURNAL_FIELDS = new Set(['version', 'sessionId', 'startedAt', 'snapDir', 'roots', 'status', 'steps', 'snapshotOnly', 'unreadableCarriers', 'carriedRecord', 'carriedRecordCuts']);
export function journalSchemaProblem(j) {
  if (!j || typeof j !== 'object') return 'not a version-1 or version-2 journal';
  const v = Number(j.version);
  if (v > JOURNAL_VERSION) return `journal schema version ${j.version} is newer than this CoalWash understands`;
  if (v === JOURNAL_VERSION) {
    const extra = Object.keys(j).filter((k) => !JOURNAL_FIELDS.has(k)).length;
    if (extra) return `a version-${v} journal carries ${extra} field(s) this CoalWash does not write, so it was written by a newer one`;
  }
  return null;
}
// ORDER 1251, R3 (CW-159): the lines a plan takes out of a file (section 1 of the contract: per giver, the copies its snapshot holds more
// than its post holds), recorded in the journal BEFORE the first write, as { path, snapshot, line, d } with d the digest of the line's text.
// A process death leaves no rollback and no `snapshotOnly`; this record is what a refusing replay and a new run's preflight name from.
// shortcut: at most RECORD_MAX entries, so the journal, which is rewritten after every step, stays bounded. ORDER 1253, F-1252-1: the lines
// past the cap are kept PER GIVER (`cuts`: { path, snapshot, more }), and every surface that names the record names each such giver too.
const RECORD_MAX = 2000;
export function recordCarriedLines(ordered, snapOf) {
  const list = [];
  const cuts = new Map();
  for (const a of ordered) {
    if (a.type === 'create' || !snapOf.get(a.phys)) continue;
    const snapText = a.baseBuf.toString('utf8');
    const need = carriedCopies(snapText, a.type === 'delete' ? '' : a.content);
    snapText.split(/\r?\n/).forEach((raw, idx) => {
      const line = carriedLineText(raw);
      if (line.trim() === '' || !(need.get(line) > 0)) return;
      need.set(line, need.get(line) - 1);
      if (list.length >= RECORD_MAX) { const c = cuts.get(a.phys) || { path: a.phys, snapshot: snapOf.get(a.phys), more: 0 }; c.more++; cuts.set(a.phys, c); return; }
      list.push({ path: a.phys, snapshot: snapOf.get(a.phys), line: idx + 1, d: digest(Buffer.from(line, 'utf8')) });
    });
  }
  return { list, cuts: [...cuts.values()] };
}
// ORDER 1253, F-1252-1: the sentence for each giver whose recorded lines were cut at the cap: its whole snapshot is the copy-out step, before the
// step that removes the journal. The journal is untrusted: an entry is taken only with the right field types.
export function recordCutNote(cuts) {
  if (!Array.isArray(cuts)) return '';
  return cuts.filter((x) => x && typeof x.path === 'string' && typeof x.snapshot === 'string' && Number.isInteger(x.more) && x.more > 0)
    .map((x) => ` ${x.more} more line(s) of ${JSON.stringify(x.path)} were not recorded: copy that file out of the snapshot (${JSON.stringify(x.snapshot)}) by hand before you remove the journal.`).join('');
}
// The recorded lines that no live target answers for now, COUNTED as contract section 1 and the in-process rollback count (ORDER 1253,
// F-1252-2): a target receives a line only for the live copies beyond what its OWN snapshot copy held (a created target held none, a target
// whose copy cannot be read receives nothing), and a recorded line is named when its received count is below the copies the givers lost.
// `targets` are { path, snapText } the caller has already contained to its trusted roots. The journal is untrusted: an entry is taken only
// with the right field types.
const digestCounts = (text) => { const m = new Map(); for (const l of carriedLines(text)) { const d = digest(Buffer.from(l, 'utf8')); m.set(d, (m.get(d) || 0) + 1); } return m; };
export function recordedLinesInNoLiveFile(record, targets) {
  const rec = Array.isArray(record) ? record.filter((x) => x && typeof x.path === 'string' && typeof x.snapshot === 'string' && Number.isInteger(x.line) && x.line > 0 && typeof x.d === 'string') : [];
  if (!rec.length) return [];
  const received = new Map(); // digest -> copies the targets hold beyond their own snapshot copies
  const lost = new Map(); // path + digest -> copies a giver's snapshot held that its live text no longer holds
  const unknown = new Set(); // a target whose copy or live text cannot be read: it may have lost any line, so its recorded lines are named
  for (const tg of targets) {
    const b = repoReadOutcome(tg.path, null, MAX_DOC_BYTES).buf;
    if (tg.snapText === null || (!b && tg.snapText !== '')) { unknown.add(tg.path); continue; }
    const own = digestCounts(tg.snapText ?? '');
    const live = b ? digestCounts(b.toString('utf8')) : new Map();
    for (const [d, n] of live) { const gain = Math.max(0, n - (own.get(d) || 0)); if (gain) received.set(d, (received.get(d) || 0) + gain); }
    for (const [d, n] of own) { const gone = n - (live.get(d) || 0); if (gone > 0) lost.set(JSON.stringify([tg.path, d]), gone); }
  }
  return rec.filter((x) => {
    if (!unknown.has(x.path)) { // a giver that still holds every copy it lost nothing: a restored giver is not a carrier
      const k = JSON.stringify([x.path, x.d]);
      const l = lost.get(k) || 0;
      if (l <= 0 && targets.some((tg) => tg.path === x.path)) return false;
      lost.set(k, l - 1);
    }
    const r = received.get(x.d) || 0;
    if (r > 0) { received.set(x.d, r - 1); return false; }
    return true;
  }).map((x) => ({ path: x.path, snapshot: x.snapshot, line: x.line }));
}
// The journal's own `snapshotOnly` and the recorded lines in no live file, each (path, line) once.
export function namedLines(snapshotOnly, missing) {
  const seen = new Set();
  return [...(Array.isArray(snapshotOnly) ? snapshotOnly : []), ...missing].filter((x) => {
    if (!x) return false;
    const k = JSON.stringify([x.path, x.line]);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
// ORDER 1253: the snapshot copies of a kept journal by target (physical path), read bounded and contained to the transaction directory, for
// the surface that has no judge of its own (a new run's preflight). null = that copy cannot be read.
// CW-161 bounce 2 (F-1282-1): a wash copy is read only when its snapshot FOLDER resolves inside the tx folder. The folder is judged by its
// resolution, so a folder swapped for a junction or link out of the tx folder is no copy of this run: the cause is named, and nothing is read.
function snapshotCopyInTx(snapDir, txDir, name, maxBytes) {
  const snapPhys = physicalOrNull(snapDir);
  const txPhys = physicalOrNull(txDir);
  if (!snapPhys || !txPhys || snapPhys === txPhys || !containedIn(snapPhys, [txPhys])) return { missing: 'not in the snapshot folder' };
  return snapshotCopy(snapPhys, name, maxBytes);
}
export function snapTextsOf(snapDir, txDir) {
  const out = new Map();
  try {
    const man = JSON.parse(readRepoFileBounded(path.join(snapDir, 'manifest.json'), txDir, MAX_DOC_BYTES) ?? 'null');
    if (!Array.isArray(man)) return out;
    for (const m of man) {
      if (!m || typeof m.original !== 'string' || typeof m.snap !== 'string') continue;
      const q = physicalForCreate(path.resolve(m.original));
      // CW-161 (ORDER 1279): a copy that is a link, a hard link or unreadable is no text, so its line counts as unknown, never as held.
      const b = q ? snapshotCopyInTx(snapDir, txDir, m.snap, MAX_DOC_BYTES).buf || null : null;
      if (q) out.set(q, b ? b.toString('utf8') : null);
    }
  } catch { /* a manifest that cannot be read leaves every copy unread, so nothing counts as received */ }
  return out;
}
// The journal's step targets that sit inside the trusted roots, each with its snapshot text (a created target held none).
export function liveTargetsIn(steps, roots, snapTexts) {
  const seen = new Set();
  const out = [];
  for (const s of Array.isArray(steps) ? steps : []) {
    if (!s || typeof s.path !== 'string') continue;
    const q = physicalForCreate(path.resolve(s.path));
    if (!q || !containedIn(q, roots) || seen.has(q)) continue;
    seen.add(q);
    out.push({ path: q, snapText: s.type === 'create' ? '' : (snapTexts.has(q) ? snapTexts.get(q) : null) });
  }
  return out;
}
export function carriedLineKeep(seeds, undos) { return carriedLineKeepDetail(seeds, undos).keep; }
// Returns { keep, carriers, carried, origin, complete }: carried = copies carried out per line, counted over every giver; complete is false
// when a snapshot could not be read (keep-all), so the naming step has no line-by-line list to work from.
export function carriedLineKeepDetail(seeds, undos) {
  const origin = new Map(); // line -> where it was taken out of (the first giver)
  const carried = new Map(); // line -> copies carried out, counted over every giver
  const carriers = []; // { key, snapText, postText, snapPath }: every target whose carried copies were counted
  let complete = true;
  const keepAll = (key, why) => {
    complete = false;
    return new Map(undos.map((u) => [u.key, `${JSON.stringify(key)} (${why})`]));
  };
  const carriedKeys = new Set(); // every target counted as a carrier, so keep-all can count the rest without counting one twice
  const carry = (c) => {
    carriers.push(c);
    carriedKeys.add(c.key);
    for (const [l, n] of carriedCopies(c.snapText, c.postText)) {
      carried.set(l, (carried.get(l) || 0) + n);
      if (!origin.has(l)) origin.set(l, JSON.stringify(c.key));
    }
  };
  // ORDER 1232, F-1228-1: an unreadable snapshot no longer ends the pass. The readable carriers are still counted, so the naming step can
  // name their carried lines; keep-all (below) is the only thing an unreadable snapshot changes. The named list is still counted in full.
  const unreadable = []; // the targets whose snapshot cannot be read: named as unreadable, and they receive nothing counted
  const unread = (key) => { complete = false; unreadable.push(key); };
  for (const s of seeds) {
    if (s.snapText === null) { unread(s.key); continue; }
    carry(s);
  }
  // ORDER 1232, W5: an undo whose snapshot cannot be read is kept as written and named as unreadable, whatever the seeds hold. Left to the
  // restore loop it would fail (its copy is unreadable) and its own carried lines would be in no file and in no report.
  for (const u of undos) if (u.snapText === null) unread(u.key);
  const keep = new Map();
  let changed = true;
  while (changed) {
    changed = false;
    for (const u of undos) {
      if (keep.has(u.key)) continue;
      const hit = [...receivedCopies(u.postText, u.snapText ?? '')].find(([l]) => carried.has(l));
      if (hit === undefined) continue;
      keep.set(u.key, origin.get(hit[0]));
      changed = true;
      if (u.snapText === null) { unread(u.key); continue; }
      carry(u);
    }
  }
  if (!complete) {
    // keep-all, unchanged: every undo is kept as the run wrote it. Its readable carriers are still counted, so their lines can be named.
    for (const u of undos) if (u.snapText !== null && !carriedKeys.has(u.key)) carry(u);
    return { keep: keepAll(unreadable[0], 'its snapshot cannot be read, so the lines it took out are unknown'), carriers, carried, origin, complete, unreadable };
  }
  return { keep, carriers, carried, origin, complete, unreadable };
}

// One file, however two spellings name it: the physical paths, case-folded where the volume folds case.
// #36 demand 10: this compare also decides whether a pinned keep BINDS the action
// about to delete or rewrite the file it names, and it used to fold case on
// `process.platform === 'win32'` — the exact defect the #36 pair retires
// (node/runtime.md §4: case-insensitivity is a property of the VOLUME).
//
// POLARITY, because the direction is what makes the `true` passed below
// correct here: a MATCH makes the keep bind, which EXCLUDES the action — protective.
// A MISS makes the keep silently fail to bind and the delete/rewrite proceeds.
// So folding MORE refuses more (safe) and folding LESS is the bypass, which is
// REFUSE-polarity — passed EXPLICITLY below (`foldOnMiss` is a required
// argument of `volumeCaseFolds`, no default; CoalBoard ruling 2026-08-01
// replaced the text-scanning reach guard that used to police this). The live
// bug being closed: on macOS APFS (case-INSENSITIVE and not win32) a keep
// recorded as `Memory.md` did not bind an action on `memory.md`, so a user's
// pinned keep quietly protected nothing.
//
// PAIRWISE, not a unary fold, and deliberately so: Windows sets case
// sensitivity PER DIRECTORY, so the two sides can legitimately disagree. A
// unary `foldPath` applied to each side independently would fold one and not
// the other and turn a genuine match into a miss — the bypass again, by a
// different route. Folding when EITHER side's directory folds is the
// over-folding (safe) resolution of that disagreement.
export function samePath(a, b) {
  const pa = physicalOrNull(a) || path.resolve(String(a));
  const pb = physicalOrNull(b) || path.resolve(String(b));
  if (pa === pb) return true;
  return (volumeCaseFolds(pa, true) || volumeCaseFolds(pb, true)) && pa.toLowerCase() === pb.toLowerCase();
}

export function applyPlan(plan, opts = {}) {
  const now = opts.now || Date.now();
  const home = opts.home || os.homedir();
  let lockLeft = null; // fire 122: set by the release in the transaction's finally when a lock file had to be left behind
  let leftLocks = []; // N125-1: [path, note] for each lock left, so each is named by its own path
  const binLockNotes = []; // 29k F452-B: bin-lock releases that could not remove the bin lock (the sweeps and the cut stashes), named on the result
  try {
    // ---- validate shape (fail loud, nothing touched) ----
    if (!plan || typeof plan !== 'object') return { ok: false, error: 'plan must be an object' };
    const { roots, actions } = plan;
    // THE TRUST ANCHOR is the CALLER's projectRoot, NEVER plan.projectRoot. The
    // plan is untrusted (method.md §4 runs `applyPlan(JSON.parse(PLAN.json))`),
    // so a forged plan's projectRoot is attacker-chosen — anchoring containment on
    // it is circular ONE LEVEL UP: the plan supplies BOTH the victim path AND the
    // "projectRoot" that would contain it, so the check always passes (the live
    // A1/A2 escape). Source it exactly as recoverDangling/cli.mjs do — the trusted
    // caller root via opts.projectRoot, or, absent that, findProjectRoot(cwd): the
    // agent's REAL working dir, which a forged PLAN.json cannot move. plan.projectRoot
    // is IGNORED; a forged one is then caught below because its declared roots will
    // not sit inside the real trusted set (the fail-closed the containment gate gives).
    const projectRoot = opts.projectRoot || projectRootFor(opts.cwd || process.cwd(), home, { platform: opts.platform });
    // T-29TC-1 (BB-643): `coalwashMode: off` stops a manual run too. Asked before the lock, the journal and the snapshot, so a
    // refused run touches nothing; the config is read for the project this plan acts on (off-gate.mjs).
    const off = offRefusal({ cwd: projectRoot, home, platform: opts.platform });
    if (off) return off;
    // THE ANCHOR GATE (see trustedRootsForAnchor above): the home-swallow guard,
    // the config-territory guard, and the trusted-root derivation — the SAME three
    // recoverDangling runs, from the same primitive, so they cannot drift apart.
    // A trusted opts.projectRoot skips only the home-swallow leg.
    const anchorGate = trustedRootsForAnchor(projectRoot, home, { trustedAnchor: Boolean(opts.projectRoot), platform: opts.platform });
    if (!anchorGate.ok) return { ok: false, error: anchorGate.error };
    if (!Array.isArray(roots) || !roots.length) return { ok: false, error: 'plan needs non-empty roots[]' };
    if (!Array.isArray(actions) || !actions.length) return { ok: false, error: 'plan needs non-empty actions[]' };
    for (const a of actions) {
      if (!a || !['rewrite', 'create', 'delete'].includes(a.type)) return { ok: false, error: `unknown action type: ${a && a.type}` };
      if (!a.path || !path.isAbsolute(a.path)) return { ok: false, error: `action path must be absolute: ${a && a.path}` };
      if ((a.type === 'rewrite' || a.type === 'create') && typeof a.content !== 'string') return { ok: false, error: `${a.type} needs string content: ${a.path}` };
      if (a.expectedOrig !== undefined && typeof a.expectedOrig !== 'string') return { ok: false, error: `expectedOrig must be a string when provided: ${a.path}` };
    }

    // THE FREE PASS WRITES NOTHING: only a plan of the paid pass changes a file. An unnamed or unknown origin is the free pass.
    if (plan.origin !== 'wizard-cut') return { ok: false, error: 'the free pass changes no file: put the change in a plan of the paid Full pass (origin "wizard-cut"), which names what it cuts' };

    // ---- containment: realpath-and-contain BOTH sides, fail-closed ----
    const physRoots = roots.map((r) => physicalOrNull(r)).filter(Boolean);
    if (physRoots.length !== roots.length) return { ok: false, error: 'containment: a declared root does not resolve (fail-closed)' };
    // The trusted outer gate, resolved once by the anchor gate above (its comment
    // carries the full rationale). plan.roots is the SECONDARY narrowing validated
    // against it here, element by element — the whole plan is refused if any
    // declared root escapes, which is what makes physRoots safe to gate actions on
    // later (root-provenance.test.mjs keys on this exact loop).
    const trustedRoots = anchorGate.roots;
    for (const r of physRoots) {
      if (!containedIn(r, trustedRoots)) return { ok: false, error: `containment: declared root ${r} escapes the caller-trusted roots (projectRoot + global class-B) — fail-closed refuse` };
    }
    const resolved = [];
    for (const a of actions) {
      let phys;
      if (a.type === 'create') {
        // T-36W-F1: refuse unless lstat proves the target absent. A standing file that an ACL hides must not be replaced by the rename.
        if (!provablyAbsent(a.path)) return { ok: false, error: fs.existsSync(a.path) ? `create target already exists: ${a.path}` : `create target not provably absent (lstat did not answer ENOENT; nothing written): ${a.path}` };
        const parent = physicalOrNull(path.dirname(a.path));
        if (!parent || !containedIn(parent, physRoots)) return { ok: false, error: `containment: ${a.path} escapes declared roots (fail-closed)` };
        phys = path.join(parent, path.basename(a.path));
      } else {
        phys = physicalOrNull(a.path);
        if (!phys || !containedIn(phys, physRoots)) return { ok: false, error: `containment: ${a.path} escapes declared roots (fail-closed)` };
      }
      resolved.push({ ...a, phys });
    }
    // CWK-162 B12: ONE action per physical target. Every action on a target was staged, snapshotted and gated separately, and the
    // second always lost to the external-writer check anyway (it sees the first's write): the plan was refused late, after the
    // work. A merge is a delete of one file plus a rewrite of ANOTHER, never two actions on one path. A create has no file to
    // canonicalize, so two spellings of one new name are probed on the volume (a miss refuses: the safe direction here).
    const targetSeen = new Set();
    const targetSeenLower = new Set();
    for (const a of resolved) {
      const lower = a.phys.toLowerCase();
      if (targetSeen.has(a.phys) || (targetSeenLower.has(lower) && volumeCaseFolds(path.dirname(a.phys), true))) {
        return { ok: false, error: `plan names the same target more than once: ${a.phys} (one action per file; a merge is a delete of one file plus a rewrite of another)` };
      }
      targetSeen.add(a.phys);
      targetSeenLower.add(lower);
    }

    // ---- staging read + content sniff ----
    // Each rewrite/delete target is read ONCE as raw bytes here — the shared
    // baseline for the fidelity gate and the external-writer compare below. A
    // rewrite target that sniffs binary/unparseable is FLAGGED and excluded
    // (never rewritten — the e2defrag lesson); the run continues on the rest.
    const flagged = [];
    const isPlaceholder = opts.isPlaceholder || isCloudPlaceholder; // injectable for tests
    let actionable = []; // let: the KEEPS-GATE below may exclude entries (per-file failure, the sniff pattern)
    let stagedBytes = 0;
    for (const a of resolved) {
      if (a.type === 'create') { actionable.push(a); continue; }
      // #57(d) cloud-placeholder read poison: sniff the dehydrated stub from
      // METADATA BEFORE the staging read trusts its bytes. A rewrite over a
      // placeholder writes a truncated body that clobbers the real content when
      // the file hydrates + syncs up — fail-closed (flag + skip, file untouched),
      // the estate WARM path's sibling guard (never a content read).
      if (a.type === 'rewrite' && isPlaceholder(a.phys)) {
        flagged.push({ path: a.phys, kind: 'placeholder', reason: 'cloud placeholder (dehydrated — 0 blocks, size>0): a plain read returns a stub, rewriting would clobber the real content on hydration — flagged, not rewritten (#57d)' });
        continue;
      }
      // CWK-137: bounded + kind-gated, and the ONE read that admits a plan target (the re-reads below see a file this
      // one admitted). Over MAX_DOC_BYTES is refused by name, exactly as discovery already refuses to measure it.
      // E2-4: root null kept here and at the two re-reads below: a.phys is the realpath checked inside physRoots above.
      const staged = repoReadOutcome(a.phys, null, MAX_DOC_BYTES);
      if (!staged.buf) return { ok: false, error: `cannot read ${a.phys} to stage it (fail-closed${staged.why ? `: ${staged.why}` : ''})` };
      const origBuf = staged.buf;
      stagedBytes += origBuf.length; // CWK-162 B12: the SUM is bounded, not only each file
      if (stagedBytes > STAGED_BYTES_MAX) return { ok: false, error: `the plan's staged bytes exceed ${STAGED_BYTES_MAX} in total (fail-closed: split the plan, nothing was applied)` };
      if (a.type === 'rewrite') {
        const why = sniffUnrewritable(origBuf);
        if (why) { flagged.push({ path: a.phys, kind: 'bytes', reason: why }); continue; }
      }
      // External-writer baseline: the caller's scan-time content when provided
      // (covers any wait before the mutation), else the bytes staged just now.
      actionable.push({ ...a, origBuf, baseBuf: typeof a.expectedOrig === 'string' ? Buffer.from(a.expectedOrig, 'utf8') : origBuf });
    }
    if (!actionable.length) {
      return { ok: false, leftOut: true, flagged, error: `every action was flagged as un-rewritable — nothing applied: ${flagged.map((f) => f.path).join(', ')}` };
    }

    // ---- code-enforced outer gates ----
    // Delete/merge authorization is PLAN-SOURCED: a delete action reaching
    // here already passed shape-validation + containment above (and, for the
    // rewrite/create side of a merge, the fidelity gate below) — it is in
    // actions[] because the adjudicated plan put it there, and that IS the
    // authorization (no separate approval flag to check). UNDO — the
    // snapshot + whole-run rollback below — is where safety lives instead.
    // TWO TIERS (see pinVerdict's header). A MARKER pin in the plan = the plan
    // violated an explicit user marker -> malformed, abort it WHOLE (including
    // any unprovables — a distrusted plan gets nothing). Incapacity (marker:
    // false — unverifiable/unreadable/read-error) = ours, not the plan's ->
    // per-file refusal on the flag channel, the rest proceeds. Before rc.10 a
    // single ordinary `---`-rule document in a DELETE plan aborted the whole
    // plan with a message claiming `pinned: true` about a file carrying no pin.
    const markerPinned = [];
    const unprovable = new Set();
    for (const a of actionable) {
      if (a.type === 'create') continue;
      const v = pinVerdict(a.phys);
      if (!v.pinned) continue;
      if (v.marker) { markerPinned.push(a); continue; }
      unprovable.add(a);
      flagged.push({
        path: a.phys,
        kind: 'pin',
        reason: `${v.why}: CoalWash cannot prove this file is safe to touch — ${a.type} refused, file left untouched (fix the frontmatter and CoalWash will handle it normally)`,
      });
    }
    if (markerPinned.length) {
      return { ok: false, error: `PIN-protected (pinned: true) — refuse to touch: ${markerPinned.map((p) => p.phys).join(', ')}` };
    }
    if (unprovable.size) actionable = actionable.filter((a) => !unprovable.has(a));
    // grad6 §1b (round-6 CoalBoard verdict): a MERGE is delete(src) +
    // rewrite(dst, dst+src) as two INDEPENDENT actions in one plan — nothing
    // in the schema links them. When the delete half above is excluded for
    // INCAPACITY (per-file, not a whole-plan marker abort) while its paired
    // rewrite is untouched, the rewrite still lands: dst gains src's content,
    // but src itself survives (refused, not deleted) — two copies of the same
    // text, reported ok:true, on a tool whose product is de-duplication.
    // Detect the pairing the only way available without a schema change,
    // reusing the KEEPS-GATE's shared `textSurvives` helper (module scope,
    // above): a rewrite whose CONTENT still contains an excluded delete's
    // ORIGINAL bytes — exact, or whitespace-normalized (survives CRLF
    // normalization and re-indentation; see textSurvives's own header for
    // what it does NOT survive) — is presumed to be that delete's merge
    // target, and is excluded in the SAME pass — scoped to just the matched
    // pair, never the whole plan (every other per-file gate in this function
    // already fails this way; a merge is not special-cased to fail harder).
    if (unprovable.size) {
      const excludedDeleteTexts = [...unprovable]
        .filter((a) => a.type === 'delete' && a.origBuf)
        .map((a) => a.origBuf.toString('utf8'))
        .filter((t) => t.trim().length > 0); // an empty/whitespace body would match every rewrite — unsafe to pair on
      if (excludedDeleteTexts.length) {
        const pairedOut = new Set();
        for (const a of actionable) {
          if (a.type === 'delete' || typeof a.content !== 'string') continue;
          // This check asks "was the deleted text absorbed at all"
          // (data-loss prevention). It shares `textSurvives` with the
          // KEEPS-GATE below; the `strict` parameter that used to separate
          // the two questions went with the anchor-check cluster (r33), which
          // was the only thing that read it.
          if (excludedDeleteTexts.some((t) => textSurvives(t, [a.content]))) {
            pairedOut.add(a);
            flagged.push({
              path: a.phys,
              kind: 'merge',
              reason: 'merge-pair exclusion: this rewrite absorbs a file the plan could not safely delete (frontmatter-unprovable) — both halves of the merge are excluded together so the source is never left duplicated',
            });
          }
        }
        if (pairedOut.size) actionable = actionable.filter((a) => !pairedOut.has(a));
      }
    }
    if (!actionable.length) {
      return { ok: false, leftOut: true, flagged, error: `every action was refused (un-rewritable or frontmatter-unprovable) — nothing applied: ${flagged.map((f) => f.path).join(', ')}` };
    }

    // ---- KEEPS-GATE (beta.12 — closes the r3 "laundering channel": an
    // adjudication-level keep did not bind the executor's cuts). Every keep
    // carrying an enforcement handle (anchor + anchorFile; project AND global
    // stores) whose file this plan rewrites or deletes must still be present
    // — exact substring, or whitespace-normalized — in the transaction's
    // post-edit content (any rewrite/create content counts, so an anchor a
    // merge legitimately MOVES to its target file passes). A violating action
    // is EXCLUDED pre-mutation with a named reason: the file's on-disk state
    // IS the restored state (same end-state as write-then-restore-from-
    // snapshot, minus the mutation window), and the rest of the plan proceeds
    // (per-file failure, the sniffUnrewritable pattern). Keeps without the
    // handle (the pre-beta.12 {target, reason, date} shape) stay advisory —
    // zero behavior change for existing stores.
    // CWK-137: the DERIVED tx dir is `<project>/.claude/coalwash`, which a cloned repo
    // can commit as (or under) a link; ownSandboxDir refuses any link between the
    // project root and it, and the throw lands in this function's own catch as a
    // loud `{ ok: false }`. A caller-supplied opts.txDir is the caller's own.
    const txDir = opts.txDir || ownSandboxDir(projectRoot, '.claude', 'coalwash');
    {
      // 4b (main's ruling): either store (project or global) that exists but cannot be read, or cannot be parsed, STOPS the wash
      // here, before the snapshot and the first write, with one named error: a protection that could not be read is never read as
      // "nothing to protect". Absent (ENOENT) stays "no keeps". Every cut reaches this line: every wash runs through
      // applyPlan, RE-TIER through retier.mjs's applyPlan call, and the hooks run no cut of their own (Phoenix #5).
      const storeReads = [keepsForGate(path.join(txDir, KEEPS_NAME), txDir), keepsForGate(globalKeepsPath(home), null)]; // E2-4: the project store contained to txDir
      const unread = storeReads.filter((s) => s.error).map((s) => s.error);
      if (unread.length) {
        // L920-3: a store a newer CoalWash wrote is readable, so its advice is to update CoalWash (moving it aside drops its keeps); every
        // other reason keeps the readability advice. A run that meets both kinds gives both.
        const advice = [];
        if (storeReads.some((s) => s.error && s.newer)) advice.push('update CoalWash to read a store a newer CoalWash wrote (moving it aside drops its keeps)');
        // L931-2: an emptied store reads fine and holds nothing, so its advice is to write its keeps back or delete the file
        if (storeReads.some((s) => s.error && s.empty)) advice.push('write its keeps back, or delete the file if you mean to have no keeps');
        if (storeReads.some((s) => s.error && !s.newer && !s.empty)) advice.push('make the store readable (or move it aside if you mean to drop its keeps)');
        return { ok: false, flagged, error: `keeps gate: ${unread.join('; ')} -- a keep there may protect what this plan cuts, so nothing was applied; ${advice.join('; ')}, then run again` };
      }
      let keeps = [...storeReads[0].keeps, ...storeReads[1].keeps]
        .filter((k) => typeof k.anchor === 'string' && k.anchor && typeof k.anchorFile === 'string' && k.anchorFile);
      // Fixpoint: excluding one violating action can remove the very text that
      // satisfied ANOTHER keep (an anchor "migrated" into a now-excluded
      // rewrite) — re-check until stable. Each pass strictly shrinks
      // `actionable`, so this terminates in <= actions.length passes.
      while (keeps.length) {
        // grad11 STEP 2: kept PARALLEL to postTexts (same filter, same order)
        // so the fallback sweep below can exclude ONE action's own entry by
        // reference -- rather than by string equality, which would wrongly
        // exclude every action sharing byte-identical content.
        const postActionable = actionable.filter((a) => a.type !== 'delete');
        const postTexts = postActionable.map((a) => a.content);
        // grad7 ruling Root B/twin-drift: the module-level `textSurvives` above
        // is the SAME helper the merge-pair check now calls — one function, not
        // a belief that two hand-copies matched.
        // round-9 perf fix: postTexts is constant for the rest of this while-
        // iteration (it only changes across iterations, after an exclusion
        // shrinks `actionable`) — normalize it ONCE here and hand the memo to
        // every textSurvives() call below, instead of paying normWhitespace()
        // per haystack on every one of the (keeps x actions) calls.
        const normPostTexts = postTexts.map(normWhitespace);
        __testHooks.normPostTextsBuilds++; // GATE COST RULING: one build per while-iteration is the invariant this counts
        // The memo and `excludeAction` that stood here served the multi-line
        // branch and the own-file fallback respectively — both removed with the
        // anchor-check cluster (r33 ascent). What is left is the whole-plan
        // sweep, which is what main has always run.
        const survives = (anchor) => textSurvives(anchor, postTexts, normPostTexts);
        const excluded = new Set();
        for (const k of keeps) {
          const kf = k.anchorFile;
          for (const a of actionable) {
            if (a.type === 'create' || excluded.has(a)) continue; // a create is never "the keep's file"
            if (!samePath(a.phys, kf)) continue;
            // The own-file structural branch that stood here (triedOwnFile +
            // survivesOwnFile) was the anchor-check cluster's production call site.
            // r33 ASCENT, main's ruling: the cluster does not ascend, so the gate
            // returns to the whole-plan sweep alone — main's own shape.
            if (survives(k.anchor)) continue;
            excluded.add(a);
            // 80 chars = display truncation only (keeps the flag line one-line
            // readable); the full anchor stays in keeps.json, nothing decided on it.
            const snip = k.anchor.length > 80 ? `${k.anchor.slice(0, 77)}...` : k.anchor;
            flagged.push({
              path: a.phys,
              kind: 'keep',
              reason: `keep enforcement: adjudicated keep "${snip}" (${k.date || 'undated'}${k.reason ? ` — ${k.reason}` : ''}) is missing from the plan's post-edit content — ${a.type} excluded, file left untouched; fix the rewrite or re-adjudicate the keep`,
            });
          }
        }
        if (!excluded.size) break;
        actionable = actionable.filter((a) => !excluded.has(a));
      }
      if (!actionable.length) {
        return { ok: false, leftOut: true, flagged, error: `every action was excluded (unrewritable or keep-protected) — nothing applied: ${flagged.map((f) => f.path).join(', ')}` };
      }
    }
    if (opts.whole && actionable.length !== resolved.length) {
      return { ok: false, leftOut: true, flagged, error: `this plan is one move and ${resolved.length - actionable.length} of its actions cannot be carried out, so nothing was applied` };
    }

    // ---- FIDELITY INTERLOCK (the flagship gate, code-enforced at the mutation
    // boundary — not merely a pipeline step a caller could skip). Every rewrite
    // is diffed original-vs-new; a structured-token drop (link/date/version/
    // frontmatter key) or introduced encoding corruption ABORTS before anything
    // mutates, UNLESS the human approved that exact drop (plan.approvedDrops, a
    // list of "type:value"). No approvedDrops => strict: any drop aborts.
    // The gate baseline = expectedOrig when provided (the content the rewrite
    // was DERIVED from), else the staged bytes — the same baseline the
    // external-writer compare enforces at mutation time.
    const approvedDrops = new Set(Array.isArray(plan.approvedDrops) ? plan.approvedDrops : []);
    const unapproved = [];
    for (const a of actionable) {
      if (a.type !== 'rewrite') continue;
      const orig = typeof a.expectedOrig === 'string' ? a.expectedOrig : a.origBuf.toString('utf8');
      for (const d of checkFidelity(orig, a.content).drops) {
        if (!approvedDrops.has(`${d.type}:${d.value}`)) unapproved.push(`${a.phys} — ${d.type}: ${d.value}${d.survivor ? ` (survives only as ${d.survivor})` : ''}${d.occurrences ? ` (${d.occurrences.orig} mention(s) -> ${d.occurrences.kept}; the value itself survives)` : ''}`);
      }
    }
    // THE PAID PASS'S LINE (fidelity-gate.mjs lineDrops): `line-drop:<how many may go>:<the line>`.
    const origOf = (a) => (typeof a.expectedOrig === 'string' ? a.expectedOrig : a.origBuf.toString('utf8'));
    const lineLoss = lineDrops(actionable.filter((a) => a.type === 'rewrite').map(origOf), actionable.filter((a) => a.type !== 'delete').map((a) => a.content));
    const mayGo = new Map();
    for (const e of approvedDrops) {
      const m = /^line-drop:(\d+):(.*)$/s.exec(String(e));
      if (m) mayGo.set(m[2].replace(/[ \t\r]+$/, ''), Number(m[1]));
    }
    for (const d of lineLoss.repeated) {
      if (!((mayGo.get(d.key) ?? 0) >= d.lost)) unapproved.push(`line-drop:${d.lost}:${d.key} (${d.before - d.after < d.lost ? 'a copy went into or out of code' : `${d.before} copies -> ${d.after}`})`);
    }
    // H3: a DELETE (or a merge = delete-src + rewrite-dst) also drops the removed
    // file's structured tokens — the rewrite loop above never sees them, so a
    // merge could silently drop a link/number a rewrite would block. Account for
    // them at the SAME boundary: a deleted token is OK iff it SURVIVES in the
    // transaction's post-edit content (a same-tx merge kept it) OR is named in
    // approvedDrops (the caller declared the drop — its own external safety, e.g.
    // RE-TIER's archive+probe or a fold-merge's untouched twin, owns recovery).
    // Otherwise it is exactly the silent structured-token loss the gate claims to
    // block. (Snapshot/bins still back recovery; this closes the GATE hole.)
    const postEditKeys = inventoryDropKeys(actionable.filter((a) => a.type !== 'delete').map((a) => a.content).join('\n'));
    for (const a of actionable) {
      if (a.type !== 'delete') continue;
      const del = typeof a.expectedOrig === 'string' ? a.expectedOrig : a.origBuf.toString('utf8');
      for (const key of inventoryDropKeys(del)) {
        if (postEditKeys.has(key) || approvedDrops.has(key)) continue;
        unapproved.push(`${a.phys} (delete) — ${key.replace(':', ': ')}`);
      }
    }
    if (unapproved.length) {
      return { ok: false, error: `fidelity: unapproved fact drop(s) — apply blocked (approve them explicitly or fix the rewrite): ${unapproved.join(' | ')}` };
    }

    // ---- lock(s) — GLOBAL first, only when a declared action touches
    // global-scope class-B (see the plan-shape comment above) ----
    const touchesGlobal = actions.some((a) => a && a.scope === 'global');
    let globalLock = null;
    if (touchesGlobal) {
      globalLock = acquireLock(globalLockPath(home), { sessionId: plan.sessionId, now });
      if (!globalLock.acquired) return { ok: false, deferred: true, error: `global scope: ${globalLock.reason}` };
    }
    // 29k F462-2: every early refusal below releases the global lock this call took, exactly once. A release that cannot remove it is
    // named on the refusal (lockLeft, joined onto the error as its own sentence), the way the transaction's finally reports its locks.
    const refuseEarly = (result) => {
      const note = globalLock ? lockLeftNote(globalLockPath(home), globalLock.release(), LOCK_STALE_MS) : null;
      return note ? { ...result, lockLeft: note, error: withSentence(result.error, note) } : result;
    };
    const trackedWhy = trackedInOwnFolder(txDir); // fire 59 (L58-1): before ANY write in the folder, the .gitignore included
    if (trackedWhy) return refuseEarly({ ok: false, error: `tracked: ${trackedWhy}` });
    try { fs.mkdirSync(txDir, { recursive: true }); } catch (e) { // txDir resolved once, above the KEEPS-GATE
      // fire 63 (CodeRabbit t114): a throw here used to leave the global lock held until its stale window
      return refuseEarly({ ok: false, error: `apply: cannot create the transaction folder (${(e && e.code) || (e && e.message)})` });
    }
    const ignoreWhy = ensureSelfIgnore(txDir); // fire 55: no catch-all, no journal and no snapshot (copies of memory content)
    if (ignoreWhy) return refuseEarly({ ok: false, error: `self-ignore: ${ignoreWhy} — refusing before any journal or snapshot is written, so no copy of memory content lands where git can track it` });
    const lock = acquireLock(path.join(txDir, LOCK_NAME), { sessionId: plan.sessionId, now, selfIgnore: true });
    if (!lock.acquired) return refuseEarly({ ok: false, deferred: true, error: lock.reason });

    const journalPath = path.join(txDir, JOURNAL_NAME);
    const snapDir = path.join(txDir, `snap-${now}`);
    const writeJournal = (j) => { writeDurable(journalPath, JSON.stringify(j, null, 2)); };
    // THE FENCE (fire 119, 18a). acquireLock lets a run that finds a lock older than LOCK_STALE_MS take it over, so a holder
    // that stalled that long can be robbed and both then write. Before each write step this run re-reads both locks (one
    // read of each lock file, never per byte or per line); a robbed run stops there and returns a refusal naming the theft.
    // It does NOT roll back: the snapshot restore would overwrite whatever the new holder has written since. `landed` is the
    // journal's steps once the journal exists, `committed` turns true once the commit record is written; the refusal uses
    // both to say exactly what this run leaves on disk.
    //
    // fire 122 (INSPECT 121 M121-1): the fence reads THREE states. Only a FOREIGN token is a theft. A lock file that stays
    // unreadable through the retries (readLockState) stops the run too, since this run can no longer prove it holds the
    // store, but its refusal says what happened: no other run is known to hold the lock, the journal is still this run's,
    // and `cli.mjs recover` rolls the store back from the snapshot. Both refusals keep `robbed` (callers keep every copy on
    // it) and add `lockLost: 'stolen' | 'unreadable'`.
    let landed = null;
    let committed = false;
    const txLockPath = path.join(txDir, LOCK_NAME);
    const trouble = () => {
      const p = lock.state();
      if (p.state !== 'own') return { who: 'project', file: txLockPath, ...p };
      const g = globalLock ? globalLock.state() : { state: 'own' };
      return g.state !== 'own' ? { who: 'global', file: globalLockPath(home), ...g } : null;
    };
    const fence = (where, stateOverride = null) => {
      if (__testHooks.onFence) __testHooks.onFence(where);
      const lost = trouble();
      if (!lost) return;
      const done = landed ? landed.filter((s) => s.status === 'done').length : 0;
      const journalFate = lost.state === 'unreadable'
        ? `the journal on disk is still this run's, so cli.mjs recover rolls the store back from that snapshot once this lock is stale (about ${staleWait(LOCK_STALE_MS)}), or at once if it is removed by hand${done === landed?.length ? ', undoing steps that had all landed' : ''}`
        : "the journal on disk is this run's until the new holder writes its own over it (while it is still this run's, `cli.mjs recover` rolls the store back from that snapshot; once it is replaced, compare the store against the snapshot by hand)";
      const state = stateOverride
        || (committed ? `every step landed and was committed; only the post-commit housekeeping that had not run yet (old-snapshot retention, the bin recovery copies, the Full-clean record) was skipped, and the snapshot ${snapDir} still holds every original`
        : landed ? `${done} of ${landed.length} step(s) had landed and the rest never ran; the snapshot ${snapDir} holds every original, and ${journalFate}`
        : 'nothing of this plan had been written to the store');
      const head = lost.state === 'unreadable'
        ? `lock unreadable: this transaction could not read its own ${lost.who} lock file ${lost.file} for about ${(LOCK_READ_RETRIES * LOCK_READ_WAIT_MS) / 1000} second(s) (${lost.code}); another program may be holding it open (an indexer, antivirus or sync client), and no other CoalWash run is known to hold it. It can no longer prove it holds the store, so it stopped before ${where}, with no rollback.`
        : `lock stolen: another CoalWash run took over the ${lost.who} lock this transaction held, after it went stale (${LOCK_STALE_MS / 60000} minutes); stopped before ${where}, with no rollback (a rollback would overwrite what the new holder may have written since).`;
      throw Object.assign(new Error(`${head} ${state}`), { robbed: lost.who, committed, lockLost: lost.state === 'unreadable' ? 'unreadable' : 'stolen' });
    };

    let out;
    try { out = (() => { // fire 122: the body's returns land in `out`, so the release below can be reported on every result
      // ---- own-artifact retention at preflight (ports the ReFS thin-pool
      // leak: maintenance that allocates but never releases). Aborted/deferred
      // runs leave snapshot dirs the commit-time sweep never reaches; reap
      // them here, inside the lock. Fail-silent housekeeping; sweepSnapshots
      // itself protects a dangling txn's snapshot (recovery owns it).
      // ---- T-36H-G1: a new run refuses to start while a kept or unfinished journal stands. Its snapshot is the only record of the
      // originals an interrupted run left, and this run's own journal would replace it (the loss T-36B-L1 closes for the replay).
      // Refused here, before the first snapshot or journal write, with the journal and its snapshot left as they are; the recovery
      // (`cli.mjs recover`) settles a journal, never this run. The read is the one the sweep below uses (readTxJournal).
      const pending = readTxJournal(txDir);
      if (pending.kind === 'dangling' || pending.kind === 'unreadable') {
        const state = pending.kind === 'dangling' ? `status '${pending.status}'` : `unreadable (${pending.why})`;
        // ORDER 1251, R3: the lines the journal records as taken out and that no live target holds are named here too (the line's other two notes are as before).
        const recorded = pending.kind === 'dangling' && Array.isArray(pending.carriedRecord) && pending.carriedRecord.length > 0;
        const pendingNamed = pending.kind === 'dangling' ? namedLines(pending.snapshotOnly, recorded ? recordedLinesInNoLiveFile(pending.carriedRecord, liveTargetsIn(pending.steps, trustedRoots, snapTextsOf(pending.snapDir, txDir))) : []) : [];
        return { ok: false, refusedDanglingJournal: true, error: `a kept or unfinished journal stands at ${journalPath} (${state}): this run is refused and wrote no journal or snapshot; the journal and its snapshot are left as they are. Run cli.mjs recover to settle them, or read them by hand${snapshotOnlyNote(pendingNamed)}${recordCutNote(pending.carriedRecordCuts)}${unreadableCarrierNote(pending.unreadableCarriers)}}` };
      }
      fence('the preflight snapshot retention');
      sweepSnapshots(txDir, opts.keepSnapshots == null ? KEEP_SNAPSHOTS : opts.keepSnapshots, pending);
      // ---- bin retention (beta.12 item 4; 0i adds the size cap; P5/P8 fix
      // rebases the budget) — the SAME piggyback touchpoint: every real wash
      // run is a natural, already-existing place to age out bin items past
      // their horizon AND to bind the store-proportional size budget
      // (0h-GUARD: this preflight is the ONLY sweep site — run-gated, never
      // a clock). storeBytes = the session gauge's cached storeTotalBytes —
      // the WHOLE measured class-B store, matching retention.mjs's own "the
      // MEASURED STORE" prose (the old alwaysLoadedBytes base under-sized
      // the budget by the recall tier the bins actually shadow: the lab's
      // P5/P8, a 25h-old pre-surgery image destroyed under a ~62x-too-small
      // cap). Deliberately NO fallback to alwaysLoadedBytes: a state written
      // before this field existed sweeps horizon-only (keep-on-doubt) and
      // self-heals at the next SessionStart gauge. Both sweeps are already
      // internally fail-silent (never throw) — no extra guard needed here.
      let storeBytes = 0;
      try { storeBytes = Number(loadState(projectRoot, home)?.lastVerdict?.storeTotalBytes) || 0; } catch { /* horizon-only */ }
      fence('the preflight bin retention');
      const binSweeps = [
        [FAT_BIN_NAME, sweepFatBin(projectRoot, { storeBytes })],
        [STORE_OLD_NAME, sweepStoreOld(projectRoot, { storeBytes })],
      ];
      for (const [, sweep] of binSweeps) if (sweep && sweep.lockLeft) binLockNotes.push(sweep.lockLeft); // 29k F452-B
      // Unsatisfiable-cap advisory lines for the receipt (the deadLinkLine
      // shape: program-built, caller-surfaced, never a block) — the one thing
      // no senior retention system says out loud: "your cap and your keep-all
      // window contradict; the bin is over budget and nothing young died."
      const binConflicts = binSweeps
        .filter(([, r]) => r && r.capConflict)
        .map(([name, r]) => `retention: ${name} over budget (${r.capConflict.keptBytes}B kept > ${r.capConflict.budgetBytes}B budget) — the ${Math.round(TIER1_KEEP_ALL_MS / 3600000)}h keep-all floor holds and byte pressure may not break it; the bin exceeds its cap until items age past the floor`);
      // 29ax: the index and the disk disagree on some rows (held, weighed from the disk), and some blobs have no row (aged by
      // their name). Counts only, never an id: the ids are in the death log.
      const binMismatches = binSweeps.flatMap(([name, r]) => {
        const lines = [];
        if (r && r.indexUnreadable) lines.push(`retention: ${name}: its index exists but could not be read, so it was left as it is and nothing in this bin was swept`); // T-RD-BININDEX
        if (r && Array.isArray(r.mismatches) && r.mismatches.length) lines.push(`retention: ${name}: the index and the disk disagree on ${r.mismatches.length} rows (${r.heldBytes || 0}B real held); nothing deleted or edited, the bin is weighed from the disk; see the death log`);
        if (r && Array.isArray(r.rowless) && r.rowless.length) lines.push(`retention: ${name}: ${r.rowless.length} blobs have no row and age by their name; see the death log`);
        return lines;
      });

      // ---- snapshot BEFORE the first mutation, then the completion marker ----
      // 15b fire 56 (census row 3): `snap-<now>` is a FRESH name, so it is created NON-recursively under the tx dir (made
      // and proven link-free above): any entry already there (a junction or a directory a cloned repo committed) is EEXIST
      // and refuses the run. A recursive mkdir accepted it and the copies below went through it.
      fence('the snapshot');
      try { fs.mkdirSync(snapDir); } catch (e) {
        return { ok: false, flagged, error: `snapshot folder: ${snapDir} already exists or cannot be created (${e && e.code}) — refusing before the first snapshot byte; CoalWash writes a snapshot only into a folder it has just created` };
      }
      const manifest = [];
      let n = 0;
      for (const a of actionable) {
        if (a.type === 'create') continue; // nothing to snapshot
        const snapName = `f${n++}`;
        // CWK-137 F-8: the one re-read of a plan target NOT routed through the bounded read, on purpose. It is a kernel-side copy
        // (the copy itself is kernel-side), and its result is judged by `verifySnapshot` a few lines below, which reads BOTH sides
        // bounded at MAX_DOC_BYTES: a target that grew past the staging bound since staging is refused there
        // ("unverifiable: ... over-bound") before any mutation. Routing the copy through a buffered read would only add a second
        // bounded read and replace this copy's durability path. Named in the census as the one RESIDUAL_REREAD member.
        fs.copyFileSync(a.phys, path.join(snapDir, snapName));
        const fd = fs.openSync(path.join(snapDir, snapName), 'r+');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        manifest.push({ snap: snapName, original: a.phys });
      }
      writeDurable(path.join(snapDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
      // ---- snapshot restorability verify (ports the GitLab all-backups-dead
      // incident): prove every copy restores what is on disk RIGHT NOW, before
      // the completion marker lands and before any destructive step. The
      // marker therefore means "complete AND verified" — recovery never trusts
      // an unverified snapshot. Verify failure aborts while "nothing has
      // happened yet" is still true.
      const badSnaps = verifySnapshot(snapDir, manifest);
      if (badSnaps.length) {
        try { fs.rmSync(snapDir, { recursive: true, force: true }); } catch {}
        return { ok: false, flagged, error: `snapshot verify failed — refusing to proceed before any change: ${badSnaps.join('; ')}` };
      }
      writeDurable(path.join(snapDir, SNAP_MARKER), String(now));
      fsyncDirBestEffort(snapDir);

      // ---- WAL: the ordered plan; creates+rewrites first, deletes LAST ----
      const ordered = [
        ...actionable.filter((a) => a.type !== 'delete'),
        ...actionable.filter((a) => a.type === 'delete'),
      ];
      // ORDER 1251, R3 (CW-159): the carried-line record goes into the journal with its first write, before any target is touched.
      const carriedRec = recordCarriedLines(ordered, new Map(manifest.map((m) => [m.original, path.join(snapDir, m.snap)])));
      const journal = {
        version: JOURNAL_VERSION,
        ...(carriedRec.list.length ? { carriedRecord: carriedRec.list } : {}),
        ...(carriedRec.cuts.length ? { carriedRecordCuts: carriedRec.cuts } : {}),
        sessionId: plan.sessionId || null,
        startedAt: now,
        snapDir,
        // The RESOLVED physical roots this transaction was allowed to touch —
        // recorded so a cold-start recoverDangling can RE-VALIDATE containment
        // (a poisoned journal must not aim a restore/delete outside these).
        roots: physRoots,
        status: 'applying',
        steps: ordered.map((a, i) => ({ i, type: a.type, path: a.phys, status: 'pending', post: a.type === 'delete' ? 'absent' : digest(Buffer.from(a.content, 'utf8')) })), // post: T-36B-L1, see noteKeptState
      };
      fence('the journal');
      writeJournal(journal);
      landed = journal.steps;

      // ---- execute ----
      const createdPaths = [];
      // ORDER 1192, CW-157: the steps this run WROTE (done, or in flight when the run stopped). The rollback touches only these.
      const attemptedSteps = new Set();
      let leftFiles = []; // ORDER 1192: the targets the rollback left as they are, each named with its snapshot
      // ORDER 1222 (CW-157 section 2): a carried line no file the rollback leaves holds is named here, with its snapshot and line number.
      let snapshotOnly = [];
      // ORDER 1234, F-1233-2: the targets whose snapshot could not be read at the rollback, named with their snapshot, so the kept journal and
      // the stopped report say what the run knew (the lines are unknown: the copy-out step names the snapshot, not the lines).
      let unreadableCarriers = [];
      // ORDER 1222 (CW-157 section 4): the steps whose write RETURNED. A step attempted but not landed never wrote its target.
      const landedSteps = new Set();
      // Returns the count of snapshot restores that FAILED — a non-zero count
      // means the rollback was PARTIAL (some originals could not be restored),
      // which the caller must surface honestly instead of claiming "wholesale".
      let journalUnrecorded = null; // T-31A-Civ-3
      const postTextOf = new Map(ordered.map((a) => [a.phys, a.type === 'delete' ? '' : a.content])); // ORDER 1208: what each step wrote
      const rollback = (cause) => {
        let failed = 0;
        let tried = 0;
        // fire 119: a rollback that finds its lock stolen stops too; past the first restore the refusal says how far it got.
        const midway = () => (tried ? `the rollback had tried ${tried} of ${manifest.length} restore(s) from ${snapDir} when it stopped; the journal on disk is this run's unless another run has since written its own over it` : null);
        const stepOfTarget = new Map(journal.steps.filter((s) => s.type !== 'create').map((s) => [s.path, s])); // ORDER 1192: a row's step
        leftFiles = [];
        snapshotOnly = [];
        unreadableCarriers = [];
        // ORDER 1208, CW-157 (F-49W-1): two passes. This pass only JUDGES every target, with no write. A target this run never wrote is
        // not touched; a target already holding its snapshot needs nothing; one holding its post is put back (a created file is removed);
        // anything else, or one that cannot be read, is left as it is, named and counted, and seeds the keep set below.
        const undos = []; // { key, kind, snapPath, snapText, postText }: what the rollback would put back
        const seeds = []; // { key, snapText, postText }: every target the rollback leaves, with the lines its snapshot carries
        for (const m of manifest) {
          // ORDER 1192, CW-157: a target this run never wrote is not touched, whatever it holds now.
          const step = stepOfTarget.get(m.original);
          if (!step || !attemptedSteps.has(step.i)) continue;
          const snapPath = path.join(snapDir, m.snap);
          // ORDER 1192: put back only what this run wrote and still finds as it left it (the step's post). A target already holding
          // the snapshot text needs nothing. Anything else, or a target that cannot be read, is left as it is, named, and counted.
          const now = replayState(m.original, step.type);
          // CW-161 (ORDER 1279): the copy is judged by its own entry (snapshotCopy): a link, a hard link or an unreadable entry at its name is
          // no copy, and the reason names that cause, never a generic "cannot be read".
          const copyRes = snapshotCopyInTx(snapDir, txDir, m.snap, MAX_DOC_BYTES);
          const copyNow = copyRes.buf || null;
          if (now !== null && copyNow && now === digest(copyNow)) continue;
          const snapText = copyNow ? copyNow.toString('utf8') : null;
          if (!copyNow && now !== null && now === step.post && landedSteps.has(step.i)) {
            // the target holds what this run wrote and there is no copy to put back: it is kept as written, and named with the copy's cause
            leftFiles.push({ path: m.original, reason: `its snapshot copy is ${copyRes.missing}`, snapshot: snapPath });
            seeds.push({ key: m.original, snapText, postText: postTextOf.get(m.original) ?? '', snapPath }); // the carried-line judge still sees this target
            failed++;
            continue;
          }
          if (now === null || now !== step.post) {
            // ORDER 1222 (section 4): a step whose write never returned did not write this target; its reason says another program changed it first.
            const why = !landedSteps.has(step.i) ? "it was changed by another program before this run's write landed" : (now === 'absent' ? 'it was deleted after this run wrote it' : 'it was changed after this run wrote it');
            // CW-161: with no copy the cause is the copy's, never "changed by another program" (F-52W-4's wrong cause, rewritten here)
            leftFiles.push({ path: m.original, reason: !copyNow ? `its snapshot copy is ${copyRes.missing}` : (now === null ? 'it cannot be read at the rollback' : why), snapshot: snapPath });
            failed++;
            // ORDER 1232, F-1228-4: a step whose write never landed did not write this target, so it carries nothing out (its post is its snapshot).
            // a whole plan: a write not yet read back may have landed and been saved over, so what the file lost is read from the file as it stands
            const unread = () => (opts.whole ? (repoReadOutcome(m.original, null, MAX_DOC_BYTES).buf?.toString('utf8') ?? '') : (snapText ?? ''));
            seeds.push({ key: m.original, snapText, postText: landedSteps.has(step.i) ? (postTextOf.get(m.original) ?? '') : unread(), snapPath });
            continue;
          }
          undos.push({ key: m.original, kind: step.type, snapPath, snapText, postText: postTextOf.get(m.original) ?? '' });
        }
        // ORDER 1196, CW-157 commit 2 (judged here, removed after the writes): a created file is removed only where it still holds exactly
        // what this run wrote there (its create step's post). It has no snapshot, so a left entry carries snapshot: null and seeds nothing.
        const createStepOf = new Map(journal.steps.filter((s) => s.type === 'create').map((s) => [s.path, s]));
        const createdUndos = [];
        for (const p of createdPaths) {
          const step = createStepOf.get(p);
          const now = step ? replayState(p, 'create') : null;
          if (!step || (now !== 'absent' && (now === null || now !== step.post))) {
            leftFiles.push({ path: p, reason: !step ? 'no step records what this run wrote there' : (now === null ? 'it cannot be read at the rollback' : 'it was changed after this run wrote it (a created file has no snapshot)'), snapshot: null });
            failed++;
            seeds.push({ key: p, snapText: '', postText: '' });
            continue;
          }
          if (now !== 'absent') createdUndos.push({ key: p, kind: 'create', snapPath: null, snapText: '', postText: postTextOf.get(p) ?? '' });
        }
        // ORDER 1208, CW-157 (F-49W-1): a target the rollback would undo is KEPT as the run wrote it when it holds a line this run took out of
        // a file the rollback leaves. A kept target is named in the left list with its reason and counted, so the result is not rolledBack.
        const allUndos = undos.concat(createdUndos);
        // ORDER 1251, R2 (#18): the keep decision is made again whenever a restore FAILS. A target whose restore failed stays as it is, is named in
        // the left list, and becomes a seed (the lines its snapshot carried are carried out of a file the rollback leaves); the targets still to be
        // put back or removed are then judged again, so a receiver holding those lines is kept as the run wrote it, or the lines are named below.
        // `gone` holds the undos already done or failed, which no longer take part in the judgment.
        const keep = new Map();
        const gone = new Set();
        let detail;
        const judgeKeep = () => {
          const remaining = allUndos.filter((u) => !gone.has(u.key));
          detail = carriedLineKeepDetail(seeds, remaining);
          // ORDER 1234, F-1233-2: each target whose snapshot cannot be read, with the snapshot path the run had for it (null if it had none).
          const snapPathOf = new Map([...seeds, ...allUndos].map((x) => [x.key, x.snapPath ?? null]));
          unreadableCarriers = detail.unreadable.map((k) => ({ path: k, snapshot: snapPathOf.get(k) ?? null }));
          // ORDER 1208, CW-157 (F-49W-1): a target the rollback would undo is KEPT as the run wrote it when it holds a line this run took out of
          // a file the rollback leaves. A kept target is named in the left list with its reason and counted, so the result is not rolledBack.
          for (const u of remaining) {
            if (!detail.keep.has(u.key) || keep.has(u.key)) continue;
            keep.set(u.key, detail.keep.get(u.key));
            leftFiles.push({ path: u.key, reason: `kept as this run wrote it: it holds lines this run took out of ${detail.keep.get(u.key)}`, snapshot: u.snapPath });
            failed++;
          }
        };
        judgeKeep();
        // a whole plan is put back from the last write to the first, so what a later write depends on still stands while it is not back
        for (const u of opts.whole ? [...undos].reverse() : undos) {
          if (keep.has(u.key)) continue;
          fence(`restoring ${u.key} (the rollback after: ${cause})`, midway());
          tried++;
          // R46-2: the copy is read contained to the tx dir and bounded (snapshotCopyInTx binds the snapshot folder's resolution to the tx
          // folder's first, CW-161 bounce 2), like verifySnapshot's read of the same file a moment earlier; a copy swapped for a link out is one failed restore, never copied.
          let ok = false;
          try {
            // CW-161 (site 5): the copy is read by its own entry in the snapshot folder, the same check the judge above applied.
            const o = snapshotCopyInTx(path.dirname(u.snapPath), txDir, path.basename(u.snapPath), MAX_DOC_BYTES);
            if (o.buf) { restoreFile(u.key, o.buf, u.snapPath, trustedRoots); ok = true; } // replaces a link at the target, never writes through it
          } catch { /* keep restoring the rest */ }
          gone.add(u.key);
          if (ok) continue;
          failed++;
          leftFiles.push({ path: u.key, reason: 'its snapshot could not be put back (the copy could not be read, or the write failed)', snapshot: u.snapPath });
          seeds.push({ key: u.key, snapText: u.snapText, postText: u.postText, snapPath: u.snapPath });
          judgeKeep();
        }
        // A created file the rollback CANNOT remove LINGERS in the store = a mixed
        // state, exactly like a failed snapshot restore — count it (EPERM/EBUSY: AV
        // or cloud-sync holding a no-FILE_SHARE_DELETE handle, the win32 hazard) so
        // the status below is honestly rollback-failed, never a clean
        // rolledBack:true over a lingering file. force:true never throws on a
        // missing target, so a throw here means a real removal failure. A metadata read (lstat)
        // counts it unless that read answers ENOENT, by err.code; existsSync never decides it.
        //
        // U7: the companion per-action `<phys>.coalwash-tmp` sweep is GONE, not
        // forgotten. Two reasons, and the second is the one that matters: (1) the
        // temp name is now unpredictable, so a name-derived sweep at a distance
        // cannot find it — writeDurable reaps its own temp in its own catch, at the
        // site that created it, which reaches every in-process failure the old
        // sweep reached; (2) a stranded scratch sibling was never the class the two
        // counters above exist for — those count a mixed STATE of the user's data
        // (a restore that failed, a plan-created file still present). A leftover
        // temp is cosmetic litter beside an UNTOUCHED target, and a process crash
        // skipped the old sweep just as completely.
        if (createdPaths.length) fence(`removing the created file(s) (the rollback after: ${cause})`, midway());
        // ORDER 1196, CW-157 commit 2: a created file is removed only where it still holds exactly what this run wrote there (its create
        // step's post, the same replay judge as a rewritten target). It has no snapshot, so a left entry carries snapshot: null. A file a
        // save or an unreadable read stopped the judge on is left as it is, named, and counted; the journal is kept by the lines below.
        for (const u of createdUndos) {
          if (keep.has(u.key)) continue; // ORDER 1208: kept above, named and counted
          try { fs.rmSync(u.key, { force: true }); } catch { let gone = false; try { fs.lstatSync(u.key); } catch (e) { gone = !!e && e.code === 'ENOENT'; } if (!gone) failed++; } // F-1106-1: counted unless lstat says ENOENT
        }
        // ORDER 1224, CW-157 (sections 2 and 3): COUNTED naming. Each carried copy the rollback counted, less the copies the targets it touched
        // receive now, is NAMED with its snapshot path and line, and counted as failed. A carrier whose snapshot cannot be read is not named
        // line by line: the keep-all above holds it, and the journal stays kept.
        // ORDER 1232, F-1228-1: named on every path. A target whose snapshot cannot be read is named as unreadable, and its receipt is not
        // counted (the naming over-names a line it might hold, the safe direction; keep-all holds the journal either way).
        for (const k of detail.unreadable) { const e = leftFiles.find((f) => f.path === k); if (e && !/snapshot cannot be read/.test(e.reason)) e.reason += '; its snapshot cannot be read, so the lines it took out are unknown'; }
        {
          const finalText = (p) => { const b = repoReadOutcome(p, null, MAX_DOC_BYTES).buf; return b ? b.toString('utf8') : null; };
          const snapOf = new Map([...seeds, ...allUndos].filter((t) => t.snapText !== null).map((t) => [t.key, t.snapText]));
          const received = new Map();
          for (const [key, snap] of snapOf) {
            const fin = finalText(key);
            if (fin === null) continue; // a target that cannot be read receives nothing
            for (const [l, n] of receivedCopies(fin, snap)) received.set(l, (received.get(l) || 0) + n);
          }
          const remaining = new Map();
          for (const [l, n] of detail.carried) remaining.set(l, Math.max(0, n - (received.get(l) || 0)));
          for (const c of detail.carriers) {
            if (c.snapText === null || !c.snapPath) continue;
            const need = carriedCopies(c.snapText, c.postText);
            String(c.snapText).split(/\r?\n/).forEach((raw, idx) => {
              const line = carriedLineText(raw);
              if (line.trim() === '' || !(need.get(line) > 0) || !(remaining.get(line) > 0)) return;
              need.set(line, need.get(line) - 1);
              remaining.set(line, remaining.get(line) - 1);
              snapshotOnly.push({ path: c.key, snapshot: c.snapPath, line: idx + 1, text: line });
              failed++;
            });
          }
        }
        // A PARTIAL rollback must NOT be marked terminal-clean, or a cold-start
        // recoverDangling would clear the journal over a mixed on-disk state.
        journal.status = failed ? 'rollback-failed' : 'rolled-back';
        if (failed) for (const s of journal.steps) noteKeptState(s, s.path); // T-36B-L1: this journal is kept
        if (snapshotOnly.length) journal.snapshotOnly = snapshotOnly; // ORDER 1225 item 2: the kept journal names the lines only its snapshot holds
        if (unreadableCarriers.length) journal.unreadableCarriers = unreadableCarriers; // ORDER 1234, F-1233-2: the replay names them too
        fence(`the rollback's journal record (the rollback after: ${cause})`, `the rollback had tried every restore from ${snapDir} and every removal of a created file (${failed} failed), and its own journal record was not written; the journal on disk still says the run was applying unless another run has since written its own over it`);
        try { writeJournal(journal); } catch (e) {
          journalUnrecorded = `the rollback's journal record could not be written to ${journalPath} (${(e && e.code) || (e && e.message)}): the journal on disk still says the run was applying, so the next recoverDangling runs this rollback again from ${snapDir}, over the targets unchanged since the journal was kept (a changed target stops that replay and is named)`;
        }
        return failed;
      };

      try {
        for (const step of journal.steps) {
          const a = ordered[step.i];
          // ---- external-writer guard (ports the WHS KB946676 stale-commit /
          // dedup-co-writer class + the owner's live cloud-sync hazard):
          // re-read the target immediately before mutating it; bytes no longer
          // matching the plan's recorded baseline = a foreign writer
          // interleaved -> abort the whole txn (the rollback below restores
          // the snapshot, so nothing of this plan is left half-applied). A
          // target that can no longer be read counts as foreign interference.
          if (a.type === 'rewrite' || a.type === 'delete') {
            // CWK-137 RESIDUAL_REREAD: bounded + kind-gated like the staging read (MAX_DOC_BYTES, the bound that read already
            // admitted this target under); a target that grew past it, or is no longer a regular file, is foreign interference:
            // the same verdict as an unreadable one. The bound is deliberately NOT baseline-length + 1: that would make the size
            // check a second refusal path beside the compare, and GATE-LIVENESS 7's compare-neutralized mutant would stop
            // neutralizing the guard for any foreign content longer than the baseline.
            const cur = repoReadOutcome(a.phys, null, MAX_DOC_BYTES).buf || null;
            if (!cur || Buffer.compare(cur, a.baseBuf) !== 0) {
              throw new Error(`external writer detected: ${a.phys} changed after the plan was gated — aborting the transaction`);
            }
          } else if (!provablyAbsent(a.phys)) {
            // create target appeared mid-txn (or cannot be proven absent, T-36W-F1): same foreign-writer class.
            throw new Error(`external writer detected: create target ${a.phys} appeared mid-transaction`);
          }
          // ORDER 1192: a step in flight counts as this run's, as the rollback judges it. ORDER 1208 (F-49W-4): only once the guard has let
          // it through. A step the guard refused was never written, so the rollback does not touch it and keeps nothing for it.
          attemptedSteps.add(step.i);
          const stepLabel = `step ${step.i + 1} of ${journal.steps.length} (${a.type} ${a.phys})`;
          fence(stepLabel); // after the external-writer guard's read, immediately before the write it guards
          if (a.type === 'rewrite' || a.type === 'create') {
            writeDurable(a.phys, a.content, fileModeOr600(a.phys)); // 29n F470-f: the rewritten file keeps its own mode (0600 if unreadable). U7: temp is O_EXCL + unpredictable; the destination is never opened for write
            if (a.type === 'create') createdPaths.push(a.phys);
            // verify: what landed is byte-for-byte what the plan said (blueprint step 3 "verify")
            // CWK-137 RESIDUAL_REREAD: bounded by what was just written, +1 byte so growth is seen as a mismatch, not read whole.
            const wrote = Buffer.from(a.content, 'utf8');
            const back = repoReadOutcome(a.phys, null, wrote.length + 1).buf;
            if (!back || Buffer.compare(back, wrote) !== 0) {
              throw new Error(`post-write verify mismatch: ${a.phys}`);
            }
          } else {
            fs.rmSync(a.phys); // deletes run LAST by construction (ordering above)
            fsyncDirBestEffort(path.dirname(a.phys));
          }
          step.status = 'done';
          landedSteps.add(step.i); // ORDER 1222 (section 4): recorded only after the write returned
          fence(`the journal record of ${stepLabel}`);
          writeJournal(journal);
        }
        fence('the commit record'); // the run's last step: until its record stands, the run is rolled back like any failed step
        journal.status = 'committed';
        try { writeJournal(journal); } catch (e) {
          // the journal on disk decides, as it does for the recovery. This run's whole record stands there: the run is done. The one before
          // it stands: rolled back below. Neither can be told: nothing is undone, and the answer names the snapshot.
          const at = repoReadOutcome(journalPath, txDir, MAX_DOC_BYTES).buf;
          if (!at || !at.equals(Buffer.from(JSON.stringify(journal, null, 2), 'utf8'))) {
            if (readTxJournal(txDir).kind === 'dangling') throw e;
            fence('its answer that it cannot tell whether it finished'); // a lock taken over meanwhile is a robbed run, not this answer
            return { ok: false, unsettled: true, snapshotDir: snapDir, error: `apply: this run cannot tell whether it finished (${e.message}): its journal ${journalPath} does not say. Nothing was undone: every file is as this run wrote it, and the snapshot ${snapDir} holds every original. The next recoverDangling goes by what the journal then says, and leaves a journal it cannot read for you to look at.` };
          }
        }
        committed = true;
      } catch (e) {
        if (e && e.robbed) throw e; // a robbed run never rolls back (the fence's comment says why)
        const failed = rollback(e.message);
        // ORDER 1192: the files the rollback left as they are, named with their snapshot; a result that names any is never rolledBack: true.
        const leftNote = leftFiles.length ? ` Left as they are, each with its snapshot: ${leftFiles.map((f) => `${JSON.stringify(f.path)} (${f.reason}; snapshot ${JSON.stringify(f.snapshot)})`).join('; ')}.` : '';
        const res = failed ? { ok: false, rolledBack: 'partial', restoreFailures: failed, ...(leftFiles.length ? { leftFiles } : {}), ...(snapshotOnly.length ? { snapshotOnly } : {}), error: `apply failed AND rollback left ${failed} item(s) in a mixed state (an original that could not be restored, a created file that could not be removed, or a stranded tmp) — memory may be mixed; snapshot kept at ${snapDir}: ${e.message}${leftNote}${snapshotOnlyNote(snapshotOnly)}${unreadableCarrierNote(unreadableCarriers)}` }
          : { ok: false, rolledBack: true, error: `apply failed at a step — snapshot restored: ${e.message}` };
        return journalUnrecorded ? { ...res, journalUnrecorded, error: withSentence(res.error, journalUnrecorded) } : res;
      }

      fence('removing the committed journal', `every step landed and the commit record was written; the committed journal stays on disk unless another run has since written its own over it (the next recoverDangling clears a committed one), and the post-commit housekeeping (old-snapshot retention, the bin recovery copies, the Full-clean record) was skipped; the snapshot ${snapDir} still holds every original`);
      try { fs.rmSync(journalPath, { force: true }); } catch {}
      fence('the post-commit snapshot retention');
      sweepSnapshots(txDir, opts.keepSnapshots == null ? KEEP_SNAPSHOTS : opts.keepSnapshots);

      // ---- bin population (0h "BIN POPULATION WIRING") — AFTER the commit,
      // so only cuts that actually LANDED are recorded (a rolled-back run cut
      // nothing; the catch above returns before reaching here). Only a plan of the
      // paid pass reaches this line, so every row goes to the wizard bin (store.old).
      // Content = the gated baseline (baseBuf — what the plan was derived
      // from AND byte-verified on disk at mutation time by the external-
      // writer guard): a delete banks the whole file, a rewrite banks its
      // removed lines (nothing removed = nothing banked). A bin-stash failure
      // never un-commits the run (the mutation above already landed) — but it
      // must never be SILENT either (F1, inspect findings-back on 7d57d4c):
      // recordBinItem's own retry can still exhaust (heavy contention, or a
      // lock genuinely still held) and return null, and this loop used to
      // discard that return outright — the cut would land on disk with NO
      // recovery copy and NO report line, indistinguishable from a clean run.
      const binRows = []; // { path, id }: the receipt says which row holds what went
      // CWK-081 H1 — how many actions actually REMOVED content. This loop
      // already derives that per action for the bin (`cut`); counting it costs
      // one integer and is the evidence the Full-clean record needs below.
      let removedCount = 0;
      // CWK-081 (b): the FILES those removals landed on — a Set, because one file
      // can carry several actions and the record is about coverage, not volume.
      const removedFrom = new Set();
      fence('the bin recovery copies'); // once for the loop: each recordBinItem holds its own bin lock (fire 107)
      for (const a of actionable) {
        if (a.type === 'create') continue; // an addition cut nothing
        // A DELETE banks the BUFFER, never a decode of it (G3-3). `baseBuf` is
        // byte-equal to the file on disk BY CONSTRUCTION — the external-writer
        // guard above aborts the whole transaction unless Buffer.compare(cur,
        // baseBuf) === 0 — so this is the original bytes, and a .toString('utf8')
        // here silently replaced every non-UTF-8 byte with U+FFFD in the only
        // copy the user can recover. A REWRITE banks its removed LINES, which
        // are text this codebase derived by diffing text; a string is the honest
        // type there and recordBinItem encodes it once, at the boundary.
        const went = a.type === 'delete' ? null : removedLines(a.baseBuf.toString('utf8'), a.content);
        const cut = went ? went.text : a.baseBuf;
        if (!cut.length) continue;
        if (!went || went.text.trim()) { // blank lines alone are not the content a Full-tier pass is recorded for
          removedCount++; // CWK-081 H1: this action removed something
          removedFrom.add(a.phys); // CWK-081 (b): and THIS is the file it removed it from
        }
        const binId = recordBinItem(projectRoot, STORE_OLD_NAME, { content: cut, original: a.phys, origin: 'wizard-cut', lines: went ? went.at : null, now, trackedChecked: true, onLockLeft: (n) => binLockNotes.push(n) }); // the folder was checked once above (fire 59) · 29k F452-B
        if (binId !== null) binRows.push({ path: a.phys, id: binId });
        if (binId === null) {
          flagged.push({
            path: a.phys,
            reason: 'bin-stash failed (the file mutation already succeeded — only the RECOVERY COPY is missing): recordBinItem could not record it (its per-bin lock was busy, or the catch-all .gitignore of the bin, the bin folder, or the item or index write failed), so this cut has no entry in the bin and cannot be pulled back via CoalWash\'s restore command',
          });
        }
      }

      // ---- wikilink-orphan advisory (post-commit, advisory ONLY — see the
      // helper block above). Fail-silent: an advisory failure never
      // un-commits the run; the fields just stay empty.
      let deadLinks = [];
      try { deadLinks = deadLinkScan(actionable, physRoots, txDir); } catch { /* advisory only */ }

      // CWK-081 (1) — record the GATE-PASSED FULL CLEAN. The conductor's
      // FULL(capacity) branch reads it: before it exists, the store's muscle is
      // UNMEASURED and the advisory that asserts otherwise is ineligible.
      //
      // ⚠️ THE PREDICATE IS "SOMETHING WAS REMOVED", NOT "ok:true" — INSPECT H1,
      // and the first version of this block got the equivalence WRONG. It argued
      // that an `ok:true` return on a wizard-cut plan IS a gate-passed Full-tier
      // transaction, because the fidelity block refuses every unapproved drop.
      // That proves the gate did not REFUSE. It never proved anything was
      // ADJUDICATED: the fidelity loop skips every non-rewrite
      // (`if (a.type !== 'rewrite') continue`), and a rewrite that drops nothing
      // BECAUSE IT CHANGES NOTHING passes it vacuously. MEASURED through this
      // very function: a PURE-CREATE plan, a NO-OP rewrite and an APPEND-ONLY
      // rewrite all returned ok:true and all stamped the record — three ordinary
      // shapes an honest wizard emits, none of them forgery. The advisory then
      // TOLD the user "the semantic pass that judges the rest RAN and kept this
      // content", which is the assertion-without-measurement that change (1)
      // exists to remove, restored through its own eligibility fact. That
      // sentence is gone as of round-2 F1 — see the COVERAGE residue below.
      //
      // So the record keys on `removedCount` — at least one action whose
      // baseline carried content the result does not. A semantic pass that
      // judged text and acted on it removes something by construction; a
      // transaction that removed nothing has adjudicated nothing this function
      // can see.
      //
      // RESIDUE, named rather than implied away: a Full pass that genuinely
      // judged every file and decided to KEEP all of it removes nothing, so it
      // does not stamp, and the next FULL(capacity) crossing renders the ASK
      // instead of the advisory. That is the SAFE direction and the honest one —
      // this function cannot distinguish "judged and kept everything" from
      // "never judged", so it declines to assert the stronger of the two. A
      // delete of an already-empty file counts as nothing removed for the same
      // reason (`cut.length` is 0), same direction.
      //
      // RESIDUE, COVERAGE — INSPECT round-2 F1, and it is the one this list did
      // NOT name until it was found. `removedCount` counts ACTIONS, never files
      // judged: a plan that rewrites one file of three and removes one line from
      // it stamps, while the other two were judged by nothing (INSPECT's cell C1,
      // 777 on both engines). This function is handed a PLAN and can never see
      // whether a PASS covered the store, so the fix landed on the CLAIM instead
      // — the advisory now says a pass ran and removed something under the gate,
      // and states outright that it establishes nothing about files that pass
      // never touched. The predicate is unchanged, deliberately: widening it
      // toward coverage needs an adjudication receipt from the wizard layer that
      // does not exist, and a wider predicate over-claims on a consent-adjacent
      // surface where under-claiming is the safe direction.
      //
      // COVERAGE, residue (b), NOW RECORDED RATHER THAN ONLY DISCLAIMED. This
      // function cannot see whether a PASS covered the store — but it can see,
      // exactly, which files it REMOVED CONTENT FROM, and that is a fact rather
      // than an inference. `removedFrom` carries them to the record, the advisory
      // names them, and a file absent from that list is visibly outside the claim
      // instead of silently inside it. The predicate is deliberately UNCHANGED —
      // scoping the claim is not the same as gating on coverage, and gating would
      // need the discovered store, which is not among this function's inputs.
      //
      // A4 — STILL OPEN, AND NOW MEASURED RATHER THAN ASSERTED. `plan.origin` is
      // untrusted plan data (the trust-anchor comment above), so a forged origin
      // on a plan that DOES remove something still stamps.
      //
      // THE CENSUS, AND ITS BOUND (INSPECT F-C1). CWK-081 round 3 wrote that it
      // "enumerated EVERY input this function receives" and listed EIGHT. The
      // CONCLUSION was right; the coverage CLAIM was not. INSPECT re-derived the
      // set from this function's own body, found the list short, adjudicated every
      // missing channel, and each failed the same two-part test — so the verdict
      // below rests on the whole set, never on the eight. Re-derived again here,
      // independently, and it corrects INSPECT's figure by one (below).
      //
      //   RECEIVED FROM THE PLAN (method.md's documented shape + approvedDrops) — 6:
      //     origin · sessionId · roots · actions · approvedDrops   READ by this code
      //     projectRoot                                            RECEIVED AND NEVER READ
      //   RECEIVED FROM THE CALLER (opts) — 9, all read (29h F415-1 added platform: it narrows the trusted outer gate to the project root; whole only refuses more):
      //     cwd · home · isPlaceholder · keepSnapshots · now · platform · projectRoot · txDir · whole
      //   AMBIENT — 3:  Date.now() · os.homedir() · process.cwd()
      //
      // THE ONE-FIELD CORRECTION IS LOAD-BEARING, not bookkeeping. INSPECT first
      // counted 13 and the code read 12; the gap was `plan.projectRoot`, named in
      // this function ONLY inside comments. 29h F415-1 then added opts.platform: on
      // the AG route it narrows the trusted outer gate to the project root and moves
      // the anchor to the .git root (findAgProjectRoot). The derived-anchor home-swallow
      // guard holds on the moved anchor (INSPECT 432 H1). The count is 15 CODE-READ
      // named inputs (6 plan + 9 opts, all read; plan.fullPass only keeps a run from
      // being recorded as a Full pass) plus plan.projectRoot, named and never
      // read: the trust anchor above derives the root from `opts.projectRoot ||
      // projectRootFor(...)`, and plan.projectRoot never reaches it.
      // It is still an INPUT (a forger puts it in PLAN.json), so it belongs in the
      // census; it simply cannot close A4 for a STRONGER reason than the others:
      // not merely "the forger types it" but "nothing here ever reads it".
      //
      // ⚠ THE LIST IS COMPLETE AS OF THIS SIGNATURE AND NOWHERE ELSE — a measurement
      // of ONE revision, never a standing property. That used to be all this note
      // could say; `apply.test.mjs` now PINS the code-read census, so a new input
      // reddens a cell instead of entering a function whose note claims
      // exhaustiveness. Re-derive rather than trust, and mind the two traps this
      // note's own instrument fell into, in order:
      //   (1) READ BOTH SPELLINGS. `roots` and `actions` arrive by DESTRUCTURING
      //       (`const { roots, actions } = plan`), so a `plan.` grep alone returns
      //       three where the code reads five.
      //   (2) STRIP COMMENTS FIRST. This very paragraph names plan fields in prose;
      //       an extractor over the raw body counts them and reports the code
      //       reading what only a comment mentions. That is how the 13 arose.
      //   (3) THIS FUNCTION'S BODY ONLY. Grepping the file sweeps sibling
      //       functions' `opts` and produces a census as wrong as the one it checks.
      //
      // THE VERDICT, unchanged, resting on all seventeen received channels: NONE is
      // both outside the forger's control AND able to distinguish a genuine wizard
      // pass. Every plan field is payload the forger types. Every opts field comes
      // from the CALLER, and on the file-driven path (method.md:
      // `applyPlan(JSON.parse(PLAN.json))`) the caller IS the agent that wrote the
      // plan — isPlaceholder/keepSnapshots/txDir are hermetic-test seams that path
      // never passes at all. The ambient three are the agent's own clock, home and
      // working directory. The single caller that cannot forge is retier.mjs, which
      // passes the literal in code and never reads it from a file.
      //
      // SO IT IS UNCLOSEABLE AT THIS CALL SITE, not merely unclosed: closing it
      // needs a trusted channel that does not exist, and no threshold on "how much
      // removal counts as a semantic pass" is derivable from anything visible here
      // — an arbitrary number would be a fix's costume, which this room has paid
      // for before. Blast stays bounded to WHICH ADVISORY TEXT one FULL crossing
      // renders — never a delete, never a spend. NOTE, because it is the tempting
      // wrong read: the file list below does NOT narrow this. A forger who can set
      // `origin` can also fabricate the removals the list is built from, so the
      // list strengthens the HONEST case (coverage) and not the dishonest one.
      // Pinned by its own test so a future change cannot make it merely LOOK closed.
      //
      // Post-commit and fail-silent by construction (same discipline as the
      // advisory above): a state-write failure must never un-commit a run that
      // already succeeded — it only costs the next crossing one ask.
      if (removedCount > 0) {
        fence('the Full-clean record');
        if (plan.fullPass !== false) try { markFullClean(home, projectRoot, now, plan.sessionId, [...removedFrom]); } catch { /* never un-commits */ }
      }

      return { ok: true, applied: actionable.length, snapshotDir: snapDir, flagged, deadLinks, deadLinkLine: deadLinkLine(deadLinks), binConflicts, binMismatches, singleLines: lineLoss.single, binRows };
    })(); } finally {
      leftLocks = [[txLockPath, lockLeftNote(txLockPath, lock.release(), LOCK_STALE_MS)], ...(globalLock ? [[globalLockPath(home), lockLeftNote(globalLockPath(home), globalLock.release(), LOCK_STALE_MS)]] : []), ...binLockNotes.map((note) => [path.join(projectRoot, '.claude', 'coalwash'), note])].filter(([, note]) => note); // 29k F452-B: a bin-lock note is named by the bin folder that holds the lock; its own text names the lock file
      lockLeft = leftLocks.map(([, note]) => note).join(' ') || null;
    }
    if (!lockLeft) return out;
    // a lock that could not be released is named on the result: a later run defers on it (fire 122)
    return out.ok
      ? { ...out, lockLeft, flagged: [...(out.flagged || []), ...leftLocks.map(([p, note]) => ({ path: p, reason: note }))] }
      : { ...out, lockLeft, error: withSentence(out.error, lockLeft) };
  } catch (e) {
    if (e && e.robbed) return { ok: false, robbed: e.robbed, committed: e.committed, lockLost: e.lockLost, ...(lockLeft ? { lockLeft } : {}), error: lockLeft ? withSentence(e.message, lockLeft) : e.message };
    // fire 123: an unexpected error inside the transaction names a lock the release had to leave, like every other result
    return { ok: false, ...(lockLeft ? { lockLeft } : {}), error: lockLeft ? withSentence(`apply: ${e.message}`, lockLeft) : `apply: ${e.message}` };
  }
}

// Snapshot restorability verify (the GitLab all-backups-dead port): read each
// copy back and byte-compare it against a FRESH read of its source. Compares
// against disk-now (not the staged baseline) so this isolates COPY corruption;
// a foreign write is the external-writer guard's job and gets ITS label.
// Returns [] when every copy restores faithfully, else the failures.
export function verifySnapshot(snapDir, manifest) {
  const bad = [];
  const txDir = path.dirname(snapDir); // snap-<n> sits directly in the tx dir its caller derived through ownSandboxDir
  for (const m of manifest) {
    try {
      // CWK-137 RESIDUAL_REREAD: both sides through the bounded, kind-gated read. Over the bound is UNVERIFIABLE by name (the
      // staging read never admits such a target, so this is only reachable if one grew since), never read whole.
      // E2-4: the copy is contained to the tx dir ITSELF; the source keeps root null (the run's own a.phys, a checked realpath).
      const snap = repoReadOutcome(path.join(snapDir, m.snap), txDir, MAX_DOC_BYTES);
      const src = repoReadOutcome(m.original, null, MAX_DOC_BYTES);
      if (!snap.buf || !src.buf) {
        bad.push(`${m.original} (unverifiable: ${!snap.buf ? `copy ${snap.why || 'unreadable'}` : `source ${src.why || 'unreadable'}`})`);
        continue;
      }
      if (Buffer.compare(snap.buf, src.buf) !== 0) bad.push(`${m.original} (copy does not match source)`);
    } catch (e) {
      bad.push(`${m.original} (unverifiable: ${e.message})`);
    }
  }
  return bad;
}

// Keep the newest `keep` snapshot dirs, remove older ones (zero-garbage without
// discarding the recent backup). Retention NEVER reaps the snapshot a
// dangling/incomplete txn still references — recovery owns it (the ReFS
// thin-pool port's one hard rule). Fail direction: an unreadable or
// newer-schema journal freezes the whole sweep — keeping too much is safe,
// deleting a needed restore source is not.
// THE ONE READ OF THE TRANSACTION JOURNAL (T-36H-G1). applyPlan's preflight gate and sweepSnapshots both use it; nothing else reads it here.
// kind: 'absent' (no journal) · 'terminal' (committed or rolled-back) · 'dangling' (any other status: a kept, applying or pending journal,
// whose snapshot is still the only record of the originals) · 'unreadable' (a link, a special file, over the bound, not JSON, or a newer
// schema: what it references cannot be known).
function readTxJournal(txDir) {
  // CWK-137: the journal lives in the directory a cloned repo can commit, so it is read bounded + kind-gated. Absent means no journal;
  // ANY other refusal is "cannot know". E2-4: contained to txDir ITSELF.
  const jo = repoReadOutcome(path.join(txDir, JOURNAL_NAME), txDir, MAX_DOC_BYTES);
  if (jo.why && jo.why !== 'absent') return { kind: 'unreadable', why: jo.why };
  if (!jo.buf) return { kind: 'absent' };
  let j = null;
  try { j = JSON.parse(jo.buf.toString('utf8')); } catch { return { kind: 'unreadable', why: 'not JSON' }; }
  const bad = journalSchemaProblem(j); // ORDER 1251, R4: every reader of the journal asks the one question
  if (bad) return { kind: 'unreadable', why: bad };
  if (j.status === 'committed' || j.status === 'rolled-back') return { kind: 'terminal', status: j.status };
  return { kind: 'dangling', status: String(j.status), snapDir: String(j.snapDir || ''), snapshotOnly: j.snapshotOnly, carriedRecord: j.carriedRecord, carriedRecordCuts: j.carriedRecordCuts, steps: j.steps };
}
// A look only: true where the journal of a run that did not finish stands (or one that cannot be read). It writes nothing.
export function cutOffRun(projectRoot) {
  const { kind } = readTxJournal(path.join(projectRoot, '.claude', 'coalwash'));
  return kind === 'dangling' || kind === 'unreadable';
}
export function sweepSnapshots(txDir, keep = KEEP_SNAPSHOTS, known = null) {
  try {
    const t = known || readTxJournal(txDir); // the preflight passes the read its gate already made (T-36H-G1)
    if (t.kind === 'unreadable') return; // cannot know what it references -> sweep nothing
    const protect = t.kind === 'dangling' ? path.basename(t.snapDir) : null;
    const snaps = fs.readdirSync(txDir)
      .filter((n) => /^snap-\d+$/.test(n) && n !== protect)
      .sort((a, b) => Number(b.slice(5)) - Number(a.slice(5)));
    for (const old of snaps.slice(Math.max(0, keep))) {
      fs.rmSync(path.join(txDir, old), { recursive: true, force: true });
    }
  } catch { /* sweep is housekeeping — never fatal */ }
}

// Cold-start recovery (CoalHearth's SessionStart — or the next CW run — calls
// this): a dangling 'applying' journal with a complete snapshot rolls back
// wholesale; without the snap marker the run is damaged (first mutation
// happens only after the marker exists); a journal with no snap marker is a damaged record and is refused (the marker is written before the journal), unless its list of steps is empty: then it is just cleared.
// Returns { recovered, ... } with FIVE values, not four. 'partial' was missing
// from this list while the body returned it, and it is the one a caller must
// branch on — it is the only outcome that leaves the store in a MIXED state:
//   'rolled-back'  — the snapshot was replayed in full; nothing left to do.
//   'partial'      — some restore or created-file removal FAILED or some target was REFUSED (out-of-root
//                    OR pinned — the pin promise binds this door too, N3). The
//                    journal and snapshot are KEPT for a human; the run is NOT
//                    clean. Carries { restored, restoreFailures, refusedOutOfRoot,
//                    refusedPinned, error }. The journal is rewritten with what
//                    each target holds now (T-36B-L1; `unrecorded` if it cannot be).
//   'no-mutation'  — no completion marker and an empty list of steps: nothing was changed. Any other journal with no marker is refused (error), never this.
//   'cleaned'      — a terminal journal (committed/rolled-back) was just removed.
//   'none'         — nothing done. WITH an `error` field this is a REFUSAL (the
//                    anchor gate, an unreadable/schema-newer journal, an out-of-tx
//                    snapDir, no verifiable roots, a journal or snapshot git TRACKS, or
//                    a git query that could not finish in a repository — R14 D3, counted
//                    as `refusedTracked`), or a target that changed since the
//                    journal was kept (T-36B-L1, listed in `refusedChanged`; nothing
//                    is restored or removed); WITHOUT one it means there was
//                    no journal at all. A caller that treats those two alike is
//                    the gaugeLine defect (see cli.mjs).
// `restored` accompanies 'rolled-back' and 'partial'.
// 29k F452-R: the lock this call takes is released HERE, after the body returns, so its release result rides on the return as
// `lockLeft` (a release that could not remove the lock is named, never dropped). The body records what it holds in `held`.
export function recoverDangling(projectRoot, opts = {}) {
  const held = { lock: null, lockPath: null, binNotes: [] }; // 29j F450-1 · 29k F452-R (the lock) · F452-B (bin-lock notes)
  const staleMs = opts.staleMs ?? LOCK_STALE_MS; // 29k F452-D: the window the lock is judged by, and the deferral names
  let out;
  let leftNote = null;
  try { out = recoverDanglingHeld(projectRoot, opts, held); } finally {
    leftNote = held.lock && held.lock.acquired ? lockLeftNote(held.lockPath, held.lock.release(), staleMs) : null; // 29j F450-1: released on every path
  }
  const notes = [...held.binNotes, ...(leftNote ? [leftNote] : [])];
  if (!notes.length) return out;
  const lockLeft = notes.join(' ');
  return out.error ? { ...out, lockLeft, error: withSentence(out.error, lockLeft) } : { ...out, lockLeft };
}
function recoverDanglingHeld(projectRoot, opts, held) {
  try {
    const home = opts.home || os.homedir();
    // ONE clock reading for the whole recovery, exactly as applyPlan takes one
    // for the whole transaction. `at` is the EVENT IDENTITY the retention
    // thinner groups on (201dae9), so a recovery that undoes N creates must
    // bank them under ONE stamp or it manufactures N single-item events out of
    // one transaction — and past the 48h floor last-per-day then keeps one and
    // destroys the other N-1 pieces of the same undo material. Measured before
    // the fix: 8 creates banked 8 stamps spread over 32 ms.
    const now = opts.now || Date.now();
    // THE ANCHOR GATE, ABOVE THE FIRST FILESYSTEM TOUCH. This function restores
    // and deletes; the anchor decides what it is allowed to reach, exactly as it
    // does in applyPlan, and until this call existed it decided NOTHING here. The
    // gate is the same primitive both doors run (trustedRootsForAnchor), never a
    // copy — see its comment for why a paste was the wrong fix. No trustedAnchor:
    // the caller derived this root from cwd (cli.mjs recover), so it takes the
    // fail-closed reading of both legs.
    // 29i F435-1: the platform narrows the trusted outer gate exactly as it does for applyPlan (the AG route trusts the project root only).
    const anchorGate = trustedRootsForAnchor(projectRoot, home, { platform: opts.platform });
    if (!anchorGate.ok) return { recovered: 'none', error: anchorGate.error };
    const trustedRoots = anchorGate.roots; // named here so the AG pre-checks below and the copy/create loops read the same trusted gate
    const txDir = opts.txDir || ownSandboxDir(projectRoot, '.claude', 'coalwash'); // CWK-137, as in applyPlan
    const journalPath = path.join(txDir, JOURNAL_NAME);
    if (!fs.existsSync(journalPath)) return { recovered: 'none' };
    // 29j F450-1 (ruling 1): the SAME project transaction lock applyPlan holds, taken before the journal is read or acted on. A live owner
    // defers, named, touching nothing (it never waits: a gauge is a hook-side read). A stale lock is taken over by acquireLock's own rule,
    // which is the crash case recovery exists for. selfIgnore is off: the journal's folder already exists, so the only new write is the lock.
    const staleMs = opts.staleMs ?? LOCK_STALE_MS; // 29k F452-D: the window the lock is judged by, and the deferral names
    const txLock = acquireLock(path.join(txDir, LOCK_NAME), { now, selfIgnore: false, staleMs });
    held.lock = txLock;
    held.lockPath = path.join(txDir, LOCK_NAME);
    // 29j fire 453 (F452-1): the deferral names the remedy in plain words. acquireLock's shared reason is unchanged (applyPlan keeps its own text).
    // 29k F452-D: the wait is the lock's own window, never a typed number.
    if (!txLock.acquired) return { recovered: 'none', deferred: true, error: `${txLock.reason} — nothing touched. If no CoalWash run is active, an interrupted run left this lock: recovery runs once the lock is stale (about ${staleWait(staleMs)}), or remove the lock file by hand (${path.join(txDir, LOCK_NAME)}).` };
    let journal;
    // CWK-137: bounded. E2-4: contained to txDir ITSELF, and a refused read is unreadable (`?? ''` makes JSON.parse throw;
    // JSON.parse(null) would have answered null and slipped past this catch).
    // 29k N2: a journal that existed at the check above and is gone now was removed by a live run while this call waited for the lock.
    // Nothing is left to recover, and it is not "unreadable". A refused or unreadable journal still exists, so it keeps the path below.
    const journalText = readRepoFileBounded(journalPath, txDir, MAX_DOC_BYTES);
    if (journalText === null && !fs.existsSync(journalPath)) return { recovered: 'none' };
    try { journal = JSON.parse(journalText ?? ''); } catch {
      // an unreadable journal with NO readable snapDir cannot be replayed —
      // fail-closed: leave it for a human (never guess at memory state).
      return { recovered: 'none', error: 'journal unreadable — left in place for inspection' };
    }
    // a damaged record is refused by the marker branch below, whatever it holds: its shape is read only after this check.
    if (!journal || typeof journal !== 'object') journal = {};
    // Artifact schema-version (ports XP-deletes-Vista-restore-points): a
    // journal from a NEWER CoalWash schema is untouchable to this older code —
    // refuse recovery AND refuse cleanup (we cannot know what either would
    // destroy). Checked BEFORE the terminal-status branch on purpose: an older
    // tool must not even delete a newer tool's "terminal-looking" journal.
    const schemaBad = journalSchemaProblem(journal); // ORDER 1251, R4
    if (schemaBad) {
      return { recovered: 'none', error: `${schemaBad} — left untouched (for a newer version, or a human)` };
    }
    // R14 D3 (interim): a journal or snapshot that git TRACKS came from a repository, never from an interrupted run (see gitTrackedRecoveryInputs).
    // Before the terminal-status branch on purpose: a tracked file is not ours to delete either, and nothing below may touch it.
    const gitCheck = gitTrackedRecoveryInputs(txDir, journalPath, journal.snapDir);
    if (gitCheck.failed) {
      // fail CLOSED: in a repository, a query that could not finish is not "nothing tracked". The reason is a code (ENOBUFS, ETIMEDOUT, exit N), never repo text.
      return { recovered: 'none', refusedTracked: 1, error: `git could not say whether the journal or its snapshot is tracked (${gitCheck.failed}${gitCheck.top ? `, in the repository at ${escapeShownPath(gitCheck.top)}` : ''}) — refusing to replay, failing closed (left for inspection)` };
    }
    if (gitCheck.tracked) {
      return { recovered: 'none', refusedTracked: gitCheck.tracked, error: `the journal or its snapshot is tracked by git (${gitCheck.tracked} tracked path(s) under the transaction directory) — refusing to replay: a real crash journal is never committed and a clone delivers only tracked files, so this one came from a repository, not from an interrupted run (left for inspection)` };
    }
    if (journal.status === 'committed' || journal.status === 'rolled-back') {
      fs.rmSync(journalPath, { force: true });
      return { recovered: 'cleaned' };
    }
    const snapDir = typeof journal.snapDir === 'string' ? journal.snapDir : ''; // a damaged record may name anything
    // PROVENANCE GATE (F1). THE RULE: a containment root must be PROVENANCE-TRUSTED
    // — caller-derived, or a fixed home/project anchor — NEVER data-derived.
    // Canonicalizing a data-derived root does not launder it.
    // `journal.snapDir` comes out of the same attacker-writable file as
    // `journal.roots`, and the source-side check below anchored containment on
    // `physicalOrNull(snapDir)` — the candidate's OWN canonical self, which passes
    // for ANY absolute path the journal names. That is the precise circularity the
    // long comment below warns about for `jroots`, committed a few lines later on
    // the SOURCE axis. Bind snapDir to the CALLER-DERIVED tx dir here.
    // BEFORE the probes, deliberately: `existsSync` on the marker and the manifest
    // read are filesystem probes at an attacker-named absolute path, so leaving
    // them ahead of the binding is an existence oracle even though nothing is
    // written. physicalForCreate (not physicalOrNull) so a snapshot dir that was
    // never created still resolves through its existing ancestor and reaches the
    // no-mutation path below, instead of being refused as merely unresolvable.
    const txPhys = physicalOrNull(txDir);
    const snapPhys = snapDir ? physicalForCreate(snapDir) : null;
    if (snapDir && (!txPhys || !snapPhys || !containedIn(snapPhys, [txPhys]))) {
      return { recovered: 'none', error: 'journal snapDir is outside the transaction directory — refusing to replay (left for inspection)' };
    }
    // 29i F435-1 (ruling 1): on the AG route the WHOLE journal is checked against the AG trusted roots before the first touch. A journal that
    // names a root, or a create path, outside them is left exactly as it is. A half rollback (the project rows restored, the CC rows refused)
    // is worse than either whole, so no row is restored and the Claude Code session that owns the journal recovers it whole.
    if (opts.platform === 'antigravity') {
      const outside = (p) => typeof p !== 'string' || !physicalForCreate(p) || !containedIn(physicalForCreate(p), trustedRoots);
      const declared = Array.isArray(journal.roots) ? journal.roots : [];
      const creates = (Array.isArray(journal.steps) ? journal.steps : []).filter((s) => s && s.type === 'create').map((s) => s.path);
      if (declared.some(outside) || creates.some(outside)) {
        return { recovered: 'none', error: 'the journal reaches outside this platform\'s trusted roots (the Antigravity project root); left for a Claude Code session to recover' };
      }
    }
    const marker = snapPhys && fs.existsSync(path.join(snapPhys, SNAP_MARKER));
    if (!marker) {
      // The journal is written after the marker, so a journal that names steps and has no marker is a damaged record, not a run
      // that changed nothing: it is kept, and the message says what stands and what to do by hand.
      if (!Array.isArray(journal.steps) || journal.steps.length) {
        const where = typeof snapDir !== 'string' || !snapDir
          ? `the journal names no snapshot folder; look at the snap- folders beside it in ${JSON.stringify(txDir)}, the newest first`
          : (snapPhys && fs.existsSync(snapPhys))
            ? `the snapshot folder is at ${JSON.stringify(snapDir)}`
            : `the snapshot folder named there is not there; look at the other snap- folders beside the journal in ${JSON.stringify(txDir)}, the newest first: they hold copies from other runs, which can be older than what a file last held`;
        return { recovered: 'none', error: `the record of an interrupted run is damaged and cannot be replayed. Nothing was restored or removed. The journal is at ${JSON.stringify(journalPath)}; ${where}. New runs are refused while the journal stands. To recover by hand, compare each file with its copy (manifest.json in the snapshot folder names each copy), and when the files are right, remove the journal by hand.` };
      }
      // no complete snapshot, and no step named => the first mutation never happened
      fs.rmSync(journalPath, { force: true });
      return { recovered: 'no-mutation' };
    }
    // CONTAINMENT (the journal is UNTRUSTED — a poisoned .claude/coalwash/journal.json
    // shipped inside a repo must not aim a restore/delete at an arbitrary absolute
    // path). A journal without recorded roots (pre-v-this or tampered) can't be
    // validated -> refuse, leave for a human.
    const jroots = Array.isArray(journal.roots) ? journal.roots.map((r) => physicalOrNull(r)).filter(Boolean) : [];
    if (!jroots.length) {
      return { recovered: 'none', error: 'journal has no verifiable roots — refusing to replay (left for inspection)' };
    }
    // The trusted outer gate is `trustedRoots`, declared next to the anchor gate at the top of this
    // function (its comment carries the full rationale). jroots below is the
    // SECONDARY narrowing — ANDed with these on every use, never standing alone,
    // which is the circularity a poisoned journal would otherwise exploit.
    // snapPhys is the tx-dir-BOUND canonical form resolved above — not a fresh
    // canonicalization of the raw journal string. Every read below goes through it,
    // so the manifest is loaded from the bound location, never the raw one.
    // CWK-137: bounded. E2-4: contained to txDir ITSELF; a refused or non-list manifest replays nothing and keeps the journal.
    const manifest = JSON.parse(readRepoFileBounded(path.join(snapPhys, 'manifest.json'), txDir, MAX_DOC_BYTES) ?? 'null');
    if (!Array.isArray(manifest)) return { recovered: 'none', error: 'snapshot manifest unreadable — refusing to replay (left for inspection)' };
    // 29j F442-3 (ruling 3): ONE shape pre-check for BOTH routes. Every row must name a string original and a string snapshot name, or the whole
    // recovery is refused before the first copy. Without it the CC loop restores the earlier valid rows and then throws on this one.
    if (manifest.some((m) => !m || typeof m.original !== 'string' || typeof m.snap !== 'string')) {
      return { recovered: 'none', error: 'a snapshot manifest row is malformed (no string original or snapshot name) — refusing to replay; nothing was restored (left for inspection)' };
    }
    // 29i F435-1: on the AG route every manifest row (a restore target) is checked against the AG trusted roots BEFORE the first copy.
    if (opts.platform === 'antigravity') {
      const rowOutside = (m) => !m || typeof m.original !== 'string' || !physicalForCreate(m.original) || !containedIn(physicalForCreate(m.original), trustedRoots);
      if (manifest.some(rowOutside)) return { recovered: 'none', error: 'the journal reaches outside this platform\'s trusted roots (the Antigravity project root); left for a Claude Code session to recover' };
    }
    // T-36B-L1 (main's ruling 2026-12-04): a replay never writes over a file changed since the journal was kept. Every target this
    // replay may write or remove is judged BEFORE the first write, and one change stops the whole replay. A target may hold what
    // its snapshot holds (for a create: nothing) or its step's `post`; a journal with no `post` (an older version) proves neither.
    // Out-of-root and git-directory targets are not probed here: the loops below refuse them.
    // shortcut: a write landing between this pass and the restores is not seen; judge again per target if that window ever matters.
    const steps = Array.isArray(journal.steps) ? journal.steps : [];
    const stepOf = new Map(steps.filter((s) => s && s.type !== 'create').map((s) => [s.path, s])); // a Map: a journal's rows are repo-controlled
    const targets = manifest.map((m) => ({ file: m.original, snap: path.join(snapPhys, m.snap), step: stepOf.get(m.original) }))
      .concat(steps.filter((s) => s && s.type === 'create' && typeof s.path === 'string').map((s) => ({ file: s.path, snap: null, step: s })));
    const judged = new Map(); // physical target -> its journal step
    const judgedSnap = new Map(); // ORDER 1253, F-1252-2: physical target -> its snapshot text (null: cannot be read; '': a created target)
    const changed = [], reasons = [];
    for (const { file, snap, step } of targets) {
      const lit = path.resolve(file);
      const folder = physicalForCreate(path.dirname(lit));
      const p = folder && path.join(folder, path.basename(lit));
      // ORDER 1251, R1 (#16): a copy that does not resolve but sits where the snapshot's own row puts it is a MISSING copy. It is judged below
      // (it refuses the whole replay), never skipped here: a skipped row left the receiver the rollback had kept to be restored over the
      // last live copy of a moved line. A row whose copy path lies outside the snapshot is still skipped, and refused as out-of-root later.
      // CW-161 (ORDER 1279): a row's copy is judged by its OWN entry (snapshotCopy), whatever it resolves to. Its manifest name must be one
      // plain name in the snapshot folder; an entry at that name that is a link, a hard link or unreadable is refused with its cause.
      const copyName = snap ? path.basename(snap) : null;
      const snapInside = !!snap && path.join(snapPhys, copyName) === path.resolve(snap);
      const copyRes = snap && snapInside ? snapshotCopy(snapPhys, copyName, MAX_DOC_BYTES) : null;
      if (!p || judged.has(p) || (snap && !snapInside) || !containedIn(p, trustedRoots) || !containedIn(p, jroots) || inGitDir(p, trustedRoots)) continue;
      judged.set(p, step);
      const now = replayState(p, snap ? 'rewrite' : 'create');
      const copy = copyRes && copyRes.buf ? copyRes.buf : null;
      judgedSnap.set(p, snap ? (copy ? copy.toString('utf8') : null) : '');
      const before = snap ? copy && digest(copy) : 'absent';
      // ORDER 1251, R1: a snapshot copy that is missing or cannot be read refuses the whole replay whatever the target holds, and the reason names
      // the copy. A target the replay would restore from a copy it cannot read is lost, and so is the receiver beside it.
      const reason = !step || typeof step.post !== 'string' ? 'unverifiable: the journal records no fingerprint for it'
        : snap && !copy ? 'unverifiable: its snapshot copy cannot be read'
        : now === null ? 'unverifiable: it cannot be read'
        : now !== before && now !== step.post ? 'changed since the journal was kept'
        : null;
      // ORDER 1208 (F-49W-5): a created file has no original in the snapshot, so the one way back is to delete it, and the reason says so.
      // ORDER 1232, F-1228-3 (contract section 4): "this run created it" only where the run's own create step landed (the journal records it
      // done). A path another program had already made, whose create the guard refused, was never created by this run, so it gets no such
      // claim. (ORDER 1208's case, a create that landed and was then saved into, keeps the note: the run did create that file.)
      // ORDER 1234, F-1233-3 (section 4, second sentence): a created path whose create did not land is named as one this run may not have created.
      const createdNote = snap ? '' : !step || step.status !== 'done' ? '; this run may not have created it (its create did not land), so the replay does not say it did' : '; this run created it, so it has no original in the snapshot: copy out anything saved in it that you want to keep, then it can be deleted';
      // ORDER 1251, R1: a refusal for a copy that cannot be read names that copy beside the target, outside the reason's own parentheses.
      // CW-161: the copy's cause (a link, a hard link, not a file, read-denied) rides in this note, so the reason's own wording stays as T-36B-L1 pins it.
      const copyCause = copyRes && copyRes.missing ? ` is ${copyRes.missing}` : '';
      const copyNote = snap && !copy && step && typeof step.post === 'string' ? ` (its snapshot copy${copyCause}: ${JSON.stringify(snap)})` : '';
      if (reason) { changed.push(p); reasons.push(`${JSON.stringify(p)} (${reason}${createdNote})${copyNote}`); }
    }
    if (changed.length) {
      // ORDER 1251, R3 (CW-159): every line the journal records as taken out and that no live target holds is named with its snapshot, and the
      // copy-out step comes BEFORE the step that removes the journal (that step is what loses a line held only in a snapshot).
      const named = namedLines(journal.snapshotOnly, recordedLinesInNoLiveFile(journal.carriedRecord, [...judged.keys()].map((p) => ({ path: p, snapText: judgedSnap.has(p) ? judgedSnap.get(p) : '' }))));
      return { recovered: 'none', refusedChanged: changed, error: `refusing to replay: ${reasons.join('; ')}. Nothing was restored or removed; journal + snapshot kept at ${snapDir}.${snapshotOnlyNote(named)}${recordCutNote(journal.carriedRecordCuts)}${unreadableCarrierNote(journal.unreadableCarriers)} To keep the files as they are, remove ${journalPath}. An original can be copied out of the snapshot by hand.` };
    }
    // ORDER 1253, F-1252-3: a test-only seam, read once between the replay's judge and its restores, inert when unset (it lets a cell make a
    // restore fail after the judge passed). Nothing in production sets it.
    if (typeof __testHooks.onReplayJudged === 'function') __testHooks.onReplayJudged({ snapDir });
    let restored = 0, failed = 0, refused = 0, refusedPinned = 0, refusedGit = 0;
    const unrestored = []; // ORDER 1351: each file whose put-back write failed, by path and code, named in the partial answer
    const replayed = new Set(); // CWK-162 B8: each distinct target is replayed once, however many manifest rows name it
    for (const m of manifest) {
      const src = path.join(snapPhys, m.snap);
      // A DELETED FILE IS THE ONLY DAMAGE A DELETE-PHASE CRASH LEAVES — deletes run
      // LAST by construction — and physicalOrNull could not resolve one, because it
      // is GONE: ENOENT -> null -> the target was refused and mis-reported as
      // "out-of-root" while sitting squarely inside the trusted roots. So recovery
      // silently could not undo the one thing it most needed to. Use the DESTINATION
      // twin, which resolves the deepest existing ancestor and reattaches the tail —
      // safe to rely on only now that it fails closed instead of reattaching across
      // an existing-but-unresolvable segment (the TP-2 hole, fixed in this commit).
      // Containment is unchanged: the resolved path must still sit inside BOTH the
      // caller-trusted roots and the journal's own declared roots.
      // the folder is resolved, the last name is not. `lit` is the literal target the restore writes to,
      // so its folder check can refuse a folder that resolves elsewhere. `origPhys` is rebuilt from the resolved folder and drives
      // containment, the pin and the replay key.
      const lit = path.resolve(m.original);
      const litFolder = physicalForCreate(path.dirname(lit));
      const origPhys = litFolder && path.join(litFolder, path.basename(lit));
      // src must sit inside the snapshot dir; target must sit inside a
      // CALLER-TRUSTED root (the outer gate a poisoned journal can't widen) AND
      // the journal's own declared roots (secondary narrowing).
      if (path.join(snapPhys, path.basename(src)) !== path.resolve(src) || !origPhys || !containedIn(origPhys, trustedRoots) || !containedIn(origPhys, jroots)) { refused++; continue; }
      // CWK-162 B8: the snapshot is taken BEFORE the first mutation of a file, so a legitimate manifest has one row per target and the
      // first row is the pre-transaction state; a repeated row is waste at best and a stale snapshot at worst.
      if (replayed.has(origPhys)) continue;
      replayed.add(origPhys);
      // CWK-162 B9/B11: never git's control directory (see inGitDir). Counted on its own so the report says what was refused.
      if (inGitDir(origPhys, trustedRoots)) { refusedGit++; continue; }
      // THE PIN PROMISE RIDES THE RECOVERY DOOR TOO (lab-grad2 N3 — the
      // recovery-paths class, 4th instance in this room). This replay had 7
      // fs-mutation lines and ZERO isPinned sites while the module header
      // promises "refuses delete AND rewrite" unconditionally. A LEGITIMATE
      // journal never names a pinned target (applyPlan refuses them at plan
      // time), so a pin found here is either the user's NEWEST instruction
      // (pinned after the crash — honor it) or a poisoned journal (refuse it);
      // both directions agree. EXISTING targets only: isPinned fail-closes
      // (true) on a read error, so probing a nonexistent path would kill the
      // R4/TP-3 deleted-file restore — the one damage a delete-phase crash
      // leaves. The rare legitimate loss: a crashed transaction whose OWN
      // rewrite added `pinned: true` cannot be rolled back automatically —
      // partial + journal kept, a human resolves; over-refusal is the safe
      // direction on a destroying door.
      // X1151 (T-36WB-N1, the second site): "gone" is lstat's ENOENT, never existsSync's false. existsSync answers false on any failed
      // access, so a pinned file behind an ACL read as absent and was restored over. A target lstat cannot prove absent goes to the pin
      // probe, which fails closed on a read error.
      let absentTarget = false; try { fs.lstatSync(origPhys); } catch (e) { absentTarget = !!e && e.code === 'ENOENT'; }
      if (!absentTarget && isPinned(origPhys)) { refusedPinned++; continue; }
      // The write goes to the literal target `lit`, not to `origPhys`. restoreFile proves the literal folder equals its own
      // resolution, so `lit` and the checked folder are one spelling, or the write is refused. Passing the resolved path back in
      // would follow a link at the file: the rename would land where the link points. Do not change this to origPhys.
      try {
        // the snapshot is read contained and bounded, then restored the forward path's way (a link at the target is replaced).
        const snapBuf = snapshotCopy(snapPhys, path.basename(src), MAX_DOC_BYTES);
        if (!snapBuf.buf) { failed++; unrestored.push({ path: lit, code: `its snapshot copy is ${snapBuf.missing || 'unreadable'}` }); continue; }
        restoreFile(lit, snapBuf.buf, src, trustedRoots);
        restored++;
      } catch (e) { failed++; unrestored.push({ path: lit, code: (e && e.code) || 'error' }); /* restore the rest */ }
    }
    // creates the interrupted run added are removed — REGARDLESS of the journal's
    // step.status. A crash BETWEEN atomicWrite and the writeJournal that would
    // stamp the step 'done' leaves the durable step 'pending' while the file
    // exists (HIGH #3); rmSync(force) is a safe no-op if it was never written, so
    // removing every create in a dangling txn cannot orphan one.
    for (const step of journal.steps || []) {
      if (step.type === 'create') {
        // X1151 (T-36WB-N1): an existence check answers false on any failed access, so a file that stands behind an ACL read as absent
        // and was skipped uncounted. Only lstat's ENOENT says the file is gone (nothing to undo). Any other answer means it may stand,
        // and it goes through the guards below, each of which counts: never a silent skip.
        let standing = true; try { fs.lstatSync(step.path); } catch (e) { standing = !(e && e.code === 'ENOENT'); }
        if (!standing) continue; // never written, or already gone: nothing to undo
        const p = physicalOrNull(step.path);
        if (!p || !containedIn(p, trustedRoots) || !containedIn(p, jroots)) { refused++; continue; } // exists but out-of-(trusted∩journal)-root = refuse
        if (inGitDir(p, trustedRoots)) { refusedGit++; continue; } // CWK-162 B9: banking then removing a hook or a config is still a delete of it
        // N3, the delete side: the file at this create path EXISTS (checked
        // above) and carries `pinned: true` — an applyPlan create cannot have
        // produced a pinned file the plan gate would then refuse to touch, so
        // this is a post-crash pin or a poisoned journal naming a pre-existing
        // file as its own create. Either way the pin wins: no bank, no rm.
        // isPinned's fail-closed reading (unreadable = pinned) is correct
        // here — an unreadable file is not one to destroy.
        if (isPinned(p)) { refusedPinned++; continue; }
        // BANK THE BYTES BEFORE REMOVING THEM — this is the one delete in the
        // engine that had NO recovery handle. Every other destructive path is
        // backed: a rewrite/delete is snapshotted before the first mutation and
        // banked in the bin after the commit. A create has nothing to snapshot,
        // because on a LEGITIMATE journal the pre-transaction state of that path
        // is "absent" (applyPlan refuses a create whose target exists, and aborts
        // if one appears mid-run) — so removing it is the correct undo and there
        // is genuinely nothing to lose.
        //
        // The unbacked delete is wrong for the case the loop's own comment above
        // describes without noticing: it removes every create in a dangling txn
        // REGARDLESS of step.status, precisely because a crash can leave the step
        // 'pending' while the file exists. That reasoning cannot distinguish "our
        // file, stamp lost" from "somebody ELSE's file, written at that path after
        // our crash" — a non-adversarial data-loss path with no attacker in it.
        // A poisoned journal is the same shape with intent: it names pre-existing
        // files as its own creates. Containment bounds WHERE that reaches; it
        // gives those bytes no handle, and the journal is deleted on the success
        // path, so nothing survives to tell the user what went.
        //
        // Cannot bank => do NOT destroy: count it refused, which keeps the journal
        // and the snapshot and reports 'partial'. An un-undone create is a mixed
        // state a human can still fix; an unrecoverable delete is not. (A
        // directory at a create path also lands here — readFileSync throws EISDIR
        // — where it used to be a silently-swallowed rmSync failure reported as a
        // clean rolled-back.)
        // BYTES, not a decode (G3-3): this is the create-undo's only backup of
        // a file it is about to remove, so it goes into the bin exactly as it
        // sits on disk. A directory here still throws EISDIR -> null -> refuse.
        let body = null;
        body = repoReadOutcome(p, null, Number.MAX_SAFE_INTEGER).buf || null; // a FIFO or device is refused by the kind gate, a directory as before
        // `now` is the run's single reading, never recordBinItem's per-call
        // Date.now() default — see the const at the top of this function.
        if (body === null || !recordBinItem(projectRoot, FAT_BIN_NAME, { content: body, original: p, origin: 'program-cut', now, onLockLeft: (n) => held.binNotes.push(n) })) { refused++; continue; }
        // Remove p, the spelling that was VALIDATED — not the raw `step.path`.
        // Checking one spelling and acting on another lets the OS re-resolve the
        // path a second time (THE PROVENANCE RULE's fourth clause); the restore
        // loop above was fixed for this and this line was written after the rule.
        // T-31A-Civ-1: a create that lingers is a mixed state, counted like the in-process rollback's; the journal stays.
        // F-1106-1: counted unless a metadata read says the path is gone (ENOENT), never by existsSync.
        try { fs.rmSync(p, { force: true }); } catch { let gone = false; try { fs.lstatSync(p); } catch (e) { gone = !!e && e.code === 'ENOENT'; } if (!gone) { failed++; unrestored.push({ path: p, code: 'a created file that could not be removed' }); } }
      }
    }
    // Only clear the WAL when the recovery was CLEAN. A partial/refused replay keeps
    // the journal + snapshot for a human (never report a mixed state as done).
    if (failed || refused || refusedPinned || refusedGit) {
      for (const [p, step] of judged) noteKeptState(step, p); // T-36B-L1: kept again, as this replay leaves the targets
      let unrecorded = null;
      try { writeDurable(journalPath, JSON.stringify(journal, null, 2)); } catch (e) { unrecorded = `the kept journal could not be rewritten (${(e && e.code) || (e && e.message)}): it still allows the next replay to write over what the interrupted run wrote`; }
      // ORDER 1253, F-1252-3: the lines the record holds that no live file answers for AFTER this replay's own restores, named as the refusal names them.
      const partialNamed = namedLines(journal.snapshotOnly, recordedLinesInNoLiveFile(journal.carriedRecord, [...judged.keys()].map((p) => ({ path: p, snapText: judgedSnap.has(p) ? judgedSnap.get(p) : '' }))));
      const partial = { recovered: 'partial', restored, restoreFailures: failed, unrestored, refusedOutOfRoot: refused, refusedPinned, refusedGit, error: `recovery incomplete — ${failed} restore or removal failure(s)${unrestoredNote(unrestored)}, ${refused} target(s) refused as out-of-root or as a create whose copy could not be binned, ${refusedPinned} refused as pinned, ${refusedGit} refused as inside a .git directory; journal + snapshot kept at ${snapDir}${snapshotOnlyNote(partialNamed)}${recordCutNote(journal.carriedRecordCuts)}` };
      return unrecorded ? { ...partial, unrecorded, error: withSentence(partial.error, unrecorded) } : partial;
    }
    fs.rmSync(journalPath, { force: true });
    return { recovered: 'rolled-back', restored };
  } catch (e) {
    return { recovered: 'none', error: e.message };
  }
}
