#!/usr/bin/env node
// CW-017 — LINK CHECK. Every internal relative link and heading anchor in this repo's own
// tracked Markdown must resolve on a CLONE, the way GitHub renders it.
//
// WHERE THIS FILE LIVES, and why it is not scripts/lib/: build-plugin.mjs copies
// scripts/lib/ into plugin/, and this checks THIS repo's docs — it has no business in the
// installed skill. scripts/ is where the room's other repo gates live (pointer-check.mjs,
// config-keys.mjs), none of which ship.
//
// ============================================================================
// THE SLUG RULE IS MEASURED, NOT GUESSED (CWK-098). Record:
// CoalWorks/warehouse/slug-oracle-2026-09.md, sha256
// 2a8acee03f15e28ff02c2ee37bc0f833954f4cf11fc9bdc14f9d5bd10450bf78 — 998 of 998 anchors
// reproduced against GitHub's own POST /markdown render. This engine was conformed to that
// record's scratch original (CoalHearth's slug-oracle.md, sha256
// ae1ff6aefddc05e758f9cf0d6f5384e59e0cb0697b83fb2ebbc4ac2e9b0b099a); the warehouse copy is that
// file byte-identical under a provenance comment line and a blank line. If the record is
// revised, its hash is how the drift shows.
//
// The rule, per clause — every one of these was WRONG in at least one sibling room:
//   step 0  resolve inline markup to rendered text (code span content kept, link/image text
//           kept, raw HTML tags removed (see the raw-HTML bound below), escapes and entities
//           resolved, `_` emphasis removed)
//   step 1  lowercase EACH CODE POINT on its own ('Σ' -> 'σ' even word-final; 'İ' -> 'i'+U+0307)
//   step 2  delete every code point NOT in \p{Alphabetic} \p{M} \p{Nd} \p{Pc} \p{Join_Control},
//           U+0020 or U+002D. NOT \p{L} ('Ⓐ' is So yet Alphabetic, and stays); NOT \p{N}
//           ('²' '½' are No, and go). VS16 and ZWJ are Mn/Join_Control and STAY — no pre-strip.
//   step 3  each U+0020 -> one '-'. NO run collapse, NO trim ('A — B' -> 'a--b').
//   step 4  github-slugger's occurrence counter, with EVERY emitted slug registered — so a
//           literal "x 1" after "x", "x" gives "x-1-1", never a second "x-1".
// An empty slug is registered but never linkable (GitHub emits id="").
//
// DECLARED BOUNDS of step 0 — shapes the oracle did NOT measure, handled by CommonMark's own
// rule where cheap and NAMED here rather than trusted: autolinks, reference-style links in a
// heading, link text with brackets nested deeper than one level, multi-backtick code spans
// that hold backticks, emphasis edge cases beyond a single matched `_` pair, and named
// entities other than amp/lt/gt/quot/apos/nbsp (numeric entities are all decoded).
//
// DECLARED BOUND of step 0, raw HTML — MEASURED, and not reproduced. Raw HTML in a heading is
// stripped as a tag WHATEVER the tag. GitHub does that only for an ALLOWED tag: it escapes a
// DISALLOWED tag (`<script>`, `<style>`, `<iframe>`, measured on GitHub's own render by the r34c
// room INSPECT) to literal text, so the tag's name stays in GitHub's anchor
// (`Why <script> is refused` -> GitHub why-script-is-refused, this engine why--is-refused). For
// such a heading, a link to GitHub's anchor FAILs here (loud), and a link to this engine's anchor
// passes here while it is broken on GitHub (silent). No tracked heading holds a disallowed tag
// today, and the 39 vectors cannot see this: row 34 is their only raw-tag vector, and `<code>` is
// an allowed tag.
//
// ============================================================================
// WHAT IS SCANNED, AND WHAT IS NOT (bounds, each measured on this room's 11 in-scope docs
// on 2026-09-17 before it was chosen: 224 ATX headings, 9 internal and 36 external links,
// 1 autolink, 0 anchors of any kind, 0 reference definitions, 0 raw HTML links):
//   - ATX headings at the start of a line only. Setext headings are not read: 0 in scope
//     (the 3 candidate lines are YAML frontmatter closers). A heading inside a blockquote or
//     a list item is not read either: a link to one FAILs.
//   - YAML frontmatter at line 1 is skipped for headings AND links: GitHub renders it as a
//     table, not as Markdown.
//   - Fenced code blocks (CommonMark 4.5) and inline code spans are skipped. Indented code
//     blocks are NOT detected (telling one from a list continuation needs container
//     parsing): a link-shaped line inside one is checked, a loud false FAIL, never silent.
//   - A code span or link text that spans two lines is not seen as one.
//   - Checked: inline links and images, reference DEFINITIONS (their destination; an
//     undefined label is doc-structure's job, not this gate's), and href/src on raw <a>/<img>.
//   - Explicit HTML id/name anchors in a document are not collected: a link to one FAILs.
//
// HOW A FRAGMENT MATCHES — the HTML Standard's own "select the indicated part" (verified at
// html.spec.whatwg.org, browsing-the-web, 2026-09-17): the raw fragment first, then the
// percent-decoded fragment (UTF-8 decode without BOM), then an ASCII case-insensitive "top".
// Matching is otherwise CASE-SENSITIVE. GitHub emits non-ASCII anchors RAW (0 of 999 ids
// percent-encoded), so a raw link matches directly and a percent-encoded one matches on the
// decoded step. Unmeasured and NOT accepted: GitHub's own `#user-content-…` spelling.
//
// TARGETS: a destination with a URL scheme or starting `//` is external and skipped. A
// leading `/` resolves from the repo root. The target must be a TRACKED file or a tracked
// directory — present-but-untracked FAILs, because a clone does not have it. Tracked-ness
// is `git ls-files`: git absent (spawn ENOENT) degrades VISIBLY to existence-only; git
// present but failing is a FAIL (an unanswered probe is never read as clean).
// A fragment on a Markdown target is checked against that file's headings; on another file
// only GitHub's line-anchor shape (L12, L12-L20, L12C3) is accepted.
//
// EXIT: 1 on any finding, on no input files, or on an unreadable input. process.exitCode,
// never process.exit().

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// T-31A-Cii-1 (node/runtime.md §1): this is a GATE, so its one local lib (./lib/git-env.mjs) is imported inside main, never at
// link time: a missing lib is a named FAIL line and the summary still prints, never ERR_MODULE_NOT_FOUND and a stack.

// CWK2-062 C (N167-2): a git spawn needs a finite clock (testing.md; coding-style §Error Handling 6). A timed-out
// ls-files reaches the FAIL branch below, never the 'git not found' line, which is ENOENT only.
const GIT_SPAWN_TIMEOUT_MS = 60000;

// CWK-162 (AI Deep Scan A4): every Markdown file this gate reads is contributed text (a PR can add any file at any path), and
// it was read with a bare readFileSync: no kind gate (a link was followed, a device or FIFO was opened) and no byte bound.
// readDocBounded refuses a symlink, a non-regular file and anything over MAX_DOC_BYTES BEFORE reading. R15 (CodeQL #51 js/file-system-race):
// the file is OPENED first (O_NONBLOCK, so a FIFO cannot hang the open; O_NOFOLLOW where the platform has it, so a link fails at the open) and
// the PATH is judged afterwards, together with the handle (the order openPlainFile uses in the shipped libs): a link, a special file, or a
// name whose inode is not the handle's (dev+ino, BigInt: NTFS file ids exceed 2**53) is refused, and nothing is read until all agree. The
// first cut lstat-ed, then opened, and proved the handle against that earlier lstat. 4 MiB is the bound config-load.mjs puts on any
// governance or doc read; the largest Markdown file in this repo is a CHANGELOG far below it.
export const MAX_DOC_BYTES = 4 * 1024 * 1024;
const DOC_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);
function docRefused(code, detail) { const e = new Error(code); e.code = code; e.detail = detail || ''; return e; }
function readDocBounded(abs) {
  let fd;
  try { fd = fs.openSync(abs, DOC_READ_FLAGS); } catch (e) {
    const code = e && e.code;
    if (code === 'ELOOP') throw docRefused('SYMLINK'); // O_NOFOLLOW refused a link at the open (POSIX)
    if (code === 'ENOENT' || code === 'ENOTDIR') throw e; // ENOENT ... propagate with their own code, as readFileSync's did
    // Another open failure (a directory some hosts will not open for reading, a permission): say what the entry IS, after the failed open.
    let kind = null;
    try { const l = fs.lstatSync(abs); kind = l.isSymbolicLink() ? 'SYMLINK' : (!l.isFile() ? 'NOT_REGULAR' : null); } catch { kind = null; }
    if (kind) throw docRefused(kind);
    throw e;
  }
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) throw docRefused('NOT_REGULAR');
    const onPath = fs.lstatSync(abs, { bigint: true }); // the PATH, after the open, judged against the handle
    if (onPath.isSymbolicLink()) throw docRefused('SYMLINK');
    if (!onPath.isFile()) throw docRefused('NOT_REGULAR');
    if (st.dev !== onPath.dev || st.ino !== onPath.ino) throw docRefused('CHANGED', 'the path was swapped after it was opened');
    if (st.size > BigInt(MAX_DOC_BYTES)) throw docRefused('OVER_BOUND', `${st.size} bytes > ${MAX_DOC_BYTES}`);
    const want = Number(st.size);
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const n = fs.readSync(fd, buf, got, want - got, got);
      if (n === 0) break;
      got += n;
    }
    return buf.toString('utf8', 0, got);
  } finally { fs.closeSync(fd); }
}

// CWK-162 (AI Deep Scan A5): a finding quotes text FROM the scanned file (a link destination, a fragment, a file name), and a
// destination holding ESC [2J or an OSC title sequence reached the terminal raw. The print site now writes every control
// character (Cc: C0, DEL, C1), line and paragraph separators and bidirectional controls as a visible \uXXXX escape; letters, an
// em dash and punctuation are untouched. The findings array stays raw, so a caller reading it sees the true text (security.md,
// "Log injection is injection too": neutralize at the line-oriented sink).
export function escapeControls(text) {
  return String(text).replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, (c) => `\\u${c.codePointAt(0).toString(16).padStart(4, '0')}`);
}

const BT = String.fromCharCode(96);
const ESC_BASE = 0xF0000;   // an escaped ASCII punctuation char, held as a private-use code point
const CODE_BASE = 0xF1000;  // an inline code span, held as ONE private-use code point (index)
// The placeholders run from CODE_BASE up to U+10FFFF. A line with more spans than this cannot hold them all: the gate names that document.
export const LINK_SPAN_CAPACITY = 0x10ffff - CODE_BASE + 1;
const ESCAPABLE = /[!-\/:-@\[-`{-~]/;

// ---------------------------------------------------------------------------
// Inline tokenizing shared by the slug's step 0 and by link extraction: backslash escapes
// and code spans are resolved FIRST, because inside a code span nothing else applies and an
// escaped backtick or bracket opens nothing. Returns the masked string plus the spans.
// ---------------------------------------------------------------------------
function maskInline(line) {
  const spans = [];
  let overflow = false;
  let out = '';
  for (let i = 0; i < line.length;) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length && ESCAPABLE.test(line[i + 1])) {
      out += String.fromCodePoint(ESC_BASE + line.charCodeAt(i + 1));
      i += 2;
      continue;
    }
    if (c === BT) {
      let j = i;
      while (line[j] === BT) j++;
      const run = j - i;
      let k = j;
      let close = -1;
      while (k < line.length) {
        if (line[k] !== BT) { k++; continue; }
        let m = k;
        while (line[m] === BT) m++;
        if (m - k === run) { close = k; break; }
        k = m;
      }
      if (close === -1) { out += line.slice(i, j); i = j; continue; } // no matching run: literal backticks
      let body = line.slice(j, close);
      if (body.length > 2 && body[0] === ' ' && body[body.length - 1] === ' ' && body.trim() !== '') body = body.slice(1, -1);
      if (spans.length >= LINK_SPAN_CAPACITY) { overflow = true; out += line.slice(i, close + run); i = close + run; continue; } // past the range: literal text, named by the gate
      spans.push(body);
      out += String.fromCodePoint(CODE_BASE + spans.length - 1);
      i = close + run;
      continue;
    }
    out += c;
    i++;
  }
  return { masked: out, spans, overflow };
}
// 29n F470-d (T-D row 51): one stored span can be referenced many times, so the expansion has a bound. Past UNMASK_MAX_CHARS a
// further reference stays as its placeholder character (visible and unmatched), never an unbounded copy of the span.
const UNMASK_MAX_CHARS = 1 << 20;
// 29bs fire 590 §1: ONE expansion budget for the whole run (every document, every link destination and heading), in characters.
// A bound that holds per item and not for the whole still lets many items add up to any size, so the sum is bounded here too.
export const LINK_RUN_EXPANSION_MAX = 1 << 23;
// unmask(s, spans, budget?): a span that does not fit stays as its placeholder character and counts in budget.refused. The budget
// object is { left, refused }; with none given, each call gets its own (the 29n per-call bound, unchanged). A refusal is never silent.
export function unmask(s, spans, budget = null) { // exported for the 29n witness (the export is a test seam, no behaviour change)
  const b = budget || { left: UNMASK_MAX_CHARS, refused: 0 };
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp >= CODE_BASE && cp < CODE_BASE + spans.length) {
      const span = spans[cp - CODE_BASE];
      if (out.length + span.length > UNMASK_MAX_CHARS || span.length > b.left) { b.refused++; out += ch; }
      else { b.left -= span.length; out += span; }
    }
    else if (cp >= ESC_BASE && cp < ESC_BASE + 0x80) out += String.fromCharCode(cp - ESC_BASE);
    else out += ch;
  }
  return out;
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: String.fromCodePoint(0xA0) };
function decodeEntities(s) {
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]*);/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : String.fromCodePoint(0xFFFD);
    }
    return Object.hasOwn(NAMED_ENTITIES, e) ? NAMED_ENTITIES[e] : m;
  });
}

// `_` emphasis: CommonMark's flanking rules decide which runs are delimiters; an intraword
// `_` is literal (and \p{Pc}, so it SURVIVES step 2). `*` needs no pass — it is punctuation
// and step 2 deletes it wherever it sits.
function stripUnderscoreEmphasis(s) {
  const cps = Array.from(s);
  const ws = (c) => c === undefined || /\s/u.test(c);
  const punct = (c) => c !== undefined && /[\p{P}\p{S}]/u.test(c);
  const runs = [];
  for (let i = 0; i < cps.length;) {
    if (cps[i] !== '_') { i++; continue; }
    let j = i;
    while (cps[j] === '_') j++;
    const before = cps[i - 1];
    const after = cps[j];
    const left = !ws(after) && (!punct(after) || ws(before) || punct(before));
    const right = !ws(before) && (!punct(before) || ws(after) || punct(after));
    runs.push({ start: i, len: j - i, open: left && (!right || punct(before)), close: right && (!left || punct(after)) });
    i = j;
  }
  const drop = new Set();
  const openers = [];
  for (const r of runs) {
    if (r.close && openers.length) {
      const o = openers.pop();
      const n = Math.min(o.len, r.len);
      for (let x = 0; x < n; x++) { drop.add(o.start + o.len - 1 - x); drop.add(r.start + x); }
      continue;
    }
    if (r.open) openers.push(r);
  }
  return cps.filter((_, i) => !drop.has(i)).join('');
}

const LINK_TEXT = String.raw`((?:[^\[\]]|\[[^\[\]]*\])*)`;
const LINK_DEST = String.raw`(<[^<>\n]*>|(?:[^()\s]|\([^()\s]*\))*)`;
const LINK_TITLE = String.raw`(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?`;
const INLINE_LINK = new RegExp(String.raw`(!?)\[` + LINK_TEXT + String.raw`\]\(\s*` + LINK_DEST + LINK_TITLE + String.raw`\s*\)`, 'g');

function renderInline(raw, budget = null) {
  const { masked, spans } = maskInline(raw);
  let t = masked.replace(INLINE_LINK, (m, bang, text) => text);
  t = t.replace(/<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s]*)>/g, '$1');     // autolink (unmeasured): its URL is its text
  // ONE pass, not a loop to a fixed point (CodeQL #42, js/incomplete-multi-character-sanitization).
  // Measured against GitHub's own POST /markdown render (two renders, the r34c room INSPECT):
  // GitHub keeps an ALLOWED tag's inner text (`a <<b>c>d e` -> a-cd-e, which this one pass
  // reproduces and a loop would not), and ESCAPES a DISALLOWED tag (`<script>`, `<style>`,
  // `<iframe>`) to literal text, which neither a single pass nor a loop reproduces (the raw-HTML
  // bound in the header). `<<a>b>` can leave a re-formed tag here, and that is safe: this strip is
  // not a security boundary. After lowercasing, slugifyHeading's SLUG_DROP deletes every `<` and
  // `>`, and a slug is only ever a Map/Set key (HeadingAnchors, fragmentMatches).
  // Pinned by the test "CodeQL #42: no slug and no heading anchor ever contains < or >".
  t = t.replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, '');       // raw HTML tag: removed, inner text stays
  t = stripUnderscoreEmphasis(t);
  t = decodeEntities(t);                                                   // after emphasis: a decoded `_` is literal
  return unmask(t, spans, budget);
}

const SLUG_DROP = /[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control} -]/gu;

// THE slug function (CWK-098). Takes the heading's raw Markdown source, returns the base slug
// before the occurrence counter.
export function slugifyHeading(rawHeading, budget = null) {
  let lower = '';
  for (const ch of renderInline(String(rawHeading), budget)) lower += ch.toLowerCase();
  return lower.replace(SLUG_DROP, '').replace(/ /g, '-');
}

// THE occurrence counter: github-slugger's shape, per document.
export class HeadingAnchors {
  constructor() { this.occurrences = new Map(); }
  next(slug) {
    let anchor = slug;
    while (this.occurrences.has(anchor)) {
      this.occurrences.set(slug, this.occurrences.get(slug) + 1);
      anchor = `${slug}-${this.occurrences.get(slug)}`;
    }
    this.occurrences.set(anchor, 0);
    return anchor;
  }
}

// ---------------------------------------------------------------------------
// Document structure: frontmatter and fenced code blocks, line by line.
// ---------------------------------------------------------------------------
function proseLines(text) {
  const lines = String(text).split(/\r\n|\n|\r/);
  const out = [];
  let i = 0;
  if (/^---[ \t]*$/.test(lines[0] || '')) {
    const end = lines.findIndex((l, n) => n > 0 && /^(---|\.\.\.)[ \t]*$/.test(l));
    if (end > 0) i = end + 1;
  }
  let fence = null;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === BT && open[2].includes(BT))) { fence = open[1]; continue; }
    out.push({ n: i + 1, line });
  }
  return out;
}

// 29bs fire 590 §1: opts.budget is the run's shared expansion budget (else each heading gets its own). opts.cutLines receives the
// line of every heading whose expansion was refused, and such a heading adds NO anchor: its slug would be built from cut text.
export function headingAnchors(text, opts = {}) {
  const counter = new HeadingAnchors();
  const linkable = new Set();
  for (const { n, line } of proseLines(text)) {
    const m = /^ {0,3}#{1,6}(?:[ \t]+(.*?))?[ \t]*$/.exec(line);
    if (!m) continue;
    let content = m[1] || '';
    if (/^#+$/.test(content)) content = '';
    else content = content.replace(/[ \t]+#+$/, '');
    const b = opts.budget || { left: UNMASK_MAX_CHARS, refused: 0 };
    const refusedBefore = b.refused;
    const slug = slugifyHeading(content, b);
    if (b.refused > refusedBefore) { if (opts.cutLines) opts.cutLines.push(n); continue; }
    const anchor = counter.next(slug);
    if (anchor !== '') linkable.add(anchor);
  }
  return linkable;
}

const REF_DEF = /^ {0,3}\[(?!\^)[^\]]+\]:[ \t]*(<[^<>\n]*>|\S+)/; // `[^1]: …` is a GFM footnote, not a link
const HTML_REF = /<(?:a|img)\b[^>]*?\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

export function extractLinks(text, budget = null, report = null) {
  const links = [];
  for (const { n, line } of proseLines(text)) {
    const { masked, spans, overflow } = maskInline(line);
    if (overflow && report) report.overflow = true;
    for (const m of masked.matchAll(INLINE_LINK)) links.push({ line: n, dest: unmask(m[3], spans, budget) });
    const def = REF_DEF.exec(masked);
    if (def) links.push({ line: n, dest: unmask(def[1], spans, budget) });
    for (const m of masked.matchAll(HTML_REF)) links.push({ line: n, dest: unmask(m[1] ?? m[2], spans, budget) });
  }
  return links;
}

// HTML Standard, "select the indicated part": percent-decode, then UTF-8 decode WITHOUT BOM.
function percentDecodeFragment(fragment) {
  const bytes = Buffer.from(fragment, 'utf8');
  const out = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x25 && i + 2 < bytes.length && /^[0-9a-fA-F]{2}$/.test(String.fromCharCode(bytes[i + 1], bytes[i + 2]))) {
      out.push(parseInt(String.fromCharCode(bytes[i + 1], bytes[i + 2]), 16));
      i += 2;
    } else {
      out.push(bytes[i]);
    }
  }
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(Uint8Array.from(out));
}

export function fragmentMatches(fragment, anchors) {
  if (fragment === '' || anchors.has(fragment)) return true;
  const decoded = percentDecodeFragment(fragment);
  return anchors.has(decoded) || /^top$/i.test(decoded);
}

const LINE_ANCHOR = /^L\d+(?:C\d+)?(?:-L\d+(?:C\d+)?)?$/;
const MARKDOWN = /\.(md|markdown)$/i;

// root: absolute repo root. files: repo-relative POSIX paths to scan. tracked: Set of
// repo-relative tracked paths, or null for existence-only.
// A diagnostic prints a link destination or a fragment, which the document chose: a bounded line, whatever its size.
const LINK_DIAG_MAX = 200;
const clip = (s) => (s.length > LINK_DIAG_MAX ? `${s.slice(0, LINK_DIAG_MAX)}...[${s.length} chars]` : s);

// expansionMax: the run's expansion budget in characters (a test seam; the gate uses LINK_RUN_EXPANSION_MAX).
export function checkLinks({ root, files, tracked, expansionMax = LINK_RUN_EXPANSION_MAX }) {
  const findings = [];
  const budget = { left: expansionMax, refused: 0 }; // one budget for the whole run, shared by every document and heading
  const cutDocs = new Set(); // a document whose headings were cut: its anchors are incomplete, and its cut is the FAIL that names it
  let checked = 0;
  let external = 0;
  const trackedDirs = new Set();
  if (tracked) {
    for (const f of tracked) {
      const parts = f.split('/');
      for (let i = 1; i < parts.length; i++) trackedDirs.add(parts.slice(0, i).join('/'));
    }
  }
  const anchorCache = new Map();
  const anchorsOf = (rel) => {
    if (!anchorCache.has(rel)) {
      const cutLines = [];
      try { anchorCache.set(rel, headingAnchors(readDocBounded(path.join(root, rel)), { budget, cutLines })); } catch { anchorCache.set(rel, null); }
      if (cutLines.length) {
        cutDocs.add(rel);
        findings.push({ file: rel, line: cutLines[0], msg: `${cutLines.length} heading(s) past this run's expansion budget (the first at line ${cutLines[0]}): their anchors are not recorded, so this document is not fully checked` });
      }
    }
    return anchorCache.get(rel);
  };
  for (const file of files) {
    let text;
    try { text = readDocBounded(path.join(root, file)); } catch (e) {
      findings.push({ file, line: 0, msg: `cannot read this file (${e.code || e.message}${e.detail ? `: ${e.detail}` : ''})` });
      continue;
    }
    const refusedBefore = budget.refused;
    const report = {};
    const links = extractLinks(text, budget, report);
    if (report.overflow) findings.push({ file, line: 0, msg: `more than ${LINK_SPAN_CAPACITY} code spans on one line: this document is not fully checked` });
    if (budget.refused > refusedBefore) findings.push({ file, line: 0, msg: `${budget.refused - refusedBefore} link destination(s) past this run's expansion budget: this document is not fully checked` });
    for (const { line, dest } of links) {
      const at = (msg) => findings.push({ file, line, msg: `link \`${clip(dest)}\` — ${msg}` });
      let d = dest.trim();
      if (d.startsWith('<') && d.endsWith('>')) d = d.slice(1, -1);
      if (d === '') continue; // an empty destination is the current document
      if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(d) || d.startsWith('//')) { external++; continue; }
      checked++;
      const hash = d.indexOf('#');
      const fragment = hash === -1 ? null : d.slice(hash + 1);
      let target = hash === -1 ? d : d.slice(0, hash);
      const query = target.indexOf('?');
      if (query !== -1) target = target.slice(0, query);
      let rel;
      let isDir;
      if (target === '') {
        rel = file; // the document being scanned: it was just read, so it exists
        isDir = false;
      } else {
        try { target = decodeURIComponent(target); } catch { at('its path has malformed percent-encoding'); continue; }
        const joined = target.startsWith('/') ? target.slice(1) : path.posix.join(path.posix.dirname(file), target);
        rel = path.posix.normalize(joined).replace(/\/+$/, '');
        if (rel === '..' || rel.startsWith('../') || rel === '.') {
          if (rel !== '.') { at('leaves the repository'); continue; }
          rel = '';
        }
        if (rel === '') {
          isDir = true; // the repo root
        } else if (tracked) {
          if (tracked.has(rel)) isDir = false;
          else if (trackedDirs.has(rel)) isDir = true;
          else { at(fs.existsSync(path.join(root, rel)) ? 'exists here but is NOT TRACKED — a clone does not have it' : 'does not resolve in this repo'); continue; }
        } else {
          if (!fs.existsSync(path.join(root, rel))) { at('does not resolve in this repo'); continue; }
          isDir = fs.statSync(path.join(root, rel)).isDirectory();
        }
      }
      if (fragment === null || fragment === '') continue;
      if (isDir) { at('has an anchor on a directory, which this gate cannot check'); continue; }
      if (MARKDOWN.test(rel)) {
        const anchors = anchorsOf(rel);
        if (!anchors) { at('its target cannot be read for headings'); continue; }
        if (cutDocs.has(rel)) continue; // the cut is the FAIL for that document; its anchor set is incomplete, so no verdict here
        if (!fragmentMatches(fragment, anchors)) at(`no heading in ${rel} renders the anchor #${clip(fragment)}`);
      } else if (!LINE_ANCHOR.test(fragment)) {
        at(`#${clip(fragment)} is not a line anchor, and ${rel} is not Markdown`);
      }
    }
  }
  return { findings, checked, external, files: files.length, expansion: { max: expansionMax, spent: expansionMax - budget.left } };
}

async function main(argv) {
  const root = process.cwd();
  const files = argv.map((f) => path.relative(root, path.resolve(root, f)).split(path.sep).join('/'));
  if (!files.length) {
    console.log('link-check: no files given — refusing to report a clean run over nothing');
    process.exitCode = 1;
    return;
  }
  let tracked = null;
  let ls;
  try {
    // A literal specifier (verify.mjs's form), so the git-spawn census reads where gitEnv comes from; bound once, never reassigned.
    const { gitEnv } = await import('./lib/git-env.mjs');
    // CWK-133: no ambient GIT_* reaches this spawn. No ceiling: `root` is wherever the contributor stands, which may
    // be a subdirectory of the repository git has to find (scripts/lib/git-env.mjs, the `ceilingDir` paragraph).
    ls = spawnSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: gitEnv(), timeout: GIT_SPAWN_TIMEOUT_MS });
  } catch (e) {
    console.log(`FAIL scripts/lib/git-env.mjs: cannot be loaded (${e && e.code ? e.code : 'error'}) — restore it from git; no file was checked without it`);
    console.log(`link-check: 1 finding(s) across ${files.length} file(s) — 0 internal link(s) checked, 0 external skipped`);
    process.exitCode = 1;
    return;
  }
  if (ls.error && ls.error.code === 'ENOENT') {
    console.log('  --   git not found: targets are checked for existence only, not for being tracked');
  } else if (ls.error || ls.status !== 0) {
    const why = ls.error ? ls.error.message : String(ls.stderr || '').split('\n')[0].trim();
    console.log(`FAIL git ls-files exited ${ls.error ? 'with a spawn error' : ls.status}${why ? ` — ${why}` : ''} — cannot tell a tracked target from an untracked one`);
    process.exitCode = 1;
    return;
  } else {
    tracked = new Set(ls.stdout.split('\0').filter(Boolean));
  }
  const r = checkLinks({ root, files, tracked });
  for (const f of r.findings) console.log(`FAIL ${escapeControls(f.file)}:${f.line}: ${escapeControls(f.msg)}`);
  console.log(`link-check: ${r.findings.length} finding(s) across ${r.files} file(s) — ${r.checked} internal link(s) checked, ${r.external} external skipped`);
  if (r.findings.length) process.exitCode = 1;
}

// Run only as the entry point (the test imports this file). Node resolves import.meta.url to the
// entry file's REALPATH, but argv[1] keeps the path it was invoked by: through a symlink or a
// junction a plain compare never matched, and main() silently never ran (exit 0, no output).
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
// node/runtime.md §7: main is async, so its rejection is caught here and named, never a crash with a stack.
if (isEntryPoint()) {
  main(process.argv.slice(2)).catch((e) => {
    console.log(`FAIL link-check: crashed (${e && e.message ? escapeControls(String(e.message)) : 'error'})`);
    process.exitCode = 1;
  });
}
