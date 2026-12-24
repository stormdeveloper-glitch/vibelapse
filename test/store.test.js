import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.js';

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'vibelapse test '));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const store = new Store(root);
  const put = (name, text) => writeFile(join(root, name), text);
  const get = (name) => readFile(join(root, name), 'utf8');
  return { root, store, put, get };
}

test('goes back exactly, and going back can be undone', async (t) => {
  const { root, store, put, get } = await project(t);
  await put('page.html', 'one\r\ntwo\n'); // mixed line endings must survive
  await put('old file.css', 'a');
  await store.init();
  const first = await store.save('Start');
  assert.equal(await store.save('Change'), null); // nothing changed, nothing saved

  await put('page.html', 'broken');
  await put('новый.js', 'x');
  await rm(join(root, 'old file.css'));
  const result = await store.back(first); // the broken state was not saved yet: back() must save it
  assert.equal(await get('page.html'), 'one\r\ntwo\n');
  assert.equal(await get('old file.css'), 'a');
  assert.equal(existsSync(join(root, 'новый.js')), false);
  assert.deepEqual(result.changed.sort(), ['old file.css', 'page.html', 'новый.js']);

  const list = await store.list();
  assert.deepEqual(list.map((s) => s.label.replace(/ \d.*/, '')), ['Start', 'Before going back', 'Went back to']);
  await store.back(list[1].id);
  assert.equal(await get('page.html'), 'broken');
  assert.equal(await get('новый.js'), 'x');
  assert.equal((await store.back(list[1].id)).id, null); // already there
});

test('secrets, databases and ignored files are not stored or touched', async (t) => {
  const { root, store, put, get } = await project(t);
  await mkdir(join(root, 'node_modules'));
  await Promise.all([put('a.txt', '1'), put('.env', 'KEY=1'), put('data.db', 'rows'), put('mine.txt', 'x'), put('.gitignore', 'mine.txt'), put('node_modules/m.js', 'm')]);
  await store.init();
  const first = await store.save('Start');
  assert.deepEqual((await store.list())[0].files.sort(), ['.gitignore', 'a.txt']);
  await Promise.all([put('a.txt', '2'), put('.env', 'KEY=2'), put('data.db', 'more rows')]);
  await store.back(first);
  assert.deepEqual([await get('a.txt'), await get('.env'), await get('data.db')], ['1', 'KEY=2', 'more rows']);
});

test("leaves the project's own Git alone", async (t) => {
  const { root, store, put } = await project(t);
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  await put('a.txt', '1');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'mine');
  const head = git('rev-parse', 'HEAD');
  await store.init();
  const first = await store.save('Start');
  await put('a.txt', '22');
  await store.save('Change');
  assert.equal(git('status', '--porcelain'), 'M a.txt'); // .vibelapse does not show up
  await store.back(first);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(git('rev-parse', 'HEAD'), head);
});

test('rejects made-up snapshot ids', async (t) => {
  const { store, put } = await project(t);
  await put('a.txt', '1');
  await store.init();
  await store.save('Start');
  await assert.rejects(store.back('--help'), /Unknown snapshot/);
  await assert.rejects(store.back('0'.repeat(40)), /Unknown snapshot/);
});
