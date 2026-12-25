// Where backups go. NFS and SMB shares are mounted, like folders of the Docker host; other computers
// are reached with rsync over SSH, using nothing but rsync so that restricted accounts work too. S3 is
// used through its API, see s3.js.

import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { directories, mountShare, requireInside, unmount } from './mounts.js';
import { MANIFEST, MANIFEST_VERSIONS, MAX_DEPTH, backupPath, folderProblem, isBackupDir, joinPath } from './names.js';
import { report } from './report.js';
import { retry, rsync } from './rsync.js';
import { S3 } from './s3.js';
import { SSH_HOST, sshAccess } from './ssh.js';

function parseManifest(text) {
  try {
    const manifest = JSON.parse(text);
    return MANIFEST_VERSIONS.includes(manifest?.composure) ? manifest : null;
  } catch {
    return null; // not one of ours, or damaged: leave it alone
  }
}

/** How readManifests() looks around below a local directory. */
const localFiles = (root) => ({
  folders: (folder) => directories(join(root, folder)),
  read: (path) => readFile(join(root, path), 'utf8').catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  }),
});

/**
 * Reads the manifests of the backups in one folder, or without `only` in all of them. `folders` lists the
 * names in a folder, and `read` returns a file's content; both return null for what does not exist.
 */
async function readManifests({ folders, read }, only) {
  const found = [];
  const visit = async (folder, depth) => {
    const names = await folders(folder).catch((err) => {
      // The share may hold other things too, not all of them readable.
      if (only === undefined && (err.code === 'EACCES' || err.code === 'EPERM')) return null;
      throw err;
    });
    await Promise.all((names ?? []).map(async (name) => {
      if (isBackupDir(name)) {
        const manifest = parseManifest(await read(joinPath(folder, name, MANIFEST)));
        if (manifest) found.push({ folder, dir: name, manifest });
      } else if (only === undefined && depth < MAX_DEPTH && !folderProblem(name)) {
        await visit(joinPath(folder, name), depth + 1);
      }
    }));
  };
  await visit(only ?? '', 0);
  return found;
}

/** A local place for the archives of a new backup, until they are sent. Returns the folder that stands for `dir`. */
async function makeOutbox(outbox, dir, subfolders) {
  for (const sub of ['', ...subfolders]) await mkdir(join(outbox, dir, sub), { recursive: true, mode: 0o700 });
  return join(outbox, dir);
}

/** The files in an outbox, as paths relative to it. */
const filesIn = async (outbox) =>
  (await readdir(outbox, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(relative(outbox, entry.parentPath), entry.name));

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
    return readManifests(localFiles(this.base), folder);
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

/**
 * How to copy an archive: what has arrived stays in place, and the next attempt appends the rest.
 * Without --append-verify, rsync would write the whole file again each time, next to the old one.
 * No containers are stopped meanwhile, so there is time to wait for the other computer.
 */
const ARCHIVE = ['--append-verify'];
const PATIENT = [5, 30, 60, 120, 300];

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
    // Checking what is already there can take long without a sign of life. A lost connection is noticed by ssh.
    return rsync(['--timeout=3600', '-e', `ssh ${this.ssh.args.join(' ')}`, ...args], { onProgress, env: this.ssh.env });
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
    return makeOutbox(this.outbox, dir, subfolders);
  }

  #sendOutbox(...filters) {
    return retry(() => this.#rsync(['-rt', '--omit-dir-times', ...filters, `${this.outbox}/`, this.#remote(this.folder)]), PATIENT);
  }

  /** Sends the folders and archives in workDir(). Runs after the containers are back up. */
  async upload(onProgress) {
    await this.#sendOutbox('--include=*/', '--exclude=*');
    let before = 0;
    for (const path of await filesIn(this.outbox)) {
      const file = join(this.outbox, path);
      const target = this.#remote(joinPath(this.folder, dirname(path)));
      await retry(() => this.#rsync(['-t', ...ARCHIVE, file, target], (done) => onProgress?.(before + done)), PATIENT);
      before += (await stat(file)).size;
    }
  }

  async publish(path, manifest) {
    await writeFile(join(this.outbox, basename(path), MANIFEST), manifest, { mode: 0o600 });
    // Compares the archives once more: their times are set only after rsync has checked them.
    await this.#sendOutbox();
  }

  async copyIn(source, path, args, onProgress) {
    return retry(() => this.#rsync(['--partial', ...args, ...this.ownerArgs, `${source}/`, this.#remote(path)], onProgress));
  }

  async copyOut(path, target, args, onProgress) {
    return retry(() => this.#rsync(['--partial', ...args, ...this.ownerArgs, this.#remote(path), `${target}/`], onProgress));
  }

  async download(path, files, onProgress) {
    const inbox = `${this.staging}/inbox`;
    await mkdir(inbox, { recursive: true, mode: 0o700 });
    let before = 0;
    for (const file of files) {
      const parents = file.includes('/') ? [`--include=/${dirname(file)}/`] : [];
      const filters = [...parents, `--include=/${file}`, '--exclude=*'];
      await retry(() => this.#rsync(['-r', ...ARCHIVE, ...filters, this.#remote(path), `${inbox}/`], (done) => onProgress?.(before + done)), PATIENT);
      before += await stat(join(inbox, file)).then((info) => info.size, () => 0); // the caller notices missing ones
    }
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
      await retry(() => this.#rsync(['-r', '--prune-empty-dirs', ...filters, '--exclude=*', this.#remote(folder), `${local}/`]));
    } catch (err) {
      if (err.missing) return []; // nothing has been backed up to this folder yet
      if (!(folder === undefined && err.onlyUnreadable)) throw err;
    }
    return readManifests(localFiles(target), folder);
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
    await retry(() => this.#rsync(['-r', '--delete', `--include=/${name}`, `--include=/${name}/**`, '--exclude=*', `${empty}/`, this.#remote(parent)]));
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

// ---------- S3 ----------

/** Holds only archives: objects have no owners, permissions or links. Folders are just the names of the objects in them. */
class Bucket {
  constructor({ config, secrets }, root) {
    this.staging = `${root}staging`;
    this.base = config.folder;
    this.s3 = new S3(config, secrets);
  }

  #key(path) {
    return joinPath(this.base, path);
  }

  /** What the names of all objects in a folder start with. */
  #prefix(folder) {
    const key = this.#key(folder);
    return key && `${key}/`;
  }

  async open() {
    await this.s3.check(this.#prefix(''));
  }

  async close() {
    this.s3.close();
  }

  local() {
    return null;
  }

  async workDir(folder, dir, subfolders) {
    this.folder = folder;
    this.outbox = `${this.staging}/outbox`;
    return makeOutbox(this.outbox, dir, subfolders);
  }

  /** Sends the archives in workDir(). Runs after the containers are back up. */
  async upload(onProgress) {
    let before = 0;
    for (const path of await filesIn(this.outbox)) {
      const file = join(this.outbox, path);
      await this.s3.upload(file, this.#key(joinPath(this.folder, path)), (done) => onProgress?.(before + done));
      before += (await stat(file)).size;
    }
  }

  async publish(path, manifest) {
    await this.s3.put(this.#key(`${path}/${MANIFEST}`), manifest, { patient: true });
  }

  async download(path, files, onProgress) {
    const inbox = `${this.staging}/inbox`;
    let before = 0;
    for (const file of files) {
      const target = join(inbox, file);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await this.s3.download(this.#key(`${path}/${file}`), target, (done) => onProgress?.(before + done)).catch(async (err) => {
        if (err.code !== 'NoSuchKey') throw err;
        await rm(target); // the caller notices
      });
      before += await stat(target).then((info) => info.size, () => 0);
    }
    return inbox;
  }

  manifests(folder) {
    return readManifests({ folders: (name) => this.folders(name), read: (path) => this.s3.get(this.#key(path)) }, folder);
  }

  folders(folder) {
    return this.s3.folders(this.#prefix(folder));
  }

  async remove(folder, dir) {
    const prefix = this.#prefix(backupPath(folder, dir));
    await this.s3.abortUploads(prefix).catch(() => {}); // not every server or access key can do this
    // The manifest goes last. If something fails before, the backup is still known, and deleted the next time.
    const keys = await this.s3.keys(prefix);
    keys.sort((a, b) => Number(a === prefix + MANIFEST) - Number(b === prefix + MANIFEST));
    for (const key of keys) await this.s3.delete(key);
  }

  async test() {
    const name = `.composure-test-${randomBytes(6).toString('hex')}`;
    try {
      await this.s3.put(this.#key(name), name);
      if ((await this.s3.get(this.#key(name))) !== name) throw new Error('a test file came back with different content');
    } catch (err) {
      throw new Error(`Connected, but cannot write and read there: ${err.message}`);
    }
    await this.s3.delete(this.#key(name)).catch((err) => {
      throw new Error(`Connected, but cannot delete there, so old backups would never be removed: ${err.message}`);
    });
    return {};
  }
}

const KINDS = { ssh: RemoteFolder, s3: Bucket };

export const openDestination = async (destination, root) => {
  const target = new (KINDS[destination.type] ?? MountedFolder)(destination, root);
  await target.open();
  return target;
};
