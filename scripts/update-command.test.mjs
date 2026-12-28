// The self-update text, held letter for letter in two places: the command (commands/update.md and its built copy in plugin/) and the line the hook prints
// when an update check is due. The texts are the house's shared self-update wording, filled in with this room's own names (the plugin id, the repository
// address and the command). The test holds the text itself.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..');
const HOOK = path.join(REPO, 'hooks', 'coalwash-conductor.js');

// The hook runs on a Node number the notice of node-notice.cjs does not name (as hooks/conductor tests do).
const { isAffectedNode: pinAffected } = createRequire(import.meta.url)('./lib/node-notice.cjs');
const PIN = pinAffected(process.versions.node) ? ['--import', "data:text/javascript,Object.defineProperty(process.versions,'node',{value:'26.15.1',configurable:true})"] : [];

const OPENING = 'With no network, or no answer from step 1, say so and name the update of step 2 for later (the command, or on a file-copy install the copy), without asking for it now; step 3 needs no network. Never assume a network or a version.';
const STEP_1 = [
  "1. **Check.** Read the newest published version at `https://api.github.com/repos/TheColliery/CoalWash/releases/latest` (its `tag_name`), with your web-fetch tool, or with `curl` where you have none. Run no `git` for this check, from any folder. If that address gives no answer, step 1 has no answer.",
  "   Compare the newest `vX.Y.Z` with the `version` in the installed plugin's own `.claude-plugin/plugin.json` (the plugin's folder, never the project's).",
].join('\n');
const DESCRIPTION = 'description: Answers any question about whether CoalWash is current, up to date or the newest version, checks for a newer one and offers it, or sets how updates are handled.';
const HOOK_FIRST ='[CoalWash] [self-update due] Offer the update check; on a yes, do steps 1 and 2 of the /coalwash:update command (`commands/update.md` in the plugin\'s folder) as they are written there, and check in no other way. With no network, or no answer from step 1, say so and name the update of step 2 for later (the command, or on a file-copy install the copy), without asking for it now. The hook only scheduled this.';

for (const rel of [path.join('commands', 'update.md'), path.join('plugin', 'commands', 'update.md')]) {
  test(`${rel} holds the opening from "With no network" on and step 1 whole, letter for letter`, () => {
    const text = fs.readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(text.includes(OPENING), 'the opening paragraph from "With no network" on');
    assert.ok(text.includes(STEP_1), 'step 1, its "Check." sentence and its "Compare" line');
    assert.ok(text.includes(DESCRIPTION + '\n'), 'the description line of the command');
    // Cut out of the file itself, from the opening to the end of step 1's lines: the word git stands once, in "Run no `git` for this check".
    const printed = text.slice(text.indexOf(OPENING), text.indexOf('\n2. ', text.indexOf(STEP_1)));
    assert.deepStrictEqual(printed.match(/\bgit\b/g), ['git'], 'the word git once, in the Check sentence');
    assert.ok(printed.includes('Run no `git` for this check'), 'the Check sentence says run no git');
  });
}

for (const [mode, shown] of [['ask', true], ['auto', true], ['remind', true], ['off', false]]) {
  test(`the hook prints the first self-update line in updateMode ${mode}${shown ? '' : ', and nothing of it'}`, (t) => {
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwh-upd-home-')));
    const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cwh-upd-proj-')));
    t.after(() => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(proj, { recursive: true, force: true }); });
    fs.writeFileSync(path.join(proj, '.coalwash.json'), '{}');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.coalwash.json'), JSON.stringify({ updateMode: mode, coalwashMode: 'manual' }), 'utf8');
    const r = spawnSync(process.execPath, [...PIN, HOOK], {
      cwd: proj,
      env: { ...process.env, HOME: home, USERPROFILE: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: '' },
      encoding: 'utf8',
      timeout: 20000,
      input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: proj }),
    });
    assert.strictEqual(r.status, 0, r.stderr);
    if (shown) assert.ok(r.stdout.includes(HOOK_FIRST), r.stdout);
    else assert.ok(!r.stdout.includes('[self-update due]'), r.stdout);
  });
}
