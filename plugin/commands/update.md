---
description: Answers any question about whether CoalWash is current, up to date or the newest version, checks for a newer one and offers it, or sets how updates are handled.
---

Kind-1 self-update — the **agent** verifies (online), the **hook** only schedules (it never networks). With no network, or no answer from step 1, say so and name the update of step 2 for later (the command, or on a file-copy install the copy), without asking for it now; step 3 needs no network. Never assume a network or a version.

1. **Check.** Read the newest published version at `https://api.github.com/repos/TheColliery/CoalWash/releases/latest` (its `tag_name`), with your web-fetch tool, or with `curl` where you have none. Run no `git` for this check, from any folder. If that address gives no answer, step 1 has no answer.
   Compare the newest `vX.Y.Z` with the `version` in the installed plugin's own `.claude-plugin/plugin.json` (the plugin's folder, never the project's).
2. **Offer (consent-gated — the only token spend).** Newer available → OFFER `claude plugin update coalwash@coalwash` (then restart); on a file-copy install, offer to re-copy the updated files instead. Already current → say so in one line.
3. **Cadence.** To change how updates are handled, set `updateMode` (`ask` | `auto` | `remind` | `off`) and `updateCheckDays` — global `~/.claude/.coalwash.json`, overridable per project (`updateMode` is one of the safety keys, so a project may only quieten it, never escalate past a deliberate or unreadable global). `auto` lets this check run when due without re-asking; `off` silences it entirely.

Security note: CoalWash mutates memory — fidelity/safety fixes matter more than cosmetics here; still, this never auto-applies. It offers, the user runs the update.
