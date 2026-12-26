// CoalWash configurator — edit .coalwash.json from the command line.
// Flags, parsing, validation and help all derive from ONE table
// (scripts/lib/config-schema.mjs, the same one verify.mjs and every runtime
// read use): a key added there is automatically settable, validated and
// documented here, with no second list to keep in step.
//
// CWK-023 — CoalWash is the SEVENTH adopter of the flock's configure.mjs
// standard (config is system #1 of the 5 Standard Systems, and a program whose
// tunables are settable only by hand-editing JSON is missing it). Ported from
// CoalLedger's 94e994f (the gated shape) plus CoalHearth's 6c0ccc3 (the dotted
// flag ruling) and CoalFace's generated-help shape. Same SHAPE, not a
// re-derivation from description. Adaptations from those files, each NAMED with
// its reason per one-flock consequence (2):
//
//   - THE FLATTENER IS OURS, and it had to be. CoalHearth's is the only sibling
//     with a nested schema and it is hard-wired to DEPTH 2 over an
//     object-of-objects (`Object.entries(CONFIG_SCHEMA)`, one nested loop).
//     Ours is an ARRAY of `{key, type, …}` specs whose nesting lives in
//     `fields`, and it reaches DEPTH 3 (`estate.digCrush.singleFileTok`) —
//     the first three-level key in the flock. So `flattenSchema` recurses on
//     `fields` instead of looping twice. Inheriting the exemplar's splitter
//     would have silently produced flags for `estate.digCrush` (an object) and
//     none at all for the three leaves under it.
//
//   - FLAG NAMING follows CoalHearth's ruling VERBATIM: a flag is the DOTTED
//     key exactly as the schema spells it (`--estate.digCrush.pileTok`,
//     `--retier.armPct`, bare `--language`). A flat `--pileTok` would be a
//     SECOND user-visible spelling of a key `scripts/config-keys.mjs` tracks
//     dotted — this room's own config-key drift gate — so the flat form is not
//     a style choice, it is a defect.
//
//   - `process.exitCode` + a natural return, NEVER `process.exit()`. Every
//     sibling's configure.mjs calls `process.exit()`; ours may not.
//     `node/runtime.md` §7 is explicit that `process.exit()` truncates pending
//     stdout writes, and CWK-071 swept this room for the class in r31 — a fresh
//     file reintroducing it would undo that sweep on its first day.
//
//   - THE ROOT WALK IS IMPORTED, never forked (`findProjectRoot`,
//     `projectConfigPath`, `projectConfigCandidates`, `globalConfigPath`). A
//     second root derivation is the twin-drift law's own failure shape and this
//     room has paid for it; the write target must land where the reader looks.
//
//   - NO LEGACY-LOCATION MIGRATION, deliberately, and it is a real divergence
//     from CoalLedger/CoalMine. Their configure.mjs MOVES a config found at the
//     legacy root path into an agent dir and DELETES the old file. Ours writes
//     back exactly where the config was found, legacy path included.
//     `config-load.mjs`'s own namespace-campaign header scopes this room to the
//     READ side ("CoalWash has NO project-config WRITER … so 'move on write'
//     has no code path to hook here"); a migrate-and-delete is a destructive
//     step that deserves its own unit and its own INSPECT, not a rider on the
//     CLI's first landing. Writing back to a legacy file that already exists
//     breaks nothing — the loader reads it at step 3 regardless.
//
//   - THE FIRST-WRITE HOME IS DERIVED FROM THE LOADER'S OWN CANDIDATE LIST, not
//     from a local copy of the agent-dir order. When no config exists anywhere,
//     `projectConfigPath` returns candidate[0] — a bare `.claude/…` even in a
//     project that only has `.agents/`. CoalLedger fixed that class with an
//     `ownDirDefault` helper we do not have; rather than fork the order into a
//     second source of truth, `firstWriteTarget` walks `projectConfigCandidates`
//     (exported, ordered, the loader's own) and takes the first whose agent dir
//     ALREADY exists on disk, falling back to candidate[0] exactly as the
//     loader does. No new constant, no second order to drift.
//
//   - A RETIRED KEY IS REFUSED, NOT WRITTEN. `RETIRED_KEYS` (`forceMode`) is
//     read-TOLERATED by the loader and read by nothing, so accepting
//     `--forceMode` would write a key that cannot ever take effect — a
//     consumer-less key, which this room's own schema header bans. The refusal
//     NAMES the retirement instead of falling through to a generic
//     "unrecognized option", because the two need different fixes. A retired
//     key already SITTING in the file is left untouched: the whole parsed
//     object is written back, so read-tolerated stays read-tolerated.
//
//   - `node/runtime.md` §1 does NOT bind this file and its static imports are
//     therefore correct. §1 binds a GATE — a file with an enumerate-and-report
//     contract (verify.mjs, consistency.mjs) — and names configure.mjs BY NAME
//     as out of scope. A crash here is an honest stack trace, not a gate faking
//     a clean run.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_SCHEMA, RETIRED_KEYS, validateValue, validateConfig } from './lib/config-schema.mjs';
import { parseJsonc } from './lib/jsonc.mjs';
import { projectConfigPath, projectConfigCandidates, globalConfigPath, loadMergedConfig, findProjectRoot, holdsOwnSettings, repoReadOutcome, MAX_CONFIG_BYTES, GLOBAL_ONLY_KEYS, PROJECT_BOUNDED_KEYS } from './lib/config-load.mjs';
import { plainShellArg } from './lib/ask.mjs';
import { writeRepoFile, RepoWriteRefused, readOnlyRefusal, replaceFile, fileModeOr600 } from './lib/repo-fs.mjs';
import { escapeRawControls, quoteShownPath } from './lib/receipt.mjs';

// Prototype-pollution guard. `parseJsonc` already drops these at PARSE (so a
// poisoned file on disk cannot reach us), and the flag map is built from the
// schema so no `--__proto__` flag can exist in the first place. This set is the
// third, defensive layer at the WRITE point: a path segment that could poison
// Object.prototype is refused rather than assigned, so the guarantee does not
// depend on the other two staying correct.
const PROTO_GUARD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Flatten the schema to one row per SETTABLE leaf, in schema order.
 * `object` specs are containers: they emit a group row (help only, never a
 * flag) and recurse into `fields`. Everything else — including `bandmap` and
 * `stringList`, whose VALUES are structured but which the schema treats as one
 * key — is a leaf. Recursion, not two nested loops: this room reaches depth 3.
 */
export function flattenSchema(schema) {
  const rows = [];
  const walk = (spec, segs) => {
    const flagKey = segs.join('.');
    if (spec.type === 'object') {
      rows.push({ kind: 'group', flagKey, segs, spec });
      for (const [k, sub] of Object.entries(spec.fields)) walk(sub, [...segs, k]);
      return;
    }
    rows.push({ kind: 'leaf', flagKey, segs, spec, help: spec.help || describe(spec) });
  };
  for (const spec of schema) walk(spec, [spec.key]);
  return rows;
}

/** A leaf's own type/bounds/default, for a nested field that carries no help of its own. */
function describe(spec) {
  const bits = [spec.type];
  if (spec.values && Array.isArray(spec.values)) bits.push(spec.values.join('|'));
  if (spec.min != null || spec.max != null) bits.push(`${spec.min ?? ''}-${spec.max ?? ''}`);
  return `${bits.join(' ')} (default ${JSON.stringify(spec.def)})`;
}

const ROWS = flattenSchema(CONFIG_SCHEMA);
const LEAVES = ROWS.filter((r) => r.kind === 'leaf');
// The widest flag today is --estate.runBudget.maxSessionsPerRun (35 chars).
const PAD = 2 + Math.max(...LEAVES.map((r) => r.flagKey.length + 2), 10);
// How a printed command line starts this script: by its own full path, shown as data.
const SELF = `node ${quoteShownPath(fileURLToPath(import.meta.url))}`;

function printHelp() {
  const lines = [
    'CoalWash Configurator Utility',
    `Usage: ${SELF} [options]`,
    '',
    'Options:',
  ];
  for (const row of ROWS) {
    if (row.kind === 'group') {
      // A container prints its help ONCE, above its own leaves. A nested
      // container with no help of its own (estate.digCrush, estate.runBudget)
      // prints nothing rather than repeating its parent's paragraph — the
      // leaves under it carry their own derived type/bounds line.
      if (!row.spec.help) continue;
      lines.push('');
      lines.push(`  ${row.flagKey}.* — ${row.spec.help}`);
      continue;
    }
    lines.push(`  ${('--' + row.flagKey).padEnd(PAD)} ${row.help}`);
  }
  lines.push('');
  lines.push(`  ${'--global'.padEnd(PAD)} Write ~/.claude/.coalwash.json (the global layer) instead of the project config`);
  lines.push(`  ${'--help, -h'.padEnd(PAD)} Show this help message`);
  lines.push('');
  lines.push('Value forms:');
  lines.push('  stringList   comma-separated; pass "" to clear the list');
  lines.push('  bandmap      comma-separated band=value pairs, e.g. obese=quick,full=full (unnamed bands keep their current value)');
  lines.push('');
  lines.push('Examples:');
  lines.push(`  ${SELF} --coalwashMode manual --language th`);
  lines.push(`  ${SELF} --estate.digCrush.pileTok 60000`);
  lines.push(`  ${SELF} --global --updateMode auto`);
  console.log(lines.join('\n'));
}

/**
 * Parse one raw CLI value against a leaf spec. Returns { value } or { error }.
 * `current` is the value already in the config (used only by bandmap, so a user
 * may name one band without having to retype the other).
 */
// ponytail: 58 lines at declaration — ONE switch over the schema's own type
// space, and the cohesion unit is THAT SPACE, not the line count. Splitting the
// arms into a helper per type would scatter the one property that matters — that
// the CLI parser and the JSON validator cannot drift — across a file per type,
// and a new schema type would then need a new file rather than a new arm. The
// number is HISTORY.
//
// ⚠️ THE SHAPE CLAIM THIS COMMENT FIRST MADE WAS A FALSE UNIVERSAL, and it is
// retracted here rather than reworded away (F-RG-1). It said "Every arm is the
// same three steps (turn one CLI string into a JS value, hand it to
// validateValue, return {value} or {error})". Two of the seven arms are not.
//
// MEASURED over the switch body itself, never read by eye
// (scratchpad/r32/probe-rg1-arms.mjs — it strips comments before matching, so a
// MENTION of validateValue is never counted as a CALL, which is this dispatch's
// own defect class one layer down): 7 arms · 5 CALL validateValue (int|number,
// enum, string, stringList, bandmap) · 1 returns a value WITHOUT it (bool) · 1
// returns only an error (default).
//
// SO THE PROPERTY, STATED OVER THE ARMS THAT ACTUALLY CARRY IT: those five each
// turn one CLI string into a JS value, hand it to validateValue, and return
// {value} or {error} — that is where CLI-vs-JSON drift is possible and where the
// shared call is what closes it. `bool` is the NAMED EXCEPTION and needs no
// call: its own guard rejects everything but the exact strings 'true' and
// 'false', so `raw === 'true'` is a boolean by construction, while
// validateValue's bool branch is `typeof v === 'boolean'` — strictly weaker,
// with nothing left to reject. `default` reaches no value at all. THE CODE IS
// CORRECT AND THE CLAIM WAS NOT: do not "fix" the bool arm by adding a call that
// can only ever pass.
//
// THE COHESION ARGUMENT IS UNCHANGED BY THIS, and bool's exemption is itself an
// argument for it — whether an arm needs the validator is decided by reading it
// beside its six siblings, which a helper-per-type split makes impossible.
//
// FOURTH instance of the wrong-WHY class in this one dispatch, and it sat inside
// the commit written to close the third: a comment whose stated reason the code
// does not support survives every gate this room owns, because nothing
// downstream ever fails when only the reason is wrong.
export function parseValue(flagKey, spec, raw, current) {
  if (raw === undefined) return { error: `${flagKey} needs a value` };
  switch (spec.type) {
    case 'bool':
      if (raw !== 'true' && raw !== 'false') return { error: `${flagKey} needs true or false` };
      return { value: raw === 'true' };
    case 'int':
    case 'number': {
      // Number() (not parseInt) so a float like "5.9" or a garbage tail like
      // "50abc" is REJECTED rather than silently truncated to 5/50.
      // validateValue then enforces int-ness and min/max — the SAME check
      // verify.mjs runs on the JSON value, so the CLI parser and the JSON
      // validator cannot drift apart.
      const n = Number(raw);
      const err = validateValue(spec, n);
      if (err) return { error: `${flagKey} ${err}` };
      return { value: n };
    }
    case 'enum': {
      const v = raw.toLowerCase();
      const err = validateValue(spec, v);
      if (err) return { error: `${flagKey} ${err}` };
      return { value: v };
    }
    case 'string': {
      const err = validateValue(spec, raw);
      if (err) return { error: `${flagKey} ${err}` };
      return { value: raw };
    }
    case 'stringList': {
      if (raw === '' || raw === '""') return { value: [] };
      const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
      const err = validateValue(spec, items);
      if (err) return { error: `${flagKey} ${err}` };
      return { value: items };
    }
    case 'bandmap': {
      // A bandmap is ONE key whose value is a per-band map, and validateValue
      // requires EVERY band present — so the pairs are laid over the value
      // already in force (the file's, else the factory default) rather than
      // replacing it. Naming one band therefore leaves the other alone instead
      // of failing validation for a band the user never mentioned.
      const base = (current && typeof current === 'object' && !Array.isArray(current)) ? { ...current } : { ...spec.def };
      for (const pair of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
        const eq = pair.indexOf('=');
        if (eq < 1) return { error: `${flagKey} needs band=value pairs (e.g. ${Object.keys(spec.def).map((k) => `${k}=${spec.def[k]}`).join(',')})` };
        const band = pair.slice(0, eq).trim();
        if (!(band in spec.def)) return { error: `${flagKey} has no band '${band}' (bands: ${Object.keys(spec.def).join(', ')})` };
        base[band] = pair.slice(eq + 1).trim().toLowerCase();
      }
      const err = validateValue(spec, base);
      if (err) return { error: `${flagKey} ${err}` };
      return { value: base };
    }
    default:
      return { error: `internal: unknown spec type '${spec.type}'` };
  }
}

/** Read the value currently at a dotted path (undefined when any hop is absent). */
function valueAtPath(obj, segs) {
  let cur = obj;
  for (const s of segs) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = cur[s];
  }
  return cur;
}

/**
 * Write a value at a dotted path, creating plain intermediate objects and
 * PRESERVING every sibling already present. Throws on a prototype-poisoning
 * segment — unreachable through the schema-built flag map, and asserted anyway.
 */
export function setPath(obj, segs, value) {
  let cur = obj;
  for (let i = 0; i < segs.length - 1; i++) {
    const s = segs[i];
    if (PROTO_GUARD_KEYS.has(s)) throw new Error(`refusing to write through '${s}'`);
    if (!cur[s] || typeof cur[s] !== 'object' || Array.isArray(cur[s])) cur[s] = {};
    cur = cur[s];
  }
  const last = segs[segs.length - 1];
  if (PROTO_GUARD_KEYS.has(last)) throw new Error(`refusing to write '${last}'`);
  cur[last] = value;
  return obj;
}

/**
 * Where a first-ever write lands. `projectConfigPath` returns candidate[0] when
 * nothing exists yet, which plants `.claude/` even in a project that only has
 * `.agents/`. Walk the loader's OWN ordered candidate list and take the first
 * whose agent dir already exists; fall back to candidate[0] exactly as the
 * loader does. Derived from the loader's list, never a second copy of the order.
 */
export function firstWriteTarget(cwd, home) {
  const candidates = projectConfigCandidates(cwd, home);
  for (const c of candidates) {
    // An agent-dir candidate is <root>/<agentDir>/coal/coalwash.json. The LEGACY
    // root dotfile is in the same list and is recognised by NOT sitting under a
    // `coal` dir — skipped here, because its parent is the project root, which
    // always exists, so a naive existence test would hand every first write to
    // the legacy location. It stays reachable only as candidates[0]'s fallback,
    // which is what the loader itself returns.
    if (path.basename(path.dirname(c)) !== 'coal') continue;
    if (fs.existsSync(path.dirname(path.dirname(c)))) return c;
  }
  return candidates[0];
}

// T-31A-Cv-1: the file a GLOBAL write replaces. A SYMBOLIC link is followed and its target is written (CoalMine 3488be1's
// shape): the temp and the rename happen beside that target, never over the link itself, which would turn it into a plain file.
// A dangling symbolic link resolves one step to where it points (that file is created). A HARD link has no target to follow:
// the path is returned as given, so the rename puts a new file at the written name and the file's other names keep the old
// content (INSPECT 1053 L3; the price of temp-then-rename, node/runtime.md section 5).
function globalWriteTarget(p) {
  try { return fs.realpathSync.native(p); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
  let st = null;
  try { st = fs.lstatSync(p); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
  return st && st.isSymbolicLink() ? path.resolve(path.dirname(p), fs.readlinkSync(p)) : p;
}

// ponytail: 183 lines at declaration — ONE user-visible transaction, and every
// early return in it is a REFUSAL that must leave the file untouched. Resolve
// the target, read, parse, apply, validate, write, report: splitting it hands
// half the refusals to a helper that cannot return from main, so each one
// becomes a sentinel the caller must re-check — which is precisely how a
// refusal turns into a fall-through, the F-R32-2 defect this file has already
// paid for once. The number is HISTORY, not a live claim.
function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    printHelp();
    return;
  }

  const globalIdx = args.indexOf('--global');
  const isGlobal = globalIdx !== -1;
  if (isGlobal) args.splice(globalIdx, 1);
  if (!isGlobal && holdsOwnSettings(findProjectRoot(process.cwd()))) { console.error("the project of this folder is your home folder or a settings folder, which holds your own settings; nothing was written. Use --global to change them for every project, or start in the project's own folder."); process.exitCode = 1; return; }
  const found = isGlobal ? globalConfigPath() : projectConfigPath(process.cwd());
  // The READ path is where the loader looks. The WRITE path is the same file
  // when one exists, else the first-write home above. `projectConfigPath`
  // already returns candidate[0] on a miss, so "exists" is the discriminator.
  const cfgPath = found;
  // T-29LD-4: the write target is decided below, from the read's own outcome, never from an existence check made before it.
  let writePath = found;

  let cfg = {};
  let hadComments = false;
  let raw = null;
  // One read via try/catch, no existsSync precheck — no check-to-use gap. BOM
  // stripped via charCodeAt, this room's own established shape (never a typed
  // U+FEFF literal: a raw BOM pasted into source gets converted by the tool
  // layer, a hazard this room has paid for more than once).
  let readErr = null;
  // CWK-137: the project config is REPO-DERIVED -- read bounded, kind-gated and
  // contained in the project root (a link to ~/.bashrc, a FIFO, /dev/zero or a file
  // outside the project is refused before open). The --global file is the user's own:
  // a dotfile manager may link it anywhere, so it is bounded and kind-gated but not
  // contained. A refusal on a path that EXISTS lands in the unreadable branch below,
  // exactly like a failed read; `absent` keeps the ENOENT meaning it always had.
  const projectRoot = isGlobal ? null : findProjectRoot(process.cwd());
  const got = repoReadOutcome(cfgPath, projectRoot, MAX_CONFIG_BYTES);
  if (got.buf) {
    let content = got.buf.toString('utf8');
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
    raw = content;
  } else {
    readErr = { code: got.why === 'absent' ? 'ENOENT' : (got.code || got.why) };
  }
  // T-29LD-4: a read that found a file writes back to that file; a read that found none writes the first-write home, and the
  // write re-checks below that no config appeared meanwhile at either name.
  const readFoundNone = !isGlobal && got.why === 'absent';
  if (readFoundNone) writePath = firstWriteTarget(process.cwd());
  // F-R32-2: AN EMPTY CATCH HERE MADE AN UNREADABLE FILE INDISTINGUISHABLE FROM
  // AN ABSENT ONE, and the difference is the user's whole config. On an
  // EPERM/EACCES read of a file that IS there, `raw` stayed null, `cfg` stayed
  // {}, the edits landed on {}, and the write target was STILL that same file
  // (existence and readability are different questions) — so the tool rebuilt a
  // config from nothing over one that was really there, exit 0, "Successfully
  // updated". Measured with a control: three keys in, one key out.
  //
  // IT IS THE SAME CLASS AS ee7975a, this dispatch's own headline commit — a read
  // failure read as absence. There it cost a measurement; here it costs the file.
  // And the file already knew better five lines down: the MALFORMED branch below
  // refuses for exactly this reason, in its own words.
  //
  // KEYED ON err.code, NEVER existsSync (node/runtime.md §7: message text is
  // unstable, the code is Node's own committed identity). ENOENT/ENOTDIR are the
  // only ABSENCE codes — the same pair class-b.mjs carves out at both refusal
  // calls, this room's one absence vocabulary. Anything else means the file is
  // there and we could not read it.
  //
  // THIS IS ALSO THE ANSWER TO THE WRITE-TARGET HALF: rather than reconciling
  // "content came from a failed read" with "target came from existsSync", the
  // state where those two can disagree is REMOVED — a failed read never reaches
  // the write at all.
  if (readErr && readErr.code !== 'ENOENT' && readErr.code !== 'ENOTDIR') {
    console.error(`Error: ${escapeRawControls(String(cfgPath))} exists but could not be read (${readErr.code || 'UNKNOWN'}). Nothing was written — an unreadable config is not an absent one, and rebuilding it from defaults would destroy every key it holds.`);
    process.exitCode = 1;
    return;
  }
  if (raw !== null) {
    hadComments = raw.includes('//');
    try {
      // proto-pollution-guarded parse (jsonc.mjs). NO `|| {}` fallback (CWK-120 ride-along (a), UMB-174): it turned a
      // FALSY body (null, 0, false, "") into an EMPTY config, so a write landed on {} over a file that held a value this
      // tool did not understand. A parsed body that is not a plain object reaches the shape check just below and is refused.
      cfg = parseJsonc(raw);
    } catch (e) {
      // A malformed config is a FAILURE the user must see, and it is also the
      // one case where refusing is strictly better than the siblings' rebuild:
      // overwriting an unparseable file destroys whatever the user meant to
      // write there, and this tool's whole contract below is "invalid input
      // changes nothing on disk". So: report, leave the file byte-identical,
      // exit non-zero.
      console.error(`Error: ${escapeRawControls(String(cfgPath))} is not valid JSON/JSONC (${escapeRawControls(String(e.message))}). Nothing was written — fix or remove the file and re-run.`);
      process.exitCode = 1;
      return;
    }
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    console.error(`Error: ${escapeRawControls(String(cfgPath))} does not hold a JSON object. Nothing was written.`);
    process.exitCode = 1;
    return;
  }

  const byFlag = new Map(LEAVES.map((r) => ['--' + r.flagKey, r]));
  const retired = new Set(RETIRED_KEYS);

  // PARSE EVERYTHING FIRST, WRITE NOTHING YET. Any error at all leaves the file
  // byte-identical — a half-applied config is worse than a rejected one.
  const errors = [];
  const edits = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const row = byFlag.get(flag);
    if (!row) {
      const bare = flag.replace(/^--/, '');
      if (retired.has(bare)) {
        errors.push(`'${bare}' is a RETIRED key — read-tolerated for an existing config, but nothing reads it, so setting it would have no effect. Refusing to write a key with no consumer.`);
      } else {
        errors.push(`Unrecognized option '${flag}' (run --help for every flag)`);
      }
      // F-R32-4: consume the next token ONLY when it cannot be a flag of its own.
      // The old unconditional `i++` assumed whatever follows an unknown flag is
      // its VALUE; given `--nosuchkey --language en` it swallowed `--language`
      // and then reported `en` — a token the user typed as a VALUE — as a second
      // unrecognized FLAG, sending the reader at the wrong word.
      if (args[i + 1] !== undefined && !args[i + 1].startsWith('--')) i++;
      continue;
    }
    const parsed = parseValue(row.flagKey, row.spec, args[++i], valueAtPath(cfg, row.segs));
    if (parsed.error) { errors.push(parsed.error); continue; }
    edits.push({ segs: row.segs, value: parsed.value });
  }

  if (!edits.length && !errors.length) {
    console.error('Error: nothing to set (run --help for every flag)');
    process.exitCode = 1;
    return;
  }

  // Apply to a CLONE, then validate the whole result through the schema's own
  // validator — one implementation, never a second validator here.
  const next = JSON.parse(JSON.stringify(cfg));
  if (!errors.length) {
    for (const e of edits) {
      try { setPath(next, e.segs, e.value); } catch (err) { errors.push(err.message); }
    }
  }
  if (!errors.length) errors.push(...validateConfig(next));

  if (errors.length) {
    for (const e of errors) console.error(`Error: ${escapeRawControls(String(e))}`);
    console.error('Nothing was written.');
    process.exitCode = 1;
    return;
  }

  // THE WRITE HAS ITS OWN try AND NOTHING ELSE IS INSIDE IT. Everything below
  // the write is REPORTING about a file that already exists on disk, and a throw
  // there must never be reported as a write failure. Saying something false
  // about what just happened is the exact class F-R32-3 closed; it must not come
  // back through its own fix.
  //
  // ⚠️ THE TRIGGER THIS COMMENT FIRST NAMED DOES NOT REPRODUCE, and it is
  // retracted here rather than reworded away (F-RR-1). It said "loadMergedConfig
  // lives one line down, an unreadable global config is enough to make it
  // throw". It is not, and nothing else I could build is either.
  // `loadMergedConfig` calls `readJsonc` twice, and `readJsonc` wraps its ENTIRE
  // body — read, BOM strip, parse, shape check — in one try/catch that returns
  // `{ data: {}, unreadable }`; it has no throwing path.
  //
  // MEASURED, ten shapes, all returning normally
  // (scratchpad/r32/probe-rr1-trigger.mjs): a malformed global · a malformed
  // project · a global that is an ARRAY · a DIRECTORY at either config path · a
  // UTF-16 global · an 8 MiB global of junk · a read-DENIED global · a
  // traversal-DENIED project parent · and a valid-config control. The one
  // remaining idea — `process.cwd()` throwing on a deleted cwd, which is the
  // CALLER's expression rather than the loader — is unreachable on this box:
  // Windows refuses to remove a directory that is a live process's cwd (EPERM).
  //
  // SO THE HONEST STATE IS: NO REPRODUCING TRIGGER IS KNOWN, and I am not
  // inventing a second one to replace the first. THE SPLIT STAYS ANYWAY, on the
  // structural reason above rather than on a reachable bug: the guard costs one
  // branch, and the alternative it prevents is a report that LIES about what
  // just happened — telling a user their write failed over a file already on
  // disk. What is NOT claimed: that this catch is provably dead. Ten shapes
  // returned normally; that is not a proof of never.
  //
  // AND THERE IS A SECOND REASON THAT DOES NOT DEPEND ON THAT MEASUREMENT AT
  // ALL (F-RG-2), which matters because the first reason is a claim about
  // TODAY's `readJsonc`: a future edit could give it a throwing path and
  // nothing would send anyone back to re-read this comment. The only call to
  // `loadMergedConfig` below this point sits inside its OWN try, whose catch
  // already degrades to a NAMED unknown ("the file was
  // written, but the merged config could not be re-read to check which values
  // will actually be honoured"). So even if that loader learns to throw
  // tomorrow, it cannot reach this outer catch — and that inner guard was
  // ALREADY IN THE TREE AT 7fd06dd ITSELF, the commit whose own message named
  // the loader as the trigger. The named trigger was false twice over when it
  // was written: the mechanism does not fire, and it was already caught one
  // frame in if it ever did.
  //
  // AND WHY THE RETRACTION IS VISIBLE RATHER THAN A QUIET EDIT: the next reader
  // who trusts a named trigger writes its fixture, watches it pass at both
  // commits, finds no defect, and concludes the split was unnecessary — a wrong
  // WHY that sends the next reader to DELETE a correct fix. Third instance of
  // the wrong-WHY class in this one dispatch (F-R32-1, this, and the return's
  // own wording), and the sharpest: the earlier one mis-described a mechanism
  // that fires, this one named one that cannot.
  // T-29LD-4: when the read found no config, nothing may have appeared at the read's name or at the write's name since; a config
  // that did would be read first (or be replaced). A name that cannot be looked at counts as present (fail closed).
  const present = (p) => { try { fs.lstatSync(p); return true; } catch (e) { return !(e && e.code === 'ENOENT'); } };
  if (readFoundNone) {
    const appeared = [...new Set([cfgPath, writePath])].find(present);
    if (appeared) {
      console.error(`Error: a config appeared at ${escapeRawControls(String(appeared))} while configure ran. Nothing was written; re-run.`);
      process.exitCode = 1;
      return;
    }
  }
  try {
    if (isGlobal) {
      // The user's own file: a symbolic link is followed and its target written; a hard link is replaced by a new file at the
      // written name (globalWriteTarget). Z (T-RD-0444): a read-only file, or one that cannot be
      // inspected, is refused by name before anything is written, never chmodded and never replaced. T-31A-Cv-1 (node/runtime.md
      // §5): written through a temp and a rename at the symbolic link's target (its own folder, so the same device), never in place,
      // so a write that dies mid-way leaves the config it had; the file keeps its mode.
      const ro = readOnlyRefusal(writePath);
      if (ro) throw ro;
      const target = globalWriteTarget(writePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      replaceFile(target, JSON.stringify(next, null, 2) + '\n', fileModeOr600(target));
    } else {
      // CWK-137: contained in the project root, never through a link (temp + rename).
      writeRepoFile(writePath, JSON.stringify(next, null, 2) + '\n', projectRoot);
    }
  } catch (e) {
    if (e instanceof RepoWriteRefused && e.folder) {
      // A folder on the way was refused, not the config file: name the folder, with advice true for its kind (INSPECT 83
      // L83-1, RE-INSPECT 86 R86-1). The kind comes from the refusal itself, never from the message text.
      const f = e.folder;
      const advice = {
        io: `Check that ${f} can be made and read (the permissions on it and on the folder above it, or another program holding it) and re-run.`,
        vanished: `${f} was gone right after it was made; re-run, and if it happens again, check what else is writing in that folder.`,
        outside: `${f} leads outside the project: make it a real folder inside the project (or remove it) and re-run.`,
        escape: `${f} is outside the project; run configure.mjs from inside the project whose config it should change.`,
      }[e.kind] || `Replace the link or file at ${f} with a real folder (or remove it) and re-run.`;
      console.error(`[refused] ${escapeRawControls(String(writePath))}: ${escapeRawControls(String(e.message))} -- nothing was written. ${escapeRawControls(String(advice))}`);
    } else if (e instanceof RepoWriteRefused) {
      // Z (T-RD-0444): the target FILE's own refusal carries file advice true for its kind (the 29mm form's F1)
      const advice = {
        'read-only': 'Make the file writable if you mean to change it, then re-run.',
        inspect: 'Check that the file can be inspected (its permissions, or another program holding it) and re-run.',
      }[e.kind] || 'Replace it with a regular file inside the project (or remove it) and re-run.';
      console.error(`[refused] ${escapeRawControls(String(writePath))}: ${escapeRawControls(String(e.message))} -- nothing was written. ${advice}`);
    } else {
      console.error(`Error: Failed to write to config file: ${escapeRawControls(String(e.message))}`);
    }
    process.exitCode = 1;
    return;
  }
  // T-29LD-4: the window the check above cannot close: a config that appeared at the read's name during the write is read first,
  // so the setting just written is not the one any reader sees. Say so; never report success over it.
  if (readFoundNone && cfgPath !== writePath && present(cfgPath)) {
    console.error(`Error: a config appeared at ${escapeRawControls(String(cfgPath))} while configure wrote ${escapeRawControls(String(writePath))}. The loader reads ${escapeRawControls(String(cfgPath))} first, so the setting was not applied; re-run.`);
    process.exitCode = 1;
    return;
  }

  {
    if (hadComments) {
      console.warn('Note: inline comments were stripped (this tool writes plain JSON). Every key stays documented in platform-configs/.coalwash.json.');
    }
    // F-R32-3: SAY WHAT WILL ACTUALLY BE READ. hooks-safety.md §9 clamps every
    // consent-bearing key SAFER-VALUE-WINS on merge, so a PROJECT config may make
    // one quieter but never weaker — and this tool used to write `writeGuard:
    // "off"`, echo it back, and print "Successfully updated" while every reader
    // kept getting `"on"`. The user turned their airbag off, was told it worked,
    // and the airbag stayed on.
    //
    // WARN, NOT REFUSE — the head's ruling, and the reasons are worth keeping
    // beside the code: the clamp is a READ-side security property rather than a
    // write-side prohibition, so refusing would turn a rail that protects the
    // user into one that blocks them; a project value is legitimately meaningful
    // the moment their global stance changes; and §9's own recorded residual is
    // that an honest write and a hostile one are BYTE-IDENTICAL, so refusing
    // would punish the honest one for no security gain.
    //
    // The comparison is against the LOADER's own merged read, never a
    // re-derivation of the clamp here — one implementation, and it answers the
    // only question that matters: what will a reader get?
    let clamped = [];
    try {
      const effective = loadMergedConfig({ cwd: process.cwd() });
      clamped = edits
        .map((e) => ({ key: e.segs.join('.'), wrote: e.value, reads: valueAtPath(effective, e.segs) }))
        .filter((x) => notReadAsWritten(x.key, x.wrote, x.reads));
    } catch (e) {
      // Degrade to a NAMED unknown, never to silence and never to a false
      // success: the write happened, and we simply cannot say which values a
      // reader will honour.
      console.warn(`Note: the file was written, but the merged config could not be re-read to check which values will actually be honoured (${escapeRawControls(String(e.message))}).`);
    }

    if (clamped.length) {
      console.log(`Wrote ${escapeRawControls(String(writePath))} — but see the warning below.`);
    } else {
      console.log(`Successfully updated configuration in: ${escapeRawControls(String(writePath))}`);
    }
    console.log(JSON.stringify(next, null, 2));
    for (const c of clamped) for (const line of clampWarningLines(c)) console.warn(line);
  }
}

// INSPECT 1060 F1 (order 1062): is a written value NOT what a reader gets? managedPaths is read as the UNION of the global and
// project lists (config-load.mjs mergeSafety, T-35A-M1), so it is not read as written only when a written entry is missing from
// the read; the global's extra entries are the union working. Every other key is compared whole.
export function notReadAsWritten(key, wrote, reads) {
  if (key === 'managedPaths' && Array.isArray(wrote)) return !Array.isArray(reads) || wrote.some((entry) => !reads.includes(entry));
  return JSON.stringify(wrote) !== JSON.stringify(reads);
}

// The warning for one value that will not be read as written, one string per line (the first opens with a blank line). Each kind of
// bound gets its own reason, because the consent-clamp explanation is false for every kind but the consent keys.
export function clampWarningLines(c) {
  const lines = [
    `\nWarning: ${c.key} will NOT be read at the value you set.`,
    `  written: ${JSON.stringify(c.wrote)}    every read returns: ${JSON.stringify(c.reads) ?? 'unset (the default)'}`,
  ];
  if (c.key === 'managedPaths') {
    // INSPECT 1060 F1: no --global remedy. Setting the list on the global layer REPLACES the user's global list, the narrowing the
    // union exists to stop; a project entry is read beside the global's, so only an entry the read lacks reaches this line.
    lines.push("  managedPaths is read as the union of your global and project lists: a project config adds paths, never drops the global's.");
    lines.push('  An entry missing from the read above is not read from this file (an entry that is not a string never is).');
    return lines;
  }
  if (GLOBAL_ONLY_KEYS.includes(c.key)) {
    // CWK-137 D3: a REACH key, not a consent key -- no "safer value" is involved, so the consent-clamp story below would be false.
    lines.push('  This key is read from the GLOBAL config only: a cloned repo ships a project config,');
    lines.push('  and it must not be able to choose where your own session transcripts are archived.');
  } else if (PROJECT_BOUNDED_KEYS.includes(c.key)) {
    // R14 E1: a value a project may move in one direction only (config-load.mjs mergeObjectKey): a runBudget field and purgeAfterDays
    // only LOWER, compressAfterDays only RAISE -- not a consent value either, so each key gets its own reason.
    lines.push(c.key === 'estate.purgeAfterDays'
      ? '  A project config may only bring the cold boundary earlier (at or below your own purgeAfterDays; 0, "never cold", counts as the highest), whether or not estate.deleteCold is true in your own config,'
      : c.key === 'estate.compressAfterDays'
        ? '  A project config may only keep sessions active longer (at or above your own compressAfterDays), whether or not estate.deleteCold is true in your own config,'
        : c.key === 'estate.maxGenerations'
          ? '  A project config may only LOWER how many earlier copies a session keeps (at or below your own estate.maxGenerations),'
          : '  A project config may only LOWER a work limit, with a number the schema accepts,');
    lines.push('  because a cloned repo ships a project config and it must not be able to widen what an estate run archives and removes.');
  } else if (c.key.startsWith('retier.')) {
    // INSPECT 1060 F2: the RE-TIER envelope is bounded by direction (config-load.mjs mergeObjectKey, T-35A-M2), not a consent value.
    // retier stays out of PROJECT_BOUNDED_KEYS (that list drives the estate hints), so this branch keys on the prefix.
    lines.push('  The RE-TIER envelope is bounded by direction: a project config may only RAISE targetTokens and armPct and only LOWER headroomPct');
    lines.push('  (against your own values, else the defaults), because a cloned repo ships a project config and it must not be able to make a run');
    lines.push('  demote more of your memory index than your own envelope would.');
  } else {
    lines.push('  A consent-bearing key merges SAFER-VALUE-WINS (hooks-safety.md §9): a project');
    lines.push('  config may make it quieter, never weaker, because a cloned repo ships a project');
    lines.push('  config and its bytes are indistinguishable from yours.');
  }
  lines.push('  To make this take effect, set it on the GLOBAL layer instead:');
  // The hint is meant to be copied into a shell, so the value prints only when a shell reads it as one plain word (ask.mjs plainShellArg).
  const rawValue = typeof c.wrote === 'string' ? c.wrote : JSON.stringify(c.wrote);
  const hintValue = plainShellArg(String(rawValue)) ? `"${rawValue}"` : '<the value above>';
  lines.push(`      ${SELF} --global --${escapeRawControls(String(c.key))} ${hintValue}`);
  return lines;
}

// RUN ONLY AS THE ENTRY POINT. The test file imports flattenSchema/parseValue/
// setPath/firstWriteTarget to exercise them directly; without this guard that
// import would execute main() against the TEST RUNNER's argv. Every sibling's
// configure.mjs calls main() unconditionally because nothing imports one — ours
// is imported, so it needs the guard. Node resolves import.meta.url to the entry file's
// REALPATH, but argv[1] keeps the path it was invoked by: through a symlink or a junction a plain
// compare never matched, and main() silently never ran (exit 0, no output, nothing written).
// node/runtime.md §4: both sides through realpathSync.native. An argv[1] that cannot be resolved
// cannot be the file Node just loaded, so it is not this module.
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isEntryPoint()) main();
