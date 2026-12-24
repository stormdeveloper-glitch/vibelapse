// Snapshots live in a private Git repository inside .vibelapse, so your own .git is never touched.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, rmdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Secrets, databases and dependencies are never stored, so going back never touches them either. Your .gitignore cannot switch these off.
const EXCLUDE = ['.vibelapse/', 'node_modules/', '.venv/', 'venv/', '__pycache__/', '.next/', '.nuxt/', '.svelte-kit/', 'dist/', 'build/',
  '.env', '.env.*', '!.env.example', '.envrc', '*.pem', '*.key', '*.p8', '*.p12', '*.pfx', '*.ppk', '*.jks', '*.keystore', '*.kdbx',
  'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', '.ssh/', '.aws/', '.gnupg/', '.npmrc', '.pypirc', '.netrc', '_netrc', '.htpasswd', '.git-credentials',
  'credentials', 'credentials.json', 'credentials.y*ml', 'client_secret*.json', 'secrets.json', 'secrets.y*ml', 'secrets.toml', '*service[-_]account*.json', '*service[aA]ccount*.json',
  '*firebase-adminsdk*.json', '*.tfvars', '*.tfstate*', '*.db', '*.db-*', '*.sqlite*', '*.log', '.DS_Store'];
const BIG = 20 * 1024 * 1024; // larger files are named, not stored
const CONFIG = ['core.autocrlf=false', 'core.safecrlf=false', 'core.quotepath=false', 'core.longpaths=true', 'core.hooksPath=/dev/null',
  'core.fsmonitor=false', 'commit.gpgsign=false', 'gc.autoDetach=false', 'maintenance.autoDetach=false', 'user.name=vibelapse', 'user.email=vibelapse@localhost'];

export class Store {
  constructor(root) {
    this.root = root;
    this.dir = join(root, '.vibelapse');
    this.gitDir = join(this.dir, 'git');
    this.shots = join(this.dir, 'shots');
  }

  git(...args) { return this.run(args); }

  /** `paths` go in through stdin, so any number of files with any name works. */
  run(args, paths, { encoding = 'utf8', index } = {}) {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_'))), LC_ALL: 'C', ...(index && { GIT_INDEX_FILE: index }) };
    return new Promise((resolve, reject) => {
      const child = execFile('git', [...CONFIG.flatMap((c) => ['-c', c]), `--git-dir=${this.gitDir}`, `--work-tree=${this.root}`, ...args],
        { cwd: this.root, env, maxBuffer: 512 * 1024 * 1024, windowsHide: true, encoding }, (error, stdout, stderr) => {
          if (!error) resolve(stdout.trimEnd());
          else reject(Object.assign(new Error(stderr.trim().split('\n').slice(0, 3).join('\n') || error.message), { stderr, status: error.code }));
        });
      child.stdin.on('error', () => {});
      child.stdin.end(paths ? paths.join('\0') : '', encoding);
    });
  }

  async lines(...args) { return (await this.git(...args, '-z')).split('\0').filter(Boolean); }

  async init() {
    await mkdir(this.shots, { recursive: true });
    await writeFile(join(this.dir, '.gitignore'), '*\n');
    if (!existsSync(join(this.gitDir, 'HEAD'))) await this.git('init', '-q');
    await rm(join(this.gitDir, 'index.lock'), { force: true }); // left behind if the last run was killed
    await mkdir(join(this.gitDir, 'info'), { recursive: true });
    this.skip = (await readFile(join(this.dir, 'skip'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
    this.big = [];
    this.clean = null;
    const never = join(this.dir, 'never'), rules = `# older snapshots were checked for these too\n${EXCLUDE.join('\n')}\n`;
    if (await readFile(never, 'utf8').catch(() => '') !== rules) {
      await writeFile(`${never}.new`, rules);
      this.purged = await this.purge(`${never}.new`);
      await rename(`${never}.new`, never);
    }
    await this.findNested();
    await writeFile(join(this.gitDir, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n'); // files come back byte for byte
    this.saved = await this.git('rev-parse', '-q', '--verify', 'HEAD^{tree}').catch(() => '');
  }

  /** Folders with their own Git can neither be stored nor must they be touched. */
  async findNested() {
    this.nested = [];
    await this.exclude();
    this.nested = (await this.lines('ls-files', '-o', '--exclude-standard')).filter((f) => f.endsWith('/')); // Git lists only these with a slash
    await this.exclude();
  }

  exclude() {
    const exactly = [...this.nested, ...this.skip, ...this.big].map((f) => `/${f.replace(/[\\*?[\] ]/g, '\\$&')}`);
    return writeFile(join(this.gitDir, 'info', 'exclude'), [...EXCLUDE, ...exactly].join('\n') + '\n');
  }

  /** Removes secrets that an older version stored. Every version gets a new id then, so its pictures are renamed. */
  async purge(never) {
    if (!await this.git('rev-parse', '-q', '--verify', 'HEAD').catch(() => '')) return [];
    const index = join(this.gitDir, 'purge-index');
    await rm(index, { force: true });
    const all = [...new Set(await this.lines('log', '--name-only', '--no-renames', '--format='))].map((f) => f.replace(/^\n/, ''));
    const blob = await this.git('hash-object', '-w', '--stdin');
    await this.run(['update-index', '-z', '--index-info'], [...all.map((f) => `100644 ${blob}\t${f}`), ''], { index });
    const secrets = (await this.run(['ls-files', '-ci', '-X', never, '-z'], null, { index })).split('\0').filter(Boolean);
    await rm(index, { force: true });
    if (!secrets.length) return [];

    const bytes = { encoding: 'latin1' }, drop = new Set(secrets.map((f) => Buffer.from(f).toString('latin1')));
    const [before, after] = ['old', 'new'].map((n) => join(this.gitDir, `marks-${n}`));
    const stream = await this.run(['fast-export', '--no-data', `--export-marks=${before}`, 'HEAD'], null, bytes) + '\n';
    const out = [];
    for (let at = 0; at < stream.length;) {
      const end = stream.indexOf('\n', at) + 1, line = stream.slice(at, end);
      at = end;
      const change = line.match(/^(?:M \d+ [0-9a-f]+|D) (.+)\n$/), data = line.match(/^data (\d+)\n$/);
      if (data) { out.push(line, stream.slice(at, at += Number(data[1]))); continue; }
      if (change && drop.has(unquote(change[1]))) continue;
      out.push(line.replace(/^(commit|reset) .+/, '$1 refs/heads/purged'));
    }
    await this.run(['fast-import', '--quiet', '--force', `--export-marks=${after}`], [out.join('')], bytes);
    const marks = async (f) => new Map((await readFile(f, 'utf8')).trim().split('\n').map((l) => l.split(' ')));
    const [old, now] = [await marks(before), await marks(after)];
    const ids = new Map([...old].map(([mark, id]) => [id, now.get(mark)]));
    for (const f of await readdir(this.shots)) if (ids.get(f.slice(0, 40))) await rename(join(this.shots, f), join(this.shots, ids.get(f.slice(0, 40)) + f.slice(40)));
    await this.git('update-ref', 'HEAD', 'refs/heads/purged'); // last: if this is interrupted before, the next start repeats it with the same result
    await this.git('update-ref', '-d', 'refs/heads/purged');
    await this.git('read-tree', 'HEAD');
    await Promise.all([before, after].map((f) => rm(f, { force: true })));
    await this.git('reflog', 'expire', '--expire=now', '--all');
    await this.git('gc', '-q', '--prune=now');
    return secrets;
  }

  /** Keeps these files or folders out of the snapshots from now on, also in later runs. */
  async leaveOut(paths) {
    await mkdir(this.dir, { recursive: true });
    const old = (await readFile(join(this.dir, 'skip'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
    await writeFile(join(this.dir, 'skip'), [...new Set([...old, ...paths])].join('\n') + '\n');
  }

  /** Fingerprint of all files right now. */
  async tree() {
    const touched = (await this.lines('status', '--porcelain', '-uall', '--no-renames')).filter((l) => l[1] !== ' ').map((l) => l.slice(3)); // new, changed and removed files
    if (this.clean && !touched.length) { this.unread = []; return this.clean; }
    const sizes = await Promise.all(touched.map((f) => lstat(join(this.root, f)).then((i) => (i.isFile() ? i.size : 0), () => 0)));
    const big = touched.filter((f, k) => sizes[k] > BIG && !this.big.includes(f));
    if (big.length) { this.big.push(...big); await this.exclude(); this.clean = null; }
    if (touched.some((f) => f.endsWith('/'))) await this.findNested();
    const add = () => this.git('add', '-A', '--ignore-errors').then(() => '', (e) => {
      if (e.status !== 1 && !/does not have a commit checked out/.test(e.stderr)) throw e;
      return e.stderr;
    });
    let trouble = await add();
    if (trouble) { await this.findNested(); trouble = await add(); }
    // a file that another program locks keeps its last saved content, the others are saved
    this.unread = [...new Set([...trouble.matchAll(/open\("(.+?)"\)|unable to index file '(.+?)'/g)].map((m) => m[1] || m[2]))];
    const tree = await this.git('write-tree');
    if (tree === this.clean) return tree;
    const ignored = [...await this.lines('ls-files', '-ci', '--exclude-standard'), ...await this.lines('ls-files', '-ci', '-X', join(this.dir, 'never'))];
    if (ignored.length) await this.run(['--literal-pathspecs', 'rm', '-q', '-f', '--cached', '--pathspec-from-file=-', '--pathspec-file-nul'], [...new Set(ignored)]);
    this.clean = ignored.length ? await this.git('write-tree') : tree;
    return this.clean;
  }

  /** `asked` is what you asked your AI for, if known. */
  async save(label, asked = '') {
    if (await this.tree() === this.saved) return null;
    await this.git('commit', '-q', '--allow-empty', '--no-verify', '-m', label, ...(asked ? ['-m', asked] : []));
    this.saved = await this.git('rev-parse', 'HEAD^{tree}');
    return this.git('rev-parse', 'HEAD');
  }

  async list(limit = 500) {
    const out = await this.git('log', `-${limit}`, '--no-renames', '--name-only', '--format=%x01%H%x02%ct%x02%s%x02%b%x02');
    return out.split('\x01').slice(1).map((entry) => {
      const [id, time, label, asked, files] = entry.split('\x02');
      return { id, time: Number(time) * 1000, label, asked: asked.trim(), files: files.split('\n').filter(Boolean) };
    }).reverse();
  }

  /**
   * Puts the files back as they were at `id`, all of them or none. The current state is saved first, so this can be undone too.
   * Files that are not in the snapshots (ignored ones, secrets) are never replaced or removed: they come back in `kept`.
   * `only` limits it to some files or folders.
   */
  async back(id, only = []) {
    if (!/^[0-9a-f]{40}$/.test(id)) throw new Error('Unknown snapshot');
    await this.git('merge-base', '--is-ancestor', id, 'HEAD').catch(() => { throw new Error('Unknown snapshot'); });
    await this.save('Before going back');
    if (this.unread.length) throw new Error(`Nothing was changed: another program is using ${this.unread.join(', ')}, so it could not be saved. Close that program and try again.`);
    const from = await this.git('rev-parse', 'HEAD');
    const raw = await this.lines('diff-tree', '-r', '--raw', '--no-renames', '--no-abbrev', from, id);
    const all = [];
    for (let k = 0; k < raw.length; k += 2) {
      const [oldMode, newMode, , blob, kind] = raw[k].slice(1).split(' ');
      if (oldMode !== '160000' && newMode !== '160000' && (!only.length || only.some((p) => raw[k + 1] === p || raw[k + 1].startsWith(`${p}/`)))) all.push({ path: raw[k + 1], mode: newMode, blob, kind });
    }
    if (!all.length) return { id: null, changed: [], kept: [], install: false };
    const removed = [], written = [], kept = [];
    try {
      // the .gitignore files go first, because they decide which files are not ours to remove
      const rules = all.filter((f) => /(^|\/)\.gitignore$/.test(f.path)), rest = all.filter((f) => !rules.includes(f));
      for (const group of [rules, rest]) {
        const old = group.filter((f) => f.kind === 'D').map((f) => f.path);
        const ignored = new Set(old.length ? (await this.run(['check-ignore', '--no-index', '--stdin', '-z'], old).catch((e) => { if (e.status !== 1) throw e; return ''; })).split('\0') : []);
        for (const path of old) {
          if (ignored.has(path)) { kept.push(path); continue; }
          removed.push(path);
          await rm(join(this.root, path), { force: true });
          for (let dir = dirname(path); dir !== '.'; dir = dirname(dir)) if (!await rmdir(join(this.root, dir)).then(() => true, () => false)) break;
        }
        const put = [];
        for (const f of group) {
          if (f.kind === 'D') continue;
          if (f.kind === 'A' && await this.taken(f.path)) kept.push(f.path); else put.push(f);
        }
        written.push(...put);
        if (put.length) await this.run(['--literal-pathspecs', 'restore', `--source=${id}`, '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], put.map((f) => f.path));
      }
      await this.check(removed, written);
    } catch (e) {
      throw new Error(await this.undo(from, removed, written) ? `Nothing was changed, because this failed: ${e.message}\nIs another program using a file? Close it and try again.`
        : `Going back failed halfway: ${e.message}\nEverything you had is saved in the version before this one. Close other programs and go back to it.`);
    }
    const time = new Date(Number(await this.git('log', '-1', '--format=%ct', id)) * 1000);
    const newId = await this.save(`Went back to ${time.toLocaleTimeString('en-GB')}${only.length ? `, only ${only.join(', ')}` : ''}`);
    const changed = [...removed, ...written.map((f) => f.path)];
    return { id: newId, changed, kept, install: changed.some((f) => /(^|\/)(package(-lock)?\.json|requirements\.txt|pnpm-lock\.yaml|yarn\.lock)$/.test(f)) };
  }

  /** Is something there that the snapshots do not know, at this path or in place of one of its folders? */
  async taken(path) {
    const parts = path.split('/');
    for (let k = 1; k <= parts.length; k++) {
      const there = await lstat(join(this.root, ...parts.slice(0, k))).catch(() => null);
      if (!there) return false;
      if (!there.isDirectory()) return true;
    }
    return true;
  }

  /** Git can report success although a file stayed as it was, so look at the files themselves. */
  async check(removed, written) {
    for (const path of removed) if (await this.taken(path)) throw new Error(`${path} could not be removed`);
    const files = written.filter((f) => f.mode !== '120000' && !/[\n"]/.test(f.path));
    if (!files.length) return;
    const found = (await this.run(['hash-object', '--stdin-paths'], [files.map((f) => f.path).join('\n')])).split('\n');
    const wrong = files.find((f, k) => f.blob !== found[k]);
    if (wrong) throw new Error(`${wrong.path} could not be replaced`);
  }

  async undo(from, removed, written) {
    try {
      for (const f of written) if (f.kind === 'A') await rm(join(this.root, f.path), { force: true });
      const old = [...removed, ...written.filter((f) => f.kind !== 'A').map((f) => f.path)];
      if (old.length) await this.run(['--literal-pathspecs', 'restore', `--source=${from}`, '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], old).catch(() => {}); // a locked file never changed
      return await this.tree() === this.saved;
    } catch { return false; }
  }
}

/** Git puts names with spaces or special characters in quotes. */
function unquote(name) {
  if (!name.startsWith('"')) return name;
  const plain = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v' };
  return name.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, c) => (c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : plain[c] || c));
}
