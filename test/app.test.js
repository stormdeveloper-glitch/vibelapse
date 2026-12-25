import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { App } from '../src/app.js';
import { findBrowser } from '../src/browser.js';
import { back as goBack, list as listText, problems } from '../src/commands.js';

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
  const app = new App({ root, url: `http://127.0.0.1:${site.address().port}`, bin: findBrowser(), port: 0, quiet: 300, shooting: { still: 100 } });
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

test('photographs whole pages at both sizes, waits for late content and finds what changed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  await writeFile(join(root, 'a.txt'), '1');
  let price = '10';
  const site = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/api/me') { res.statusCode = 401; res.end(); return; }
    if (req.url === '/lost.png') { res.statusCode = 404; res.end(); return; }
    res.end(req.url === '/about' ? '<meta name=viewport content="width=device-width"><p>About</p><img src="/lost.png">'
      : `<meta name=viewport content="width=device-width"><body style="margin:0"><div id=intro style="position:fixed;inset:0;background:#000"></div><div style="height:3000px"></div><h1>${price}</h1>
        <script>fetch('/api/me'); let n = 0; const s = setInterval(() => { intro.style.background = '#' + (100 + ++n); if (n === 12) { clearInterval(s); intro.remove(); } }, 100)</script>`);
  });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const url = `http://127.0.0.1:${site.address().port}/`;
  const app = new App({ root, url, paths: [`${url}about`], phone: true, bin: findBrowser(), shooting: { still: 300 } });
  t.after(async () => { await app.browser.close(); clearTimeout(app.idle); site.close(); site.closeAllConnections(); await clean(root); });
  await app.store.init();
  await app.record('Start');
  price = '99';
  await writeFile(join(root, 'a.txt'), '22');
  await app.record('Change');
  const [first, second] = await app.list();
  assert.deepEqual(first.views.map((v) => v.name), ['/', '/ phone', '/about', '/about phone']);
  assert.equal(first.views[0].changed, undefined);
  assert.deepEqual(first.errors, [`HTTP 404 for ${url}lost.png (/about, /about phone)`]); // and no error for the 401
  const [desk, phone, about] = second.views;
  assert.ok(desk.changed > 0 && desk.changed < 5, `${desk.changed}% changed`); // an intro still on screen would change nothing or everything
  assert.ok(desk.boxes[0][1] >= 2900, 'the box is at the bottom of the page');
  assert.ok(phone.changed > 0);
  assert.equal(about.changed, 0);
});

test('refuses to watch a folder twice, but not after a crash', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  t.after(() => clean(root));
  const [a, b] = [new App({ root }), new App({ root })];
  await a.lock();
  await assert.rejects(b.lock(), /already watches this folder/);
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  await writeFile(a.locked, String(gone));
  await b.lock();
});

test('takes the missing picture when the site is back', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  await writeFile(join(root, 'a.txt'), '1');
  const site = createServer((_, res) => { res.end('hi'); });
  const listen = (port) => new Promise((r) => { site.listen(port, '127.0.0.1', r); });
  await listen(0);
  const { port } = site.address();
  await new Promise((r) => { site.close(r); });
  const app = new App({ root, url: `http://127.0.0.1:${port}`, bin: findBrowser(), shooting: { still: 100 } });
  t.after(async () => { await app.browser.close(); clearTimeout(app.idle); site.close(); site.closeAllConnections(); await clean(root); });
  await app.store.init();
  await app.record('Start');
  assert.equal((await app.list())[0].picture, false);
  await listen(port);
  await app.browser.sleep(); // the browser also has to wake up again
  await app.retry();
  const [{ picture, missing }] = await app.list();
  assert.equal(picture, true, missing);
});

test('marks a picture when files changed while it was taken', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  t.after(() => clean(root));
  await writeFile(join(root, 'a.txt'), '1');
  const app = new App({ root, url: 'http://127.0.0.1:59999' });
  await app.store.init();
  app.browser.shoot = async () => ({ errors: [] });
  await app.record('Start');
  await writeFile(join(root, 'a.txt'), '22');
  app.browser.shoot = async () => { await writeFile(join(root, 'a.txt'), '333'); return { errors: ['broken'] }; };
  await app.record('Change');
  assert.deepEqual((await app.list()).map((s) => !!s.mixed), [false, true]);
  assert.deepEqual((await app.list()).at(-1).errors, ['broken']);
  app.browser.shoot = async () => ({ errors: ['broken'] });
  assert.deepEqual((await app.check()).new_errors, ['broken'], 'a mixed picture is not proof that the error is old');
  await writeFile(join(root, 'a.txt'), '4444');
  // what breaks while the buttons are pressed may belong to the next version
  app.press = true;
  app.browser.shoot = async () => ({ errors: [] });
  app.browser.press = async () => { await writeFile(join(root, 'a.txt'), '55555'); return { pressed: 1, left: 0, errors: ['late'] }; };
  await app.record('Change');
  const last = (await app.list()).at(-1);
  assert.deepEqual([last.mixed, last.pressed, last.errors], [undefined, undefined, []]);
});

test('remembers what was asked, removes old pictures and goes back with one file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  t.after(() => clean(root));
  for (const f of ['a.txt', 'b.txt']) await writeFile(join(root, f), '1');
  const app = new App({ root, url: 'http://127.0.0.1:59999', keep: 1 });
  await app.store.init();
  app.browser.shoot = async (_, file) => { await writeFile(file, 'picture'); return { errors: [] }; };
  app.measure = async () => {};
  await app.record('Start');
  const hook = spawnSync(process.execPath, [new URL('../src/cli.js', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), 'note', '--dir', root], { input: JSON.stringify({ prompt: 'Make it\nblue \x01' }), encoding: 'utf8' });
  assert.equal(hook.stdout + hook.stderr, '');
  for (const f of ['a.txt', 'b.txt']) await writeFile(join(root, f), '22');
  await app.record('Change');
  const [first, second] = await app.list();
  assert.deepEqual([first.asked, second.asked], ['', 'Make it\nblue']);
  assert.deepEqual([first.picture, second.picture], [false, true]);
  assert.match(await listText(root), /asked for: Make it blue/);
  assert.match(await goBack(root, first.id, [join(root, 'a.txt')]), /Files changed: a\.txt\n/);
  assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), '22');
  await assert.rejects(goBack(root, first.id, ['../x']), /inside the project/);
});

test('knows late old errors, and does not blame the site when only the picture failed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  const site = createServer((_, res) => { res.end('hi'); });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  t.after(async () => { clearTimeout(app.idle); site.close(); site.closeAllConnections(); await clean(root); });
  const app = new App({ root, url: `http://127.0.0.1:${site.address().port}` });
  let errors = [], failure, taken = 0, n = 0;
  app.browser = { sleep() {}, compare: async () => ({ changed: 0, boxes: [] }), shoot: async (_, file) => { taken++; if (failure) throw failure; await writeFile(file, 'x'); return { errors, moving: false, late: 0 }; } };
  await app.store.init();
  const change = async () => { await writeFile(join(root, 'a.txt'), String(n++)); return app.check(); };
  errors = ['old']; await change();
  errors = []; await change(); // its answer came too late for this picture
  errors = ['old', 'fresh'];
  const back = await change();
  assert.deepEqual([back.new_errors, back.returned_errors], [['fresh'], ['old']]);
  assert.deepEqual((await change()).returned_errors, [], 'said once, then it is simply there');
  errors = [];
  for (let k = 0; k < 5; k++) await change();
  errors = ['old'];
  assert.deepEqual((await change()).new_errors, ['old'], 'back after a long time');

  failure = new Error('Page.captureScreenshot took too long'); taken = 0;
  const busy = await change(), tries = taken;
  assert.match(busy.missing, /took too long/);
  assert.deepEqual(problems(busy), []);
  await app.check();
  assert.equal(taken, tries, 'one more try, not endless ones');
  failure = Object.assign(new Error('Could not open it'), { down: true });
  assert.match(problems(await change())[0], /no longer opens/);
});
