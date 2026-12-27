---
description: CoalWash self-update — check for a newer version and offer to apply it, or set how updates are handled.
---

Kind-1 self-update — the **agent** verifies (online), the **hook** only schedules (it never networks). With no network, or no answer from step 1, say so and name the update of step 2 for later (the command, or on a file-copy install the copy), without asking for it now; step 3 needs no network. Never assume git, a network or a version.

1. **Check.** Read the newest published version from the repository's GitHub releases page or API. If only git is at hand, change to your home folder first (in cmd with `cd /d "%USERPROFILE%"`) and, only if that worked, run `git --git-dir=/dev/null ls-remote --refs --tags --sort=-v:refname https://github.com/TheColliery/CoalWash.git` there, in the same shell call; in PowerShell or cmd on Windows, run the same line with `--git-dir=NUL` instead. Never run it from the folder of the project you are working in; where that is your home folder, do not ask git: step 1 has no answer.
   Compare the newest `vX.Y.Z` with the `version` in the installed plugin's own `.claude-plugin/plugin.json` (the plugin's folder, never the project's).
2. **Offer (consent-gated — the only token spend).** Newer available → OFFER `claude plugin update coalwash@coalwash` (then restart); on a file-copy install, offer to re-copy the updated files instead. Already current → say so in one line.
3. **Cadence.** To change how updates are handled, set `updateMode` (`ask` | `auto` | `remind` | `off`) and `updateCheckDays` — global `~/.claude/.coalwash.json`, overridable per project (`updateMode` is one of the safety keys, so a project may only quieten it, never escalate past a deliberate or unreadable global). `auto` lets this check run when due without re-asking; `off` silences it entirely.

Security note: CoalWash mutates memory — fidelity/safety fixes matter more than cosmetics here; still, this never auto-applies. It offers, the user runs the update.
