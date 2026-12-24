import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';

test('skills follow the Agent Skills format', async () => {
  const dir = new URL('../skills/', import.meta.url);
  for (const name of await readdir(dir)) {
    const text = (await readFile(new URL(`${name}/SKILL.md`, dir), 'utf8')).replaceAll('\r', '');
    const head = text.match(/^---\n([\s\S]+?)\n---\n/)[1];
    assert.equal(head.match(/^name: (.+)$/m)[1], name);
    assert.ok(head.match(/^description: (.+)$/m)[1].length <= 1024);
    assert.ok(!/^description: [^"'].*: /m.test(head), 'a ": " inside an unquoted description breaks YAML');
  }
});
