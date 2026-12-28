#!/usr/bin/env node
// CoalWash verify gate — fail LOUD if the factory config drifts from the
// schema, required files are missing/malformed, a lib fails to import, or the
// plugin/ dist is stale. Wrapped per-check so one bad input yields a clean
// FAIL line, not a stack trace (scripts-quality.md: CLI = fail loud).

// NODE BUILTINS ONLY at the top level — every scripts/lib/ import in this file
// is DYNAMIC, inside the check that uses it. A static `from './lib/x.mjs'`
// resolves during module-graph load, BEFORE the first try/catch exists, so an
// absent lib kills the gate with a raw ERR_MODULE_NOT_FOUND and zero FAIL
// lines — and a gate that dies is indistinguishable from a gate never run.
// Real: a sparse caretaker bench (scripts/lib/ minus config-schema.mjs)
// reported nothing at all. Pinned by scripts/verify.test.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let fails = 0;
// A report line is one line. A control or format character in a field (a line break from a manifest, an error
// message) is printed as its escape, so no field can start a report line of its own. Built from code points, no typed escape.
const BS = String.fromCharCode(92);
const CONTROL_CLASS = new RegExp('[' + BS + 'p{Cc}' + BS + 'p{Cf}' + BS + 'p{Zl}' + BS + 'p{Zp}]', 'gu');
// A code point above U+FFFF takes the braced form: a five-digit escape would read as a four-digit one followed by a digit.
const escapeOne = (ch) => {
  const cp = ch.codePointAt(0);
  const hex = cp.toString(16);
  return cp > 0xffff ? BS + 'u{' + hex + '}' : BS + 'u' + hex.padStart(4, '0');
};
const escapeControls = (m) => String(m).replace(CONTROL_CLASS, escapeOne);
const ok = (m) => console.log(`  ok   ${escapeControls(m)}`);
const fail = (m) => { console.log(`  FAIL ${escapeControls(m)}`); fails++; };
// 29bs fire 590 §4: every checkout read goes through build-plugin's one bounded, kind-gated read. Loaded in a try, so a broken build-plugin is
// a named FAIL and never a gate that dies before its first line. An absent file throws as the plain read did; a refused one throws its reason.
let readCheckout = null;
try { ({ readDistFile: readCheckout } = await import(pathToFileURL(path.join(repo, 'scripts', 'build-plugin.mjs')).href)); } catch (e) { fail(`build-plugin (checkout read): ${e.message}`); }
function checkoutText(file) {
  if (!readCheckout) throw new Error('the bounded checkout read is unavailable');
  const o = readCheckout(file);
  if (o.buf) return o.buf.toString('utf8');
  throw new Error(o.absent ? `ENOENT: ${file}` : `refused (${o.why}): ${file}`);
}
// Every git spawn in this gate carries a deadline (CWK2-061 / N165-1): an unbounded wait is a hung gate, never a verdict.
const GIT_SPAWN_TIMEOUT_MS = 60000;

const LIBS = [
  'class-b.mjs', 'caliper.mjs', 'fidelity-gate.mjs', 'apply.mjs', 'keeps.mjs', 'receipt.mjs', 'off-gate.mjs',
  'retention.mjs', 'cli.mjs', 'ask.mjs', 'tailings.mjs', 'code-mask.mjs', 'wizard.mjs', 'parcel.mjs', 'writeguard.mjs',
  'anchor-diff.mjs', 'estate.mjs', 'estate-archive.mjs', 'estate-evidence.mjs', 'retier.mjs', 'dig-gauge.mjs',
  'config-schema.mjs', 'config-load.mjs', 'jsonc.mjs', 'repo-fs.mjs', 'git-env.mjs', 'text-index.mjs', 'one-line.mjs',
];

// LIBS is hand-listed, so it silently rots: a new lib nobody adds here is never
// import-checked. Same BOTH-DIRECTION drift check test.mjs runs on its suite
// roster — listed-but-missing is caught by the file loop below, this catches
// on-disk-but-unlisted. Tests + the deliberately-unshipped class-A engine are
// gated by the suite and build-plugin respectively, not here.
const UNLISTED_OK = new Set(['explode.mjs', 'detonate.mjs', 'secret-scan.mjs', 'release-shape.mjs', 'agy-probe.mjs', // + the dev-only libs (build-plugin DEV_ONLY_LIBS: the house secret scan, the release deriver, the agy probe; CWK-174, 29e)
  'git-env-census.mjs', 'git-env-census.vectors.mjs', 'git-env-pins.mjs', 'wave-run.mjs', 'machine-reading.mjs', 'stdout-sync.mjs', 'test-plan.mjs', 'front-door-links.mjs', 'link-check.mjs', 'link-hosts.mjs', 'test-teardown.mjs']); // + the canon census and wave-run trios, and the room's wave-run numbers (09a)
console.log('lib roster drift:');
try {
  const onDisk = fs.readdirSync(path.join(repo, 'scripts', 'lib'))
    // A dot-prefixed name is this repo's own established convention for a
    // non-product per-pid temp fixture (`.cw-reqfold-probe-*`,
    // `.cw-reexport-hop-*`) — root-provenance.test.mjs excludes the same class
    // from its own walk for the same reason. Without this, a run of
    // config-load.test.mjs (which creates and finally-removes such a fixture
    // beside its target) races a concurrent verify.mjs and reddens the gate on
    // a file the codebase treats as transient. Measured: intermittent
    // `FAIL 1 lib(s) on disk but NOT in verify.mjs LIBS — .cw-reexport-hop-<pid>.mjs`.
    .filter((f) => f.endsWith('.mjs') && !f.startsWith('.') && !f.endsWith('.test.mjs') && !UNLISTED_OK.has(f));
  const unlisted = onDisk.filter((f) => !LIBS.includes(f));
  if (unlisted.length) fail(`${unlisted.length} lib(s) on disk but NOT in verify.mjs LIBS — ${unlisted.join(', ')}`);
  else ok(`every scripts/lib/*.mjs is on the LIBS roster (${onDisk.length} checked)`);
} catch (e) { fail(`lib roster drift: ${e.message}`); }

console.log('files:');
for (const [label, p] of [
  ['hooks/coalwash-conductor.js', path.join(repo, 'hooks', 'coalwash-conductor.js')],
  ['hooks/hooks.json', path.join(repo, 'hooks', 'hooks.json')],
  ['.claude-plugin/plugin.json', path.join(repo, '.claude-plugin', 'plugin.json')],
  ['.claude-plugin/marketplace.json', path.join(repo, '.claude-plugin', 'marketplace.json')],
  ['platform-configs/.coalwash.json', path.join(repo, 'platform-configs', '.coalwash.json')],
  ['skills/coalwash/SKILL.md', path.join(repo, 'skills', 'coalwash', 'SKILL.md')],
  ['skills/coalwash/references/method.md', path.join(repo, 'skills', 'coalwash', 'references', 'method.md')],
  ['skills/coalwash/references/platform-cc.md', path.join(repo, 'skills', 'coalwash', 'references', 'platform-cc.md')],
  ['commands/stats.md', path.join(repo, 'commands', 'stats.md')],
  ['commands/update.md', path.join(repo, 'commands', 'update.md')],
  ['LICENSE', path.join(repo, 'LICENSE')],
  ['NOTICE', path.join(repo, 'NOTICE')],
  ...LIBS.map((l) => [`scripts/lib/${l}`, path.join(repo, 'scripts', 'lib', l)]),
]) { try { fs.existsSync(p) ? ok(label) : fail(`${label} missing`); } catch (e) { fail(`${label}: ${e.message}`); } }

console.log('skill frontmatter:');
try {
  const skill = checkoutText(path.join(repo, 'skills', 'coalwash', 'SKILL.md'));
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skill);
  if (!fm) fail('SKILL.md has no frontmatter block');
  else if (/^name:\s*coalwash\s*$/m.test(fm[1])) ok("SKILL.md frontmatter name = 'coalwash'");
  else fail('SKILL.md frontmatter name is not coalwash');
} catch (e) { fail(`skill frontmatter: ${e.message}`); }

console.log('description length cap (skills + commands):');
// Skill-listing description cap: gate at 1024 = cross-platform-safe (agentskills.io / agnix);
// CC's own listing truncation is 1536 chars combined description+when_to_use
// (code.claude.com/docs/en/skills, verified 2026-07-16). USER standard 2026-07-16: never exceed.
const DESC_CAP = 1024;
function frontmatterField(text, key) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const lines = m[1].split(/\r?\n/);
  const i = lines.findIndex((l) => l.startsWith(key + ':'));
  if (i === -1) return null;
  let v = lines[i].slice(key.length + 1).trim();
  if (/^[>|][-+]?$/.test(v)) {
    const parts = [];
    for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]); j++) parts.push(lines[j].trim());
    return parts.join(' ');
  }
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  return v;
}
// Dynamic scan (skills/*/SKILL.md for any dir that has one, commands/*.md) so a
// new skill/command is covered without editing this gate.
const descTargets = [];
try {
  const skillsDir = path.join(repo, 'skills');
  if (fs.existsSync(skillsDir)) {
    for (const d of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const smd = path.join(skillsDir, d.name, 'SKILL.md');
      if (fs.existsSync(smd)) descTargets.push([`skills/${d.name}/SKILL.md`, smd, true]);
    }
  }
  const commandsDir = path.join(repo, 'commands');
  if (fs.existsSync(commandsDir)) {
    for (const f of fs.readdirSync(commandsDir)) {
      if (f.endsWith('.md')) descTargets.push([`commands/${f}`, path.join(commandsDir, f), false]);
    }
  }
} catch (e) { fail(`description target scan: ${e.message}`); }
for (const [label, p, isSkill] of descTargets) {
  try {
    const text = checkoutText(p);
    const len = (frontmatterField(text, 'description') || '').length + (frontmatterField(text, 'when_to_use') || '').length;
    if (isSkill && len === 0) fail(`${label}: frontmatter description missing/unparsed`);
    else if (len > DESC_CAP) fail(`${label}: description+when_to_use ${len} chars exceeds the ${DESC_CAP}-char cap`);
    else ok(`${label}: ${len} chars (cap ${DESC_CAP})`);
  } catch (e) { fail(`${label} description check: ${e.message}`); }
}

// board #64: DESC_CAP above only walked skill/command FRONTMATTER — the
// plugin's OWN description field in .claude-plugin/plugin.json (plain JSON,
// not YAML frontmatter) was never checked against the same cap at all.
// Non-string-but-truthy (123, {}, ['a']) must FAIL LOUD, not silently read as
// 0 chars and pass — that's the exact hole the exemplar's first draft had.
console.log('plugin.json description cap:');
try {
  let pjText = checkoutText(path.join(repo, '.claude-plugin', 'plugin.json'));
  if (pjText.charCodeAt(0) === 0xFEFF) pjText = pjText.slice(1);
  const pj = JSON.parse(pjText);
  if (typeof pj.description !== 'string') fail(`.claude-plugin/plugin.json: description is not a string (${pj.description === undefined ? 'missing' : typeof pj.description})`);
  else if (pj.description.length === 0) fail('.claude-plugin/plugin.json: description missing');
  else if (pj.description.length > DESC_CAP) fail(`.claude-plugin/plugin.json: description ${pj.description.length} chars exceeds the ${DESC_CAP}-char cap`);
  else ok(`.claude-plugin/plugin.json: ${pj.description.length} chars (cap ${DESC_CAP})`);
} catch (e) { fail(`.claude-plugin/plugin.json description check: ${e.message}`); }

console.log('version pins (.github issue templates):');
try {
  const pj = JSON.parse(checkoutText(path.join(repo, '.claude-plugin', 'plugin.json')));
  const tplDir = path.join(repo, '.github', 'ISSUE_TEMPLATE');
  let pins = 0;
  for (const name of fs.readdirSync(tplDir)) {
    const text = checkoutText(path.join(tplDir, name));
    for (const line of text.split(/\r?\n/)) {
      if (!line.includes('version-pin:')) continue;
      pins++;
      if (line.includes(`v${pj.version}`)) ok(`${name} version-pin quotes v${pj.version}`);
      else fail(`${name} version-pin line does not quote current v${pj.version}`);
    }
  }
  if (!pins) fail('no version-pin marker found in .github/ISSUE_TEMPLATE (expected in bug-report.yml)');
} catch (e) { fail(`version pins: ${e.message}`); }

console.log('plugin manifest:');
try {
  const pj = JSON.parse(checkoutText(path.join(repo, '.claude-plugin', 'plugin.json')));
  if (pj.name === 'coalwash') ok("plugin.json name = 'coalwash'"); else fail(`plugin.json name = '${pj.name}' (want 'coalwash')`);
  if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(pj.version || '')) ok(`plugin.json version '${pj.version}' is semver (pre-release accepted)`);
  else fail(`plugin.json version '${pj.version}' not semver`);
  if (pj.license === 'Apache-2.0') ok('plugin.json license = Apache-2.0'); else fail(`plugin.json license = '${pj.license}' (series license is Apache-2.0)`);
  const hj = checkoutText(path.join(repo, 'hooks', 'hooks.json'));
  if (hj.includes('${CLAUDE_PLUGIN_ROOT}/hooks/coalwash-conductor.js')) ok('hooks.json wires SessionStart via ${CLAUDE_PLUGIN_ROOT}/hooks');
  else fail('hooks.json does not wire ${CLAUDE_PLUGIN_ROOT}/hooks/coalwash-conductor.js');
} catch (e) { fail(`plugin manifest: ${e.message}`); }

console.log('marketplace.json:');
try {
  const mj = JSON.parse(checkoutText(path.join(repo, '.claude-plugin', 'marketplace.json')));
  if (mj.plugins?.[0]?.source === './plugin') ok('marketplace.json points at ./plugin');
  else fail(`marketplace.json plugins[0].source = '${mj.plugins?.[0]?.source}' (want './plugin')`);
  if (mj.plugins?.[0]?.version === undefined) ok('marketplace entry carries no version (plugin.json is the SSoT)');
  else fail('marketplace entry sets a version — remove it (plugin.json is the only version home)');
} catch (e) { fail(`marketplace.json: ${e.message}`); }

console.log('config (factory vs schema):');
try {
  // NOT the conductor's `lib()` — that one returns a URL STRING consumed by a
  // textual `import(lib(...))`, which classa-no-auto's literal harvest can see.
  // This helper PERFORMS the import, so `await lib('x')` has no textual
  // `import(` and is INVISIBLE to that scanner — tolerable only because
  // verify.mjs is outside the scan's auto closure. Never copy it into hooks/.
  const lib = (l) => import(pathToFileURL(path.join(repo, 'scripts', 'lib', l)).href);
  const { CONFIG_SCHEMA, validateConfig } = await lib('config-schema.mjs');
  const { stripJsonc } = await lib('jsonc.mjs');
  // 29n F470-e (T-D): read at the room's own config ceiling (config-load's MAX_CONFIG_BYTES). An absent, oversized or refused file
  // throws here, and the enclosing try reports it as a FAIL line: the gate never reads an unbounded file whole.
  const { MAX_CONFIG_BYTES, readRepoFileBounded } = await lib('config-load.mjs');
  const cfgPath = path.join(repo, 'platform-configs', '.coalwash.json');
  let c = readRepoFileBounded(cfgPath, path.dirname(cfgPath), MAX_CONFIG_BYTES);
  if (c === null) throw new Error(`platform-configs/.coalwash.json is absent, over the ${MAX_CONFIG_BYTES}-byte config ceiling, or refused`);
  if (c.charCodeAt(0) === 0xFEFF) c = c.slice(1);
  const cfg = JSON.parse(stripJsonc(c));
  const errors = validateConfig(cfg);
  if (!errors.length) ok('factory .coalwash.json valid against schema');
  else errors.forEach(fail);
  // Layer 3: the factory template carries EVERY key at its default.
  for (const spec of CONFIG_SCHEMA) {
    if (!(spec.key in cfg)) fail(`factory template missing key '${spec.key}'`);
    else if (JSON.stringify(cfg[spec.key]) !== JSON.stringify(spec.def)) fail(`factory '${spec.key}' = ${JSON.stringify(cfg[spec.key])} but schema default is ${JSON.stringify(spec.def)}`);
  }
  if (CONFIG_SCHEMA.every((s) => s.key in cfg && JSON.stringify(cfg[s.key]) === JSON.stringify(s.def))) ok('factory template carries every schema key at its default');
} catch (e) { fail(`factory config: ${e.message}`); }

console.log('config keys (ship-text vs schema):');
try {
  const lib = (l) => import(pathToFileURL(path.join(repo, 'scripts', 'lib', l)).href);
  const { CONFIG_SCHEMA, RETIRED_KEYS } = await lib('config-schema.mjs');
  const { checkConfigKeys } = await import(pathToFileURL(path.join(repo, 'scripts', 'config-keys.mjs')).href);
  // Surfaces are NAMED, never existsSync-filtered: a file that vanished must be
  // REPORTED as unreadable, not silently dropped into a smaller clean scan.
  const refsDir = path.join(repo, 'skills', 'coalwash', 'references');
  const cmdDir = path.join(repo, 'commands');
  const mdFiles = [
    'README.md', 'SECURITY.md', 'PRIVACY.md', 'CONTRIBUTING.md', 'INPUT-CONTRACT.md',
    path.join('skills', 'coalwash', 'SKILL.md'),
    ...fs.readdirSync(refsDir).filter((n) => n.endsWith('.md')).map((n) => path.join('skills', 'coalwash', 'references', n)),
    ...fs.readdirSync(cmdDir).filter((n) => n.endsWith('.md')).map((n) => path.join('commands', n)),
  ];
  const hookFiles = [path.join('hooks', 'coalwash-conductor.js')];
  // The Stop channel's `reason` text is built here, not in the conductor.
  const builderFiles = [path.join('scripts', 'lib', 'ask.mjs')];
  const r = checkConfigKeys({
    schema: CONFIG_SCHEMA,
    retiredKeys: RETIRED_KEYS,
    mdFiles, hookFiles, builderFiles,
    read: (p) => checkoutText(path.join(repo, p)), // a refused read throws its reason (config-keys names it); an absent file throws as the plain read did
  });
  for (const x of r.findings) { if (x.level === 'FAIL') fail(x.msg); }
  const skips = r.findings.filter((x) => x.level === 'SKIP');
  const hard = r.findings.filter((x) => x.level !== 'SKIP');
  const n = r.coverage.notice;
  // PRINT what the scan covered. A locator that matches nothing reports clean.
  const b = r.coverage.builder;
  ok(`L4 notice locator: ${n.lines} out.push( site(s) / ${n.total} lines, ${n.chars} chars across ${hookFiles.length} hook file(s)`);
  ok(`L5 builder locator: ${b.literals} string literal(s) across ${b.files} notice-builder file(s)`);
  if (!hard.length) {
    const q = r.coverage.blind ? 'every DETECTABLE config key' : 'every config key';
    ok(`${q} named in ${r.scanned} ship-text surface(s) resolves (${r.coverage.resolved} of ${r.coverage.candidates} candidates real, ${r.coverage.retiredSeen.length} retired-by-name: ${r.coverage.retiredSeen.join(', ') || 'none'}, ${skips.length} declared blind)`);
  }
} catch (e) { fail(`config keys: ${e.message}`); }

// POINTERS (CWK-075). Ship-text naming something unreachable from a clone. Sibling of
// the config-key gate above: same family, different resolver -- that one resolves KEYS
// against the schema, this one asks whether the thing a path NAMES is reachable.
//
// SURFACES: the 9 shipped ship-text files (walked, never existsSync-filtered -- an
// unreadable surface is REPORTED, never silently dropped into a smaller clean scan).
// Source comments, CHANGELOG.md and the plugin/ mirror are deliberately NOT walked,
// each with its measured reason in scripts/pointer-check.mjs.
console.log('pointers (ship-text vs the tree):');
try {
  // CWK-133: every git spawn in this gate gets its env from the ONE helper (an ambient GIT_DIR / GIT_INDEX_FILE from
  // a linked worktree's hook would otherwise decide which repository these two calls answer for). Dynamic, inside the
  // check that uses it: a missing helper is one FAIL line here, never a link-time crash (node/runtime.md §1).
  const { gitEnv } = await import('./lib/git-env.mjs'); // a literal specifier, so the git-spawn census reads where gitEnv comes from
  // The env is built INLINE at each spawn (not held in a variable) so the git-spawn census below can see it is the helper's.
  const lsAll = spawnSync('git', ['ls-files'], { cwd: repo, encoding: 'utf8', env: gitEnv(path.dirname(repo)), timeout: GIT_SPAWN_TIMEOUT_MS });
  if (lsAll.error?.code === 'ETIMEDOUT') {
    // A TIMED-OUT listing is a failure, never the "no git" skip below: git answered nothing, so nothing is proven either way.
    fail(`git ls-files timed out after ${GIT_SPAWN_TIMEOUT_MS} ms — cannot tell a tracked path from an untracked one`);
  } else if (lsAll.error || lsAll.status !== 0) {
    // A VISIBLE skip, never a silent carve-out: no git means no durability answer.
    console.log('  --   pointer check: git unavailable — cannot tell a tracked path from an untracked one; skipped');
  } else {
    const { checkPointers, deriveIgnoredRoots, classifyCheckIgnoreResult } = await import(pathToFileURL(path.join(repo, 'scripts', 'pointer-check.mjs')).href);
    const { projectConfigCandidates } = await import(pathToFileURL(path.join(repo, 'scripts', 'lib', 'config-load.mjs')).href);
    const { escapesRoot } = await import(pathToFileURL(path.join(repo, 'scripts', 'lib', 'repo-fs.mjs')).href); // the one first-segment rule, never a lexical startsWith
    const tracked = new Set(lsAll.stdout.split('\n').filter(Boolean));
    const trackedDirs = new Set();
    for (const f of tracked) {
      const parts = f.split('/');
      for (let i = 1; i < parts.length; i++) trackedDirs.add(parts.slice(0, i).join('/'));
    }

    // AGENT INSTALL HOMES, DERIVED from the tool's own candidate map rather than
    // enumerated, so the set cannot rot the day that order changes.
    const agentHomes = new Set();
    for (const c of projectConfigCandidates(repo, os.homedir())) {
      const raw = path.relative(repo, c); // escapesRoot reads the native separator, so it runs before the '/' rewrite
      if (!raw || escapesRoot(raw)) continue;
      const r = raw.split(path.sep).join('/');
      if (!r.includes('/')) continue;
      const first = r.split('/')[0];
      if (first.startsWith('.') && first.length > 1) agentHomes.add(first);
    }

    // OUR ROOTS — tracked names PLUS every top-level entry on disk. This set feeds the
    // SCOPE test only (does a token name something of ours at all), never the ignore
    // probe: the probe moved to a CITATION-derived set below at CWK-079 precisely
    // because a disk listing is a property of the machine running the gate. Keeping the
    // on-disk half here is deliberate and harmless — it can only WIDEN what is checked,
    // and a gitignored-but-present root now FAILs on the ignore branch before scope is
    // ever consulted.
    const topAll = fs.readdirSync(repo, { withFileTypes: true }).map((e) => e.name).filter((n) => n !== '.git');
    const ourRoots = new Set();
    for (const f of tracked) ourRoots.add(f.split('/')[0]);
    for (const n of topAll) ourRoots.add(n);

    const rel = (p) => path.relative(repo, p).split(path.sep).join('/');
    const walkMd = (dir, out = []) => {
      if (!fs.existsSync(dir)) return out;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walkMd(p, out);
        else if (e.name.endsWith('.md')) out.push(p);
      }
      return out;
    };
    // 29bs fire 590 §4: an absent surface keeps its meaning (null); a refused read (a link, a FIFO, an over-bound file) is a NAMED FAIL.
    const readOrNull = (p) => {
      if (!readCheckout) { fail(`cannot read ${path.relative(repo, p)}: the bounded checkout read is unavailable`); return null; }
      const o = readCheckout(p);
      if (o.buf) return o.buf.toString('utf8');
      if (!o.absent) fail(`cannot read ${path.relative(repo, p)}: ${o.why} (a refused checkout read is named, never compared)`);
      return null;
    };
    const surfaces = [];
    for (const f of [...walkMd(path.join(repo, 'skills')), ...walkMd(path.join(repo, 'commands'))]) {
      surfaces.push({ label: rel(f), text: readOrNull(f) });
    }
    // INPUT-CONTRACT.md is walked for the same reason block 2.9's config-key gate walks
    // it (same file, ~100 lines up): it is TRACKED, outward-facing ship-text a partner
    // builds against, moved out of a gitignored scratchpad at 455631c (board #21)
    // precisely so it could not drift unseen. Two gates in one file reading the same
    // surface set is the default; a divergence would need a stated reason, and there is
    // none — this list was simply narrower by one, unnamed, which is this gate's own
    // class one level up (a pass line reading as ship-text coverage while a tracked
    // ship-text surface goes unread).
    for (const d of ['README.md', 'SECURITY.md', 'CONTRIBUTING.md', 'PRIVACY.md', 'INPUT-CONTRACT.md']) {
      surfaces.push({ label: d, text: readOrNull(path.join(repo, d)) });
    }

    // IGNORED ROOTS, DERIVED FROM THE CITED PATHS (CWK-079). Must run AFTER `surfaces`
    // exists — the candidates it needs do not exist before that. The full reasoning, the
    // shape test it applies, and the CRLF deviation from the exemplar all live at the
    // function, not restated here: scripts/pointer-check.mjs, `deriveIgnoredRoots`.
    //
    // NAMED BOUND — FOREIGN-NAME COLLISION, open, not narrowed. The probe set is now fed
    // from every shape-qualified CITED first segment, so a citation describing the
    // SCANNED USER's own tree probes that name against OUR .gitignore; if a pattern of
    // ours ever shares it, a citation that was never ours to be wrong about FAILs as
    // "not reachable from a clone". Measured population on this tree today: ZERO of 17
    // shape-qualified first segments. EXPOSURE, which is the number that actually moves,
    // and it carries a PREDICATE this sentence used to leave unstated (INSPECT F1 —
    // "6 of 17 are ordinary one-word names" re-derives as 12 and reads as rotted):
    // 12 of the 17 are ordinary one-word names, and **6 of those 12 are also NOT ROOTS OF
    // OURS** — `TheColliery` `benchmarks` `memory` `projects` `references` `subagents`.
    // SIX is the exposure figure and the second half is why: this class is FOREIGN-name
    // collision, so a FAIL is only WRONG when the segment describes the scanned user's
    // tree rather than ours. A one-word name that IS one of our roots collides with our
    // own `.gitignore` on our own file, which is a true FAIL, not this class. So one
    // ordinary directory line added to `.gitignore` is all it takes for this class to
    // fire — on any of those six. Deliberately NOT narrowed —
    // any existence- or ourRoots-based test would re-open the exact vacuity this ticket
    // removes — and the miss is LOUD by design: a wrong FAIL names the file and the
    // token, unlike a dead citation falling silently out of scope.
    // CHECK-IGNORE'S OWN EXIT CONTRACT (r34 F1): 0 = something fed is ignored, 1 = nothing
    // is, ANYTHING ELSE = git could not answer. The runner used to read only `ci.error`, so
    // an unanswered probe returned '' — "0 gitignored" — and a citation under a gitignored
    // root fell out of scope and PASSED. Measured on a bare repository: `ls-files` still
    // answers from the index (so the no-git skip above never fires) while check-ignore exits
    // 128, "this operation must be run in a work tree".
    // A FAIL, not a named skip, and the difference from that no-git skip is the reason: with
    // no git the block asks nothing, so nothing false can pass; here git answered half the
    // question, and a skip would still end VERIFY: PASS with every gitignored citation
    // unjudged — the defect itself, printed politely. (CoalHearth 0413924 chose FAIL too.)
    let checkIgnoreFailure = null;
    const ign = deriveIgnoredRoots({
      surfaces,
      agentHomes,
      runCheckIgnore: (names) => {
        const ci = spawnSync('git', ['check-ignore', '-v', '--stdin'],
          { cwd: repo, encoding: 'utf8', env: gitEnv(path.dirname(repo)), timeout: GIT_SPAWN_TIMEOUT_MS, input: names.map((n) => n + '/').join('\n') + '\n' });
        // The verdict's classification lives in scripts/pointer-check.mjs (CWK2-060: a pipe error beside git's own exit is that exit).
        const verdict = classifyCheckIgnoreResult(ci);
        if (!verdict.ok) { checkIgnoreFailure = verdict.failure; return ''; }
        return verdict.stdout;
      },
    });
    const ignoredRoots = ign.ignored;

    const findings = checkPointers({
      surfaces,
      ourRoots,
      ignoredRoots,
      agentHomes,
      // Structural, never circular: does the token's FIRST SEGMENT exist beside the
      // citing file? That is what puts `references/method.md` in scope from its own
      // skill dir, where a repo-root-anchored rule skips it in silence.
      hasEntry: (relDir, name) => {
        try { return fs.existsSync(path.join(repo, relDir, name)); } catch { return false; }
      },
      resolve: (p) => (tracked.has(p) || trackedDirs.has(p) ? 'tracked'
        : fs.existsSync(path.join(repo, p)) ? 'untracked' : 'missing'),
    });
    // PRINT the derived enumeration. A set that comes back wrong (or empty) is the
    // failure mode this room was warned about, and it is invisible unless it is shown.
    // TWO COUNTS, NEVER ONE. `cited` is how many distinct first segments the surfaces
    // name and the shape test qualified; `probed` is how many of those actually reached
    // git after the agent homes were held out. One number standing for both is the
    // shape that let the old disk-derived set read as coverage while it measured the
    // caller's directory listing. The artefact count is printed whenever it is non-zero
    // rather than hidden: a checkout whose `.gitignore` is CRLF is not an error, but a
    // reader is owed the fact that rows were dropped.
    // An unanswered probe gets a FAIL and NO ok line: its "0 gitignored" would be a count of
    // nothing, and the resolution ok line below rests on the same set, so it is withheld too.
    if (checkIgnoreFailure) fail(`git check-ignore --stdin ${checkIgnoreFailure} — cannot tell which cited roots are gitignored, so no citation under one can be judged`);
    else ok(`gitignored-root citations: ${ign.cited.size} distinct first segment(s) cited and shape-qualified, ${ign.probed.length} probed through one git check-ignore call (${ign.homesPresent} of ${agentHomes.size} agent home(s) held out: ${[...agentHomes].sort().join(' ')}) — ${ignoredRoots.size} gitignored${ign.artefacts.length ? `, ${ign.artefacts.length} empty-pattern row(s) dropped (CRLF .gitignore)` : ''}`);
    const hard = findings.filter((f) => f.level !== 'SKIP');
    if (!hard.length && !checkIgnoreFailure) {
      ok(`every path this repo points at from ${surfaces.length} ship-text surface(s) (${findings.checked} in-scope citations) resolves to a TRACKED file — sections and symbols are NOT checked, see scripts/pointer-check.mjs`);
    }
    for (const f of findings) {
      if (f.level === 'SKIP') console.log('  --   ' + escapeControls(f.msg));
      else fail(f.msg);
    }
  }
} catch (e) { fail(`pointer check: ${e.message}`); }

// GIT SPAWNS (CWK-136). CWK-133 gave every fixture and gate one env helper (scripts/lib/git-env.mjs); this is the tripwire
// that keeps the NEXT git spawn from inheriting an ambient GIT_DIR / GIT_INDEX_FILE. A spawn passes only with an env the
// census reads as safe (the room's gitEnv(), or an allowlist built from named keys with GIT_CONFIG_NOSYSTEM: '1'); every
// other env, and a spawn with none, is a finding. It PRINTS its coverage: a census that matched nothing would report clean.
// Detection is the CANON census, scripts/lib/git-env-census.mjs (adopted by blob id from the .github canon, 09a; dynamic
// import, node/runtime.md 1); its grammar and named limits are in its header, and this room's blob pins are
// scripts/lib/git-env-pins.mjs, held by git-env-pins.test.mjs.
console.log("git spawn census (every git spawn under scripts/ takes the room's gitEnv() or an allowlist env the census reads whole):");
try {
  const { scanGitSpawns, collectScriptsMjs } = await import(pathToFileURL(path.join(repo, 'scripts', 'lib', 'git-env-census.mjs')).href);
  const { CENSUS_PINS } = await import(pathToFileURL(path.join(repo, 'scripts', 'lib', 'git-env-pins.mjs')).href);
  const census = scanGitSpawns(collectScriptsMjs(repo), CENSUS_PINS);
  for (const f of census.findings) fail(f);
  if (!census.calls) fail('git spawn census found NO git spawn under scripts/: the locator is dead, and a census that matches nothing reports clean');
  else if (!census.findings.length) ok(`${census.calls} git spawn call(s) across ${census.files} script file(s), ${census.safe} read safe; ${census.exempted} blob-pinned file(s) EXEMPT: see scripts/lib/git-env-pins.mjs`);
} catch (e) { fail(`git spawn census: ${e.message}`); }

console.log('libs (import check):');
for (const l of LIBS) {
  try { await import(pathToFileURL(path.join(repo, 'scripts', 'lib', l)).href); ok(`${l} imports`); }
  catch (e) { fail(`${l}: ${e.message}`); }
}

console.log('plugin/ dist (the clean CC plugin vs source SSoT):');
try {
  const { checkDist, DIST_ITEMS } = await import(pathToFileURL(path.join(repo, 'scripts', 'build-plugin.mjs')).href);
  const drift = checkDist();
  // Named FROM DIST_ITEMS, never retyped: the hand-written list said "bin" for a directory the dist has never shipped (CWK-120 row 16).
  if (!drift.length) ok(`plugin/ matches source (${DIST_ITEMS.map((i) => i.split(path.sep).join('/')).join(' + ')}); nothing else leaked`);
  else for (const d of drift) fail(d);
} catch (e) { fail(`plugin/ dist check: ${e.message}`); }

console.log(fails ? `\nVERIFY: FAIL (${fails})` : '\nVERIFY: PASS');
// CWK-071 (node/runtime.md §7): process.exitCode + a NATURAL exit, never
// process.exit() — which 'forces the process to exit as quickly as possible
// even with asynchronous operations pending, including I/O to process.stdout
// and process.stderr'. This gate prints its whole per-item report to stdout
// immediately above, so it is exactly the shape that would lose output.
// Fail-loud is UNCHANGED (§1.0: a gate must be able to exit non-zero) — only
// the mechanism moves.
process.exitCode = fails ? 1 : 0;
