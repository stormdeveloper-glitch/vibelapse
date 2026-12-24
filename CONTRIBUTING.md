# Contributing

1. Fork the repository and create a branch.
2. Run `npm test`. There is nothing to install, but the tests need Git and Chrome, Edge or Chromium.
3. Open a pull request that says what changes for the user.

Please keep vibelapse free of dependencies, and keep the text simple: many users do not write code.

## Where things are

- `src/store.js`: saves and restores files in a private Git repository
- `src/browser.js`: takes and compares the pictures
- `src/app.js`: watches the project and serves the timeline
- `src/page.html`: the timeline itself
- `src/cli.js`: the command
- `src/commands.js`: what agents and terminals use: `check`, `list`, `back`, `note`, `hook`, `stop`
- `skills/`: instructions for AI agents

A change to `store.js` needs a test. It must never lose someone's work: see `test/safety.test.js`.
