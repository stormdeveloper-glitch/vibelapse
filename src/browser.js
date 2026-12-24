// Drives the Chrome, Edge or Chromium that is already installed, over a private pipe (no open debugging port).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const TALLEST = 10000; // shortcut: longer pages are cut here, raise it if someone needs more
const LOCAL = /^(localhost|.+\.localhost|127\.0\.0\.1|\[::1\])$/;
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

export function findBrowser(env = process.env, platform = process.platform) {
  if (env.CHROME_PATH) return env.CHROME_PATH;
  const win = [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean);
  const mac = ['Google Chrome', 'Microsoft Edge', 'Chromium', 'Brave Browser'];
  const linux = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'];
  const places = platform === 'win32'
    ? ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe'].flatMap((p) => win.map((d) => join(d, p)))
    : platform === 'darwin'
      ? mac.map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`)
      : linux.flatMap((n) => (env.PATH || '').split(delimiter).map((d) => join(d, n)));
  return places.find((p) => existsSync(p));
}

export class Browser {
  constructor(bin) {
    Object.assign(this, { bin, next: 1, calls: new Map(), listeners: new Set() });
  }

  async open() {
    this.profile ||= await mkdtemp(join(tmpdir(), 'vibelapse-'));
    this.closed = false;
    const proc = spawn(this.bin, ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${this.profile}`, '--no-first-run',
      '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;
    const gone = (why) => {
      if (this.proc !== proc) return;
      this.closed = true;
      for (const c of this.calls.values()) c.reject(new Error(why));
      this.calls.clear();
    };
    proc.on('error', (e) => gone(`Could not start the browser: ${e.message}`));
    proc.on('exit', () => gone('The browser closed'));
    proc.stdio[3].on('error', () => {});
    let buffer = '';
    proc.stdio[4].setEncoding('utf8').on('error', () => {}).on('data', (chunk) => {
      const parts = (buffer + chunk).split('\0');
      buffer = parts.pop();
      parts.forEach((p) => this.receive(JSON.parse(p)));
    });
    await this.send('Browser.getVersion');
  }

  receive(msg) {
    if (!msg.id) { this.listeners.forEach((f) => f(msg)); return; }
    const call = this.calls.get(msg.id);
    this.calls.delete(msg.id);
    if (msg.error) call?.reject(new Error(msg.error.message)); else call?.resolve(msg.result);
  }

  send(method, params = {}, sessionId = undefined) {
    if (this.closed) return Promise.reject(new Error('The browser closed'));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.calls.delete(id); reject(new Error(`${method} took too long`)); }, 20000);
      this.calls.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.proc.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  /**
   * Saves a picture of the page once it has stopped changing, and returns the errors the page reported.
   * `wait` is an extra pause in ms, `still` is how long nothing may change, `patience` is when to give up on a page that keeps moving.
   */
  async shoot(url, file, { width = 1280, height = 800, full = true, wait: pause = 0, still = 1200, patience = 8000 } = {}) {
    if (!this.proc || this.closed) await this.open();
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const on = (method, params) => this.send(method, params, sessionId);
    const errors = [], requests = new Map();
    let loaded;
    const load = new Promise((r) => { loaded = r; });
    const listen = ({ method, params, sessionId: from }) => {
      if (from !== sessionId) return;
      if (method === 'Page.loadEventFired') loaded();
      if (method === 'Page.javascriptDialogOpening') on('Page.handleJavaScriptDialog', { accept: params.type !== 'confirm' }).catch(() => {}); // alert() would freeze the page
      if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') errors.push(params.args.map((a) => a.value ?? a.description ?? '').join(' '));
      if (method === 'Network.requestWillBeSent' && params.type !== 'EventSource') requests.set(params.requestId, params.request.url);
      if (method === 'Network.responseReceived' && params.response.status >= 400) {
        const { status, url: at } = params.response;
        if (params.type === 'Document') errors.push(`The page answered with HTTP ${status}`);
        // a 401 is how most sites learn that nobody is signed in, and browsers ask for favicon.ico on their own
        else if (status !== 401 && !at.endsWith('/favicon.ico')) errors.push(`HTTP ${status} for ${at.split('?')[0]}`);
      }
      if (method === 'Network.loadingFailed') {
        const at = requests.get(params.requestId);
        if (at && !params.canceled && params.type !== 'Document' && params.errorText !== 'net::ERR_ABORTED') errors.push(`Could not load ${at.split('?')[0]} (${params.errorText})`);
      }
      if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') requests.delete(params.requestId);
    };
    this.listeners.add(listen);
    try {
      await Promise.all([on('Page.enable'), on('Runtime.enable'), on('Network.enable'),
        on('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 }),
        on('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })]); // decoration that never stops would look like a change every time
      if (LOCAL.test(new URL(url).hostname)) await on('Security.setIgnoreCertificateErrors', { ignore: true }); // local HTTPS signs its own certificate
      const { errorText } = await on('Page.navigate', { url });
      if (errorText) throw Object.assign(new Error(`Could not open ${url} (${errorText})`), { down: true });
      await Promise.race([load, wait(15000)]);
      await wait(pause);
      const settled = async () => { // nothing on its way and the same picture for a while
        const end = Date.now() + patience;
        for (let last = '', since = 0; Date.now() < end; await wait(Math.min(still, 300))) {
          const { data } = await on('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale: 0.25 } });
          if (data !== last || requests.size) { last = data; since = Date.now(); } else if (Date.now() - since >= still) return true;
        }
        return false;
      };
      let calm = await settled();
      if (full) { // scroll through once, so that lazy pictures load and sections that appear on scroll are there
        await on('Runtime.evaluate', { awaitPromise: true, expression: `(async () => {
          for (let y = innerHeight; y < Math.min(document.documentElement.scrollHeight, ${TALLEST}); y += innerHeight) {
            scrollTo({ top: y, behavior: 'instant' }); await new Promise((r) => setTimeout(r, 120));
          }
          if (scrollY) { await new Promise((r) => setTimeout(r, 800)); scrollTo({ top: 0, behavior: 'instant' }); } // let the last section finish appearing
        })()` }).catch(() => {}); // the page may navigate meanwhile
        if (calm) calm = await settled();
      }
      const overlay = await on('Runtime.evaluate', { returnByValue: true, expression: "document.querySelector('vite-error-overlay')?.shadowRoot?.querySelector('.message-body')?.textContent || ''" });
      if (overlay.result.value) errors.push(overlay.result.value);
      const blank = await on('Runtime.evaluate', { returnByValue: true, expression: "!document.body?.innerText.trim() && ![...document.querySelectorAll('img,svg,canvas,video,iframe,object,embed,input,button')].some((e) => e.getClientRects().length)" });
      if (blank.result.value) errors.unshift('The page is blank');
      const { cssContentSize: all, cssLayoutViewport: screen } = await on('Page.getLayoutMetrics');
      const clip = { x: 0, y: 0, width: screen.clientWidth, height: full ? Math.max(screen.clientHeight, Math.min(Math.ceil(all.height), TALLEST)) : screen.clientHeight, scale: 1 };
      const { data } = await on('Page.captureScreenshot', { format: 'jpeg', quality: 82, clip, captureBeyondViewport: full });
      await writeFile(file, Buffer.from(data, 'base64'));
      return { errors: [...new Set(errors.map((e) => String(e).slice(0, 300)))].slice(0, 10), moving: !calm, screen: screen.clientHeight };
    } finally {
      this.listeners.delete(listen);
      await this.send('Target.closeTarget', { targetId }).catch(() => {});
    }
  }

  /** How much two pictures differ: the share in percent and the boxes [x, y, width, height] around the differences. */
  async compare(before, after) {
    if (!this.proc || this.closed) await this.open();
    const [a, b] = await Promise.all([before, after].map(async (f) => `data:image/jpeg;base64,${await readFile(f, 'base64')}`));
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    try {
      const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
      const { result, exceptionDetails } = await this.send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(${difference})('${a}', '${b}')` }, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
      return result.value;
    } finally {
      await this.send('Target.closeTarget', { targetId }).catch(() => {});
    }
  }

  /** Quits the browser to free its memory. The next picture starts it again. */
  async sleep() {
    if (!this.proc || this.closed) return;
    const exit = new Promise((r) => { this.proc.once('exit', r); });
    this.send('Browser.close').catch(() => {});
    await Promise.race([exit, wait(3000)]);
    this.proc.kill();
  }

  async close() {
    await this.sleep();
    if (this.profile) await rm(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

/** Runs inside the browser, which already knows how to read pictures. Compares squares of 16 pixels, so small JPEG noise does not count. */
async function difference(a, b) {
  const CELL = 16;
  const images = await Promise.all([a, b].map(async (src) => { const i = new Image(); i.src = src; await i.decode(); return i; }));
  const width = Math.max(...images.map((i) => i.width)), height = Math.max(...images.map((i) => i.height));
  const [p, q] = images.map((i) => {
    const c = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    c.drawImage(i, 0, 0);
    return c.getImageData(0, 0, width, height).data;
  });
  const far = (m, i, n, j) => Math.abs(m[i] - n[j]) + Math.abs(m[i + 1] - n[j + 1]) + Math.abs(m[i + 2] - n[j + 2]) + Math.abs(m[i + 3] - n[j + 3]) > 30;
  const gone = (m, n, x, y) => { // not even one pixel further: browsers often draw the same thing a hair to the side
    for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
      for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) if (!far(m, (y * width + x) * 4, n, (ny * width + nx) * 4)) return false;
    }
    return true;
  };
  const cols = Math.ceil(width / CELL), rows = Math.ceil(height / CELL), hits = new Uint8Array(cols * rows);
  for (let y = 0, k = 0; y < height; y++) {
    for (let x = 0; x < width; x++, k += 4) {
      if (far(p, k, q, k) && (gone(p, q, x, y) || gone(q, p, x, y))) {
        const c = Math.floor(y / CELL) * cols + Math.floor(x / CELL);
        if (hits[c] < 8) hits[c]++;
      }
    }
  }
  const boxes = [];
  let count = 0;
  for (let start = 0; start < hits.length; start++) {
    if (hits[start] < 8) continue;
    let left = cols, top = rows, right = 0, bottom = 0;
    const todo = [start];
    hits[start] = 0;
    while (todo.length) { // neighbours up to two squares away belong to the same box
      const c = todo.pop(), x = c % cols, y = (c - x) / cols;
      count++;
      left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
      for (let ny = Math.max(0, y - 2); ny <= Math.min(rows - 1, y + 2); ny++) {
        for (let nx = Math.max(0, x - 2); nx <= Math.min(cols - 1, x + 2); nx++) {
          if (hits[ny * cols + nx] === 8) { hits[ny * cols + nx] = 0; todo.push(ny * cols + nx); }
        }
      }
    }
    boxes.push([left * CELL, top * CELL, Math.min(width, (right + 1) * CELL) - left * CELL, Math.min(height, (bottom + 1) * CELL) - top * CELL]);
  }
  return { changed: Math.ceil(count / (cols * rows) * 1000) / 10, boxes: boxes.sort((m, n) => n[2] * n[3] - m[2] * m[3]).slice(0, 12) };
}
