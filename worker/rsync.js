import { spawn } from 'node:child_process';
import { finished } from './process.js';

// Errors that are worth a retry: the connection failed or timed out midway.
const CONNECTION_ERRORS = new Set([10, 12, 30, 35, 255]);

const HINTS = [
  [/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/, "The other computer's host key is not the one saved for this destination. If you reinstalled it, forget the host key in the destination's settings and test it again. Otherwise something may be intercepting the connection."],
  [/Permission denied \((publickey|password|keyboard|gssapi|hostbased)/, 'The other computer refused the login. Check the user name and the password; with a key, check that its public key is in ~/.ssh/authorized_keys there.'],
  [/rsync: (command )?not found|rsync: No such file|command not found: rsync/, 'rsync is not installed on the other computer.'],
  [/--(acls|xattrs|fake-super).*(unknown|unrecognized|invalid)|(unknown|unrecognized|invalid) option|(ACLs|Extended attributes) are not supported/i, 'The rsync on the other computer is too old or limited for plain files. Use the archive format for this backup.'],
  [/(chown|lchown).*Operation not permitted/, 'The destination does not allow setting file owners. For NFS, export it with no_root_squash; or use the archive format, which stores owners itself.'],
  [/No space left on device|Disk quota exceeded/, 'The destination is full.'],
];

function explain(code, stderr) {
  const hint = HINTS.find(([re]) => re.test(stderr))?.[1];
  const detail = stderr
    .split('\n')
    .filter((line) => line.trim() && !/^(rsync error|@@@|\*\*\*)/.test(line))
    .slice(-3)
    .join('; ');
  const err = new Error(hint ?? `rsync failed: ${detail || `exit code ${code}`}`);
  err.retry = !hint && CONNECTION_ERRORS.has(code);
  err.attributes = /(xattr|xal_set|set_acl|acl_set).*(not supported|unsupported)/i.test(stderr);
  err.missing = /(change_dir|link_stat).*No such file or directory/.test(stderr);
  return err;
}

/** Runs rsync. Resolves to true if some files vanished while they were being copied. */
export async function rsync(args, { onProgress, env = {} } = {}) {
  const child = spawn('rsync', [...(onProgress ? ['--info=progress2'] : []), ...args], {
    env: { ...process.env, ...env, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8').on('data', (text) => {
    const match = onProgress && [...text.matchAll(/([\d,]+)\s+\d+%/g)].pop();
    if (match) onProgress(Number(match[1].replaceAll(',', '')));
  });
  const { code, stderr } = await finished(child, 'rsync');
  if (code === 0) return false;
  if (code === 24) return true;
  throw explain(code, stderr);
}
