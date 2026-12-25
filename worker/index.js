// Runs in a short-lived container started by the server, with the folders and volumes to back up
// (or restore) mounted below /src, unless they are on another computer or a share, the "source".
// Reads one job, does it, and exits.

import { once } from 'node:events';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { findPassword, passwordCheck } from './age.js';
import { openDestination } from './destinations.js';
import { downloadSize, packBackup } from './download.js';
import { rsyncExcludes } from './excludes.js';
import { checkSpace, clear, distrustRecent, listFiles, pack, requireFolder, requireSpace, sha256, unpack } from './files.js';
import { backupPath, folderProblem, isBackupDir, sourceNameProblem } from './names.js';
import { formatBytes, report } from './report.js';
import { openSource } from './sources.js';

// "/" in the container; another folder when developing without Docker.
const ROOT = process.env.WORKER_ROOT || '/';
const LIST_FILE = `${ROOT}tmp/files.list`;
const COPY = ['-aHS', '--numeric-ids'];
// ACLs and extended attributes. SELinux labels belong to the host, not to the data; only a host's own
// root may set trusted ones; and the system ones are mostly the ACLs again, or cannot be set at all.
const ATTRIBUTES = ['-AX', '--filter=-x security.selinux', '--filter=-x trusted.*', '--filter=-x system.*'];

const plural = (n, word) => `${n.toLocaleString('en')} ${word}${n === 1 ? '' : 's'}`;

/** Tells the server that everything is prepared, and waits for its signal to go on. */
function serverReady(details) {
  return new Promise((resolve) => {
    const alive = setInterval(() => {}, 60_000); // a signal handler alone does not keep Node running
    process.once('SIGUSR2', () => {
      clearInterval(alive);
      resolve();
    });
    report.send({ type: 'ready', ...details });
  });
}

/** The server stops the containers before it sends the signal. */
const containersStopped = () => serverReady();

/**
 * Copies with ACLs and extended attributes, or without them where they cannot be stored.
 * `copy` gets the arguments for them.
 */
async function withAttributes(copy, label) {
  try {
    return await copy(ATTRIBUTES);
  } catch (err) {
    if (!err.attributes) throw err;
    report.warning(`The destination cannot store the ACLs or extended attributes of some files in ${label}. Their content is backed up without them; the archive format keeps them.`);
    return copy([]);
  }
}

/**
 * Copies the parts from another computer into the given local folders. If the containers there get
 * stopped, everything is copied before that, and afterwards only what has changed in the meantime.
 *
 * With `previous`, the folders are where the backup stays, and files that are unchanged since the
 * previous backup become hard links to it. The first copy then goes to the folder `first` instead
 * of the final one: updating it in place would also change the attributes of the previous backup.
 */
async function fetchParts(job, computer, folders, { first = null, previous = [] } = {}) {
  const { name } = job.source;
  const attributes = job.parts.map(() => ATTRIBUTES);
  const hints = first ? [] : [[/No space left on device|Disk quota exceeded/, `There is not enough free space on the Docker host for a copy of the data from "${name}".`]];
  const copyAll = async (targets, unchanged, suffix = '') => {
    let vanished = false;
    for (const [i, part] of job.parts.entries()) {
      const args = [...COPY, '--delete', ...rsyncExcludes(part.excludes), ...(unchanged[i] ? [`--link-dest=${unchanged[i]}`] : [])];
      const onProgress = report.progress(part.label + suffix, null);
      const copy = (more) => {
        attributes[i] = more;
        return computer.pull(part.from, targets[i], [...args, ...more], { onProgress, hints });
      };
      await mkdir(targets[i], { recursive: true, mode: 0o700 });
      if (await (attributes[i].length ? withAttributes(copy, part.label) : copy([]))) vanished = true;
    }
    return vanished;
  };

  let vanished;
  if (job.stops) {
    report.info(`Copying from "${name}" while the containers there keep running`);
    const targets = first ? folders.map((_, i) => `${first}/${i}`) : folders;
    await copyAll(targets, previous);
    for (const target of targets) distrustRecent(target);
    await containersStopped();
    report.info('Copying what has changed since');
    vanished = await copyAll(folders, first ? targets : [], ', changes');
  } else {
    await containersStopped();
    report.info(`Copying from "${name}"`);
    vanished = await copyAll(folders, previous);
  }
  report.send({ type: 'captured' });
  if (first) await rm(first, { recursive: true, force: true });
  if (vanished) report.warning(`Some files disappeared while they were being copied, so the data may be inconsistent.${job.stops ? '' : ' Stopping the containers during the backup avoids this.'}`);
}

async function backup(job, destination, source) {
  const path = backupPath(job.folder, job.dir);
  const archive = job.format === 'archive';
  const { password } = job;
  if (job.manifest.encryption && !password) throw new Error('There is no password to encrypt the backup with');
  const computer = job.source?.type === 'ssh' ? source : null;
  // Plain files go straight to where they stay, so that only changes have to be transferred.
  const direct = computer && !archive ? destination.local(path) : null;
  const parts = [];
  // Files that are unchanged since the previous backup become hard links to it and take no space.
  const linkArgs = (part) => (job.previousDir ? [`--link-dest=${'../'.repeat(part.file.split('/').length + 1)}${job.previousDir}/${part.file}`] : []);

  // Where each part can be read.
  const folders = [];
  for (const [i, part] of job.parts.entries()) {
    if (direct) folders.push(`${direct}/${part.file}`);
    else if (computer) folders.push(`${ROOT}staging/source/${i}`);
    else {
      folders.push(source ? await source.folder(part.from) : ROOT + part.root);
      await requireFolder(folders[i], part.label);
    }
  }

  try {
    const subfolders = [...new Set(job.parts.map((p) => dirname(p.file)).filter((d) => d !== '.'))];
    const work = await destination.workDir(job.folder, job.dir, subfolders);
    if (!archive) await destination.upload(); // creates the folders

    if (direct) {
      const previous = job.previousDir ? job.parts.map((part) => `${dirname(direct)}/${job.previousDir}/${part.file}`) : [];
      await fetchParts(job, computer, folders, { first: `${direct}/first-copy`, previous });
    } else if (computer) await fetchParts(job, computer, folders);
    else await containersStopped();
    for (const [i, { root, from, label, excludes, ...part }] of job.parts.entries()) {
      const list = listFiles(folders[i], excludes, LIST_FILE);
      const count = `${plural(list.files, 'file')}, ${formatBytes(list.size)}`;
      report.info(direct ? `Copied ${label}: ${count}` : `${archive ? 'Packing' : 'Copying'} ${label}: ${count}`);
      if (list.sockets) report.info(`Skipped ${plural(list.sockets, 'socket')} in ${label}; programs create them again when they start.`);
      const onProgress = report.progress(label, list.size);
      let changed = false;
      if (direct) {
        parts.push({ ...part, files: list.files, size: list.size, bytes: list.size });
      } else if (archive) {
        const packed = await pack({ root: folders[i], listFile: LIST_FILE, target: `${work}/${part.file}`, password, onProgress });
        changed = packed.changed;
        parts.push({ ...part, files: list.files, size: list.size, bytes: packed.bytes, sha256: packed.sha256 });
      } else {
        // The list begins with the folder itself, and rsync adds what is directly in it, even if it is not listed.
        const args = [...COPY, `--files-from=${LIST_FILE}`, '--from0', '--ignore-missing-args', ...rsyncExcludes(excludes), ...linkArgs(part)];
        changed = await withAttributes((more) => destination.copyIn(folders[i], `${path}/${part.file}`, [...args, ...more], onProgress), label);
        parts.push({ ...part, files: list.files, size: list.size, bytes: list.size });
      }
      if (changed || list.vanished) {
        report.warning(`Some files in ${label} changed while they were being read, so they may be inconsistent. Stopping the containers during the backup avoids this.`);
      }
    }
    if (!computer) report.send({ type: 'captured' });

    const bytes = parts.reduce((sum, p) => sum + p.bytes, 0);
    if (archive) await destination.upload(report.progress('upload', bytes));
    const encryption = password ? { ...job.manifest.encryption, check: await passwordCheck(password) } : undefined;
    await destination.publish(path, `${JSON.stringify({ ...job.manifest, encryption, bytes, parts }, null, 2)}\n`);
    report.info(`Backup complete: ${formatBytes(bytes)}${password ? ', encrypted' : ''}`);
  } catch (err) {
    const cleaned = await destination.remove(job.folder, job.dir).then(() => true, () => false);
    if (cleaned) report.send({ type: 'cleaned' });
    throw err;
  }
  return prune(job, destination);
}

/** Deletes this job's expired and incomplete backups, and returns what is left of both. */
async function prune(job, destination) {
  let mine = (await destination.manifests(job.folder)).filter(({ manifest }) => manifest.jobUid === job.uid);
  const older = mine.map(({ dir }) => dir).filter((dir) => dir !== job.dir).sort().reverse();
  const expired = (job.keep > 0 ? older.slice(job.keep - 1) : []).filter((dir) => !job.hold.includes(dir));
  const attempt = async (what, dir, action) => {
    try {
      await action();
      return true;
    } catch (err) {
      report.warning(`Cannot delete the ${what} backup ${dir}: ${err.message}`);
      return false;
    }
  };
  const remove = async (what, folder, dir) => {
    await destination.remove(folder, dir);
    report.info(`Deleted the ${what} backup ${dir}`);
  };
  const leftovers = [];
  for (const { folder, dir } of job.leftovers) {
    const done = await attempt('incomplete', dir, async () => {
      // The job's folder may have changed since then, and the backup may have been completed after all.
      const there = folder === job.folder ? mine : await destination.manifests(folder);
      if (!there.some((b) => b.dir === dir)) await remove('incomplete', folder, dir);
    });
    if (!done) leftovers.push({ folder, dir });
  }
  for (const dir of expired) {
    if (await attempt('old', dir, () => remove('old', job.folder, dir))) mine = mine.filter((b) => b.dir !== dir);
  }
  return { backups: mine, leftovers };
}

async function restore(job, destination, source) {
  const path = backupPath(job.folder, job.dir);
  const computer = job.source?.type === 'ssh' ? source : null;
  const password = job.encryption ? await findPassword(job.passwords, job.encryption.check) : null;
  if (job.encryption && !password) throw new Error('This backup is encrypted, and none of the saved passwords fits. Nothing was changed.');
  const parts = [];
  for (const part of job.parts) {
    parts.push({ ...part, target: computer ? part.to : source ? await source.folder(part.to) : ROOT + part.root });
  }
  if (job.format === 'archive') {
    const total = parts.reduce((sum, p) => sum + p.bytes, 0);
    const local = await destination.download(path, parts.map((p) => p.file), report.progress('download', total));
    for (const part of parts) {
      part.archive = `${local}/${part.file}`;
      await stat(part.archive).catch(() => {
        throw new Error(`${part.file} is missing from the backup. Nothing was changed.`);
      });
      if ((await sha256(part.archive, report.progress(`checking ${part.label}`, part.bytes))) !== part.sha256) {
        throw new Error(`${part.file} is damaged: its checksum does not match. Nothing was changed.`);
      }
    }
    report.info('The archives are intact');
  }
  // For another computer, everything is prepared here first, so that only the differences have to
  // be sent while the containers there are stopped.
  for (const [i, part] of computer ? parts.entries() : []) {
    const stored = `${path}/${part.file}`;
    if (!part.archive && destination.local(stored)) {
      part.local = destination.local(stored);
      await requireFolder(part.local, `${part.file} in the backup`);
      continue;
    }
    part.local = `${ROOT}staging/restore/${i}`;
    await mkdir(part.local, { recursive: true, mode: 0o700 });
    const onProgress = report.progress(`preparing ${part.label}`, part.bytes);
    if (part.archive) await unpack({ archive: part.archive, target: part.local, password, onProgress });
    else await destination.copyOut(stored, part.local, [...COPY, ...ATTRIBUTES], onProgress);
  }

  await containersStopped();
  if (!computer) for (const part of parts) checkSpace(part.target, part.size, listFiles(part.target, part.excludes, LIST_FILE).size);
  report.send({ type: 'touched' });
  for (const part of parts) {
    report.info(`Restoring ${part.label}: ${plural(part.files, 'file')}, ${formatBytes(part.size)}`);
    const args = [...COPY, ...ATTRIBUTES, '--delete', ...rsyncExcludes(part.excludes)];
    if (computer) {
      await computer.push(part.local, part.target, args, report.progress(part.label, null));
    } else if (part.archive) {
      clear(part.target, part.excludes);
      await unpack({ archive: part.archive, target: part.target, password, onProgress: report.progress(part.label, part.bytes) });
    } else {
      await destination.copyOut(`${path}/${part.file}`, part.target, args, report.progress(part.label, part.size));
    }
  }
  report.info('Restore complete');
  return {};
}

/** Sends a backup to stdout as one .tar file. Whatever can go wrong should do so before that, when it can still be explained. */
async function download({ folder, dir, manifest, passwords }, destination) {
  const path = backupPath(folder, dir);
  const password = manifest.encryption ? await findPassword(passwords, manifest.encryption.check) : null;
  if (manifest.encryption && !password) throw new Error('This backup is encrypted, and none of the saved passwords fits.');
  const archive = manifest.format === 'archive';
  let root = destination.local(path);
  if (!root) {
    await mkdir(`${ROOT}staging`, { recursive: true, mode: 0o700 });
    requireSpace(`${ROOT}staging`, manifest.bytes);
    const label = 'Copying from the destination';
    if (archive) root = await destination.download(path, manifest.parts.map((p) => p.file), report.progress(label, manifest.bytes));
    else {
      root = `${ROOT}staging/download/${dir}`;
      let before = 0;
      const progress = report.progress(label, manifest.bytes);
      for (const part of manifest.parts) {
        await mkdir(`${root}/${part.file}`, { recursive: true, mode: 0o700 });
        await destination.copyOut(`${path}/${part.file}`, `${root}/${part.file}`, [...COPY, ...ATTRIBUTES], (done) => progress(before + done));
        before += part.bytes;
      }
    }
  }
  for (const part of manifest.parts) {
    if (!archive) await requireFolder(`${root}/${part.file}`, `${part.file} in the backup`);
    else {
      const { size } = await stat(`${root}/${part.file}`).catch(() => {
        throw new Error(`${part.file} is missing from the backup.`);
      });
      if (size !== part.bytes) throw new Error(`${part.file} is damaged: it should have ${part.bytes} bytes, but has ${size}.`);
    }
  }

  await serverReady({ size: downloadSize(manifest, dir) });
  let bytes = 0;
  for await (const chunk of packBackup({ root, dir, manifest, password })) {
    bytes += chunk.length;
    if (!process.stdout.write(chunk)) await once(process.stdout, 'drain');
  }
  return { bytes };
}

/** Looks for backups everywhere at the destination. "locked" says that no saved password fits the newest encrypted one. */
async function scan(job, destination) {
  const found = await destination.manifests();
  // The search does not follow symlinks, so look into the folders of known backups that it did not find.
  for (const folder of job.folders) {
    if (!found.some((b) => b.folder === folder)) found.push(...(await destination.manifests(folder)));
  }
  // Symlinks can also lead to the same backup twice. The folder that is already known wins.
  const known = (b) => Number(job.folders.includes(b.folder));
  found.sort((a, b) => known(b) - known(a) || (a.folder < b.folder ? -1 : 1));
  const backups = new Map();
  for (const b of found) {
    const key = `${b.manifest.jobUid} ${b.dir}`;
    if (!backups.has(key)) backups.set(key, b);
  }
  const newest = [...backups.values()].filter((b) => b.manifest.encryption).sort((a, b) => (a.manifest.createdAt < b.manifest.createdAt ? -1 : 1)).at(-1);
  return {
    backups: [...backups.values()],
    locked: Boolean(newest) && !(await findPassword(job.passwords, newest.manifest.encryption.check)),
  };
}

/** Lists the folders in a folder, or in the closest one above it that exists. */
async function browse(job, destination, source) {
  const problem = destination ? folderProblem : (name) => sourceNameProblem(name, job.source.type);
  for (let { folder } = job; ; folder = folder.split('/').slice(0, -1).join('/')) {
    const names = await (destination ?? source).folders(folder).catch((err) => {
      if (err.code === 'EACCES' || err.unreadable) throw new Error(`There is no permission to read the folder "${folder || '/'}"`);
      throw err;
    });
    if (!names && folder) continue;
    return {
      folder,
      folders: (names ?? []).filter((name) => !problem(name)).sort(new Intl.Collator('en', { numeric: true }).compare),
      backups: destination ? (names ?? []).filter(isBackupDir).length : 0,
    };
  }
}

const OPERATIONS = {
  backup,
  restore,
  download,
  test: async (_, destination, source) => (destination ?? source).test(),
  scan,
  browse,
  unlock: async ({ passwords, check }) => ({ fits: (await findPassword(passwords, check)) !== null }),
  delete: async (job, destination) => {
    for (const dir of job.dirs) await destination.remove(job.folder, dir);
    return {};
  },
};

try {
  const file = `${ROOT}job/job.json`;
  const job = JSON.parse(await readFile(file, 'utf8'));
  await rm(file); // it holds the credentials
  if (job.op === 'download') report.leaveStdout();
  await mkdir(`${ROOT}tmp`, { recursive: true });
  const destination = job.destination ? await openDestination(job.destination, ROOT) : null;
  let source = null;
  let result;
  try {
    source = job.source ? await openSource(job.source, ROOT, { writable: job.op === 'restore' }) : null;
    result = await OPERATIONS[job.op](job, destination, source);
    if (job.op === 'restore') await source?.close();
  } catch (err) {
    await source?.close().catch(() => {});
    await destination?.close().catch(() => {});
    throw err;
  }
  await destination?.close();
  report.send({ type: 'result', result: result ?? {} });
} catch (err) {
  report.send({ type: 'error', message: err.message });
  process.exitCode = 1;
}
