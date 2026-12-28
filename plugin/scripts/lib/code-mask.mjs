// code-mask.mjs — which lines of a text stand inside code, a front matter or a comment. One user: the paid pass's line
// (fidelity-gate.mjs lineDrops), which counts those copies apart.

const BOM = String.fromCharCode(0xfeff);
const TICK = String.fromCharCode(96);

// A fence opener: up to three spaces, then three or more backticks or tildes, then no backtick in the rest of the line.
// The look-ahead takes the run whole: a line that fails after it is not tried again with a shorter run.
const OPEN = new RegExp('^( {0,3})(?=(' + TICK + '{3,}|~{3,}))\\2(.*)$');
// One quote mark. A fence inside quotes takes its marks off one at a time.
const QUOTE = /^ {0,3}>[ ]?/;
// A list or quote prefix, taken off before an opener is tested.
const PREFIX = /^( {0,3}(?:>[ ]?|[-*+][ ]+|\d{1,9}[.)][ ]+))+/;

// A tag whose block holds text as it is typed, up to its closing tag, blank lines and all.
const TAG = /^ {0,3}<(pre|script|style|textarea)(?=[ \t>]|$)/i;

// The fence reader of 1.23.8, kept beside the newer one: a line is code when either takes it for code.
function plainFence(lines) {
  let fence = null;
  return lines.map((line) => {
    const m = OPEN.exec(line);
    if (fence) {
      if (m && m[2][0] === fence.c && m[2].length >= fence.n && m[3].trim() === '') { fence = null; return 'close'; }
      return 'code';
    }
    if (m && !(m[2][0] === TICK && m[3].includes(TICK))) { fence = { c: m[2][0], n: m[2].length }; return 'open'; }
    return '';
  });
}

// { lines, mask }: mask is 'open' | 'close' | 'code' | 'raw' (front matter, comment) | '' (text).
export function codeMask(text) {
  const lines = String(text).split(/\r?\n/);
  const bare = lines.map((l, i) => (i === 0 && l.startsWith(BOM) ? l.slice(1) : l));
  const commentEnd = []; // for each line, the first line at or after it that closes a comment, or -1
  for (let i = bare.length - 1, next = -1; i >= 0; i--) {
    if (bare[i].includes('-->')) next = i;
    commentEnd[i] = next;
  }
  // A front matter or a comment with no end in the file is no block.
  let rawTo = bare[0].trimEnd() === '---' ? bare.findIndex((l, i) => i > 0 && l.trimEnd() === '---') : -1;
  const mask = [];
  let fence = null;
  let tagEnd = null;
  const tryOpen = (line, i) => {
    const tag = TAG.exec(line);
    if (tag) {
      const end = `</${tag[1].toLowerCase()}>`;
      if (!line.toLowerCase().includes(end)) tagEnd = end;
      mask.push('code');
      return;
    }
    if (/^ {0,3}<!--/.test(line) && commentEnd[i] >= 0) {
      rawTo = commentEnd[i];
      mask.push('raw');
      return;
    }
    const p = PREFIX.exec(line);
    const rest = p ? line.slice(p[0].length) : line;
    const m = OPEN.exec(rest);
    if (m && !(m[2][0] === TICK && m[3].includes(TICK))) {
      const quotes = p ? p[0].split('>').length - 1 : 0;
      fence = { c: m[2][0], n: m[2].length, quotes, pad: p ? p[0].length : 0 };
      mask.push('open');
    } else {
      mask.push('');
    }
  };
  bare.forEach((line, i) => {
    if (i <= rawTo) { mask.push('raw'); return; }
    if (tagEnd) {
      mask.push('code');
      if (line.toLowerCase().includes(tagEnd)) tagEnd = null;
      return;
    }
    if (!fence) { tryOpen(line, i); return; }
    let body = line;
    if (fence.quotes) {
      for (let n = 0; n < fence.quotes; n++) {
        const q = QUOTE.exec(body);
        if (!q) { fence = null; tryOpen(line, i); return; } // a quoted fence ends where its quote ends, and this line is read again
        body = body.slice(q[0].length);
      }
    } else if (fence.pad) {
      const w = /^ */.exec(line)[0].length;
      body = line.slice(Math.min(w, fence.pad));
    }
    const m = OPEN.exec(body);
    if (m && m[2][0] === fence.c && m[2].length >= fence.n && m[3].trim() === '') {
      fence = null;
      mask.push('close');
      return;
    }
    mask.push('code');
  });
  const plain = plainFence(bare);
  return {
    lines,
    mask: mask.map((kind, i) => {
      if (kind === 'code' || plain[i] === 'code') return 'code';
      if (kind === 'open' || kind === 'close') return kind;
      return plain[i] || kind;
    }),
  };
}
