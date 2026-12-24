// Each of these once lost work, stored a secret or stopped the tool.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.js';

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const store = new Store(root);
  await store.init();
  return { root, store, put: (f, text) => writeFile(join(root, f), text), read: (f) => readFile(join(root, f), 'utf8') };
}

test('a file that is ignored now survives going back and undoing it', async (t) => {
  const { root, store, put, read } = await project(t);
  await put('notes.txt', 'old'); await put('a.txt', '1');
  const first = await store.save('Start');
  await rm(join(root, 'notes.txt')); await put('.gitignore', 'notes.txt\n');
  const second = await store.save('Change');
  await put('notes.txt', 'precious');
  const { kept } = await store.back(first);
  assert.equal(await read('notes.txt'), 'precious');
  assert.deepEqual(kept, ['notes.txt']);
  await store.back(second);
  assert.equal(await read('notes.txt'), 'precious');
});

test('an ignored folder or file in the way is never replaced', async (t) => {
  const { root, store, put, read } = await project(t);
  await put('data', 'a file'); await mkdir(join(root, 'sub')); await put('sub/x.txt', 'x');
  const first = await store.save('Start');
  await rm(join(root, 'data')); await rm(join(root, 'sub'), { recursive: true });
  await put('.gitignore', 'data/\nsub\n');
  await store.save('Change');
  await mkdir(join(root, 'data')); await put('data/mine.txt', 'precious'); await put('sub', 'precious');
  await store.back(first);
  assert.equal(await read('data/mine.txt'), 'precious');
  assert.equal(await read('sub'), 'precious');
});

test('going back is all or nothing', async (t) => {
  const { store, put, read } = await project(t);
  for (const f of ['a.txt', 'b.txt', 'c.txt']) await put(f, 'old');
  const first = await store.save('Start');
  for (const f of ['a.txt', 'b.txt', 'c.txt', 'new.txt']) await put(f, 'newer');
  await store.save('Change');
  const run = store.run;
  let failed = false;
  store.run = async function (args, paths) { // as if another program held the last file and Git did not mention it
    const out = await run.call(this, args, paths);
    if (args.includes('restore') && !failed) { failed = true; await put('c.txt', 'newer'); }
    return out;
  };
  await assert.rejects(store.back(first), /c\.txt could not be replaced/);
  for (const f of ['a.txt', 'b.txt', 'c.txt', 'new.txt']) assert.equal(await read(f), 'newer', f);
});

test('a file held open by another program does not leave the project half changed', { skip: process.platform !== 'win32' }, async (t) => {
  const { root, store, put, read } = await project(t);
  for (const f of ['a.txt', 'b.txt']) await put(f, 'old');
  const first = await store.save('Start');
  for (const f of ['a.txt', 'b.txt']) await put(f, 'newer');
  await store.save('Change');
  const hold = async (share) => {
    const p = spawn('powershell', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${join(root, 'b.txt')}','Open','Read','${share}'); 'held'; Start-Sleep 60`]);
    await new Promise((r) => { p.stdout.once('data', r); });
    return () => new Promise((r) => { p.once('exit', r); p.kill(); });
  };
  let release = await hold('Read'); // can be read, not replaced
  await assert.rejects(store.back(first), /Nothing was changed/);
  assert.equal(await read('a.txt'), 'newer');
  await release();
  await put('b.txt', 'newest');
  release = await hold('None'); // cannot even be read, but the rest is still saved
  await put('a.txt', 'more');
  assert.ok(await store.save('Change'));
  assert.deepEqual(store.unread, ['b.txt']);
  await assert.rejects(store.back(first), /b\.txt/);
  await release();
  assert.equal(await read('b.txt'), 'newest');
  await store.back(first);
  assert.equal(await read('b.txt'), 'old');
});

test('secrets stay out of the snapshots, also when they were in before', async (t) => {
  const { store, put } = await project(t);
  const files = async () => (await store.git('ls-files')).split('\n');
  const secrets = ['credentials.json', 'id_rsa', 'id_ed25519', '.npmrc', 'cert.p12', 'serviceAccountKey.json', '.env', '.env.local'];
  for (const f of [...secrets, 'Credentials.jsx', '.env.example', 'later.txt']) await put(f, 'x');
  await put('.gitignore', '!.npmrc\n');
  await store.save('Start');
  assert.deepEqual((await files()).sort(), ['.env.example', '.gitignore', 'Credentials.jsx', 'later.txt']);
  await put('.gitignore', 'later.txt\n');
  await store.save('Change');
  assert.ok(!(await files()).includes('later.txt'));
});

test('a folder with its own Git inside does not stop the snapshots and is left alone', async (t) => {
  const { root, store, put, read } = await project(t);
  await put('a.txt', '1');
  const first = await store.save('Start');
  await mkdir(join(root, 'in[ner]')); await put('in[ner]/b.txt', 'mine');
  execFileSync('git', ['init', '-q'], { cwd: join(root, 'in[ner]') });
  await put('a.txt', '22');
  assert.ok(await store.save('Change'));
  assert.deepEqual(store.nested, ['in[ner]/']);
  await store.back(first);
  assert.equal(await read('in[ner]/b.txt'), 'mine');
  assert.ok(existsSync(join(root, 'in[ner]/.git')));
});
