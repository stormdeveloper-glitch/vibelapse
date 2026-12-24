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

test('secrets that an older version stored are removed from every snapshot', async (t) => {
  const { root, store, put, read } = await project(t);
  const old = (...args) => execFileSync('git', ['--git-dir', store.gitDir, '--work-tree', root, '-c', 'user.name=x', '-c', 'user.email=x@localhost', ...args], { encoding: 'utf8' }).trim();
  await put('credentials.json', 'hunter2'); await put('my ключ.pem', 'hunter2'); await put('a b.txt', 'one');
  old('add', '-f', '-A', '--', 'credentials.json', '*.pem', 'a b.txt'); old('commit', '-qm', 'Start');
  await put('a b.txt', 'two'); old('commit', '-qam', 'M 100644 abc credentials.json');
  const ids = old('log', '--reverse', '--format=%H').split('\n');
  await writeFile(join(store.shots, `${ids[1]}.jpg`), 'picture');
  await rm(join(store.dir, 'never'));
  const again = new Store(root);
  await again.init();
  assert.deepEqual(again.purged.sort(), ['credentials.json', 'my ключ.pem']);
  const list = await again.list();
  assert.deepEqual(list.map((s) => s.label), ['Start', 'M 100644 abc credentials.json']);
  assert.equal(await readFile(join(store.shots, `${list[1].id}.jpg`), 'utf8'), 'picture');
  assert.doesNotMatch(old('cat-file', '--batch-all-objects', '--batch'), /hunter2/);
  await again.back(list[0].id);
  assert.equal(await read('a b.txt'), 'one');
  assert.equal(await read('credentials.json'), 'hunter2'); // the file itself is not touched
  const third = new Store(root);
  await third.init();
  assert.equal(third.purged, undefined); // only once
});

test('goes back with one file or folder only', async (t) => {
  const { root, store, put, read } = await project(t);
  await mkdir(join(root, 'css'));
  for (const f of ['a.txt', 'css/a.css', 'css2.txt']) await put(f, 'old');
  const first = await store.save('Start');
  for (const f of ['a.txt', 'css/a.css', 'css/new.css', 'css2.txt']) await put(f, 'newer');
  assert.deepEqual((await store.back(first, ['css'])).changed.sort(), ['css/a.css', 'css/new.css']);
  assert.equal(await read('css/a.css'), 'old');
  assert.equal(existsSync(join(root, 'css/new.css')), false);
  for (const f of ['a.txt', 'css2.txt']) assert.equal(await read(f), 'newer');
});

test('very large files and left out folders are not stored and not touched', async (t) => {
  const { root, store, put, read } = await project(t);
  await mkdir(join(root, 'models')); await put('models/x.txt', '1'); await put('grows.bin', 'small'); await put('a.txt', '1');
  const first = await store.save('Start');
  await writeFile(join(root, 'grows.bin'), Buffer.alloc(21 * 1024 * 1024));
  await store.leaveOut(['models']);
  const again = new Store(root);
  await again.init();
  await put('models/x.txt', '2'); await put('a.txt', '2');
  await again.save('Change');
  assert.deepEqual(again.big, ['grows.bin']);
  assert.deepEqual(await again.lines('ls-files'), ['a.txt']);
  assert.deepEqual((await again.back(first)).kept.sort(), ['grows.bin', 'models/x.txt']);
  assert.equal(await read('models/x.txt'), '2');
  assert.equal((await read('grows.bin')).length, 21 * 1024 * 1024);
});
