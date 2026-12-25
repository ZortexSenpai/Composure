// The layout of a destination, shared by the server and the worker:
//
//   <folder>/<dir>/manifest.json          written last: without it the backup is incomplete
//   <folder>/<dir>/project.tar.gz         or project/ for format "files"
//   <folder>/<dir>/volumes/<name>.tar.gz
//   <folder>/<dir>/folders/<name>.tar.gz
//
// Encrypted archives end in .tar.gz.age.
//
// <folder> is chosen per job. It may be nested, or empty for the destination's own folder.

export const MANIFEST = 'manifest.json';

/** 2 is for encrypted backups: versions that do not know them must not try to restore them. */
export const MANIFEST_VERSIONS = [1, 2];

/** How many levels deep a job's folder may be. Looking for backups goes no deeper. */
export const MAX_DEPTH = 6;

const DIR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z(-[0-9a-f]{8})?$/;

/**
 * 2026-12-24T02-00-00Z-1b9d6bcd: sorts by time and is a valid name everywhere, including Windows
 * shares. The end belongs to the job: two hosts may back up to one folder in the same second.
 */
export const dirName = (date, jobUid) => `${date.toISOString().slice(0, 19).replaceAll(':', '-')}Z-${jobUid.slice(0, 8)}`;

export const isBackupDir = (dir) => DIR_RE.test(dir);

export const joinPath = (...parts) => parts.filter(Boolean).join('/');

/** Says why a folder below a destination cannot hold backups, or returns null. */
export function folderProblem(folder) {
  if (folder === '') return null;
  const names = folder.split('/');
  if (names.length > MAX_DEPTH) return `must not be more than ${MAX_DEPTH} levels deep`;
  for (const name of names) {
    if (name === '' || name === '.' || name === '..') return 'must not contain empty names, "." or ".."';
    // Not possible on Windows shares, or wildcards for rsync. U+FFFD stands for bytes that are not UTF-8.
    if (/[\x00-\x1f\x7f\\:*?"<>|[\]\ufffd]/.test(name)) return 'must not contain any of \\ : * ? " < > | [ ]';
    // Trash, snapshots, thumbnails: a NAS may empty them, and they hold copies of other folders.
    if (/^([.#@$]|lost\+found$|System Volume Information$)/i.test(name)) return `must not contain "${name}", which looks like a system folder`;
    if (DIR_RE.test(name)) return `must not be inside a backup ("${name}")`;
  }
  return null;
}

/** Says why this name cannot be part of a path on a source of this type, or returns null. */
export function sourceNameProblem(name, type) {
  if (/[\x00-\x1f\x7f\ufffd]/.test(name)) return 'must not contain control characters';
  if (type === 'ssh' && /[\\*?[\]]/.test(name)) return 'must not contain any of \\ * ? [ ]'; // wildcards for rsync
  return null;
}

export function slug(text) {
  const out = text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '-')
    .replace(/^[-_]+|-+$/g, '')
    .slice(0, 63)
    .replace(/-+$/, '');
  return out || 'backup';
}

/** Everything that deletes goes through this, so that only backup directories can ever be deleted. */
export function backupPath(folder, dir) {
  if (folderProblem(folder) || !isBackupDir(dir)) throw new Error(`"${joinPath(folder, dir)}" is not a backup directory`);
  return joinPath(folder, dir);
}
