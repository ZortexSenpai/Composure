// A small client for the parts of the Docker Engine API that Composure needs.

import { Agent, request } from 'node:http';

export class DockerError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

/** A tar archive holding one file, for "PUT /containers/{id}/archive". */
export function tarFile(name, content) {
  const body = Buffer.from(content);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write('0000600\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136);
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\x0000', 257, 'latin1');
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512 + 1024)]);
}

/** Splits Docker's multiplexed log stream into lines of { stream: 'stdout' | 'stderr', line }. */
export async function* logLines(stream) {
  let buffer = Buffer.alloc(0);
  const partial = { stdout: '', stderr: '' };
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  for await (const chunk of stream) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 8) {
      const length = buffer.readUInt32BE(4);
      if (buffer.length < 8 + length) break;
      const name = buffer[0] === 2 ? 'stderr' : 'stdout';
      const lines = (partial[name] + decoders[name].decode(buffer.subarray(8, 8 + length), { stream: true })).split('\n');
      buffer = buffer.subarray(8 + length);
      partial[name] = lines.pop();
      for (const line of lines) yield { stream: name, line };
    }
  }
  for (const [name, line] of Object.entries(partial)) if (line) yield { stream: name, line };
}

export class Docker {
  constructor(target, { keepAlive = false } = {}) {
    this.target = target;
    this.agent = new Agent(keepAlive ? { keepAlive, maxSockets: 2 } : {});
    this.version = null;
  }

  /** Resolves to the response stream. */
  #open(method, path, { body, type = 'application/json', timeout = 30_000, signal } = {}) {
    const payload = body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request(
        {
          ...this.target,
          agent: this.agent, method, path, signal, timeout,
          headers: payload === undefined ? {} : { 'content-type': type, 'content-length': Buffer.byteLength(payload) },
        },
        resolve,
      );
      req.on('timeout', () => req.destroy(new DockerError(`Docker did not answer within ${timeout / 1000} seconds`)));
      req.on('error', (err) => {
        const where = this.target.socketPath ?? `${this.target.host}:${this.target.port}`;
        const reasons = {
          ENOENT: `${where} does not exist. Is the Docker socket mounted into the container?`,
          EACCES: `no permission to use ${where}`,
          ECONNREFUSED: `nothing is listening on ${where}`,
        };
        reject(reasons[err.code] ? new DockerError(`Cannot connect to Docker: ${reasons[err.code]}`) : err);
      });
      req.end(payload);
    });
  }

  async #read(res) {
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      // empty or plain text
    }
    if (res.statusCode >= 400) throw new DockerError(data?.message ?? (text.trim() || `Docker answered ${res.statusCode}`), res.statusCode);
    return data;
  }

  async #path(path) {
    this.version ??= (await this.#read(await this.#open('GET', '/version'))).ApiVersion;
    return `/v${this.version}${path}`;
  }

  async call(method, path, options) {
    return this.#read(await this.#open(method, await this.#path(path), options));
  }

  async close() {}

  info() {
    return this.call('GET', '/info');
  }

  containers() {
    return this.call('GET', '/containers/json?all=1');
  }

  inspect(id) {
    return this.call('GET', `/containers/${encodeURIComponent(id)}/json`);
  }

  async volumes() {
    return (await this.call('GET', '/volumes')).Volumes ?? [];
  }

  createVolume(name, labels) {
    return this.call('POST', '/volumes/create', { body: { Name: name, Labels: labels } });
  }

  // Docker waits for the container's own stop timeout before killing it, which can be minutes for databases.
  stop(id) {
    return this.call('POST', `/containers/${id}/stop`, { timeout: 900_000 });
  }

  start(id) {
    return this.call('POST', `/containers/${id}/start`, { timeout: 120_000 });
  }

  pause(id) {
    return this.call('POST', `/containers/${id}/pause`);
  }

  unpause(id) {
    return this.call('POST', `/containers/${id}/unpause`);
  }

  kill(id, signal = 'SIGKILL') {
    return this.call('POST', `/containers/${id}/kill?signal=${signal}`);
  }

  create(name, body) {
    return this.call('POST', `/containers/create?name=${encodeURIComponent(name)}`, { body });
  }

  putFile(id, folder, name, content) {
    return this.call('PUT', `/containers/${id}/archive?path=${encodeURIComponent(folder)}`, {
      body: tarFile(name, content),
      type: 'application/x-tar',
    });
  }

  /** The container's output until it exits. */
  async *logs(id) {
    const res = await this.#open('GET', await this.#path(`/containers/${id}/logs?follow=1&stdout=1&stderr=1`), { timeout: 0 });
    if (res.statusCode >= 400) await this.#read(res);
    yield* logLines(res);
  }

  async wait(id) {
    return (await this.call('POST', `/containers/${id}/wait`, { timeout: 0 })).StatusCode;
  }

  /** Also deletes the container's anonymous volumes. */
  remove(id) {
    return this.call('DELETE', `/containers/${id}?force=1&v=1`, { timeout: 120_000 });
  }
}
