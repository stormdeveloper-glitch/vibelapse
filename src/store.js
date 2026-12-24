// Snapshots live in a private Git repository inside .vibelapse, so your own .git is never touched.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
// Secrets, databases and dependencies are never stored, so going back never touches them either.
const EXCLUDE = ['.vibelapse/', 'node_modules/', '.venv/', 'venv/', '__pycache__/', '.next/', '.nuxt/', '.svelte-kit/', 'dist/', 'build/',
  '.env', '.env.*', '!.env.example', '*.pem', '*.key', '*.db', '*.db-*', '*.sqlite*', '*.log', '.DS_Store'];
const CONFIG = ['core.autocrlf=false', 'core.safecrlf=false', 'core.quotepath=false', 'core.longpaths=true', 'core.hooksPath=/dev/null',
  'core.fsmonitor=false', 'commit.gpgsign=false', 'gc.autoDetach=false', 'maintenance.autoDetach=false', 'user.name=vibelapse', 'user.email=vibelapse@localhost'];

export class Store {
  constructor(root) {
    this.root = root;
    this.dir = join(root, '.vibelapse');
    this.gitDir = join(this.dir, 'git');
    this.shots = join(this.dir, 'shots');
  }

  async git(...args) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_')));
    const { stdout } = await exec('git', [...CONFIG.flatMap((c) => ['-c', c]), `--git-dir=${this.gitDir}`, `--work-tree=${this.root}`, ...args],
      { cwd: this.root, env, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    return stdout.trim();
  }

  async init() {
    await mkdir(this.shots, { recursive: true });
    await writeFile(join(this.dir, '.gitignore'), '*\n');
    if (!existsSync(join(this.gitDir, 'HEAD'))) await this.git('init', '-q');
    await rm(join(this.gitDir, 'index.lock'), { force: true }); // left behind if the last run was killed
    await mkdir(join(this.gitDir, 'info'), { recursive: true });
    await writeFile(join(this.gitDir, 'info', 'exclude'), EXCLUDE.join('\n') + '\n');
    await writeFile(join(this.gitDir, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n'); // files come back byte for byte
    this.saved = await this.git('rev-parse', '-q', '--verify', 'HEAD^{tree}').catch(() => '');
  }

  /** Fingerprint of all files right now. */
  async tree() {
    await this.git('add', '-A');
    return this.git('write-tree');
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

  /** Puts every file back as it was at `id`. The current state is saved first, so this can be undone too. */
  async back(id) {
    if (!/^[0-9a-f]{40}$/.test(id)) throw new Error('Unknown snapshot');
    await this.git('merge-base', '--is-ancestor', id, 'HEAD').catch(() => { throw new Error('Unknown snapshot'); });
    await this.save('Before going back');
    const changed = (await this.git('diff', '--name-only', '--no-renames', 'HEAD', id)).split('\n').filter(Boolean);
    if (!changed.length) return { id: null, changed, install: false };
    await this.git('read-tree', '-u', '-m', 'HEAD', id);
    const time = new Date(Number(await this.git('log', '-1', '--format=%ct', id)) * 1000);
    const newId = await this.save(`Went back to ${time.toLocaleTimeString('en-GB')}`);
    return { id: newId, changed, install: changed.some((f) => /(^|\/)(package(-lock)?\.json|requirements\.txt|pnpm-lock\.yaml|yarn\.lock)$/.test(f)) };
  }
}
