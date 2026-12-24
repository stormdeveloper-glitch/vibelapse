// What a coding agent sees, through the real command.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { App } from '../src/app.js';
import { findBrowser } from '../src/browser.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));

test('an agent can check its work, name it, and is told once when it broke the page', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-')), file = join(root, 'index.html');
  const run = (args, input = '') => new Promise((resolve) => {
    // Windows shells may hand over c:/folder instead of C:\folder
    const env = { ...process.env, CLAUDE_PROJECT_DIR: root.replace(/^[A-Z]:/, (d) => d.toLowerCase()).replaceAll('\\', '/') };
    const p = spawn(process.execPath, [cli, ...args, '--dir', root], { env });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
    p.stdin.end(input);
  });
  const hook = (event) => run(['hook'], JSON.stringify({ cwd: tmpdir(), ...event }));
  await writeFile(file, '<h1>Good</h1><script>console.error("old problem")</script>');
  assert.equal((await hook({ hook_event_name: 'Stop' })).code, 0); // not watched: never in the way
  assert.match((await run(['check'])).err, /not running/);

  const site = createServer(async (_, res) => { res.setHeader('Content-Type', 'text/html'); res.end(await readFile(file)); });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const app = new App({ root, url: `http://127.0.0.1:${site.address().port}`, bin: findBrowser(), port: 0, quiet: 60000, shooting: { still: 100 } });
  t.after(async () => { await app.stop(); site.close(); site.closeAllConnections(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  let started = false;
  const start = app.start().then(() => { started = true; });
  while (!existsSync(app.address)) await new Promise((r) => { setTimeout(r, 20); });
  assert.ok(!started, 'agents are heard before the first picture is finished');
  assert.equal((await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Make the title\nblue' })).out, ''); // output would land in the agent's context
  await start;
  assert.equal((await hook({ hook_event_name: 'Stop' })).code, 0); // nothing changed yet
  await writeFile(file, '<h1 style="color:blue">Good</h1><script>console.error("old problem")</script>');
  const fine = await run(['check']);
  assert.equal(fine.code, 0, fine.out);
  assert.match(fine.out, /picture of \/: .*\.jpg \(.+% looks different\)/);
  assert.match(fine.out, /errors that were there before: 1/);

  await writeFile(file, '<h1 style="color:blue">Good</h1><script>console.error("old problem"); nope()</script>');
  const broken = await run(['check', '--json']);
  assert.equal(broken.code, 1);
  const data = JSON.parse(broken.out);
  assert.equal(data.asked, 'Make the title\nblue');
  assert.equal(data.new_errors.length, 1);
  const stop = await hook({ hook_event_name: 'Stop' });
  assert.equal(stop.code, 2);
  assert.match(stop.err, /New page error: ReferenceError: nope/);
  assert.equal((await hook({ hook_event_name: 'Stop', stop_hook_active: true })).code, 0); // once, no endless loop
  assert.match((await run(['list'])).out, /asked for: Make the title blue/);
});
