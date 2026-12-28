// ask.mjs — program-side FIXED ask/directive templates (beta.12 item 3): the
// CODE builds the exact text; the agent renders whatever question-tool call
// the template specifies and fills NO prose of its own. Two things this
// closes:
//   (1) RESIDENT-ASK CONTAMINATION (MEMORY.md, a live incident): an
//       agent-COMPOSED ask once quoted the store's OWN design backlog as its
//       rationale — a closed loop (the loaded memory advising on washing
//       itself). A fixed template built from numbers alone can never do that.
//   (2) ANSWER-FIRST ordering (beta.11 queue item 0, "ไม่ว่าจะกดตัวเลือกไหน
//       กลับไปตอบ prompt ด้วย" — fixes the สวัสดี-flow hole where an ask fired
//       at session start and the user's actual message went unanswered):
//       every ask/directive embeds a fixed REMINDER clause so the tool
//       result (the freshest context item once the ask resolves) carries the
//       agent back to the turn's real prompt even if sequencing breaks. The
//       hook has no access to the prompt TEXT (neither SessionStart's nor
//       Stop's stdin carries one) — the clause instructs the agent to recall
//       its OWN context, never a literal string substitution.
//
// Every builder returns a single string — the Stop hook's `reason` field
// (the `{decision:'block', reason}` channel) or SessionStart's plain
// context-injection line. This module only moves STRING-BUILDING out of the
// hook into tested, reusable, agent-composition-free code.

import { fileURLToPath } from 'node:url';
import { escapeRawControls } from './receipt.mjs';

export const ANSWER_FIRST_REMINDER =
  "Answer the user's ORIGINAL message for this turn FIRST if you have not already — this ask/directive rides at the END of your response, never before it. Once it resolves, return to (or continue) answering that original message; never treat this as the whole turn.";

// 0o true-bill clause — the accumulated sub-spawn parcel bill, rendered ONLY
// when spawns actually happened this session (zero/absent = the clause is
// ABSENT, no "0 spawns" noise — the NOISE RULE's surfacing half: the spawn
// meter itself never speaks; its figure rides as ONE clause on the voices
// that already exist). `spawns` = { subSpawns, subParcelTokens } read off
// the project state entry.
function spawnBillLine(spawns) {
  const n = Number(spawns && spawns.subSpawns);
  if (!Number.isFinite(n) || n <= 0) return '';
  const tok = Number(spawns && spawns.subParcelTokens);
  const cost = Number.isFinite(tok) && tok > 0 ? ` ≈ ${Math.round(tok)} tok of parcel (~est)` : '';
  return ` This memory also rode ${Math.round(n)} sub spawn(s)${cost} this session.`;
}

// The one ask: the store is over the capacity line. It opens the paid Full pass or nothing; it promises no wash.
const ESTATE_SENTENCE = "The Full run will also read this project's archived transcript sessions; their path and size are shown before it starts.";
export function wizardEscalation(opts) {
  return `${wizardEscalationText(opts)} ${ESTATE_SENTENCE}`;
}
// T-35A-L1 (b) (order 1058): under a merged localOnly true the Stop hook decides its own offer. The Full tier spawns a sub that
// reads memory content, which localOnly forbids, so both routes that would offer it (the escalation ask and the
// capacity-unmeasured consent) speak this user-facing line instead (a systemMessage): no question, no wizard, nothing for the
// model to act on. The hook decides from the MERGED config, so a project config cannot lift a global localOnly true.
export function localOnlyDecided(cap) {
  const wall = cap === 'index-chars' ? "the platform's cap of 25,000 characters for its memory index" : cap === 'index-lines' ? "the platform's cap of 200 lines for its memory index" : "the machine's working-capacity ceiling";
  return `[CoalWash] localOnly is on: this store is over ${wall}, and the Full tier, whose sub-agent reads memory content, is not offered. What was measured is its size only. It can be offered once localOnly is false or absent in both the global and this project's config. This line is said once per crossing.`;
}

// Which wall was met: one of the platform's two caps on the memory index, or the machine's working-capacity ceiling.
function wallMet(cap, tok, provenance) {
  if (cap === 'index-chars') return `the memory index of this store is at or over the platform's cap of 25,000 characters`;
  if (cap === 'index-lines') return `the memory index of this store is at or over the platform's cap of 200 lines`;
  return `this store exceeds the machine's working-capacity ceiling (~${tok} tok${provenance})`;
}

function wizardEscalationText(opts) {
  const { spawns, hardCeilingTokens, capacitySource } = opts || {};
  const spawnBill = spawnBillLine(spawns); // 0o: absent when zero spawns
  const cap = Number.isFinite(hardCeilingTokens) ? hardCeilingTokens : '?';
  const capProv = capacitySource === 'conservative-default'
    ? ', a CONSERVATIVE DEFAULT — this platform exposes no context-window figure, so the ceiling is the smallest supported window minus the auto-compact reserve'
    : (typeof capacitySource === 'string' && capacitySource ? `, discovered from ${capacitySource}` : '');
  const met = wallMet((opts || {}).cap, cap, capProv);
  return `[CoalWash] memory gauge: FULL (capacity) — ${met}. Its size is what was measured; nothing has judged what in it could go, and nothing has been changed. A wash is the user's own choice.${spawnBill} Offer the user via your question tool, exactly two options: ทำ (open the /coalwash wizard now, "Fat + reorganize muscle" tier, the paid Full pass) / later (dismiss; this ask returns at most once per session, never on a timer). If the user picks ทำ: run the wizard per the coalwash skill. This crossing is marked consumed the moment this ask fires. ${ANSWER_FIRST_REMINDER}`;
}

const PLAIN_SHELL_ARG = /^[\p{L}\p{M}\p{N} _.,@+=:~\/\\-]+$/u;
export function plainShellArg(s) {
  return PLAIN_SHELL_ARG.test(s) && !s.endsWith('\\');
}

export function seatbeltAdvisory(opts) {
  const { file, classes, snapshotPath, oversize } = opts || {};
  const plainArg = plainShellArg;
  // A name that begins with - would be read as a flag, so it is never a plain name.
  const plainName = (s) => plainArg(s) && !s.startsWith('-');
  const f = typeof file === 'string' && file ? file : '(unknown file)';
  const snap = typeof snapshotPath === 'string' && snapshotPath ? snapshotPath : '';
  const snapName = snap ? snap.split(/[\\/]/).pop() : '';
  // The installed cli.mjs, by absolute path, so the printed command never runs a copy beside the repository being read. The
  // the CLI writes the --out file itself, after the bytes verify, so no shell redirect is printed and a failed restore cannot empty
  // a file it names.
  const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  // Printed values are escaped where they are printed. A ready-made command only ever holds plain values, so it needs no escape.
  const shownFile = escapeRawControls(f);
  const shownSnap = escapeRawControls(snap);
  const readyMade = plainArg(CLI) && plainName(snapName) && plainArg(f);
  // The CLI creates the --out file only after it has verified the bytes, and refuses a name already taken, so the printed line
  // never takes a shell redirect. A failed restore writes nothing, which is why the next step waits on success.
  const restoreCmd = readyMade
    ? ` (or \`node "${CLI}" writeguard-restore "${snapName}" --out "${shownFile}.restored"\`, then, only if it succeeded, replace the file with it)`
    : (plainArg(CLI)
      ? ` (no ready-made command, because a shell would read part of this file's path or the snapshot name: write the snapshot file name above to a one-line file with your own file tool, then \`node "${CLI}" writeguard-restore --from <that file> --out <a new file>\` writes the original to that new file, verified first)`
      : ' (no ready-made command, because a shell would read part of this file\'s path or the snapshot name: the write-guard CLI is cli.mjs beside the plugin\'s scripts/lib, write the snapshot file name above to a one-line file with your own file tool, then run writeguard-restore --from <that file> --out <a new file> from the cli.mjs beside the plugin scripts/lib folder; it writes the original to that new file, verified first)');
  const recover = snap ? ` A byte-exact pre-edit snapshot is at ${shownSnap} — restore it${restoreCmd} if the drop was a slip; never re-type the lost content, restore the real bytes.` : '';
  if (oversize) {
    return `[CoalWash] write-guard (FYI, not an error, not a block): ${shownFile} is a class-B governance/memory file over the diff-size cap — a pre-edit snapshot was taken but the fidelity diff was skipped (file oversize).${recover}`;
  }
  const list = Array.isArray(classes) && classes.length ? classes.join(', ') : 'structured tokens';
  return `[CoalWash] write-guard (FYI, not an error, not a block): after this edit, ${shownFile} no longer contains some ${list} it had at the start of the session — a deliberate cut is fine, this only flags it in case it was a slip.${recover}`;
}

// The FULL(externalize) advisory — pure information, never an ask (a wash
// cannot help ~all-muscle over capacity; the growable-full invariant forbids
// steering the user into washing legitimate muscle). REACHABILITY, CWK-081:
// the conductor routes here only after a Full-tier pass REMOVED something this
// episode; before one, the same crossing goes to wizardEscalation's
// 'capacity-unmeasured' cause instead.
//
// WHAT THAT ENTITLES THIS TEMPLATE TO SAY — INSPECT round-2 F1, and the first
// version of this paragraph claimed more than the fact carries. It read: "This
// template may therefore SAY a Full pass adjudicated the content — at every site
// that can reach it, one did." The eligibility fact is per-TRANSACTION, not
// per-STORE: applyPlan is handed a PLAN, so a wizard-cut plan that rewrites ONE
// file of three and removes one line stamps the record while the other two are
// judged by nothing (cell C1, measured on both engines). So the template says a
// pass RAN and REMOVED under the gate, and disclaims the rest outright.
// NARROWING THE SENTENCE IS THE FIX, not widening the predicate: coverage is a
// property of the PASS, applyPlan has no input that carries it, and inventing an
// adjudication receipt to carry it is a bigger unit with a wider blast. The
// direction settles it — under-claiming costs a user one re-run they did not
// need; over-claiming on a surface that steers real content costs the content.
// Fixed-template for the
// same program-side-text reason as the asks above. #21 EXTERNALIZE-TEMPLATE:
// externalize is pure INFORMATION (a wash cannot shrink muscle), so CoalWash
// never auto-moves it — the template names the hand-move steps (cluster ->
// destination -> pointer) and the USER/agent relocates by hand. Precedent = the
// CoalPortal record (memory -> a durable file, a pointer left behind).
//
// THE AIRBAG CLAIM IS CONDITIONED, AND THIS PARAGRAPH USED TO CARRY IT
// UNCONDITIONALLY (CWK-082 L3). It read: "the write-path AIRBAG (0p) snapshots
// that hand-move" — true for Edit/Write/MultiEdit, FALSE for a shell-mediated
// one. Two independent gates exclude Bash (hooks.json's PreToolUse matcher and
// the conductor's own WRITE_TOOLS belt), and INSPECT §3b measured the
// consequence through the real hook: Write/Edit/MultiEdit produce 3 snapshot
// files each, Bash produces 0 and the writeguard/ dir is never created.
// So the template now STATES the condition and STEERS — an honest limit is
// worth more when it is actionable, and the covered channel is one the agent
// can simply choose. NOT closed by extending the airbag to Bash, and the reason
// is COST rather than parsing (INSPECT F-B2: this paragraph led with the parser
// argument, which is answerable — an airbag on Bash could snapshot the whole
// guarded set unconditionally and parse nothing, and would still pay the cost).
// A PreToolUse(Bash) matcher puts one conductor PROCESS SPAWN on EVERY shell
// call: a median of 82-89 ms across two independent instruments (n=25 each),
// with an Edit-payload control proving the floor is the spawn. The SPAN is
// quoted deliberately — a single rounded figure here would be a number neither
// instrument produced, attached to an n that makes it read as a measurement.
// Phoenix #3, the hottest path in a session, for a narrow case.
// SAID ONCE: the figures, the control and the instrument live where the
// mechanism lives — the conductor's touchedPath note — and are deliberately not
// restated here, so one of the two cannot go stale against the other.
// writeguard.mjs's own header carries the channel limit for a reader who
// arrives at the net rather than at the template.
// CWK-082 findings-back F3 — a residue rendered by BASENAME cannot tell two
// files apart, and the collision is not exotic: this room's own CLAUDE.md
// @imports MEMORY.md while the CC store carries its own memory/MEMORY.md, so
// CoalWash dogfooding itself printed "MEMORY.md ~41373 tok · MEMORY.md ~20798
// tok" and named NEITHER — on the one surface whose whole job is telling a
// hand which file to move.
//
// Render the SHORTEST path suffix that is unique WITHIN THE SET BEING SHOWN:
// one segment wherever nothing collides (the common case, unchanged output),
// more only where a hand needs it. The set is the shown slice, never the whole
// store — the reader disambiguates against what is printed in front of them.
//
// RESIDUE, named not closed: two entries with the IDENTICAL full path fall
// through to the full path for both, and a genuinely deep unique suffix
// renders long. No truncation is added — an elided label re-introduces exactly
// the ambiguity this fixes, which is worse than a long one.
function shortestUniqueLabels(paths) {
  const parts = paths.map((p) => String(p).split(/[\\/]/).filter(Boolean));
  return parts.map((seg, i) => {
    for (let take = 1; take <= seg.length; take++) {
      const label = seg.slice(seg.length - take).join('/');
      if (!parts.some((o, j) => j !== i && o.slice(Math.max(0, o.length - take)).join('/') === label)) return label;
    }
    return seg.join('/');
  });
}
export function externalizeAdvisory(opts) {
  const { hardCeilingTokens, capacitySource, residue, judgedFiles } = opts || {};
  const cap = Number.isFinite(hardCeilingTokens) ? hardCeilingTokens : '?';
  // CWK-082 L2 — the ACCOUNTING half. Prohibition #31 stands and is untouched:
  // this template still never moves anything, and still names no destination
  // that would dodge the gauge. What it adds is what nothing said before — WHERE
  // the weight actually is, and the bound this gauge cannot see past. Rendered
  // ONLY when a residue was cached: an absent list omits the section rather than
  // fabricating one.
  const weight = Array.isArray(residue)
    ? residue.filter((e) => e && typeof e.path === 'string' && Number.isFinite(Number(e.tokensEst)))
    : [];
  // CWK-081 (b): the advisory used to say only what it CANNOT vouch for. It now
  // also names what it CAN — the files the pass actually removed content from —
  // so an un-covered file is visibly outside the claim rather than silently
  // inside it. Rendered ONLY when a scope was recorded; an absent list omits the
  // section rather than implying the pass covered everything.
  const judged = Array.isArray(judgedFiles)
    ? judgedFiles.filter((f) => typeof f === 'string' && f)
    : [];
  // Hoisted out of the template literal on purpose: an interpolation carrying
  // a call (let alone a nested literal) is what broke the config-key gate's own
  // locator once already.
  const judgedRendered = shortestUniqueLabels(judged.slice(0, 5)).join(' · ');
  const judgedLine = judged.length
    ? ` THAT PASS TOUCHED, exactly: ${judgedRendered}${judged.length > 5 ? ` (and ${judged.length - 5} more)` : ''} — anything not in that list it did not read.`
    : '';
  const weightLabels = shortestUniqueLabels(weight.map((e) => e.path));
  const weightRendered = weight.map((e, i) => `${weightLabels[i]} ~${Math.round(Number(e.tokensEst))} tok`).join(' · ');
  const weightLine = weight.length
    ? ` WHERE THE WEIGHT IS (the always-loaded entries a hand-move would have to come out of, largest first): ${weightRendered}.`
    : '';
  // CWK-081 (2): the old headline asserted "~no reclaimable fat (muscle, not
  // bloat)". The instrument behind that sentence is the MECHANICAL estimator,
  // which proves exact duplicates and excess spacing and nothing else — a lower
  // bound. "Muscle" was a claim it never measured. It now says what WAS
  // measured on BOTH halves: the mechanical bound, and — per the eligibility
  // check above — that a Full-tier pass ran and removed something this episode.
  // It stops there. It does not say that pass judged the rest, because nothing
  // this line can read knows how much of the store it covered (round-2 F1).
  // CWK-081 (1)/adapter: the ceiling's PROVENANCE rides the line too — a
  // conservative default and a discovered window are different claims, and a
  // reader deciding whether to move real content deserves to know which.
  const capProv = capacitySource === 'conservative-default'
    ? ', a CONSERVATIVE DEFAULT — this platform exposes no context-window figure, so the ceiling is the smallest supported window minus the auto-compact reserve, not a discovered one'
    : (typeof capacitySource === 'string' && capacitySource ? `, discovered from ${capacitySource}` : ', a rough placeholder');
  const met = wallMet((opts || {}).cap, cap, capProv);
  return `[CoalWash] memory gauge: FULL (externalize) — ${met}. WHAT THIS EPISODE ESTABLISHED, and nothing beyond it: a Full-tier (semantic) pass ran and REMOVED content under the fidelity gate, which refuses any drop it lists that the plan did not name. That is no verdict that the rest is muscle, and this record cannot see how much of the store that pass covered, so it establishes NOTHING about files the pass never touched.${judgedLine} SURFACE this line to the user verbatim, mentioned only AFTER you've answered their actual message, never before it. A wash cannot shrink muscle — the only move is to EXTERNALIZE (relocate muscle OUT of the always-loaded set). CoalWash NEVER auto-moves it (externalize is pure information). MAKE THE MOVE WITH THE FILE-EDIT TOOLS (Edit/Write/MultiEdit): the write-path airbag snapshots a hand-move made through those, and only those. A move made through the SHELL instead (mv, sed, a heredoc, a script) is NOT covered — no snapshot is taken and there is no undo net if the rewrite loses content. The template: (1) CLUSTER the muscle by topic (largest cohesive block first); (2) pick a DESTINATION per cluster — a project doc / blueprint / design file that loads on demand, not every session; (3) MOVE it there by hand, leaving a one-line POINTER behind in the always-loaded file (title + where it went) so recall still reaches it. Precedent: the CoalPortal record moved from memory to a durable file with a pointer left behind.${weightLine} ACCOUNTING, so the number stays honest either way: a file moved WITHIN the store still counts here — it left the always-loaded set, not the store — while a file moved OUT of the store leaves this gauge's sight entirely and no line anywhere will report it; CoalWash cannot see past that boundary and does not claim to. (task #4: the old "raise fatMultiple" escape is gone with the floor-multiple wall itself — the capacity line is real, and the only honest lever against it is moving muscle out.)`;
}

// The dig-gauge ULTRA offer (ULTRA trigger #2, dig-gauge.mjs) — fired on a
// CRUSHING pre-read verdict, BEFORE the agent reads a single candidate.
// Program-built (the fixed-template discipline above), answer-first (the offer
// rides the END of the turn — the dig itself serves the user's request, so the
// offer never preempts it), REPORT-ONLY (declining proceeds with the raw dig;
// nothing is ever blocked). `verdict` = digGauge()'s output (files/totalTok/
// largestTok/tripped). The economics name the multiplicative burn (why the
// gate is pre-READ, not post-read): the pile is re-carried EVERY turn and
// re-paid on every sub-spawn's prefix, so a one-time read undercounts it.
export function digGaugeOffer(verdict) {
  const v = verdict || {};
  const n = Number(v.files) || 0;
  const total = Number(v.totalTok) || 0;
  const largest = Number(v.largestTok) || 0;
  const why = Array.isArray(v.tripped) && v.tripped.length ? v.tripped.join('+') : 'crush';
  return `[CoalWash] dig-gauge: CRUSHING (${why}) — reading these ${n} candidate(s) pulls ~${total} tok into context, RE-CARRIED every turn and re-paid on every sub spawn's prefix (the multiplicative burn a one-time read hides). ULTRA (/coalwash → "ULTRA — + estate") archives them + builds a dig-index: estate-search returns compact rows, estate-restore pulls back ONE targeted session (~${largest} tok) on demand — vs carrying the whole ~${total} tok pile. Offer the user ULTRA once; if they decline, proceed with the raw dig (never blocked). ${ANSWER_FIRST_REMINDER}`;
}
