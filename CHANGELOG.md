# Changelog

## 1.5.1
Estimates for long tasks were several times too short: on replays of real tasks of 10 to 30 minutes, 13 of 15 estimates were under half the real time left. The cause: a few fast steps of reading and editing set the pace for the builds and test runs after them.
- **Builds and test runs are timed on their own.** Steps are sorted by title into builds, test runs (tests, simulator, verify, lint…) and other work, and each kind is estimated from finished steps of that kind, in this task and in the same project's past. Build and test times from other projects are never used.
- **"At least" when part of the answer is unknown.** With build or test steps ahead that have never been timed in this project, the time left is shown as a minimum ("14m+ · at least · no timing yet for test steps"), and such a step waits 30 minutes before **No updates**.
- **Past speed is total time over total work**, not the median step: the rare long step is what makes a task long.
- **`start_task` takes `project`** (a repo or app name) for apps that don't run in a project folder, such as Claude Desktop, so their history is kept per project too.
- **Every estimate has a range** from the first step ("likely 3m–15m", rounded), sized from replays of real tasks until 8 of your own are scored. Estimates are scored per estimator version, so `stats` and the range start fresh with this release.
- A reply whose next step is a build or test adds a one-line tip to run it through `task-eta-mcp run` (the line was removed from the always-sent instructions, so requests are slightly smaller).
- An estimate resting on the AI's own up-front guess is labelled *initial guess*. Saved tasks record the task-eta version.
- `npm run replay -- <tasks folder>` replays saved tasks through the estimator and scores it (for contributors).
- Trade-off: short tasks in a project with little history are now more often estimated too long at the start, and corrected as steps finish.

## 1.5.0
The estimate no longer counts down past zero into "+37s over". A redesign of how time left is worked out:
- **No number without evidence.** A few seconds of quick steps no longer predict a heavier step after them (two 2-second checks said a release build would take 12 seconds). Until there are about 45 seconds of real work, past runs, or a command being measured, the card says *Measuring…*, and `get_progress` says "measuring, no estimate yet".
- **Slow steps push the finish time out.** Past its expected length, a step's time left stays positive and grows with how long it has run (25% of the time so far), meeting the countdown smoothly. The card says *taking longer than expected* instead of "over the estimate", and "Finish at" moves later. The dashboard and the in-chat card recompute it every second the same way the server does.
- **Commands measured live.** `task-eta-mcp run -- <command>` runs a build or test with its output and exit code unchanged, reads its progress from its output (`[412/800]`, `51%`, trusted only once it moves forward), and shows it on the task's card with its own bar. Finished runs teach how long that command usually takes.
- **Claude Code hooks time every shell command**, so the next run of the same build or test in that project has a known length, even when the step around it has a new name. `hooks-install --live` (opt-in) also runs builds and tests through `run` automatically. task-eta never approves commands: Claude Code checks the changed command against your permission rules as usual.
- **Similar step names share history** ("Release build: with CocoaPods" and "Release build: after CocoaPods removal").
- **Calibrated ranges.** With 8 or more finished tasks, the "likely" range comes from how far off past estimates really were at that point of a task.
- A task with a command running is never shown as **No updates**.
- CI actions updated to v5 (Node 24 runners).

## 1.4.4
- Releases publish themselves: publishing a GitHub release runs the tests, publishes to npm through npm trusted publishing (no token, with a provenance badge), waits until npm serves the version, then updates the MCP Registry listing. The MCP publisher tool is pinned and its checksum verified.
- CI runs with read-only permissions. Added `glama.json` (Glama maintainers) and the Glama score badge in the README.

## 1.4.3
- Listed in the official MCP Registry as `io.github.jatinverma007/task-eta-mcp` (`server.json`, and `mcpName` in package.json). A test checks that the versions in package.json, server.json and the code agree.
- README: a new screenshot (parallel steps and a Claude Code hooks task), and the uninstall steps now cover the hooks and the global install.

## 1.4.2
- **Parallel steps (subagents).** `complete_step` takes `start: [step numbers]` for steps that begin now. The card shows "N steps running at once" with a timer on each, the estimate waits for the slowest running step instead of adding them all up, and **No updates** appears only after 30 minutes of silence, since subagents often report nothing for a long time. Costs about 60 more tokens of tool definitions than 1.4.1 (≈740).
- **Learning from honest step times.** A step with a start time is timed from that start. Steps ticked off in a quick burst after a long wait (parallel work, or a list completed at the end of a turn) are learned together as a rate per unit of work, not as "18 minutes for the first, 0s for the rest".
- **Claude Code hooks:** a task marked *in progress* starts its step, so step times are exact and subagents working at once show as running together.
- **Older dashboard servers.** Every dashboard response names its task-eta version. A newer task-eta asks an older one (1.4.2 or later) to hand over the dashboard port, and the page shows a note with the fix when an older version is still answering.
- `npm publish` now builds and runs the tests first (`prepublishOnly`). `--help` lists the environment variables. README: the 30-minute **No updates** cases, and an accurate list of the hooks.

## 1.4.1
- **Claude Code hooks now see Claude's task list on newer models.** Claude Code leaves its task tools out by default on newer models, so in 1.4.0 the hooks often had nothing to follow. `task-eta-mcp hooks-install` turns them on (`CLAUDE_CODE_ENABLE_TODO_TOOLS=1`), adds a one-line reminder at session start asking Claude to keep a task list for multi-step work, and installs the hooks into `~/.claude/settings.json` (or `--project`), keeping other settings and saving a `.bak`. `hooks-uninstall` removes them.
- Hooks: a task Claude deletes is shown as skipped, so it no longer keeps the task open.
- Dashboard: a long task title no longer widens the page (it pushed **Mark done** and **Stop** off-screen on every card). Skipped steps no longer count toward the total ("2 of 4 · 1 skipped"), the same on cards, rows and the status line. A range whose early end has passed reads "up to 29s" instead of "likely 0s–29s". Over the estimate, "Finish at" becomes "Was due". A missing task's page no longer shows a "Running" heading. Claude desktop's agent mode is labelled "Claude".
- Node.js 22 or newer (Node 20 is end-of-life). CI tests Node 22, 24 and 26; the Docker image uses Node 24.

## 1.4.0
- **Claude Code hooks: progress without tool calls.** `task-eta-mcp hook` reads Claude Code's own task list (`TaskCreated`, `TaskCompleted`, or `TodoWrite` on older versions) and turns it into a task-eta task, finished when Claude stops with every step done or when the session ends. No tokens, and nothing for the AI to remember. `task-eta-mcp hooks-config` prints the settings to add.
- **Accuracy log.** Every estimate is saved while a task runs and scored when it finishes (`~/.task-eta/tasks/.accuracy.json`). `task-eta-mcp stats` shows how far off estimates were at the start, a third of the way, two thirds, and near the end.
- Tasks from different hook sessions are never shown as replacing each other.

## 1.3.0
- **Learns from past runs, per project.** Finished step times are kept locally (`~/.task-eta/tasks/.history.json`, last 300 per project). New tasks start with an estimate based on how fast work usually goes in that project ("from past runs"), and steps seen at least twice before use their usual time. The current run takes over as steps finish.
- **About 90% fewer tokens.** Replies to the model are one short line (≈26 tokens per step instead of ≈290); the full task snapshot moves to `_meta` for the in-chat card. Tool descriptions and instructions are half the size (≈680 tokens instead of ≈1,350). The AI is no longer asked to repeat the status line.
- `structuredContent` is no longer returned; UIs read `_meta["task-eta/snapshot"]`.

## 1.2.3
- **Security:** remote mode (`--http`) never lists all tasks or allows clearing them. Behind a tunnel that makes requests look local, 1.2.2 could list every task to anyone with the tunnel address.
- Dashboard: **Mark done** and **Stop** on running cards, to close tasks the AI left open. Closing or clearing is picked up by the AI's own server, so a stale copy can't bring a task back.
- Tasks the AI abandoned by starting over are shown as **Interrupted (replaced by a newer task)**: no progress for 10 minutes, and the same app has started a newer task.
- The AI is told to update the same task when its plan changes, rather than start a second one.
- README: corrected install steps (Cursor, VS Code, Claude Desktop, ChatGPT), honest note on in-chat cards, troubleshooting, privacy and cost, uninstall. Neutral sample screenshot.

## 1.2.2
- Remote mode behind a tunnel: `--public-url` now also tells the server to accept requests for that address, so cloudflared or ngrok work without rewriting the Host header.
- README: one-line install section, `@latest` in every install command, corrected tunnel steps, Codex remote setup.

## 1.2.1
- Repository, homepage and issue links on npm. No code changes.

## 1.2.0
- Calls without `task_id` are refused when more than one task is running, listing the running tasks. Fixes steps being ticked on the wrong task when one server serves several chats (Claude Desktop). Remote mode always requires `task_id`.
- `get_progress` with no id lists running tasks, so a new model can pick up the right one.
- Starting the same plan again within 10 minutes continues the existing task instead of creating a duplicate.
- **No updates** state when the AI goes quiet far longer than the step should take; **Interrupted** after 2 hours idle or when the app that owns the task closes. Neither overwrites the task, so it can still be continued by id.
- Tasks with every step done are shown as done after 2 minutes if `finish_task` was never called.
- A likely range ("likely 3m–12m") when step times vary a lot.
- Blank steps are rejected.
- The in-chat card checks quiet tasks every 30 s instead of every 4 s.

## 1.1.0
- Step sizes: steps can be `{ "title": "...", "size": "small" | "medium" | "large" }`. A large step counts as 4 small ones, so slow steps like builds and test runs no longer make the estimate too low.
- The progress bar and tab icon fill by work done, not step count.
- Size tags on steps in the dashboard and in-chat card.
- Plain-text steps still work and count as medium.

## 1.0.1
- New dashboard layout: running tasks on top as live cards, finished tasks as compact rows you can expand.
- Time taken for each step, and a live "so far" timer on the current step.
- Shows which app started a task (Claude, Claude Code, Codex…) and when.
- Progress bar counts only finished steps; skipped steps show as a faint segment.
- Stopping a task marks untouched steps "not reached" instead of "skipped".
- "all steps done" instead of "running 0s over estimate" before finish_task is called.
- `task-eta-mcp dashboard` runs the dashboard on its own.
- "Clear finished" button; progress ring in the browser tab icon.
- Step status uses icons as well as colour; screen readers hear step changes.

## 1.0.0
- First release.
