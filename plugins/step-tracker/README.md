# step-tracker

A Claude Code mod that shows, live, the steps Claude is working through, which one is active, and what it is doing right now.

It draws a **Steps** panel directly above the prompt input (collapsible with the `[-]` mark) and a one-line summary on the status line. `/steps pane` shows the same tracker as a pane instead (a sidebar in the fullscreen terminal). The mod registers two tools of its own, `plan` and `step`, and asks Claude to record multi-step work with them in three places, so it works on every build: a short system-prompt section, a reminder attached beside every prompt you send (Claude reads it, you never see it), and one more reminder after a job's second tool call when no plan was recorded yet. When Claude's built-in task tools (`TaskCreate`, `TaskUpdate`, `TodoWrite`) are present and used, those are mirrored into the list as well. Tool calls and running subagents appear under **Now** as they happen. Every prompt is a new job, labelled with a one-line excerpt of its prompt; when the row cannot show all of it, a **[more]** button shows the whole prompt and **[less]** folds it back. A new prompt heads the panel at once with an empty list. The ◀ ▶ arrows at the top right of the panel page back through earlier jobs (prompt and steps, with a `Job 2/5` counter) and forward again to the live one; a new prompt returns the panel to the live job. `/steps history` opens every earlier job at once in a pane. When the move is yours, the panel says so: once Claude's turn ends (answered, interrupted or stopped on an error), or while it waits on your answer to a question or a plan, the frame turns yellow (green when every step is done), the header adds **· your turn**, the open step shows ⏸ and *waiting for you*, and **Now** reads e.g. `your turn · Claude has stopped, 2 steps left open`; the status line ends in `· your turn`. A yellow panel always says what you have to do and why. Once Claude has answered, a small fast model (Haiku) reads the end of the answer and writes two lines under **Now**: `→ Pick Postgres or SQLite for the store` and `why: The schema step cannot start until the database is chosen`; the open step repeats the first (`waiting for you: Pick Postgres or SQLite…`) and so does the end of the status line. While Claude waits on a question it put to you, the lines are the question itself and its choices (`→ Answer: Which database should the store use?`, `why: Claude is paused until you pick: Postgres / SQLite`), or `→ Approve or reject Claude's plan`. After an interrupted or failed turn they say how to go on, and when an answer asks nothing but steps are still open they say so. Nothing appears when every step is done and the answer asks nothing of you. This costs one small Haiku request per answered turn.

The mod also keeps Claude from leaving the list stale: starting a step marks the one started before it done; while a plan has open steps and none in progress, Claude's tool calls are refused until it marks the step the work belongs to; and when Claude ends a turn with steps still open, it is sent back once to mark the finished ones done (steps waiting on you stay open). A turn that ends while background work is still running (a shell command or subagent Claude started in the background, whose result will wake it) is not your turn: the frame stays in Claude's colour, the header adds **· waiting on jobs**, an orange **Background jobs** box beside the steps (below them in a narrow window) lists each running job with ⏳, how long it has run, and its progress (a shell command's last line of output, such as a render's frame count, or a subagent's latest tool call), the open step reads *waiting on background work*, and the status line ends in `· waiting on background work`. It turns to *your turn* once Claude has answered with nothing left running. When a background job finishes and wakes Claude, that turn continues the same job (same steps), so a background job that is the last step is closed there; a prompt you send while background jobs are running continues the job too, and only a prompt sent while nothing is running starts a new one. Watchers that run for the whole session, such as the live-update watch on a published artifact, do not count. Servers and file watchers Claude leaves running are listed in the box with ● but never waited on, so the panel still says *your turn* (`npm run dev`, `vite`, `uvicorn`, a Remotion or Prisma studio, anything with `--watch` or `--port=N`, a script named `server.py` or `server.js`, one described as starting a server or studio, or a command whose output says it is listening on a local address): they never finish, so there is nothing to wait for, and your next prompt starts a new job.

```
Steps                              1/5 done
  ✓ 1. Read the failing test
  ▶ 2. Fix the guard in parse()
       Editing parser.ts…
  ○ 3. Run the test suite
  ○ 4. Write the summary
  ○ 5. Commit

Now   calling a tool
  ⟳ executor: fixing lint errors
  ▶ Edit src/parser.ts
  · Bash Run the failing test
```

## Commands

- `/steps` shows the panel above the prompt.
- `/steps hide` hides it.
- `/steps history` opens a pane listing previous jobs and their steps.
- `/steps pane` opens the tracker as a pane instead.
- `/steps reset` clears the step list and activity.

## Install

```
/plugin install step-tracker --marketplace sr-gene/gene-claude-mods
```

Answer `y` to add the marketplace, then choose a scope. To install from a local checkout instead (the installed copy is refreshed with `claude plugin marketplace update gene-claude-mods` and `/reload-plugins`):

```
claude plugin marketplace add /path/to/gene-claude-mods
claude plugin install step-tracker@gene-claude-mods --scope user
```

To try it for one session only:

```
claude --plugin-dir /path/to/gene-claude-mods/plugins/step-tracker
```

## Develop

From the repository root:

```
claude plugin validate plugins/step-tracker
claude plugin test plugins/step-tracker
```
