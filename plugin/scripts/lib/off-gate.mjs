// off-gate.mjs — the engine's own `coalwashMode: off` gate (T-29TC-1, T-29TC-3; the owner's card BB-643 = (1)).
//
// `off` stops a manual run too, not only the ambient hooks: every engine entry that writes or deletes memory or estate asks
// this gate FIRST, before its lock, journal or snapshot, and returns the refusal unchanged. The read is the MERGED, CLAMPED
// config through the one loader, for the project the entry acts on, so a project `auto` cannot lift a global `off`
// (hooks-safety.md §9: a project file may quieten, never widen). Where a machine can decide a gate on a write, the machine
// decides it (§9, the 2026-11-11 paragraph); the skill's own read-first step covers the routes this gate does not see.
//
// NOT gated here, on purpose: the gauge and its recovery preflight (`recoverDangling`), which is the /coalwash:stats path the
// owner kept allowed under `off`; the restores, which give the user's own bytes back; and every read-only entry.

import os from 'node:os';
import { loadMergedConfigReport, rejectedNotice } from './config-load.mjs';
import { clampedRead } from './config-schema.mjs';
import { escapeRawControls } from './receipt.mjs';

// The refusal, one sentence per line, for a person: what happened (and which file says so), that nothing changed, what to
// do next, and that stats still works. Technical terms verbatim. An unreadable file holds no "off" of its own (the loader
// reads it as the safest setting), so it gets its own lines, with the loader's reason; and "auto" in one file never promises
// "everything back on", because a quieter value in the other tier still applies (safer-value-wins, INSPECT 1025 F3).
export function offRefusalLines(source) {
  // T-36A-L2: the path is escaped at its source, so the library's `lines` and `error` carry no raw character either (offRefusalPrint's
  // own escape below then finds nothing to change: the escape text is printable ASCII).
  const where = source && source.path ? escapeRawControls(String(source.path)) : 'your CoalWash config';
  if (source && source.unreadable) {
    return [
      `CoalWash is switched off: ${where} could not be read (${source.reason || 'unreadable'}), so CoalWash uses its safest setting, "off", until that file is fixed.`,
      'Nothing was changed.',
      'To allow runs again, fix that file or remove it.',
      '/coalwash:stats still works.',
    ];
  }
  if (source && source.rejected) {
    // T-31A-P1: the file holds a value CoalWash does not recognize, read as "off"; never claim it holds "off".
    const shown = rejectedNotice({ key: 'coalwashMode', tier: source.tier, path: where, value: source.value, reads: 'off' });
    return [
      `CoalWash is switched off: ${shown.replace(/^REJECTED: /, '')}.`,
      'Nothing was changed.',
      'To allow runs again, set coalwashMode in that file to "manual" (runs by hand only) or "auto" (runs by hand and ambient nudges); a quieter value in your other CoalWash config file still applies.',
      '/coalwash:stats still works.',
    ];
  }
  return [
    `CoalWash is switched off: coalwashMode is "off", from ${where}.`,
    'Nothing was changed.',
    'To allow runs again, set coalwashMode in that file to "manual" (runs by hand only) or "auto" (runs by hand and ambient nudges); a quieter value in your other CoalWash config file still applies.',
    '/coalwash:stats still works.',
  ];
}

// The CLI shape: one `[CoalWash] ` line per sentence, each escaped (the path is read from disk, so a control character in it
// is printed escaped, never raw: security.md, log injection). The CLI sets exit code 1, as for a deferred run.
export function offRefusalPrint(res) {
  return (res.lines || [res.error]).map((l) => `[CoalWash] ${escapeRawControls(String(l))}`).join('\n');
}

// null when CoalWash may write here; else the library-shape refusal `{ ok: false, off: true, source, lines, error }`.
// `cwd` is the project the entry acts on (its project root is found from there, as the loader does for every reader).
export function offRefusal({ cwd = process.cwd(), home = os.homedir(), platform } = {}) {
  const rep = loadMergedConfigReport({ cwd, home, platform });
  if (clampedRead(rep.cfg, 'coalwashMode') !== 'off') return null;
  const lines = offRefusalLines(rep.modeSource);
  return { ok: false, off: true, source: rep.modeSource, lines, error: lines.join('\n') };
}
