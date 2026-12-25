// The timeline for terminals and AI agents: list, check, back, note, hook and stop.
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { App, alive } from './app.js';

/** True when a lock file belongs to a living process that has not answered yet. */
async function starting(app) {
  const pid = Number(await readFile(join(app.store.dir, 'lock'), 'utf8').catch(() => ''));
  return Number.isInteger(pid) && pid > 0 && alive(pid);
}

/** The running vibelapse of this project, or null. */
async function running(app) {
  try {
    const { port, token } = JSON.parse(await readFile(app.address, 'utf8'));
    const call = async (path, method = 'POST') => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'X-Vibelapse': token } });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      return data;
    };
    const { items, root } = await call('/api/list', 'GET');
    return relative(root, app.root) === '' ? { items, call } : null; // compares folders, not text: a shell may say c:/site for C:\site
  } catch { return null; } // not running, or the port now belongs to something else
}

/** Talks to the running vibelapse of this project, or to the saved files if it is not running. */
async function connect(root) {
  const app = new App({ root });
  if (!existsSync(app.store.gitDir)) throw new Error('No snapshots in this folder yet. Start vibelapse here first.');
  const live = await running(app);
  if (live) return { app, items: live.items, back: (id, only) => live.call(`/api/back/${id}?${new URLSearchParams(only.map((f) => ['only', f]))}`) };
  await app.store.init();
  return { app, items: await app.list(), back: (id, only) => app.store.back(id, only) };
}

const pictures = (app, s) => (s.picture ? (s.views || [{ name: '/' }]).map((v, n) => ({ name: v.name, file: app.shot(s.id, n), changed: v.changed, moving: v.moving, late: v.late, late_before: v.late_before })) : []);
const unloaded = (p) => (p.late || p.late_before ? `\n    ${[p.late && `${p.late} images had not loaded yet`, p.late_before && `${p.late_before} images were missing in the version before`].filter(Boolean).join(', and ')}: do not trust the difference` : '');
const drawing = (p) => `  picture of ${p.name}: ${p.file}${p.changed === undefined ? '' : ` (${p.changed ? `${p.changed}%` : 'nothing'} looks different${p.moving ? ', but the page keeps moving' : ''})`}${unloaded(p)}`;
const json = (app, { views, picture, worked_before, changed_now, ...s }) => ({ ...s, time: new Date(s.time).toISOString(), pictures: pictures(app, { ...s, views, picture }) });

export async function list(root, { json: asData = false, last = 20 } = {}) {
  const { app, items } = await connect(root);
  if (asData) return JSON.stringify(items.slice(-last).map((s) => json(app, s)), null, 1);
  return items.slice(-last).map((s) => [
    `${s.id.slice(0, 8)}  ${new Date(s.time).toLocaleString('sv-SE')}  ${s.label}`,
    ...(s.asked ? [`  asked for: ${s.asked.replace(/\s+/g, ' ').slice(0, 200)}`] : []),
    `  files: ${s.files.slice(0, 8).join(', ') || 'none'}${s.count > 8 ? ` and ${s.count - 8} more` : ''}`,
    ...(s.picture ? pictures(app, s).map(drawing) : [`  picture: ${s.waiting ? 'not ready yet' : `none (${s.missing || 'not taken'})`}`]),
    ...(s.pressed === undefined ? [] : [`  pressed ${s.pressed} buttons`]),
    ...(s.mixed ? ['  files changed while the pictures were taken, so they may show the next version'] : []),
    ...(s.errors || []).map((e) => `  page error: ${e.split('\n')[0]}`),
  ].join('\n')).join('\n');
}

export const problems = (s) => [
  ...(s.missing && s.down && s.worked_before ? [`The site no longer opens: ${s.missing}`] : []),
  ...s.new_errors.map((e) => `New page error: ${e.split('\n')[0]}`),
];

/** Waits for the pictures of the newest change. Says only what needs a look, because every line costs an agent tokens. */
export async function check(root, { json: asData = false } = {}) {
  const app = new App({ root }), live = await running(app);
  if (!live) {
    if (await starting(app)) throw new Error('vibelapse is still starting in this folder. Try again in a moment.');
    throw new Error('vibelapse is not running in this folder. Start it in the background: vibelapse http://localhost:3000 --no-open');
  }
  const s = await live.call('/api/check'), bad = problems(s), ok = !bad.length && !s.missing;
  if (asData) return { ok, text: JSON.stringify(json(app, s), null, 1) };
  const all = pictures(app, s), look = all.filter((p) => p.changed !== 0 || p.late), old = s.errors.length - s.new_errors.length - s.returned_errors.length;
  return { ok, text: [
    `${s.id.slice(0, 8)}  files: ${s.files.slice(0, 8).join(', ') || 'none'}${s.count > 8 ? ` and ${s.count - 8} more` : ''}`,
    ...bad, ...(s.missing && !bad.length ? [`No picture: ${s.missing}`] : []),
    ...s.returned_errors.map((e) => `Page error seen before, but not in the last version: ${e.split('\n')[0]}`), // it came back, or was only late, so it does not fail the check
    ...(old ? [`Page errors that were there before: ${old}`] : []),
    ...(s.pressed === undefined ? [] : [`Pressed ${s.pressed} buttons`]),
    ...(look.length ? look.map(drawing) : all.length ? ['Nothing looks different from the version before.'] : []),
    ...(s.mixed ? ['Files changed while the pictures were taken. Run check again when you are done editing.'] : []),
    ...s.warnings,
  ].join('\n') };
}

/** Ends the vibelapse that watches this folder, also one that was left behind without a window. */
export async function stop(root) {
  const app = new App({ root }), live = await running(app);
  if (!live) {
    if (await starting(app)) return 'vibelapse is still starting in this folder. Try again in a moment.';
    return 'vibelapse is not running in this folder.';
  }
  await live.call('/api/stop');
  for (let k = 0; k < 150 && existsSync(app.address); k++) await new Promise((r) => { setTimeout(r, 200); }); // it finishes the picture it is taking
  if (existsSync(app.address)) throw new Error('vibelapse is still busy. Try again in a moment.');
  return 'vibelapse stopped. The snapshots stay in .vibelapse';
}

/** For Claude Code hooks. Notes each request, and sends the agent back to work once if it leaves the page broken. */
export async function hook(input) {
  const { hook_event_name: event, prompt, cwd, stop_hook_active: again } = JSON.parse(input);
  const root = resolve(process.env.CLAUDE_PROJECT_DIR || cwd);
  if (event === 'UserPromptSubmit' && prompt) await note(root, prompt);
  const live = event === 'Stop' && !again && await running(new App({ root }));
  if (!live) return ''; // never disturb a project that vibelapse does not watch
  const s = await live.call('/api/check'), bad = s.changed_now ? problems(s) : [];
  return bad.length ? `vibelapse looked at the site after your change (snapshot ${s.id.slice(0, 8)}):\n${bad.join('\n')}\nFix this, or tell the user why it is expected.` : '';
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
