import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecure } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Browser, findBrowser } from '../src/browser.js';

const clean = (root) => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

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

test('waits for late 3D, also in two tabs at once, and draws every part of a long page', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  const box = '<body style="margin:0"><canvas id="c" width="600" height="600"></canvas><script>const draw = () => { const x = c.getContext("2d"); x.fillStyle = "red"; x.fillRect(0, 0, 600, 600); };';
  const rows = (style) => `<style>div { height: 300px; font-size: 90px; ${style} }</style>${Array.from({ length: 20 }, (_, i) => `<div>ROW ${i}</div>`).join('')}`;
  const pages = {
    '/ready': `${box} draw()</script>`,
    '/frames': `${box} let n = 0; (function next() { if (++n > 20) draw(); else requestAnimationFrame(next); })()</script>`, // a hidden tab gets no frames
    '/busy': `${box} setTimeout(() => { const end = Date.now() + 2000; while (Date.now() < end); setTimeout(draw, 200); }, 300)</script>`,
    '/worker': `${box} new Worker("/worker.js").onmessage = draw</script>`,
    '/plain': rows(''),
    '/lazy': rows('content-visibility: auto; contain-intrinsic-size: 300px'),
  };
  const site = createServer((req, res) => {
    if (req.url === '/model') { setTimeout(() => res.end('x'), 2000); return; }
    res.setHeader('Content-Type', req.url === '/worker.js' ? 'text/javascript' : 'text/html');
    res.end(req.url === '/worker.js' ? 'fetch("/model").then((r) => r.text()).then(() => postMessage(1))' : pages[req.url]);
  });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const browser = new Browser(findBrowser()), file = (name) => join(dir, `${name}.jpg`);
  t.after(async () => { await browser.close(); site.close(); site.closeAllConnections(); await clean(dir); });
  const shoot = (page, name = page) => browser.shoot(`http://127.0.0.1:${site.address().port}/${page}`, file(name), { still: 600 });
  await shoot('ready');
  await Promise.all([shoot('frames', 'one'), shoot('frames', 'two')]);
  const [, { moving }] = await Promise.all([shoot('busy'), shoot('worker')]);
  await Promise.all([shoot('plain'), shoot('lazy')]);
  for (const [a, b] of [['ready', 'one'], ['ready', 'two'], ['ready', 'busy'], ['ready', 'worker'], ['plain', 'lazy']]) assert.equal((await browser.compare(file(a), file(b))).changed, 0, `${b} looks like ${a}`);
  assert.ok(!moving, 'a page with a worker comes to rest');
});

test('waits for slow lazy pictures on a page that never stops moving', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  let sent = 0;
  const site = createServer((req, res) => {
    if (req.url.startsWith('/slow')) { setTimeout(() => { sent++; res.setHeader('Content-Type', 'image/svg+xml'); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'); }, 2000); return; }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<style>@keyframes a { to { transform: translateX(300px) } } b { display: block; width: 50px; height: 50px; background: blue; animation: a 1s infinite alternate } img { display: block; margin-top: 4000px }</style><b></b>${[1, 2].map((n) => `<img loading="lazy" src="/slow${n}">`).join('')}`);
  });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const browser = new Browser(findBrowser());
  t.after(async () => { await browser.close(); site.close(); site.closeAllConnections(); await clean(dir); });
  const { moving } = await browser.shoot(`http://127.0.0.1:${site.address().port}/`, join(dir, 'a.jpg'), { patience: 5000 });
  assert.ok(moving);
  assert.equal(sent, 2, 'both pictures arrived before the photo');
});

test('counts the images that had not loaded', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  const site = createServer((req, res) => {
    if (req.url.startsWith('/never') || req.url === '/poll') return;
    res.setHeader('Content-Type', 'text/html');
    res.end('<h1>Hi</h1><img loading="lazy" style="display:block;margin-top:4000px" src="/never1"><img loading="lazy" src="/never2"><script>onload = () => fetch("/poll")</script>');
  });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const browser = new Browser(findBrowser());
  t.after(async () => { await browser.close(); site.close(); site.closeAllConnections(); await clean(dir); });
  assert.equal((await browser.shoot(`http://127.0.0.1:${site.address().port}/`, join(dir, 'a.jpg'), { still: 100, patience: 1500 })).late, 2);
});

test('finds secret keys that reach the browser, and never repeats them', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  const key = ['sk', 'proj', 'a1B2c3D4e5F6g7H8i9J0k1L2'].join('-'); // in parts, or scanners would take this file for a leak
  const site = createServer((req, res) => {
    const page = req.url === '/';
    res.setHeader('Content-Type', page ? 'text/html' : 'text/javascript');
    res.setHeader('Cache-Control', 'max-age=600');
    res.end(page ? '<h1>Hi</h1><script type="module" src="/b.js?v=1"></script>' : req.url.startsWith('/b.js') ? `import "/a.js"; const x = "${key}"` : `${'      '.repeat(50000)} const y = "${key}"`);
  });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const browser = new Browser(findBrowser()), url = `http://127.0.0.1:${site.address().port}`;
  t.after(async () => { await browser.close(); site.close(); site.closeAllConnections(); await clean(dir); });
  for (const time of ['first', 'from the cache']) {
    assert.deepEqual((await browser.shoot(`${url}/`, join(dir, 'a.jpg'), { still: 100 })).errors, [`Secret visible to every visitor: OpenAI key in ${url}/a.js`], time);
  }
});

test('scrolls no further before a page that draws late has drawn', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vibelapse-')), drawn = new Set();
  const site = createServer((req, res) => {
    if (req.url.startsWith('/drawn')) { drawn.add(Number(req.url.slice(6))); res.end(); return; }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<body style="margin:0;height:4800px">Hi<script>
      const waiting = [], seen = new Set();
      requestAnimationFrame = (f) => waiting.push(f);
      setInterval(() => { const n = Math.round(scrollY / 800); if (!seen.has(n)) { seen.add(n); fetch('/drawn' + n); } waiting.splice(0).forEach((f) => f()); }, 400);
    </script>`);
  });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const browser = new Browser(findBrowser());
  t.after(async () => { await browser.close(); site.close(); site.closeAllConnections(); await clean(dir); });
  await browser.shoot(`http://127.0.0.1:${site.address().port}/`, join(dir, 'a.jpg'), { still: 100 });
  assert.deepEqual([...drawn].sort(), [0, 1, 2, 3, 4, 5]);
});

test('takes the next picture after a browser that was slow to close', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  const site = createServer((_, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<h1>Hi</h1>'); });
  await new Promise((r) => { site.listen(0, '127.0.0.1', r); });
  const browser = new Browser(findBrowser()), send = browser.send.bind(browser);
  t.after(async () => { await browser.close(); site.close(); site.closeAllConnections(); await clean(dir); });
  await browser.ready();
  browser.send = (method, ...rest) => (method === 'Browser.close' ? new Promise(() => {}) : send(method, ...rest)); // it does not listen
  await browser.sleep();
  browser.send = send;
  assert.deepEqual((await browser.shoot(`http://127.0.0.1:${site.address().port}/`, join(dir, 'a.jpg'), { still: 100 })).errors, []);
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
