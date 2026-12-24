// Where backups go. NFS and SMB shares are mounted; other computers are reached
// with rsync over SSH, using nothing but rsync so that restricted accounts work too.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { MANIFEST, backupPath, isBackupDir } from './names.js';
import { finished } from './process.js';
import { report } from './report.js';
import { rsync } from './rsync.js';

const joinPath = (...parts) => parts.filter(Boolean).join('/');

function parseManifest(text) {
  try {
    const manifest = JSON.parse(text);
    return manifest.composure === 1 ? manifest : null;
  } catch {
    return null; // not one of ours, or damaged: leave it alone
  }
}

/** Reads <folder>/<dir>/manifest.json below a local directory. */
async function readManifests(root, only) {
  const list = (path) => readdir(path).catch((err) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
    throw err;
  });
  const found = [];
  for (const folder of only ? [only] : await list(root)) {
    for (const dir of await list(join(root, folder))) {
      if (!isBackupDir(folder, dir)) continue;
      const text = await readFile(join(root, folder, dir, MANIFEST), 'utf8').catch((err) => {
        if (err.code === 'ENOENT') return '';
        throw err;
      });
      const manifest = parseManifest(text);
      if (manifest) found.push({ folder, dir, manifest });
    }
  }
  return found;
}

// ---------- NFS and SMB ----------

function mountArgs({ type, config, secrets }, credentialsFile) {
  const custom = config.options ? config.options.split(',') : [];
  if (type === 'nfs') {
    // "soft": when the server goes away, fail instead of hanging forever with containers stopped.
    // "retry=0": when it is away from the start, fail instead of trying for two minutes.
    // "nolock": NFSv3 locking needs a daemon on the client, and backups do not lock anything.
    const options = ['soft', 'timeo=300', 'retrans=3', 'retry=0', 'nolock', ...(config.version ? [`nfsvers=${config.version}`] : []), ...custom];
    const host = config.host.includes(':') ? `[${config.host}]` : config.host;
    return ['-t', 'nfs', '-o', options.join(','), `${host}:${config.share}`];
  }
  const options = [
    secrets.password || config.user ? `credentials=${credentialsFile}` : 'guest',
    ...(config.version ? [`vers=${config.version}`] : []),
    'file_mode=0600', 'dir_mode=0700',
    ...custom,
  ];
  return ['-t', 'cifs', '-o', options.join(','), `//${config.host}/${config.share}`];
}

class MountedShare {
  constructor(destination, root) {
    this.destination = destination;
    this.mountPoint = `${root}mnt/destination`;
    this.credentialsFile = `${root}tmp/smb-credentials`;
    this.base = joinPath(this.mountPoint, destination.config.folder);
  }

  async open() {
    const { type, config, secrets } = this.destination;
    await mkdir(this.mountPoint, { recursive: true });
    if (type === 'smb') {
      const lines = [`username=${config.user ?? ''}`, `password=${secrets.password ?? ''}`];
      if (config.domain) lines.push(`domain=${config.domain}`);
      await writeFile(this.credentialsFile, `${lines.join('\n')}\n`, { mode: 0o600 });
    }
    const child = spawn('mount', [...mountArgs(this.destination, this.credentialsFile), this.mountPoint], {
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const { code, stderr } = await finished(child, 'mount');
    await rm(this.credentialsFile, { force: true });
    if (code !== 0) {
      const lines = stderr.split('\n').filter((line) => line.trim() && !/^Refer to/.test(line));
      // "mount: mounting … failed" only repeats what mount.nfs or mount.cifs has said before.
      const detail = (lines.length > 1 ? lines.filter((line) => !/^mount: mounting/.test(line)) : lines).join('; ');
      throw new Error(`Cannot mount the ${type.toUpperCase()} share: ${detail || `exit code ${code}`}`);
    }
    this.mounted = true;
    await mkdir(this.base, { recursive: true });
  }

  async close() {
    if (!this.mounted) return;
    const child = spawn('umount', [this.mountPoint], { stdio: ['ignore', 'ignore', 'pipe'] });
    const { code, stderr } = await finished(child, 'umount');
    if (code !== 0) throw new Error(`Cannot unmount the share, so the backup may be incomplete: ${stderr.trim()}`);
  }

  /** A local directory to write a new backup's archives to. */
  async workDir(path, subfolders) {
    for (const folder of ['', ...subfolders]) await mkdir(join(this.base, path, folder), { recursive: true, mode: 0o700 });
    return join(this.base, path);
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

  manifests(folder) {
    return readManifests(this.base, folder);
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
      throw new Error(`Connected, but cannot write to the share: ${err.message}`);
    } finally {
      await rm(file, { force: true });
    }
    const fs = await statfs(this.base);
    return { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize };
  }
}

// ---------- Another computer over SSH ----------

class RemoteComputer {
  constructor(destination, root) {
    this.destination = destination;
    this.staging = `${root}staging`;
    this.sshDir = `${root}tmp/ssh`;
    this.base = destination.config.folder || '.';
    // Accounts other than root cannot set owners; rsync then keeps them in extended attributes.
    this.ownerArgs = destination.config.user === 'root' ? [] : ['-M--fake-super'];
  }

  #rsync(args, onProgress) {
    const env = { SSH_ASKPASS_REQUIRE: 'force', SSH_ASKPASS: `${this.sshDir}/askpass`, COMPOSURE_SSH_PASSWORD: this.destination.secrets.password ?? '' };
    return rsync(['--timeout=300', '-e', `ssh -F ${this.sshDir}/config`, ...args], { onProgress, env });
  }

  #remote(path = '') {
    return `composure:${joinPath(this.base, path)}/`;
  }

  async #retry(action) {
    for (const seconds of [10, 30, null]) {
      try {
        return await action();
      } catch (err) {
        if (!err.retry || seconds === null) throw err;
        report.warning(`${err.message}. Trying again in ${seconds} seconds.`);
        await sleep(seconds * 1000);
      }
    }
  }

  async open() {
    const { config, secrets } = this.destination;
    await mkdir(this.sshDir, { recursive: true, mode: 0o700 });
    const knownHosts = `${this.sshDir}/known_hosts`;
    const password = config.auth === 'password';
    await writeFile(knownHosts, config.hostKey ? `composure ${config.hostKey}\n` : '');
    await writeFile(`${this.sshDir}/askpass`, '#!/bin/sh\nprintf "%s\\n" "$COMPOSURE_SSH_PASSWORD"\n', { mode: 0o700 });
    if (!password) await writeFile(`${this.sshDir}/key`, `${secrets.privateKey.trim()}\n`, { mode: 0o600 });
    const options = {
      HostName: config.host,
      Port: config.port,
      User: config.user,
      HostKeyAlias: 'composure',
      UserKnownHostsFile: knownHosts,
      GlobalKnownHostsFile: '/dev/null',
      StrictHostKeyChecking: config.hostKey ? 'yes' : 'accept-new',
      UpdateHostKeys: 'no',
      ConnectTimeout: 20,
      ServerAliveInterval: 15,
      ServerAliveCountMax: 4,
      ...(password
        ? { PreferredAuthentications: 'password,keyboard-interactive', PubkeyAuthentication: 'no', NumberOfPasswordPrompts: 1 }
        : { PreferredAuthentications: 'publickey', IdentityFile: `${this.sshDir}/key`, IdentitiesOnly: 'yes', BatchMode: 'yes' }),
    };
    await writeFile(`${this.sshDir}/config`, `Host composure\n${Object.entries(options).map(([k, v]) => `  ${k} ${v}\n`).join('')}`);

    // Creates the folder if needed, and proves that login and rsync work before any container stops.
    await mkdir(this.staging, { recursive: true, mode: 0o700 });
    const empty = await mkdtemp(`${this.staging}/empty-`);
    await this.#rsync(['-r', `${empty}/`, this.#remote()]);
    if (!config.hostKey) {
      const hostKey = (await readFile(knownHosts, 'utf8')).trim().split('\n')[0]?.split(' ').slice(1, 3).join(' ');
      if (hostKey) report.send({ type: 'hostKey', hostKey });
    }
  }

  async close() {}

  async workDir(path, subfolders) {
    this.outbox = `${this.staging}/outbox`;
    for (const folder of ['', ...subfolders]) await mkdir(join(this.outbox, path, folder), { recursive: true, mode: 0o700 });
    return join(this.outbox, path);
  }

  /** Sends the archives written to workDir(). Runs after the containers are back up. */
  async upload(onProgress) {
    await this.#retry(() => this.#rsync(['-rt', '--omit-dir-times', '--partial', `${this.outbox}/`, this.#remote()], onProgress));
  }

  async publish(path, manifest) {
    await writeFile(join(this.outbox, path, MANIFEST), manifest, { mode: 0o600 });
    await this.upload();
  }

  async copyIn(source, path, args, onProgress) {
    return this.#rsync([...args, ...this.ownerArgs, `${source}/`, this.#remote(path)], onProgress);
  }

  async copyOut(path, target, args, onProgress) {
    return this.#retry(() => this.#rsync([...args, ...this.ownerArgs, this.#remote(path), `${target}/`], onProgress));
  }

  async download(path, files, onProgress) {
    const inbox = `${this.staging}/inbox`;
    await mkdir(inbox, { recursive: true, mode: 0o700 });
    const parents = [...new Set(files.filter((f) => f.includes('/')).map((f) => `/${f.split('/')[0]}/`))];
    const filters = [...parents, ...files.map((f) => `/${f}`)].map((f) => `--include=${f}`);
    await this.#retry(() => this.#rsync(['-r', '--partial', ...filters, '--exclude=*', this.#remote(path), `${inbox}/`], onProgress));
    return inbox;
  }

  async manifests(folder) {
    const target = await mkdtemp(`${this.staging}/manifests-`);
    const filters = folder ? [`/*/`, `/*/${MANIFEST}`] : ['/*/', '/*/*/', `/*/*/${MANIFEST}`];
    try {
      await this.#rsync(
        ['-r', '--prune-empty-dirs', ...filters.map((f) => `--include=${f}`), '--exclude=*', this.#remote(folder ?? ''), `${target}/${folder ?? ''}`],
      );
    } catch (err) {
      if (err.missing) return []; // nothing has been backed up to this folder yet
      throw err;
    }
    return readManifests(target, folder);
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
  const target = destination.type === 'ssh' ? new RemoteComputer(destination, root) : new MountedShare(destination, root);
  await target.open();
  return target;
};
