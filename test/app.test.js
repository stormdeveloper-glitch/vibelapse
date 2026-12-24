import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { App } from '../src/app.js';
import { findBrowser } from '../src/browser.js';
import { back as goBack, list as listText } from '../src/commands.js';

const clean = (root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => { setTimeout(r, 200); });
  }
  throw new Error('Waited too long');
};

test('photographs each change, reports page errors and goes back', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  const file = join(root, 'index.html');
  await writeFile(file, '<h1>Good</h1>');
  const site = createServer(async (_, res) => { res.setHeader('Content-Type', 'text/html'); res.end(await readFile(file)); });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const app = new App({ root, url: `http://127.0.0.1:${site.address().port}`, bin: findBrowser(), port: 0, quiet: 300, settle: 100 });
  t.after(async () => { if (!app.stopped) await app.stop(); site.close(); site.closeAllConnections(); await clean(root); });
  await app.start();
  const base = `http://127.0.0.1:${app.port}`;
  const list = () => fetch(`${base}/api/list`).then((r) => r.json()).then((d) => d.items);
  const ready = (k) => until(async () => { const s = (await list())[k]; return s && !s.waiting && s; });

  const first = await ready(0);
  assert.equal(first.missing, undefined);
  const image = Buffer.from(await fetch(`${base}/shot/${first.id}.jpg`).then((r) => r.arrayBuffer()));
  assert.equal(image.subarray(0, 2).toString('hex'), 'ffd8'); // a real JPEG

  await writeFile(file, '<h1>Bad</h1><script>throw new Error("boom")</script>');
  assert.match((await ready(1)).errors[0], /boom/);

  const back = (headers) => fetch(`${base}/api/back/${first.id}`, { method: 'POST', headers });
  assert.equal((await back({})).status, 403); // another website cannot press the button
  const stranger = await new Promise((r) => {
    request({ port: app.port, host: '127.0.0.1', path: '/api/list', headers: { Host: 'evil.example' } }, (res) => { res.resume(); r(res.statusCode); }).end();
  });
  assert.equal(stranger, 403);
  assert.equal((await back({ 'X-Vibelapse': app.token })).status, 200);
  assert.equal(await readFile(file, 'utf8'), '<h1>Good</h1>');
  assert.deepEqual((await ready(2)).errors, []);

  // the same from a terminal, first through the running app, then without it
  const text = await listText(root);
  assert.match(text, /page error: Error: boom/);
  assert.match(text, new RegExp(`${first.id.slice(0, 8)} .* Start`));
  const second = (await list())[1];
  assert.match(await goBack(root, second.id.slice(0, 8)), /Went back/);
  assert.match(await readFile(file, 'utf8'), /Bad/);
  assert.match((await ready(3)).errors[0], /boom/); // the running app photographed it
  await assert.rejects(goBack(root, 'latest'), /Give the id/);
  await app.stop();
  await goBack(root, first.id.slice(0, 8));
  assert.equal(await readFile(file, 'utf8'), '<h1>Good</h1>');
});

test('saves the code even when the site is down', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  await writeFile(join(root, 'a.txt'), '1');
  const app = new App({ root, url: 'http://127.0.0.1:59999', bin: findBrowser(), port: 0 });
  t.after(async () => { await app.stop(); await clean(root); });
  await app.start();
  const [first] = await app.list();
  assert.equal(first.picture, false);
  assert.match(first.missing, /Could not open/);

  // a leftover address file may point at another project's vibelapse: its snapshots must not show up here
  const other = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  t.after(() => clean(other));
  const crashed = new App({ root: other });
  await crashed.store.init();
  await writeFile(join(other, 'b.txt'), '1');
  const own = await crashed.store.save('Start');
  await writeFile(crashed.address, JSON.stringify({ port: app.port, token: 'old' }));
  assert.ok((await listText(other)).startsWith(own.slice(0, 8)));
});

test('marks a picture when files changed while it was taken', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  t.after(() => clean(root));
  await writeFile(join(root, 'a.txt'), '1');
  const app = new App({ root });
  await app.store.init();
  app.browser.shoot = async () => [];
  await app.record('Start');
  await writeFile(join(root, 'a.txt'), '22');
  app.browser.shoot = async () => { await writeFile(join(root, 'a.txt'), '333'); return []; };
  await app.record('Change');
  assert.deepEqual((await app.list()).map((s) => !!s.mixed), [false, true]);
});
