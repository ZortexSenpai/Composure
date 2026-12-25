// Where backups go. NFS and SMB shares are mounted, like folders of the Docker host; other computers
// are reached with rsync over SSH, using nothing but rsync so that restricted accounts work too.

import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, statfs, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { directories, mountShare, requireInside, unmount } from './mounts.js';
import { MANIFEST, MAX_DEPTH, backupPath, folderProblem, isBackupDir, joinPath } from './names.js';
import { report } from './report.js';
import { rsync } from './rsync.js';
import { retry } from './sources.js';
import { SSH_HOST, sshAccess } from './ssh.js';

function parseManifest(text) {
  try {
    const manifest = JSON.parse(text);
    return manifest.composure === 1 ? manifest : null;
  } catch {
    return null; // not one of ours, or damaged: leave it alone
  }
}

/** Reads the manifests of the backups in one folder below a local directory, or without `only` in all of them. */
async function readManifests(root, only) {
  const found = [];
  const visit = async (folder, depth) => {
    const names = await directories(join(root, folder)).catch((err) => {
      // The share may hold other things too, not all of them readable.
      if (only === undefined && (err.code === 'EACCES' || err.code === 'EPERM')) return null;
      throw err;
    });
    await Promise.all((names ?? []).map(async (name) => {
      if (isBackupDir(name)) {
        const text = await readFile(join(root, folder, name, MANIFEST), 'utf8').catch((err) => {
          if (err.code === 'ENOENT') return '';
          throw err;
        });
        const manifest = parseManifest(text);
        if (manifest) found.push({ folder, dir: name, manifest });
      } else if (only === undefined && depth < MAX_DEPTH && !folderProblem(name)) {
        await visit(joinPath(folder, name), depth + 1);
      }
    }));
  };
  await visit(only ?? '', 0);
  return found;
}

// ---------- NFS, SMB and folders of the Docker host ----------

class MountedFolder {
  constructor(destination, root) {
    this.destination = destination;
    this.mountPoint = `${root}mnt/destination`;
    this.base = joinPath(this.mountPoint, destination.config.folder);
  }

  async open() {
    // Docker has already mounted a local folder.
    if (this.destination.type !== 'local') await mountShare(this.destination, this.mountPoint);
    await mkdir(this.base, { recursive: true });
  }

  async close() {
    if (this.destination.type !== 'local') await unmount(this.mountPoint);
  }

  /** Where a path can be read and written directly, or null. */
  local(path) {
    return join(this.base, path);
  }

  /** A local directory to write a new backup's archives to. */
  async workDir(folder, dir, subfolders) {
    const parent = join(this.base, folder);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await requireInside(this.mountPoint, parent, folder);
    for (const sub of ['', ...subfolders]) await mkdir(join(parent, dir, sub), { recursive: true, mode: 0o700 });
    return join(parent, dir);
  }

  async upload() {}

  async publish(path, manifest) {
    const file = openSync(join(this.base, path, MANIFEST), 'w', 0o600);
    try {
      writeSync(file, manifest);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
  }

  async copyIn(source, path, args, onProgress) {
    return rsync([...args, `${source}/`, `${this.base}/${path}/`], { onProgress });
  }

  async copyOut(path, target, args, onProgress) {
    return rsync([...args, `${this.base}/${path}/`, `${target}/`], { onProgress });
  }

  /** A local directory holding the given files of a backup. */
  async download(path) {
    return join(this.base, path);
  }

  /** The backups in one folder, or without it in all of them. */
  manifests(folder) {
    return readManifests(this.base, folder);
  }

  /** The names of the folders in a folder, or null if it does not exist. */
  folders(folder) {
    return directories(join(this.base, folder));
  }

  async remove(folder, dir) {
    await rm(join(this.base, backupPath(folder, dir)), { recursive: true, force: true });
  }

  async test() {
    const name = `.composure-test-${randomBytes(6).toString('hex')}`;
    const file = join(this.base, name);
    try {
      await writeFile(file, name);
      if ((await readFile(file, 'utf8')) !== name) throw new Error('a test file came back with different content');
    } catch (err) {
      throw new Error(`Connected, but cannot write there: ${err.message}`);
    } finally {
      await rm(file, { force: true });
    }
    const fs = await statfs(this.base);
    return { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize };
  }
}

// ---------- Another computer over SSH ----------

// Matches what isBackupDir() accepts.
const BACKUP_GLOB = '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]-[0-9][0-9]-[0-9][0-9]Z*';

class RemoteFolder {
  constructor(destination, root) {
    this.destination = destination;
    this.staging = `${root}staging`;
    this.sshDir = `${root}tmp/ssh-destination`;
    this.base = destination.config.folder || '.';
    // Accounts other than root cannot set owners; rsync then keeps them in extended attributes.
    this.ownerArgs = destination.config.user === 'root' ? [] : ['-M--fake-super'];
  }

  #rsync(args, onProgress) {
    return rsync(['--timeout=300', '-e', `ssh ${this.ssh.args.join(' ')}`, ...args], { onProgress, env: this.ssh.env });
  }

  #remote(path = '') {
    return `${SSH_HOST}:${joinPath(this.base, path)}/`;
  }

  async open() {
    this.ssh = await sshAccess(this.sshDir, this.destination);
    // Creates the folder if needed, and proves that login and rsync work before any container stops.
    await mkdir(this.staging, { recursive: true, mode: 0o700 });
    const empty = await mkdtemp(`${this.staging}/empty-`);
    await this.#rsync(['-r', `${empty}/`, this.#remote()]);
    const hostKey = await this.ssh.newHostKey();
    if (hostKey) report.send({ type: 'hostKey', id: this.destination.id, hostKey });
  }

  async close() {}

  local() {
    return null;
  }

  /**
   * Creates a folder below the base, and those above it one by one: rsync would replace symlinks
   * to directories if they were sent as part of a tree.
   */
  async #makeFolder(folder, empty) {
    const create = () => this.#rsync(['-r', `${empty}/`, this.#remote(folder)]);
    try {
      await create();
    } catch (err) {
      if (!err.missing || !folder.includes('/')) throw err;
      await this.#makeFolder(dirname(folder), empty);
      await create();
    }
  }

  async workDir(folder, dir, subfolders) {
    if (folder) await this.#makeFolder(folder, await mkdtemp(`${this.staging}/empty-`));
    this.folder = folder;
    this.outbox = `${this.staging}/outbox`;
    for (const sub of ['', ...subfolders]) await mkdir(join(this.outbox, dir, sub), { recursive: true, mode: 0o700 });
    return join(this.outbox, dir);
  }

  /** Sends the archives written to workDir(). Runs after the containers are back up. */
  async upload(onProgress) {
    await retry(() => this.#rsync(['-rt', '--omit-dir-times', '--partial', `${this.outbox}/`, this.#remote(this.folder)], onProgress));
  }

  async publish(path, manifest) {
    await writeFile(join(this.outbox, basename(path), MANIFEST), manifest, { mode: 0o600 });
    await this.upload();
  }

  async copyIn(source, path, args, onProgress) {
    return this.#rsync([...args, ...this.ownerArgs, `${source}/`, this.#remote(path)], onProgress);
  }

  async copyOut(path, target, args, onProgress) {
    return retry(() => this.#rsync([...args, ...this.ownerArgs, this.#remote(path), `${target}/`], onProgress));
  }

  async download(path, files, onProgress) {
    const inbox = `${this.staging}/inbox`;
    await mkdir(inbox, { recursive: true, mode: 0o700 });
    const parents = [...new Set(files.filter((f) => f.includes('/')).map((f) => `/${f.split('/')[0]}/`))];
    const filters = [...parents, ...files.map((f) => `/${f}`)].map((f) => `--include=${f}`);
    await retry(() => this.#rsync(['-r', '--partial', ...filters, '--exclude=*', this.#remote(path), `${inbox}/`], onProgress));
    return inbox;
  }

  async manifests(folder) {
    const target = await mkdtemp(`${this.staging}/manifests-`);
    const local = join(target, folder ?? '');
    await mkdir(local, { recursive: true });
    const filters = folder === undefined
      ? [
        // Neither into system folders, nor too deep, nor into the backups themselves.
        '--exclude=[.#@$]*/', '--exclude=lost+found/', `--exclude=${'/*'.repeat(MAX_DEPTH + 2)}/`,
        `--include=${BACKUP_GLOB}/${MANIFEST}`, `--exclude=${BACKUP_GLOB}/*`, '--include=*/',
      ]
      : [`--include=/${BACKUP_GLOB}/`, `--include=/*/${MANIFEST}`];
    try {
      await this.#rsync(['-r', '--prune-empty-dirs', ...filters, '--exclude=*', this.#remote(folder), `${local}/`]);
    } catch (err) {
      if (err.missing) return []; // nothing has been backed up to this folder yet
      if (!(folder === undefined && err.onlyUnreadable)) throw err;
    }
    return readManifests(target, folder);
  }

  async folders(folder) {
    const target = await mkdtemp(`${this.staging}/folders-`);
    try {
      await this.#rsync(['--dirs', '--include=*/', '--exclude=*', this.#remote(folder), `${target}/`]);
    } catch (err) {
      if (err.missing) return null;
      throw err;
    }
    return directories(target);
  }

  async #removeEntry(parent, name) {
    // Syncing an empty directory with --delete removes exactly the included name: excluded files are never deleted.
    const empty = await mkdtemp(`${this.staging}/empty-`);
    await this.#rsync(['-r', '--delete', `--include=/${name}`, `--include=/${name}/**`, '--exclude=*', `${empty}/`, this.#remote(parent)]);
  }

  async remove(folder, dir) {
    backupPath(folder, dir);
    try {
      await this.#removeEntry(folder, dir);
    } catch (err) {
      if (!err.missing) throw err;
    }
  }

  async test() {
    const name = `.composure-test-${randomBytes(6).toString('hex')}`;
    const source = await mkdtemp(`${this.staging}/test-`);
    const target = await mkdtemp(`${this.staging}/test-`);
    await writeFile(join(source, name), name);
    try {
      await this.#rsync(['-r', `${source}/`, this.#remote()]);
      await this.#rsync(['-r', `--include=/${name}`, '--exclude=*', this.#remote(), `${target}/`]);
      if ((await readFile(join(target, name), 'utf8')) !== name) throw new Error('a test file came back with different content');
    } catch (err) {
      throw new Error(`Connected, but cannot write to the folder: ${err.message}`);
    } finally {
      await this.#removeEntry('', name).catch(() => {});
    }
    return {};
  }
}

export const openDestination = async (destination, root) => {
  const target = destination.type === 'ssh' ? new RemoteFolder(destination, root) : new MountedFolder(destination, root);
  await target.open();
  return target;
};
