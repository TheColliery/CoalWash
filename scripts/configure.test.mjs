// CWK-023 — the config CLI, hermetically. Every cell that touches the filesystem
// SPAWNS THE REAL FILE as a child with HOME/USERPROFILE and TEMP pointed at a
// throwaway tree, and asserts the exit code AND the state effect on disk. A
// configurator is a WRITER: an assertion about its stdout proves nothing about
// the file it was supposed to leave alone.
//
// THE CENTRAL PROPERTY, and the one the order made a requirement rather than a
// nicety: INVALID INPUT LEAVES THE FILE BYTE-IDENTICAL. It is proven with a
// sha256 taken before and after the failing run — never by reading the file back
// and eyeballing it, which cannot tell "unchanged" from "rewritten identically
// enough to look unchanged".
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CONFIG_SCHEMA } from './lib/config-schema.mjs';
import { quoteShownPath } from './lib/receipt.mjs';
import { flattenSchema, setPath, parseValue, firstWriteTarget } from './configure.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIGURE = path.join(HERE, 'configure.mjs');
const SELF = `node ${quoteShownPath(fs.realpathSync.native(CONFIGURE))}`;
const LEAVES = flattenSchema(CONFIG_SCHEMA).filter((r) => r.kind === 'leaf');

const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

/**
 * A throwaway HOME + a project root the loader will actually anchor on (CLAUDE.md
 * is one of config-load.mjs's own ROOT_MARKERS). Cleanup is registered the line
 * after allocation, before anything that can throw (scripts-quality.md §2).
 */
function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-configure-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# fixture project\n');
  return { root, home, proj };
}

function run(sb, args) {
  return spawnSync(process.execPath, [CONFIGURE, ...args], {
    cwd: sb.proj,
    encoding: 'utf8',
    env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, TEMP: sb.root, TMP: sb.root, TMPDIR: sb.root, CLAUDE_CONFIG_DIR: '' },
  });
}

const projCfg = (sb) => path.join(sb.proj, '.claude', 'coal', 'coalwash.json');

// ---------------------------------------------------------------- flattener

test('CWK-023: every schema LEAF gets a flag and no CONTAINER does — counted by an independent walk', () => {
  // Non-circular on purpose: this walk is written here, separately from
  // flattenSchema, over the same schema. Two implementations agreeing is a
  // differential; flattenSchema agreeing with itself would be nothing.
  let leaves = 0;
  const containers = [];
  const walk = (spec, name) => {
    if (spec.type === 'object') {
      containers.push(name);
      for (const [k, sub] of Object.entries(spec.fields)) walk(sub, `${name}.${k}`);
      return;
    }
    leaves++;
  };
  for (const s of CONFIG_SCHEMA) walk(s, s.key);

  assert.strictEqual(LEAVES.length, leaves, 'flattenSchema must emit exactly one row per settable leaf');
  const flags = new Set(LEAVES.map((r) => r.flagKey));
  for (const c of containers) assert.ok(!flags.has(c), `a container is not settable: ${c}`);
  assert.ok(containers.length >= 4, `the schema has nested containers to skip (found ${containers.length})`);
});

test("CWK-023: the DOTTED spelling is verbatim, including this room's DEPTH-3 keys", () => {
  const flags = new Set(LEAVES.map((r) => r.flagKey));
  // CoalHearth's 6c0ccc3 ruling: the flag IS the key. A flat `--pileTok` would be
  // a second user-visible spelling of a key config-keys.mjs tracks dotted.
  for (const k of [
    'language',
    'retier.armPct',
    'estate.deleteCold',
    'estate.digCrush.singleFileTok',
    'estate.digCrush.pileTok',
    'estate.digCrush.fileCount',
    'estate.runBudget.maxSessionsPerRun',
    'estate.runBudget.maxBytesPerRun',
  ]) assert.ok(flags.has(k), `missing dotted flag --${k}`);
  // The depth-2 exemplar's splitter would have produced these instead.
  for (const k of ['singleFileTok', 'pileTok', 'digCrush', 'runBudget']) {
    assert.ok(!flags.has(k), `a bare/undotted spelling leaked into the flag set: --${k}`);
  }
});

// ------------------------------------------------------------- proto guard

test('CWK-023: setPath REFUSES a prototype-poisoning segment at either depth', () => {
  for (const segs of [['__proto__'], ['estate', '__proto__'], ['constructor'], ['a', 'prototype']]) {
    assert.throws(() => setPath({}, segs, 1), /refusing to write/, segs.join('.'));
  }
  assert.strictEqual({}.polluted, undefined, 'Object.prototype must be untouched');
});

// ------------------------------------------------------------------ values

test('CWK-023: a bandmap flag may name ONE band and the other keeps its value', () => {
  const spec = CONFIG_SCHEMA.find((s) => s.key === 'exercisePerBand');
  const r = parseValue('exercisePerBand', spec, 'full=quick', { obese: 'quick', full: 'full' });
  assert.deepStrictEqual(r.value, { obese: 'quick', full: 'quick' });
  // A band the schema does not declare is refused, not silently written.
  assert.match(parseValue('exercisePerBand', spec, 'lean=quick', undefined).error || '', /no band 'lean'/);
});

test('CWK-023: a stringList clears with "" and rejects nothing else silently', () => {
  const spec = CONFIG_SCHEMA.find((s) => s.key === 'managedPaths');
  assert.deepStrictEqual(parseValue('managedPaths', spec, '', undefined).value, []);
  assert.deepStrictEqual(parseValue('managedPaths', spec, 'a/b, c/d', undefined).value, ['a/b', 'c/d']);
});

// ------------------------------------------------------- first-write target

test('CWK-023: a first write lands in an agent dir the project ALREADY has, never a planted .claude', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.join(sb.proj, '.agents'), { recursive: true });
  const target = firstWriteTarget(sb.proj, sb.home);
  assert.ok(target.includes(`.agents${path.sep}coal`), `expected the existing .agents dir, got ${target}`);
  // With no agent dir at all, the loader's own candidate[0] is the answer.
  const bare = path.join(sb.root, 'bare');
  fs.mkdirSync(bare, { recursive: true });
  fs.writeFileSync(path.join(bare, 'CLAUDE.md'), '#\n');
  assert.ok(firstWriteTarget(bare, sb.home).includes(`.claude${path.sep}coal`));
});

// UMB-133 hole (2): the candidate list grew a second legacy entry
// (`.claude/.coalwash.json`). `firstWriteTarget`'s existing `basename !==
// 'coal'` check already excludes ANY non-canonical candidate by SHAPE, not by
// a hand-enumerated list of legacy paths -- so it should skip the new one for
// the same reason it already skips the root legacy, with no code change owed
// here. Proven, not merely read: an EXISTING nested-legacy file at
// `.claude/.coalwash.json` (the file the writer would plant a SECOND config
// into if this check ever narrowed) still routes a first write to the
// candidate the project ALREADY has, never to the legacy address itself.
test('CWK-023: firstWriteTarget skips BOTH legacy shapes even when the nested one already exists -- never plants a second config beside it', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.join(sb.proj, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(sb.proj, '.claude', '.coalwash.json'), '{}\n');
  const target = firstWriteTarget(sb.proj, sb.home);
  // MESSAGE CORRECTED (UMB-133 INSPECT F3): this pins `firstWriteTarget`'s own
  // SHAPE check and nothing else. It does NOT say where a real run writes --
  // with this fixture's file on disk the production path never calls this
  // function at all (`configure.mjs`: writePath = exists(found) ? found :
  // firstWriteTarget(...)), so the composed behaviour is the NEXT test's, not
  // this one's. The old message claimed the composed property and this
  // assertion could not carry it.
  assert.ok(target.includes(`.claude${path.sep}coal${path.sep}coalwash.json`),
    `firstWriteTarget must return the canonical .claude/coal/coalwash.json for a project with no config anywhere, never either legacy address; got ${target}`);
  assert.notStrictEqual(target, path.join(sb.proj, '.claude', '.coalwash.json'));
});

// UMB-133 INSPECT F3, the COMPOSED half -- the claim the unit above cannot
// reach. `README.md`'s promise is that a config sitting at either LEGACY path
// is written back THERE, never moved, and this unit is what newly extended
// that promise to the nested shape, so it is precisely the claim that owes a
// test. This spawns the REAL writer rather than calling a helper: the
// discriminator lives in configure.mjs's own `exists(found) ? found :
// firstWriteTarget(...)` line, which no test of `firstWriteTarget` can see.
test('CWK-023: a real write with a NESTED legacy present lands IN that legacy and creates no canonical file -- the config is never silently relocated', (t) => {
  const sb = sandbox(t);
  const nested = path.join(sb.proj, '.claude', '.coalwash.json');
  fs.mkdirSync(path.join(sb.proj, '.claude'), { recursive: true });
  fs.writeFileSync(nested, `${JSON.stringify({ language: 'en' }, null, 2)}\n`);

  const r = run(sb, ['--fileMaxSizeKb', '31']);
  assert.strictEqual(r.status, 0, r.stderr);

  const after = JSON.parse(fs.readFileSync(nested, 'utf8'));
  assert.strictEqual(after.fileMaxSizeKb, 31, 'the key must land in the legacy file the loader actually reads');
  assert.strictEqual(after.language, 'en', 'the pre-existing content must survive the write');
  assert.ok(!fs.existsSync(projCfg(sb)),
    'no canonical file may appear: a silent relocation would leave the user with two configs, one of which the loader stops reading');
});

// ----------------------------------------------------------------- the CLI

test('CWK-023: --help exits 0, is generated from the schema, and names --global', (t) => {
  const sb = sandbox(t);
  const r = run(sb, ['--help']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /--estate\.digCrush\.pileTok/, 'a depth-3 flag must appear in the generated help');
  assert.match(r.stdout, /--global/);
  assert.ok(!fs.existsSync(projCfg(sb)), '--help must write nothing');
});

test('CWK-023: a DEPTH-3 set writes only that path and leaves its siblings absent', (t) => {
  const sb = sandbox(t);
  const r = run(sb, ['--estate.digCrush.pileTok', '60000']);
  assert.strictEqual(r.status, 0, r.stderr);
  const cfg = JSON.parse(fs.readFileSync(projCfg(sb), 'utf8'));
  assert.deepStrictEqual(cfg, { estate: { digCrush: { pileTok: 60000 } } },
    'a minimal write, not a materialized default tree — clampedRead fills the rest at read time');
});

test('CWK-023: a set PRESERVES the sibling keys already in the file', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.dirname(projCfg(sb)), { recursive: true });
  fs.writeFileSync(projCfg(sb), JSON.stringify({ language: 'th', estate: { deleteCold: false, digCrush: { fileCount: 9 } } }, null, 2) + '\n');
  const r = run(sb, ['--estate.digCrush.pileTok', '60000']);
  assert.strictEqual(r.status, 0, r.stderr);
  const cfg = JSON.parse(fs.readFileSync(projCfg(sb), 'utf8'));
  assert.strictEqual(cfg.language, 'th');
  assert.strictEqual(cfg.estate.deleteCold, false);
  assert.strictEqual(cfg.estate.digCrush.fileCount, 9, 'a sibling under the same nested block must survive');
  assert.strictEqual(cfg.estate.digCrush.pileTok, 60000);
});

test('CWK-023: an OUT-OF-RANGE value exits non-zero and leaves the file BYTE-IDENTICAL', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.dirname(projCfg(sb)), { recursive: true });
  fs.writeFileSync(projCfg(sb), JSON.stringify({ language: 'th' }, null, 2) + '\n');
  const before = sha(projCfg(sb));
  // 300000 is past estate.digCrush.pileTok's own max (200000).
  const r = run(sb, ['--estate.digCrush.pileTok', '300000']);
  assert.notStrictEqual(r.status, 0, `invalid input must exit non-zero\n${r.stdout}`);
  assert.match(r.stderr, /Nothing was written/);
  assert.strictEqual(sha(projCfg(sb)), before, 'the config must be byte-identical after a rejected run');
});

test('CWK-023: one bad flag in a multi-flag run rejects the WHOLE run — no half-applied config', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.dirname(projCfg(sb)), { recursive: true });
  fs.writeFileSync(projCfg(sb), JSON.stringify({ language: 'th' }, null, 2) + '\n');
  const before = sha(projCfg(sb));
  const r = run(sb, ['--quickVsFull', 'full', '--updateCheckDays', '9999']);
  assert.notStrictEqual(r.status, 0, r.stdout);
  assert.strictEqual(sha(projCfg(sb)), before, 'the VALID half of the run must not land either');
});

test('CWK-023: an unrecognized flag exits non-zero and writes nothing at all', (t) => {
  const sb = sandbox(t);
  const r = run(sb, ['--noSuchKey', 'x']);
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /Unrecognized option/);
  assert.ok(!fs.existsSync(projCfg(sb)), 'a rejected run must not create a config file');
});

test('CWK-023: a RETIRED key is refused BY NAME, and an existing one in the file survives a write', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.dirname(projCfg(sb)), { recursive: true });
  fs.writeFileSync(projCfg(sb), JSON.stringify({ forceMode: 'off' }, null, 2) + '\n');
  const before = sha(projCfg(sb));

  const refused = run(sb, ['--forceMode', 'off']);
  assert.notStrictEqual(refused.status, 0);
  assert.match(refused.stderr, /RETIRED key/, 'the refusal must name the retirement, not read as an unknown flag');
  assert.strictEqual(sha(projCfg(sb)), before);

  // Read-tolerated means read-tolerated: a legacy key already on disk is written
  // back untouched rather than being dropped by the tool that refuses to SET it.
  const ok = run(sb, ['--language', 'en']);
  assert.strictEqual(ok.status, 0, ok.stderr);
  const cfg = JSON.parse(fs.readFileSync(projCfg(sb), 'utf8'));
  assert.strictEqual(cfg.forceMode, 'off');
  assert.strictEqual(cfg.language, 'en');
});

test('CWK-023: --global writes the global layer where the LOADER looks for it', (t) => {
  const sb = sandbox(t);
  const r = run(sb, ['--global', '--updateMode', 'auto']);
  assert.strictEqual(r.status, 0, r.stderr);
  const g = path.join(sb.home, '.claude', '.coalwash.json');
  assert.ok(fs.existsSync(g), `expected the global config at ${g}`);
  assert.strictEqual(JSON.parse(fs.readFileSync(g, 'utf8')).updateMode, 'auto');
  assert.ok(!fs.existsSync(projCfg(sb)), '--global must not also write the project layer');
});

test('CWK-023: a MALFORMED existing config is reported, never silently overwritten', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.dirname(projCfg(sb)), { recursive: true });
  fs.writeFileSync(projCfg(sb), '{ this is not json\n');
  const before = sha(projCfg(sb));
  const r = run(sb, ['--language', 'en']);
  assert.notStrictEqual(r.status, 0);
  assert.strictEqual(sha(projCfg(sb)), before, 'refusing beats rebuilding: the user’s bytes are still there to fix');
});

// ---------------------------------------------------------------------------
// r32 FINDINGS-BACK — F-R32-2 [HIGH] and F-R32-4 [LOW].
// ---------------------------------------------------------------------------

// Deny a FILE's CONTENT while its PATH still resolves. Same capability the
// (a)-fork cell needs in class-b.test.mjs, and deliberately NOT imported from
// there: a test helper crossing test files is a shared fixture with two owners,
// and this one has to live where the CLI's own cells are. The acceptance test is
// both halves — the read must throw AND the path must still exist — because a
// helper that also broke the path would be testing a different finding.
//
// (RD) alone, never (RX): (RX) removes Read AND Execute and takes resolution
// down with it, which is the state this finding is NOT about.
function makeUnreadableFile(target) {
  const attempts = [
    () => { const m = fs.statSync(target).mode; fs.chmodSync(target, 0o000); return () => { try { fs.chmodSync(target, m); } catch { /* best effort */ } }; },
    () => {
      const who = process.env.USERNAME || process.env.USER || '';
      if (!who) return null;
      spawnSync('icacls', [target, '/deny', who + ':(RD)'], { stdio: 'ignore' });
      return () => { try { spawnSync('icacls', [target, '/remove:d', who], { stdio: 'ignore' }); } catch { /* best effort */ } };
    },
  ];
  for (const attempt of attempts) {
    let restore = null;
    try { restore = attempt(); } catch { restore = null; }
    if (!restore) continue;
    let threw = false;
    try { fs.readFileSync(target, 'utf8'); } catch { threw = true; }
    if (threw && fs.existsSync(target)) return restore;
    restore();
  }
  return null;
}

test('F-R32-2: an UNREADABLE existing config is REFUSED, never rebuilt from nothing over the top of it', (t) => {
  const sb = sandbox(t);
  let restore = null;
  try {
    // Probe FIRST, on a throwaway, before any assertion (ONE SKIPPABLE LEG).
    const probe = path.join(sb.proj, 'probe-deny.json');
    fs.writeFileSync(probe, '{}');
    const probeUndo = makeUnreadableFile(probe);
    if (!probeUndo) {
      t.skip('this volume/account cannot deny a FILE READ while leaving the file present — the arm would be vacuous');
      return;
    }
    probeUndo();

    const cfgFile = projCfg(sb);
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    const original = JSON.stringify({ fileMaxSizeKb: 40, language: 'th', quickVsFull: 'full' }, null, 2) + '\n';

    // CONTROL — the identical command on a READABLE config keeps every key.
    fs.writeFileSync(cfgFile, original);
    const okRun = run(sb, ['--updateCheckDays', '30']);
    assert.strictEqual(okRun.status, 0, okRun.stderr);
    const kept = Object.keys(JSON.parse(fs.readFileSync(cfgFile, 'utf8'))).sort();
    assert.deepStrictEqual(kept, ['fileMaxSizeKb', 'language', 'quickVsFull', 'updateCheckDays'],
      'CONTROL: a readable config keeps its other keys — without this the arm below proves nothing');

    // ARM — same command, read denied. The file must come back byte-identical.
    fs.writeFileSync(cfgFile, original);
    const before = sha(cfgFile);
    restore = makeUnreadableFile(cfgFile);
    assert.ok(restore, 'the probe said this box CAN deny a file read, so this must not fail');
    const denied = run(sb, ['--updateCheckDays', '30']);
    restore();
    restore = null;

    assert.notStrictEqual(denied.status, 0,
      'an existing config that cannot be READ must not be treated as ABSENT: ' + denied.stdout);
    assert.doesNotMatch(denied.stdout, /Successfully updated/,
      'it must not report success over a file it could not read');
    assert.strictEqual(sha(cfgFile), before,
      'the user KEYS must survive byte-for-byte — the whole contract of this tool is that a failed run changes nothing');
  } finally {
    if (restore) restore();
  }
});

test('F-R32-4: an unrecognized flag does not swallow the NEXT FLAG as its value', (t) => {
  const sb = sandbox(t);
  const r = run(sb, ['--nosuchkey', '--language', 'en']);
  assert.notStrictEqual(r.status, 0);
  const unrecognized = r.stderr.split(/\r?\n/).filter((l) => /Unrecognized option/.test(l));
  assert.strictEqual(unrecognized.length, 1,
    'exactly ONE unrecognized flag was typed; a second error names a token the user never typed as a flag: ' + JSON.stringify(unrecognized));
  assert.match(unrecognized[0], /--nosuchkey/);
  assert.doesNotMatch(r.stderr, /Unrecognized option 'en'/,
    "'en' is the VALUE of --language and must never be reported as a flag");
  assert.ok(!fs.existsSync(projCfg(sb)), 'a rejected run still writes nothing');
});

// ---------------------------------------------------------------------------
// r32 FINDINGS-BACK — F-R32-3 [MED]. The head ruled WARN, not REFUSE: the clamp
// is a READ-side security property, not a write-side prohibition, and a project
// value is legitimately meaningful the moment the user's global stance changes.
// So the write proceeds and the CLI must say what will actually be READ.
// ---------------------------------------------------------------------------

test('F-R32-3: a project write no read will honour is NAMED, with the effective value and --global', (t) => {
  const sb = sandbox(t);
  const r = run(sb, ['--writeGuard', 'off']);

  // The write itself still happens — the ruling is WARN, not REFUSE.
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(projCfg(sb), 'utf8')).writeGuard, 'off',
    'the ruling is WARN: the value the user asked for is still written to their file');

  const out = r.stdout + r.stderr;
  assert.match(out, /writeGuard/, 'the warning must name the KEY');
  assert.match(out, /"on"/, 'the warning must name the EFFECTIVE value every read returns');
  assert.match(out, /--global/, 'the warning must point at the path that DOES take effect');
  assert.doesNotMatch(r.stdout, /Successfully updated configuration/,
    'the success line must stop overstating when a key it just wrote will not be read at that value');
});

test('F-R32-3 CONTROL: an UNCLAMPED key is written, honoured, and NOT warned about', (t) => {
  const sb = sandbox(t);
  // Without this control the cell above would pass just as well against a CLI
  // that warned on every key — which would be a different defect, not a fix.
  const r = run(sb, ['--language', 'th']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(projCfg(sb), 'utf8')).language, 'th');
  assert.match(r.stdout, /Successfully updated configuration/,
    'an honoured write keeps the plain success line');
  assert.doesNotMatch(r.stdout + r.stderr, /will NOT be read/,
    'a key nothing clamps must draw no warning at all');
});

test('F-R32-3: --global IS honoured, so the warning fires on the PROJECT path only', (t) => {
  const sb = sandbox(t);
  const r = run(sb, ['--global', '--writeGuard', 'off']);
  assert.strictEqual(r.status, 0, r.stderr);
  const g = path.join(sb.home, '.claude', '.coalwash.json');
  assert.strictEqual(JSON.parse(fs.readFileSync(g, 'utf8')).writeGuard, 'off');
  assert.doesNotMatch(r.stdout + r.stderr, /will NOT be read/,
    'the global layer is where a consent-bearing key DOES take effect — warning here would be false');
  assert.match(r.stdout, /Successfully updated configuration/);
});

// A value the hint prints is printed only when a shell reads it as one plain word; otherwise the hint names the value above.
test('a value a shell would read is not printed in the --global hint', (t) => {
  const sb = sandbox(t);
  const dest = path.join(sb.home, 'x$(touch PWNED)');
  const r = run(sb, ['--estate.archiveDir', dest]);
  assert.strictEqual(r.status, 0, r.stderr);
  const out = r.stdout + r.stderr;
  const hint = out.split('\n').find((l) => l.includes(`${SELF} --global --estate.archiveDir`));
  assert.ok(hint, out);
  assert.ok(!hint.includes('$(touch'), 'the hint prints no value a shell would read: ' + hint);
  assert.ok(hint.includes('<the value above>'), 'the hint points at the value above instead: ' + hint);
});

// CWK-137 D3: `estate.archiveDir` is read from the GLOBAL layer only, so a PROJECT write of it is ignored by every reader. The
// F-R32-3 machinery above already notices (it compares the written value with the loader's own merged read); what it said
// about WHY was the consent-clamp story ("safer-value-wins"), which is false for this key: nothing here is safer or weaker, the
// project layer simply has no say in where a user's transcripts are archived. The write still proceeds (WARN, not REFUSE).
test('CWK-137 D3: a PROJECT write of estate.archiveDir is named as ignored, for the RIGHT reason (global-only, not the consent clamp)', (t) => {
  const sb = sandbox(t);
  const dest = path.join(sb.home, 'my-archive');
  const r = run(sb, ['--estate.archiveDir', dest]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(projCfg(sb), 'utf8')).estate.archiveDir, dest, 'WARN, not REFUSE: the value is still written');
  const out = r.stdout + r.stderr;
  assert.match(out, /estate\.archiveDir will NOT be read at the value you set/, 'the warning names the KEY');
  assert.match(out, /GLOBAL config only/, 'and states the real reason');
  assert.doesNotMatch(out, /SAFER-VALUE-WINS|consent-bearing/, 'the consent-clamp explanation is false for this key and must not be printed');
  assert.match(out, /--global --estate\.archiveDir/, 'and points at the path that DOES take effect');
  assert.doesNotMatch(out, /every read returns: undefined/, 'an unset effective value reads as unset, never the word "undefined"');
  assert.doesNotMatch(r.stdout, /Successfully updated configuration/);
});

// R14 bounce 1 (E1): a PROJECT value of estate.purgeAfterDays or an estate.runBudget field may only LOWER the user's own (config-load.mjs
// mergeObjectKey). The F-R32-3 machinery notices a write the loader will not honor; the consent-clamp story it tells ("safer-value-wins")
// is the wrong reason for these keys (nothing here is a consent value), so each is named for its own reason. WARN, not REFUSE.
test('R14 E1: a PROJECT write above the user\'s bound (purgeAfterDays, a runBudget field) is named as bounded, for the RIGHT reason, and a LOWER write warns nothing', (t) => {
  const sb = sandbox(t);
  const up = run(sb, ['--estate.purgeAfterDays', '36500']);
  assert.strictEqual(up.status, 0, up.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(projCfg(sb), 'utf8')).estate.purgeAfterDays, 36500, 'WARN, not REFUSE: the value is still written');
  const out = up.stdout + up.stderr;
  assert.match(out, /estate\.purgeAfterDays will NOT be read at the value you set/);
  assert.match(out, /may only bring the cold boundary earlier/, 'the real reason for this key');
  assert.doesNotMatch(out, /SAFER-VALUE-WINS|consent-bearing/, 'the consent-clamp explanation is false for this key');
  assert.match(out, /--global --estate\.purgeAfterDays/, 'and points at the layer that DOES take effect');
  const rb = run(sb, ['--estate.runBudget.maxSessionsPerRun', '100000']);
  assert.strictEqual(rb.status, 0, rb.stderr);
  const rbOut = rb.stdout + rb.stderr;
  assert.match(rbOut, /estate\.runBudget\.maxSessionsPerRun will NOT be read at the value you set/);
  assert.match(rbOut, /may only LOWER a work limit/);
  assert.doesNotMatch(rbOut, /SAFER-VALUE-WINS|consent-bearing/);
  const down = run(sb, ['--estate.runBudget.maxSessionsPerRun', '10']);
  assert.strictEqual(down.status, 0, down.stderr);
  assert.doesNotMatch(down.stdout + down.stderr, /will NOT be read/, 'a value at or below the default is honored: no warning');
});

test('R14 bounce 2 (F-R14-6): a PROJECT write of estate.compressAfterDays below the user\'s bound is named as bounded, for the RIGHT reason (it may only keep sessions active longer), and a RAISE warns nothing', (t) => {
  const sb = sandbox(t);
  const low = run(sb, ['--estate.compressAfterDays', '1']);
  assert.strictEqual(low.status, 0, low.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(projCfg(sb), 'utf8')).estate.compressAfterDays, 1, 'WARN, not REFUSE: the value is still written');
  const out = low.stdout + low.stderr;
  assert.match(out, /estate\.compressAfterDays will NOT be read at the value you set/);
  assert.match(out, /may only keep sessions active longer/, 'the real reason for this key');
  assert.doesNotMatch(out, /SAFER-VALUE-WINS|consent-bearing/, 'the consent-clamp explanation is false for this key');
  assert.match(out, /--global --estate\.compressAfterDays/, 'and points at the layer that DOES take effect');
  const high = run(sb, ['--estate.compressAfterDays', '60']);
  assert.strictEqual(high.status, 0, high.stderr);
  assert.doesNotMatch(high.stdout + high.stderr, /will NOT be read/, 'a raise above the default is honored: no warning');
});

// R18 (owner sheet BB-5 = (a)): the clamp on both removal edges holds whether or not the user's own estate.deleteCold is true, so a
// PROJECT write past the user's bound warns with deleteCold on too, and the printed reason no longer states a consented exception.
test('R18 BB-5: with the user\'s own deleteCold true a PROJECT write past the bound (purgeAfterDays raise, compressAfterDays lower) still warns, and the reason says it holds whether or not deleteCold is true', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.join(sb.home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(sb.home, '.claude', '.coalwash.json'), JSON.stringify({ estate: { deleteCold: true, purgeAfterDays: 90, compressAfterDays: 30 } }));
  const up = run(sb, ['--estate.purgeAfterDays', '36500']);
  assert.strictEqual(up.status, 0, up.stderr);
  const upOut = up.stdout + up.stderr;
  assert.match(upOut, /estate\.purgeAfterDays will NOT be read at the value you set/, 'deleteCold true: the raise is still bounded');
  assert.match(upOut, /may only bring the cold boundary earlier \(at or below your own purgeAfterDays; 0, "never cold", counts as the highest\), whether or not estate\.deleteCold is true in your own config,/);
  assert.doesNotMatch(upOut, /While estate\.deleteCold is not true/, 'the consented exception is no longer stated');
  const low = run(sb, ['--estate.compressAfterDays', '1']);
  assert.strictEqual(low.status, 0, low.stderr);
  const lowOut = low.stdout + low.stderr;
  assert.match(lowOut, /estate\.compressAfterDays will NOT be read at the value you set/, 'deleteCold true: the lower value is still bounded');
  assert.match(lowOut, /may only keep sessions active longer \(at or above your own compressAfterDays\), whether or not estate\.deleteCold is true in your own config,/);
  assert.doesNotMatch(lowOut, /While estate\.deleteCold is not true/, 'the consented exception is no longer stated');
});

test('CWK-137 D3: --global estate.archiveDir IS honoured, so no warning fires', (t) => {
  const sb = sandbox(t);
  const dest = path.join(sb.home, 'my-archive');
  const r = run(sb, ['--global', '--estate.archiveDir', dest]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(sb.home, '.claude', '.coalwash.json'), 'utf8')).estate.archiveDir, dest);
  assert.doesNotMatch(r.stdout + r.stderr, /will NOT be read/);
  assert.match(r.stdout, /Successfully updated configuration/);
});

// r34c C: the main-module guard compared import.meta.url (Node resolves the entry file to its
// REALPATH) with argv[1] (the path it was invoked by). Through a symlink or a junction the two
// differ and main() never ran: exit 0, no output, and no config written. A host that cannot
// make a directory junction skips.
test('r34c C: invoked through a directory junction, configure.mjs still runs (--help prints the help)', (t) => {
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-configure-junction-'));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true })); // rmSync does not follow a junction (probed)
  const link = path.join(holder, 'scripts-link');
  try {
    fs.symlinkSync(path.dirname(fileURLToPath(import.meta.url)), link, 'junction');
  } catch (e) {
    return t.skip(`cannot create a junction or directory symlink on this host (${e.code || e.message})`);
  }
  const r = spawnSync(process.execPath, [path.join(link, 'configure.mjs'), '--help'],
    { cwd: holder, encoding: 'utf8', env: { ...process.env, HOME: holder, USERPROFILE: holder } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /CoalWash Configurator Utility/, `through the junction: output ${JSON.stringify(r.stdout + r.stderr)}`);
});

// CWK-137: the project write goes through writeRepoFile, contained in the project root.
// The project's `.claude/coal` directory is a link to a directory OUTSIDE the project;
// the write is refused loudly and the outside directory keeps exactly its one file.
test('CWK-137: a project config write whose directory links OUTSIDE the project is REFUSED, and the outside file is untouched', (t) => {
  const sb = sandbox(t);
  const outside = path.join(sb.root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep me\n');
  fs.mkdirSync(path.join(sb.proj, '.claude'));
  try {
    fs.symlinkSync(outside, path.join(sb.proj, '.claude', 'coal'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    return t.skip(`cannot create a directory link on this host (${e.code || e.message})`);
  }
  const before = sha(path.join(outside, 'keep.txt'));
  const r = run(sb, ['--fileMaxSizeKb', '31']);
  assert.strictEqual(r.status, 1, `exit ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /\[refused\]/, 'the refusal is loud');
  assert.match(r.stderr, /nothing was written/);
  assert.deepStrictEqual(fs.readdirSync(outside), ['keep.txt'], 'no config and no temp file lands in the outside directory');
  assert.strictEqual(sha(path.join(outside, 'keep.txt')), before);
});

// CWK2-048: the project write refuses a link on the way WHEREVER it points. `.claude` is a junction to a folder INSIDE the
// project (fire 77 leg E: the old write landed at proj/inner/coal/coalwash.json); now the run is refused and nothing is made there.
test('CWK2-048: a project config write whose `.claude` links to a folder INSIDE the project is REFUSED, and nothing is made in that folder', (t) => {
  const sb = sandbox(t);
  const inner = path.join(sb.proj, 'inner');
  fs.mkdirSync(inner);
  try {
    fs.symlinkSync(inner, path.join(sb.proj, '.claude'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    return t.skip(`cannot create a directory link on this host (${e.code || e.message})`);
  }
  const r = run(sb, ['--language', 'en']);
  assert.strictEqual(r.status, 1, `exit ${r.status}: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /\[refused\]/, 'the refusal is loud');
  assert.match(r.stderr, /nothing was written/);
  // L83-1: the advice names the FOLDER the walk refused, never the config file (an honest dotfile-layout user must be told what to fix)
  assert.ok(r.stderr.includes(`Replace the link or file at ${path.join(sb.proj, '.claude')} with a real folder`), `the advice names the folder: ${r.stderr}`);
  assert.doesNotMatch(r.stderr, /Replace it with a regular file/, 'and does not send the user to the config file');
  assert.deepStrictEqual(fs.readdirSync(inner), [], 'no `coal` folder and no config appear in the folder the link names');
});

// R86-1 (RE-INSPECT 86): EVERY refusal whose cause is a FOLDER on the way names that folder, with advice true for its cause.
// C1: `.claude` a link that resolves OUTSIDE the project (refused by the containment check, before the walk). C7: `.claude` a
// dangling link. MK: `.claude` a real folder that an ACL forbids adding a subfolder to (Windows icacls, probed, visible skip).
function cfgFolderLeg(t, plant) {
  const sb = sandbox(t);
  const outside = path.join(sb.root, 'outside');
  fs.mkdirSync(outside);
  try { plant(sb, outside); } catch (e) { return t.skip(`cannot create a directory link on this host (${e.code || e.message})`); }
  return { sb, outside };
}
test('R86-1: a project config write whose `.claude` links OUTSIDE the project names that link in the advice, and nothing lands outside', (t) => {
  const leg = cfgFolderLeg(t, (sb, outside) => fs.symlinkSync(outside, path.join(sb.proj, '.claude'), process.platform === 'win32' ? 'junction' : 'dir'));
  if (!leg) return;
  const r = run(leg.sb, ['--language', 'en']);
  assert.strictEqual(r.status, 1, `exit ${r.status}: ${r.stdout}${r.stderr}`);
  assert.ok(r.stderr.includes(`Replace the link or file at ${path.join(leg.sb.proj, '.claude')} with a real folder`), `the advice names the link: ${r.stderr}`);
  assert.doesNotMatch(r.stderr, /Replace it with a regular file/);
  assert.deepStrictEqual(fs.readdirSync(leg.outside), [], 'nothing lands in the folder the link names');
});
test('R86-1: a project config write whose `.claude` is a DANGLING link names that link in the advice', (t) => {
  const leg = cfgFolderLeg(t, (sb) => { const g = path.join(sb.root, 'gone'); fs.mkdirSync(g); fs.symlinkSync(g, path.join(sb.proj, '.claude'), process.platform === 'win32' ? 'junction' : 'dir'); fs.rmdirSync(g); });
  if (!leg) return;
  const r = run(leg.sb, ['--language', 'en']);
  assert.strictEqual(r.status, 1, `exit ${r.status}: ${r.stdout}${r.stderr}`);
  assert.ok(r.stderr.includes(`Replace the link or file at ${path.join(leg.sb.proj, '.claude')} with a real folder`), `the advice names the link: ${r.stderr}`);
  assert.doesNotMatch(r.stderr, /Replace it with a regular file/);
});
test('R86-1: a folder CoalWash cannot make on the way (an ACL denies adding a subfolder) is named with permission advice, never link advice', (t) => {
  const sb = sandbox(t);
  const claude = path.join(sb.proj, '.claude');
  fs.mkdirSync(claude);
  const user = process.env.USERNAME || 'nobody';
  const deny = spawnSync('icacls', [claude, '/deny', `${user}:(AD)`], { encoding: 'utf8', timeout: 20000 });
  if (deny.status !== 0) return t.skip(`icacls cannot set a deny here (${deny.error ? deny.error.code : deny.status})`);
  try {
    let effective = false;
    try { fs.mkdirSync(path.join(claude, 'probe')); fs.rmdirSync(path.join(claude, 'probe')); } catch (e) { effective = e.code === 'EPERM' || e.code === 'EACCES'; }
    if (!effective) return t.skip('the deny does not stop this account making a subfolder (an administrator token)');
    const r = run(sb, ['--language', 'en']);
    assert.strictEqual(r.status, 1, `exit ${r.status}: ${r.stdout}${r.stderr}`);
    assert.ok(r.stderr.includes(`Check that ${path.join(claude, 'coal')} can be made`), `the advice names the folder and the permission cause: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /Replace it with a regular file|Replace the link/);
  } finally {
    spawnSync('icacls', [claude, '/remove:d', user], { timeout: 20000 });
  }
});

// CWK-120 ride-along (a), UMB-174: a parsed body that is not a plain object is never accepted as the config.
// The old `parseJsonc(raw) || {}` turned a FALSY body (null, 0, false, "") into an EMPTY config, so a write landed
// on {} over a file that held something the tool did not understand; the truthy shapes ([], "x", 42) were already
// refused by the shape check below it. Every body must exit 1, name the reason and leave the file byte-identical.
for (const [name, body] of [['null', 'null'], ['0', '0'], ['false', 'false'], ['an empty string', '""'], ['an array', '[]'], ['a string', '"x"'], ['a number', '42']]) {
  test(`CWK-120 (a): a config whose body is ${name} is REFUSED as not a JSON object, and the file stays byte-identical`, (t) => {
    const sb = sandbox(t);
    fs.mkdirSync(path.dirname(projCfg(sb)), { recursive: true });
    fs.writeFileSync(projCfg(sb), body + '\n');
    const before = sha(projCfg(sb));
    const r = run(sb, ['--language', 'en']);
    assert.strictEqual(r.status, 1, `a ${name} body must be refused (exit ${r.status}): ${r.stderr}`);
    assert.match(r.stderr, /does not hold a JSON object/);
    assert.match(r.stderr, /Nothing was written/);
    assert.strictEqual(sha(projCfg(sb)), before, 'refusing beats rebuilding: the bytes are still there to fix');
  });
}

test('UMB-174: a UTF-8 BOM before a valid object still PARSES, and the write keeps the key it held', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.dirname(projCfg(sb)), { recursive: true });
  fs.writeFileSync(projCfg(sb), String.fromCharCode(0xfeff) + '{ "updateCheckDays": 9 }\n');
  const r = run(sb, ['--language', 'en']);
  assert.strictEqual(r.status, 0, `a BOM-prefixed valid config must be edited, not refused: ${r.stderr}`);
  const written = fs.readFileSync(projCfg(sb), 'utf8');
  const after = JSON.parse(written.charCodeAt(0) === 0xfeff ? written.slice(1) : written);
  assert.strictEqual(after.updateCheckDays, 9, 'the key the BOM-prefixed file held survives the write');
  assert.strictEqual(after.language, 'en');
});

// T-29LD-4: the write target is decided by the read's own outcome, never by an existence check made before it. The project has
// only `.agents`, so the loader's first candidate (`.claude/coal/coalwash.json`) differs from the first-write target
// (`.agents/coal/coalwash.json`). A preload creates the first candidate inside the run; the edit must land where the loader
// reads, or the run must say it did not.
function seamRun(sb, args, body) {
  const preload = path.join(sb.root, 'seam.mjs');
  fs.writeFileSync(preload, ["import fs from 'node:fs';", "import path from 'node:path';", 'const first = process.env.CW877_FIRST;',
    "const plant = () => { fs.mkdirSync(path.dirname(first), { recursive: true }); fs.writeFileSync(first, JSON.stringify({ language: 'th' })); };",
    body, ''].join('\n'), 'utf8');
  return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CONFIGURE, ...args], {
    cwd: sb.proj,
    encoding: 'utf8',
    env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, TEMP: sb.root, TMP: sb.root, TMPDIR: sb.root, CLAUDE_CONFIG_DIR: '', CW877_FIRST: projCfg(sb) },
    timeout: 20000,
  });
}
const loaderReads = (sb) => {
  for (const p of [projCfg(sb), path.join(sb.proj, '.agents', 'coal', 'coalwash.json')]) if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  return null;
};

test('T-29LD-4 (A): a config created at the loader\'s first candidate after an existence check still receives the edit', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.join(sb.proj, '.agents'), { recursive: true });
  // Fires right after the run has looked for the `.agents` folder to pick its first-write target: the first candidate appears
  // between that choice and the write (planting it earlier would also make `.claude`, and the choice would follow it).
  const r = seamRun(sb, ['--quickVsFull', 'full'], [
    "const agents = path.join(path.dirname(path.dirname(path.dirname(first))), '.agents');",
    'const orig = fs.existsSync; let fired = false;',
    'fs.existsSync = function (p) { const v = orig.call(fs, p); if (!fired && v && String(p) === agents) { fired = true; plant(); } return v; };',
  ].join('\n'));
  assert.ok(fs.existsSync(projCfg(sb)), 'the seam fired: ' + r.stderr);
  const read = loaderReads(sb);
  if (r.status === 0) assert.strictEqual(read && read.quickVsFull, 'full', 'a run that reports success put the edit where the loader reads: ' + r.stdout + r.stderr);
  else {
    assert.doesNotMatch(r.stdout, /Successfully updated/, 'a refusal never reports success');
    assert.ok(!fs.existsSync(path.join(sb.proj, '.agents', 'coal', 'coalwash.json')), 'a refusal wrote nothing at the first-write target');
  }
});

test('T-29LD-4 (B): a config created at the loader\'s first candidate while the run writes is reported, never a silent success', (t) => {
  const sb = sandbox(t);
  fs.mkdirSync(path.join(sb.proj, '.agents'), { recursive: true });
  // Fires on the first folder made under .agents (the write's own parent folder): the first candidate appears mid-write.
  const r = seamRun(sb, ['--quickVsFull', 'full'], [
    'const orig = fs.mkdirSync; let fired = false;',
    "fs.mkdirSync = function (p, ...rest) { const v = orig.call(fs, p, ...rest); if (!fired && String(p).includes('.agents')) { fired = true; plant(); } return v; };",
  ].join('\n'));
  const read = loaderReads(sb);
  if (read && read.quickVsFull === 'full') return; // the edit is where the loader reads
  assert.notStrictEqual(r.status, 0, 'the run does not exit 0 when its edit is not where the loader reads: ' + r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /Successfully updated/, 'and never says it succeeded');
});

// T-RD-CFGTEST (29mm item R, inspect-906 §5 D1): `configure.mjs`'s refusal of a config that EXISTS but cannot be read (its
// `readErr` guard) as a seam leg, project and --global: every read-open of the config throws EPERM inside the run, which must exit 1,
// print the refusal naming the file and the code, and leave the file byte for byte unchanged. The ACL leg is F-R32-2 above.
for (const scope of ['project', 'global']) {
  test(`T-RD-CFGTEST: a ${scope} config whose read fails EPERM is refused by name, exit 1, the file unchanged`, (t) => {
    const sb = sandbox(t);
    const cfg = scope === 'global' ? path.join(sb.home, '.claude', '.coalwash.json') : projCfg(sb);
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    const original = JSON.stringify({ fileMaxSizeKb: 40, language: 'th', quickVsFull: 'full' }, null, 2) + '\n';
    fs.writeFileSync(cfg, original);
    const preload = path.join(sb.root, 'rd-seam.mjs');
    fs.writeFileSync(preload, [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      'const target = path.resolve(process.env.CW_RD_TARGET);',
      'const realOpen = fs.openSync;',
      'fs.openSync = function (p, flags, ...rest) {',
      "  if (path.resolve(String(p)) === target && (typeof flags === 'number' ? (flags & 3) === 0 : (flags === undefined || flags === 'r'))) {",
      "    const e = new Error('EPERM: operation not permitted, open ' + p); e.code = 'EPERM'; throw e;",
      '  }',
      '  return realOpen.call(fs, p, flags, ...rest);',
      '};',
      '',
    ].join('\n'), 'utf8');
    const args = scope === 'global' ? ['--global', '--updateCheckDays', '30'] : ['--updateCheckDays', '30'];
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CONFIGURE, ...args], {
      cwd: sb.proj,
      encoding: 'utf8',
      env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, TEMP: sb.root, TMP: sb.root, TMPDIR: sb.root, CLAUDE_CONFIG_DIR: '', CW_RD_TARGET: cfg },
      timeout: 20000,
    });
    assert.strictEqual(r.status, 1, 'the run exits 1: ' + r.stdout + r.stderr);
    assert.ok(r.stderr.includes('exists but could not be read (EPERM)') && r.stderr.includes('Nothing was written'), 'the refusal names the code and says nothing was written: ' + r.stderr);
    assert.ok(r.stderr.includes(path.basename(cfg)), 'the refusal names the file: ' + r.stderr);
    assert.doesNotMatch(r.stdout, /Successfully updated/);
    assert.strictEqual(fs.readFileSync(cfg, 'utf8'), original, 'the config is byte for byte unchanged');
  });
}

// Z, T-RD-0444 (29mm item Z): a read-only config (no write bit; on Windows the read-only attribute) is refused by name, exit 1, the
// file and its mode kept, never chmodded and never replaced, project and --global. Asserted on the mode, never on EACCES.
for (const scope of ['project', 'global']) {
  test(`T-RD-0444: a read-only ${scope} config is refused by name, exit 1, the file and its mode unchanged`, (t) => {
    const sb = sandbox(t);
    const cfg = scope === 'global' ? path.join(sb.home, '.claude', '.coalwash.json') : projCfg(sb);
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    const original = JSON.stringify({ language: 'th' }, null, 2) + '\n';
    fs.writeFileSync(cfg, original);
    fs.chmodSync(cfg, 0o444);
    t.after(() => { try { fs.chmodSync(cfg, 0o644); } catch { /* gone */ } });
    const mode = fs.statSync(cfg).mode & 0o777;
    assert.strictEqual(mode & 0o222, 0, 'the fixture has no write bit');
    const r = run(sb, scope === 'global' ? ['--global', '--updateCheckDays', '30'] : ['--updateCheckDays', '30']);
    assert.strictEqual(r.status, 1, r.stdout + r.stderr);
    assert.ok(/read-only/.test(r.stderr) && /nothing was written/.test(r.stderr) && r.stderr.includes(path.basename(cfg)), 'the refusal names the file and says read-only, nothing written: ' + r.stderr);
    assert.match(r.stderr, /make the file writable/i, 'file advice, not folder advice');
    assert.strictEqual(fs.readFileSync(cfg, 'utf8'), original, 'the config is unchanged');
    assert.strictEqual(fs.statSync(cfg).mode & 0o777, mode, 'its mode is kept');
  });
}

// T-31A-Cv-1 (ORDER 1037, item 2 (v); node/runtime.md §5, testing.md's interrupted-write MUST): the GLOBAL config is written
// through a temp and a rename (a symbolic link's target is written; a hard link is replaced by a new file), never in place. A preload makes
// the write of the new config body land HALF its bytes and then throw EIO, wherever it is written (a path or a temp's fd):
// in place, that tears the user's config; through a temp, the config keeps every byte it had and no temp is left beside it.
test('T-31A-Cv-1: an interrupted GLOBAL config write leaves the config byte-identical and no temp beside it', (t) => {
  const sb = sandbox(t);
  const cfg = path.join(sb.home, '.claude', '.coalwash.json');
  const original = JSON.stringify({ language: 'en', updateCheckDays: 9 }, null, 2) + '\n';
  fs.writeFileSync(cfg, original);
  const preload = path.join(sb.root, 'tear.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    'const orig = fs.writeFileSync;',
    'fs.writeFileSync = function (target, data, ...rest) {',
    "  if (typeof data === 'string' && data.includes('\"language\": \"th\"')) {",
    '    orig.call(fs, target, data.slice(0, Math.floor(data.length / 2)), ...rest);',
    "    const e = new Error('injected EIO mid-write'); e.code = 'EIO'; throw e;",
    '  }',
    '  return orig.call(fs, target, data, ...rest);',
    '};',
    '',
  ].join('\n'), 'utf8');
  const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CONFIGURE, '--global', '--language', 'th'], {
    cwd: sb.proj,
    encoding: 'utf8',
    env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, TEMP: sb.root, TMP: sb.root, TMPDIR: sb.root, CLAUDE_CONFIG_DIR: '' },
    timeout: 20000,
  });
  assert.ok(!(r.error && r.error.code === 'ETIMEDOUT'), 'configure.mjs did not finish within 20000 ms');
  assert.notStrictEqual(r.status, 0, `a failed write is reported, never a success\n${r.stdout}${r.stderr}`);
  assert.strictEqual(fs.readFileSync(cfg, 'utf8'), original, 'the global config keeps every byte it had: never torn in place');
  const left = fs.readdirSync(path.dirname(cfg)).filter((n) => n.startsWith('.coalwash.json') && n !== '.coalwash.json');
  assert.deepStrictEqual(left, [], 'no temp is left beside the config');
});

// lab 35a H-3 (order 1051): no code change, the price node/runtime.md section 5 names for a temp-then-rename write. A GLOBAL
// config that is a hard link (two names, one file) is REPLACED at the written name by a new file; the other name keeps the
// old content. A symbolic link is still followed (globalWriteTarget). The capability is probed, never decided by platform.
test('H-3: a hard-linked GLOBAL config becomes a new file at the written name, and the other name keeps the old content', (t) => {
  const sb = sandbox(t);
  const cfg = path.join(sb.home, '.claude', '.coalwash.json');
  const other = path.join(sb.root, 'dotfiles-coalwash.json');
  const before = JSON.stringify({ updateMode: 'ask' }, null, 2) + '\n';
  fs.writeFileSync(other, before);
  try { fs.linkSync(other, cfg); } catch (e) { return t.skip(`cannot make a hard link here (${e.code || e.message})`); }
  assert.strictEqual(fs.statSync(cfg).nlink, 2, 'fixture: two names, one file');
  const r = run(sb, ['--global', '--updateMode', 'off']);
  assert.strictEqual(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.strictEqual(JSON.parse(fs.readFileSync(cfg, 'utf8')).updateMode, 'off', 'the written name holds the new value');
  assert.strictEqual(fs.readFileSync(other, 'utf8'), before, 'the other name keeps the old content');
  assert.strictEqual(fs.statSync(cfg).nlink, 1, 'the written name is a new file, no longer linked');
  assert.strictEqual(fs.statSync(other).nlink, 1, 'the other name stands alone');
});

// INSPECT 1053 L4 (order 1054): a GLOBAL config that is a SYMBOLIC link to a file elsewhere (a dotfile manager's layout) is
// written at the link's target, and the link stays in place (globalWriteTarget). Capability-probed: the link is made, and where
// it cannot be (EPERM on a Windows box without the symbolic-link privilege), the test skips and says why. A mutant that returns
// the path as given replaces the link with a plain file, which the isSymbolicLink assertion fails.
test('L4: a symbolic-linked GLOBAL config keeps its link, and the link\'s target holds the new value', (t) => {
  const sb = sandbox(t);
  const cfg = path.join(sb.home, '.claude', '.coalwash.json');
  const dotfiles = path.join(sb.root, 'dotfiles');
  fs.mkdirSync(dotfiles);
  const target = path.join(dotfiles, 'coalwash.json');
  fs.writeFileSync(target, JSON.stringify({ updateMode: 'ask' }, null, 2) + '\n');
  try { fs.symlinkSync(target, cfg, 'file'); } catch (e) { return t.skip(`cannot make a symbolic link here (${e.code || e.message})`); }
  const r = run(sb, ['--global', '--updateMode', 'off']);
  assert.strictEqual(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.ok(fs.lstatSync(cfg).isSymbolicLink(), 'the global config path is still a symbolic link');
  assert.strictEqual(path.resolve(path.dirname(cfg), fs.readlinkSync(cfg)), target, 'the link still points at the same target');
  assert.strictEqual(JSON.parse(fs.readFileSync(target, 'utf8')).updateMode, 'off', 'the target holds the new value');
});

// INSPECT 1060 F1 (order 1062): managedPaths is read as the UNION of the global and project lists (config-load.mjs mergeSafety,
// T-35A-M1), so a project write is honored whenever every written entry is in the read, though the read also holds the global's
// entries. The check warns only for a written entry the read lacks, gives the key its own reason, and never prints a --global
// remedy: that would REPLACE the user's global list, the narrowing the union exists to stop.
test('INSPECT 1060 F1: a project managedPaths under a global list is read in full (the union): no warning, no --global remedy', (t) => {
  const sb = sandbox(t);
  fs.writeFileSync(path.join(sb.home, '.claude', '.coalwash.json'), JSON.stringify({ managedPaths: ['packs/'] }));
  const r = run(sb, ['--managedPaths', 'x/']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(projCfg(sb), 'utf8')).managedPaths, ['x/']);
  const out = r.stdout + r.stderr;
  assert.doesNotMatch(out, /will NOT be read/, out);
  assert.doesNotMatch(out, /--global --managedPaths/, out);
  assert.match(r.stdout, /Successfully updated configuration/);
});

test('INSPECT 1060 F1: managedPaths is "not read" only when a written entry is missing; its warning has its own reason and no --global remedy', async () => {
  const mod = await import('./configure.mjs');
  assert.strictEqual(typeof mod.notReadAsWritten, 'function', 'configure.mjs exports notReadAsWritten');
  assert.strictEqual(mod.notReadAsWritten('managedPaths', ['x/'], ['packs/', 'x/']), false, 'every written entry is read');
  assert.strictEqual(mod.notReadAsWritten('managedPaths', ['x/', 'y/'], ['x/']), true, 'y/ is missing from the read');
  assert.strictEqual(mod.notReadAsWritten('writeGuard', 'off', 'on'), true, 'every other key is compared whole');
  assert.strictEqual(mod.notReadAsWritten('writeGuard', 'on', 'on'), false);
  const lines = mod.clampWarningLines({ key: 'managedPaths', wrote: ['x/', 'y/'], reads: ['x/'] }).join('\n');
  assert.match(lines, /managedPaths will NOT be read at the value you set/);
  assert.match(lines, /adds paths, never drops the global/, lines);
  assert.doesNotMatch(lines, /--global|SAFER-VALUE-WINS|consent-bearing/, lines);
});

// INSPECT 1060 F2: a refused retier value is bounded by direction (config-load.mjs mergeObjectKey, T-35A-M2), not a consent value,
// so it gets its own reason naming the directions; retier stays out of PROJECT_BOUNDED_KEYS, so the branch keys on the prefix.
test('INSPECT 1060 F2: a refused project retier value names the directions, never the consent-clamp reason; a raise warns nothing', (t) => {
  const sb = sandbox(t);
  for (const [flag, value] of [['--retier.armPct', '5'], ['--retier.headroomPct', '40']]) {
    const r = run(sb, [flag, value]);
    assert.strictEqual(r.status, 0, r.stderr);
    const out = r.stdout + r.stderr;
    assert.ok(out.includes(`${flag.slice(2)} will NOT be read at the value you set`), out);
    assert.match(out, /may only RAISE targetTokens and armPct and only LOWER headroomPct/, out);
    assert.doesNotMatch(out, /SAFER-VALUE-WINS|consent-bearing/, out);
    assert.ok(out.includes(`--global ${flag}`), `and points at the layer that takes effect: ${out}`);
    fs.rmSync(projCfg(sb));
  }
  const up = run(sb, ['--retier.armPct', '50']);
  assert.strictEqual(up.status, 0, up.stderr);
  assert.doesNotMatch(up.stdout + up.stderr, /will NOT be read/, 'a raise is honored: no warning');
});

// A project write in a folder of the user's own settings writes nothing and says why; --global still writes there.
for (const [name, mk] of [
  ['home', (home) => home],
  ['an unmarked folder below a home that holds a .git', (home) => { fs.mkdirSync(path.join(home, '.git')); const d = path.join(home, 'plain'); fs.mkdirSync(d); return d; }],
  ['an unmarked folder below a home that holds a CLAUDE.md', (home) => { fs.writeFileSync(path.join(home, 'CLAUDE.md'), '# home\n'); const d = path.join(home, 'plain'); fs.mkdirSync(d); return d; }],
  ['the settings folder itself', (home) => path.join(home, '.claude')],
  ['the settings folder itself, a git repository', (home) => { fs.mkdirSync(path.join(home, '.claude', '.git')); return path.join(home, '.claude'); }],
  ['an unmarked folder in the settings folder', (home) => { const d = path.join(home, '.claude', 'projects', 'x'); fs.mkdirSync(d, { recursive: true }); return d; }],
]) {
  test(`configure without --global writes nothing in a folder of your own settings: ${name}`, (t) => {
    const sb = sandbox(t);
    const own = path.join(sb.home, '.claude', '.coalwash.json');
    fs.writeFileSync(own, '{\n  // mine\n  "language": "th",\n  "coalwashMode": "manual"\n}\n');
    const cwd = mk(sb.home);
    const before = fs.readdirSync(sb.home, { recursive: true }).map(String).sort();
    const bytes = sha(own);
    const r = run({ ...sb, proj: cwd }, ['--coalwashMode', 'auto']);
    assert.strictEqual(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /the project of this folder is your home folder or a settings folder, which holds your own settings; nothing was written. Use --global to change them for every project, or start in the project's own folder/);
    assert.ok(!r.stderr.includes(sb.home), 'the sentence names no path');
    assert.strictEqual(sha(own), bytes, 'the settings file is unchanged');
    assert.deepStrictEqual(fs.readdirSync(sb.home, { recursive: true }).map(String).sort(), before, 'no file appeared');
  });
}
test('configure --global at home still writes your own settings, and a project below home its own (control)', (t) => {
  const sb = sandbox(t);
  const g = run({ ...sb, proj: sb.home }, ['--global', '--language', 'en']);
  assert.strictEqual(g.status, 0, g.stderr);
  assert.match(fs.readFileSync(path.join(sb.home, '.claude', '.coalwash.json'), 'utf8'), /"language": "en"/);
  const proj = path.join(sb.home, 'proj');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  const p = run({ ...sb, proj }, ['--language', 'ja']);
  assert.strictEqual(p.status, 0, p.stderr);
  assert.match(fs.readFileSync(path.join(proj, '.claude', 'coal', 'coalwash.json'), 'utf8'), /"language": "ja"/);
});

test('every command line this script prints runs it by its own full path', (t) => {
  const sb = sandbox(t);
  const help = run(sb, ['--help']);
  assert.strictEqual(help.status, 0, help.stderr);
  const lines = help.stdout.split('\n');
  assert.ok(lines.includes(`Usage: ${SELF} [options]`), help.stdout);
  for (const args of ['--coalwashMode manual --language th', '--estate.digCrush.pileTok 60000', '--global --updateMode auto']) {
    assert.ok(lines.includes(`  ${SELF} ${args}`), help.stdout);
  }
  assert.ok(!help.stdout.includes('node scripts/configure.mjs'), help.stdout);
  const r = run(sb, ['--updateMode', 'auto']); // a project write that no read takes up: the hint names the global layer
  const out = r.stdout + r.stderr;
  assert.ok(out.split('\n').includes(`      ${SELF} --global --updateMode "auto"`), out);
});

// A repository of its own below a settings folder is a project: its config is written there.
for (const [name, mk] of [
  ['a repository below ~/.claude', (home) => ({ repo: path.join(home, '.claude', 'skills', 's'), settings: '' })],
  ['a repository below a second settings folder', (home) => ({ repo: path.join(home, 'alt', 'repo'), settings: path.join(home, 'alt') })],
]) {
  test(`configure without --global writes the project's own config: ${name}`, (t) => {
    const sb = sandbox(t);
    const { repo, settings } = mk(sb.home);
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const r = spawnSync(process.execPath, [CONFIGURE, '--language', 'en'], {
      cwd: repo, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, TEMP: sb.root, TMP: sb.root, TMPDIR: sb.root, CLAUDE_CONFIG_DIR: settings },
    });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(fs.readFileSync(path.join(repo, '.claude', 'coal', 'coalwash.json'), 'utf8'), /"language": "en"/);
    assert.ok(!fs.existsSync(path.join(sb.home, '.claude', '.coalwash.json')), 'your own settings are not written');
  });
}
