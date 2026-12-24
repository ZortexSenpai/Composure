// The runner's promises about containers, with stand-ins for Docker and the workers.
// test/e2e covers the same with real ones.

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { openDatabase } from '../server/db.js';
import { Runner } from '../server/runner.js';
import { Scheduler } from '../server/scheduler.js';
import { Store } from '../server/store.js';
import { Cancelled } from '../server/worker.js';

const COMPOSE = 'com.docker.compose';
let store;
let runner;
let job;
let calls;
let broken;
let containers;
let work;
let workerJobs;

const docker = {
  containers: async () => containers,
  volumes: async () => [{ Name: 'app_db', Labels: { [`${COMPOSE}.project`]: 'app' } }],
  info: async () => ({ Name: 'host' }),
  inspect: async (id) => ({ HostConfig: { AutoRemove: id === 'temporary' }, State: { Running: true, Health: { Status: 'healthy' } } }),
  createVolume: async (name) => calls.push(`create ${name}`),
  stop: async (id) => calls.push(`stop ${id}`),
  pause: async (id) => calls.push(`pause ${id}`),
  unpause: async (id) => calls.push(`unpause ${id}`),
  start: async (id) => {
    if (id === broken) throw new Error('port is already allocated');
    calls.push(`start ${id}`);
  },
};
const workers = {
  ownContainer: async () => ({ Id: 'composure' }),
  removeStale: async () => calls.push('remove stale workers'),
  run: async (input, options = {}) => {
    workerJobs.push(input);
    const emit = (type, more = {}) => options.onEvent({ type, ...more }, { proceed: async () => calls.push('proceed') });
    return work(input, emit, options);
  },
};

const container = (name, dependsOn = '', project = 'app') => ({
  Id: name, Names: [`/${name}`], State: 'running', Mounts: [],
  Labels: { [`${COMPOSE}.project`]: project, [`${COMPOSE}.service`]: name, [`${COMPOSE}.depends_on`]: dependsOn },
});
const manifest = (input) => ({ ...input.manifest, bytes: 5, parts: input.parts.map((p) => ({ ...p, files: 1, size: 5, bytes: 5, sha256: 'x' })) });
const goodBackup = async (input, emit) => {
  await emit('ready');
  await emit('captured');
  return { backups: [{ folder: input.folder, dir: input.dir, manifest: manifest(input) }], leftovers: [] };
};
const ended = async (id) => {
  for (let i = 0; i < 200; i += 1, await sleep(5)) {
    const run = store.run(id);
    if (!['queued', 'running'].includes(run.status) && runner.active?.id !== id) return run;
  }
  throw new Error('the run did not end');
};

beforeEach(async () => {
  store = new Store(openDatabase(':memory:'), { seal: JSON.stringify, open: JSON.parse });
  calls = [];
  broken = null;
  workerJobs = [];
  containers = [container('web', 'db:service_healthy:false'), container('db')];
  work = goodBackup;
  runner = new Runner({ store, docker, workers, version: '1' });
  const destinationId = store.saveDestination(null, { name: 'NAS', type: 'nfs', config: { host: 'nas' }, secrets: { password: 'p' } });
  job = store.job(store.saveJob(null, {
    name: 'App', folder: 'app', project: 'app', path: '/opt/app', extraPaths: [], volumeMode: 'project', volumes: [],
    excludes: ['media'], containers: 'stop', format: 'archive', destinationId, schedule: '0 3 * * *', keep: 2,
  }));
  await runner.recover();
  calls = [];
});

test('stops dependents first and starts dependencies first', async () => {
  const run = await ended(runner.startBackup(job));
  assert.equal(run.status, 'success', run.error);
  assert.deepEqual(calls, ['stop web', 'stop db', 'proceed', 'start db', 'start web']);
  assert.equal(run.containers, null);
  assert.deepEqual(workerJobs[0].parts.map((p) => p.file), ['project.tar.gz', 'volumes/app_db.tar.gz']);
  assert.equal(store.backups({ jobId: job.id }).length, 1);
});

test('starts the containers again when the backup fails', async () => {
  work = async (_, emit) => {
    await emit('ready');
    throw new Error('The destination is full');
  };
  const run = await ended(runner.startBackup(job));
  assert.equal(run.status, 'failed');
  assert.equal(run.error, 'The destination is full.');
  assert.deepEqual(calls.slice(-2), ['start db', 'start web']);
});

test('does not touch containers when the destination cannot be reached', async () => {
  work = async () => {
    throw new Error('Cannot mount the NFS share');
  };
  assert.equal((await ended(runner.startBackup(job))).status, 'failed');
  assert.deepEqual(calls, []);
});

test('a container that does not start again makes the run fail, but the others still start', async () => {
  broken = 'db';
  const run = await ended(runner.startBackup(job));
  assert.equal(run.status, 'failed');
  assert.match(run.error, /Could not start again: db \(port is already allocated\)/);
  assert.ok(calls.includes('start web'));
  assert.equal(store.backups({ jobId: job.id }).length, 1, 'the backup itself is fine');
});

test('never stops itself or containers that stopping would delete', async () => {
  containers.push(container('composure'), container('temporary'));
  const run = await ended(runner.startBackup(job));
  assert.equal(run.status, 'warning');
  assert.ok(!calls.some((c) => /composure|temporary/.test(c)));
});

test('pauses or leaves containers running when asked to', async () => {
  store.saveJob(job.id, { ...job, containers: 'pause' });
  await ended(runner.startBackup(job));
  assert.deepEqual(calls, ['pause web', 'pause db', 'proceed', 'unpause db', 'unpause web']);
  calls = [];
  store.saveJob(job.id, { ...job, containers: 'keep' });
  await ended(runner.startBackup(job));
  assert.deepEqual(calls, ['proceed']);
});

const restore = async () => {
  await ended(runner.startBackup(job));
  calls = [];
  const [backup] = store.backups({ jobId: job.id });
  return ended(runner.startRestore(backup, { files: backup.manifest.parts.map((p) => p.file), path: null }));
};

test('a restore that fails halfway leaves the containers stopped and says so', async () => {
  work = async (input, emit) => {
    if (input.op === 'backup') return goodBackup(input, emit);
    await emit('ready');
    await emit('touched');
    throw new Error('The connection was lost');
  };
  const run = await restore();
  assert.equal(run.status, 'failed');
  assert.match(run.error, /The connection was lost\. The restored data may be incomplete\. These containers were left stopped: db and web/);
  assert.ok(!calls.some((c) => c.startsWith('start')));
});

test('a restore that fails before changing anything starts them again', async () => {
  work = async (input, emit) => {
    if (input.op === 'backup') return goodBackup(input, emit);
    await emit('ready');
    throw new Error('Not enough free space');
  };
  assert.equal((await restore()).status, 'failed');
  assert.deepEqual(calls.slice(-2), ['start db', 'start web']);
});

test('a restore creates missing volumes and passes on what the backup excluded', async () => {
  work = async (input, emit) => (input.op === 'backup' ? goodBackup(input, emit) : emit('ready'));
  await ended(runner.startBackup(job));
  const [backup] = store.backups({ jobId: job.id });
  backup.manifest.parts[1].name = 'app_gone';
  store.addBackup(backup);
  await ended(runner.startRestore(backup, { files: ['project.tar.gz', 'volumes/app_db.tar.gz'], path: '/opt/copy' }));
  assert.ok(calls.includes('create app_gone'));
  const input = workerJobs.at(-1);
  assert.equal(input.op, 'restore');
  assert.deepEqual(input.parts.map((p) => p.excludes), [['media'], []]);
  assert.equal(input.parts[0].label, '/opt/copy');
});

test('cancelling starts the containers again and removes the incomplete backup', async () => {
  work = async (input, emit, { signal }) => {
    if (input.op === 'delete') return {};
    await emit('ready');
    await new Promise((resolve) => signal.addEventListener('abort', resolve));
    throw new Cancelled();
  };
  const id = runner.startBackup(job);
  while (!calls.includes('proceed')) await sleep(5);
  assert.throws(() => runner.startBackup(job), /already running/);
  runner.cancel(id);
  const run = await ended(id);
  assert.equal(run.status, 'cancelled');
  assert.deepEqual(calls.slice(-2), ['start db', 'start web']);
  assert.deepEqual(workerJobs.at(-1).dirs, [run.dir]);
  assert.equal(run.leftover, 0);
});

test('after a crash, stopped containers start again, except on half-restored data', async () => {
  const crashed = (columns) => {
    const id = store.createRun({ jobId: job.id, destinationId: job.destinationId, name: 'App', kind: 'backup', trigger: 'manual' });
    store.updateRun(id, { status: 'running', containers: [{ id: 'db', name: 'db', mode: 'stop', waitFor: [] }], ...columns });
    return id;
  };
  const backup = crashed({ dir: '2026-12-24T03-00-00Z', leftover: 1 });
  const touched = crashed({ kind: 'restore', touched: 1 });
  const queued = store.createRun({ jobId: job.id, destinationId: job.destinationId, name: 'App', kind: 'backup', trigger: 'schedule' });
  work = async (input, emit) => (input.op === 'delete' ? {} : goodBackup(input, emit));
  await new Runner({ store, docker, workers, version: '1' }).recover();
  assert.equal(calls[0], 'remove stale workers');
  assert.equal(calls.filter((c) => c === 'start db').length >= 1, true);
  assert.equal(store.run(backup).status, 'failed');
  assert.match(store.run(touched).error, /left stopped: db/);
  while (store.run(queued).status !== 'success') await sleep(5);
  assert.equal(store.run(backup).leftover, 0);
});

test('the scheduler starts due jobs once and skips the past', async () => {
  const started = [];
  const scheduler = new Scheduler({ store, runner: { startBackup: (j, trigger) => started.push([j.name, trigger]) } });
  scheduler.refresh(new Date(2026, 11, 24, 12, 0));
  assert.equal(scheduler.next(job.id), new Date(2026, 11, 25, 3, 0).getTime());
  scheduler.tick(new Date(2026, 11, 25, 2, 59));
  assert.deepEqual(started, []);
  scheduler.tick(new Date(2026, 11, 25, 3, 0, 4));
  scheduler.tick(new Date(2026, 11, 25, 3, 0, 9));
  assert.deepEqual(started, [['App', 'schedule']]);
  store.saveJob(job.id, { ...job, schedule: null });
  scheduler.refresh();
  assert.equal(scheduler.next(job.id), null);
});
