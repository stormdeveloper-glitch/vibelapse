// Drives the Chrome, Edge or Chromium that is already installed, over a private pipe (no open debugging port).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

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
  constructor(bin, { width = 1280, height = 800 } = {}) {
    Object.assign(this, { bin, width, height, next: 1, calls: new Map(), listeners: new Set() });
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

  /** Saves a picture of the page and returns the errors the page reported. */
  async shoot(url, file, settle = 1000) {
    if (!this.proc || this.closed) await this.open();
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const on = (method, params) => this.send(method, params, sessionId);
    const errors = [];
    let loaded;
    const load = new Promise((r) => { loaded = r; });
    const listen = ({ method, params, sessionId: from }) => {
      if (from !== sessionId) return;
      if (method === 'Page.loadEventFired') loaded();
      if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') errors.push(params.args.map((a) => a.value ?? a.description ?? '').join(' '));
      if (method === 'Network.responseReceived' && params.type === 'Document' && params.response.status >= 400) errors.push(`The page answered with HTTP ${params.response.status}`);
    };
    this.listeners.add(listen);
    try {
      await Promise.all([on('Page.enable'), on('Runtime.enable'), on('Network.enable'),
        on('Emulation.setDeviceMetricsOverride', { width: this.width, height: this.height, deviceScaleFactor: 1, mobile: this.width < 768 })]);
      const { errorText } = await on('Page.navigate', { url });
      if (errorText) throw new Error(`Could not open ${url} (${errorText})`);
      await Promise.race([load, wait(15000)]);
      await wait(settle); // data loading and entrance animations
      const overlay = await on('Runtime.evaluate', { returnByValue: true, expression: "document.querySelector('vite-error-overlay')?.shadowRoot?.querySelector('.message-body')?.textContent || ''" });
      if (overlay.result.value) errors.push(overlay.result.value);
      const { data } = await on('Page.captureScreenshot', { format: 'jpeg', quality: 82 });
      await writeFile(file, Buffer.from(data, 'base64'));
      return errors.map((e) => String(e).slice(0, 300)).slice(0, 10);
    } finally {
      this.listeners.delete(listen);
      await this.send('Target.closeTarget', { targetId }).catch(() => {});
    }
  }

  async close() {
    if (this.proc && !this.closed) {
      const exit = new Promise((r) => { this.proc.once('exit', r); });
      this.send('Browser.close').catch(() => {});
      await Promise.race([exit, wait(3000)]);
      this.proc.kill();
    }
    if (this.profile) await rm(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}
