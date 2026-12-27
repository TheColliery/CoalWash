// Hermetic test over every shipped text (skills, commands, agents when present, the plugin README, the repository README, and
// the plugin/ copies of them). It finds each command span, a fenced block or a code span that runs node or cli.mjs, and fails
// on a placeholder slot that is not on the allowlist below. A slot is allowed only when no outsider can write its value; each
// entry states the reason. The restore doors take their ids and names from a file, never from a placeholder in a shell line,
// so an id or name slot appearing in a shipped command is the defect this test exists to catch.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..', '..');

// The placeholder tokens a shipped command may carry, and why no outsider can write each one.
const ALLOW = new Map([
  ['[LIB]', 'the installed plugin folder: the user\'s plugin cache, which a repository does not write'],
  ['<plugin>', 'the installed plugin folder, the same place as [LIB], named in the README prose'],
  ['[FILE]', 'a path the agent chooses for a file it writes or reads itself; the file holds the value, never the shell line'],
  ['<query>', 'the user\'s own search term'],
  ['<sessionId>', 'read from the global archive index, which no repository writes (since 1.9.0)'],
  ['<your session id, if known>', 'the agent\'s own session id, from its own context'],
  ['[FILES]', 'a file count the engine itself computed and printed as a number; no outsider text reaches it'],
  ['[TOTAL_BYTES]', 'a byte total the engine itself computed and printed as a number; no outsider text reaches it'],
  ['[FAT_TOKENS_OR_NULL]', 'a token estimate the engine itself computed and printed as a number, or null; no outsider text reaches it'],
  ['<path>', 'a folder the user names in the request for configure.mjs (the archive folder), never a file name a repository wrote'],
  ['<flags>', 'configure flags the user asks for; keys and values come from the config schema'],
  ['<clone>', 'the user\'s own clone of this repository, a folder the user made and named; for configure.mjs only'],
]);

// A slot is an angle-bracket name, a bracketed name (hyphens and spaces included), a shell variable, or a brace name.
const PLACEHOLDER = /<[A-Za-z][^<>\n]{0,80}>|\[[A-Za-z][\w -]*\]|\$\{?[A-Za-z_]\w*\}?|\{[A-Za-z_][\w-]*\}/g;
// A span is a command span when it runs node or cli.mjs, or names one of the restore doors or the two readers (a bare span such as `restore <id>` counts).
const COMMAND = /cli\.mjs|\bnode\b|\b(?:restore|writeguard-restore|estate-restore|dig-gauge|anchor-diff)\b/;

// Command spans of one document: each fenced block that runs node or cli.mjs (whole, since a node -e snippet spans its
// lines), and each inline code span that does. Returns { line, text }, the line being where the span starts.
function commandSpans(text) {
  const spans = [];
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let block = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*(```|~~~)/.test(l)) {
      if (!inFence) { inFence = true; block = { line: i + 1, lines: [] }; }
      else {
        if (block.lines.some((x) => COMMAND.test(x))) spans.push({ line: block.line, text: block.lines.join('\n') });
        inFence = false; block = null;
      }
      continue;
    }
    if (inFence) { block.lines.push(l); continue; }
    for (const m of l.matchAll(/`([^`\n]+)`/g)) {
      if (COMMAND.test(m[1])) spans.push({ line: i + 1, text: m[1] });
    }
  }
  return spans;
}

// Findings for one document: every placeholder token in a command span that the allowlist does not name.
function scanText(text, file) {
  const findings = [];
  for (const span of commandSpans(text)) {
    for (const m of span.text.matchAll(PLACEHOLDER)) {
      // <path> and <clone> are allowed only where configure.mjs is the command: the folders they name are the user's own choice.
      const allowed = ALLOW.has(m[0]) && (!['<path>', '<clone>'].includes(m[0]) || /configure\.mjs/.test(span.text));
      if (!allowed) findings.push({ file, line: span.line, token: m[0] });
    }
  }
  return findings;
}

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.(md|mdx)$/i.test(e.name)) out.push(p);
  }
  return out;
}

function shippedFiles() {
  const roots = [
    path.join(REPO, 'skills'), path.join(REPO, 'commands'), path.join(REPO, 'agents'),
    path.join(REPO, 'plugin', 'skills'), path.join(REPO, 'plugin', 'commands'), path.join(REPO, 'plugin', 'agents'),
  ];
  const files = roots.flatMap(walk);
  for (const f of [path.join(REPO, 'plugin-src', 'README.md'), path.join(REPO, 'plugin', 'README.md'), path.join(REPO, 'README.md')]) {
    if (fs.existsSync(f)) files.push(f);
  }
  return files;
}

test('shipped command spans carry no placeholder slot except the allowlisted ones, in the tree', () => {
  const files = shippedFiles();
  assert.ok(files.length >= 6, `the scan reached ${files.length} shipped document(s); expected the skills, the plugin README and the repository README`);
  let restoreSpans = 0;
  const findings = [];
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    restoreSpans += commandSpans(text).filter((s) => /cli\.mjs["']?\s+(?:writeguard-restore|estate-restore|restore)\b/.test(s.text)).length;
    findings.push(...scanText(text, path.relative(REPO, f)));
  }
  assert.ok(restoreSpans >= 17, `the scan saw ${restoreSpans} restore command span(s); the restore doors must be among what it checks`);
  assert.deepStrictEqual(findings.map((x) => `${x.file}:${x.line} ${x.token}`), []);
});

test('the slot scan flags an id or name placeholder in a shell line (dirty fixture)', () => {
  const dirty = ['```bash', 'node [LIB]/cli.mjs restore <id> > recovered.md', '```', '', '`node [LIB]/cli.mjs writeguard-restore "[SNAP_NAME]"`'].join('\n');
  const found = scanText(dirty, 'fixture').map((x) => x.token);
  assert.deepStrictEqual(found.sort(), ['<id>', '[SNAP_NAME]']);
});

test('the slot scan flags a restore value written as a shell variable, a brace, a hyphenated name or a span with no node (dirty fixture)', () => {
  const cases = [
    ['```bash\nnode [LIB]/cli.mjs restore $ID\n```', '$ID'],
    ['```bash\nnode [LIB]/cli.mjs restore {id}\n```', '{id}'],
    ['```bash\nnode [LIB]/cli.mjs restore [ITEM-ID]\n```', '[ITEM-ID]'],
    ['Run `restore <id>` to bring it back.', '<id>'],
  ];
  for (const [doc, token] of cases) {
    assert.deepStrictEqual(scanText(doc, 'fixture').map((x) => x.token), [token], `the slot ${token} in ${JSON.stringify(doc)}`);
  }
});

test('a <path> or <clone> slot is allowed only in a span that runs configure.mjs (dirty fixture)', () => {
  assert.deepStrictEqual(scanText('```bash\nnode "<clone>/scripts/lib/cli.mjs" gauge\n```', 'fixture').map((x) => x.token), ['<clone>']);
  assert.deepStrictEqual(scanText('```bash\nnode [LIB]/cli.mjs anchor-diff <path>\n```', 'fixture').map((x) => x.token), ['<path>']);
  assert.deepStrictEqual(scanText('```bash\nnode [LIB]/cli.mjs dig-gauge <path>\n```', 'fixture').map((x) => x.token), ['<path>']);
  assert.deepStrictEqual(scanText('```bash\nnode [LIB]/configure.mjs <path>\n```', 'fixture'), []);
});

test('the slot scan passes a restore line that takes its value from a file (clean fixture)', () => {
  const clean = ['```bash', 'node [LIB]/cli.mjs restore --from [FILE] --to-temp', 'node "[LIB]/cli.mjs" writeguard-restore --from [FILE] --out [FILE].restored', '```'].join('\n');
  assert.deepStrictEqual(scanText(clean, 'fixture'), []);
});

// T-START: every command line the plugin ships or prints starts a script by its full path (or a placeholder that stands for one),
// and a printed line names a CoalWash command by its verb, with no file name for the reader to complete.
const PROGRAM_START = /(?<![\w.\/\\-])(?:node|npm|npx|sh|bash|pwsh|powershell|python3?)(?:\.exe)?[ \t]+(?:-{1,2}[\w-]+(?:=\S+)?[ \t]+)*["'`]?([^\s`'",;)|]+\.(?:mjs|cjs|js|sh|ps1|cmd|bat|py))(?![\w])/g;
const FULL_OR_PLACEHOLDER = /^(?:[A-Za-z]:[\\\/]|[\/%~<\[]|\$)/;
const VERBS = 'gauge|restore|return-leave|writeguard-list|writeguard-restore|anchor-diff|estate|estate-scan|estate-run|estate-search|estate-restore|retier-scan|retier-run|dig-gauge|estate-evidence|config-status';
const BARE_CLI = new RegExp(`(?<![\\w.\\/\\\\-])cli\\.mjs["']?[ \\t]+(?:${VERBS})(?![\\w-])`, 'g');
// Exempt by name, with the reason.
const EXEMPT = [
  ['hooks.json', /node hooks\/ag-conductor\.js/, 'Antigravity starts these from the folder that holds hooks.json'],
  ['skills/coalwash/references/method.md', /node cli\.mjs neutralScan/, 'the sentence says that no such command exists'],
];

function startFindings(rel, text, code, lex) {
  const units = code
    ? lex(text).filter((t) => t.k === 'str' || t.k === 'tpl').map((t) => ({ line: t.ln, text: t.v }))
    : text.split(/\r?\n/).map((l, i) => ({ line: i + 1, text: l }));
  const out = [];
  for (const u of units) {
    const found = [...u.text.matchAll(PROGRAM_START)].filter((m) => !FULL_OR_PLACEHOLDER.test(m[1]));
    if (code) found.push(...u.text.matchAll(BARE_CLI));
    for (const m of found) {
      if (!EXEMPT.some(([file, re]) => file === rel && re.test(u.text))) out.push(`${rel}:${u.line} ${m[0]}`);
    }
  }
  return out;
}

test('every command line the plugin ships or prints starts a script by its full path', async () => {
  const { lex } = await import('./git-env-census.mjs');
  for (const [planted, code] of [['run `node scripts/a.mjs x`', false], ['const a = `use: cli.mjs restore --from <file>`;', true]]) {
    assert.strictEqual(startFindings('planted', planted, code, lex).length, 1, `the scan sees ${planted}`);
  }
  const root = path.join(REPO, 'plugin');
  const all = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? all(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const files = all(root).filter((f) => !/\.(png|ico|jpe?g|gif)$/i.test(f)).sort();
  assert.ok(files.length >= 40, `the scan reached ${files.length} shipped file(s)`);
  const findings = files.flatMap((f) => startFindings(path.relative(root, f).split(path.sep).join('/'), fs.readFileSync(f, 'utf8'), /\.[cm]?js$/.test(f), lex));
  assert.deepStrictEqual(findings, []);
});

test('every restore line in the shipped documents uses the one documented form', () => {
  const offenders = [];
  let lines = 0;
  for (const f of shippedFiles()) {
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(/cli\.mjs["']?\s+restore\b([^`\n]*)/g)) {
      lines++;
      if (m[1].trim() !== '--from [FILE] --to-temp') offenders.push(`${path.relative(REPO, f)}: ${m[0]}`);
    }
  }
  assert.ok(lines >= 2, `the scan saw ${lines} restore line(s)`);
  assert.deepStrictEqual(offenders, []);
});
