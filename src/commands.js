// "vibelapse list" and "vibelapse back": the timeline for terminals and AI agents.
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { App } from './app.js';

/** Talks to the running vibelapse of this project, or to the saved files if it is not running. */
async function connect(root) {
  const app = new App({ root });
  if (!existsSync(app.store.gitDir)) throw new Error('No snapshots in this folder yet. Start vibelapse here first.');
  try {
    const { port, token } = JSON.parse(await readFile(app.address, 'utf8'));
    const call = async (path, options) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, options);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      return data;
    };
    const { items, root: served } = await call('/api/list');
    if (served === root) return { app, items, back: (id, only) => call(`/api/back/${id}?${new URLSearchParams(only.map((f) => ['only', f]))}`, { method: 'POST', headers: { 'X-Vibelapse': token } }) };
  } catch { /* not running, or the port now belongs to something else */ }
  await app.store.init();
  return { app, items: await app.list(), back: (id, only) => app.store.back(id, only) };
}

export async function list(root, last = 20) {
  const { app, items } = await connect(root);
  return items.slice(-last).map((s) => [
    `${s.id.slice(0, 8)}  ${new Date(s.time).toLocaleString('sv-SE')}  ${s.label}`,
    ...(s.asked ? [`  asked for: ${s.asked.replace(/\s+/g, ' ').slice(0, 200)}`] : []),
    `  files: ${s.files.slice(0, 8).join(', ') || 'none'}${s.count > 8 ? ` and ${s.count - 8} more` : ''}`,
    ...(s.picture ? (s.views || [{ name: '/' }]).map((v, n) => `  picture of ${v.name}: ${app.shot(s.id, n)}${v.changed === undefined ? '' : ` (${v.changed ? `${v.changed}%` : 'nothing'} looks different${v.moving ? ', but the page keeps moving' : ''})`}`)
      : [`  picture: ${s.waiting ? 'not ready yet' : `none (${s.missing || 'not taken'})`}`]),
    ...(s.pressed === undefined ? [] : [`  pressed ${s.pressed} buttons`]),
    ...(s.mixed ? ['  files changed while the pictures were taken, so they may show the next version'] : []),
    ...(s.errors || []).map((e) => `  page error: ${e.split('\n')[0]}`),
  ].join('\n')).join('\n');
}

export async function back(root, start = '', files = []) {
  const { items, back: go } = await connect(root);
  const found = /^[0-9a-f]{6,40}$/.test(start) ? items.filter((s) => s.id.startsWith(start)) : [];
  if (found.length !== 1) throw new Error('Give the id of one snapshot, as shown by: vibelapse list');
  const only = files.map((f) => relative(root, resolve(root, f)).replaceAll('\\', '/'));
  if (only.some((f) => !f || f.startsWith('..'))) throw new Error('Name files or folders inside the project');
  const { id, changed, kept, install } = await go(found[0].id, only);
  const left = kept.length ? `\nLeft as they are, because they are not in the snapshots: ${kept.join(', ')}` : '';
  if (!id) return `${only.length ? 'These files' : 'The files'} already look like this version. Nothing changed.${left}`;
  return `Went back. Files changed: ${changed.join(', ')}\nThe version before this was saved too. To undo, run: vibelapse list${left}${install ? '\nPackages changed: run the install command, for example npm install.' : ''}`;
}

/** Remembers what you asked your AI for, so that the next versions can say it. Without text it reads a Claude Code hook from stdin. */
export async function note(root, text) {
  let asked = text;
  if (!asked && !process.stdin.isTTY) {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const input = Buffer.concat(chunks).toString('utf8');
    try { asked = JSON.parse(input).prompt; } catch { asked = input; }
  }
  const dir = join(root, '.vibelapse');
  if (!asked || !existsSync(dir)) return; // a hook also runs in projects without vibelapse
  await writeFile(join(dir, 'note'), String(asked).replace(/[\x00-\x08\x0b-\x1f]/g, '').slice(0, 500));
}
