// "vibelapse list" and "vibelapse back": the timeline for terminals and AI agents.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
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
    if (served === root) return { app, items, back: (id) => call(`/api/back/${id}`, { method: 'POST', headers: { 'X-Vibelapse': token } }) };
  } catch { /* not running, or the port now belongs to something else */ }
  await app.store.init();
  return { app, items: await app.list(), back: (id) => app.store.back(id) };
}

export async function list(root, last = 20) {
  const { app, items } = await connect(root);
  return items.slice(-last).map((s) => [
    `${s.id.slice(0, 8)}  ${new Date(s.time).toLocaleString('sv-SE')}  ${s.label}`,
    `  files: ${s.files.slice(0, 8).join(', ') || 'none'}${s.count > 8 ? ` and ${s.count - 8} more` : ''}`,
    ...(s.picture ? (s.views || [{ name: '/' }]).map((v, n) => `  picture of ${v.name}: ${app.shot(s.id, n)}${v.changed === undefined ? '' : ` (${v.changed ? `${v.changed}%` : 'nothing'} looks different${v.moving ? ', but the page keeps moving' : ''})`}`)
      : [`  picture: ${s.waiting ? 'not ready yet' : `none (${s.missing || 'not taken'})`}`]),
    ...(s.mixed ? ['  files changed while the pictures were taken, so they may show the next version'] : []),
    ...(s.errors || []).map((e) => `  page error: ${e.split('\n')[0]}`),
  ].join('\n')).join('\n');
}

export async function back(root, start = '') {
  const { items, back: go } = await connect(root);
  const found = /^[0-9a-f]{6,40}$/.test(start) ? items.filter((s) => s.id.startsWith(start)) : [];
  if (found.length !== 1) throw new Error('Give the id of one snapshot, as shown by: vibelapse list');
  const { id, changed, kept, install } = await go(found[0].id);
  const left = kept.length ? `\nLeft as they are, because they are not in the snapshots: ${kept.join(', ')}` : '';
  if (!id) return `The files already look like this version. Nothing changed.${left}`;
  return `Went back. Files changed: ${changed.join(', ')}\nThe version before this was saved too. To undo, run: vibelapse list${left}${install ? '\nPackages changed: run the install command, for example npm install.' : ''}`;
}
