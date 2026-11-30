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
import { loadMergedConfigReport } from './config-load.mjs';
import { clampedRead } from './config-schema.mjs';
import { escapeRawControls } from './receipt.mjs';

// The refusal, one sentence per line, for a person: what happened (and which file says so), that nothing changed, what to
// do next, and that stats still works. Technical terms verbatim.
export function offRefusalLines(source) {
  const where = source && source.path ? source.path : 'your CoalWash config';
  const lines = [`CoalWash is switched off: coalwashMode is "off", from ${where}.`];
  if (source && source.unreadable) lines.push('That file could not be read, so CoalWash uses its safest setting until the file is fixed.');
  lines.push('Nothing was changed.');
  lines.push('To allow runs by hand with no ambient nudges, set coalwashMode to "manual" in that file; set it to "auto" to turn everything back on.');
  lines.push('/coalwash:stats still works.');
  return lines;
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
