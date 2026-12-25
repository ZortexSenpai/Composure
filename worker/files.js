// Walking, packing and unpacking folders.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, lstatSync, lutimesSync, openSync, readdirSync, rmdirSync, statfsSync, unlinkSync, writeSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { decrypt, encrypt } from './age.js';
import { excludeMatcher } from './excludes.js';
import { finished } from './process.js';
import { formatBytes } from './report.js';

// See excludeMatcher: paths are handled as latin1 strings and turned into bytes for the file system.
const raw = (path) => Buffer.from(path, 'latin1');
const readable = (path) => raw(path).toString('utf8');
const ENV = { ...process.env, LC_ALL: 'C' };

const has = (command, ...args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  return result.error ? '' : result.stdout + result.stderr;
};
// GNU tar in the image; bsdtar when developing on macOS.
const GNU_TAR = has('tar', '--version').includes('GNU tar');
const GZIP = has('pigz', '--version') ? 'pigz' : 'gzip';
const KEEP_ALL = ['--numeric-owner', ...(GNU_TAR ? ['--sparse', '--acls', '--xattrs', '--xattrs-exclude=security.selinux'] : [])];

/**
 * Writes the paths below `root` to `listFile` (NUL-separated, starting with "." for the
 * root itself), leaving out excluded paths. Returns the number of files and their size.
 */
export function listFiles(root, excludes, listFile) {
  const excluded = excludeMatcher(excludes);
  const totals = { files: 0, size: 0, sockets: 0, vanished: 0 };
  const out = openSync(listFile, 'w', 0o600);
  let pending = ['.\0'];
  let pendingLength = 0;
  const flush = () => {
    writeSync(out, raw(pending.join('')));
    pending = [];
    pendingLength = 0;
  };
  const vanishedOr = (path, err) => {
    if (err.code !== 'ENOENT') throw new Error(`Cannot read "${readable(path)}" (${err.code}). Fix its permissions or exclude it.`);
    totals.vanished += 1;
  };

  const walk = (dir) => {
    let names;
    try {
      names = readdirSync(raw(dir ? `${root}/${dir}` : `${root}/.`), 'latin1').sort();
    } catch (err) {
      return vanishedOr(dir || '.', err);
    }
    for (const name of names) {
      const path = dir ? `${dir}/${name}` : name;
      if (excluded(path)) continue;
      let info;
      try {
        info = lstatSync(raw(`${root}/${path}`));
      } catch (err) {
        vanishedOr(path, err);
        continue;
      }
      if (info.isSocket()) {
        totals.sockets += 1;
        continue;
      }
      pending.push(`./${path}\0`);
      pendingLength += path.length;
      if (pendingLength > 1 << 20) flush();
      if (info.isDirectory()) walk(path);
      else {
        totals.files += 1;
        if (info.isFile()) totals.size += info.size;
      }
    }
  };
  try {
    walk('');
    flush();
  } finally {
    closeSync(out);
  }
  return totals;
}

const lastLines = (text, n = 3) => text.trim().split('\n').slice(-n).join('; ');

const TOTALS = /^Total bytes written: (\d+)/m;

const CHANGED = /file changed as we read it/;
const CHANGED_OR_GONE = /file changed as we read it|removed before we read it|No such file or directory|shrank by|socket ignored/;

/** Fails if tar did, unless all it complains about is harmless. Returns how often it did. */
function tarWarnings({ code, stderr }, harmlessRe) {
  if (code === 0) return 0;
  const lines = stderr.split('\n').filter((line) => line && !TOTALS.test(line) && !/Exiting with failure status|previous errors/.test(line));
  const harmless = lines.filter((line) => harmlessRe.test(line));
  if (lines.length === 0 || harmless.length < lines.length) throw new Error(`tar failed: ${lastLines(lines.filter((l) => !harmless.includes(l)).join('\n') || stderr) || `exit code ${code}`}`);
  return harmless.length;
}

function requireAll({ stderr }, read, root) {
  const written = Number(TOTALS.exec(stderr)?.[1]);
  // More can arrive than was counted: bsdtar leaves out the padding at the end.
  if (!(read >= written)) throw new Error(`The archive of ${root} is incomplete: tar wrote ${written} bytes, but ${read} arrived`);
}

/** Packs whole folders below `root`, without compressing them, and returns the archive in pieces. */
export async function* tarFolders(root, names) {
  const tar = spawn('tar', ['-c', '-f', '-', '-C', root, '--totals', ...KEEP_ALL, '--', ...names], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  const done = finished(tar, 'tar');
  let read = 0;
  for await (const chunk of tar.stdout) {
    read += chunk.length;
    yield chunk;
  }
  const result = await done;
  // Deleting another backup that shares files with this one also counts as a change.
  tarWarnings(result, CHANGED);
  requireAll(result, read, root);
}

/** Packs the listed files below `root` into the .tar.gz file `target`, which is encrypted if there is a password. */
export async function pack({ root, listFile, target, password, onProgress }) {
  // Before starting tar: Node discards the output of a process that ends before anything reads it.
  const file = await open(target, 'w', 0o600);
  const tar = spawn(
    'tar',
    ['-c', '-f', '-', '-C', root, '--totals', ...KEEP_ALL, '--null', '--no-recursion', '-T', listFile],
    { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const gzip = spawn(GZIP, ['-c'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const tarDone = finished(tar, 'tar');
  const gzipDone = finished(gzip, GZIP);
  const hash = createHash('sha256');
  let bytes = 0;
  let read = 0;
  try {
    await Promise.all([
      pipeline(tar.stdout, new Transform({
        transform(chunk, _, done) {
          read += chunk.length;
          onProgress?.(read);
          done(null, chunk);
        },
      }), gzip.stdin),
      pipeline(...[gzip.stdout, password && encrypt(password), new Transform({
        transform(chunk, _, done) {
          bytes += chunk.length;
          hash.update(chunk);
          done(null, chunk);
        },
      }), createWriteStream(null, { fd: file.fd, autoClose: false })].filter(Boolean)),
    ]);
    // Network file systems report a full disk or a lost connection here at the latest.
    await file.sync();
  } catch (err) {
    tar.kill();
    gzip.kill();
    throw new Error(`Cannot write ${target.split('/').pop()}: ${err.message}`);
  } finally {
    await file.close();
  }
  const result = await tarDone;
  const changed = tarWarnings(result, CHANGED_OR_GONE); // normal when containers keep running
  requireAll(result, read, root);
  const gz = await gzipDone;
  if (gz.code !== 0) throw new Error(`${GZIP} failed: ${lastLines(gz.stderr)}`);
  return { bytes, sha256: hash.digest('hex'), changed };
}

export async function sha256(path, onProgress) {
  const hash = createHash('sha256');
  let read = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) {
    hash.update(chunk);
    read += chunk.length;
    onProgress?.(read);
  }
  return hash.digest('hex');
}

export async function unpack({ archive, target, password, onProgress }) {
  const tar = spawn(
    'tar',
    [
      '-x', '-z', '-p', '-f', '-', '-C', target, '--numeric-owner',
      ...(GNU_TAR ? ['--same-owner', '--acls', '--xattrs', '--xattrs-include=*'] : []),
    ],
    { env: ENV, stdio: ['pipe', 'ignore', 'pipe'] },
  );
  const done = finished(tar, 'tar');
  let read = 0;
  const input = pipeline([createReadStream(archive, { highWaterMark: 1 << 20 }), new Transform({
    transform(chunk, _, next) {
      read += chunk.length;
      onProgress?.(read);
      next(null, chunk);
    },
  }), password && decrypt(password), tar.stdin].filter(Boolean)).catch((err) => err);
  const { code, stderr } = await done;
  const inputError = await input;
  // Without a code, it comes from decrypting; tar then only complains that its input ended early.
  if (inputError && !inputError.code) throw inputError;
  if (code !== 0) throw new Error(`tar failed: ${lastLines(stderr) || `exit code ${code}`}`);
  if (inputError && inputError.code !== 'EPIPE') throw inputError;
}

/** Deletes everything below `root` except excluded paths (and the folders leading to them). */
export function clear(root, excludes) {
  const excluded = excludeMatcher(excludes);
  const walk = (dir) => {
    let empty = true;
    for (const name of readdirSync(raw(dir ? `${root}/${dir}` : `${root}/.`), 'latin1')) {
      const path = dir ? `${dir}/${name}` : name;
      const full = raw(`${root}/${path}`);
      if (excluded(path)) empty = false;
      else if (!lstatSync(full).isDirectory()) unlinkSync(full);
      else if (!walk(path)) empty = false;
      else {
        try {
          rmdirSync(full);
        } catch (err) {
          if (err.code !== 'EBUSY') throw err; // a mount point: it stays, but is empty now
          empty = false;
        }
      }
    }
    return empty;
  };
  walk('');
}

/**
 * Makes rsync compare the content of recently written files when it updates this copy, although
 * their size and time are the same: it only looks at whole seconds, and a write through a memory
 * map changes the time only once until the data reaches the disk. An hour also allows for a clock
 * that is wrong.
 */
export function distrustRecent(root, since = Date.now() - 3_600_000) {
  const walk = (dir) => {
    for (const name of readdirSync(raw(`${root}/${dir}`), 'latin1')) {
      const path = `${dir}${name}`;
      const full = raw(`${root}/${path}`);
      const info = lstatSync(full);
      if (info.isDirectory()) walk(`${path}/`);
      else if (info.isFile() && info.mtimeMs >= since) {
        // With several links, the file may also belong to an older backup, which must not be changed.
        if (info.nlink > 1) unlinkSync(full);
        else lutimesSync(full, 0, 0);
      }
    }
  };
  walk('');
}

/** Fails unless there is space for a copy of a backup on the Docker host. */
export function requireSpace(folder, size) {
  const { bavail, bsize } = statfsSync(folder);
  if (size > bavail * bsize) throw new Error(`There is not enough free space on the Docker host for a copy of the backup: ${formatBytes(size)} needed, ${formatBytes(bavail * bsize)} available.`);
}

/** Fails unless `size` bytes fit into `root` once its current content (`current` bytes) is gone. */
export function checkSpace(root, size, current) {
  const fs = statfsSync(root);
  const free = fs.bavail * fs.bsize + current;
  if (size > free) {
    const gb = (n) => `${(n / 1e9).toFixed(1)} GB`;
    throw new Error(`Not enough free space to restore: ${gb(size)} needed, ${gb(free)} available. Nothing was changed.`);
  }
}

export async function requireFolder(path, label) {
  const info = await stat(path).catch((err) => {
    throw err.code === 'ENOENT' ? new Error(`${label} does not exist`) : err;
  });
  if (!info.isDirectory()) throw new Error(`${label} is a file; only folders can be backed up`);
}
