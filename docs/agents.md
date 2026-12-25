# vibelapse for coding agents

An agent that edits a website works blind: it reads code and hopes the page is right. With vibelapse it can check, by itself, after every change.

## The loop

```sh
vibelapse http://localhost:3000 about --no-open   # once, in the background
vibelapse note "make the header blue"             # what the next changes are for
# ... edit files ...
vibelapse check                                   # did it work?
```

`check` saves the files, waits until the page is still, takes the pictures and answers in a few lines:

```text
40fad71a  files: index.html
New page error: HTTP 404 for http://localhost:3000/kiln.jpg
Page errors that were there before: 1
  picture of /: C:\site\.vibelapse\shots\40fad71a….jpg (0.4% looks different)
```

- **The exit code is 1** when the page has a new error, is blank or does not open, and 0 otherwise.
- **Old problems are not blamed on the agent.** Errors that were there before the request are only counted. One that was missing from the last version is shown with its text, because it may have come back, but it does not change the exit code.
- **Leaked keys count as errors**: `New page error: Secret visible to every visitor: OpenAI key in http://localhost:3000/app.js`. The key itself is never printed.
- **Few tokens.** Pictures where nothing changed are not listed, so the agent only opens the ones worth a look.
- Start vibelapse with `--click`, and `check` also reports buttons that cause an error.
- `--json` gives the same as data. `list --json` does that for the last 20 versions.

If only part of the work went wrong, bring back only that part:

```sh
vibelapse back 40fad71a src/Header.jsx src/styles
```

## Install the command

Agents call it often, and `npx` asks GitHub every time. Install it once instead:

```sh
npm install -g github:stormdeveloper-glitch/vibelapse
```

Then teach the agent when to use it:

```sh
npx skills add stormdeveloper-glitch/vibelapse
```

Your agent does not support skills? Put this into its rules file (`AGENTS.md`, `.cursorrules` or similar):

```text
This project is watched by vibelapse. After each finished visual change run `vibelapse check`.
If it exits with 1, fix the new errors. Open the pictures it lists and look at them before saying you are done.
Ask me before running `vibelapse back`.
```

## Claude Code: make it automatic

A skill is advice, and an agent can forget it. Hooks always run. Add this to `.claude/settings.json` in your project:

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "vibelapse hook" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "vibelapse hook", "timeout": 120 }] }]
  }
}
```

- Each request is noted next to the versions that follow, so the timeline shows **which prompt broke it**. If you already have a hook for `vibelapse note`, this one replaces it.
- When Claude wants to finish but the page has a new error, it is sent back to work once, with the error. Never twice, so there is no endless loop.
- In projects that vibelapse does not watch, the hook does nothing.

The first 500 characters of each request are stored in `.vibelapse` on your computer. Nothing is uploaded. Do not write passwords into prompts.

## Several agents at once

Give each agent its own copy of the project (`git worktree`), its own dev server and its own vibelapse with another `--port`. In one shared folder their changes end up in the same versions, and `check` cannot tell who caused an error.
