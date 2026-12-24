// The one-line escape for any text a person or an agent reads on one line (a notice, a report row, a summary). Control characters,
// format characters (bidi overrides, zero-width marks) and the Unicode line and paragraph separators all become a space, so a folder
// name cannot break a line or reorder the words around it. The cut is by code point, so it never leaves half of a surrogate pair.
// No imports: every caller (cli.mjs, config-load.mjs) can use it without a cycle.
export function oneLine(s, max = 300) {
  const t = String(s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ');
  const cps = Array.from(t);
  return cps.length > max ? `${cps.slice(0, max).join('')}...` : t;
}
