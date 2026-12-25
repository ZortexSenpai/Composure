// The Dockers that Composure works with: the one of its own host, and those of sources that are
// other computers. Those are reached by running "docker system dial-stdio" there through SSH,
// as the docker command itself does for ssh:// addresses, so nothing has to listen on a port.

import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SSH_HOST, sshAccess, sshProblem } from '../worker/ssh.js';
import { Docker, DockerError } from './docker.js';

// Holds the login. The process ID is always the same in a container, so that what a killed
// Composure has left behind can be told from what another one on the same computer is using.
const TEMP = `composure-ssh-${process.pid}-`;

/** Deletes what an earlier Composure could not. Call it before connecting to anything. */
export async function removeStaleLogins() {
  for (const name of await readdir(tmpdir())) {
    if (name.startsWith(TEMP)) await rm(join(tmpdir(), name), { recursive: true, force: true });
  }
}

const HINTS = [
  [/permission denied/i, (user) => `The user "${user}" may not use Docker there. Log in as root, turn on sudo for this source, or add the user to the group "docker".`],
  [/docker.*not found|not found.*docker/i, () => 'Docker is not installed there.'],
];

/** Docker on another computer. Connects when it is first used; close it afterwards. */
export class RemoteDocker extends Docker {
  constructor(source, { onHostKey = () => {} } = {}) {
    super({}, { keepAlive: true });
    Object.assign(this, { source, onHostKey, problem: '', connected: false, children: new Set(), opening: null });
  }

  async #listen() {
    const { config } = this.source;
    this.dir = await mkdtemp(join(tmpdir(), TEMP));
    this.ssh = await sshAccess(this.dir, this.source);
    // Programs in /usr/local/bin are often missing from the PATH of non-interactive logins.
    const command = config.sudo ? 'sudo -n docker system dial-stdio' : 'PATH="$PATH:/usr/local/bin:/snap/bin" docker system dial-stdio';
    this.server = createServer((socket) => {
      const child = spawn('ssh', [...this.ssh.args, SSH_HOST, command], { env: { ...process.env, ...this.ssh.env, LC_ALL: 'C' } });
      let stderr = '';
      this.children.add(child);
      child.stderr.setEncoding('utf8').on('data', (text) => (stderr = (stderr + text).slice(-5000)));
      child.stdin.on('error', () => {});
      child.on('error', (err) => (stderr = err.message));
      child.on('close', (code) => {
        this.children.delete(child);
        this.connected = code !== 255 && code !== null; // ssh itself fails with 255
        this.problem = stderr.trim();
        socket.destroy();
      });
      socket.on('error', () => {});
      socket.on('close', () => child.kill());
      socket.pipe(child.stdin);
      child.stdout.pipe(socket, { end: false });
    });
    const socketPath = join(this.dir, 'docker.sock');
    await new Promise((resolve, reject) => this.server.once('error', reject).listen(socketPath, resolve));
    this.target = { socketPath };
  }

  async call(method, path, options) {
    await (this.opening ??= this.#listen());
    try {
      const result = await super.call(method, path, options);
      if (!this.known) {
        this.known = true;
        const hostKey = await this.ssh.newHostKey();
        if (hostKey) this.onHostKey(hostKey);
      }
      return result;
    } catch (err) {
      if (err instanceof DockerError && err.status) throw err; // an answer from Docker
      const { name, config } = this.source;
      const detail = sshProblem(this.problem) ?? HINTS.find(([re]) => re.test(this.problem))?.[1](config.user) ?? (this.problem.split('\n').slice(-2).join('; ') || err.message);
      const failure = new DockerError(`${this.connected ? 'Cannot reach Docker on' : 'Cannot connect to'} "${name}": ${detail}`);
      failure.unreachable = true;
      failure.connected = this.connected;
      throw failure;
    }
  }

  async close() {
    await this.opening?.catch(() => {});
    this.agent.destroy();
    this.server?.close();
    for (const child of this.children) child.kill();
    if (this.dir) await rm(this.dir, { recursive: true, force: true });
  }
}

export class Hosts {
  constructor({ store, docker, connect = (...args) => new RemoteDocker(...args) }) {
    Object.assign(this, { store, docker, connect });
  }

  /** Calls `action` with the Docker of a source, or of this host without one. */
  async use(sourceId, action) {
    if (!sourceId) return action(this.docker);
    const { name, type, config } = this.store.source(sourceId);
    if (type !== 'ssh') throw new Error(`"${name}" is a share, so there is no Docker`);
    const docker = this.connect(
      { name, config, secrets: this.store.destinationSecrets(sourceId) },
      { onHostKey: (hostKey) => this.store.saveHostKey(sourceId, hostKey) },
    );
    try {
      return await action(docker);
    } finally {
      await docker.close();
    }
  }
}
