// Snapshots live in a private Git repository inside .vibelapse, so your own .git is never touched.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Secrets, databases and dependencies are never stored, so going back never touches them either. Your .gitignore cannot switch these off.
const EXCLUDE = ['.vibelapse/', 'node_modules/', '.venv/', 'venv/', '__pycache__/', '.next/', '.nuxt/', '.svelte-kit/', 'dist/', 'build/',
  '.env', '.env.*', '!.env.example', '.envrc', '*.pem', '*.key', '*.p8', '*.p12', '*.pfx', '*.ppk', '*.jks', '*.keystore', '*.kdbx',
  'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*', '.ssh/', '.aws/', '.gnupg/', '.npmrc', '.pypirc', '.netrc', '_netrc', '.htpasswd', '.git-credentials',
  'credentials', 'credentials.json', 'credentials.y*ml', 'client_secret*.json', 'secrets.json', 'secrets.y*ml', 'secrets.toml', '*service[-_]account*.json', '*service[aA]ccount*.json',
  '*firebase-adminsdk*.json', '*.tfvars', '*.tfstate*', '*.db', '*.db-*', '*.sqlite*', '*.log', '.DS_Store'];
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
  run(args, paths) {
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_'))), LC_ALL: 'C' };
    return new Promise((resolve, reject) => {
      const child = execFile('git', [...CONFIG.flatMap((c) => ['-c', c]), `--git-dir=${this.gitDir}`, `--work-tree=${this.root}`, ...args],
        { cwd: this.root, env, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
          if (!error) resolve(stdout.trim());
          else reject(Object.assign(new Error(stderr.trim().split('\n').slice(0, 3).join('\n') || error.message), { stderr, status: error.code }));
        });
      child.stdin.on('error', () => {});
      child.stdin.end(paths ? paths.join('\0') : '');
    });
  }

  async lines(...args) { return (await this.git(...args, '-z')).split('\0').filter(Boolean); }

  async init() {
    await mkdir(this.shots, { recursive: true });
    await writeFile(join(this.dir, '.gitignore'), '*\n');
    if (!existsSync(join(this.gitDir, 'HEAD'))) await this.git('init', '-q');
    await rm(join(this.gitDir, 'index.lock'), { force: true }); // left behind if the last run was killed
    await mkdir(join(this.gitDir, 'info'), { recursive: true });
    await writeFile(join(this.dir, 'never'), EXCLUDE.join('\n') + '\n');
    await this.findNested();
    await writeFile(join(this.gitDir, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n'); // files come back byte for byte
    this.saved = await this.git('rev-parse', '-q', '--verify', 'HEAD^{tree}').catch(() => '');
  }

  /** Folders with their own Git can neither be stored nor must they be touched. */
  async findNested() {
    const exclude = () => writeFile(join(this.gitDir, 'info', 'exclude'), [...EXCLUDE, ...this.nested.map((f) => `/${f.replace(/[\\*?[\] ]/g, '\\$&')}`)].join('\n') + '\n');
    this.nested = [];
    await exclude();
    this.nested = (await this.lines('ls-files', '-o', '--exclude-standard')).filter((f) => f.endsWith('/')); // Git lists only these with a slash
    await exclude();
  }

  /** Fingerprint of all files right now. */
  async tree() {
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

  async save(label) {
    if (await this.tree() === this.saved) return null;
    await this.git('commit', '-q', '--allow-empty', '--no-verify', '-m', label);
    this.saved = await this.git('rev-parse', 'HEAD^{tree}');
    return this.git('rev-parse', 'HEAD');
  }

  async list(limit = 500) {
    const out = await this.git('log', `-${limit}`, '--no-renames', '--name-only', '--format=%x01%H%x02%ct%x02%s%x02');
    return out.split('\x01').slice(1).map((entry) => {
      const [id, time, label, files] = entry.split('\x02');
      return { id, time: Number(time) * 1000, label, files: files.split('\n').filter(Boolean) };
    }).reverse();
  }

  /**
   * Puts the files back as they were at `id`, all of them or none. The current state is saved first, so this can be undone too.
   * Files that are not in the snapshots (ignored ones, secrets) are never replaced or removed: they come back in `kept`.
   */
  async back(id) {
    if (!/^[0-9a-f]{40}$/.test(id)) throw new Error('Unknown snapshot');
    await this.git('merge-base', '--is-ancestor', id, 'HEAD').catch(() => { throw new Error('Unknown snapshot'); });
    await this.save('Before going back');
    if (this.unread.length) throw new Error(`Nothing was changed: another program is using ${this.unread.join(', ')}, so it could not be saved. Close that program and try again.`);
    const from = await this.git('rev-parse', 'HEAD');
    const raw = await this.lines('diff-tree', '-r', '--raw', '--no-renames', '--no-abbrev', from, id);
    const all = [];
    for (let k = 0; k < raw.length; k += 2) {
      const [oldMode, newMode, , blob, kind] = raw[k].slice(1).split(' ');
      if (oldMode !== '160000' && newMode !== '160000') all.push({ path: raw[k + 1], mode: newMode, blob, kind });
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
    const newId = await this.save(`Went back to ${time.toLocaleTimeString('en-GB')}`);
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
