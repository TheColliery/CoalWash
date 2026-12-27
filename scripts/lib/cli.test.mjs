// Hermetic tests for cli.mjs — the one-shot gauge front door. Spawns the REAL
// CLI with a sandboxed HOME/cwd (the conductor.test.mjs idiom) and asserts the
// three observable surfaces: exit code, output shape, and the READ-ONLY
// contract (a CLI gauge writes NO CoalWash state — stamps/verdicts are the
// SessionStart conductor's session bookkeeping, not a measurement's).
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gauge, gaugeLine, measureOnly } from './cli.mjs';
import { FAT_BIN_NAME, STORE_OLD_NAME, recordBinItem, listBin } from './tailings.mjs';
import { snapshotOnFirstWrite } from './writeguard.mjs';
import { stateFallbackPath, loadState } from './caliper.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, 'cli.mjs');

function sandbox() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-home-')));
  const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-proj-')));
  fs.writeFileSync(path.join(proj, '.coalwash.json'), '{}');
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# gov\n' + 'a'.repeat(400), 'utf8');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); // platform marker for detectPlatform
  return { home, proj };
}
function clean(...dirs) {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
}
// task #13: per-project state lives beside the CC memory dir.
function projStatePath(home, proj) {
  const slug = fs.realpathSync.native(proj).replace(/[^A-Za-z0-9]/g, '-');
  return path.join(home, '.claude', 'projects', slug, 'coalwash', 'state.json');
}
function run(cwd, home, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env: { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: '' },
    encoding: 'utf8',
    timeout: 20000,
  });
}

test('0p writeguard-restore via CLI: prints the byte-exact ORIGINAL to stdout (redirect to file), metadata to stderr — restore-by-reference, never re-typed', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    const orig = '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n';
    fs.writeFileSync(gov, orig, 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const name = path.basename(snap);
    const r = run(proj, home, ['writeguard-restore', name]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, orig, 'stdout is the byte-exact original — code-moved, model-untouched');
    assert.ok(r.stderr.includes(name) && r.stderr.includes('byte-exact'), r.stderr);
  } finally { clean(home, proj); }
});

test('0p writeguard-list via CLI: metadata only (name/bytes/session/path), never content; a missing snapshot restore fails LOUD (exit 1)', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'CLAUDE.md');
    fs.writeFileSync(gov, '# Gov\n\n[a](https://x.com) body '.padEnd(200, 'y'), 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const list = run(proj, home, ['writeguard-list']);
    assert.strictEqual(list.status, 0, list.stderr);
    assert.ok(list.stdout.includes(path.basename(snap)) && list.stdout.includes('bytes'), list.stdout);
    assert.ok(!list.stdout.includes('[a](https://x.com)'), 'listing never leaks content');
    const miss = run(proj, home, ['writeguard-restore', 'no-such-snap']);
    assert.strictEqual(miss.status, 1);
    assert.strictEqual(miss.stdout, '', 'no content on a miss');
    assert.ok(miss.stderr.includes('not found'), miss.stderr);
  } finally { clean(home, proj); }
});

// grad10-round-2 MED-5: readWriteguardSnapshot returns null both for "no row
// of this name exists" AND "a row exists but failed F1's integrity check" --
// the CLI used to say "not found" for both, so a genuine tamper read as a
// missing file, the wrong message at the worst moment. This test snapshots a
// REAL file (so the name IS listed by writeguard-list), then tampers the
// on-disk blob bytes directly (breaking the sidecar's recorded hash) --
// distinct from the "no-such-snap" case above, which never had a row at all.
test('0p writeguard-restore via CLI: a snapshot that IS listed but fails integrity verification gets its OWN message, never "not found"', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    fs.writeFileSync(gov, '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n', 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const name = path.basename(snap);
    fs.writeFileSync(snap, 'TAMPERED — no longer what the sidecar attests', 'utf8'); // in-place tamper, sidecar unchanged
    const list = run(proj, home, ['writeguard-list']);
    assert.ok(list.stdout.includes(name), 'the tampered snapshot is still LISTED (metadata only, no integrity check there)');
    const r = run(proj, home, ['writeguard-restore', name]);
    assert.strictEqual(r.status, 1);
    assert.strictEqual(r.stdout, '', 'no content -- unverified bytes are never served');
    assert.ok(r.stderr.includes('FAILED integrity verification'), r.stderr);
    assert.ok(!r.stderr.includes('not found'), `must NOT say "not found" for a snapshot that IS listed: ${r.stderr}`);
  } finally { clean(home, proj); }
});

// The restore CLI writes the file itself, with wx (create only, follows no link), and only after the bytes verified.
test('writeguard-restore --out: writes the verified original to the named new file, byte-exact', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    const orig = '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n';
    fs.writeFileSync(gov, orig, 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const out = path.join(proj, 'MEMORY.md.restored');
    const r = run(proj, home, ['writeguard-restore', path.basename(snap), '--out', out]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, '', 'nothing on stdout when --out names the file');
    assert.ok(fs.existsSync(out), 'the destination appears: ' + r.stderr);
    assert.strictEqual(fs.readFileSync(out, 'utf8'), orig, 'the file holds the byte-exact original');
    assert.ok(r.stderr.includes(out), 'the success line names the written file: ' + r.stderr);
  } finally { clean(home, proj); }
});

test('writeguard-restore --out: the restored file is owner-only where the volume keeps modes', (t) => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    fs.writeFileSync(gov, '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n', 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const out = path.join(proj, 'MEMORY.md.restored');
    const probe = path.join(proj, 'mode-probe');
    fs.writeFileSync(probe, 'p');
    fs.chmodSync(probe, 0o600);
    const modesKept = (fs.statSync(probe).mode & 0o777) === 0o600;
    fs.rmSync(probe);
    if (!modesKept) { t.skip('POSIX modes are not kept on this volume, so the 0600 mode cannot be read here'); return; }
    const r = run(proj, home, ['writeguard-restore', path.basename(snap), '--out', out]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(fs.statSync(out).mode & 0o777, 0o600, 'the restored file is owner-only');
  } finally { clean(home, proj); }
});

// T-29LD-3: the name is looked at, then created. A dangling link planted between the two must not receive the snapshot's bytes:
// a preload plants it right after the CLI's lstat of the --out name answers ENOENT (the seam), so the create meets the link.
test('T-29LD-3: writeguard-restore --out refuses, and writes no snapshot bytes, when a link is planted between the name check and the create', (t) => {
  const { home, proj } = sandbox();
  try {
    const probeLink = path.join(proj, 'link-probe');
    try { fs.symlinkSync(path.join(proj, 'nowhere'), probeLink, 'file'); fs.unlinkSync(probeLink); } catch { t.skip('this volume or account cannot make a file symlink'); return; }
    const gov = path.join(proj, 'MEMORY.md');
    const orig = '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n';
    fs.writeFileSync(gov, orig, 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const out = path.join(proj, 'MEMORY.md.restored');
    const target = path.join(proj, 'planted-target');
    const preload = path.join(proj, 'plant-link.mjs');
    fs.writeFileSync(preload, [
      "import fs from 'node:fs';",
      'const out = process.env.CW877_OUT; const target = process.env.CW877_TARGET; const orig = fs.lstatSync; let planted = false;',
      'fs.lstatSync = function (p, ...rest) {',
      '  try { return orig.call(fs, p, ...rest); } catch (e) {',
      "    if (!planted && String(p) === out && e && e.code === 'ENOENT') { planted = true; fs.symlinkSync(target, out, 'file'); }",
      '    throw e;',
      '  }',
      '};',
      '',
    ].join('\n'), 'utf8');
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CLI, 'writeguard-restore', path.basename(snap), '--out', out], {
      cwd: proj,
      env: { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: '', CW877_OUT: out, CW877_TARGET: target },
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.ok(fs.lstatSync(out).isSymbolicLink(), 'the seam planted the link: ' + r.stderr);
    const landed = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
    assert.strictEqual(landed, '', 'no snapshot byte reached the link target');
    assert.strictEqual(r.status, 1, 'the run refuses: ' + r.stderr);
  } finally { clean(home, proj); }
});

// L880-2: a volume that reports file id 0 cannot prove the name is the file just created. The refusal must say so (never "a link or
// another file took the name"), write nothing, and say an empty file may remain. A preload makes fstat of the created handle report ino 0.
test('L880-2: writeguard-restore --out on a volume with no file ids says the volume cannot prove the file, and that an empty file may remain', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    fs.writeFileSync(gov, '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n', 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const out = path.join(proj, 'MEMORY.md.restored');
    const preload = path.join(proj, 'no-ino.mjs');
    fs.writeFileSync(preload, [
      "import fs from 'node:fs';",
      'const out = process.env.CW881_OUT; const openOrig = fs.openSync; const fstatOrig = fs.fstatSync; const ours = new Set();',
      'fs.openSync = function (p, ...rest) { const fd = openOrig.call(fs, p, ...rest); if (String(p) === out) ours.add(fd); return fd; };',
      'fs.fstatSync = function (fd, ...rest) {',
      '  const st = fstatOrig.call(fs, fd, ...rest);',
      '  if (!ours.has(fd)) return st;',
      '  const z = Object.create(Object.getPrototypeOf(st)); Object.assign(z, st); z.ino = typeof st.ino === "bigint" ? 0n : 0; return z;',
      '};',
      '',
    ].join('\n'), 'utf8');
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CLI, 'writeguard-restore', path.basename(snap), '--out', out], {
      cwd: proj,
      env: { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: '', CW881_OUT: out },
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.strictEqual(r.status, 1, 'the run refuses: ' + r.stderr);
    assert.match(r.stderr, /cannot prove/, 'the refusal names the volume, not a swapped name: ' + r.stderr);
    assert.match(r.stderr, /empty file may remain/, 'and says an empty file may remain at the name: ' + r.stderr);
    assert.strictEqual(fs.readFileSync(out, 'utf8'), '', 'nothing was written into it');
  } finally { clean(home, proj); }
});

// T-29LD-3, the swapped entry: the create opens ONE handle and proves the name still names it before a byte is written. A preload
// swaps the name right after that open (the created file renamed away, another file put in its place); the run must refuse,
// leave the other file untouched, and write no snapshot byte into the file it created. This leg runs on every volume.
test('T-29LD-3: writeguard-restore --out refuses, writes nothing and leaves the stranger alone, when the name is swapped right after the create', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    const orig = '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n';
    fs.writeFileSync(gov, orig, 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const out = path.join(proj, 'MEMORY.md.restored');
    const preload = path.join(proj, 'swap-entry.mjs');
    fs.writeFileSync(preload, [
      "import fs from 'node:fs';",
      'const out = process.env.CW877_OUT; const orig = fs.openSync; let swapped = false;',
      'fs.openSync = function (p, ...rest) {',
      '  const fd = orig.call(fs, p, ...rest);',
      "  if (!swapped && String(p) === out) { swapped = true; fs.renameSync(out, out + '.moved'); fs.writeFileSync(out, 'STRANGER'); }",
      '  return fd;',
      '};',
      '',
    ].join('\n'), 'utf8');
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CLI, 'writeguard-restore', path.basename(snap), '--out', out], {
      cwd: proj,
      env: { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: '', CW877_OUT: out },
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.ok(fs.existsSync(out + '.moved'), 'the create went through one handle the seam could swap: ' + r.stderr);
    assert.strictEqual(fs.readFileSync(out, 'utf8'), 'STRANGER', 'the file now at the name is left as it was');
    assert.strictEqual(fs.readFileSync(out + '.moved', 'utf8'), '', 'no snapshot byte was written into the created file');
    assert.strictEqual(r.status, 1, 'the run refuses: ' + r.stderr);
    // L884-1: the created file is gone from the name, and a stranger's file sits there, so no "empty file may remain" there
    assert.doesNotMatch(r.stderr, /empty file may remain/, 'the refusal does not claim an empty file at the name: ' + r.stderr);
    assert.match(r.stderr, /not CoalWash's to touch and was left as it was/, 'it says what is at the name was left alone: ' + r.stderr);
    assert.match(r.stderr, /nothing was written/, 'and that nothing was written: ' + r.stderr);
  } finally { clean(home, proj); }
});

test('writeguard-restore --out: a snapshot whose name begins with -- restores through --out', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, '--notes.md');
    const orig = '# Notes\n\n[link](https://x.com) dashed name.\n';
    fs.writeFileSync(gov, orig, 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home, extraBasenames: ['--notes.md'] });
    const name = path.basename(snap);
    assert.ok(name.startsWith('--'), 'the premise: the snapshot name begins with -- : ' + name);
    const out = path.join(proj, 'notes.restored');
    const r = run(proj, home, ['writeguard-restore', '--out', out, name]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(fs.readFileSync(out, 'utf8'), orig, 'the named snapshot restored byte-exact');
  } finally { clean(home, proj); }
});

test('writeguard-restore --out: a name already taken is refused, and that file keeps its bytes', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    fs.writeFileSync(gov, '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n', 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const out = path.join(proj, 'MEMORY.md.restored');
    fs.writeFileSync(out, 'MINE, not the snapshot');
    const r = run(proj, home, ['writeguard-restore', path.basename(snap), '--out', out]);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.strictEqual(fs.readFileSync(out, 'utf8'), 'MINE, not the snapshot', 'the taken file keeps its bytes');
    assert.match(r.stderr, /already exists/, r.stderr);
  } finally { clean(home, proj); }
});

test('writeguard-restore --out: a dangling link at the name is refused and nothing is created behind it', (t) => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    fs.writeFileSync(gov, '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n', 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const target = path.join(proj, 'nowhere');
    const out = path.join(proj, 'MEMORY.md.restored');
    try { fs.symlinkSync(target, out); } catch (e) {
      if (e && ['EPERM', 'EACCES', 'ENOSYS'].includes(e.code)) { t.skip('no file symlinks on this host'); return; }
      throw e;
    }
    const r = run(proj, home, ['writeguard-restore', path.basename(snap), '--out', out]);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.ok(!fs.existsSync(target), 'nothing is created behind the link');
    assert.ok(fs.lstatSync(out).isSymbolicLink(), 'the link itself is untouched');
  } finally { clean(home, proj); }
});

test('writeguard-restore --out: a dangling junction at the name is refused and nothing appears at its target', (t) => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    fs.writeFileSync(gov, '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n', 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const target = path.join(proj, 'nowhere');
    const out = path.join(proj, 'MEMORY.md.restored');
    try { fs.symlinkSync(target, out, 'junction'); } catch (e) {
      if (e && ['EPERM', 'EACCES', 'ENOSYS'].includes(e.code)) { t.skip('no link can be made on this host'); return; }
      throw e;
    }
    const r = run(proj, home, ['writeguard-restore', path.basename(snap), '--out', out]);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.match(r.stderr, /already exists/, r.stderr);
    assert.ok(!fs.existsSync(target), 'nothing appears at the link target');
  } finally { clean(home, proj); }
});

test('writeguard-restore --out: a snapshot failing integrity verification creates no file', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    fs.writeFileSync(gov, '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n', 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    fs.writeFileSync(snap, 'TAMPERED — no longer what the sidecar attests', 'utf8');
    const out = path.join(proj, 'MEMORY.md.restored');
    const r = run(proj, home, ['writeguard-restore', path.basename(snap), '--out', out]);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.ok(!fs.existsSync(out), 'no file is created for unverified bytes');
  } finally { clean(home, proj); }
});

test('writeguard-restore --out with no value is a usage error that names the flag', () => {
  const { home, proj } = sandbox();
  try {
    const r = run(proj, home, ['writeguard-restore', 'no-such-snap', '--out']);
    assert.strictEqual(r.status, 1, r.stderr);
    assert.match(r.stderr, /usage: .*writeguard-restore .*--out/, r.stderr);
  } finally { clean(home, proj); }
});

test('writeguard-restore: the snapshot name is found when --out comes before it', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    const orig = '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n';
    fs.writeFileSync(gov, orig, 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const out = path.join(proj, 'MEMORY.md.restored');
    const r = run(proj, home, ['writeguard-restore', '--out', out, path.basename(snap)]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(fs.readFileSync(out, 'utf8'), orig, 'the named snapshot was restored');
  } finally { clean(home, proj); }
});

test('writeguard-restore without --out: stdout is still the original, and the hint names the --out form', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    const orig = '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n';
    fs.writeFileSync(gov, orig, 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const r = run(proj, home, ['writeguard-restore', path.basename(snap)]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, orig);
    assert.ok(r.stderr.includes('--out <file>.restored, then replace the file with it; never re-type it'), r.stderr);
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// UMB-133 — config-status: the user-pulled report for both holes. hole (2)'s
// migration notice lives HERE, deliberately never on SessionStart (see
// hooks/coalwash-conductor.js's own comment on why); hole (1)'s ignored-path
// report is exposed here too, alongside its own ambient conductor test.
// ---------------------------------------------------------------------------

test('config-status: this file\'s own sandbox default (a ROOT legacy .coalwash.json) IS reported as a legacy read', () => {
  const { home, proj } = sandbox(); // sandbox() writes proj/.coalwash.json
  try {
    const r = run(proj, home, ['config-status']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`Config read from a LEGACY path (${path.join(proj, '.coalwash.json')})`), r.stdout);
    assert.ok(r.stdout.includes('canonical = .claude/coal/coalwash.json'), r.stdout);
  } finally { clean(home, proj); }
});

test('config-status: a canonical config (.claude/coal/coalwash.json) reports NOTHING -- the honest-empty-state line', () => {
  const { home, proj } = sandbox();
  try {
    fs.rmSync(path.join(proj, '.coalwash.json')); // remove the sandbox's own root legacy first
    fs.mkdirSync(path.join(proj, '.claude', 'coal'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.claude', 'coal', 'coalwash.json'), '{}\n', 'utf8');
    const r = run(proj, home, ['config-status']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout.trim(), '[CoalWash] config: canonical, nothing to report.');
  } finally { clean(home, proj); }
});

test('config-status: a stray .coalwash.json under .gemini (bare) is reported as IGNORED, alongside the legacy notice', () => {
  const { home, proj } = sandbox(); // still carries the sandbox's own root legacy
  try {
    fs.mkdirSync(path.join(proj, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.gemini', '.coalwash.json'), '{}\n', 'utf8');
    const r = run(proj, home, ['config-status']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`IGNORED: ${path.join(proj, '.gemini', '.coalwash.json')} is not a config path`), r.stdout);
    assert.ok(r.stdout.includes('Config read from a LEGACY path'), 'both holes fire independently in one call');
  } finally { clean(home, proj); }
});

test('config-status --json: the raw resolution + ignored shape, machine-readable', () => {
  const { home, proj } = sandbox();
  try {
    const r = run(proj, home, ['config-status', '--json']);
    assert.strictEqual(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.strictEqual(j.resolution.legacy, true);
    assert.strictEqual(j.resolution.path, path.join(proj, '.coalwash.json'));
    assert.deepStrictEqual(j.ignored, []);
  } finally { clean(home, proj); }
});

test('gauge --json: one call returns recover + platform + measure + verdict + breakEven, exit 0', () => {
  const { home, proj } = sandbox();
  try {
    const r = run(proj, home, ['gauge', '--json']);
    assert.strictEqual(r.status, 0, r.stderr);
    const g = JSON.parse(r.stdout);
    assert.strictEqual(g.recover.recovered, 'none');
    assert.strictEqual(g.platform, 'claude-code');
    assert.ok(g.measure.alwaysLoaded.tokensEst > 0, 'the seeded CLAUDE.md was measured');
    assert.ok(['LEAN', 'OBESE', 'FULL'].includes(g.verdict.band));
    assert.strictEqual(typeof g.breakEven.economical, 'boolean');
    assert.ok(Number.isFinite(g.breakEven.fatTokens), 'the MEASURED certain fat rides the breakEven block (task #4)');
    assert.ok(Number.isFinite(g.breakEven.muscleTokens), 'measured muscle reported beside it');
    assert.strictEqual(g.breakEven.floorUnmeasured, undefined, 'the floor family is GONE from the gauge output, not defaulted');
  } finally { clean(home, proj); }
});

test('gauge --json: roleMemories is PER-STORE in the output (per method.md §0) — a role-memory store must be visible from the door every caller uses, not just inside discoverClassB', () => {
  const { home, proj } = sandbox();
  try {
    fs.mkdirSync(path.join(proj, '.claude', 'agent-memory', 'coder'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.claude', 'agent-memory', 'coder', 'MEMORY.md'), '# coder index', 'utf8');
    const r = run(proj, home, ['gauge', '--json']);
    assert.strictEqual(r.status, 0, r.stderr);
    const g = JSON.parse(r.stdout);
    assert.ok(Array.isArray(g.roleMemories), 'roleMemories must be a field on the gauge --json door, not just discoverClassB internals');
    assert.strictEqual(g.roleMemories.length, 1);
    assert.strictEqual(g.roleMemories[0].store, 'agent:coder');
  } finally { clean(home, proj); }
});

test('gauge writes no state when no dangling journal exists: no state file, no stamp, no verdict cache is written', () => {
  const { home, proj } = sandbox();
  try {
    const r = run(proj, home, ['gauge', '--json']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(fs.existsSync(projStatePath(home, proj)), false,
      'a CLI gauge is a measurement, not a session event — it must not stamp');
  } finally { clean(home, proj); }
});

test('default output is the terse one-line gauge', () => {
  const { home, proj } = sandbox();
  try {
    const r = run(proj, home, ['gauge']);
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split(/\r?\n/);
    assert.strictEqual(lines.length, 1, 'ONE line');
    assert.match(lines[0], /^\[CoalWash\] (LEAN|OBESE|FULL) — always-loaded ~\d+ tok\/session \(~est\)/);
  } finally { clean(home, proj); }
});

test('an unknown/missing subcommand fails LOUD: usage on stderr, exit 1', () => {
  const { home, proj } = sandbox();
  try {
    for (const args of [[], ['wash']]) {
      const r = run(proj, home, args);
      assert.strictEqual(r.status, 1);
      assert.match(r.stderr, /usage: cli\.mjs <command>/);
    }
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// restore <id> — the 0-token human recovery door (0h). Pull-only, read-only:
// content → stdout (pipeable), the ONE summary line → stderr, never a store
// write.
// ---------------------------------------------------------------------------

test('restore round-trip via the CLI: content lands on stdout byte-identical, the one-line summary on stderr, exit 0', () => {
  const { home, proj } = sandbox();
  try {
    const content = 'cut line one\ncut line two\n';
    const id = recordBinItem(proj, FAT_BIN_NAME, { content, original: path.join(proj, 'f1.md') });
    const r = run(proj, home, ['restore', id]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, content, 'stdout is the pure content — pipeable to a file, byte-identical');
    const errLines = r.stderr.trim().split(/\r?\n/);
    assert.strictEqual(errLines.length, 1, 'exactly ONE summary line');
    assert.ok(errLines[0].includes(id), errLines[0]);
    assert.ok(errLines[0].includes(FAT_BIN_NAME), 'names which bin held it');
    assert.ok(errLines[0].includes(`${Buffer.byteLength(content)} bytes`), errLines[0]);
    assert.ok(errLines[0].includes('f1.md'), 'names the source file it was cut from');
    assert.ok(errLines[0].includes('nothing was written'), 'states the read-only truth');
  } finally { clean(home, proj); }
});

test('restore: an id living only in the wizard bin (store.old) is found second and reported as store.old', () => {
  const { home, proj } = sandbox();
  try {
    const id = recordBinItem(proj, STORE_OLD_NAME, { content: 'wizard-cut wording', origin: 'wizard-cut' });
    const r = run(proj, home, ['restore', id]);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(r.stdout, 'wizard-cut wording');
    assert.ok(r.stderr.includes(STORE_OLD_NAME), 'the summary names the wizard bin');
  } finally { clean(home, proj); }
});

test('restore: an unknown id fails LOUD — exit 1, a clean not-found message naming both bins searched, empty stdout', () => {
  const { home, proj } = sandbox();
  try {
    const r = run(proj, home, ['restore', 'no-such-id']);
    assert.strictEqual(r.status, 1);
    assert.strictEqual(r.stdout, '', 'no content — nothing masquerades as a find');
    assert.ok(r.stderr.includes("id 'no-such-id' not found"), r.stderr);
    assert.ok(r.stderr.includes(FAT_BIN_NAME) && r.stderr.includes(STORE_OLD_NAME), 'names where it looked');
  } finally { clean(home, proj); }
});

test('restore: a missing id argument is a usage error — exit 1, usage on stderr', () => {
  const { home, proj } = sandbox();
  try {
    const r = run(proj, home, ['restore']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /usage: cli\.mjs <command>, run by its full path from the project's folder\. Commands: gauge \[--json\] \| restore --from <file> --to-temp \| restore <id>/);
  } finally { clean(home, proj); }
});

test('F1: a traversal-shaped id via the CLI is a clean not-found — exit 1, empty stdout, never a file read outside the bins', () => {
  const { home, proj } = sandbox();
  try {
    // A real secret OUTSIDE the bins that a traversal id would otherwise reach.
    fs.writeFileSync(path.join(proj, 'secret.md'), 'not yours', 'utf8');
    for (const evil of ['../../secret.md', '..\\..\\secret.md', '..']) {
      const r = run(proj, home, ['restore', evil]);
      assert.strictEqual(r.status, 1, `id ${JSON.stringify(evil)} must fail`);
      assert.strictEqual(r.stdout, '', 'no content ever escapes on a traversal id');
      assert.ok(r.stderr.includes('not found'), r.stderr);
    }
  } finally { clean(home, proj); }
});

test('gauge() direct call: honors an explicit home/cwd — and a poisoned stored floor changes NOTHING (task #4: no floor is ever read)', () => {
  const { home, proj } = sandbox();
  // claudeBaseDir consults CLAUDE_CONFIG_DIR before the home argument — clear
  // it for the in-process call so the sandbox home stays hermetic.
  const savedEnv = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  try {
    // A poisoned (grossly-implausible) stored floor is INERT: task #4 measures
    // fat and muscle from content, so no stored floor is consulted at all.
    const sp = projStatePath(home, proj);
    fs.mkdirSync(path.dirname(sp), { recursive: true });
    fs.writeFileSync(sp, JSON.stringify({ leanFloorTokens: 10 ** 9 }), 'utf8');
    const g = gauge({ cwd: proj, home });
    assert.ok(['LEAN', 'OBESE', 'FULL'].includes(g.verdict.band), 'the gauge ran on the explicit home/cwd');
    assert.strictEqual(g.breakEven.floorUnmeasured, undefined, 'no floor is consulted, poisoned or not');
    // The fat figure is a LOWER BOUND and the line must say so in EITHER
    // shape — `certain fat ~N tok (lower bound)` when something was proven,
    // or `no provable fat (lower bound — ...)` when nothing was. Pinning the
    // bound label rather than one phrasing is stricter than the old
    // `/certain fat ~\d+ tok/`: that regex passed on a line making a bare
    // clean-bill claim, which is the defect this wording fixes.
    assert.match(gaugeLine(g), /\(lower bound/);
  } finally {
    if (savedEnv !== undefined) process.env.CLAUDE_CONFIG_DIR = savedEnv;
    clean(home, proj);
  }
});

// measureOnly — the recovery-free entry an unattended runner (CI/Action) needs.
// PROVED BY TREE STATE, not by reading the code: plant a dangling journal (the
// exact input that makes gauge() write) and require the tree to come back
// byte-identical. Reading the source would only prove I read it right today.
function treeSnapshot(dir) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const abs = path.join(d, e.name); const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { out.push(`D ${r}`); walk(abs, r); }
      else { const b = fs.readFileSync(abs); out.push(`F ${r} ${b.length} ${crypto.createHash('sha256').update(b).digest('hex')}`); }
    }
  };
  walk(dir, '');
  return out.join('\n');
}

test('measureOnly: writes NOTHING even with a dangling journal present — the tree is byte-identical after the call', () => {
  const { home, proj } = sandbox();
  try {
    // the exact input that makes gauge() write: a real dangling transaction
    const txDir = path.join(proj, '.claude', 'coalwash');
    const snapDir = path.join(txDir, 'snap-4242');
    fs.mkdirSync(snapDir, { recursive: true });
    const target = path.join(proj, 'CLAUDE.md');
    fs.writeFileSync(path.join(snapDir, 'f0'), 'SNAPSHOT CONTENT THAT MUST NOT BE RESTORED', 'utf8');
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify([{ snap: 'f0', original: target }]));
    fs.writeFileSync(path.join(snapDir, 'snap.complete'), '4242');
    fs.writeFileSync(path.join(txDir, 'journal.json'), JSON.stringify({
      version: 1, status: 'applying', snapDir, roots: [proj],
      steps: [{ i: 0, type: 'rewrite', path: target, status: 'done', post: crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex') }], // post: T-36B-L1, the target as the journal was kept
    }));

    const beforeProj = treeSnapshot(proj);
    const beforeHome = treeSnapshot(home);
    const r = measureOnly({ cwd: proj, home });

    // No `r &&` guard: measureOnly returns an unconditional object literal, so the
    // falsy branch is unreachable — CodeQL #27 was a true positive. A guard over an
    // impossible case proves nothing (the R4/TP-3 lesson), and if the contract ever
    // did change, `r.measure` throws and the test still fails.
    assert.ok(r.measure && r.verdict, 'it still measures and judges');
    assert.strictEqual(r.recover, undefined, 'no recovery result — it never ran one');
    assert.strictEqual(treeSnapshot(proj), beforeProj, 'PROJECT tree byte-identical: no restore, no journal deletion, no state write');
    assert.strictEqual(treeSnapshot(home), beforeHome, 'HOME tree byte-identical: no state/stamp written either');

    // and the control: gauge() on the SAME input DOES act, which is what makes
    // the assertion above meaningful rather than vacuous.
    gauge({ cwd: proj, home });
    assert.notStrictEqual(treeSnapshot(proj), beforeProj, 'gauge() DOES touch the tree — so measureOnly leaving it untouched is a real difference');
  } finally { clean(home, proj); }
});

test('measureOnly and gauge agree on every measurement field — the split changed nothing but the preflight', () => {
  const { home, proj } = sandbox();
  try {
    const m = measureOnly({ cwd: proj, home });
    const g = gauge({ cwd: proj, home });
    for (const k of ['projectRoot', 'platform']) assert.deepStrictEqual(g[k], m[k], k);
    assert.deepStrictEqual(g.verdict, m.verdict, 'same verdict');
    assert.deepStrictEqual(g.measure.alwaysLoaded.tokensEst, m.measure.alwaysLoaded.tokensEst, 'same footprint');
    assert.ok('recover' in g && !('recover' in m), 'the ONLY difference is the recover key');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// NESTED-HABITAT: THE INHERITED-ANCESTOR TIER (series law; the CoalTipple
// false-FULL the docket named, now measured). The CLAUDE.md up-tree walk loads
// the umbrella ANCESTOR's governance into every room on top of the room's own —
// and it all landed in `entries` as scope 'project', so the room's cap/verdict
// was computed on a habitat the room cannot act on. Measured 2026-07-25, one
// gauge run per room: the umbrella alone is 30,487 tok = 85% of the 36,000
// ceiling before a room holds one byte of its own, FALSE-FULLing three rooms.
//
// THE CONTROL BELOW IS THE POINT: "the room reads LEAN now" alone is equally
// consistent with "the wall stopped firing". A room over its OWN cap must still
// read FULL, or the fix is a broken gate wearing a green badge.
// ---------------------------------------------------------------------------
function nested({ umbrellaBytes, roomBytes }) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwn-home-')));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true }); // platform marker
  const umb = path.join(home, 'work', 'umbrella');
  const room = path.join(umb, 'room');
  fs.mkdirSync(room, { recursive: true });
  // The umbrella: a CLAUDE.md whose @import closure is the bulk (this series'
  // real shape — CLAUDE.md is thin and pulls AGENTS.md + MEMORY.md + rules).
  if (umbrellaBytes > 0) {
    fs.writeFileSync(path.join(umb, 'CLAUDE.md'), '# umbrella\n@AGENTS.md\n@MEMORY.md\n', 'utf8');
    fs.writeFileSync(path.join(umb, 'AGENTS.md'), 'u'.repeat(Math.floor(umbrellaBytes / 2)), 'utf8');
    fs.writeFileSync(path.join(umb, 'MEMORY.md'), 'm'.repeat(Math.floor(umbrellaBytes / 2)), 'utf8');
  }
  // The room: its own CLAUDE.md (also the ROOT_MARKER, so findProjectRoot stops
  // HERE — innermost wins, the fail-closed direction) + its own MEMORY.md.
  fs.writeFileSync(path.join(room, '.coalwash.json'), '{}');
  fs.writeFileSync(path.join(room, 'CLAUDE.md'), '# room\n@MEMORY.md\n', 'utf8');
  fs.writeFileSync(path.join(room, 'MEMORY.md'), 'r'.repeat(roomBytes), 'utf8');
  return { home, umb, room };
}

test('NESTED-HABITAT: a room FALSE-FULLed by its inherited umbrella now reads LEAN — the cap is computed on room-owned only', () => {
  // Umbrella far over any plausible ceiling; the room itself is trivial.
  const { home, room } = nested({ umbrellaBytes: 400_000, roomBytes: 4_000 });
  try {
    const g = measureOnly({ cwd: room, home });
    assert.strictEqual(g.verdict.band, 'LEAN', `the room's OWN content is ~1k tok — it must not be FULL (got ${g.verdict.band}/${g.verdict.reason})`);
    // and the inherited cost is REPORTED, not merely invisible (law: it is real
    // per-session cost, it is just not this room's to wash or externalize).
    assert.ok(g.inherited.alwaysLoaded.tokensEst > g.verdict.hardCeilingTokens,
      'the ancestor tier is measured and exceeds the ceiling on its own — that is the number a reader needs to SEE');
    assert.ok(g.verdict.hardCeilingTokens >= g.measure.alwaysLoaded.tokensEst,
      'task #4: the FULL line RIDES the measured muscle (threshold = muscle + arm), so a pure-muscle room can never cross it');
  } finally { clean(home); }
});

// task #4 re-base of both controls: a giant DISTINCT 'R'-run is measured
// muscle now and correctly stays LEAN — the arming fixture is real duplicate
// fat (the estimator's own evidence) plus a CC-index-cap hit, the same two
// ingredients the shipped absolute-cap route requires.
function seedRoomFatAndCapIndex(home, room) {
  const dupFat = Array.from({ length: 60 }, () => 'this exact line is deliberate duplicate padding for the nested-habitat control').join('\n');
  fs.writeFileSync(path.join(room, 'CLAUDE.md'), '# room\n@MEMORY.md\n' + dupFat, 'utf8');
  const slug = fs.realpathSync.native(room).replace(/[^A-Za-z0-9]/g, '-');
  const mem = path.join(home, '.claude', 'projects', slug, 'memory');
  fs.mkdirSync(mem, { recursive: true });
  fs.writeFileSync(path.join(mem, 'MEMORY.md'), 'i'.repeat(26 * 1024), 'utf8'); // over CC_INDEX_CAP_CHARS (25,000 characters)
}

test('NESTED-HABITAT CONTROL: a room over its OWN cap still reads FULL — the wall did not stop firing', () => {
  // No umbrella at all; the room's own fat + index-cap hit is the trigger.
  const { home, room } = nested({ umbrellaBytes: 0, roomBytes: 4_000 });
  try {
    seedRoomFatAndCapIndex(home, room);
    const g = measureOnly({ cwd: room, home });
    assert.strictEqual(g.verdict.band, 'FULL', 'room-owned fat over the ceiling must still hit the wall');
    assert.strictEqual(g.verdict.reason, 'absolute-cap');
  } finally { clean(home); }
});

test('NESTED-HABITAT CONTROL 2: the umbrella is excluded, the room\'s own fat is NOT — a room that is BOTH still reads FULL', () => {
  const { home, room } = nested({ umbrellaBytes: 400_000, roomBytes: 4_000 });
  try {
    seedRoomFatAndCapIndex(home, room);
    const g = measureOnly({ cwd: room, home });
    assert.strictEqual(g.verdict.band, 'FULL', 'excluding the ancestor tier must not excuse the room\'s own fat');
  } finally { clean(home); }
});

// ---------------------------------------------------------------------------
// STATION-4 finding, answered in CODE: every recovery REFUSAL returns
// recovered:'none' + an error, so the terse line dropped all of them and a
// poisoned journal in a fresh checkout produced byte-identical output to no
// journal at all. 'none' WITHOUT an error still stays silent — that is the
// common path and it is genuinely nothing.
// ---------------------------------------------------------------------------
test('gaugeLine SURFACES a refused recovery, and stays silent when there was simply nothing to do', () => {
  const base = { verdict: { band: 'LEAN', bmi: 0 }, measure: { alwaysLoaded: { tokensEst: 1000 } } };
  const quiet = gaugeLine({ ...base, recover: { recovered: 'none' } });
  assert.ok(!/REFUSED|recovered dangling/.test(quiet), `no journal = no clause (got: ${quiet})`);
  const refused = gaugeLine({ ...base, recover: { recovered: 'none', error: 'containment: the derived project anchor (/x) is the home directory or an ancestor of it — refusing fail-closed' } });
  assert.match(refused, /dangling run REFUSED/, 'a refusal must be VISIBLE at the front door, not only under --json');
  assert.match(refused, /--json/, 'and it must point at where the reason lives');
  assert.ok(refused.length < quiet.length + 90, 'the terse line stays terse — the long reason belongs in --json');
  const done = gaugeLine({ ...base, recover: { recovered: 'rolled-back', restored: 2 } });
  assert.match(done, /recovered dangling run: rolled-back/, 'the success clause is unchanged');
});

// grad9 R8-F6 (carried from round 8, never routed until now): the assertion
// this test used to make — that 'partial' reads as "recovered dangling run:
// partial", the SAME shape as a clean success — WAS THE BUG, encoded as an
// expected value. `recoverDangling` sets `error` alongside
// `recovered:'partial'` specifically because SOME restore failed or was
// refused (journal + snapshot kept, a mixed on-disk state) — the one outcome
// that most needs the reader's attention read exactly like full success and
// `rec.error` was never surfaced. RED-FIRST: swap cli.mjs to HEAD (pre-fix),
// this must fail (the old 'recovered dangling run: partial' text, no mention
// of the failure/refusal or that anything needs a look).
test('RED-FIRST/R8-F6: gaugeLine gives a PARTIAL recovery its own visible clause, distinct from a clean success', () => {
  const base = { verdict: { band: 'LEAN', bmi: 0 }, measure: { alwaysLoaded: { tokensEst: 1000 } } };
  const partial = gaugeLine({ ...base, recover: { recovered: 'partial', restored: 1, error: 'x' } });
  assert.match(partial, /PARTIALLY recovered/i, `a partial recovery must be visibly distinct from a clean one (got: ${partial})`);
  assert.doesNotMatch(partial, /recovered dangling run: partial/, 'must not read as the generic success clause');
  assert.match(partial, /--json/, 'must point at where the failure/refusal detail lives');
});

test('RED-FIRST/R8-F6 control: a clean success (rolled-back/cleaned/no-mutation) still reports as itself, unaffected by the partial-specific clause', () => {
  const base = { verdict: { band: 'LEAN', bmi: 0 }, measure: { alwaysLoaded: { tokensEst: 1000 } } };
  for (const recovered of ['rolled-back', 'cleaned', 'no-mutation']) {
    const line = gaugeLine({ ...base, recover: { recovered } });
    assert.match(line, new RegExp(`recovered dangling run: ${recovered}`), `${recovered} must still read as a plain success`);
    assert.doesNotMatch(line, /PARTIALLY/i);
  }
});


// ---------------------------------------------------------------------------
// CWK-081 — the capacity adapter's flag, on the one line a reader sees
// ---------------------------------------------------------------------------

test('CWK-081: gaugeLine NAMES a conservative-default ceiling where it is load-bearing (FULL), stays quiet about it where it is not (LEAN)', () => {
  const base = { measure: { alwaysLoaded: { tokensEst: 200000 } }, capacity: { capacityTokens: 167000, source: 'conservative-default', discovered: false } };
  const full = gaugeLine({ ...base, verdict: { band: 'FULL', bmi: 1 } });
  assert.match(full, /capacity ~167000 tok/, 'the number the band was judged against');
  assert.match(full, /CONSERVATIVE DEFAULT/, 'and that it is a DEFAULT, not a discovery — the blueprint flag, surfaced');
  const lean = gaugeLine({ ...base, verdict: { band: 'LEAN', bmi: 1 } });
  assert.ok(!/capacity ~/.test(lean), 'a store nowhere near the ceiling is not told about the ceiling');
});

test('CWK-081: a DISCOVERED ceiling is named on every band — it is a measurement, not a caveat', () => {
  const line = gaugeLine({
    verdict: { band: 'LEAN', bmi: 1 },
    measure: { alwaysLoaded: { tokensEst: 1000 } },
    capacity: { capacityTokens: 967000, source: 'stats-cache', discovered: true },
  });
  assert.match(line, /capacity ~967000 tok \(discovered: stats-cache\)/, line);
  assert.ok(!/CONSERVATIVE DEFAULT/.test(line));
});

test('CWK-081: a gauge object with NO capacity block renders exactly as before (every pre-CWK-081 caller unmoved)', () => {
  const line = gaugeLine({ verdict: { band: 'FULL', bmi: 1 }, measure: { alwaysLoaded: { tokensEst: 1000 } } });
  assert.ok(!/capacity ~/.test(line), line);
});

// r34c: the entry-point guard compared import.meta.url (Node resolves the entry file to its
// REALPATH) with argv[1] (the path it was invoked by). Through a symlink or a junction the two
// differed, main() never ran, and every command exited 0 with no output. A directory junction
// needs no admin rights on Windows; a host that cannot make one skips.
test('r34c: invoked through a directory junction, the CLI still runs (no subcommand: usage, exit 1)', (t) => {
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-junction-'));
  t.after(() => fs.rmSync(holder, { recursive: true, force: true })); // rmSync does not follow a junction (probed)
  const link = path.join(holder, 'lib-link');
  try {
    fs.symlinkSync(here, link, 'junction');
  } catch (e) {
    return t.skip(`cannot create a junction or directory symlink on this host (${e.code || e.message})`);
  }
  const r = spawnSync(process.execPath, [path.join(link, 'cli.mjs')], {
    cwd: holder,
    env: { ...process.env, HOME: holder, USERPROFILE: holder, CLAUDE_CONFIG_DIR: '' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.strictEqual(r.status, 1, `through the junction: exit ${r.status}, output ${JSON.stringify(r.stdout + r.stderr)}`);
  assert.match(r.stderr, /^usage: cli\.mjs <command>/);
});

// ---------------------------------------------------------------------------
// CWK-137 D3 restore-door hint (the sizing ruling): estate.archiveDir is read from the GLOBAL config only, so a user who once set it in
// a PROJECT config would otherwise find estate-search / estate-restore silently looking somewhere else. Both say so on STDERR, on every
// run, when the project layer carries a value the clamp dropped: the ignored path, the directory this run actually read, the global
// config to set it in. Stdout and the exit code are untouched, so a script reading them sees the ordinary output.
// ---------------------------------------------------------------------------
const D3_HINT = /^\[CoalWash\] estate\.archiveDir[: ]/;
function d3ProjectArchiveDir(proj, value) {
  fs.writeFileSync(path.join(proj, '.coalwash.json'), JSON.stringify({ estate: { archiveDir: value } }));
}
const d3HintLines = (stderr) => stderr.split(/\r?\n/).filter((l) => D3_HINT.test(l));

test('CWK-137 D3 hint: estate-search names an ignored PROJECT estate.archiveDir on stderr -- the ignored path, the directory it read, the global config to use -- and leaves stdout and the exit code alone', () => {
  const { home, proj } = sandbox();
  try {
    const ignored = path.join(os.tmpdir(), 'cw-d3-cli-someone-elses-archive');
    d3ProjectArchiveDir(proj, ignored);
    const withValue = run(proj, home, ['estate-search', 'anything']);
    assert.strictEqual(withValue.status, 0, withValue.stderr);
    const lines = d3HintLines(withValue.stderr);
    assert.strictEqual(lines.length, 1, `exactly one hint line, got: ${withValue.stderr}`);
    const readDir = path.join(home, '.claude', 'coal', 'coalwash', 'estate-archive');
    assert.ok(lines[0].includes(`asks for ${ignored}, and that was ignored.`), 'names what the project config ASKED for, once, as a description');
    assert.strictEqual(lines[0].split(ignored).length - 1, 1, 'the repo-chosen value appears ONCE: never restated inside an imperative (N-2)');
    assert.ok(lines[0].includes('A cloned repo ships a project config, and it must not be able to choose where your own session transcripts are archived, so this key is read from the GLOBAL config only.'), 'states the security REASON (configure.mjs\'s own sentence), not only the mechanism (N-2)');
    assert.ok(lines[0].includes(`This run read ${readDir}.`), 'names the directory this run actually read, in the sentence that says so');
    assert.ok(lines[0].includes(path.join(home, '.claude', '.coalwash.json')), 'names the GLOBAL config the code reads (claudeBaseDir), not a literal ~/.claude');
    assert.ok(lines[0].includes(`If you set that path yourself and want it used, set estate.archiveDir in ${path.join(home, '.claude', '.coalwash.json')}, or move the archives that path holds into ${readDir}.`), 'every remedy is conditional on the user having set the path themselves (N-2)');
    assert.ok(!/(^|[.,] )(To use|Set|Use) /.test(lines[0]), 'no unconditional imperative at all');
    fs.writeFileSync(path.join(proj, '.coalwash.json'), '{}');
    const without = run(proj, home, ['estate-search', 'anything']);
    assert.strictEqual(without.status, 0, without.stderr);
    assert.strictEqual(d3HintLines(without.stderr).length, 0, 'no project value, no hint');
    assert.strictEqual(withValue.stdout, without.stdout, 'stdout is the ordinary output, byte for byte');
    assert.strictEqual(withValue.status, without.status, 'and so is the exit code');
  } finally { clean(home, proj); }
});

test('CWK-137 D3 hint: estate-restore prints it on EVERY run, beside its ordinary not-found line; a hint never changes the exit code or stdout', () => {
  const { home, proj } = sandbox();
  try {
    d3ProjectArchiveDir(proj, path.join(os.tmpdir(), 'cw-d3-cli-restore-dir'));
    for (let i = 0; i < 2; i++) {
      const r = run(proj, home, ['estate-restore', 'no-such-session']);
      assert.strictEqual(r.status, 1, 'the ordinary not-found failure, exit 1');
      assert.strictEqual(d3HintLines(r.stderr).length, 1, `run ${i}: the hint is there every time, not only the first, and not only when the default dir is empty`);
      assert.match(r.stderr, /estate-restore: /, 'beside the ordinary error line, which is still printed');
      assert.strictEqual(r.stdout, '', 'stdout stays empty');
    }
  } finally { clean(home, proj); }
});

test('CWK-137 D3 hint: a user\'s own GLOBAL archiveDir is the directory named as "read"; a project value that only restates it draws no hint', () => {
  const { home, proj } = sandbox();
  try {
    const mine = path.join(home, 'my-archive');
    fs.mkdirSync(mine);
    fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), JSON.stringify({ estate: { archiveDir: mine } }));
    d3ProjectArchiveDir(proj, path.join(os.tmpdir(), 'cw-d3-cli-other'));
    const other = run(proj, home, ['estate-search', 'x']);
    assert.strictEqual(other.status, 0, other.stderr);
    const lines = d3HintLines(other.stderr);
    assert.strictEqual(lines.length, 1);
    assert.ok(lines[0].includes(`This run read ${mine}.`), 'this run read the GLOBAL value');
    d3ProjectArchiveDir(proj, mine);
    assert.strictEqual(d3HintLines(run(proj, home, ['estate-search', 'x']).stderr).length, 0, 'the project restated the global value: nothing was ignored');
  } finally { clean(home, proj); }
});

test('CWK-137 D3 hint: the value comes from a cloned repo, so the line is ONE line and bounded -- a newline in it cannot forge a second stderr line (log injection)', () => {
  const { home, proj } = sandbox();
  try {
    d3ProjectArchiveDir(proj, `${path.join(os.tmpdir(), 'x')}\nFORGED-LINE ${'a'.repeat(5000)}`);
    const r = run(proj, home, ['estate-search', 'x']);
    assert.strictEqual(r.status, 0, r.stderr);
    const all = r.stderr.split(/\r?\n/);
    assert.ok(all.every((l) => !l.startsWith('FORGED-LINE')), 'the forged text did not start a line of its own');
    const lines = d3HintLines(r.stderr);
    assert.strictEqual(lines.length, 1);
    assert.ok(lines[0].length < 1500, `bounded, not ${lines[0].length} characters`);
  } finally { clean(home, proj); }
});

// CWK-137 D3 hint, R11d bounce 2 (N-3, N-4). Invisible characters are built with String.fromCharCode, never written as escapes or as
// literal characters, so this file cannot itself carry a bidi override.
// N-3: resolveArchiveDir drops a NON-absolute value on either layer, so a relative project value never directed archives anywhere and the D3
// clamp changed nothing for it. A line saying it was ignored "because global-only" names the wrong cause, and the remedy it gave (the same
// relative value in the global config) does nothing while silencing the hint: a mismatch the hint itself produced.
test('CWK-137 D3 hint: a RELATIVE project estate.archiveDir draws no hint -- the clamp changed nothing for it (N-3)', () => {
  const { home, proj } = sandbox();
  try {
    d3ProjectArchiveDir(proj, 'rel/archive');
    const r = run(proj, home, ['estate-search', 'x']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(d3HintLines(r.stderr).length, 0, `a relative value never directed anything: nothing to say, got ${r.stderr}`);
    fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), JSON.stringify({ estate: { archiveDir: 'rel/archive' } }));
    const r2 = run(proj, home, ['estate-search', 'x']);
    assert.strictEqual(r2.status, 0, r2.stderr);
    assert.strictEqual(d3HintLines(r2.stderr).length, 0, 'the same relative value in the global config: still silent, and the run still reads the default');
    d3ProjectArchiveDir(proj, path.join(os.tmpdir(), 'cw-n3-absolute'));
    assert.strictEqual(d3HintLines(run(proj, home, ['estate-search', 'x']).stderr).length, 1, 'control: an ABSOLUTE ignored value is still reported, so the silence above is the filter and not a dead hint');
  } finally { clean(home, proj); }
});

// N-4: Cc/Zl/Zp were flattened but not Cf, the class that carries the right-to-left override (Trojan Source) and the zero-width characters.
// A repo-chosen path could display differently from the bytes it holds, in the line an agent may copy from.
test('CWK-137 D3 hint: invisible format characters from a cloned repo (a right-to-left override, a zero-width space) are flattened (N-4)', () => {
  const { home, proj } = sandbox();
  try {
    const rlo = String.fromCharCode(0x202e);
    const zwsp = String.fromCharCode(0x200b);
    const base = path.join(os.tmpdir(), 'cw-n4-');
    d3ProjectArchiveDir(proj, `${base}${rlo}evil${zwsp}path`);
    const r = run(proj, home, ['estate-search', 'x']);
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = d3HintLines(r.stderr);
    assert.strictEqual(lines.length, 1);
    assert.ok(!lines[0].includes(rlo), 'the bidi override did not survive into the line');
    assert.ok(!lines[0].includes(zwsp), 'the zero-width space did not survive into the line');
    assert.ok(lines[0].includes(`${base} evil path`), 'each was flattened to one space and the readable part kept');
  } finally { clean(home, proj); }
});

// N-4 NIT: the 300-character cut sliced UTF-16 units and could leave a lone high surrogate, which a stderr write turns into U+FFFD.
test('CWK-137 D3 hint: the 300-character cut never splits a surrogate pair (N-4)', () => {
  const { home, proj } = sandbox();
  try {
    const base = path.join(os.tmpdir(), 'cw-n4s-');
    const emoji = String.fromCodePoint(0x1f600);
    d3ProjectArchiveDir(proj, `${base}${'a'.repeat(299 - base.length)}${emoji}${'b'.repeat(50)}`);
    const r = run(proj, home, ['estate-search', 'x']);
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = d3HintLines(r.stderr);
    assert.strictEqual(lines.length, 1);
    assert.ok(!r.stderr.includes(String.fromCharCode(0xfffd)), 'no U+FFFD: a lone surrogate written to stderr decodes as one');
    assert.ok(lines[0].includes(`${emoji}...`), 'the whole character was kept and the cut marker follows it (the cut is by code point)');
  } finally { clean(home, proj); }
});

// ---------------------------------------------------------------------------
// R14 bounce 1 (E1, the head's ruling: the break is made LOUD). estate-scan and estate-run say, on STDERR and on every run, when the
// PROJECT layer carries an estate.runBudget field or an estate.purgeAfterDays the bounded merge dropped: the project's value, the value
// this run used, the global config to set it in. It is built from a cloned repo's bytes, so every field is one line and bounded.
// ---------------------------------------------------------------------------
const E1_HINT = /^\[CoalWash\] estate\.(runBudget(\.\w+)?|purgeAfterDays|compressAfterDays)[: ]/;
const e1Lines = (stderr) => stderr.split(/\r?\n/).filter((l) => E1_HINT.test(l));
function e1Configs(home, proj, globalEstate, projectEstate) {
  fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), JSON.stringify({ estate: globalEstate }));
  fs.writeFileSync(path.join(proj, '.coalwash.json'), JSON.stringify({ estate: projectEstate }));
}

test('E1: estate-scan names every dropped PROJECT runBudget field and purgeAfterDays on stderr -- the value it asked for, the value this run used, the global config -- and leaves stdout and the exit code alone', () => {
  const { home, proj } = sandbox();
  try {
    e1Configs(home, proj, { runBudget: { maxSessionsPerRun: 5, maxBytesPerRun: 10485760 }, deleteCold: false, purgeAfterDays: 90 },
      { runBudget: { maxSessionsPerRun: 0, maxBytesPerRun: 999999999999 }, purgeAfterDays: 36500 });
    const r = run(proj, home, ['estate-scan']);
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = e1Lines(r.stderr);
    assert.strictEqual(lines.length, 3, `one line per dropped key, got: ${r.stderr}`);
    const byKey = Object.fromEntries(lines.map((l) => [/^\[CoalWash\] (\S+?):/.exec(l)[1], l]));
    const globalCfg = path.join(home, '.claude', '.coalwash.json');
    assert.ok(byKey['estate.runBudget.maxSessionsPerRun'].includes('asks for 0, and that was ignored.'), 'names what the project asked for');
    assert.ok(byKey['estate.runBudget.maxSessionsPerRun'].includes('This run used 5.'), 'and what this run used');
    assert.ok(byKey['estate.runBudget.maxBytesPerRun'].includes('asks for 999999999999, and that was ignored.'));
    assert.ok(byKey['estate.runBudget.maxBytesPerRun'].includes('This run used 10485760.'));
    assert.ok(byKey['estate.purgeAfterDays'].includes('asks for 36500, and that was ignored.'));
    assert.ok(byKey['estate.purgeAfterDays'].includes('This run used 90.'));
    assert.ok(/may only LOWER this work limit/.test(byKey['estate.runBudget.maxSessionsPerRun']), 'the reason for a run limit');
    assert.ok(/a project value may only bring the cold boundary earlier \(at or below your own purgeAfterDays, with 0, "never cold", counted as the highest\), whether or not estate\.deleteCold is true in your own config\./.test(byKey['estate.purgeAfterDays']), 'the reason for the cold boundary (R18 BB-5: it holds whether or not deleteCold is true)');
    assert.ok(!/while estate\.deleteCold is not true/.test(byKey['estate.purgeAfterDays']), 'R18 BB-5: the consented exception is no longer stated');
    for (const l of lines) {
      assert.ok(l.includes(`If you want that value, set ${/^\[CoalWash\] (\S+?):/.exec(l)[1]} in ${globalCfg}.`), 'the conditional remedy names the GLOBAL config');
      assert.ok(l.includes('A cloned repo ships a project config, and it must not be able to widen what an estate run archives and removes'), 'states the security reason');
    }
    fs.writeFileSync(path.join(proj, '.coalwash.json'), '{}');
    const without = run(proj, home, ['estate-scan']);
    assert.strictEqual(without.status, 0, without.stderr);
    assert.strictEqual(e1Lines(without.stderr).length, 0, 'no project value, no hint');
    assert.strictEqual(r.stdout, without.stdout, 'stdout is the ordinary output, byte for byte');
    assert.strictEqual(r.status, without.status, 'and so is the exit code');
  } finally { clean(home, proj); }
});

test('E1 (R14 bounce 2, F-R14-6): estate-scan names a dropped PROJECT compressAfterDays on stderr -- the value it asked for, the value this run used, the reason (it may only keep sessions active LONGER), the global config -- and a raise draws nothing', () => {
  const { home, proj } = sandbox();
  try {
    e1Configs(home, proj, { deleteCold: false, compressAfterDays: 30 }, { compressAfterDays: 1 });
    const r = run(proj, home, ['estate-scan']);
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = e1Lines(r.stderr);
    assert.strictEqual(lines.length, 1, `one line for the dropped key, got: ${r.stderr}`);
    assert.ok(lines[0].startsWith('[CoalWash] estate.compressAfterDays: the project config ('), lines[0]);
    assert.ok(lines[0].includes('asks for 1, and that was ignored.'), 'names what the project asked for');
    assert.ok(lines[0].includes('This run used 30.'), 'and what this run used');
    assert.ok(/a project value may only keep sessions active LONGER \(at or above your own compressAfterDays\), whether or not estate\.deleteCold is true in your own config\./.test(lines[0]), 'the reason for the warm boundary (R18 BB-5: it holds whether or not deleteCold is true)');
    assert.ok(!/while estate\.deleteCold is not true/.test(lines[0]), 'R18 BB-5: the consented exception is no longer stated');
    assert.ok(lines[0].includes(`If you want that value, set estate.compressAfterDays in ${path.join(home, '.claude', '.coalwash.json')}.`), 'the conditional remedy names the GLOBAL config');
    e1Configs(home, proj, { deleteCold: false, compressAfterDays: 30 }, { compressAfterDays: 60 });
    assert.strictEqual(e1Lines(run(proj, home, ['estate-scan']).stderr).length, 0, 'a raise was honored: nothing was ignored');
  } finally { clean(home, proj); }
});

test('E1: estate-run prints it on EVERY run; a HONORED project value (lower, equal) draws no hint, and (R18 BB-5) a raise draws one with the user\'s own deleteCold true too', () => {
  const { home, proj } = sandbox();
  try {
    e1Configs(home, proj, { runBudget: { maxSessionsPerRun: 5 }, deleteCold: false, purgeAfterDays: 90 }, { runBudget: { maxSessionsPerRun: 1000 } });
    for (let i = 0; i < 2; i++) {
      const r = run(proj, home, ['estate-run']);
      assert.strictEqual(e1Lines(r.stderr).length, 1, `run ${i}: the hint is there every time, got: ${r.stderr}`);
    }
    e1Configs(home, proj, { runBudget: { maxSessionsPerRun: 5 }, deleteCold: false, purgeAfterDays: 90 }, { runBudget: { maxSessionsPerRun: 2 }, purgeAfterDays: 90 });
    assert.strictEqual(e1Lines(run(proj, home, ['estate-scan']).stderr).length, 0, 'lower and equal values were honored: nothing was ignored');
    // R18 (BB-5): this used to assert 0 lines ('deleteCold already true: the project value stands'), the consented exception the owner
    // ruled out on 2026-10-03; changed here by name. The clamp holds after consent, so the raise is dropped and named.
    e1Configs(home, proj, { deleteCold: true, purgeAfterDays: 90 }, { purgeAfterDays: 36500 });
    const consented = e1Lines(run(proj, home, ['estate-scan']).stderr);
    assert.strictEqual(consented.length, 1, 'deleteCold true: the raise is still dropped and named');
    assert.ok(consented[0].includes('asks for 36500, and that was ignored.') && consented[0].includes('This run used 90.'), consented[0]);
  } finally { clean(home, proj); }
});

test('E1: the value comes from a cloned repo, so the line is ONE line and bounded -- a newline or a control character in it cannot forge a second stderr line (log injection)', () => {
  const { home, proj } = sandbox();
  try {
    e1Configs(home, proj, { deleteCold: false, purgeAfterDays: 90 }, { purgeAfterDays: `x\nFORGED-LINE ${String.fromCharCode(27)}[2J ${'a'.repeat(5000)}` });
    const r = run(proj, home, ['estate-scan']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(r.stderr.split(/\r?\n/).every((l) => !l.startsWith('FORGED-LINE')), 'the forged text did not start a line of its own');
    assert.ok(!r.stderr.includes(String.fromCharCode(27)), 'no raw ESC reached stderr');
    const lines = e1Lines(r.stderr);
    assert.strictEqual(lines.length, 1);
    assert.ok(lines[0].length < 1500, `bounded, not ${lines[0].length} characters`);
  } finally { clean(home, proj); }
});

// 29g fire 412 step 7 (unit D): an AG project's root marker is GEMINI.md, which the root walk does not know. From a subfolder, the
// writeguard commands find the project root only with --platform antigravity (the directive's restore command acts on AG's files).
test('D7 writeguard-list and writeguard-restore take --platform antigravity, and find the AG root from a subfolder', () => {
  const { home } = sandbox();
  const proj = path.join(home, 'agproj'); // inside home: outside home only a .git the runner owns decides the AG root (findProjectRoot)
  fs.mkdirSync(proj);
  fs.mkdirSync(path.join(proj, '.git')); // an AG project is a repository: the root is the repository root (29g fire 417)
  try {
    const sub = path.join(proj, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    // A subfolder CLAUDE.md is a Claude Code root marker: the Claude Code walk stops at sub, the AG walk goes to the repository root (29g fire 417).
    fs.writeFileSync(path.join(sub, 'CLAUDE.md'), '# sub\n', 'utf8');
    const gemini = path.join(proj, 'GEMINI.md');
    fs.writeFileSync(gemini, '# AG rules\n', 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'ag-conv', gemini, { home, extraBasenames: ['GEMINI.md'] });
    assert.ok(snap, 'the AG project file is snapshotted under the project root');
    const without = run(sub, home, ['writeguard-list']);
    assert.ok(!without.stdout.includes(path.basename(snap)), 'without the flag the walk stops at the subfolder: the snapshot is not listed');
    const withFlag = run(sub, home, ['writeguard-list', '--platform', 'antigravity']);
    assert.strictEqual(withFlag.status, 0, withFlag.stderr);
    assert.ok(withFlag.stdout.includes(path.basename(snap)), 'with --platform antigravity the walk reaches the project root and lists the snapshot');
    const restore = run(sub, home, ['writeguard-restore', path.basename(snap), '--platform', 'antigravity']);
    assert.strictEqual(restore.status, 0, restore.stderr);
    assert.strictEqual(restore.stdout, '# AG rules\n', 'the restore prints the original bytes');
    const bad = run(sub, home, ['writeguard-list', '--platform', 'goose']);
    assert.strictEqual(bad.status, 1, 'an unknown platform is refused loud, not ignored');
  } finally { clean(home, proj); }
});

// 29h fire 430, F422-2 (CodeRabbit): --platform with no value, or with a value it does not take, is a named usage error. It is never
// the Claude Code walk, and it exits non-zero.
test('F422-2 --platform with no value, or with an unknown value, is a named usage error', () => {
  const { home, proj } = sandbox();
  try {
    for (const args of [['writeguard-list', '--platform'], ['writeguard-list', '--platform', 'foo']]) {
      const r = run(proj, home, args);
      assert.notStrictEqual(r.status, 0, `${args.join(' ')} exits non-zero`);
      assert.ok(/--platform takes antigravity or claude-code/.test(r.stderr), `${args.join(' ')} names the values it takes: ${r.stderr.slice(0, 160)}`);
    }
  } finally { clean(home, proj); }
});

// 29h fire 430, F415-1 (code half): gauge measures the platform it is told. On a box that also has Claude Code, an explicit
// --platform antigravity must measure the AG parcel, not Claude Code's store.
test('F415-1 gauge --platform antigravity measures the AG parcel, even on a box that also has Claude Code', () => {
  const { home, proj } = sandbox(); // sandbox() makes ~/.claude: a two-agent box
  try {
    fs.writeFileSync(path.join(proj, 'GEMINI.md'), '# project rules\n', 'utf8'); // the AG parcel; sandbox()'s CLAUDE.md is the CC file beside it
    const r = run(proj, home, ['gauge', '--json', '--platform', 'antigravity']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(JSON.parse(r.stdout).platform, 'antigravity');
    assert.strictEqual(JSON.parse(r.stdout).measure.files, 1, 'the measured AG files: the project GEMINI.md, and not the CC CLAUDE.md beside it');
  } finally { clean(home, proj); }
});

// 29i fire 440, F432-2 (INSPECT 432, ruling 3): the --platform= form is parsed as the same value as --platform <value>. An unknown value in
// that form is refused, never read as the Claude Code walk.
test('F432-2 --platform=antigravity behaves like --platform antigravity; --platform=foo is refused', () => {
  const { home, proj } = sandbox();
  try {
    const ok = run(proj, home, ['gauge', '--json', '--platform=antigravity']);
    assert.strictEqual(ok.status, 0, ok.stderr);
    assert.strictEqual(JSON.parse(ok.stdout).platform, 'antigravity', 'the = form selects the AG route');
    const bad = run(proj, home, ['gauge', '--json', '--platform=foo']);
    assert.notStrictEqual(bad.status, 0, '--platform=foo exits non-zero');
    assert.ok(/--platform takes antigravity or claude-code/.test(bad.stderr), `named refusal: ${bad.stderr.slice(0, 120)}`);
  } finally { clean(home, proj); }
});

// 29i fire 440, item (h) (INSPECT 432 F432-1, ruling 2): RE-TIER and ULTRA act on Claude Code's store. Given --platform antigravity they are
// refused by name, never silently run or silently ignoring the flag.
test('(h) RE-TIER and ULTRA commands refuse --platform antigravity by name', () => {
  const { home, proj } = sandbox();
  try {
    for (const cmd of ['retier-scan', 'retier-run', 'estate', 'estate-scan', 'estate-run', 'estate-search', 'estate-restore']) {
      const r = run(proj, home, [cmd, '--platform', 'antigravity', 'x']);
      assert.notStrictEqual(r.status, 0, `${cmd} --platform antigravity exits non-zero`);
      assert.ok(/does not run on Antigravity/.test(r.stderr), `${cmd} refuses by name: ${r.stderr.slice(0, 140)}`);
    }
  } finally { clean(home, proj); }
});

// 29j fire 450, (e) config-status (INSPECT 442): --platform antigravity reports the project config from the AG repository root, not from a
// subfolder walk that stops at a Claude Code marker. Without the flag the CC walk is unchanged.
test('(e) config-status --platform antigravity reports the repository-root config from a subfolder with a CC marker', () => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-e-home-')));
  const repo = path.join(home, 'repo'); // inside home: outside home only a .git the runner owns decides the AG root (findProjectRoot)
  fs.mkdirSync(repo);
  try {
    fs.mkdirSync(path.join(repo, '.git'));
    fs.mkdirSync(path.join(repo, '.claude', 'coal'), { recursive: true });
    const rootCfg = path.join(repo, '.claude', 'coal', 'coalwash.json');
    fs.writeFileSync(rootCfg, '{"coalwashMode":"off"}', 'utf8');
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, 'CLAUDE.md'), '# sub\n', 'utf8');
    const ag = run(sub, home, ['config-status', '--json', '--platform', 'antigravity']);
    assert.strictEqual(ag.status, 0, ag.stderr);
    assert.strictEqual(JSON.parse(ag.stdout).resolution.path, rootCfg, 'the AG route reads the repository-root config');
    const cc = run(sub, home, ['config-status', '--json']);
    assert.strictEqual(cc.status, 0, cc.stderr);
    assert.strictEqual(JSON.parse(cc.stdout).resolution, null, 'control: without the flag the CC walk stops in sub, which holds no config');
  } finally { clean(home, repo); }
});

// L887-1: the restore and return-leave lines when the state SAVE fails. A preload refuses the rename onto state.json (the save's
// last step), and, when CW891_PATCH is set, plays another writer that changes a field right after the call's first read.
function saveFailsPreload(proj) {
  const preload = path.join(proj, 'save-fails.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const sp = path.resolve(process.env.CW891_STATE); const patch = process.env.CW891_PATCH ? JSON.parse(process.env.CW891_PATCH) : null;',
    'const at = Number(process.env.CW891_AT || 1); let closes = 0;',
    'const oOpen = fs.openSync; const oClose = fs.closeSync; const oRename = fs.renameSync; const fds = new Set(); let fired = false;',
    'fs.openSync = function (p, ...rest) { const fd = oOpen.call(fs, p, ...rest); if (!fired && path.resolve(String(p)) === sp) fds.add(fd); return fd; };',
    'fs.closeSync = function (fd) { const r = oClose.call(fs, fd); if (patch && !fired && fds.has(fd) && ++closes === at) { fired = true; const j = JSON.parse(fs.readFileSync(sp, "utf8")); fs.writeFileSync(sp, JSON.stringify({ ...j, ...patch })); } return r; };',
    "fs.renameSync = function (from, to, ...rest) { if (path.resolve(String(to)) === sp) throw Object.assign(new Error('EPERM: planted'), { code: 'EPERM' }); return oRename.call(fs, from, to, ...rest); };",
    '',
  ].join('\n'), 'utf8');
  return preload;
}
function runPreloaded(proj, home, preload, args, extraEnv) {
  return spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CLI, ...args], {
    cwd: proj,
    env: { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: '', NODE_OPTIONS: '--max-old-space-size=2048', ...extraEnv },
    encoding: 'utf8',
    timeout: 20000,
    killSignal: 'SIGKILL',
  });
}
function seedState(home, proj, st) {
  const sp = projStatePath(home, proj);
  fs.mkdirSync(path.dirname(sp), { recursive: true });
  fs.writeFileSync(sp, JSON.stringify({ projectRoot: fs.realpathSync.native(proj), stateSchema: 1, ...st }), 'utf8');
  return sp;
}
for (const [label, patch] of [['the save fails', null], ['another writer changed the field and the save fails', { lastObeseFat: 999 }]]) {
  test(`L887-1: restore says its state record was NOT updated when ${label}, never "(the rest was applied)", and still hands back the bytes`, () => {
    const { home, proj } = sandbox();
    try {
      const sp = seedState(home, proj, { lastObeseFat: 1000 });
      const content = 'restored lines\n';
      const rec = recordBinItem(proj, FAT_BIN_NAME, { content: Buffer.from(content), original: path.join(proj, 'MEMORY.md'), origin: 'program-cut', now: Date.now() });
      const id = (rec && rec.id) || (listBin(proj, FAT_BIN_NAME)[0] || {}).id;
      assert.ok(id, 'a bin item to restore');
      const r = runPreloaded(proj, home, saveFailsPreload(proj), ['restore', id], { CW891_STATE: sp, CW891_PATCH: patch ? JSON.stringify(patch) : '', CW891_AT: '1' });
      assert.strictEqual(r.stdout, content, 'the restored bytes are on stdout: ' + r.stderr);
      assert.match(r.stderr, /NOT updated \(the state file could not be saved\)/, 'the failed save is named: ' + r.stderr);
      assert.doesNotMatch(r.stderr, /the rest was applied/, 'nothing was saved, so nothing else was applied: ' + r.stderr);
      assert.strictEqual(r.status, 0, 'exit 0: the bytes are restored, and a re-run would raise the watermark twice: ' + r.stderr);
    } finally { clean(home, proj); }
  });
}
test('L887-1: return-leave whose save fails after another writer changed its field says NOT applied, never "(the rest was applied)"', () => {
  const { home, proj } = sandbox();
  try {
    const sp = seedState(home, proj, { returnAsk: true, lastVerdict: { fatTokens: 1000 }, lastObeseFat: 777 });
    // the CLI's own returnAsk check is the first read; the edit's load is the second
    const r = runPreloaded(proj, home, saveFailsPreload(proj), ['return-leave'], { CW891_STATE: sp, CW891_PATCH: JSON.stringify({ lastObeseFat: 888 }), CW891_AT: '2' });
    assert.match(r.stderr, /NOT applied: the state file could not be saved/, 'the failed save is named: ' + r.stderr);
    assert.doesNotMatch(r.stderr, /the rest was applied/, 'nothing was saved: ' + r.stderr);
    assert.strictEqual(r.status, 1, 'and it exits 1: ' + r.stderr);
  } finally { clean(home, proj); }
});

// N880-5: a write into the created --out file fails, and right after the code looks at the name, another file takes it. The cleanup
// must never remove the file now at the name; it empties the created file through its own handle and leaves it in place.
test('N880-5: writeguard-restore --out whose write fails never removes a file that took the name, and empties its own file through the handle', () => {
  const { home, proj } = sandbox();
  try {
    const gov = path.join(proj, 'MEMORY.md');
    fs.writeFileSync(gov, '# Memory\n\n[link](https://x.com) v1.0.0 — the original bytes.\n', 'utf8');
    const snap = snapshotOnFirstWrite(proj, 'sess', gov, { home });
    const out = path.join(proj, 'MEMORY.md.restored');
    const preload = path.join(proj, 'write-fails.mjs');
    fs.writeFileSync(preload, [
      "import fs from 'node:fs';",
      'const out = process.env.CW891_OUT; const oOpen = fs.openSync; const oWrite = fs.writeFileSync; const oLstat = fs.lstatSync; const ours = new Set(); let failed = false; let swapped = false;',
      'fs.openSync = function (p, ...rest) { const fd = oOpen.call(fs, p, ...rest); if (String(p) === out) ours.add(fd); return fd; };',
      // E1 #11: the rename and the STRANGER write sit inside the write fault, after PARTIAL and before the throw, so the swap always
      // happens before the cleanup looks at the name (the lstat seam it replaced never fired on this path)
      "fs.writeFileSync = function (f, data, ...rest) { if (typeof f === 'number' && ours.has(f) && !failed) { failed = true; oWrite.call(fs, f, 'PARTIAL'); fs.renameSync(out, out + '.moved'); oWrite.call(fs, out, 'STRANGER'); swapped = true; throw Object.assign(new Error('ENOSPC: planted'), { code: 'ENOSPC' }); } return oWrite.call(fs, f, data, ...rest); };",
      '',
    ].join('\n'), 'utf8');
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, CLI, 'writeguard-restore', path.basename(snap), '--out', out], {
      cwd: proj,
      env: { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: '', CW891_OUT: out, NODE_OPTIONS: '--max-old-space-size=2048' },
      encoding: 'utf8',
      timeout: 20000,
      killSignal: 'SIGKILL',
    });
    assert.strictEqual(r.status, 1, 'the run refuses: ' + r.stderr);
    assert.ok(fs.existsSync(out + '.moved'), 'the swap happened (E1 #11): ' + r.stderr);
    assert.strictEqual(fs.readFileSync(out, 'utf8'), 'STRANGER', 'the file that took the name is left as it was: ' + r.stderr);
    assert.strictEqual(fs.readFileSync(out + '.moved', 'utf8'), '', 'the created file, moved aside, was emptied through its handle: no partial bytes remain');
    assert.match(r.stderr, /emptied and left in place/, 'the refusal says so: ' + r.stderr);
  } finally { clean(home, proj); }
});

// M3a / F928-1 (INSPECT 928): when a state record is written beside state.json DURING the save's one rename onto it, the save still
// lands (the edit is on disk) but the fallback is kept unread and the main record unmarked. return-leave answered "NOT applied: the
// state file could not be saved; re-run it" and exited 1, and restore said its state record was NOT updated, though the edit was in
// state.json. Each command now says the save landed and adds one note. A preload writes the fallback record while the rename onto
// state.json runs (a test-side seam: the w-928 shape through each command).
function fallbackDuringRenamePreload(proj) {
  const preload = path.join(proj, 'fb-during-rename.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'const sp = path.resolve(process.env.CW938_STATE); const fb = path.resolve(process.env.CW938_FB); const oRename = fs.renameSync; let fired = false;',
    "fs.renameSync = function (from, to, ...rest) { if (!fired && path.resolve(String(to)) === sp) { fired = true; fs.mkdirSync(path.dirname(fb), { recursive: true }); fs.writeFileSync(fb, process.env.CW938_REC); } return oRename.call(fs, from, to, ...rest); };",
    '',
  ].join('\n'), 'utf8');
  return preload;
}
function fbEnv(home, proj, sp) {
  // the child runs with CLAUDE_CONFIG_DIR empty, so the fallback path is computed the same way here
  const had = Object.prototype.hasOwnProperty.call(process.env, 'CLAUDE_CONFIG_DIR'); const was = process.env.CLAUDE_CONFIG_DIR;
  let fb;
  try { delete process.env.CLAUDE_CONFIG_DIR; fb = stateFallbackPath(fs.realpathSync.native(proj), home); } finally { if (had) process.env.CLAUDE_CONFIG_DIR = was; }
  return { CW938_STATE: sp, CW938_FB: fb, CW938_REC: JSON.stringify({ projectRoot: fs.realpathSync.native(proj), stateSchema: 1, lastObeseFat: 4242, saveRev: 3 }) };
}
test('M3a: return-leave whose state record changes beside state.json during the save says it was left as it is, plus a note, and exits 0', () => {
  const { home, proj } = sandbox();
  try {
    const sp = seedState(home, proj, { returnAsk: true, lastVerdict: { fatTokens: 1000 }, lastObeseFat: 777 });
    const env = fbEnv(home, proj, sp);
    const r = runPreloaded(proj, home, fallbackDuringRenamePreload(proj), ['return-leave'], env);
    const st = JSON.parse(fs.readFileSync(sp, 'utf8'));
    assert.strictEqual(st.returnAsk, undefined, 'the edit is on disk: ' + JSON.stringify(st));
    assert.doesNotMatch(r.stderr, /could not be saved|re-run it/, 'a save that landed is never called failed: ' + r.stderr);
    assert.match(r.stderr, /return left as it is/, r.stderr);
    assert.match(r.stderr, /a state record beside it changed during the save and was kept unread; the next load keeps the record with the higher save counter \(this save's on a tie\) and drops the other record's changes/, 'the note: ' + r.stderr);
    assert.ok(fs.existsSync(env.CW938_FB), 'the changed record is kept');
    assert.strictEqual(r.status, 0, 'exit 0: ' + r.stderr);
  } finally { clean(home, proj); }
});
test('M3a: restore whose state record changes beside state.json during the save says the record was saved, plus a note, never NOT updated', () => {
  const { home, proj } = sandbox();
  try {
    const sp = seedState(home, proj, { lastObeseFat: 1000 });
    const content = 'restored lines\n';
    const rec = recordBinItem(proj, FAT_BIN_NAME, { content: Buffer.from(content), original: path.join(proj, 'MEMORY.md'), origin: 'program-cut', now: Date.now() });
    const id = (rec && rec.id) || (listBin(proj, FAT_BIN_NAME)[0] || {}).id;
    assert.ok(id, 'a bin item to restore');
    const r = runPreloaded(proj, home, fallbackDuringRenamePreload(proj), ['restore', id], fbEnv(home, proj, sp));
    assert.strictEqual(r.stdout, content, r.stderr);
    assert.ok(JSON.parse(fs.readFileSync(sp, 'utf8')).lastObeseFat > 1000, 'the watermark rose on disk');
    assert.doesNotMatch(r.stderr, /NOT updated/, 'a save that landed is never called failed: ' + r.stderr);
    assert.match(r.stderr, /state record was saved; a state record beside it changed during the save and was kept unread; the next load keeps the record with the higher save counter \(this save's on a tie\) and drops the other record's changes/, r.stderr);
    assert.strictEqual(r.status, 0, r.stderr);
  } finally { clean(home, proj); }
});

// E1 t401 #2 (29oy fire 947): the M3a note said "the next save reconciles it". What follows is decided by the next LOAD: it keeps the
// record with the higher save counter (main on a tie, fallbackNewer) and drops the other record's changes; no later save brings them
// back (merging two writers' records would re-open lab F1). Both arms through dig-gauge: this save writes counter 6 while a record
// with counter 6 (tie) or 7 (higher) and no mark lands beside state.json, then the state is reloaded and the dig is run again.
const DIG_OFFER = 'Offer the user ULTRA once';
function loadStateNoConfigDir(proj, home) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'CLAUDE_CONFIG_DIR'); const was = process.env.CLAUDE_CONFIG_DIR;
  try { delete process.env.CLAUDE_CONFIG_DIR; return loadState(fs.realpathSync.native(proj), home); } finally { if (had) process.env.CLAUDE_CONFIG_DIR = was; }
}
for (const [arm, fbRev, kept] of [['tie', 6, true], ['higher', 7, false]]) {
  test(`E1 t401 #2 (${arm}): a dig-gauge mark saved while a record with save counter ${fbRev} lands beside it: the note says what the next load keeps, and the reload ${kept ? 'keeps' : 'drops'} the mark`, () => {
    const { home, proj } = sandbox();
    try {
      const sp = seedState(home, proj, { saveRev: 5 });
      const big = path.join(proj, 'big.jsonl');
      fs.writeFileSync(big, Buffer.alloc(500000)); // 125000 tok, CRUSHING
      const env = fbEnv(home, proj, sp);
      env.CW938_REC = JSON.stringify({ projectRoot: fs.realpathSync.native(proj), stateSchema: 1, saveRev: fbRev });
      const r = runPreloaded(proj, home, fallbackDuringRenamePreload(proj), ['dig-gauge', big, '--session', 's947'], env);
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(r.stdout.includes(DIG_OFFER), 'the first CRUSHING surfaces the offer: ' + r.stdout);
      assert.strictEqual(JSON.parse(fs.readFileSync(sp, 'utf8')).saveRev, 6, 'this save wrote counter 6');
      assert.ok(fs.existsSync(env.CW938_FB), 'the record that landed beside it is kept unread');
      assert.match(r.stderr, /the once-per-session mark for this offer was saved; a state record beside it changed during the save and was kept unread; the next load keeps the record with the higher save counter \(this save's on a tie\) and drops the other record's changes/, 'the printed note: ' + r.stderr);
      const loaded = loadStateNoConfigDir(proj, home);
      assert.strictEqual(loaded.digGaugeSession, kept ? 's947' : undefined, `the reload ${kept ? 'keeps this save (main wins the tie)' : 'takes the record with the higher counter, which has no mark'}: ` + JSON.stringify(loaded));
      const again = run(proj, home, ['dig-gauge', big, '--session', 's947']);
      assert.strictEqual(again.status, 0, again.stderr);
      assert.strictEqual(again.stdout.includes(DIG_OFFER), !kept, `the offer ${kept ? 'is not shown again' : 'shows again this session'}: ` + again.stdout);
    } finally { clean(home, proj); }
  });
}

// restore --to-temp: the item lands byte for byte in a new file of its own under a new folder in the temp folder; the project is not touched.
function restoreFixture(t) {
  const B = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwc-restore-')));
  t.after(() => fs.rmSync(B, { recursive: true, force: true }));
  const home = path.join(B, 'home');
  const proj = path.join(B, 'proj');
  const tmp = path.join(B, 'tmp');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  fs.mkdirSync(tmp);
  fs.writeFileSync(path.join(proj, 'CLAUDE.md'), '# r\n');
  fs.writeFileSync(path.join(proj, 'keep.md'), 'MINE\n');
  const body = Buffer.concat([Buffer.from('cut line\r\n'), Buffer.from([0xff, 0x00, 0x0a])]);
  const id = recordBinItem(proj, FAT_BIN_NAME, { content: body, original: path.join(proj, 'a.md'), origin: 'program-cut' });
  const idFile = path.join(B, 'id.txt');
  fs.writeFileSync(idFile, id + '\n');
  const eio = path.join(B, 'eio-preload.mjs');
  fs.writeFileSync(eio, "import fs from 'node:fs'; fs.writeSync = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };\n");
  return { B, home, proj, tmp, body, idFile, eio };
}
function runRestore(f, args, temp = f.tmp, preload = null) {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: f.home, USERPROFILE: f.home, CLAUDE_CONFIG_DIR: path.join(f.home, '.claude'), GIT_CEILING_DIRECTORIES: f.B, TEMP: temp, TMP: temp, TMPDIR: temp };
  const flags = preload ? ['--import', pathToFileURL(preload).href] : [];
  return spawnSync(process.execPath, [...flags, CLI, ...args], { cwd: f.proj, env, encoding: 'buffer', timeout: 60000, windowsHide: true });
}

test('restore --to-temp puts the item byte for byte in a new file of its own, prints only its path, and leaves the project as it was', (t) => {
  const f = restoreFixture(t);
  const r = runRestore(f, ['restore', '--from', f.idFile, '--to-temp']);
  assert.strictEqual(r.status, 0, r.stderr.toString());
  const lines = r.stdout.toString().split(/\r?\n/).filter(Boolean);
  assert.strictEqual(lines.length, 1, 'stdout is one line: the path');
  assert.match(r.stderr.toString(), /in a temp folder that the system may clear, so move the file to keep it; nothing was written to the store/);
  assert.ok(lines[0].endsWith('restored.md'), lines[0]);
  assert.ok(Buffer.compare(fs.readFileSync(lines[0]), f.body) === 0, 'the item, byte for byte');
  assert.strictEqual(fs.readFileSync(path.join(f.proj, 'keep.md'), 'utf8'), 'MINE\n', 'a file of the project stands');
});

test('restore --to-temp twice makes two files, and the first keeps its bytes', (t) => {
  const f = restoreFixture(t);
  const a = runRestore(f, ['restore', '--from', f.idFile, '--to-temp']).stdout.toString().trim();
  const b = runRestore(f, ['restore', '--from', f.idFile, '--to-temp']).stdout.toString().trim();
  assert.notStrictEqual(a, b);
  assert.ok(Buffer.compare(fs.readFileSync(a), f.body) === 0, 'the first file keeps its bytes');
  assert.ok(Buffer.compare(fs.readFileSync(b), f.body) === 0);
});

test('restore --to-temp that cannot make its folder exits 1, prints no path, and writes no state record', (t) => {
  const f = restoreFixture(t);
  const notAFolder = path.join(f.B, 'afile');
  fs.writeFileSync(notAFolder, 'x');
  const r = runRestore(f, ['restore', '--from', f.idFile, '--to-temp'], notAFolder);
  assert.strictEqual(r.status, 1);
  assert.strictEqual(r.stdout.toString(), '');
  assert.match(r.stderr.toString(), /^restore: no new folder could be made under the temp folder \(\w+\); nothing was written/m);
  assert.strictEqual(fs.existsSync(path.join(f.home, '.claude', 'coal')), false, 'no state record was written');
});

test('restore --to-temp that cannot finish its file exits 1, prints no path, and leaves no file', (t) => {
  const f = restoreFixture(t);
  const r = runRestore(f, ['restore', '--from', f.idFile, '--to-temp'], f.tmp, f.eio);
  assert.strictEqual(r.status, 1);
  assert.strictEqual(r.stdout.toString(), '');
  assert.match(r.stderr.toString(), /^restore: the item could not be written \(EIO\); no file was left/m);
  const dirs = fs.readdirSync(f.tmp).filter((n) => n.startsWith('coalwash-restore-'));
  assert.deepStrictEqual(dirs, [], 'the folder made for the file is removed too');
  assert.strictEqual(fs.existsSync(path.join(f.home, '.claude', 'coal')), false, 'no state record was written');
});

test('restore with a flag it does not know is a usage error, and prints none of the item', (t) => {
  const f = restoreFixture(t);
  const out = path.join(f.B, 'o.md');
  const r = runRestore(f, ['restore', '--from', f.idFile, '--out', out]);
  assert.strictEqual(r.status, 1);
  assert.strictEqual(r.stdout.toString(), '');
  assert.strictEqual(fs.existsSync(out), false);
  const two = runRestore(f, ['restore', '--from', f.idFile, fs.readFileSync(f.idFile, 'utf8').trim()]);
  assert.strictEqual(two.status, 1, 'two values are a usage error');
  assert.strictEqual(two.stdout.toString(), '');
  const twoFrom = runRestore(f, ['restore', '--from', f.idFile, '--from', f.idFile]);
  assert.strictEqual(twoFrom.status, 1, 'two --from are a usage error');
  assert.strictEqual(twoFrom.stdout.toString(), '');
});

test('the new folder is 0700 and the file 0600', (t) => {
  const f = restoreFixture(t);
  const probe = path.join(f.proj, 'mode-probe');
  fs.writeFileSync(probe, 'p');
  fs.chmodSync(probe, 0o600);
  if ((fs.statSync(probe).mode & 0o777) !== 0o600) { t.skip('POSIX modes are not kept on this volume, so the 0700 and 0600 modes cannot be read here'); return; }
  const p = runRestore(f, ['restore', '--from', f.idFile, '--to-temp']).stdout.toString().trim();
  assert.strictEqual(fs.statSync(path.dirname(p)).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(p).mode & 0o777, 0o600);
});

test('restore --to-temp with a relative temp variable still prints a full path to a file that holds the item', (t) => {
  const f = restoreFixture(t);
  const rel = 'rel-tmp';
  fs.mkdirSync(path.join(f.proj, rel));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: f.home, USERPROFILE: f.home, CLAUDE_CONFIG_DIR: path.join(f.home, '.claude'), GIT_CEILING_DIRECTORIES: f.B, TEMP: rel, TMP: rel, TMPDIR: rel };
  const r = spawnSync(process.execPath, [CLI, 'restore', '--from', f.idFile, '--to-temp'], { cwd: f.proj, env, encoding: 'buffer', timeout: 60000, windowsHide: true });
  assert.strictEqual(r.status, 0, r.stderr.toString());
  const p = r.stdout.toString().trim();
  assert.ok(path.isAbsolute(p), `the printed path is full: ${p}`);
  assert.ok(Buffer.compare(fs.readFileSync(p), f.body) === 0, 'the item, byte for byte');
});

test('restore --to-temp prints the real path of the file when the temp folder is reached through a link', (t) => {
  const f = restoreFixture(t);
  const real = path.join(f.B, 'real');
  const link = path.join(f.B, 'link');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link, 'junction');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: f.home, USERPROFILE: f.home, CLAUDE_CONFIG_DIR: path.join(f.home, '.claude'), GIT_CEILING_DIRECTORIES: f.B, TEMP: link, TMP: link, TMPDIR: link };
  const r = spawnSync(process.execPath, [CLI, 'restore', '--from', f.idFile, '--to-temp'], { cwd: f.proj, env, encoding: 'buffer', timeout: 60000, windowsHide: true });
  assert.strictEqual(r.status, 0, r.stderr.toString());
  const p = r.stdout.toString().trim();
  assert.strictEqual(p, fs.realpathSync.native(p), 'the printed path is already the real path');
  assert.ok(p.startsWith(fs.realpathSync.native(real) + path.sep), `the printed path is inside the real folder: ${p}`);
  assert.ok(Buffer.compare(fs.readFileSync(p), f.body) === 0, 'the item, byte for byte');
});
