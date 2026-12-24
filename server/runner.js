// Carries out backups and restores, one at a time, and keeps their history.
//
// Containers are stopped only once the worker has reached the destination, and started again
// as soon as their data has been read. Which containers were stopped is saved before stopping
// them, so that they are started again even if Composure itself is killed in between.

import { setTimeout as sleep } from 'node:timers/promises';
import { dirName, slug } from '../worker/names.js';
import { conflict, notFound } from './errors.js';
import { affectedContainers, containerName, dependencies, findProjects, startOrder } from './projects.js';
import { Cancelled } from './worker.js';

const HEALTH_TIMEOUT = 120_000;
const list = (names) => new Intl.ListFormat('en').format(names);
const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });

export class Runner {
  constructor({ store, docker, workers, version }) {
    Object.assign(this, { store, docker, workers, version });
    this.queue = [];
    this.active = null;
    this.ready = false;
    this.stopping = false;
  }

  // ---------- Queue ----------

  isBusy({ jobId, destinationId }) {
    return this.store.activeRuns().some((run) => (jobId && run.jobId === jobId) || (destinationId && run.destinationId === destinationId));
  }

  startBackup(job, trigger = 'manual') {
    if (this.isBusy({ jobId: job.id })) throw conflict(`"${job.name}" is already running or waiting`);
    return this.#enqueue({ jobId: job.id, destinationId: job.destinationId, name: job.name, kind: 'backup', trigger });
  }

  startRestore(backup, params) {
    const job = backup.jobId && this.store.job(backup.jobId);
    if (job && this.isBusy({ jobId: job.id })) throw conflict(`"${job.name}" is already running or waiting`);
    return this.#enqueue({
      jobId: backup.jobId, backupId: backup.id, destinationId: backup.destinationId,
      name: job?.name ?? backup.manifest.jobName, kind: 'restore', trigger: 'manual', params,
    });
  }

  #enqueue(run) {
    const id = this.store.createRun(run);
    this.queue.push(id);
    this.#next();
    return id;
  }

  #next() {
    if (this.active || !this.ready || this.stopping || !this.queue.length) return;
    const run = this.store.run(this.queue.shift());
    this.active = { id: run.id, controller: new AbortController(), progress: null, warnings: 0 };
    this.#execute(run, this.active)
      .catch((err) => console.error(`Run ${run.id}: ${err.stack}`))
      .finally(() => {
        this.active = null;
        this.#next();
      });
  }

  cancel(id) {
    const run = this.store.run(id);
    if (!run) throw notFound('This run does not exist');
    if (run.status === 'queued') {
      this.queue = this.queue.filter((queued) => queued !== id);
      this.store.updateRun(id, { status: 'cancelled', finished_at: Date.now() });
    } else if (run.status !== 'running') {
      throw conflict('This run has already ended');
    } else if (run.kind === 'restore') {
      throw conflict('A restore cannot be cancelled: it would leave incomplete data behind');
    } else {
      this.active.controller.abort();
    }
  }

  progress(id) {
    return this.active?.id === id ? this.active.progress : null;
  }

  // ---------- Start and stop of Composure ----------

  /** Cleans up after a crash or restart. Retries until Docker can be reached; nothing runs before that. */
  async recover(retryDelay = 15_000) {
    for (let warned = false; ; warned = true) {
      try {
        await this.workers.removeStale();
        break;
      } catch (err) {
        if (!warned) console.error(`Waiting for Docker: ${err.message}`);
        await sleep(retryDelay, undefined, { ref: false });
      }
    }
    for (const run of this.store.activeRuns()) {
      if (run.status === 'running') {
        const log = (level, message) => this.store.addLog(run.id, level, message);
        log('error', 'Composure was stopped during this run');
        const problems = run.touched ? [] : await this.#startContainers(run, log);
        this.store.updateRun(run.id, {
          status: 'failed',
          error: this.#failure(run, 'Composure was stopped during this run', problems),
          finished_at: Date.now(),
        });
        // Not awaited: an unreachable destination must not hold up other backups.
        if (run.leftover) this.#removeLeftover(run.id);
      } else if (run.kind === 'backup') {
        this.queue.push(run.id);
      } else {
        this.store.updateRun(run.id, { status: 'cancelled', error: 'Composure was restarted before this restore began', finished_at: Date.now() });
      }
    }
    this.ready = true;
    this.#next();
  }

  /** Aborts the current run and resolves once its containers are running again. */
  async stop() {
    this.stopping = true;
    if (this.active && this.store.run(this.active.id).kind === 'backup') this.active.controller.abort();
    while (this.active) await sleep(100);
  }

  // ---------- One run ----------

  async #execute({ id }, active) {
    this.store.updateRun(id, { status: 'running', started_at: Date.now() });
    const log = (level, message) => {
      if (level === 'warning') active.warnings += 1;
      this.store.addLog(id, level, message);
    };
    let status;
    let error = null;
    try {
      const run = this.store.run(id);
      await (run.kind === 'backup' ? this.#backup(run, active, log) : this.#restore(run, active, log));
    } catch (err) {
      const cancelled = err instanceof Cancelled || active.controller.signal.aborted;
      status = cancelled && !this.stopping ? 'cancelled' : 'failed';
      error = cancelled ? (this.stopping ? 'Composure was stopped during this run' : null) : err.message;
      log(cancelled ? 'info' : 'error', error ?? 'Cancelled');
    }
    active.progress = null;

    const run = this.store.run(id);
    const problems = status && run.touched ? [] : await this.#startContainers(run, log);
    if (status === 'failed' || problems.length) {
      status = 'failed';
      error = this.#failure(run, error, problems);
    }
    status ??= active.warnings ? 'warning' : 'success';
    if (status === 'cancelled' && run.leftover) await this.#removeLeftover(id);
    this.store.updateRun(id, { status, error, finished_at: Date.now() });
    this.store.trimRuns();
  }

  #failure(run, error, problems) {
    const parts = [error && error.replace(/\.?$/, '.')];
    if (problems.length) parts.push(`Could not start again: ${problems.join('; ')}.`);
    if (run.touched && error) {
      const names = (run.containers ?? []).map((c) => c.name);
      parts.push(
        'The restored data may be incomplete.',
        names.length ? `These containers were left stopped: ${list(names)}. Restore again, or start them yourself.` : 'Restore again before starting the containers.',
      );
    }
    return parts.filter(Boolean).join(' ');
  }

  #destination(id) {
    const { type, config } = this.store.destination(id);
    return { type, config, secrets: this.store.destinationSecrets(id) };
  }

  /**
   * Handles the events that backups and restores have in common. `inUse` says which containers
   * to stop, see affectedContainers().
   */
  #events(run, active, log, { mode, inUse }) {
    return async (event, { proceed }) => {
      if (event.type === 'log') {
        active.progress = null; // it belonged to the previous step
        log(event.level, event.message);
      }
      else if (event.type === 'progress') active.progress = { label: event.label, done: event.done, total: event.total };
      else if (event.type === 'hostKey') this.saveHostKey(run.destinationId, event.hostKey);
      else if (event.type === 'touched') this.store.updateRun(run.id, { touched: 1 });
      else if (event.type === 'cleaned') this.store.updateRun(run.id, { leftover: 0 });
      else if (event.type === 'ready') {
        await this.#stopContainers(run, mode, inUse, log, active.controller.signal);
        await proceed();
      }
    };
  }

  async #backup(run, active, log) {
    const job = this.store.job(run.jobId);
    const destination = this.store.destination(job.destinationId);
    const [containers, volumes, info] = await Promise.all([this.docker.containers(), this.docker.volumes(), this.docker.info()]);
    const { parts, sources } = this.#backupParts(job, containers, volumes, log);
    const created = new Date();
    const dir = dirName(created);
    const leftovers = this.store.leftovers(job.id, job.destinationId);
    // The destination may have changed since the run was queued.
    this.store.updateRun(run.id, { dir, leftover: 1, destination_id: job.destinationId });
    log('info', `Backing up to "${destination.name}"`);

    const previous = this.store
      .backups({ jobId: job.id })
      .find((b) => b.destinationId === job.destinationId && b.folder === job.folder && b.manifest.format === 'files');
    const inUse = {
      project: job.project,
      volumes: parts.filter((p) => p.kind === 'volume').map((p) => p.name),
      paths: parts.filter((p) => p.path).map((p) => p.path),
    };
    const common = this.#events(run, active, log, { mode: job.containers, inUse });
    let restarting = null;
    const { backups, leftovers: remaining } = await this.workers.run(
      {
        op: 'backup',
        destination: this.#destination(job.destinationId),
        uid: job.uid, folder: job.folder, dir, format: job.format, keep: job.keep, parts,
        leftovers: leftovers.map((l) => l.dir),
        previousDir: previous?.dir ?? null,
        manifest: {
          composure: 1,
          version: this.version,
          jobUid: job.uid,
          jobName: job.name,
          project: job.project,
          host: info.Name,
          createdAt: created.toISOString(),
          format: job.format,
          excludes: job.excludes,
        },
      },
      {
        sources,
        signal: active.controller.signal,
        onEvent: (event, control) => {
          // The upload can go on while the containers are starting.
          if (event.type === 'captured') restarting = this.#startContainers(this.store.run(run.id), log);
          else return common(event, control);
        },
      },
    ).finally(() => restarting);
    this.store.setJobBackups(job, backups);
    this.store.updateRun(run.id, { leftover: 0, bytes: backups.find((b) => b.dir === dir)?.manifest.bytes ?? null });
    for (const { id, dir: old } of leftovers) if (!remaining.includes(old)) this.store.updateRun(id, { leftover: 0 });
  }

  #backupParts(job, containers, volumes, log) {
    const extension = job.format === 'archive' ? '.tar.gz' : '';
    const parts = [];
    const sources = [];
    const add = (type, source, part) => {
      const root = `src/${parts.length}`;
      parts.push({ ...part, root, file: part.file + extension });
      sources.push({ type, source, target: root });
    };
    if (job.path) add('bind', job.path, { kind: 'project', path: job.path, label: 'the project folder', file: 'project', excludes: job.excludes });
    const names = new Set();
    for (const path of job.extraPaths) {
      let name = slug(path);
      for (let n = 2; names.has(name); n += 1) name = `${slug(path)}-${n}`;
      names.add(name);
      add('bind', path, { kind: 'folder', path, label: path, file: `folders/${name}`, excludes: job.excludes });
    }

    let wanted = job.volumes;
    if (job.volumeMode === 'project') {
      const project = findProjects(containers, volumes).find((p) => p.name === job.project);
      if (!project) log('warning', `Docker knows no containers or volumes of the project "${job.project}", so no volumes are backed up`);
      wanted = project?.volumes ?? [];
    }
    for (const name of wanted) {
      const volume = volumes.find((v) => v.Name === name);
      if (!volume) throw new Error(`The volume "${name}" does not exist any more. Remove it from the backup or create it again.`);
      add('volume', name, { kind: 'volume', name, labels: volume.Labels ?? {}, label: `volume ${name}`, file: `volumes/${name}`, excludes: [] });
    }
    if (!parts.length) throw new Error('There is nothing to back up: no folder is set and no volumes were found');
    return { parts, sources };
  }

  async #restore(run, active, log) {
    const backup = this.store.backup(run.backupId);
    if (!backup) throw new Error('This backup does not exist any more');
    const { manifest } = backup;
    const { files, path } = run.params;
    const chosen = manifest.parts
      .filter((part) => files.includes(part.file))
      .map((part) => ({ ...part, original: part.path, path: part.kind === 'project' && path ? path : part.path }));

    const volumes = await this.docker.volumes();
    for (const part of chosen.filter((p) => p.kind === 'volume' && !volumes.some((v) => v.Name === p.name))) {
      // With its labels, so that Docker Compose accepts the volume as its own.
      await this.docker.createVolume(part.name, part.labels ?? {});
      log('info', `Created the volume ${part.name}`);
    }
    log('info', `Restoring the backup from ${dateFormat.format(new Date(manifest.createdAt))} on "${this.store.destination(backup.destinationId).name}"`);

    const inPlace = chosen.some((part) => part.path === part.original);
    const inUse = {
      project: inPlace ? manifest.project : null,
      volumes: chosen.filter((p) => p.kind === 'volume').map((p) => p.name),
      paths: chosen.filter((p) => p.path).map((p) => p.path),
    };
    await this.workers.run(
      {
        op: 'restore',
        destination: this.#destination(backup.destinationId),
        folder: backup.folder, dir: backup.dir, format: manifest.format,
        parts: chosen.map(({ file, bytes, size, files: count, sha256, kind, name, path: target }, i) => ({
          file, bytes, size, files: count, sha256,
          root: `src/${i}`,
          label: kind === 'volume' ? `volume ${name}` : target,
          excludes: kind === 'volume' ? [] : manifest.excludes,
        })),
      },
      {
        writable: true,
        sources: chosen.map((part, i) => ({
          type: part.kind === 'volume' ? 'volume' : 'bind',
          source: part.kind === 'volume' ? part.name : part.path,
          target: `src/${i}`,
        })),
        signal: active.controller.signal,
        onEvent: this.#events(run, active, log, { mode: 'stop', inUse }),
      },
    );
    this.store.updateRun(run.id, { bytes: chosen.reduce((sum, p) => sum + p.bytes, 0) });
    if (!this.store.run(run.id).containers) log('info', 'No containers were running, so none were started. Start the project with "docker compose up -d".');
  }

  // ---------- Containers ----------

  async #stopContainers(run, mode, inUse, log, signal) {
    if (mode === 'keep') return;
    const affected = affectedContainers(await this.docker.containers(), inUse);
    const self = await this.workers.ownContainer();
    // Dependents stop first. The list is kept in the order in which to start again.
    const order = startOrder(affected.filter((c) => c.Id !== self?.Id));
    if (order.length < affected.length) log('info', "Composure's own container keeps running");
    const stopped = [];
    for (const c of order.reverse()) {
      signal.throwIfAborted();
      const name = containerName(c);
      if (mode === 'stop' && (await this.docker.inspect(c.Id)).HostConfig.AutoRemove) {
        log('warning', `${name} keeps running: it was started with --rm, so stopping would delete it`);
        continue;
      }
      const project = c.Labels?.['com.docker.compose.project'];
      const healthy = dependencies(c.Labels).filter((d) => d.condition === 'service_healthy').map((d) => d.service);
      const waitFor = order
        .filter((o) => o.Labels?.['com.docker.compose.project'] === project && healthy.includes(o.Labels?.['com.docker.compose.service']))
        .map((o) => o.Id);
      stopped.unshift({ id: c.Id, name, mode, waitFor });
      this.store.updateRun(run.id, { containers: stopped });
      await (mode === 'pause' ? this.docker.pause(c.Id) : this.docker.stop(c.Id));
    }
    if (stopped.length) log('info', `${mode === 'pause' ? 'Paused' : 'Stopped'} ${list(stopped.map((c) => c.name))}`);
  }

  /** Starts the run's stopped containers again. Resolves to a list of problems. */
  async #startContainers(run, log) {
    const containers = run.containers ?? [];
    if (!containers.length) return [];
    const problems = [];
    for (const { id, name, mode, waitFor } of containers) {
      try {
        for (const other of waitFor) await this.#healthy(other);
        await (mode === 'pause' ? this.docker.unpause(id) : this.docker.start(id));
      } catch (err) {
        if (mode === 'pause' && /not paused/.test(err.message)) continue; // stopped before it was paused
        log('error', `Cannot start ${name} again: ${err.message}`);
        problems.push(`${name} (${err.message})`);
      }
    }
    if (!problems.length) {
      log('info', `Started ${list(containers.map((c) => c.name))}`);
      this.store.updateRun(run.id, { containers: null });
    }
    return problems;
  }

  /** Waits until a container reports healthy, as "depends_on: condition: service_healthy" asks for. */
  async #healthy(id) {
    for (const end = Date.now() + HEALTH_TIMEOUT; Date.now() < end; await sleep(1000)) {
      const { State } = await this.docker.inspect(id);
      if (!State.Running || !State.Health || State.Health.Status !== 'starting') return;
    }
  }

  // ---------- Destinations and single backups ----------

  saveHostKey(destinationId, hostKey) {
    const { config } = this.store.destination(destinationId);
    if (!config.hostKey) this.store.setDestinationConfig(destinationId, { ...config, hostKey });
  }

  async #removeLeftover(runId) {
    try {
      const run = this.store.run(runId);
      const job = this.store.job(run.jobId);
      await this.workers.run({ op: 'delete', destination: this.#destination(run.destinationId), folder: job.folder, dirs: [run.dir] });
      this.store.updateRun(runId, { leftover: 0 });
    } catch (err) {
      // The next backup of this job tries again.
      console.error(`Cannot remove the incomplete backup of run ${runId}: ${err.message}`);
    }
  }

  async testDestination(id) {
    let test;
    try {
      const result = await this.workers.run(
        { op: 'test', destination: this.#destination(id) },
        { onEvent: (event) => event.type === 'hostKey' && this.saveHostKey(id, event.hostKey) },
      );
      test = { ok: true, at: Date.now(), ...result };
    } catch (err) {
      test = { ok: false, at: Date.now(), error: err.message };
    }
    this.store.setDestinationTest(id, test);
    return test;
  }

  async scanDestination(id) {
    const { backups } = await this.workers.run(
      { op: 'scan', destination: this.#destination(id) },
      { onEvent: (event) => event.type === 'hostKey' && this.saveHostKey(id, event.hostKey) },
    );
    return this.store.syncBackups(id, backups);
  }

  async deleteBackup(backup) {
    if (this.isBusy({ jobId: backup.jobId }) || this.store.activeRuns().some((run) => run.backupId === backup.id)) {
      throw conflict('Wait until the current run of this backup has ended');
    }
    await this.workers.run({ op: 'delete', destination: this.#destination(backup.destinationId), folder: backup.folder, dirs: [backup.dir] });
    this.store.deleteBackup(backup.id);
  }
}
