// Watches the project, takes the pictures and serves the timeline page.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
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

export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

export class App {
  constructor({ root, url, bin, port = 4900, paths = [], size = { width: 1280, height: 800 }, phone = false, quiet = 2000, shooting = {}, press = false, keep = 200, log = () => {} }) {
    Object.assign(this, { root, url, port, quiet, shooting, press, keep, log, token: randomBytes(16).toString('hex'), queue: Promise.resolve() });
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
        if (again || (pid && alive(pid))) throw new Error(`vibelapse already watches this folder. Use that one, or stop it first: vibelapse stop\nIf you are sure it is not running, delete ${file}`);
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
    const id = await this.run(async () => { await this.store.init(); return this.store.save('Start'); });
    this.warn();
    const first = id && this.run(async () => { await this.picture(id); await this.tidy(); });
    await writeFile(this.address, JSON.stringify({ port: this.port, token: this.token }), { mode: 0o600 }); // from here on agents are heard, also while the first picture is taken
    await first;
    this.loop();
  }

  /** One job at a time: a picture, a save and a restore must not overlap. */
  run(job) {
    const result = this.queue.then(job);
    this.queue = result.catch(() => {});
    return result;
  }

  async loop() {
    let pending = '', since = 0, took = 0;
    while (!this.stopped) {
      await new Promise((r) => { this.wake = r; this.timer = setTimeout(r, Math.max(POLL, took * 8)); }); // a very large project is checked less often
      if (this.stopped) return;
      await this.run(async () => {
        const start = Date.now(), tree = await this.store.tree();
        took = Date.now() - start;
        if (tree === this.store.saved) { pending = ''; await this.retry(); return; }
        if (tree !== pending) { pending = tree; since = Date.now(); return; }
        if (Date.now() - since >= this.quiet) await this.record('Change'); // files have been still for a moment: the edit is finished
      }).catch((e) => this.log(`Skipped a check: ${e.message.split('\n')[0]}`));
    }
  }

  async record(label) {
    const id = await this.store.save(label, label === 'Change' ? await this.asked() : '');
    this.warn();
    if (id) { await this.picture(id); await this.tidy(); }
  }

  /** For agents: finishes the newest version now, instead of waiting for the files to be still, and judges it. */
  async check() {
    await this.record('Change');
    if (this.retake) { this.tried = 0; await this.retry(); }
    const all = await this.list(), last = all.at(-1), errors = last.errors || [];
    // one request can become several versions, so compare with how things were before the request
    const first = last.asked ? all.findLastIndex((s) => s.asked !== last.asked) + 1 : all.length - 1;
    const before = all.slice(0, first).filter((s) => s.views && !s.mixed).slice(-5); // a mixed picture may already show the new work; several, because a slow error can miss a picture
    const plain = (text) => text.replace(/\s+/g, ' ').trim(), asked = plain(await this.asked());
    const seen = (s, e) => s.errors?.includes(e);
    return { ...last, errors, new_errors: errors.filter((e) => !before.some((s) => seen(s, e))), returned_errors: errors.filter((e) => before.some((s) => seen(s, e)) && !seen(before.at(-1), e)), worked_before: before.length > 0, changed_now: !asked || plain(last.asked) === asked, warnings: this.warnings() };
  }

  warnings() {
    const { nested, unread, big, purged } = this.store;
    return [purged?.length && `Older snapshots held secrets, which are removed now: ${purged.join(', ')}`,
      big?.length && `Not saved, because these files are larger than 20 MB: ${big.join(', ')}`,
      nested?.length && `Not saved, because these folders have their own Git: ${nested.join(', ')}`,
      unread?.length && `Not saved, because another program is using them: ${unread.join(', ')}`].filter(Boolean);
  }

  warn() { // each one once
    const now = this.warnings();
    for (const w of now) if (!this.told?.includes(w)) this.log(w);
    this.told = now;
  }

  async picture(id, again = false) {
    let info;
    this.retake = null;
    clearTimeout(this.idle);
    try {
      const views = [], errors = new Map();
      for (let k = 0; k < this.views.length; k += 2) { // two at a time: most of it is waiting for the page
        const done = await Promise.allSettled(this.views.slice(k, k + 2).map(({ url, width, height }, j) => this.browser.shoot(url, this.shot(id, k + j), { width, height, ...this.shooting })));
        const failed = done.find((d) => d.status === 'rejected');
        if (failed) throw failed.reason;
        for (const [j, { value: { errors: found, ...rest } }] of done.entries()) {
          const { name, width } = this.views[k + j];
          for (const e of found) errors.set(e, [...(errors.get(e) || []), name]);
          views.push({ name, width, ...rest });
        }
      }
      info = { views, errors: [...errors].map(([e, names]) => (names.length < this.views.length ? `${e} (${names.join(', ')})` : e)) };
      const same = async () => await this.store.tree() === this.store.saved;
      if (!await same()) info.mixed = true; // the picture may show newer code than this version
      else if (this.press) {
        const { pressed, errors: found } = await this.buttons();
        if (await same()) { info.pressed = pressed; info.errors.push(...found); } // otherwise they may belong to the next version
      }
      await this.measure(id, views).catch((e) => this.log(`Could not compare the pictures: ${e.message}`));
    } catch (e) {
      info = { errors: [], missing: e.message, down: !!e.down }; // the code is saved even when the site is down
      if (e.down || !again) this.retake = id; // anything else, such as a busy computer, gets one more try
    }
    await writeFile(join(this.store.shots, `${id}.json`), JSON.stringify(info));
    this.idle = setTimeout(() => this.run(() => this.browser.sleep()), IDLE);
    this.idle.unref();
    const most = Math.max(...(info.views || []).map((v) => v.changed ?? -1));
    this.log(info.missing ? `Saved, but no picture: ${info.missing}` : `Saved ${info.views.length > 1 ? `${info.views.length} pictures` : 'a picture'}${most < 0 ? '' : most ? `, up to ${most}% looks different` : ', nothing looks different'}${info.pressed === undefined ? '' : `, pressed ${info.pressed} buttons`}${info.errors.length ? ` (errors on the page: ${info.errors.length})` : ''}`);
  }

  /** Presses the buttons of every page once, at the first size. */
  async buttons() {
    const pages = [...new Map(this.views.map((v) => [v.url, v]).reverse()).values()].reverse();
    const all = { pressed: 0, errors: [] };
    for (const { url, name, width, height } of pages) {
      try {
        const { pressed, left, errors } = await this.browser.press(url, { width, height, wait: this.shooting.wait });
        all.pressed += pressed;
        all.errors.push(...errors.map((e) => (pages.length > 1 ? `${e} (${name})` : e)));
        if (left > 0) this.log(`${name} has more buttons: ${left} of them were not pressed`);
      } catch (e) { this.log(`Could not press the buttons of ${name}: ${e.message}`); }
    }
    return all;
  }

  /** Pictures of old versions take the most room, so only the newest ones are kept. The code of every version stays. */
  async tidy() {
    const fresh = new Set((await this.store.list(this.keep)).map((s) => s.id));
    for (const f of await readdir(this.store.shots)) if (f.endsWith('.jpg') && !fresh.has(f.slice(0, 40))) await rm(join(this.store.shots, f), { force: true });
  }

  /** What you asked your AI for. It counts for an hour, so that a forgotten one does not name later changes. */
  async asked() {
    const file = join(this.store.dir, 'note');
    const at = await stat(file).catch(() => null);
    return at && Date.now() - at.mtimeMs < 3600000 ? readFile(file, 'utf8') : '';
  }

  /** Adds to each view how much it differs from the version before it. */
  async measure(id, views) {
    const all = await this.list();
    const before = all.slice(0, all.findIndex((s) => s.id === id)).findLast((s) => s.views);
    for (const [n, view] of views.entries()) {
      const old = before?.views.findIndex((v) => v.name === view.name && v.width === view.width) ?? -1;
      if (old >= 0) Object.assign(view, { late_before: before.views[old].late }, await this.browser.compare(this.shot(before.id, old), this.shot(id, n)));
    }
  }

  /** Takes the missing picture of the newest version as soon as the site answers again. */
  async retry() {
    if (!this.retake || Date.now() - (this.tried || 0) < RETRY) return;
    this.tried = Date.now();
    if (await answers(this.url)) await this.picture(this.retake, true);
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
      if (!more.waiting && !more.missing && !done.has(`${s.id}.jpg`)) more.missing = 'The picture was removed to save space.';
      return { ...s, files: s.files.slice(0, 50), count: s.files.length, ...more, picture: !more.waiting && !more.missing && done.has(`${s.id}.jpg`) };
    }));
  }

  async handle(req, res) {
    // Other websites must not read your pictures or press "go back": check the host and a secret token.
    if (![`127.0.0.1:${this.port}`, `localhost:${this.port}`].includes(req.headers.host)) return send(res, 403, { error: 'Forbidden' });
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && pathname === '/') return send(res, 200, this.page, 'text/html; charset=utf-8');
    if (req.method === 'GET' && pathname === '/api/list') return send(res, 200, { url: this.url, root: this.root, warnings: this.warnings(), items: await this.list() });
    const shot = pathname.match(/^\/shot\/([0-9a-f]{40}(?:-\d{1,3})?)\.jpg$/);
    if (req.method === 'GET' && shot) {
      const image = await readFile(join(this.store.shots, `${shot[1]}.jpg`)).catch(() => null);
      return image ? send(res, 200, image, 'image/jpeg') : send(res, 404, { error: 'No picture' });
    }
    if (req.method === 'POST' && pathname === '/api/check') {
      if (req.headers['x-vibelapse'] !== this.token) return send(res, 403, { error: 'Forbidden' });
      return send(res, 200, await this.run(() => this.check()));
    }
    if (req.method === 'POST' && pathname === '/api/stop') {
      if (req.headers['x-vibelapse'] !== this.token) return send(res, 403, { error: 'Forbidden' });
      send(res, 200, {});
      return this.quit?.();
    }
    const back = pathname.match(/^\/api\/back\/([0-9a-f]{40})$/);
    if (req.method === 'POST' && back) {
      if (req.headers['x-vibelapse'] !== this.token) return send(res, 403, { error: 'Reload this page and try again' });
      const result = await this.run(() => this.store.back(back[1], searchParams.getAll('only')));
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
