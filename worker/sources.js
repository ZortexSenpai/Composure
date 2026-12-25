// Where the data is, if it is not on the Docker host: shares are mounted, and other computers
// reached with rsync over SSH. Restoring writes to the same places.

import { mkdir, mkdtemp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { directories, mountShare, requireInside, unmount } from './mounts.js';
import { report } from './report.js';
import { rsync } from './rsync.js';
import { SSH_HOST, sshAccess } from './ssh.js';

/** Runs an action again if the connection was lost: containers may be stopped meanwhile, so not for long. */
export async function retry(action) {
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

/** The Docker host itself, mounted by Docker. Only for browsing. */
class HostFolders {
  constructor(_, root) {
    this.base = `${root}host`;
  }

  async open() {}

  async close() {}

  folders(path) {
    return directories(join(this.base, path));
  }
}

class SharedFolders extends HostFolders {
  constructor(source, root, writable) {
    super(source, root);
    this.source = source;
    this.base = `${root}mnt/source`;
    this.writable = writable;
  }

  async open() {
    await mountShare(this.source, this.base, { readOnly: !this.writable });
  }

  close() {
    return unmount(this.base);
  }

  /** The local path of a folder in the share. */
  async folder(path) {
    const local = join(this.base, path);
    if (this.writable) await mkdir(local, { recursive: true });
    await requireInside(this.base, local, path).catch((err) => {
      throw err.code === 'ENOENT' ? new Error(`The folder "${path}" does not exist on "${this.source.name}"`) : err;
    });
    return local;
  }

  async test() {
    await directories(this.base);
  }
}

class RemoteComputer {
  constructor(source, root) {
    this.source = source;
    this.dir = `${root}tmp/ssh-source`;
    this.staging = `${root}staging`;
  }

  async open() {
    this.ssh = await sshAccess(this.dir, this.source);
    await mkdir(this.staging, { recursive: true, mode: 0o700 });
  }

  async close() {}

  async #rsync(args, { onProgress, hints = [] } = {}) {
    const { name, config } = this.source;
    const changed = await rsync(
      // Reading all files for --checksum can take long without a sign of life. A lost connection is noticed by ssh.
      ['--timeout=3600', '-z', '-e', `ssh ${this.ssh.args.join(' ')}`, ...(config.sudo ? ['--rsync-path=sudo -n rsync'] : []), ...args],
      {
        onProgress,
        env: this.ssh.env,
        hints: [
          ...hints,
          [/(?:failed to open|opendir) "([^"]+)".*Permission denied/, ([, path]) => `The user "${config.user}" may not read "${path}" on "${name}". Log in as root, turn on sudo for this source, or exclude it.`],
          [/(unknown|unrecognized|invalid) (option|modifier)|(ACLs|Extended attributes) are not supported/i, `The rsync on "${name}" is too old or limited. Install version 3.1.3 or newer there.`],
        ],
      },
    );
    const hostKey = this.known ? null : await this.ssh.newHostKey();
    if (hostKey) report.send({ type: 'hostKey', id: this.source.id, hostKey });
    this.known = true;
    return changed;
  }

  #remote(path) {
    return `${SSH_HOST}:${path.endsWith('/') ? path : `${path}/`}`;
  }

  /** Copies a folder of the other computer to a local one. */
  pull(path, target, args, { onProgress, hints }) {
    return retry(() => this.#rsync([...args, this.#remote(path), `${target}/`], { onProgress, hints })).catch((err) => {
      throw err.missing ? new Error(`The folder "${path}" does not exist on "${this.source.name}"`) : err;
    });
  }

  /** Copies a local folder to one on the other computer, which is created if needed. */
  async push(from, path, args, onProgress) {
    const empty = await mkdtemp(`${this.staging}/empty-`);
    const create = async (folder) => {
      try {
        await this.#rsync(['-r', `${empty}/`, this.#remote(folder)]);
      } catch (err) {
        if (!err.missing || folder === '/') throw err;
        await create(dirname(folder));
        await this.#rsync(['-r', `${empty}/`, this.#remote(folder)]);
      }
    };
    await retry(() => create(path));
    const hints = [
      [/(chown|lchown|mknod|mkstemp|mkdir).*(Operation not permitted|Permission denied)/, `The user "${this.source.config.user}" may not write all files and their owners on "${this.source.name}". Log in as root, or turn on sudo for this source.`],
      [/No space left on device|Disk quota exceeded/, `"${this.source.name}" has not enough free space.`],
    ];
    return retry(() => this.#rsync([...args, `${from}/`, this.#remote(path)], { onProgress, hints }));
  }

  async folders(path) {
    const target = await mkdtemp(`${this.staging}/folders-`);
    try {
      await this.#rsync(['--dirs', '--include=*/', '--exclude=*', this.#remote(`/${path}`), `${target}/`], { hints: [[/(opendir|change_dir) .*Permission denied/, () => null]] });
    } catch (err) {
      if (err.missing) return null;
      throw err;
    }
    return directories(target);
  }

  async test() {
    await this.folders('');
  }
}

export const openSource = async (source, root, { writable = false } = {}) => {
  const Type = { host: HostFolders, ssh: RemoteComputer }[source.type] ?? SharedFolders;
  const opened = new Type(source, root, writable);
  await opened.open();
  return opened;
};
