// Watches the project, takes the pictures and serves the timeline page.
import { randomBytes } from 'node:crypto';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Browser } from './browser.js';
import { Store } from './store.js';

const POLL = 1000;

export class App {
  constructor({ root, url, bin, port = 4900, size, quiet = 2000, settle, log = () => {} }) {
    Object.assign(this, { root, url, port, quiet, settle, log, token: randomBytes(16).toString('hex'), queue: Promise.resolve() });
    this.store = new Store(root);
    this.browser = new Browser(bin, size);
    this.address = join(this.store.dir, 'server.json'); // lets "vibelapse back" in another terminal find this one
  }

  async start() {
    this.page = (await readFile(new URL('./page.html', import.meta.url), 'utf8')).replace('__TOKEN__', this.token);
    this.server = createServer((req, res) => this.handle(req, res).catch((e) => send(res, 500, { error: e.message })));
    await new Promise((resolve, reject) => { this.server.once('error', reject).listen(this.port, '127.0.0.1', resolve); });
    this.port = this.server.address().port;
    await this.run(async () => { await this.store.init(); await this.record('Start'); });
    await writeFile(this.address, JSON.stringify({ port: this.port, token: this.token }), { mode: 0o600 });
    this.loop();
  }

  /** One job at a time: a picture, a save and a restore must not overlap. */
  run(job) {
    const result = this.queue.then(job);
    this.queue = result.catch(() => {});
    return result;
  }

  async loop() {
    let pending = '', since = 0;
    while (!this.stopped) {
      await new Promise((r) => { this.wake = r; this.timer = setTimeout(r, POLL); });
      if (this.stopped) return;
      await this.run(async () => {
        const tree = await this.store.tree();
        if (tree === this.store.saved) { pending = ''; return; }
        if (tree !== pending) { pending = tree; since = Date.now(); return; }
        if (Date.now() - since >= this.quiet) await this.record('Change'); // files have been still for a moment: the edit is finished
      }).catch((e) => this.log(`Skipped a check: ${e.message.split('\n')[0]}`));
    }
  }

  async record(label) {
    const id = await this.store.save(label);
    if (id) await this.picture(id);
  }

  async picture(id) {
    let info;
    try {
      info = { errors: await this.browser.shoot(this.url, join(this.store.shots, `${id}.jpg`), this.settle) };
      if (await this.store.tree() !== this.store.saved) info.mixed = true; // the picture may show newer code than this version
    } catch (e) {
      info = { errors: [], missing: e.message }; // the code is saved even when the site is down
    }
    await writeFile(join(this.store.shots, `${id}.json`), JSON.stringify(info));
    this.log(info.missing ? `Saved, but no picture: ${info.missing}` : `Saved a picture${info.errors.length ? ` (errors on the page: ${info.errors.length})` : ''}`);
  }

  async list() {
    const done = new Set(await readdir(this.store.shots));
    const info = async (id) => {
      if (!done.has(`${id}.json`)) return { waiting: true };
      try { return JSON.parse(await readFile(join(this.store.shots, `${id}.json`), 'utf8')); } catch { return {}; }
    };
    return Promise.all((await this.store.list()).map(async (s) => (
      { ...s, files: s.files.slice(0, 50), count: s.files.length, picture: done.has(`${s.id}.jpg`), ...await info(s.id) })));
  }

  async handle(req, res) {
    // Other websites must not read your pictures or press "go back": check the host and a secret token.
    if (![`127.0.0.1:${this.port}`, `localhost:${this.port}`].includes(req.headers.host)) return send(res, 403, { error: 'Forbidden' });
    const { pathname } = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && pathname === '/') return send(res, 200, this.page, 'text/html; charset=utf-8');
    if (req.method === 'GET' && pathname === '/api/list') return send(res, 200, { url: this.url, root: this.root, items: await this.list() });
    const shot = pathname.match(/^\/shot\/([0-9a-f]{40})\.jpg$/);
    if (req.method === 'GET' && shot) {
      const image = await readFile(join(this.store.shots, `${shot[1]}.jpg`)).catch(() => null);
      return image ? send(res, 200, image, 'image/jpeg') : send(res, 404, { error: 'No picture' });
    }
    const back = pathname.match(/^\/api\/back\/([0-9a-f]{40})$/);
    if (req.method === 'POST' && back) {
      if (req.headers['x-vibelapse'] !== this.token) return send(res, 403, { error: 'Reload this page and try again' });
      const result = await this.run(() => this.store.back(back[1]));
      if (result.id) this.run(() => this.picture(result.id)).catch((e) => this.log(e.message));
      return send(res, 200, result);
    }
    return send(res, 404, { error: 'Not found' });
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.wake?.();
    await this.queue;
    await rm(this.address, { force: true });
    this.server?.close();
    this.server?.closeAllConnections();
    await this.browser.close();
  }
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
