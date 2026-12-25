// Drives the Chrome, Edge or Chromium that is already installed, over a private pipe (no open debugging port).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { SUSPECT, leaks } from './secrets.js';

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

  /** Starts the browser if it is not running, once, even for several pictures at the same time. */
  async ready() {
    if (this.proc && !this.closed && !this.opening) return;
    this.opening ||= this.open().finally(() => { this.opening = null; });
    await this.opening;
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

  /** Opens the address in a tab of its own, listens for errors, and closes the tab after `use`. */
  async tab(url, { width = 1280, height = 800, browserContextId }, use) {
    await this.ready();
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const on = (method, params) => this.send(method, params, sessionId);
    const errors = [], requests = new Map();
    let loaded = () => {};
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
    const go = async () => {
      const load = new Promise((r) => { loaded = r; });
      const { errorText } = await on('Page.navigate', { url });
      if (errorText) throw Object.assign(new Error(`Could not open ${url} (${errorText})`), { down: true });
      await Promise.race([load, new Promise((r) => { setTimeout(r, 15000).unref(); })]); // must not keep the program open
    };
    try {
      await Promise.all([on('Page.enable'), on('Runtime.enable'), on('Network.enable'),
        on('Emulation.setFocusEmulationEnabled', { enabled: true }), // of two open tabs one counts as hidden, and a hidden page draws no animation or 3D
        on('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 768 }),
        on('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })]); // decoration that never stops would look like a change every time
      if (LOCAL.test(new URL(url).hostname)) await on('Security.setIgnoreCertificateErrors', { ignore: true }); // local HTTPS signs its own certificate
      return await use({ on, go, errors, requests, sessionId });
    } finally {
      this.listeners.delete(listen);
      await this.send('Target.closeTarget', { targetId }).catch(() => {});
    }
  }

  /**
   * Saves a picture of the page once it has stopped changing, and returns the errors the page reported.
   * `wait` is an extra pause in ms, `still` is how long nothing may change, `patience` is when to give up on a page that keeps moving.
   */
  shoot(url, file, { width = 1280, height = 800, full = true, wait: pause = 0, still = 1200, patience = 8000 } = {}) {
    let workers;
    return this.tab(url, { width, height }, async ({ on, go, errors, requests, sessionId }) => {
      const inside = new Set([sessionId]), images = new Set(), files = new Map(), searches = [], suspects = [];
      workers = ({ method, params, sessionId: from }) => { // what workers load belongs to the page too, 3D models for example
        if (!inside.has(from)) return;
        if (method === 'Target.attachedToTarget') {
          inside.add(params.sessionId);
          this.send('Network.enable', {}, params.sessionId).catch(() => {}).then(() => this.send('Runtime.runIfWaitingForDebugger', {}, params.sessionId)).catch(() => {});
        }
        if (method === 'Network.requestWillBeSent' && params.type === 'Image') images.add(params.requestId);
        if (method === 'Network.responseReceived' && /html|javascript|json|x-component|text\/plain/.test(params.response.mimeType)) files.set(params.requestId, params.response.url.split('?')[0]);
        if (method === 'Network.loadingFinished' && files.has(params.requestId)) { // searched inside the browser, so big files are not copied
          const at = files.get(params.requestId);
          searches.push(this.send('Network.searchInResponseBody', { requestId: params.requestId, query: SUSPECT, caseSensitive: true, isRegex: true }, from)
            .then(({ result }) => { for (const { lineContent: text } of result) suspects.push({ text, at }); }).catch(() => {})); // the browser may have dropped it already
        }
        if (from === sessionId) return;
        if (method === 'Network.requestWillBeSent' && params.type !== 'EventSource') requests.set(params.requestId, params.request.url);
        if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') requests.delete(params.requestId);
      };
      this.listeners.add(workers);
      await on('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      await go();
      await wait(pause);
      const settled = async (still) => { // nothing on its way and the same picture for a while
        const start = Date.now();
        for (let last = '', since = 0, busy = 0; Date.now() - start < patience + Math.min(busy, patience * 2); await wait(Math.min(still, 100))) {
          const asked = Date.now(); // a page that is busy, unpacking a 3D model for example, also stands still: that time does not count
          await on('Runtime.evaluate', { awaitPromise: true, expression: 'new Promise((r) => { requestAnimationFrame(() => setTimeout(r)); })' }).catch(() => {});
          busy += Date.now() - asked;
          since += Date.now() - asked;
          const { data } = await on('Page.captureScreenshot', { format: 'jpeg', quality: 50 }); // without `clip`, which makes it 15 times slower
          if (data !== last || requests.size) { last = data; since = Date.now(); } else if (Date.now() - since >= still) return true;
        }
        return false;
      };
      // parts marked with content-visibility: auto stay empty outside the screen, also in a picture of the whole page
      const show = () => on('Runtime.evaluate', { expression: "for (const e of document.querySelectorAll('*')) if (getComputedStyle(e).contentVisibility === 'auto') e.style.setProperty('content-visibility', 'visible', 'important')" }).catch(() => {});
      let calm = await settled(still);
      if (full) {
        const before = new Set(requests.keys());
        await show();
        // scroll through once, so that lazy pictures load and sections that appear on scroll are there
        await on('Runtime.evaluate', { awaitPromise: true, expression: `(async () => {
          for (let y = innerHeight; y < Math.min(document.documentElement.scrollHeight, ${TALLEST}); y += innerHeight) {
            scrollTo({ top: y, behavior: 'instant' });
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); // a busy page draws late, and what was never drawn is never loaded
            await new Promise((r) => setTimeout(r, 120));
          }
          if (scrollY) { await new Promise((r) => setTimeout(r, 800)); scrollTo({ top: 0, behavior: 'instant' }); } // let the last section finish appearing
        })()` }).catch(() => {}); // the page may navigate meanwhile
        await show(); // what was added on the way
        if (calm) calm = await settled(Math.min(still, 500));
        else { // it never stands still, but the pictures that scrolling asked for can still arrive
          const end = Date.now() + patience;
          for (let since = Date.now(); Date.now() < end && Date.now() - since < 500; await wait(100)) if ([...requests.keys()].some((id) => !before.has(id))) since = Date.now();
        }
      }
      const overlay = await on('Runtime.evaluate', { returnByValue: true, expression: "document.querySelector('vite-error-overlay')?.shadowRoot?.querySelector('.message-body')?.textContent || ''" });
      if (overlay.result.value) errors.push(overlay.result.value);
      const blank = await on('Runtime.evaluate', { returnByValue: true, expression: "!document.body?.innerText.trim() && ![...document.querySelectorAll('img,svg,canvas,video,iframe,object,embed,input,button')].some((e) => e.getClientRects().length)" });
      if (blank.result.value) errors.unshift('The page is blank');
      const { cssContentSize: all, cssLayoutViewport: screen } = await on('Page.getLayoutMetrics');
      const clip = { x: 0, y: 0, width: screen.clientWidth, height: full ? Math.max(screen.clientHeight, Math.min(Math.ceil(all.height), TALLEST)) : screen.clientHeight, scale: 1 };
      const late = [...images].filter((id) => requests.has(id)).length; // still on their way
      const { data } = await on('Page.captureScreenshot', { format: 'jpeg', quality: 82, clip, captureBeyondViewport: full });
      await writeFile(file, Buffer.from(data, 'base64'));
      await Promise.all(searches);
      // the first of the sorted files only: a changing list would look like a new error every time
      errors.unshift(...[...leaks(suspects)].map(([kind, places]) => `Secret visible to every visitor: ${kind} in ${[...places].sort()[0]}`));
      return { errors: [...new Set(errors.map((e) => String(e).slice(0, 300)))].slice(0, 10), moving: !calm, late, screen: screen.clientHeight };
    }).finally(() => this.listeners.delete(workers));
  }

  /**
   * Fills in the forms and presses the buttons, and returns the errors that follow.
   * Requests that send data are held back. GET requests go through, so a button that changes something with GET does change it.
   */
  async press(url, { width = 1280, height = 800, wait: pause = 0, most = 20 } = {}) {
    await this.ready();
    const { browserContextId } = await this.send('Target.createBrowserContext'); // what the buttons store must not show up in the pictures
    return this.tab(url, { width, height, browserContextId }, async ({ on, go, errors, requests, sessionId }) => {
      let sent = false, moved = false, armed = true, end;
      const inside = new Set([sessionId]); // the page and its workers and frames
      const guard = (session) => this.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, session);
      const stop = () => { if (!sent) end = errors.length; sent = true; }; // errors after this are only about the missing answer
      const hold = ({ method, params, sessionId: from }) => {
        if (!inside.has(from)) return;
        const say = (m, p) => this.send(m, p, from).catch(() => {});
        if (method === 'Target.attachedToTarget') {
          const child = params.sessionId;
          inside.add(child);
          this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, child).catch(() => {});
          guard(child).catch(() => {}).then(() => this.send('Runtime.runIfWaitingForDebugger', {}, child)).catch(() => {});
        }
        if (method === 'Fetch.requestPaused') {
          if (['GET', 'HEAD', 'OPTIONS'].includes(params.request.method)) say('Fetch.continueRequest', { requestId: params.requestId });
          else if (!armed) say('Fetch.continueRequest', { requestId: params.requestId }); // the page does this on every visit
          else { // stopped at once, because Chrome lets waiting requests go when the tab closes
            stop();
            say('Fetch.failRequest', { requestId: params.requestId, errorReason: 'Aborted' });
          }
        }
        if (method === 'Runtime.bindingCalled' && params.name === 'vibelapseSent') stop();
        if (method === 'Page.frameRequestedNavigation' || method === 'Page.navigatedWithinDocument') moved = true;
      };
      this.listeners.add(hold);
      try {
        await guard(sessionId);
        await on('Network.setBypassServiceWorker', { bypass: true }); // its requests would not pass through here
        await on('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
        await on('Runtime.addBinding', { name: 'vibelapseSent' });
        const run = async (code) => (await on('Runtime.evaluate', { returnByValue: true, awaitPromise: true, expression: code })).result.value;
        const fresh = async () => {
          await on('Page.navigate', { url: 'about:blank' }); // still guarded, so nothing is sent on the way out
          await on('Storage.clearDataForOrigin', { origin: new URL(url).origin, storageTypes: 'all' });
          await on('Network.clearBrowserCookies');
          armed = sent = moved = false;
          await go();
          await wait(pause + 300);
          for (let k = 0; requests.size && k < 30; k++) await wait(100);
          armed = true;
          return run(`(${prepare})()`);
        };
        let names = await fresh(), clean = true, pressed = 0;
        const found = [], total = Math.min(names.length, most);
        for (let n = 0; n < total; n++) {
          let at = await run(`vibelapseFind(${n})`).catch(() => null);
          if (!at && !clean) { names = await fresh(); clean = true; at = await run(`vibelapseFind(${n})`).catch(() => null); }
          if (!at) continue; // hidden or covered from the start
          const name = names[n], before = errors.length;
          sent = moved = false; end = undefined;
          for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await on('Input.dispatchMouseEvent', { type, ...at, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
          for (let k = 0; k < 6 && !sent; k++) await wait(50);
          pressed++;
          clean = false;
          for (const e of errors.slice(before, end)) if (!errors.slice(0, before).includes(e)) found.push(`Pressing "${name}": ${String(e).slice(0, 260)}`);
          if ((sent || moved) && n + 1 < total) { names = await fresh(); clean = true; }
        }
        return { pressed, left: names.length - total, errors: [...new Set(found)].slice(0, 10) };
      } finally { this.listeners.delete(hold); }
    }).finally(() => this.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {}));
  }

  /** How much two pictures differ: the share in percent and the boxes [x, y, width, height] around the differences. */
  async compare(before, after) {
    await this.ready();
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
    if (!this.closed) this.proc.kill('SIGKILL');
    await exit; // or the next picture would be asked from a browser that is about to end
  }

  async close() {
    await this.sleep();
    if (this.profile) await rm(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

/** Runs inside the page: fills in the empty fields, stops WebSocket messages and pop-up windows, and lists what can be pressed. */
function prepare() {
  WebSocket.prototype.send = () => window.vibelapseSent('');
  if (window.WebTransport) window.WebTransport = undefined;
  window.open = () => null;
  const sample = { email: 'test@example.com', password: 'Test-12345', number: '1', tel: '+12025550123', url: 'https://example.com', date: '2030-01-15', time: '12:00', month: '2030-01', week: '2030-W03', 'datetime-local': '2030-01-15T12:00', text: 'Test', search: 'Test' };
  for (const e of document.querySelectorAll('input, textarea, select')) {
    if (e.disabled || e.readOnly) continue;
    if (e.type === 'checkbox') { if (e.required && !e.checked) e.click(); continue; }
    const value = e.tagName === 'SELECT' ? [...e.options].find((o) => o.value && !o.disabled)?.value : e.tagName === 'TEXTAREA' ? 'Test' : e.type === 'number' && e.min ? e.min : sample[e.type];
    if (e.value || !value) continue;
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, value); // React only notices the original setter
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const all = [...document.querySelectorAll('button, [role=button], [role=tab], summary, input[type=submit], input[type=button], a[href^="#"]')]
    .filter((e) => !e.disabled && e.getAttribute('aria-disabled') !== 'true' && e.checkVisibility({ visibilityProperty: true }));
  window.vibelapseFind = (n) => { // where to press, or nothing if something else is in the way
    const e = all[n];
    if (!e?.isConnected) return null;
    e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const b = e.getBoundingClientRect(), x = b.x + b.width / 2, y = b.y + b.height / 2, top = document.elementFromPoint(x, y);
    return b.width && top && (e.contains(top) || top.contains(e)) ? { x, y } : null;
  };
  return all.map((e) => (e.getAttribute('aria-label') || e.innerText || e.value || e.title || e.id || 'button without a name').trim().replace(/\s+/g, ' ').slice(0, 40));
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
