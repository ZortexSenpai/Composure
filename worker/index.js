// Runs in a short-lived container started by the server, with the folders and volumes
// to back up (or restore) mounted below /src. Reads one job, does it, and exits.

import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { openDestination } from './destinations.js';
import { rsyncExcludes } from './excludes.js';
import { checkSpace, clear, listFiles, pack, requireFolder, sha256, unpack } from './files.js';
import { backupPath } from './names.js';
import { formatBytes, report } from './report.js';

// "/" in the container; another folder when developing without Docker.
const ROOT = process.env.WORKER_ROOT || '/';
const LIST_FILE = `${ROOT}tmp/files.list`;
const COPY = ['-aH', '--numeric-ids'];
// ACLs and extended attributes. SELinux labels belong to the host, not to the data.
const ATTRIBUTES = ['-AX', '--filter=-x security.selinux'];

const plural = (n, word) => `${n.toLocaleString('en')} ${word}${n === 1 ? '' : 's'}`;

/** Tells the server that everything is prepared; it now stops the containers and then sends the signal. */
function containersStopped() {
  return new Promise((resolve) => {
    const alive = setInterval(() => {}, 60_000); // a signal handler alone does not keep Node running
    process.once('SIGUSR2', () => {
      clearInterval(alive);
      resolve();
    });
    report.send({ type: 'ready' });
  });
}

async function backup(job, destination) {
  const path = backupPath(job.folder, job.dir);
  const archive = job.format === 'archive';
  const parts = [];
  for (const part of job.parts) await requireFolder(ROOT + part.root, part.label);

  try {
    const subfolders = [...new Set(job.parts.map((p) => dirname(p.file)).filter((d) => d !== '.'))];
    const work = await destination.workDir(path, subfolders);
    if (!archive) await destination.upload(); // creates the folders

    await containersStopped();
    for (const { root, label, excludes, ...part } of job.parts) {
      const source = ROOT + root;
      const list = listFiles(source, excludes, LIST_FILE);
      report.info(`${archive ? 'Packing' : 'Copying'} ${label}: ${plural(list.files, 'file')}, ${formatBytes(list.size)}`);
      if (list.sockets) report.info(`Skipped ${plural(list.sockets, 'socket')} in ${label}; programs create them again when they start.`);
      const onProgress = report.progress(label, list.size);
      let changed;
      if (archive) {
        const packed = await pack({ root: source, listFile: LIST_FILE, target: `${work}/${part.file}`, onProgress });
        changed = packed.changed;
        parts.push({ ...part, files: list.files, size: list.size, bytes: packed.bytes, sha256: packed.sha256 });
      } else {
        // Files that are unchanged since the previous backup become hard links to it and take no space.
        const up = '../'.repeat(part.file.split('/').length + 1);
        const args = [...COPY, `--files-from=${LIST_FILE}`, '--from0', '--ignore-missing-args'];
        if (job.previousDir) args.push(`--link-dest=${up}${job.previousDir}/${part.file}`);
        const copy = (extra) => destination.copyIn(source, `${path}/${part.file}`, [...args, ...extra], onProgress);
        changed = await copy(ATTRIBUTES).catch((err) => {
          if (!err.attributes) throw err;
          report.warning(`The destination cannot store the ACLs or extended attributes of some files in ${label}. Their content is backed up without them; the archive format keeps them.`);
          return copy([]);
        });
        parts.push({ ...part, files: list.files, size: list.size, bytes: list.size });
      }
      if (changed || list.vanished) {
        report.warning(`Some files in ${label} changed while they were being read, so they may be inconsistent. Stopping the containers during the backup avoids this.`);
      }
    }
    report.send({ type: 'captured' });

    const bytes = parts.reduce((sum, p) => sum + p.bytes, 0);
    if (archive) await destination.upload(report.progress('upload', bytes));
    await destination.publish(path, `${JSON.stringify({ ...job.manifest, bytes, parts }, null, 2)}\n`);
    report.info(`Backup complete: ${formatBytes(bytes)}`);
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
  const complete = new Set(mine.map(({ dir }) => dir));
  const older = [...complete].filter((dir) => dir !== job.dir).sort().reverse();
  const expired = job.keep > 0 ? older.slice(job.keep - 1) : [];
  const incomplete = new Set(job.leftovers.filter((dir) => !complete.has(dir)));
  for (const dir of [...expired, ...incomplete]) {
    try {
      await destination.remove(job.folder, dir);
      report.info(`Deleted ${expired.includes(dir) ? 'the old' : 'the incomplete'} backup ${dir}`);
      mine = mine.filter((b) => b.dir !== dir);
      incomplete.delete(dir);
    } catch (err) {
      report.warning(`Cannot delete the old backup ${dir}: ${err.message}`);
    }
  }
  return { backups: mine, leftovers: [...incomplete] };
}

async function restore(job, destination) {
  const path = backupPath(job.folder, job.dir);
  const parts = job.parts.map((part) => ({ ...part, target: ROOT + part.root }));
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

  await containersStopped();
  for (const part of parts) checkSpace(part.target, part.size, listFiles(part.target, part.excludes, LIST_FILE).size);
  report.send({ type: 'touched' });
  for (const part of parts) {
    report.info(`Restoring ${part.label}: ${plural(part.files, 'file')}, ${formatBytes(part.size)}`);
    if (part.archive) {
      clear(part.target, part.excludes);
      await unpack({ archive: part.archive, target: part.target, onProgress: report.progress(part.label, part.bytes) });
    } else {
      const args = [...COPY, ...ATTRIBUTES, '--delete', ...rsyncExcludes(part.excludes)];
      await destination.copyOut(`${path}/${part.file}`, part.target, args, report.progress(part.label, part.size));
    }
  }
  report.info('Restore complete');
  return {};
}

const OPERATIONS = {
  backup,
  restore,
  test: async (_, destination) => destination.test(),
  scan: async (_, destination) => ({ backups: await destination.manifests() }),
  delete: async (job, destination) => {
    for (const dir of job.dirs) await destination.remove(job.folder, dir);
    return {};
  },
};

try {
  const file = `${ROOT}job/job.json`;
  const job = JSON.parse(await readFile(file, 'utf8'));
  await rm(file); // it holds the credentials
  await mkdir(`${ROOT}tmp`, { recursive: true });
  const destination = await openDestination(job.destination, ROOT);
  let result;
  try {
    result = await OPERATIONS[job.op](job, destination);
  } catch (err) {
    await destination.close().catch(() => {});
    throw err;
  }
  await destination.close();
  report.send({ type: 'result', result });
} catch (err) {
  report.send({ type: 'error', message: err.message });
  process.exitCode = 1;
}
