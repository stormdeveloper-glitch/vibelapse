# vibelapse

**A visual time machine for AI-coded websites.** It takes a screenshot of your site after every change your AI makes. When something breaks, look through the pictures, find the moment it still looked right, and go back with one click.

![vibelapse timeline: a pressed button reports an error, the last good version is compared with it and brought back](docs/demo.gif)

You ask the AI to fix a button. The button is fixed, but the page is broken, and you notice five prompts later. Which change did it? You should not have to read code to find out.

## Start

Start your site as usual, then run this in your project folder:

```sh
npx github:stormdeveloper-glitch/vibelapse
```

It looks for sites on the usual ports and asks which one is yours. Or give the address, and other pages you care about:

```sh
npx github:stormdeveloper-glitch/vibelapse http://localhost:3000 about pricing
```

The timeline opens at `http://localhost:4900`. Keep it open while you work with your AI.

You need [Node.js](https://nodejs.org) 20 or newer, [Git](https://git-scm.com), and Chrome, Edge or Chromium. Nothing else is installed: vibelapse has no dependencies.

## What it does

- **Pictures of every change.** It waits until the files stop changing, saves the code, waits until the page is still, and photographs all of it, at desktop and phone size.
- **It finds the difference for you.** Each version shows how much of the page looks different, with boxes around the places that changed.
- **Then and now.** Drag the line to compare any version with the current one.
- **It can press your buttons.** Start it with `--click`, and it also fills in the forms and presses the buttons after each change, and reports what breaks. Requests that send data are stopped before they reach a server. Plain GET requests go through, so do not use it if a link or button changes something that way.
- **It knows what you asked.** Each version can show the request that led to it. [Set it up](#show-what-you-asked) once.
- **Errors are marked.** A crash, a logged error, a missing file, a failed request or a blank page gives the picture a red label.
- **Leaked keys are marked too.** If a secret key (OpenAI, Anthropic, Gemini, Stripe, Supabase service role, GitHub and others) ends up in a file that every visitor downloads, vibelapse says which kind and where, next to the request that caused it. The key itself is not shown.
- **Light and dark.** The timeline follows your system.
- **Go back safely.** The current version is saved first, so going back can be undone too. It is all or nothing: if one file cannot be replaced, no file is. Files that are not in the snapshots are never overwritten or deleted. You can also bring back a single file.
- **Spool keeps an eye on it.** A small roll of film walks along your timeline. When errors appear, it stands at the version where they started and points you to the last one without errors.
- **Play.** Watch your site grow from the first version to the last.
- **Any AI tool.** Claude Code, Cursor, Codex, Copilot or your own hands: it watches files, not the tool.
- **No tokens.** vibelapse never calls an AI. Everything happens on your computer and nothing is uploaded.

## Let your AI use it

Teach your coding agent to look at its own work and to find what broke:

```sh
npx skills add stormdeveloper-glitch/vibelapse
```

This installs two [Agent Skills](https://agentskills.io) for Claude Code, Codex, Cursor and other agents that support them:

| Skill | What the agent learns |
|---|---|
| [`vibelapse`](skills/vibelapse/SKILL.md) | Look at the page after each visual change, and fix what looks wrong before saying "done" |
| [`find-what-broke`](skills/find-what-broke/SKILL.md) | Find the exact change that broke the page, explain it in plain words, then repair it or go back |

Looking at pictures uses some of your AI's tokens. vibelapse itself uses none.

Using ChatGPT, Claude or Gemini in a browser, without access to your files? Paste [this text](docs/chat-ai.md) into the chat.

The skills use these commands. You can use them too:

| Command | What it does |
|---|---|
| `vibelapse check` | Photographs the newest change now and reports new problems. Exit code 1 if there are any |
| `vibelapse list` | Shows the last versions as text |
| `vibelapse back <id> [files]` | Goes back to a version, or brings back only the files or folders you name |
| `vibelapse note "<text>"` | Says what the next changes are for |
| `vibelapse stop` | Stops the vibelapse of this folder, also one that was left behind in the background, for example after an agent's background task was killed |

`check` and `list` also answer with `--json`. In Claude Code, a hook can check every finished answer and send Claude back to work if the page broke. See [vibelapse for coding agents](docs/agents.md).

## Show what you asked

"Which of my prompts broke it?" is easier to answer when the timeline shows your prompts. The skill above lets your agent note them. In Claude Code a hook can do it without using tokens. Put this in `.claude/settings.json`:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "npx --yes github:stormdeveloper-glitch/vibelapse note" }] }
    ]
  }
}
```

With any other tool, run `vibelapse note "make the button blue"` yourself. A note counts for the changes of the next hour, or until the next note. The first 500 characters are kept in `.vibelapse` on your computer and are sent nowhere, but do not put passwords in prompts.

## Options

| Option | Meaning |
|---|---|
| `--dir <folder>` | Project folder. Default: the current one |
| `--size <WxH>` | Picture size. Default: `1280x800` |
| `--no-phone` | Skip the extra phone pictures (`390x844`) |
| `--first-screen` | Photograph only the top of each page |
| `--wait <seconds>` | Wait longer before each picture, for example for an intro that stands still |
| `--click` | Also fill in forms and press buttons, up to 20 on each page. Requests that send data are stopped, plain GET requests are not |
| `--skip <folder>` | Leave a folder or file out of the snapshots. Remembered in `.vibelapse/skip` |
| `--keep <number>` | Keep the pictures of this many versions. Default: `200`. The code of older ones stays |
| `--port <number>` | Port of the timeline. Default: `4900` |
| `--no-open` | Do not open the timeline in your browser |

If your browser is in an unusual place, set `CHROME_PATH`.

## What is saved, and where

Everything goes into a `.vibelapse` folder in your project. It hides itself from your own Git, and your commits and branches are never touched. Delete the folder to delete all snapshots.

These are **not** saved, so going back does not change them either:

- files listed in your `.gitignore`
- common secret files, such as `.env`, `*.pem`, `*.key`, `*.p12`, `id_rsa`, `.npmrc`, `credentials.json` and service account keys. A secret under another name **is** saved unless your `.gitignore` lists it
- databases: `*.db`, `*.sqlite`
- `node_modules`, `dist`, `build` and similar folders
- files larger than 20 MB, and what you leave out with `--skip`. vibelapse names the large ones

Version 0.1 could store some of these secrets. This version removes them from the old snapshots by itself when it starts, and tells you which. The pictures and the rest of the code stay.

The timeline is only reachable from your own computer.

## Limits

- It sees only the pages you name.
- The key check sees what the photographed pages load by themselves. It does not see other pages, what loads after a click, or keys it has no pattern for. Finding nothing is not proof that nothing leaks.
- `--click` finds buttons that cause an error, not buttons that do nothing or do the wrong thing. It does not press what appears only after a press, such as buttons inside a menu.
- `--click` stops requests that send data (POST, PUT, DELETE and so on) and WebSocket messages. A plain GET request goes through, so do not use it on a site where opening an address deletes something. WebSocket messages from workers or frames are not stopped.
- A page that loads something long after it looks finished can still be photographed too early. `--wait` helps.
- Pages longer than 10,000 pixels are cut there.
- Images that need longer than 8 seconds are missing from the picture. vibelapse then says how many, and that the difference cannot be trusted.
- Animations are photographed in their "reduced motion" form, so that they do not look like changes. A page that never stops moving is marked.
- A 401 answer is not reported, because most sites use it to find out that nobody is signed in.
- A version takes a few seconds per page and size, about 6 on a heavy page. `--click` adds up to 15 on a page with many buttons.
- It opens the page in a fresh browser, so pages behind a login show the login screen.
- If packages changed between two versions, run your install command after going back. vibelapse reminds you.
- Folders that contain their own Git repository are not saved. vibelapse tells you which.
- The first snapshot of a very large project takes a while: about 10 seconds for 3,000 files on our Windows computer. After that it checks for changes once a second, or less often if a check is slow.

It is not a replacement for Git or backups. Keep committing your work.

## Contributing

Ideas and fixes are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
