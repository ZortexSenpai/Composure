import { spawn } from 'node:child_process';
import { finished } from './process.js';
import { sshProblem } from './ssh.js';

// Errors that are worth a retry: the connection failed or timed out midway.
const CONNECTION_ERRORS = new Set([10, 12, 30, 35, 255]);

const HINTS = [
  [/rsync: (command )?not found|rsync: No such file|command not found: rsync/, 'rsync is not installed on the other computer.'],
  [/--(acls|xattrs|fake-super).*(unknown|unrecognized|invalid)|(unknown|unrecognized|invalid) (option|modifier)|(ACLs|Extended attributes) are not supported/i, 'The rsync on the other computer is too old or limited for plain files. Use the archive format for this backup.'],
  [/(chown|lchown).*Operation not permitted/, 'The destination does not allow setting file owners. For NFS, export it with no_root_squash; or use the archive format, which stores owners itself.'],
  [/No space left on device|Disk quota exceeded/, 'The destination is full.'],
];

function explain(code, stderr, hints) {
  const [re, text] = [...hints, ...HINTS].find(([pattern]) => pattern.test(stderr)) ?? [];
  const hint = sshProblem(stderr) ?? (typeof text === 'function' ? text(re.exec(stderr)) : text) ?? null;
  const lines = stderr.split('\n').filter((line) => line.trim() && !/^(rsync error|@@@|\*\*\*)/.test(line));
  const detail = lines.slice(-3).join('; ');
  const err = new Error(hint ?? `rsync failed: ${detail || `exit code ${code}`}`);
  err.retry = !hint && CONNECTION_ERRORS.has(code);
  err.attributes = /(xattr|xal_set|set_acl|acl_set).*(not supported|unsupported)/i.test(stderr);
  err.missing = /(change_dir|link_stat|mkdir).*(No such file or directory|Not a directory)/.test(stderr);
  err.unreadable = /(opendir|change_dir) .*Permission denied/.test(stderr);
  err.onlyUnreadable = code === 23 && lines.length > 0 && lines.every((line) => /opendir .*Permission denied/.test(line));
  return err;
}

/**
 * Runs rsync. Resolves to true if some files vanished while they were being copied. `hints` are
 * explanations of errors for this case: pairs of a pattern and a text, or a function of the match.
 */
export async function rsync(args, { onProgress, env = {}, hints = [] } = {}) {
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
  throw explain(code, stderr, hints);
}
