// Writes the headers of tar archives, for contents that are streamed.

const BLOCK = 512;
const MAX_NAME = 100;
const MAX_SIZE = 8 ** 11 - 1; // 8 GB: the field has 11 octal digits

/** Fills a content up to whole blocks. */
export const padding = (size) => Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);

/** What an archive ends with. */
export const END = Buffer.alloc(2 * BLOCK);

function block({ name, size, mode, type, mtime }) {
  const header = Buffer.alloc(BLOCK);
  const octal = (value, length) => `${value.toString(8).padStart(length, '0')}\0`;
  header.write(name, 0, MAX_NAME);
  header.write(octal(mode, 7), 100);
  header.write(octal(0, 7), 108);
  header.write(octal(0, 7), 116);
  header.write(octal(size, 11), 124);
  header.write(octal(mtime, 11), 136);
  header.write('        ', 148);
  header.write(type, 156);
  header.write('ustar\x0000', 257, 'latin1');
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return header;
}

/** "<length of all this> key=value\n" */
function record(key, value) {
  const rest = Buffer.byteLength(` ${key}=${value}\n`);
  let length = rest + 1;
  while (rest + String(length).length !== length) length += 1;
  return `${length} ${key}=${value}\n`;
}

/** The header of a file, or with type "5" of a folder. What does not fit into it goes into an extra entry before it. */
export function tarHeader({ name, size = 0, mode = 0o600, type = '0', mtime = Math.floor(Date.now() / 1000) }) {
  const extra = Buffer.from((Buffer.byteLength(name) > MAX_NAME ? record('path', name) : '') + (size > MAX_SIZE ? record('size', size) : ''));
  return Buffer.concat([
    ...(extra.length ? [block({ name: 'PaxHeader', size: extra.length, mode, type: 'x', mtime }), extra, padding(extra.length)] : []),
    block({ name, size: size > MAX_SIZE ? 0 : size, mode, type, mtime }),
  ]);
}
