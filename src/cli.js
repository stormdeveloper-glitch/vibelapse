#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { parse, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { App, answers } from './app.js';
import { findBrowser } from './browser.js';
import { back, list } from './commands.js';

const HELP = `vibelapse - a visual time machine for AI-coded websites

Usage: vibelapse [address] [more pages] [options]   Watch this project and open the timeline
       vibelapse list                  Show the last snapshots as text
       vibelapse back <id>             Go back to a snapshot

  address          Your running site, for example http://localhost:3000
                   Left out: looks at common dev server ports and asks
  more pages       Other pages to photograph, for example: about pricing
Options:
  --dir <folder>   Project folder (default: the current one)
  --size <WxH>     Picture size (default: 1280x800)
  --no-phone       Do not take the extra phone pictures (390x844)
  --first-screen   Photograph only the top of each page, not all of it
  --wait <seconds> Wait longer before each picture, for example for an intro
  --port <number>  Port of the timeline page (default: 4900)
  --no-open        Do not open the timeline in your browser
  --help           Show this text`;
const PORTS = [5173, 3000, 3001, 8080, 4200, 4321, 8000, 5000];

const fail = (text) => { console.error(text); process.exit(1); };
const title = (url) => fetch(url, { signal: AbortSignal.timeout(3000) }).then((r) => r.text()).then((t) => t.match(/<title[^>]*>([^<]*)/i)?.[1].replace(/\s+/g, ' ').trim().slice(0, 60), () => '');

let args;
try {
  args = parseArgs({ allowPositionals: true, options: { dir: { type: 'string', default: '.' }, size: { type: 'string', default: '1280x800' },
    port: { type: 'string', default: '4900' }, 'no-open': { type: 'boolean' },
    'no-phone': { type: 'boolean' }, 'first-screen': { type: 'boolean' }, wait: { type: 'string', default: '0' }, help: { type: 'boolean', short: 'h' } } });
} catch (e) { fail(`${e.message}\n\n${HELP}`); }
const { values: opt, positionals } = args;
if (opt.help) { console.log(HELP); process.exit(0); }

const root = resolve(opt.dir);
if (root === homedir() || root === parse(root).root) fail('Run vibelapse inside a project folder, not your home folder or a whole disk.');
const [, width, height] = (opt.size.match(/^(\d{3,4})x(\d{3,4})$/) || fail('--size must look like 1280x800')).map(Number);
const port = Number(opt.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port must be a number from 1 to 65535');
const pause = Number(opt.wait);
if (!(pause >= 0 && pause <= 30)) fail('--wait must be a number of seconds from 0 to 30');
if (spawnSync('git', ['--version'], { windowsHide: true }).status !== 0) fail('vibelapse needs Git. Get it at https://git-scm.com');
if (['list', 'back'].includes(positionals[0])) {
  try { console.log(await (positionals[0] === 'list' ? list(root) : back(root, positionals[1]))); } catch (e) { fail(e.message); }
  process.exit(0);
}
const bin = findBrowser() || fail('vibelapse needs Chrome, Edge or Chromium. If it is installed somewhere unusual, set CHROME_PATH.');

let url = positionals[0];
if (url && !/^https?:\/\//.test(url)) url = `http://${url}`;
if (url && !URL.canParse(url)) fail(`This is not an address: ${positionals[0]}`);
if (!url) {
  const found = await Promise.all(PORTS.map((p) => answers(`http://localhost:${p}`)));
  const sites = PORTS.filter((_, k) => found[k]).map((p) => `http://localhost:${p}`);
  if (!sites.length) fail('No running site found. Start your dev server first, or give its address: vibelapse http://localhost:3000');
  // the site on a common port may belong to another project, so never guess
  const names = await Promise.all(sites.map(title));
  const menu = sites.map((s, k) => `  ${k + 1}. ${s}${names[k] ? `  "${names[k]}"` : ''}`).join('\n');
  if (!process.stdin.isTTY) fail(`Found:\n${menu}\nSay which one belongs to ${root}, for example: vibelapse ${sites[0]}`);
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const reply = (await ask.question(`Which site belongs to ${root}?\n${menu}\nNumber${sites.length === 1 ? ' (Enter = 1)' : ''}, or anything else to stop: `)).trim();
  ask.close();
  url = sites[(reply || (sites.length === 1 ? '1' : '')) - 1] || fail('Stopped. Give the address yourself: vibelapse http://localhost:3000');
}

const paths = positionals.slice(1).map((p) => { // "about" and "/about" are the same page
  const at = /^https?:\/\//.test(p) ? p : `/${p.replace(/^\/+/, '')}`;
  return URL.canParse(at, url) ? new URL(at, url).href : fail(`This is not a page: ${p}`);
});

const app = new App({ root, url, bin, port, paths, size: { width, height }, phone: !opt['no-phone'], shooting: { full: !opt['first-screen'], wait: pause * 1000 }, log: (t) => console.log(`${new Date().toLocaleTimeString('en-GB')}  ${t}`) });
let stopping = false;
const stop = async () => { if (stopping) process.exit(1); stopping = true; await app.stop(); process.exit(0); };
process.on('SIGINT', stop).on('SIGTERM', stop);

console.log(`Watching ${root}\nTaking pictures of ${[url, ...paths].join(', ')}`);
try { await app.start(); } catch (e) {
  await app.stop();
  fail(e.code === 'EADDRINUSE' ? `Port ${port} is busy. Is vibelapse already running? Otherwise pick another one with --port.` : e.message);
}
const page = `http://localhost:${app.port}`;
console.log(`Timeline: ${page}\nPress Ctrl+C to stop. Your snapshots stay in .vibelapse`);
if (!opt['no-open']) {
  const opener = { win32: 'explorer.exe', darwin: 'open' }[process.platform] || 'xdg-open';
  spawn(opener, [page], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}
