// T-31A-CR2 (ORDER 1040; prebuild-1036 R5): Antigravity loads only the first AG_SKILL_LOAD_BYTES bytes of a SKILL.md body, so the
// Antigravity-only rule (no retier-*/estate-* without --platform antigravity; the paid wizard tiers are not for Antigravity) must
// END inside those bytes, in the source and in its dist twin. Measured in BYTES (a Buffer), never characters: the body holds
// non-ASCII text, so a character offset under the bound can be a byte offset over it. The rule is found by a stable phrase of its
// own, never by a line number.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// agy 1.4.12's own report on this dist: "AG loads the first 24000 bytes" of the body (scripts/agy-validate.test.mjs, the NAMED_WARNING_FILES comment).
const AG_SKILL_LOAD_BYTES = 24000;
// The phrase that opens the rule, and the sentence that ends it.
const RULE_START = 'With `--platform antigravity`, `cli.mjs` refuses `retier-*` and `estate-*` by name';
const RULE_END = 'The paid wizard tiers are not for Antigravity either.';

// The byte offset just past the rule's last byte, or a named reason it cannot be measured.
export function ruleEndByte(buf) {
  const start = buf.indexOf(Buffer.from(RULE_START, 'utf8'));
  if (start < 0) return { error: 'the rule\'s opening phrase is not in the body' };
  const end = buf.indexOf(Buffer.from(RULE_END, 'utf8'), start);
  if (end < 0) return { error: 'the rule\'s closing sentence does not follow its opening phrase' };
  return { start, end: end + Buffer.byteLength(RULE_END, 'utf8') };
}

for (const rel of ['skills/coalwash/SKILL.md', 'plugin/skills/coalwash/SKILL.md']) {
  test(`${rel}: the Antigravity-only rule ends inside the first ${AG_SKILL_LOAD_BYTES} bytes Antigravity loads`, () => {
    const buf = fs.readFileSync(path.join(repo, rel));
    const r = ruleEndByte(buf);
    assert.ok(!r.error, `${rel}: ${r.error}`);
    assert.ok(r.end <= AG_SKILL_LOAD_BYTES, `${rel}: the rule ends at byte ${r.end} of ${buf.length}, past the ${AG_SKILL_LOAD_BYTES} Antigravity loads`);
  });
}
