// A small client for Amazon S3 and compatible object storage, with only what backups need.
// Large files are sent in parts, so that a connection that breaks only costs the current ones.

import { createHash, createHmac } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { report } from './report.js';

const PART_SIZE = 8 * 1024 * 1024;
const MAX_PARTS = 10_000; // S3 allows no more, so parts of huge files are larger
const PARALLEL = 4;
const IDLE = 120_000;

// Seconds to wait after each failure in a row. While archives travel, no containers are stopped.
const QUICK = [1, 5, 15];
const PATIENT = [1, 5, 30, 60, 120, 300];

// ---------- Signing requests ----------

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
const encode = (text) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const queryString = (query) =>
  Object.entries(query).map(([name, value]) => `${encode(name)}=${encode(String(value))}`).sort().join('&');

/** Signature Version 4: returns all headers of the request. `path` and `query` are already encoded. */
export function sign({ method, path, query, headers, bodyHash }, { region, accessKey, secretKey }, now = new Date()) {
  const time = now.toISOString().replace(/[-:]|\.\d+/g, ''); // 20261224T020000Z
  const day = time.slice(0, 8);
  const all = { ...headers, 'x-amz-content-sha256': bodyHash, 'x-amz-date': time };
  const names = Object.keys(all).sort();
  const request = [method, path, query, ...names.map((name) => `${name}:${all[name]}`), '', names.join(';'), bodyHash].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const key = [day, region, 's3', 'aws4_request'].reduce(hmac, `AWS4${secretKey}`);
  const signature = hmac(key, `AWS4-HMAC-SHA256\n${time}\n${scope}\n${sha256(request)}`).toString('hex');
  return { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope},SignedHeaders=${names.join(';')},Signature=${signature}` };
}

// ---------- Answers ----------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (text) =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, decimal, name) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : decimal ? String.fromCodePoint(Number(decimal)) : ENTITIES[name] ?? all);

/** What is inside every <tag> of an XML answer. */
const inside = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}(?: [^>]*)?>([^]*?)</${tag}>`, 'g'))].map((match) => match[1]);
const value = (xml, tag) => unescape(inside(xml, tag)[0] ?? '');

const CERTIFICATE = /^(CERT_|ERR_TLS_CERT|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_)/;

/** Explains why there was no answer, or not a whole one. */
function connectionError(err, { host, hostname }) {
  const { code = '', message } = err;
  const problem = (text, temporary = false) => Object.assign(new Error(text), { temporary });
  if (code === 'ENOSPC' || code === 'EDQUOT') return problem('There is not enough free space on the Docker host for a copy of the archives');
  if (err.name === 'AbortError' || /^(EIO|ENOENT|EACCES|EROFS)$/.test(code)) return err; // not the connection, but a local file
  if (CERTIFICATE.test(code)) return problem(`The certificate of ${host} cannot be verified: ${message.split(';')[0]}`);
  if (code === 'EPROTO') return problem(`${host} does not use HTTPS. If it is in your own network, start its address with http://`);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return problem(`"${hostname}" cannot be found`, true);
  if (code === 'ECONNREFUSED') return problem(`Nothing answers at ${host}`, true);
  return problem(`The connection to ${host} was lost: ${message || code}`, true);
}

const EXPLANATIONS = {
  NoSuchBucket: (bucket) => `The bucket "${bucket}" does not exist`,
  InvalidAccessKeyId: () => 'The access key does not exist there',
  SignatureDoesNotMatch: () => 'The secret key does not belong to the access key',
  RequestTimeTooSkewed: () => 'The clock of the Docker host is wrong, so the requests are refused',
  AccessDenied: (bucket, message) => `The access key is not allowed to do this in the bucket "${bucket}"${message ? ` (${message})` : ''}`,
};
const TEMPORARY = new Set([408, 429, 500, 502, 503, 504]);

/** Explains an answer that is an error. */
function answerError(status, text, bucket) {
  const code = value(text, 'Code') || { 403: 'AccessDenied', 404: 'NotFound' }[status] || '';
  const message = value(text, 'Message') || (/<(!doctype|html)/i.test(text) ? '' : text.trim().slice(0, 200));
  const explained = EXPLANATIONS[code]?.(bucket, message.replace(/\.$/, ''));
  return Object.assign(new Error(explained ?? `The S3 server answered: ${[code || status, message].filter(Boolean).join(', ')}`), {
    code, status, temporary: TEMPORARY.has(status) || code === 'RequestTimeout',
  });
}

/** Many providers have the region in their address, like s3.us-west-004.backblazeb2.com. */
export const regionIn = (endpoint) => /^https?:\/\/s3[.-]([a-z0-9-]+)\.[^./]+\.[^/]+/.exec(endpoint)?.[1] ?? null;

// ---------- The client ----------

export class S3 {
  /** Without an endpoint, the bucket is at Amazon. `addressing` says where its name goes: path, host or, if empty, what fits. */
  constructor({ endpoint, region, bucket, addressing, accessKey }, { secretKey }) {
    Object.assign(this, { endpoint, bucket, accessKey, secretKey });
    this.region = region || regionIn(endpoint) || 'us-east-1';
    // A certificate for *.s3.amazonaws.com is not valid for names with dots.
    this.inHost = addressing ? addressing === 'host' : !endpoint && !bucket.includes('.');
    this.transport = (endpoint || 'https:').startsWith('https:') ? https : http;
    this.agent = new this.transport.Agent({ keepAlive: true, maxSockets: 2 * PARALLEL });
  }

  close() {
    this.agent.destroy();
  }

  #address(key) {
    const url = new URL(this.endpoint || `https://s3.${this.region}.amazonaws.com`);
    const prefix = this.inHost ? `${this.bucket}.` : '';
    const folder = url.pathname.replace(/\/$/, '') + (this.inHost ? '' : `/${this.bucket}`);
    return {
      host: prefix + url.host,
      hostname: prefix + url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port || undefined,
      path: `${folder}/${key.split('/').map(encode).join('/')}`,
    };
  }

  /**
   * One request. `body` is a text or { file, start, size, hash, onSent }. Resolves to the headers and
   * the text of the answer, or hands a good answer to `read` as a stream.
   */
  async #request(method, key, { query = {}, headers = {}, body = '', read = null, signal, idle = IDLE } = {}) {
    const { host, hostname, port, path } = this.#address(key);
    const search = queryString(query);
    const signed = sign({ method, path, query: search, headers: { host, ...headers }, bodyHash: body.hash ?? sha256(body) }, this);
    const length = body.file ? body.size : Buffer.byteLength(body);
    let request;
    try {
      const answer = await new Promise((resolve, reject) => {
        request = this.transport.request({
          method, hostname, port, agent: this.agent, signal, timeout: idle,
          path: search ? `${path}?${search}` : path,
          headers: { ...signed, ...(length || method === 'PUT' || method === 'POST' ? { 'content-length': length } : {}) },
        }, resolve);
        request.on('timeout', () => request.destroy(new Error(`no answer for ${idle / 1000} seconds`)));
        request.on('error', reject);
        if (!body.file) request.end(body);
        else {
          const count = new Transform({ transform: (chunk, _, done) => (body.onSent(chunk.length), done(null, chunk)) });
          pipeline(createReadStream(body.file, { start: body.start, end: body.start + body.size - 1 }), count, request).catch(reject);
        }
      });
      const { statusCode: status, headers: received } = answer;
      if (read && status < 300) return await read(answer);
      const text = (await answer.setEncoding('utf8').toArray()).join('');
      if (status < 300) return { headers: received, text };
      throw Object.assign(answerError(status, text, this.bucket), { region: received['x-amz-bucket-region'] ?? value(text, 'Region') });
    } catch (err) {
      if (!request?.writableFinished) request?.destroy(); // refused before everything was sent
      throw err.status ? err : connectionError(err, { host, hostname });
    }
  }

  /** The bucket may be in another region than expected. The answer then names the right one. */
  async #send(method, key, options) {
    try {
      return await this.#request(method, key, options);
    } catch (err) {
      const wrong = [301, 307].includes(err.status) || err.code === 'AuthorizationHeaderMalformed';
      if (!wrong || !/^[\w-]+$/.test(err.region) || err.region === this.region) throw err;
      this.region = err.region;
      return this.#request(method, key, options);
    }
  }

  /** Tries again after errors that may pass. The waits start over whenever an attempt got further. */
  async #persist(action, waits = QUICK, signal) {
    for (let failures = 0; ; failures += 1) {
      try {
        const result = await action();
        this.troubled = false;
        return result;
      } catch (err) {
        if (err.further) failures = 0;
        if (!err.temporary || failures >= waits.length) throw err;
        // Single failures are normal, and all parts notice a lost connection at the same time.
        if (failures > 0 && !this.troubled) {
          this.troubled = true;
          report.info(`${err.message}. Trying again.`);
        }
        await sleep(waits[failures] * 1000, null, { signal });
      }
    }
  }

  #call(method, key, options, waits) {
    return this.#persist(() => this.#send(method, key, options), waits);
  }

  // ---------- Looking around ----------

  /** The answers to a listing, page by page. */
  async* #pages(query, { idle, waits } = {}) {
    for (let token = null; token !== ''; ) {
      const { text } = await this.#call('GET', '', { idle, query: { 'list-type': 2, ...query, ...(token ? { 'continuation-token': token } : {}) } }, waits);
      if (!text.includes('<ListBucketResult')) throw new Error(`There is no S3 server at ${this.endpoint}, but something else`);
      yield text;
      token = value(text, 'IsTruncated') === 'true' ? value(text, 'NextContinuationToken') : '';
    }
  }

  /** Fails if the bucket cannot be reached, and sooner than the others: this is the first request. */
  async check(prefix) {
    await this.#pages({ prefix, 'max-keys': 1 }, { idle: 15_000, waits: [1, 5] }).next();
  }

  /** The names of the "folders" below a prefix that is empty or ends with a slash; null if there is nothing. */
  async folders(prefix) {
    const names = [];
    let exists = false;
    for await (const page of this.#pages({ prefix, delimiter: '/' })) {
      const found = inside(page, 'CommonPrefixes').flatMap((entry) => inside(entry, 'Prefix')).map(unescape);
      if (found.length || inside(page, 'Contents').length) exists = true;
      names.push(...found.map((name) => name.slice(prefix.length, -1)).filter(Boolean));
    }
    return exists ? names : null;
  }

  async keys(prefix) {
    const keys = [];
    for await (const page of this.#pages({ prefix })) keys.push(...inside(page, 'Contents').map((entry) => value(entry, 'Key')));
    return keys;
  }

  // ---------- Small objects ----------

  async put(key, text, { patient = false } = {}) {
    await this.#call('PUT', key, { body: text }, patient ? PATIENT : QUICK);
  }

  /** The content of an object, or null if it does not exist. */
  async get(key) {
    try {
      return (await this.#call('GET', key)).text;
    } catch (err) {
      if (err.code === 'NoSuchKey') return null;
      throw err;
    }
  }

  async delete(key) {
    await this.#call('DELETE', key);
  }

  // ---------- Files ----------

  /** Sends a part of a file, or all of it. The server compares the content with the hash. */
  async #sendRange(key, query, { file, start, size }, onSent, signal) {
    const hash = createHash('sha256');
    for await (const chunk of size ? createReadStream(file, { start, end: start + size - 1, highWaterMark: 1 << 20 }) : []) hash.update(chunk);
    const body = size ? { file, start, size, hash: hash.digest('hex') } : '';
    return this.#persist(async () => {
      let sent = 0;
      if (size) {
        body.onSent = (bytes) => {
          sent += bytes;
          onSent(bytes);
        };
      }
      try {
        return (await this.#send('PUT', key, { query, body, signal })).headers.etag;
      } catch (err) {
        onSent(-sent);
        throw err;
      }
    }, PATIENT, signal);
  }

  async upload(file, key, onProgress) {
    const { size } = await stat(file);
    let done = 0;
    const onSent = (bytes) => {
      done += bytes;
      onProgress?.(done);
    };
    const partSize = Math.max(PART_SIZE, Math.ceil(size / MAX_PARTS));
    if (size <= partSize) {
      await this.#sendRange(key, {}, { file, start: 0, size }, onSent);
      return;
    }

    const uploadId = value((await this.#call('POST', key, { query: { uploads: '' } }, PATIENT)).text, 'UploadId');
    const etags = [];
    const stop = new AbortController();
    let next = 0;
    const sendParts = async () => {
      while (next * partSize < size && !stop.signal.aborted) {
        const number = (next += 1);
        const start = (number - 1) * partSize;
        etags[number - 1] = await this.#sendRange(key, { partNumber: number, uploadId }, { file, start, size: Math.min(partSize, size - start) }, onSent, stop.signal);
      }
    };
    try {
      // When one fails for good, the others end too. The first reason counts.
      await Promise.all(Array.from({ length: PARALLEL }, () => sendParts().catch((err) => stop.abort(err))));
      stop.signal.throwIfAborted();
      await this.#complete(key, uploadId, etags, size);
    } catch (err) {
      await this.#abort(key, uploadId).catch(() => {});
      throw err;
    }
  }

  async #complete(key, uploadId, etags, size) {
    const parts = etags.map((etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${etag}</ETag></Part>`);
    const body = `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${parts.join('')}</CompleteMultipartUpload>`;
    await this.#persist(async () => {
      try {
        const { text } = await this.#send('POST', key, { query: { uploadId }, body, idle: 600_000 });
        if (text.includes('<Error>')) throw answerError(500, text, this.bucket); // can also come after "200 OK"
      } catch (err) {
        // Done already, if only the answer to the attempt before got lost.
        if (err.code !== 'NoSuchUpload') throw err;
        const { headers } = await this.#send('HEAD', key);
        if (Number(headers['content-length']) !== size) throw err;
      }
    }, PATIENT);
  }

  async #abort(key, uploadId) {
    await this.#call('DELETE', key, { query: { uploadId } });
  }

  /** Parts of uploads that never ended are not listed as objects, but take up space, which providers charge for. */
  async abortUploads(prefix) {
    const { text } = await this.#call('GET', '', { query: { uploads: '', prefix } });
    for (const upload of inside(text, 'Upload')) await this.#abort(value(upload, 'Key'), value(upload, 'UploadId'));
  }

  /** Loads an object into a file, and continues where it stopped if the connection breaks. */
  async download(key, file, onProgress) {
    const out = await open(file, 'w', 0o600);
    let done = 0;
    let furthest = 0;
    try {
      await this.#persist(async () => {
        const from = done;
        const headers = from ? { range: `bytes=${from}-` } : {};
        try {
          await this.#send('GET', key, {
            headers,
            read: async (answer) => {
              if (answer.statusCode !== 206) done = 0; // everything from the start
              for await (const chunk of answer) {
                await out.write(chunk, 0, chunk.length, done);
                done += chunk.length;
                onProgress?.(done);
              }
            },
          });
        } catch (err) {
          if (err.status === 416 && from) return; // it was complete already
          err.further = done > furthest;
          furthest = Math.max(furthest, done);
          throw err;
        }
      }, PATIENT);
    } finally {
      await out.close();
    }
  }
}
