// Starts worker containers. Each one gets exactly the mounts it needs, and is removed afterwards.

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { DockerError } from './docker.js';

/** Its value is the instance ID, so that several Composures on one host leave each other's workers alone. */
export const WORKER_LABEL = 'composure.worker';

export class Cancelled extends Error {
  constructor() {
    super('Cancelled');
  }
}

/** The ID of the container this process runs in, or null. */
function ownContainerId() {
  try {
    // Docker mounts /etc/hosts and others from its folder for this container, whatever the hostname is.
    const match = /\/containers\/([0-9a-f]{64})\//.exec(readFileSync('/proc/self/mountinfo', 'utf8'));
    if (match) return match[1];
  } catch {
    // not Linux
  }
  return /^[0-9a-f]{12}$/.test(hostname()) ? hostname() : null;
}

export class Workers {
  constructor(docker, { image, instance }) {
    this.docker = docker;
    this.image = image;
    this.instance = instance;
    this.self = null;
  }

  async #ownImage() {
    if (this.image) return this.image;
    const own = await this.ownContainer();
    if (!own) throw new Error('Composure cannot find its own container, which it needs to start workers. Set WORKER_IMAGE to the image name.');
    return (this.image = own.Image);
  }

  async ownContainer() {
    const id = ownContainerId();
    if (!this.self && id) {
      this.self = await this.docker.inspect(id).catch((err) => {
        if (err instanceof DockerError && err.status === 404) return null;
        throw err;
      });
    }
    return this.self;
  }

  /** Removes workers left behind when Composure was stopped in the middle of a run. */
  async removeStale() {
    for (const c of await this.docker.containers()) {
      if (c.Labels?.[WORKER_LABEL] === this.instance) await this.docker.remove(c.Id).catch(() => {});
    }
  }

  /**
   * Runs one worker job and resolves to its result.
   * @param {object} job passed to worker/index.js. A local folder as its destination is mounted here.
   * @param {{mounts?: Array<{type: 'bind'|'volume', source: string, target: string}>, writable?: boolean,
   *   onEvent?: (event: object, control: {proceed: () => Promise<void>}) => unknown, signal?: AbortSignal,
   *   output?: (chunk: Buffer) => Promise<void>}} options `output` gets the file that the worker sends to stdout
   *   piece by piece, and the worker waits for it. Such a worker writes its events to stderr.
   */
  async run(job, { mounts = [], writable = false, onEvent = () => {}, signal, output } = {}) {
    signal?.throwIfAborted();
    const mountsShare = [job.source, job.destination].some((place) => ['nfs', 'smb'].includes(place?.type));
    const bind = (Source, Target, isWritable) => ({ Type: 'bind', Source, Target, ReadOnly: !isWritable, BindOptions: { CreateMountpoint: false } });
    const local = job.destination?.type === 'local' ? job.destination.config.path : null;
    const { Id: id } = await this.docker.create(`composure-${job.op}-${randomBytes(5).toString('hex')}`, {
      Image: await this.#ownImage(),
      Entrypoint: ['node', '/app/worker/index.js'],
      Cmd: [],
      User: '0:0',
      Labels: { [WORKER_LABEL]: this.instance },
      Healthcheck: { Test: ['NONE'] },
      HostConfig: {
        Init: true,
        // The host's network, so that the destination is reached exactly as from the host itself.
        NetworkMode: 'host',
        UsernsMode: 'host',
        LogConfig: { Type: output ? 'none' : 'json-file', Config: {} }, // Docker must not keep a copy of the file
        // Mounting a share needs these; SELinux labels would block reading other containers' files.
        CapAdd: mountsShare ? ['SYS_ADMIN', 'DAC_READ_SEARCH'] : [],
        SecurityOpt: ['label=disable', ...(mountsShare ? ['apparmor=unconfined'] : [])],
        Mounts: [
          ...mounts.map(({ type, source, target }) =>
            type === 'volume'
              ? { Type: type, Source: source, Target: `/${target}`, ReadOnly: !writable, VolumeOptions: { NoCopy: true } }
              : { ...bind(source, `/${target}`, writable), BindOptions: { CreateMountpoint: writable } }),
          ...(local ? [bind(local, '/mnt/destination', true)] : []),
        ],
      },
    }).catch((err) => {
      const [, path] = /bind source path does not exist: (.+)$/.exec(err.message) ?? [];
      if (!path) throw err;
      // Not created here: if it is on a disk that is not mounted, backups would fill the system disk.
      const hint = path === local ? '. Create it first; if it is on another disk, check that the disk is mounted' : '';
      throw new Error(`The folder "${path}" does not exist on the Docker host${hint}`);
    });
    const kill = () => this.docker.kill(id).catch(() => {});
    signal?.addEventListener('abort', kill, { once: true });
    try {
      await this.docker.putFile(id, '/job', 'job.json', JSON.stringify(job));
      const attached = output && (await this.docker.attach(id));
      signal?.throwIfAborted();
      await this.docker.start(id);
      if (signal?.aborted) await kill(); // an abort while it was starting had nothing to kill yet
      return await this.#follow(id, { events: attached ?? this.docker.logs(id), onEvent, output, signal });
    } catch (err) {
      if (signal?.aborted) throw new Cancelled();
      throw err;
    } finally {
      signal?.removeEventListener('abort', kill);
      await this.docker.remove(id).catch((err) => console.error(`Cannot remove worker ${id.slice(0, 12)}: ${err.message}`));
    }
  }

  async #follow(id, { events, onEvent, output, signal }) {
    let outcome = null;
    const stderr = [];
    const proceed = () => this.docker.kill(id, 'SIGUSR2');
    for await (const { stream, line, data } of events) {
      if (data) {
        await output(data);
        continue;
      }
      // With a file on stdout, stderr has both: events, and what went wrong with the program itself.
      if (stream === 'stderr' && !(output && line.startsWith('{"type":'))) {
        if (line.trim() && stderr.push(line) > 5) stderr.shift();
        continue;
      }
      const event = JSON.parse(line);
      if (event.type === 'result' || event.type === 'error') outcome = event;
      else await onEvent(event, { proceed });
    }
    const code = await this.docker.wait(id);
    signal?.throwIfAborted();
    if (outcome?.type === 'result' && code === 0) return outcome.result;
    if (outcome?.type === 'error') throw new Error(outcome.message);
    throw new Error(`The worker stopped unexpectedly (exit code ${code})${stderr.length ? `: ${stderr.join('; ')}` : ''}`);
  }
}
