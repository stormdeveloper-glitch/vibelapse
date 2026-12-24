# vibelapse

**A visual time machine for AI-coded websites.** It takes a screenshot of your site after every change your AI makes. When something breaks, look through the pictures, find the moment it still looked right, and go back with one click.

![vibelapse timeline: comparing a good version with a broken one, then going back](docs/demo.gif)

You ask the AI to fix a button. The button is fixed, but the page is broken, and you notice five prompts later. Which change did it? You should not have to read code to find out.

## Start

Start your site as usual, then run this in your project folder:

```sh
npx github:stormdeveloper-glitch/vibelapse
```

It finds your site on the usual ports. If it does not, give the address:

```sh
npx github:stormdeveloper-glitch/vibelapse http://localhost:3000
```

The timeline opens at `http://localhost:4900`. Keep it open while you work with your AI.

You need [Node.js](https://nodejs.org) 20 or newer, [Git](https://git-scm.com), and Chrome, Edge or Chromium. Nothing else is installed: vibelapse has no dependencies.

## What it does

- **Pictures of every change.** It waits until the files stop changing, then saves the code and photographs the page.
- **Then and now.** Drag the line to compare any version with the current one.
- **Errors are marked.** If the page crashes or logs errors, the picture gets a red label.
- **Go back safely.** The current version is saved first, so going back can be undone too.
- **Play.** Watch your site grow from the first version to the last.
- **Any AI tool.** Claude Code, Cursor, Codex, Copilot or your own hands: it watches files, not the tool.
- **No tokens.** It never calls an AI. Everything happens on your computer and nothing is uploaded.

## Options

| Option | Meaning |
|---|---|
| `--dir <folder>` | Project folder. Default: the current one |
| `--size <WxH>` | Picture size. Default: `1280x800`. For a phone: `390x844` |
| `--port <number>` | Port of the timeline. Default: `4900` |
| `--no-open` | Do not open the timeline in your browser |

If your browser is in an unusual place, set `CHROME_PATH`.

## What is saved, and where

Everything goes into a `.vibelapse` folder in your project. It hides itself from your own Git, and your commits and branches are never touched. Delete the folder to delete all snapshots.

These are **not** saved, so going back does not change them either:

- files listed in your `.gitignore`
- secrets: `.env`, `.env.*`, `*.pem`, `*.key`
- databases: `*.db`, `*.sqlite`
- `node_modules`, `dist`, `build` and similar folders

The timeline is only reachable from your own computer.

## Limits

- It photographs one address, usually the home page, and only the first screen.
- It opens the page in a fresh browser, so pages behind a login show the login screen.
- It does not record which prompt caused a change.
- If packages changed between two versions, run your install command after going back. vibelapse reminds you.
- Folders that contain their own Git repository are not saved.
- It checks files once a second. Very large projects may feel this.

It is not a replacement for Git or backups. Keep committing your work.

## Contributing

Ideas and fixes are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
