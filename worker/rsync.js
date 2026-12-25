import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { finished } from './process.js';
import { report } from './report.js';
import { sshProblem } from './ssh.js';

// Errors that are worth a retry: the connection failed or timed out midway.
const CONNECTION_ERRORS = new Set([10, 12, 30, 35, 255]);
const LOST = /^(Read from remote host .*|Timeout, server .* not responding|Connection (to .* )?(closed|reset) by .*)/m;

const HINTS = [
  [/rsync: (command )?not found|rsync: No such file|command not found: rsync/, 'rsync is not installed on the other computer.'],
  [/--(acls|xattrs|fake-super).*(unknown|unrecognized|invalid)|(unknown|unrecognized|invalid) (option|modifier)|(ACLs|Extended attributes) are not supported/i, 'The rsync on the other computer is too old or limited for plain files. Use the archive format for this backup.'],
  [/(chown|lchown).*Operation not permitted/, 'The destination does not allow setting file owners. For NFS, export it with no_root_squash; or use the archive format, which stores owners itself.'],
  [/No space left on device|Disk quota exceeded/, 'The destination is full.'],
];

function explain(code, stderr, hints) {
  const [re, text] = [...hints, ...HINTS].find(([pattern]) => pattern.test(stderr)) ?? [];
  const hint = sshProblem(stderr) ?? (typeof text === 'function' ? text(re.exec(stderr)) : text) ?? null;
  const lines = stderr.split(/[\r\n]+/).filter((line) => line.trim() && !/^(rsync error|@@@|\*\*\*|Warning: Permanently added)/.test(line));
  const detail = lines.slice(-3).join('; ');
  const retry = !hint && CONNECTION_ERRORS.has(code);
  const lost = retry && LOST.exec(lines.join('\n'))?.[1].replace(/\.$/, '');
  const err = new Error(hint ?? (lost ? `The connection was lost: ${lost}` : `rsync failed: ${detail || `exit code ${code}`}`));
  err.retry = retry;
  err.unexplained = !hint && !retry && !lines.length;
  err.attributes = /(xattr|xal_set|set_acl|acl_set).*(not supported|unsupported)/i.test(stderr);
  err.missing = /(change_dir|link_stat|mkdir).*(No such file or directory|Not a directory)/.test(stderr);
  err.unreadable = /(opendir|change_dir) .*Permission denied/.test(stderr);
  err.onlyUnreadable = code === 23 && lines.length > 0 && lines.every((line) => /opendir .*Permission denied/.test(line));
  return err;
}

async function run(args, { onProgress, env = {}, hints = [] }) {
  const child = spawn('rsync', [...(onProgress ? ['--info=progress2'] : []), ...args], {
    env: { ...process.env, ...env, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let done = 0;
  let files = 0;
  child.stdout.setEncoding('utf8').on('data', (text) => {
    files += text.match(/\(xfr#/g)?.length ?? 0;
    const match = onProgress && [...text.matchAll(/([\d,]+)B?\s+\d+%/g)].pop();
    if (match) onProgress(done = Number(match[1].replaceAll(',', '')));
  });
  const { code, stderr } = await finished(child, 'rsync');
  if (code === 0) return false;
  if (code === 24) return true;
  throw Object.assign(explain(code, stderr, hints), { done, files });
}

/**
 * Runs rsync. Resolves to true if some files vanished while they were being copied. `hints` are
 * explanations of errors for this case: pairs of a pattern and a text, or a function of the match.
 */
export async function rsync(args, options = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run(args, options);
    } catch (err) {
      // When rsync fails, it sometimes ends ssh before the reason has arrived from the other computer.
      if (!err.unexplained || attempt === 3) throw err;
    }
  }
}

const MAX_ATTEMPTS = 500;

/**
 * Runs an action that calls rsync() again if the connection was lost, after the given `waits` in
 * seconds. They start over whenever an attempt got further, so that a large copy also arrives over
 * a connection that keeps breaking. This needs --partial, or big files would start over as well.
 *
 * It got further if it completed a file, or more of the current one than the attempts before. Just
 * having sent something is not enough: of a file's holes, nothing is kept when the copy is interrupted.
 */
export async function retry(action, waits = [5, 30]) {
  let furthest = 0; // in the current file
  for (let attempt = 1, failures = 0; ; attempt += 1) {
    try {
      return await action();
    } catch (err) {
      const further = err.files > 0 || err.done >= furthest + 1e6;
      if (further) {
        failures = 0;
        furthest = err.files > 0 ? 0 : err.done;
      }
      if (!err.retry || failures === waits.length || attempt === MAX_ATTEMPTS) throw err;
      const seconds = waits[failures];
      failures += 1;
      report.warning(`${err.message}. ${further ? 'Continuing' : 'Trying again'} in ${seconds} seconds.`);
      await sleep(seconds * 1000);
    }
  }
}
