// NFS and SMB shares, and looking around in mounted folders.

import { spawn } from 'node:child_process';
import { mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { finished } from './process.js';

function mountArgs({ type, config, secrets }, credentialsFile, readOnly) {
  const access = readOnly ? ['ro'] : [];
  const custom = config.options ? config.options.split(',') : [];
  if (type === 'nfs') {
    // "soft": when the server goes away, fail instead of hanging forever with containers stopped.
    // "retry=0": when it is away from the start, fail instead of trying for two minutes.
    // "nolock": NFSv3 locking needs a daemon on the client, and backups do not lock anything.
    const options = [...access, 'soft', 'timeo=300', 'retrans=3', 'retry=0', 'nolock', ...(config.version ? [`nfsvers=${config.version}`] : []), ...custom];
    const host = config.host.includes(':') ? `[${config.host}]` : config.host;
    return ['-t', 'nfs', '-o', options.join(','), `${host}:${config.share}`];
  }
  const options = [
    ...access,
    secrets.password || config.user ? `credentials=${credentialsFile}` : 'guest',
    ...(config.version ? [`vers=${config.version}`] : []),
    'file_mode=0600', 'dir_mode=0700',
    ...custom,
  ];
  return ['-t', 'cifs', '-o', options.join(','), `//${config.host}/${config.share}`];
}

export async function mountShare(share, mountPoint, { readOnly = false } = {}) {
  const { type, config, secrets } = share;
  const credentialsFile = `${mountPoint}.credentials`;
  await mkdir(mountPoint, { recursive: true });
  if (type === 'smb') {
    const lines = [`username=${config.user ?? ''}`, `password=${secrets.password ?? ''}`];
    if (config.domain) lines.push(`domain=${config.domain}`);
    await writeFile(credentialsFile, `${lines.join('\n')}\n`, { mode: 0o600 });
  }
  const child = spawn('mount', [...mountArgs(share, credentialsFile, readOnly), mountPoint], {
    env: { ...process.env, LC_ALL: 'C' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const { code, stderr } = await finished(child, 'mount');
  await rm(credentialsFile, { force: true });
  if (code !== 0) {
    const lines = stderr.split('\n').filter((line) => line.trim() && !/^Refer to/.test(line));
    // "mount: mounting … failed" only repeats what mount.nfs or mount.cifs has said before.
    const detail = (lines.length > 1 ? lines.filter((line) => !/^mount: mounting/.test(line)) : lines).join('; ');
    throw new Error(`Cannot mount the ${type.toUpperCase()} share: ${detail || `exit code ${code}`}`);
  }
}

export async function unmount(mountPoint) {
  const child = spawn('umount', [mountPoint], { stdio: ['ignore', 'ignore', 'pipe'] });
  const { code, stderr } = await finished(child, 'umount');
  if (code !== 0) throw new Error(`Cannot unmount the share, so not everything may have been written: ${stderr.trim()}`);
}

/** The names of the directories in a local directory; null if it does not exist. Symlinks do not count. */
export async function directories(path) {
  try {
    return (await readdir(path, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
}

/** Fails if a path below a mount point leads elsewhere: symlinks are followed in this container, not on the server. */
export async function requireInside(mountPoint, path, name) {
  if (!`${await realpath(path)}/`.startsWith(`${await realpath(mountPoint)}/`)) {
    throw new Error(`The folder "${name}" is a symbolic link that leads out of the mounted folder. Choose the folder it points to.`);
  }
}
