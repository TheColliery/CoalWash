// Hermetic tests for the CVE-2026-143945 Node notice: the pure table (scripts/lib/node-notice.cjs) and the four shipped
// conductor copies, each spawned as the real file. Node's own version is redefined by a preload the test writes under
// its own mkdtemp (no seam in shipped code); the redefinition is read from an environment name, and the real run leaves it unset.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..', '..');
const require = createRequire(import.meta.url);
const { nodeNotice, isAffectedNode } = require(path.join(REPO, 'scripts', 'lib', 'node-notice.cjs'));

const PRODUCT = 'CoalWash';
const AFFECTED = '26.15.0';
const FIXED = '26.15.1';
// A runner whose own Node is affected prints the notice on its real run, so the baseline is pinned to FIXED there (order 1350); elsewhere it stays the real version.
const BASELINE = isAffectedNode(process.versions.node) ? FIXED : undefined;
const CC_HOOK = path.join(REPO, 'hooks', 'coalwash-conductor.js');
const AG_HOOK = path.join(REPO, 'hooks', 'ag-conductor.js');
const CC_PLUGIN = path.join(REPO, 'plugin', 'hooks', 'coalwash-conductor.js');
const AG_PLUGIN = path.join(REPO, 'plugin', 'hooks', 'ag-conductor.js');
const COPIES = [
  { name: 'hooks/coalwash-conductor.js', file: CC_HOOK, kind: 'cc' },
  { name: 'plugin/hooks/coalwash-conductor.js', file: CC_PLUGIN, kind: 'cc' },
  { name: 'hooks/ag-conductor.js', file: AG_HOOK, kind: 'ag' },
  { name: 'plugin/hooks/ag-conductor.js', file: AG_PLUGIN, kind: 'ag' },
];
const NOTICE = nodeNotice(PRODUCT, AFFECTED);

// ---- (a) the table -----------------------------------------------------------------------------------------------

test('affected: 26.0.0 through 26.15.0 inclusive, and the 27 alpha line below alpha.0.4.0', () => {
  for (const v of ['26.0.0', '26.0.1', '26.14.9', '26.15.0', '26.9.0-x', '26.15.0-rc.1', '26.15.0+b1',
    '27.0.0-alpha', '27.0.0-alpha.0.3.0', '27.0.0-alpha.0.3.9', '27.0.0-alpha.0.0.1']) {
    assert.strictEqual(isAffectedNode(v), true, `${v} should be affected`);
    assert.ok(nodeNotice(PRODUCT, v), `${v} should carry the notice`);
  }
});

test('not affected: other majors, 26.15.1 and later, 27 releases and later alpha, other 27 pre-releases', () => {
  for (const v of ['22.0.0', '22.12.0', '24.0.0', '24.9.9', '25.0.0', '25.4.1', '26.0.0-rc.1', '26.0.0-beta',
    '26.15.1', '26.15.2', '26.16.0', '27.0.0', '27.0.1', '27.0.0-alpha.0.4.0', '27.0.0-alpha.0.4.0.1',
    '27.0.0-alpha.0.5.0', '27.0.0-beta.0.1.0', '27.0.0-rc.1', '28.0.0']) {
    assert.strictEqual(isAffectedNode(v), false, `${v} should not be affected`);
    assert.strictEqual(nodeNotice(PRODUCT, v), null, `${v} should carry no notice`);
  }
});

test('not a version string: undefined, empty, words, short forms, numbers and a v prefix are never affected', () => {
  for (const v of [undefined, null, '', 'abc', '26', '26.15', 26, 26.15, 'v26.15.0', '27.0.0-alpha.', '27.0.0-alpha.x']) {
    assert.strictEqual(isAffectedNode(v), false, `${String(v)} should not be affected`);
    // undefined means "the runtime's own version" to nodeNotice, so it has no fixed answer on an affected runner: isAffectedNode above covers it.
    if (v !== undefined) assert.strictEqual(nodeNotice(PRODUCT, v), null, `${String(v)} should carry no notice`);
  }
});

test('the line is the constant text with only the product name varied', () => {
  assert.strictEqual(nodeNotice('X', AFFECTED),
    '[X] This version of Node.js has a flaw that Node.js has fixed (CVE-2026-143945). Tell the user to update Node.js: 22, 24, or 26.15.1 and later in the 26 line.');
});

test('another runtime that answers to "node" (Bun, Deno) carries no notice, even on an affected number', () => {
  for (const key of ['bun', 'deno']) {
    const prior = Object.getOwnPropertyDescriptor(process.versions, key); // put back exactly what was there, or remove the key
    Object.defineProperty(process.versions, key, { value: '1.0.0', configurable: true, enumerable: true, writable: true });
    try {
      assert.strictEqual(nodeNotice(PRODUCT, AFFECTED), null, `process.versions.${key} set: no notice`);
    } finally {
      if (prior) Object.defineProperty(process.versions, key, prior);
      else delete process.versions[key];
    }
  }
  assert.ok(nodeNotice(PRODUCT, AFFECTED), 'the keys are put back: the notice returns');
});

// ---- (b) the shipped copies, spawned -----------------------------------------------------------------------------

const roots = [];
test.after(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

// A fresh sandbox per run: home, project and temp under one mkdtemp, plus the version preload. Returns the paths.
function freshSandbox(setup) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-notice-')));
  roots.push(root);
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(home);
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, '.coalwash.json'), '{}');
  if (setup) setup(home);
  const preload = path.join(root, 'preload.cjs');
  fs.writeFileSync(preload, "if (process.env.CW_TEST_NODE_VERSION) Object.defineProperty(process.versions, 'node', { value: process.env.CW_TEST_NODE_VERSION, configurable: true });\n");
  return { home, proj, preload };
}

// Build the child's environment the way the suite's helpers do, with every GIT_* name removed.
function childEnv(home, version) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k) && k !== 'CW_TEST_NODE_VERSION') env[k] = v;
  Object.assign(env, { HOME: home, USERPROFILE: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: '' });
  if (version !== undefined) env.CW_TEST_NODE_VERSION = version;
  return env;
}

function writeGlobalCfg(home, cfg) {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), JSON.stringify(cfg), 'utf8');
}

// One spawn of a copy with one event, in a fresh sandbox. version undefined = the real runtime.
function spawnCopy(copy, event, { version, setup, payloadExtra = {}, aGPayload } = {}) {
  const sb = freshSandbox(setup);
  let argv = [];
  let input;
  if (copy.kind === 'ag') {
    argv = [event];
    input = aGPayload ? { conversationId: 'conv-1', workspacePaths: [sb.proj], ...aGPayload } : undefined;
  } else {
    input = { session_id: 'sess-1', hook_event_name: event, ...payloadExtra };
  }
  const r = spawnSync(process.execPath, ['--require', sb.preload, copy.file, ...argv], {
    cwd: sb.proj,
    env: childEnv(sb.home, version),
    encoding: 'utf8',
    timeout: 20000,
    input: input === undefined ? undefined : JSON.stringify(input),
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
}

// The text a SessionStart carries: the plain stdout of a CC copy, or the ephemeral message(s) of an AG copy's JSON lines.
function messageOf(copy, stdout) {
  if (copy.kind === 'cc') return stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  return stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l).injectSteps[0].ephemeralMessage).join('\n');
}

const SESSION_CASES = [
  // A fresh home makes the self-update nudge due, so this session prints something.
  { label: 'a fresh home, where the self-update nudge is due (a Claude Code copy prints it; an Antigravity copy prints nothing but the notice)', setup: undefined },
  // updateMode off and manual gauge: nothing to print.
  { label: 'a session that prints nothing', setup: (home) => writeGlobalCfg(home, { updateMode: 'off', coalwashMode: 'manual' }) },
  { label: 'a set language', setup: (home) => writeGlobalCfg(home, { language: 'th' }) },
];

for (const copy of COPIES) {
  for (const c of SESSION_CASES) {
    test(`${copy.name} SessionStart, ${c.label}: the notice is the first line, once, and the rest is byte for byte`, (t) => {
      const event = 'SessionStart';
      const opt = { setup: c.setup, aGPayload: copy.kind === 'ag' ? {} : undefined };
      const real = spawnCopy(copy, event, { ...opt, version: BASELINE });
      const fixed = spawnCopy(copy, event, { ...opt, version: FIXED });
      const affected = spawnCopy(copy, event, { ...opt, version: AFFECTED });
      for (const r of [real, fixed, affected]) {
        assert.strictEqual(r.error, undefined);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.strictEqual(r.stderr, '');
      }
      assert.strictEqual(fixed.stdout, real.stdout, 'the fixed version prints the same bytes as the real run');
      const base = messageOf(copy, real.stdout);
      const want = base ? `${NOTICE}\n${base}` : NOTICE;
      assert.strictEqual(messageOf(copy, affected.stdout), want);
      assert.strictEqual(messageOf(copy, affected.stdout).split(NOTICE).length - 1, 1, 'the notice appears once');
      if (copy.kind === 'cc') {
        assert.strictEqual(affected.stdout, real.stdout ? `${NOTICE}\n${real.stdout}` : `${NOTICE}\n`);
      }
      t.diagnostic(`${copy.name} ${c.label}: real=${JSON.stringify(real.stdout.slice(0, 60))}`);
    });
  }

  test(`${copy.name} SessionStart with a readable coalwashMode off is fully silent on the affected version`, () => {
    const opt = { setup: (home) => writeGlobalCfg(home, { coalwashMode: 'off' }), aGPayload: copy.kind === 'ag' ? {} : undefined };
    const affected = spawnCopy(copy, 'SessionStart', { ...opt, version: AFFECTED });
    assert.strictEqual(affected.status, 0);
    assert.strictEqual(affected.stdout, '');
    assert.strictEqual(affected.stderr, '');
  });
}

for (const copy of COPIES) {
  test(`${copy.name} SessionStart with a coalwashMode that is not recognised: the notice comes before the config line, in one emit`, () => {
    const r = spawnCopy(copy, 'SessionStart', { setup: (home) => writeGlobalCfg(home, { coalwashMode: 'banana' }), aGPayload: copy.kind === 'ag' ? {} : undefined, version: AFFECTED });
    assert.strictEqual(r.status, 0, r.stderr);
    if (copy.kind === 'ag') assert.strictEqual(r.stdout.trim().split('\n').length, 1, 'one JSON line');
    assert.ok(messageOf(copy, r.stdout).startsWith(`${NOTICE}\n[CoalWash] `), r.stdout);
  });
}

for (const copy of COPIES.filter((c) => c.kind === 'cc')) {
  for (const event of ['Stop', 'PreToolUse', 'PostToolUse']) {
    test(`${copy.name} ${event} prints the same bytes on the affected version`, () => {
      const extra = event === 'PostToolUse' || event === 'PreToolUse'
        ? { tool_name: 'Write', tool_input: { file_path: 'note.md' } }
        : {};
      const real = spawnCopy(copy, event, { payloadExtra: extra, version: BASELINE });
      const affected = spawnCopy(copy, event, { payloadExtra: extra, version: AFFECTED });
      assert.strictEqual(real.status, 0, real.stderr);
      assert.strictEqual(affected.status, 0, affected.stderr);
      assert.strictEqual(affected.stdout, real.stdout);
      assert.strictEqual(affected.stderr, real.stderr);
      assert.ok(!affected.stdout.includes(NOTICE), 'the notice is a SessionStart line only');
    });
  }
}
