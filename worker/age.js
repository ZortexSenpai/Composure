// Encryption with a password, in the format of age (https://age-encryption.org/v1), so that backups
// can be decrypted without Composure too: age -d project.tar.gz.age | tar -xzf -
//
// A file is a header and then the data in pieces of 64 KB, each one encrypted and authenticated. The
// header holds the random key of this file, encrypted with a key that scrypt makes from the password.

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { Transform } from 'node:stream';
import { promisify } from 'node:util';

export const EXTENSION = '.age';

const PIECE = 64 * 1024;
const TAG = 16;
const WORK = 18; // 2^18, as age itself uses: about a second and 256 MB for each guess of the password
const MAX_WORK = 20;
const HEADER = /^(age-encryption\.org\/v1\n-> scrypt ([A-Za-z0-9+/]{22}) ([1-9]\d?)\n([A-Za-z0-9+/]{43})\n---) ([A-Za-z0-9+/]{43})\n/;
const MAX_HEADER = 1024;
const HEADER_LENGTH = 150; // of the files encrypted here

const base64 = (data) => Buffer.from(data).toString('base64').replace(/=+$/, '');
const hkdf = (key, salt, info) => Buffer.from(hkdfSync('sha256', key, salt, info, 32));
const mac = (fileKey, header) => createHmac('sha256', hkdf(fileKey, '', 'header')).update(header).digest();

const passwordKey = (password, salt, work) =>
  promisify(scrypt)(password, Buffer.concat([Buffer.from('age-encryption.org/v1/scrypt'), salt]), 32, { N: 2 ** work, r: 8, p: 1, maxmem: 1100 * 2 ** work + 2 ** 20 });

function seal(key, nonce, data) {
  const cipher = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG });
  return Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
}

/** Returns null if the key is wrong or the data was changed. */
function open(key, nonce, sealed) {
  if (sealed.length < TAG) return null;
  const decipher = createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: TAG });
  decipher.setAuthTag(sealed.subarray(-TAG));
  try {
    return Buffer.concat([decipher.update(sealed.subarray(0, -TAG)), decipher.final()]);
  } catch {
    return null;
  }
}

/** The nonce of a piece: its number, and whether it is the last one. That is how a file that was cut off is noticed. */
function pieceNonce(number, last) {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(BigInt(number), 3);
  nonce[11] = last ? 1 : 0;
  return nonce;
}

/** Splits a stream into pieces of `size` bytes. Only the last one is shorter. */
class Pieces {
  constructor(size, handle) {
    Object.assign(this, { size, handle, rest: Buffer.alloc(0), number: 0 });
  }

  /** Handles all pieces that are certainly not the last one. */
  add(data, push) {
    const all = this.rest.length ? Buffer.concat([this.rest, data]) : data;
    let from = 0;
    for (; all.length - from > this.size; from += this.size) push(this.#next(all.subarray(from, from + this.size), false));
    this.rest = all.subarray(from);
  }

  end(push) {
    push(this.#next(this.rest, true));
  }

  #next(piece, last) {
    const result = this.handle(piece, this.number, last);
    this.number += 1;
    return result;
  }
}

/** Runs an action, which may be asynchronous, and passes its outcome to a stream's callback. */
const settle = (action, done) => Promise.resolve().then(action).then(() => done(), done);

export function encrypt(password) {
  let pieces;
  return new Transform({
    construct(done) {
      settle(async () => {
        const fileKey = randomBytes(16);
        const salt = randomBytes(16);
        const nonce = randomBytes(16);
        const wrapped = seal(await passwordKey(password, salt, WORK), Buffer.alloc(12), fileKey);
        const header = `age-encryption.org/v1\n-> scrypt ${base64(salt)} ${WORK}\n${base64(wrapped)}\n---`;
        this.push(Buffer.concat([Buffer.from(`${header} ${base64(mac(fileKey, header))}\n`), nonce]));
        const key = hkdf(fileKey, nonce, 'payload');
        pieces = new Pieces(PIECE, (piece, number, last) => seal(key, pieceNonce(number, last), piece));
      }, done);
    },
    transform(data, _, done) {
      settle(() => pieces.add(data, (piece) => this.push(piece)), done);
    },
    flush(done) {
      settle(() => pieces.end((piece) => this.push(piece)), done);
    },
  });
}

/** How long the content of a file is that was encrypted here. */
export function contentSize(bytes) {
  const sealed = bytes - HEADER_LENGTH - 16;
  return sealed - Math.ceil(sealed / (PIECE + TAG)) * TAG;
}

export class WrongPassword extends Error {}

export function decrypt(password) {
  let start = Buffer.alloc(0);
  let pieces = null;
  const damaged = () => new Error('The encrypted data is damaged or incomplete');

  /** Reads the header once it is complete. Returns the data after it, or null. */
  const readHeader = async (data) => {
    start = Buffer.concat([start, data]);
    const [header, signed, salt, work, wrapped, check] = HEADER.exec(start.subarray(0, MAX_HEADER).toString('latin1')) ?? [];
    if (!header) {
      if (start.length >= MAX_HEADER) throw new Error('This is not a file that age has encrypted with a password');
      return null;
    }
    if (start.length < header.length + 16) return null;
    if (Number(work) > MAX_WORK) throw new Error('Decrypting this file takes too much memory');
    const fileKey = open(await passwordKey(password, Buffer.from(salt, 'base64'), Number(work)), Buffer.alloc(12), Buffer.from(wrapped, 'base64'));
    if (!fileKey) throw new WrongPassword('The password is wrong');
    if (!timingSafeEqual(mac(fileKey, signed), Buffer.from(check, 'base64'))) throw damaged();
    const key = hkdf(fileKey, start.subarray(header.length, header.length + 16), 'payload');
    pieces = new Pieces(PIECE + TAG, (piece, number, last) => {
      const plain = open(key, pieceNonce(number, last), piece);
      if (!plain || (number > 0 && !plain.length)) throw damaged();
      return plain;
    });
    return start.subarray(header.length + 16);
  };

  return new Transform({
    transform(data, _, done) {
      settle(async () => {
        const encrypted = pieces ? data : await readHeader(data);
        if (encrypted) pieces.add(encrypted, (piece) => this.push(piece));
      }, done);
    },
    flush(done) {
      settle(() => {
        if (!pieces) throw damaged();
        pieces.end((piece) => this.push(piece));
      }, done);
    },
  });
}

// ---------- Which password a backup has ----------

/** An encrypted file without content, for the manifest. It shows whether a password is right, before a download of many GB. */
export async function passwordCheck(password) {
  const stream = encrypt(password);
  stream.end();
  return Buffer.concat(await stream.toArray()).toString('base64');
}

/** The password that fits the check of a backup, or null. */
export async function findPassword(passwords, check) {
  for (const password of passwords) {
    const stream = decrypt(password);
    stream.end(Buffer.from(check, 'base64'));
    try {
      await stream.toArray();
      return password;
    } catch (err) {
      if (!(err instanceof WrongPassword)) throw err;
    }
  }
  return null;
}
