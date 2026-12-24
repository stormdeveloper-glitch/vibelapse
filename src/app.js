// Watches the project, takes the pictures and serves the timeline page.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { Browser } from './browser.js';
import { Store } from './store.js';

const POLL = 1000, RETRY = 5000, IDLE = 30000;
const PHONE = { width: 390, height: 844 };

/** Does anything listen at this address? */
export function answers(url) {
  const { hostname, port, protocol } = new URL(url);
  return new Promise((resolve) => {
    const socket = connect({ host: hostname.replace(/^\[|\]$/g, ''), port: Number(port) || (protocol === 'https:' ? 443 : 80), timeout: 2000 });
    const done = (yes) => { socket.destroy(); resolve(yes); };
    socket.on('connect', () => done(true)).on('error', () => done(false)).on('timeout', () => done(false));
  });
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

export class App {
  constructor({ root, url, bin, port = 4900, paths = [], size = { width: 1280, height: 800 }, phone = false, quiet = 2000, shooting = {}, log = () => {} }) {
    Object.assign(this, { root, url, port, quiet, shooting, log, token: randomBytes(16).toString('hex'), queue: Promise.resolve() });
    this.store = new Store(root);
    this.browser = new Browser(bin);
    this.views = (url ? [url, ...paths] : []).flatMap((at) => [size, ...(phone && size.width >= 768 ? [PHONE] : [])].map((s) => (
      { ...s, url: at, name: `${decodeURI(new URL(at).pathname)}${s === PHONE ? ' phone' : ''}` })));
    this.address = join(this.store.dir, 'server.json'); // lets "vibelapse back" in another terminal find this one
  }

  /** Two copies in one folder would trip over each other. */
  async lock() {
    const file = join(this.store.dir, 'lock');
    await mkdir(this.store.dir, { recursive: true });
    for (let again = false; ; again = true) {
      try { await writeFile(file, String(process.pid), { flag: 'wx' }); break; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const pid = Number(await readFile(file, 'utf8').catch(() => ''));
        if (again || (pid && alive(pid))) throw new Error(`vibelapse already watches this folder. Use that one, or stop it first.\nIf you are sure it is not running, delete ${file}`);
        await rm(file, { force: true }); // left behind by a crash
      }
    }
    this.locked = file;
  }

  async start() {
    await this.lock();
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
        if (tree === this.store.saved) { pending = ''; await this.retry(); return; }
        if (tree !== pending) { pending = tree; since = Date.now(); return; }
        if (Date.now() - since >= this.quiet) await this.record('Change'); // files have been still for a moment: the edit is finished
      }).catch((e) => this.log(`Skipped a check: ${e.message.split('\n')[0]}`));
    }
  }

  async record(label) {
    const id = await this.store.save(label);
    this.warn();
    if (id) await this.picture(id);
  }

  warnings() {
    const { nested, unread } = this.store;
    return [nested?.length && `Not saved, because these folders have their own Git: ${nested.join(', ')}`,
      unread?.length && `Not saved, because another program is using them: ${unread.join(', ')}`].filter(Boolean);
  }

  warn() { // each one once
    const now = this.warnings();
    for (const w of now) if (!this.told?.includes(w)) this.log(w);
    this.told = now;
  }

  async picture(id) {
    let info;
    this.down = null;
    clearTimeout(this.idle);
    try {
      const views = [], errors = new Map();
      for (const [n, { name, url, width, height }] of this.views.entries()) {
        const { errors: found, ...rest } = await this.browser.shoot(url, this.shot(id, n), { width, height, ...this.shooting });
        for (const e of found) errors.set(e, [...(errors.get(e) || []), name]);
        views.push({ name, width, ...rest });
      }
      info = { views, errors: [...errors].map(([e, names]) => (names.length < this.views.length ? `${e} (${names.join(', ')})` : e)) };
      if (await this.store.tree() !== this.store.saved) info.mixed = true; // the picture may show newer code than this version
      await this.measure(id, views).catch((e) => this.log(`Could not compare the pictures: ${e.message}`));
    } catch (e) {
      info = { errors: [], missing: e.message }; // the code is saved even when the site is down
      if (e.down) this.down = id;
    }
    await writeFile(join(this.store.shots, `${id}.json`), JSON.stringify(info));
    this.idle = setTimeout(() => this.run(() => this.browser.sleep()), IDLE);
    this.idle.unref();
    const most = Math.max(...(info.views || []).map((v) => v.changed ?? -1));
    this.log(info.missing ? `Saved, but no picture: ${info.missing}` : `Saved ${info.views.length > 1 ? `${info.views.length} pictures` : 'a picture'}${most < 0 ? '' : most ? `, up to ${most}% looks different` : ', nothing looks different'}${info.errors.length ? ` (errors on the page: ${info.errors.length})` : ''}`);
  }

  /** Adds to each view how much it differs from the version before it. */
  async measure(id, views) {
    const all = await this.list();
    const before = all.slice(0, all.findIndex((s) => s.id === id)).findLast((s) => s.views);
    for (const [n, view] of views.entries()) {
      const old = before?.views.findIndex((v) => v.name === view.name && v.width === view.width) ?? -1;
      if (old >= 0) Object.assign(view, await this.browser.compare(this.shot(before.id, old), this.shot(id, n)));
    }
  }

  /** Takes the missing picture of the newest version as soon as the site answers again. */
  async retry() {
    if (!this.down || Date.now() - (this.tried || 0) < RETRY) return;
    this.tried = Date.now();
    if (await answers(this.url)) await this.picture(this.down);
  }

  shot(id, n) { return join(this.store.shots, `${id}${n ? `-${n}` : ''}.jpg`); }

  async list() {
    const done = new Set(await readdir(this.store.shots));
    const info = async (id) => {
      if (!done.has(`${id}.json`)) return { waiting: true };
      try { return JSON.parse(await readFile(join(this.store.shots, `${id}.json`), 'utf8')); } catch { return {}; }
    };
    return Promise.all((await this.store.list()).map(async (s) => {
      const more = await info(s.id);
      return { ...s, files: s.files.slice(0, 50), count: s.files.length, ...more, picture: !more.waiting && !more.missing && done.has(`${s.id}.jpg`) };
    }));
  }

  async handle(req, res) {
    // Other websites must not read your pictures or press "go back": check the host and a secret token.
    if (![`127.0.0.1:${this.port}`, `localhost:${this.port}`].includes(req.headers.host)) return send(res, 403, { error: 'Forbidden' });
    const { pathname } = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && pathname === '/') return send(res, 200, this.page, 'text/html; charset=utf-8');
    if (req.method === 'GET' && pathname === '/api/list') return send(res, 200, { url: this.url, root: this.root, warnings: this.warnings(), items: await this.list() });
    const shot = pathname.match(/^\/shot\/([0-9a-f]{40}(?:-\d{1,3})?)\.jpg$/);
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
    clearTimeout(this.idle);
    if (this.locked) { await rm(this.address, { force: true }); await rm(this.locked, { force: true }); }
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
