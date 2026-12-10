// T-31A-Ci-1 (ORDER 1037, item 2 (i)): scripts/batch.mjs waits on each suite run with a NAMED deadline above test.mjs's own
// whole-run deadline, and a run killed at it is reported as killed by the deadline, never as a test result (coding-style
// §Error Handling 6). batch.mjs takes the suite's whole-run deadline from scripts/lib/test-plan.mjs, so the fixture tree gives
// it a short one (1 s) and a suite that never ends: the batch must end on its own deadline, exit 1 and say why.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeTree } from './lib/test-plan.mjs';

const BATCH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'batch.mjs');
// The batch under test must end in about one second; 30 s is far past that and inside the suite's per-test clock.
const SPAWN_TIMEOUT_MS = 30000;
// The fake suite stops itself after this long, so a batch killed by the outer clock (the red run) leaves no child for good.
const FAKE_SUITE_LIFETIME_MS = 40000;

test('batch.mjs ends a suite run that outlives its deadline and reports it as killed by the deadline, exit 1', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-batch-')));
  t.after(() => removeTree(root));
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(path.join(scripts, 'lib'), { recursive: true });
  fs.copyFileSync(BATCH, path.join(scripts, 'batch.mjs'));
  fs.writeFileSync(path.join(scripts, 'test.mjs'), `setTimeout(() => {}, ${FAKE_SUITE_LIFETIME_MS});\n`);
  fs.writeFileSync(path.join(scripts, 'lib', 'test-plan.mjs'), 'export const runDeadlineMs = () => 1000;\n');

  const r = spawnSync(process.execPath, [path.join(scripts, 'batch.mjs'), '--runs=1'], { cwd: root, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, killSignal: 'SIGKILL' });
  assert.ok(!(r.error && r.error.code === 'ETIMEDOUT'), `the batch must end on its own deadline, not wait forever (killed by the test clock at ${SPAWN_TIMEOUT_MS} ms)`);
  assert.strictEqual(r.status, 1, `a run killed at the deadline is a failure\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /killed at the \d+ ms deadline/, `the run is named as killed by the deadline\n${r.stdout}`);
  assert.match(r.stdout, /1 runs, 0 clean, 1 with failures/, `the summary counts it as a failure\n${r.stdout}`);
});

// CW-153: a burner that ends before the batch leaves the later runs with no contention, and nothing says so. A preload in the batch's children writes down
// the burner's own source and ends it at once, so no burner ever spins here and none is left behind; the fake suite ends when that file is there.
test('batch.mjs --contention: the burner outlives every run at its full deadline, and still ends by itself', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cw-batch-')));
  t.after(() => removeTree(root));
  const scripts = path.join(root, 'scripts');
  const seen = path.join(root, 'burner.txt');
  const RUN_MS = 2000000; // three such runs are longer than the fixed hour the burner used to live
  const RUNS = 3;
  const SUITE_CAP_MS = 8000; // a fake suite that never sees the burner ends itself, so the batch ends inside SPAWN_TIMEOUT_MS
  fs.mkdirSync(path.join(scripts, 'lib'), { recursive: true });
  fs.copyFileSync(BATCH, path.join(scripts, 'batch.mjs'));
  fs.writeFileSync(path.join(scripts, 'test.mjs'), `import fs from 'node:fs';\nconst end = Date.now() + ${SUITE_CAP_MS};\nconst poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(seen)}) || Date.now() > end) clearInterval(poll); }, 20);\n`);
  fs.writeFileSync(path.join(scripts, 'lib', 'test-plan.mjs'), `export const runDeadlineMs = () => ${RUN_MS};\n`);
  const preload = path.join(root, 'preload.cjs');
  fs.writeFileSync(preload, `const at = process.execArgv.indexOf('-e');\nif (at >= 0) { require('fs').writeFileSync(${JSON.stringify(seen)}, process.execArgv[at + 1]); process.exit(0); }\n`);
  const env = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require "${preload.replaceAll('\\', '/')}"` };

  const r = spawnSync(process.execPath, [path.join(scripts, 'batch.mjs'), `--runs=${RUNS}`, '--contention=1'], { cwd: root, env, encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, killSignal: 'SIGKILL' });
  assert.ok(fs.existsSync(seen), `the burner was started\n${r.stdout}\n${r.stderr}`);
  const life = Number(/const end=Date\.now\(\)\+(\d+);while\(Date\.now\(\)<end\)/.exec(fs.readFileSync(seen, 'utf8'))?.[1]);
  assert.ok(Number.isSafeInteger(life), 'the burner ends by itself after a whole number of ms');
  assert.ok(life > RUNS * RUN_MS, `the burner lives ${life} ms, the ${RUNS} runs may take ${RUNS * RUN_MS} ms and more`);
  assert.ok(life < 2 * RUNS * RUN_MS, `the burner's ${life} ms stay near the batch it serves`);
});
