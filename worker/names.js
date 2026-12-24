// The layout of a destination, shared by the server and the worker:
//
//   <folder>/<dir>/manifest.json          written last: without it the backup is incomplete
//   <folder>/<dir>/project.tar.gz         or project/ for format "files"
//   <folder>/<dir>/volumes/<name>.tar.gz
//   <folder>/<dir>/folders/<name>.tar.gz

export const MANIFEST = 'manifest.json';

const FOLDER_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const DIR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;

/** 2026-12-24T02-00-00Z: sorts by time and is a valid name everywhere, including Windows shares. */
export const dirName = (date) => `${date.toISOString().slice(0, 19).replaceAll(':', '-')}Z`;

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

export const isBackupDir = (folder, dir) => FOLDER_RE.test(folder) && DIR_RE.test(dir);

/** Everything that deletes goes through this, so that only backup directories can ever be deleted. */
export function backupPath(folder, dir) {
  if (!isBackupDir(folder, dir)) throw new Error(`"${folder}/${dir}" is not a backup directory`);
  return `${folder}/${dir}`;
}
