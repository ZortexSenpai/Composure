// Carries out backups and restores, one at a time, and keeps their history.
//
// Containers are stopped only once the worker has reached the destination, and started again
// as soon as their data has been read. Which containers were stopped is saved before stopping
// them, so that they are started again even if Composure itself is killed in between. If they are
// on another computer that cannot be reached any more, it keeps trying.

import { setTimeout as sleep } from 'node:timers/promises';
import { EXTENSION as ENCRYPTED } from '../worker/age.js';
import { dirName, slug } from '../worker/names.js';
import { Downloads } from './downloads.js';
import { conflict, needsPassword, notFound } from './errors.js';
import { affectedContainers, containerName, dependencies, findProjects, startOrder, volumePath } from './projects.js';
import { Cancelled } from './worker.js';

const HEALTH_TIMEOUT = 120_000;
/** For how long a volume that is gone is mentioned: a week, and at least a few backups. */
const REMIND = { time: 7 * 86_400_000, backups: 3 };
const list = (names) => new Intl.ListFormat('en').format(names);
const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });

export class Runner {
  constructor({ store, hosts, workers, version, notifier = null, retryDelay = 10_000 }) {
    Object.assign(this, { store, hosts, workers, version, notifier, retryDelay });
    this.queue = [];
    this.waiting = new Map(); // runs that only have to start containers again on an unreachable computer
    this.active = null;
    this.ready = false;
    this.stopping = false;
    this.downloads = new Downloads((backup, options) => this.#download(backup, options));
  }

  // ---------- Queue ----------

  isBusy({ jobId, destinationId, sourceId }) {
    return this.store.activeRuns().some((run) =>
      (jobId && run.jobId === jobId) || (destinationId && run.destinationId === destinationId) || (sourceId && run.sourceId === sourceId));
  }

  startBackup(job, trigger = 'manual') {
    if (this.isBusy({ jobId: job.id })) throw conflict(`"${job.name}" is already running or waiting`);
    return this.#enqueue({ jobId: job.id, sourceId: job.sourceId, destinationId: job.destinationId, name: job.name, kind: 'backup', trigger });
  }

  /** `params` are { files, path, sourceId }: what to restore, where the project folder goes, and on which source. */
  startRestore(backup, params) {
    const job = backup.jobId && this.store.job(backup.jobId);
    if (job && this.isBusy({ jobId: job.id })) throw conflict(`"${job.name}" is already running or waiting`);
    return this.#enqueue({
      jobId: backup.jobId, backupId: backup.id, sourceId: params.sourceId ?? null, destinationId: backup.destinationId,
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
    } else if (this.waiting.has(id)) {
      this.waiting.get(id).abort();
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
        const error = 'Composure was stopped during this run';
        log('error', error);
        const { problems, unreachable } = run.touched ? { problems: [] } : await this.#startContainers(run, log);
        if (unreachable) this.#startLater(run, { status: 'failed', error }, unreachable, log);
        else this.#end(run, { status: 'failed', error }, problems);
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
    for (const controller of this.waiting.values()) controller.abort(); // they go on after the next start
    if (this.active && this.store.run(this.active.id).kind === 'backup') this.active.controller.abort();
    await this.downloads.stop();
    while (this.active || this.waiting.size) await sleep(100);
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
    const { problems, unreachable } = status && run.touched ? { problems: [] } : await this.#startContainers(run, log);
    status ??= active.warnings ? 'warning' : 'success';
    if (status === 'cancelled' && run.leftover) await this.#removeLeftover(id);
    if (unreachable) this.#startLater(run, { status, error }, unreachable, log);
    else this.#end(run, { status, error }, problems);
  }

  #end(run, { status, error }, problems) {
    if (status === 'failed' || problems.length) {
      status = 'failed';
      error = this.#failure(run, error, problems);
    }
    this.store.updateRun(run.id, { status, error, finished_at: Date.now() });
    this.notifier?.ended(this.store.run(run.id));
    this.store.trimRuns();
  }

  /**
   * Keeps trying to start the containers of a run on a computer that cannot be reached, while
   * other runs go on. The run ends when they have been started, or when it is cancelled.
   */
  #startLater(run, outcome, unreachable, log) {
    const controller = new AbortController();
    this.waiting.set(run.id, controller);
    this.#keepStarting(run, outcome, unreachable, log, controller.signal)
      .catch((err) => console.error(`Run ${run.id}: ${err.stack}`))
      .finally(() => this.waiting.delete(run.id));
  }

  async #keepStarting(run, outcome, unreachable, log, signal) {
    const names = list(run.containers.map((c) => c.name));
    const message = `${unreachable}. These containers are still stopped: ${names}. Composure keeps trying to start them.`;
    log('error', message);
    this.notifier?.stuck(run, message);
    let problems = [`${names} (${unreachable})`];
    try {
      for (let delay = this.retryDelay; ; delay = Math.min(delay * 2, 600_000)) {
        await sleep(delay, undefined, { signal, ref: false });
        const result = await this.#startContainers(run, log);
        if (result.unreachable) continue;
        problems = result.problems;
        break;
      }
    } catch (err) {
      if (!signal.aborted) throw err;
      if (this.stopping) return; // still marked as running, so recover() takes over
    }
    this.#end(run, outcome, problems);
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

  /** What the worker needs to know to reach a destination or source. */
  #access({ id, name, type, config }) {
    return { id, name, type, config, secrets: this.store.destinationSecrets(id) };
  }

  #destination(id) {
    return this.#access(this.store.destination(id));
  }

  /** The passwords that a backup at a destination may have. */
  #passwords(destinationId) {
    return [...new Set([...this.store.destinationPasswords(destinationId), ...this.store.otherPasswords()])];
  }

  #source(id) {
    return id ? this.#access(this.store.source(id)) : null;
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
      else if (event.type === 'hostKey') this.store.saveHostKey(event.id, event.hostKey);
      else if (event.type === 'touched') this.store.updateRun(run.id, { touched: 1 });
      else if (event.type === 'cleaned') this.store.updateRun(run.id, { leftover: 0 });
      else if (event.type === 'ready') {
        await this.#stopContainers(run, mode, inUse, log, active.controller.signal);
        await proceed();
      }
    };
  }

  async #backup({ id, jobId }, active, log) {
    const job = this.store.job(jobId);
    // Both may have changed since the run was queued.
    this.store.updateRun(id, { source_id: job.sourceId, destination_id: job.destinationId });
    const run = this.store.run(id);
    const destination = this.store.destination(job.destinationId);
    const source = this.#source(job.sourceId);
    const [containers, volumes, info] = this.#needsDocker(job)
      ? await this.hosts.use(job.sourceId, (docker) => Promise.all([docker.containers(), docker.volumes(), docker.info()]))
      : [[], [], null];
    const password = this.store.jobPassword(job.id) ?? (destination.config.encrypted ? this.store.destinationPasswords(destination.id)[0] : null);
    const encrypted = job.hasPassword || Boolean(destination.config.encrypted);
    const { parts, mounts, hold } = this.#backupParts(job, source, containers, volumes, log, encrypted);
    const created = new Date();
    const dir = dirName(created, job.uid);
    const leftovers = this.store.leftovers(job.id, job.destinationId);
    this.store.updateRun(run.id, { folder: job.folder, dir, leftover: 1 });
    log('info', `Backing up ${source ? `from "${source.name}" ` : ''}to "${destination.name}"${job.folder && `, folder ${job.folder}`}`);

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
        source,
        destination: this.#destination(job.destinationId),
        stops: job.containers !== 'keep',
        uid: job.uid, folder: job.folder, dir, format: job.format, keep: job.keep, parts,
        hold: [...hold, ...this.downloads.backups.filter((b) => b.jobId === job.id).map((b) => b.dir)],
        leftovers: leftovers.map((l) => ({ folder: l.folder, dir: l.dir })),
        previousDir: previous?.dir ?? null,
        password,
        manifest: {
          composure: encrypted ? 2 : 1,
          version: this.version,
          jobUid: job.uid,
          jobName: job.name,
          project: job.project,
          host: info?.Name ?? source.config.host,
          source: source && { name: source.name, type: source.type, host: source.config.host, share: source.config.share },
          createdAt: created.toISOString(),
          format: job.format,
          excludes: job.excludes,
          encryption: encrypted ? { format: 'age' } : undefined,
        },
      },
      {
        mounts,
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
    for (const l of leftovers) {
      if (!remaining.some((r) => r.folder === l.folder && r.dir === l.dir)) this.store.updateRun(l.id, { leftover: 0 });
    }
  }

  /** Folders on a source can be copied without its Docker, as long as no containers have to be stopped. */
  #needsDocker(job) {
    return !job.sourceId || job.containers !== 'keep' || job.volumeMode === 'project' || job.volumes.length > 0;
  }

  /** What to back up: as mounts from this host, or with the paths to read them "from" on a source. */
  #backupParts(job, source, containers, volumes, log, encrypted) {
    const extension = job.format === 'archive' ? `.tar.gz${encrypted ? ENCRYPTED : ''}` : '';
    const parts = [];
    const mounts = [];
    const add = (type, name, part, from = name) => {
      const root = `src/${parts.length}`;
      parts.push({ ...part, ...(source ? { from } : { root }), file: part.file + extension });
      if (!source) mounts.push({ type, source: name, target: root });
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
    let hold = [];
    if (job.volumeMode === 'project') {
      const project = findProjects(containers, volumes).find((p) => p.name === job.project);
      if (!project) log('warning', `Docker knows no containers or volumes of the project "${job.project}", so no volumes are backed up`);
      wanted = project?.volumes ?? [];
      hold = this.#missingVolumes(job, wanted, volumes, log);
    }
    for (const name of wanted) {
      const volume = volumes.find((v) => v.Name === name);
      if (!volume) throw new Error(`The volume "${name}" does not exist any more. Remove it from the backup or create it again.`);
      let from;
      try {
        if (source) from = volumePath(volume);
      } catch (err) {
        if (job.volumeMode === 'selected') throw err;
        log('warning', `${err.message}. It is not backed up.`);
        continue;
      }
      add('volume', name, { kind: 'volume', name, labels: volume.Labels ?? {}, label: `volume ${name}`, file: `volumes/${name}`, excludes: [] }, from);
    }
    if (!parts.length) throw new Error('There is nothing to back up: no folder is set and no volumes were found');
    return { parts, mounts, hold };
  }

  /**
   * Warns about volumes that are in earlier backups but do not belong to the project now, for a week.
   * Returns the directories of the newest backups with them: until then, they are not too old to keep.
   */
  #missingVolumes(job, wanted, volumes, log) {
    const seen = new Set(wanted);
    const hold = new Set();
    for (const backup of this.store.backups({ jobId: job.id })) {
      const { manifest, createdAt } = backup;
      if (manifest.project !== job.project) continue;
      const names = manifest.parts.filter((p) => p.kind === 'volume' && !seen.has(p.name)).map((p) => p.name);
      names.forEach((name) => seen.add(name));
      if (Date.now() - createdAt > REMIND.time && this.store.completedSince(job.id, createdAt) >= REMIND.backups) continue;
      for (const name of names) {
        const exists = volumes.some((v) => v.Name === name);
        log('warning', `The volume "${name}" is missing from this backup: ${exists ? `no container of the project "${job.project}" uses it at the moment` : 'it does not exist any more'}. `
          + `The newest backup with it is from ${dateFormat.format(createdAt)}. If you still need the volume, ${exists ? 'start the project again, or choose its volumes one by one' : 'restore it from there'}. `
          + 'Otherwise ignore this: the warning ends by itself.');
        if (backup.destinationId === job.destinationId && backup.folder === job.folder) hold.add(backup.dir);
      }
    }
    return [...hold];
  }

  async #restore(run, active, log) {
    const backup = this.store.backup(run.backupId);
    if (!backup) throw new Error('This backup does not exist any more');
    const { manifest } = backup;
    const { files, path } = run.params;
    const chosen = manifest.parts
      .filter((part) => files.includes(part.file))
      .map((part) => ({ ...part, original: part.path, path: part.kind === 'project' && path ? path : part.path }));

    const source = this.#source(run.sourceId);
    log('info', `Restoring the backup from ${dateFormat.format(new Date(manifest.createdAt))} on "${this.store.destination(backup.destinationId).name}"${source ? ` to "${source.name}"` : ''}`);
    const chosenVolumes = chosen.filter((p) => p.kind === 'volume');
    if (chosenVolumes.length) {
      await this.hosts.use(run.sourceId, async (docker) => {
        const volumes = await docker.volumes();
        for (const part of chosenVolumes) {
          let volume = volumes.find((v) => v.Name === part.name);
          if (!volume) {
            // With its labels, so that Docker Compose accepts the volume as its own.
            volume = await docker.createVolume(part.name, part.labels ?? {});
            log('info', `Created the volume ${part.name}`);
          }
          if (source) part.to = volumePath(volume);
        }
      });
    }

    const inPlace = chosen.some((part) => part.path === part.original);
    const inUse = {
      project: inPlace ? manifest.project : null,
      volumes: chosenVolumes.map((p) => p.name),
      paths: chosen.filter((p) => p.path).map((p) => p.path),
    };
    await this.workers.run(
      {
        op: 'restore',
        source,
        destination: this.#destination(backup.destinationId),
        folder: backup.folder, dir: backup.dir, format: manifest.format, encryption: manifest.encryption,
        passwords: manifest.encryption ? this.#passwords(backup.destinationId) : [],
        parts: chosen.map(({ file, bytes, size, files: count, sha256, kind, name, path: target, to = target }, i) => ({
          file, bytes, size, files: count, sha256,
          ...(source ? { to } : { root: `src/${i}` }),
          label: kind === 'volume' ? `volume ${name}` : target,
          excludes: kind === 'volume' ? [] : manifest.excludes,
        })),
      },
      {
        writable: true,
        mounts: source ? [] : chosen.map((part, i) => ({
          type: part.kind === 'volume' ? 'volume' : 'bind',
          source: part.kind === 'volume' ? part.name : part.path,
          target: `src/${i}`,
        })),
        signal: active.controller.signal,
        // A share has no Docker, so there is nothing that could be stopped.
        onEvent: this.#events(run, active, log, { mode: source && source.type !== 'ssh' ? 'keep' : 'stop', inUse }),
      },
    );
    this.store.updateRun(run.id, { bytes: chosen.reduce((sum, p) => sum + p.bytes, 0) });
    if (!this.store.run(run.id).containers) log('info', 'No containers were running, so none were started. Start the project with "docker compose up -d".');
  }

  // ---------- Containers ----------

  async #stopContainers(run, mode, inUse, log, signal) {
    if (mode !== 'keep') await this.hosts.use(run.sourceId, (docker) => this.#stopWith(docker, run, mode, inUse, log, signal));
  }

  async #stopWith(docker, run, mode, inUse, log, signal) {
    const affected = affectedContainers(await docker.containers(), inUse);
    const self = await this.workers.ownContainer();
    // Dependents stop first. The list is kept in the order in which to start again.
    const order = startOrder(affected.filter((c) => c.Id !== self?.Id));
    if (order.length < affected.length) log('info', "Composure's own container keeps running");
    const stopped = [];
    for (const c of order.reverse()) {
      signal.throwIfAborted();
      const name = containerName(c);
      if (mode === 'stop' && (await docker.inspect(c.Id)).HostConfig.AutoRemove) {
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
      await (mode === 'pause' ? docker.pause(c.Id) : docker.stop(c.Id));
    }
    if (stopped.length) log('info', `${mode === 'pause' ? 'Paused' : 'Stopped'} ${list(stopped.map((c) => c.name))}`);
  }

  /** Starts the run's stopped containers again. Resolves to a list of problems, or why their Docker is unreachable. */
  async #startContainers(run, log) {
    if (!run.containers?.length) return { problems: [] };
    try {
      return await this.hosts.use(run.sourceId, (docker) => this.#startWith(docker, run, log));
    } catch (err) {
      return { problems: [`${list(run.containers.map((c) => c.name))} (${err.message})`] };
    }
  }

  async #startWith(docker, run, log) {
    const { containers } = run;
    const problems = [];
    for (const { id, name, mode, waitFor } of containers) {
      try {
        for (const other of waitFor) await this.#healthy(docker, other);
        await (mode === 'pause' ? docker.unpause(id) : docker.start(id));
      } catch (err) {
        if (err.unreachable) return { problems, unreachable: err.message };
        if (mode === 'pause' && /not paused/.test(err.message)) continue; // stopped before it was paused
        log('error', `Cannot start ${name} again: ${err.message}`);
        problems.push(`${name} (${err.message})`);
      }
    }
    if (!problems.length) {
      log('info', `Started ${list(containers.map((c) => c.name))}`);
      this.store.updateRun(run.id, { containers: null });
    }
    return { problems };
  }

  /** Waits until a container reports healthy, as "depends_on: condition: service_healthy" asks for. */
  async #healthy(docker, id) {
    for (const end = Date.now() + HEALTH_TIMEOUT; Date.now() < end; await sleep(1000)) {
      const { State } = await docker.inspect(id);
      if (!State.Running || !State.Health || State.Health.Status !== 'starting') return;
    }
  }

  // ---------- Destinations and single backups ----------

  async #removeLeftover(runId) {
    try {
      const run = this.store.run(runId);
      await this.workers.run({ op: 'delete', destination: this.#destination(run.destinationId), folder: run.folder, dirs: [run.dir] });
      this.store.updateRun(runId, { leftover: 0 });
    } catch (err) {
      // The next backup of this job tries again.
      console.error(`Cannot remove the incomplete backup of run ${runId}: ${err.message}`);
    }
  }

  /** Runs a worker for something other than a run. */
  #work(job, { onEvent = () => {}, ...options } = {}) {
    return this.workers.run(job, {
      ...options,
      onEvent: (event, control) => (event.type === 'hostKey' ? this.store.saveHostKey(event.id, event.hostKey) : onEvent(event, control)),
    });
  }

  /** Tests a destination or source, and remembers the result. */
  async test(role, id) {
    let test;
    try {
      const result = await this.#work({ op: 'test', [role]: role === 'source' ? this.#source(id) : this.#destination(id) });
      test = { ok: true, at: Date.now(), ...result };
      if (role === 'source' && this.store.source(id).type === 'ssh') {
        test.docker = await this.hosts.use(id, (docker) => docker.info()).then(
          (info) => ({ ok: true, version: info.ServerVersion }),
          (err) => ({ ok: false, error: err.message }),
        );
      }
    } catch (err) {
      test = { ok: false, at: Date.now(), error: err.message };
    }
    this.store.setDestinationTest(id, test);
    return test;
  }

  async scanDestination(id) {
    const folders = [...new Set(this.store.backups({ destinationId: id }).map((b) => b.folder))];
    const { backups, locked } = await this.#work({ op: 'scan', destination: this.#destination(id), folders, passwords: this.#passwords(id) });
    return { ...this.store.syncBackups(id, backups), locked };
  }

  /** Lists the folders in a folder, or in the closest one above it that exists: at a destination, … */
  browseDestination(id, folder) {
    return this.#work({ op: 'browse', destination: this.#destination(id), folder });
  }

  /** … on a source, or without one on this Docker host. */
  browseSource(id, folder) {
    if (id) return this.#work({ op: 'browse', source: this.#source(id), folder });
    return this.#work({ op: 'browse', source: { type: 'host' }, folder }, { mounts: [{ type: 'bind', source: '/', target: 'host' }] });
  }

  /** Makes sure that the password of a backup is known: a saved one, or the one entered, which is then saved too. */
  async unlock({ destinationId, manifest: { encryption } }, entered) {
    if (!encryption) return;
    const passwords = entered ? [entered] : this.#passwords(destinationId);
    const { fits } = passwords.length ? await this.#work({ op: 'unlock', passwords, check: encryption.check }) : { fits: false };
    if (!fits) throw needsPassword(entered ? 'This is not the password of this backup' : 'This backup is encrypted, and its password is not saved here. Enter it to continue.');
    if (entered) this.store.rememberPassword(entered);
  }

  #download({ destinationId, folder, dir, manifest }, options) {
    const passwords = manifest.encryption ? this.#passwords(destinationId) : [];
    return this.#work({ op: 'download', destination: this.#destination(destinationId), folder, dir, manifest, passwords }, options);
  }

  async deleteBackup(backup) {
    if (this.downloads.backups.some((b) => b.id === backup.id)) throw conflict('Wait until the download of this backup has ended');
    if (this.isBusy({ jobId: backup.jobId }) || this.store.activeRuns().some((run) => run.backupId === backup.id)) {
      throw conflict('Wait until the current run of this backup has ended');
    }
    await this.workers.run({ op: 'delete', destination: this.#destination(backup.destinationId), folder: backup.folder, dirs: [backup.dir] });
    this.store.deleteBackup(backup.id);
  }
}
