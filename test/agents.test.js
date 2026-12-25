// What a coding agent sees, through the real command.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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

  const page = await readFile(file, 'utf8');
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Fix it' });
  await writeFile(file, page.replace(' nope()', ''));
  assert.equal((await run(['check'])).code, 0);
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Something else' });
  await writeFile(file, page);
  const again = await run(['check']);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /seen before, but not in the last version: ReferenceError: nope/);
  assert.match(again.out, /errors that were there before: 1/);

  const key = ['sk', 'ant', 'a1B2c3D4e5F6g7H8i9J0k1L2'].join('-'); // in parts, or scanners would take this file for a leak
  await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Add a chat' });
  await writeFile(file, `${page}<script>const key = "${key}"</script>`);
  const leak = await hook({ hook_event_name: 'Stop' });
  assert.equal(leak.code, 2);
  assert.match(leak.err, /Secret visible to every visitor: Anthropic key in http/);
  const list = (await run(['list', '--json'])).out;
  assert.match(list, /Anthropic key/);
  assert.ok(!(list + leak.err).includes(key), 'the key itself is never repeated');
});

test('ends with "vibelapse stop", and on Windows also when the program that started it is killed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-')), dir = join(root, '.vibelapse');
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }));
  await writeFile(join(root, 'a.txt'), '1');
  const until = async (done, what) => { for (let k = 0; !done(); k++) { assert.ok(k < 200, what); await new Promise((r) => { setTimeout(r, 200); }); } };
  const args = [cli, 'http://127.0.0.1:9', '--no-open', '--port', '4987', '--dir', root];
  const first = spawn(process.execPath, args, { stdio: 'ignore' });
  await until(() => existsSync(join(dir, 'server.json')), 'it starts');
  const { stdout } = spawnSync(process.execPath, [cli, 'stop', '--dir', root], { encoding: 'utf8' });
  assert.match(stdout, /vibelapse stopped/);
  await until(() => first.exitCode !== null, 'it ends');
  assert.equal(first.exitCode, 0);

  if (process.platform !== 'win32') return;
  const starter = spawn(process.env.ComSpec, ['/d', '/c', 'node', ...args], { stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  starter.stdout.on('data', (d) => { out += d; });
  await until(() => out.includes('Timeline:'), 'it starts again'); // by then it knows who started it
  assert.ok(existsSync(join(dir, 'lock')));
  starter.kill();
  await until(() => !existsSync(join(dir, 'lock')), 'it notices that its starter is gone');
});

test('check and stop say vibelapse is still starting when lock is held by a living process, and not running when stale', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-')), dir = join(root, '.vibelapse');
  const { mkdir } = await import('node:fs/promises');
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await mkdir(dir, { recursive: true });

  // Living process holding lock, no server.json yet
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  t.after(() => { try { sleeper.kill(); } catch {} });
  await writeFile(join(dir, 'lock'), String(sleeper.pid));

  const runCli = (cmd) => spawnSync(process.execPath, [cli, cmd, '--dir', root], { encoding: 'utf8' });
  const startingCheck = runCli('check');
  assert.equal(startingCheck.status, 1);
  assert.match(startingCheck.stderr, /still starting.*try again in a moment/i);
  const startingStop = runCli('stop');
  assert.equal(startingStop.status, 0);
  assert.match(startingStop.stdout, /still starting.*try again in a moment/i);

  // Stale lock left behind after process is gone
  sleeper.kill();
  await new Promise((r) => sleeper.on('exit', r));
  const staleCheck = runCli('check');
  assert.equal(staleCheck.status, 1);
  assert.match(staleCheck.stderr, /not running/);
  const staleStop = runCli('stop');
  assert.equal(staleStop.status, 0);
  assert.match(staleStop.stdout, /not running/);
});
