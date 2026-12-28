# CoalWash plugin

CoalWash is a memory washer for agent memory. It works on two lanes. Class-B is the memory and governance files your agent reads every session. The free pass reads and names, and changes no file. The paid Full pass, on its own consent, cleans their fat, and a fidelity gate blocks the run when a structured token it lists, such as a link, a date, a version or a frontmatter field, goes missing. It does not list every shape: see Known limits in the repository's [SECURITY.md](https://github.com/TheColliery/CoalWash/blob/main/SECURITY.md#known-limits). Class-A is the transcript estate. Old transcripts are archived byte for byte and never edited. A run that fails puts its files back by itself; where a paid run cannot, it says which and keeps the snapshot. After a finished run no command brings a whole file back: you copy it from the snapshot's folder by hand (the last three runs are kept), and what was cut stands in the recovery bin for a time (every cut for 48 hours, then the newest run of each day, then of each week, until its last day); only a later paid run or RE-TIER run removes any.

CoalWash slows how fast memory overhead grows. It does not eliminate memory cost.

The plugin ships one skill, `coalwash`, and two commands. `/coalwash:stats` reports the current band, what the free pass names and any pending ask. It is read-only. Where a paid run was cut off it says so and names `cli.mjs recover`. `/coalwash:update` checks for a newer version and offers to apply it, with your consent. A manual run starts with `/coalwash`.

## Install

```bash
claude plugin marketplace add TheColliery/CoalWash
claude plugin install coalwash@coalwash
```

## What the hooks run, and when

Four hook events run one `node` script, `hooks/coalwash-conductor.js`, started from `hooks/hooks.json`. The file sets no timeout. The script branches on the event name.

| Event | Matcher | What it does |
|---|---|---|
| SessionStart | none | Runs the gauge (`handleSessionStart`): measures the governance and memory files, works out the band and records the verdict in the state file. It prints its notices only when there are any: the config and scan-scope lines, a line for each config file it ignores, the update-due nudge, and the language line. It also removes prior sessions' airbag snapshots (`sweepWriteguard`), unless `writeGuard` is `off`. |
| Stop | none | Delivers a pending capacity ask or advisory when the turn ends (`handleStop`), as a `decision: block` that holds the turn open. It also writes the state file, recording the crossing. |
| PreToolUse | `Edit`, `Write`, `MultiEdit` | The airbag (`handleAirbag`): on the first write to a guarded file in a session, it copies the file into the project's snapshot folder before the edit lands. It never blocks. |
| PostToolUse | `Edit`, `Write`, `MultiEdit` | The seatbelt (`handleSeatbelt`): if that edit dropped a structured token, it prints one line naming the token and pointing at the snapshot. It never blocks, and a clean edit prints nothing. |
| PostToolUse | `Agent`, `Task`, `Workflow` | The spawn meter (`handleSpawnMeter`): adds one subagent spawn, with the cached footprint it carried, to a running total in the state file. It prints nothing per spawn. |

## What is fetched or sent

Nothing. The hooks make no network call and send nothing anywhere. CoalWash collects no telemetry. The files it writes stay on your disk. The project's `.claude/coalwash/` folder holds the snapshots, the journal, the recovery bins and the keep decisions. The state file under `~/.claude/projects/` holds numbers and the paths of the always-loaded files; it holds no file content.

The hook starts no child process. The engine starts one: `git ls-files`, from `apply.mjs`, which checks whether a folder holds tracked files before a write. It has a five-second limit and runs with a stripped environment and no shell.

The `/coalwash:update` check is the agent's own procedure, not the hook's. The hook's SessionStart may print a nudge that a check is due; the check reads this repository's newest published release on GitHub, and offers the update. It applies nothing by itself. `commands/update.md` lists the steps.

Memory content is read only by your own session's model, the same as any memory file your agent loads. Setting `localOnly: true` makes the agent run the free pass alone, which changes no file, so no subagent sees memory content. RE-TIER (choice 4), which you choose yourself, still runs: no subagent reads memory content for it, and it moves lines and files of the memory store. The agent honors that setting; no code blocks a tool call. In code, a project config cannot weaken a global `true`, and the Stop hook does not offer the Full tier under it. The full policy is in the repository's [PRIVACY.md](https://github.com/TheColliery/CoalWash/blob/main/PRIVACY.md).

## Example uses

1. **A free report.** Type `/coalwash` and choose the first option, report only. It names repeats, runs of blank lines, index entries whose file is gone, and file sizes, and changes nothing. To have something cut, choose the second option, the paid pass.
2. **The Full wizard.** Type `/coalwash` and choose fat plus muscle reorganisation. A zero-context reviewer judges the content. The wizard states its estimated time and token cost as a process notice, and then you start or cancel the run.
3. **Find and restore an archived transcript.** From your project's folder, `node "<plugin>/scripts/lib/cli.mjs" estate-search <query>` searches the archive's index without unpacking anything. `node "<plugin>/scripts/lib/cli.mjs" estate-restore <sessionId>` writes the transcript back byte for byte into a scratch folder, never into the live tree. `node "<plugin>/scripts/lib/cli.mjs" estate-evidence --flags [FILE]` checks a flagged note against this project's archived transcripts during a Full run; it reads only, and a shown line is a pointer to verify.
4. **Check a project.** Run `/coalwash:stats`. It shows the band, what the free pass names, and the count of kept and cut items.

Every cut lands in a recovery bin. To pull one item back by its id, write the id from the listing into a one-line file with your own file tool, then run `node "<plugin>/scripts/lib/cli.mjs" restore --from [FILE] --to-temp` from your project's folder. The command looks in that project's bins, writes the item to a new file in a new folder under your temp folder, and prints that file's path. The system may clear a temp folder, so move the file if you want to keep it.

## Report a problem

Open an issue at <https://github.com/TheColliery/CoalWash/issues>. For a security problem, use GitHub's private vulnerability reporting, linked from the repository's [SECURITY.md](https://github.com/TheColliery/CoalWash/blob/main/SECURITY.md), not a public issue.

## Licence

CoalWash is licensed under Apache-2.0.
