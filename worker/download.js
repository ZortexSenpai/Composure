// A backup as one .tar file for the browser. It holds the same as the folder of the backup at the
// destination, but decrypted: unpacked at a destination, Composure finds the backup there again.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { dirname } from 'node:path';
import { pipeline } from 'node:stream';
import { EXTENSION, contentSize, decrypt } from './age.js';
import { tarFolders } from './files.js';
import { MANIFEST } from './names.js';
import { END, padding, tarHeader } from './tar.js';

/** The manifest of the decrypted backup. The checksums are filled in later, but are always equally long. */
function decrypted(manifest) {
  if (!manifest.encryption) return manifest;
  const parts = manifest.parts.map((part) => ({
    ...part, file: part.file.slice(0, -EXTENSION.length), bytes: contentSize(part.bytes), sha256: '0'.repeat(64),
  }));
  return { ...manifest, composure: 1, encryption: undefined, bytes: parts.reduce((sum, p) => sum + p.bytes, 0), parts };
}

const manifestText = (manifest) => Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);

const headers = (manifest, dir) => {
  const mtime = Math.floor(Date.parse(manifest.createdAt) / 1000);
  return { folder: tarHeader({ name: `${dir}/`, mode: 0o700, type: '5', mtime }), file: (name, size) => tarHeader({ name: `${dir}/${name}`, size, mtime }) };
};

/** How many bytes packBackup() returns, or null if only reading everything would tell. */
export function downloadSize(manifest, dir) {
  if (manifest.format !== 'archive') return null;
  const plain = decrypted(manifest);
  const { folder, file } = headers(manifest, dir);
  return [...plain.parts.map((p) => [p.file, p.bytes]), [MANIFEST, manifestText(plain).length]]
    .reduce((sum, [name, size]) => sum + file(name, size).length + size + padding(size).length, folder.length + END.length);
}

/** Packs the backup in the folder `root`, whose name is `dir`. Damaged data makes it fail in the end, so what was packed must then be discarded. */
export async function* packBackup({ root, dir, manifest, password }) {
  const plain = decrypted(manifest);
  const { folder, file } = headers(manifest, dir);
  yield folder;
  if (manifest.format !== 'archive') {
    const text = manifestText(plain);
    yield Buffer.concat([file(MANIFEST, text.length), text, padding(text.length)]);
    yield* tarFolders(dirname(root), manifest.parts.map((part) => `${dir}/${part.file}`));
    return;
  }

  for (const [i, part] of manifest.parts.entries()) {
    const target = plain.parts[i];
    const stored = createHash('sha256');
    const content = createHash('sha256');
    const read = async function* () {
      for await (const chunk of createReadStream(`${root}/${part.file}`, { highWaterMark: 1 << 20 })) {
        stored.update(chunk);
        yield chunk;
      }
    };
    yield file(target.file, target.bytes);
    let size = 0;
    for await (const chunk of password ? pipeline(read, decrypt(password), () => {}) : read()) {
      size += chunk.length;
      if (password) content.update(chunk);
      yield chunk;
    }
    if (stored.digest('hex') !== part.sha256 || size !== target.bytes) throw new Error(`${part.file} is damaged: its checksum does not match.`);
    if (password) target.sha256 = content.digest('hex');
    yield padding(size);
  }
  const text = manifestText(plain);
  yield Buffer.concat([file(MANIFEST, text.length), text, padding(text.length), END]);
}
