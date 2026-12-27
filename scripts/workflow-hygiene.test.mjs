// CWK-154 (the .github deputy's UMB-216 courier, this room's half): the workflow hygiene the template canon carries, pinned.
// Static reads of this repo's own files, hermetic, no network. Every pin here is a fact a reviewer would otherwise re-derive with
// `grep` (the courier's own proof lines: `grep -c timeout-minutes .github/workflows/*.yml`, `grep -L persist-credentials ...`).
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WF_DIR = path.join(repo, '.github', 'workflows');
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const workflows = fs.readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => ({ file: f, text: read(path.join(WF_DIR, f)) }));

// The job blocks of a workflow: the 2-space-indented keys directly under the top-level `jobs:`.
function jobsOf(text) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (start < 0) return [];
  const jobs = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i]) && lines[i].trim() !== '') break; // the next top-level key ends the block
    const m = /^  ([A-Za-z0-9_-]+):\s*$/.exec(lines[i]);
    if (m) jobs.push({ name: m[1], at: i, body: [] });
    else if (jobs.length) jobs[jobs.length - 1].body.push(lines[i]);
  }
  return jobs;
}

test('CWK-154 (2): there are workflows to check (a vacuous pass reads clean)', () => {
  assert.ok(workflows.length >= 7, `${workflows.length} workflow files`);
  assert.ok(workflows.reduce((n, w) => n + jobsOf(w.text).length, 0) >= 8, 'at least the 8 jobs the room had when this pin was written');
});

test('CWK-154 (2): EVERY job of EVERY workflow declares timeout-minutes (testing.md: every run has a finite clock)', () => {
  const missing = [];
  for (const w of workflows) {
    for (const j of jobsOf(w.text)) {
      const m = j.body.map((l) => /^    timeout-minutes:\s*(\d+)\b/.exec(l)).find(Boolean);
      // 733: a job that CALLS a reusable workflow (job-level `uses:`) may not carry timeout-minutes: GitHub accepts only name, uses,
      // with, secrets, strategy, needs, if, concurrency, permissions and cache-mode there (docs.github.com, reusing workflow
      // configurations, read 2026-11-14). Its clock is the called workflow's own jobs. Such a job is skipped here, and must not try.
      if (j.body.some((l) => /^    uses:\s*\S/.test(l))) {
        assert.ok(!m, `${w.file}:${j.name} calls a reusable workflow, where GitHub rejects timeout-minutes`);
        continue;
      }
      if (!m) missing.push(`${w.file}:${j.name}`);
      else assert.ok(Number(m[1]) >= 1 && Number(m[1]) <= 60, `${w.file}:${j.name} timeout-minutes ${m[1]} is a real bound (1..60)`);
    }
  }
  assert.deepStrictEqual(missing, [], `jobs with no timeout-minutes: ${missing.join(', ')}`);
});

test('CWK-154 (2): every actions/checkout in a workflow that pushes nothing sets persist-credentials: false', () => {
  const bad = [];
  for (const w of workflows) {
    const lines = w.text.split('\n');
    lines.forEach((l, i) => {
      if (!/uses:\s*actions\/checkout@/.test(l)) return;
      // the step's own `with:` block: the following lines at deeper indent than the `uses:` line's step
      const indent = /^(\s*)/.exec(l)[1].length;
      let ok = false;
      for (let k = i + 1; k < lines.length; k++) {
        const t = lines[k];
        if (t.trim() !== '' && /^(\s*)/.exec(t)[1].length < indent) break;
        if (/^\s*- /.test(t) && /^(\s*)/.exec(t)[1].length <= indent) break;
        if (/persist-credentials:\s*false\b/.test(t)) { ok = true; break; }
      }
      if (!ok) bad.push(`${w.file}:${i + 1}`);
    });
  }
  assert.deepStrictEqual(bad, [], `checkouts that keep the token in the git config: ${bad.join(', ')}`);
});

test('CWK-154 (1): dependabot-auto-merge.yml passes the PR URL through env, never interpolated into the run script', () => {
  const w = workflows.find((x) => x.file === 'dependabot-auto-merge.yml');
  assert.ok(w, 'the workflow exists');
  assert.match(w.text, /^\s+PR_URL:\s*\$\{\{\s*github\.event\.pull_request\.html_url\s*\}\}\s*$/m, 'PR_URL is set from the event in env');
  const runLines = w.text.split('\n').filter((l) => /^\s+run:/.test(l));
  assert.ok(runLines.some((l) => l.includes('"$PR_URL"')), 'the run line uses the env variable');
  for (const l of runLines) assert.ok(!/\$\{\{/.test(l), `no expression interpolated into a run line: ${l.trim()}`);
});

test('CWK-154 (3): .gitignore names .coalboard/', () => {
  assert.match(read(path.join(repo, '.gitignore')), /^\.coalboard\/\s*$/m);
});

// 661: the runner names every skipped test on its own SKIPPED line, before the summary line, as the canon's own main() does. The
// order is pinned in the runner's source, and the line itself is produced by a real run of a fixture holding one skipped test.
test('661: the suite runner prints a SKIPPED line for each skipped test, before its summary line', async () => {
  const src = read(path.join(repo, 'scripts', 'test.mjs'));
  const at = src.indexOf('skippedLines(run.results)');
  const summaryAt = src.indexOf('console.log(summary.line)');
  assert.ok(at > 0, 'the runner prints skippedLines(run.results)');
  assert.ok(summaryAt > at, 'the SKIPPED lines are printed before the summary line');
  assert.match(src, /const \{ skippedLines \} = wave;/, 'the runner takes skippedLines from the wave runner it loaded');
  const wave = await import(pathToFileURL(path.join(repo, 'scripts', 'lib', 'wave-run.mjs')).href);
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw661-skip-')));
  try {
    fs.writeFileSync(path.join(dir, 'skip.fixture.mjs'), "import { test } from 'node:test';\ntest('platform leg', { skip: 'no symlink here' }, () => {});\n", 'utf8');
    // 688 item 1: the child reports the temp and home folders it resolved, so the test can prove which environment ran it.
    fs.writeFileSync(path.join(dir, 'env.fixture.mjs'), "import fs from 'node:fs';\nimport os from 'node:os';\nimport { test } from 'node:test';\ntest('env probe', () => {\n  fs.writeFileSync('env-probe.json', JSON.stringify({ tmpdir: os.tmpdir(), home: os.homedir(), TEMP: process.env.TEMP || '', TMP: process.env.TMP || '', TMPDIR: process.env.TMPDIR || '', USERPROFILE: process.env.USERPROFILE || '', HOME: process.env.HOME || '' }), 'utf8');\n});\n", 'utf8');
    // 688 item 1: the child gets the sandbox shape of wave-run.test.mjs's sandboxEnv, never the real HOME, USERPROFILE or TEMP.
    const sandbox = { ...process.env, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir };
    const run = await wave.runWaves({ files: ['skip.fixture.mjs', 'env.fixture.mjs'], cwd: dir, env: sandbox, heapMb: 512, fileTimeoutMs: 60000, deadlineMs: 120000 });
    const lines = wave.skippedLines(run.results);
    assert.ok(lines.some((l) => l.startsWith('SKIPPED ') && l.endsWith(': "platform leg"')), `one SKIPPED line names the skipped test: ${JSON.stringify(lines)}`);
    const probe = JSON.parse(fs.readFileSync(path.join(dir, 'env-probe.json'), 'utf8'));
    const within = (p) => { const rel = path.relative(dir, path.resolve(p)); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
    for (const k of ['tmpdir', 'home', 'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'HOME']) {
      const v = probe[k];
      assert.ok(v && within(v), `the child's ${k} resolves inside the test folder (${dir}), got: ${v}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 876: the runner prints one TIME line per file that ran, after the SKIPPED lines and before the summary line, as the canon's own main() does
// (wave-run.mjs, 1c7a36a), so CI's log sizes the per-file clock. The order is pinned in the runner's source; the lines are produced by a real run.
test('876: the suite runner prints a TIME line for each file that ran, after the SKIPPED lines and before its summary line', async () => {
  const src = read(path.join(repo, 'scripts', 'test.mjs'));
  const skipAt = src.indexOf('skippedLines(run.results)');
  const at = src.indexOf('timeLines(run.results)');
  const summaryAt = src.indexOf('console.log(summary.line)');
  assert.ok(at > 0, 'the runner prints timeLines(run.results)');
  assert.ok(at > skipAt && summaryAt > at, 'the TIME lines come after the SKIPPED lines and before the summary line');
  assert.match(src, /const \{ timeLines \} = wave;/, 'the runner takes timeLines from the wave runner it loaded');
  const wave = await import(pathToFileURL(path.join(repo, 'scripts', 'lib', 'wave-run.mjs')).href);
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw876-time-')));
  try {
    fs.writeFileSync(path.join(dir, 'a.fixture.mjs'), "import { test } from 'node:test';\ntest('a', () => {});\n", 'utf8');
    fs.writeFileSync(path.join(dir, 'b.fixture.mjs'), "import { test } from 'node:test';\ntest('b', () => {});\n", 'utf8');
    const sandbox = { ...process.env, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir };
    const run = await wave.runWaves({ files: ['a.fixture.mjs', 'b.fixture.mjs'], cwd: dir, env: sandbox, heapMb: 512, fileTimeoutMs: 60000, deadlineMs: 120000 });
    const lines = wave.timeLines(run.results);
    assert.equal(lines.length, 2, `one TIME line per file: ${JSON.stringify(lines)}`);
    for (const l of lines) assert.match(l, /^TIME [ab]\.fixture\.mjs: \d+\.\d s$/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// 09a: the suite runs through the canon wave runner, so the clocks are the room's numbers in scripts/lib/test-plan.mjs, handed to runWaves
// (the per-test bound becomes each file child's --test-timeout, the run bound its whole-run deadline that kills the tree).
test('CWK-154 (2): the suite runner has a finite clock -- a per-test bound, a per-file clock and a whole-run deadline handed to the wave runner, under the CI job clock', async () => {
  const src = read(path.join(repo, 'scripts', 'test.mjs'));
  const plan = read(path.join(repo, 'scripts', 'lib', 'test-plan.mjs'));
  const per = /export const TEST_TIMEOUT_MS = (\d+);/.exec(plan);
  const run = /export const RUN_TIMEOUT_MS = (\d+);/.exec(plan);
  assert.ok(per && run && /export const FILE_CLOCK_MS = \d+;/.test(plan), 'the three constants are declared');
  // CW-153: the run bound is chosen by where the run is, so the value held under the CI job clock is the one the function yields on CI (the env is handed in).
  assert.match(src, /runWaves\(\{[^}]*fileTimeoutMs: plan\.TEST_TIMEOUT_MS[^}]*fileClockMs: plan\.FILE_CLOCK_MS[^}]*deadlineMs: plan\.runDeadlineMs\(process\.env\)/, 'the wave runner receives all three clocks');
  const { runDeadlineMs } = await import(pathToFileURL(path.join(repo, 'scripts', 'lib', 'test-plan.mjs')).href);
  assert.equal(runDeadlineMs({ GITHUB_ACTIONS: 'true' }), Number(run[1]), 'on CI the run bound is RUN_TIMEOUT_MS');
  const gate = workflows.find((w) => w.file === 'ci.yml');
  const gateMin = Number(/timeout-minutes:\s*(\d+)/.exec(gate.text)[1]);
  assert.ok(Number(run[1]) < gateMin * 60000, `the run bound ${run[1]} ms stays under the CI gate's ${gateMin}-minute clock`);
  assert.ok(Number(per[1]) < Number(run[1]), 'a test bound under the run bound');
});

test('scripts/test.mjs runs itself under the outer clock before it reads its roster, and ends with its child\'s result', () => {
  const src = read(path.join(repo, 'scripts', 'test.mjs'));
  assert.ok(src.includes('const outer = wave.underOuterClock(import.meta.url, plan.runDeadlineMs(process.env) + wave.OUTER_MARGIN_MS);'), 'the outer clock call');
  assert.ok(src.includes('if (outer) { process.exitCode = await outer; return; }'), 'the return on the child');
  assert.ok(src.indexOf('underOuterClock(') < src.indexOf('TESTS.filter('), 'the clock comes before the roster is read');
});
