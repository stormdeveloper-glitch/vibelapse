import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createServer as createSecure } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { App } from '../src/app.js';
import { Browser, findBrowser } from '../src/browser.js';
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

test('notices blank pages, missing scripts and dialogs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  const site = createServer((req, res) => {
    if (/lost|api/.test(req.url)) { res.statusCode = req.url === '/api/list' ? 500 : 404; res.end(); return; }
    res.setHeader('Content-Type', 'text/html');
    res.end(req.url === '/blank' ? '<div id="root"></div><script src="/lost.js"></script>' : '<h1>Hi</h1><script>alert("hello"); confirm("sure?"); fetch("/api/list")</script>');
  });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const url = `http://127.0.0.1:${site.address().port}`, browser = new Browser(findBrowser());
  t.after(async () => { await browser.close(); site.close(); site.closeAllConnections(); await clean(dir); });
  assert.deepEqual((await browser.shoot(`${url}/blank`, join(dir, 'a.jpg'), { still: 100 })).errors, ['The page is blank', `HTTP 404 for ${url}/lost.js`]);
  const start = Date.now();
  assert.deepEqual((await browser.shoot(`${url}/dialogs`, join(dir, 'b.jpg'), { still: 100 })).errors, [`HTTP 500 for ${url}/api/list`]);
  assert.ok(Date.now() - start < 15000, 'dialogs do not freeze it');
});

test('photographs a local site with its own certificate', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  t.after(() => clean(dir));
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', 'k.txt', '-out', 'c.txt'], { cwd: dir, env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
  if (made.status !== 0) { t.skip('needs openssl'); return; }
  const site = createSecure({ key: await readFile(join(dir, 'k.txt')), cert: await readFile(join(dir, 'c.txt')) }, (_, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<h1>Hi</h1>'); });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const browser = new Browser(findBrowser());
  t.after(async () => { await browser.close(); site.close(); site.closeAllConnections(); });
  assert.deepEqual((await browser.shoot(`https://127.0.0.1:${site.address().port}/`, join(dir, 'a.jpg'), { still: 100 })).errors, []);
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
  assert.equal((await app.list())[0].picture, true);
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
  app.browser.shoot = async () => { await writeFile(join(root, 'a.txt'), '333'); return { errors: [] }; };
  await app.record('Change');
  assert.deepEqual((await app.list()).map((s) => !!s.mixed), [false, true]);
  // what breaks while the buttons are pressed may belong to the next version
  app.press = true;
  app.browser.shoot = async () => ({ errors: [] });
  app.browser.press = async () => { await writeFile(join(root, 'a.txt'), '55555'); return { pressed: 1, left: 0, errors: ['late'] }; };
  await app.record('Change');
  const last = (await app.list()).at(-1);
  assert.deepEqual([last.mixed, last.pressed, last.errors], [undefined, undefined, []]);
});

test('presses buttons and forms without sending anything', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  const got = [];
  const site = createServer((req, res) => {
    if (req.method !== 'GET') got.push(`${req.method} ${req.url}`);
    if (req.url === '/api/gone') { res.statusCode = 404; res.end(); return; }
    if (req.url === '/worker.js') { res.setHeader('Content-Type', 'text/javascript'); res.end('fetch("/worker", { method: "POST" })'); return; }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<h1 id=h>Shop</h1><script>h.textContent += localStorage.getItem('dark') || ''</script>
      <button onclick="basket.add()">Add</button>
      <button onclick="fetch('/api/gone')">Details</button>
      <button onclick="fetch('/all', { method: 'DELETE' }).catch((e) => console.error('delete failed', e))">Delete all</button>
      <button onclick="navigator.sendBeacon('/beacon', 'x')">Track</button>
      <button onclick="new Worker('/worker.js')">Work</button>
      <button onclick="addEventListener('pagehide', () => { navigator.sendBeacon('/leave', 'x'); fetch('/leave2', { method: 'POST', keepalive: true }); }); location.hash = 'x'">Leave</button>
      <button onclick="localStorage.setItem('dark', ' at night')">Dark</button>
      <button onclick="document.body.insertAdjacentHTML('beforeend', '<div style=position:fixed;inset:0;background:#fff>Menu</div>')">Menu</button>
      <button onclick="new WebSocket('ws://' + location.host).send('x')">Chat</button>
      <button disabled onclick="nope()">Off</button><button hidden onclick="nope()">Hidden</button>
      <form method=post action=/order><input type=email name=e required><button>Order</button></form>
      <form onsubmit="event.preventDefault(); if (this.name.value) missing(this.name.value)"><input name=name required><button aria-label="Join us">Join</button></form>`);
  });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const url = `http://127.0.0.1:${site.address().port}/`, browser = new Browser(findBrowser());
  t.after(async () => { await browser.close(); site.close(); site.closeAllConnections(); await clean(dir); });
  await browser.shoot(url, join(dir, 'a.jpg'), { still: 100 });
  const { pressed, errors } = await browser.press(url);
  assert.equal(pressed, 11);
  assert.deepEqual(errors.map((e) => e.split('\n')[0]), ['Pressing "Add": ReferenceError: basket is not defined',
    `Pressing "Details": HTTP 404 for ${url}api/gone`, 'Pressing "Join us": ReferenceError: missing is not defined']);
  await browser.shoot(url, join(dir, 'b.jpg'), { still: 100 });
  assert.equal((await browser.compare(join(dir, 'a.jpg'), join(dir, 'b.jpg'))).changed, 0); // pressing leaves no trace in the pictures
  await browser.close();
  assert.deepEqual(got, []);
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
