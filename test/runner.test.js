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
import { dirName } from '../worker/names.js';

const COMPOSE = 'com.docker.compose';
let store;
let runner;
let job;
let calls;
let broken;
let containers;
let work;
let workerJobs;
let told; // what the notifier was told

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
let remote; // stands in for Docker on a source
const hosts = { use: async (sourceId, action) => action(sourceId ? remote : docker) };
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
  told = [];
  const notifier = { ended: ({ status }) => told.push(status), stuck: (run, message) => told.push(message) };
  runner = new Runner({ store, hosts, workers, version: '1', notifier, retryDelay: 20 });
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

test('an encrypted destination gets encrypted archives, and restores with every password it had', async () => {
  const save = (passwords) => store.saveDestination(job.destinationId, { name: 'NAS', type: 'nfs', config: { host: 'nas', encrypted: true }, secrets: {}, passwords });
  save(['old one']);
  await ended(runner.startBackup(job));
  const [input] = workerJobs;
  assert.deepEqual(input.parts.map((p) => p.file), ['project.tar.gz.age', 'volumes/app_db.tar.gz.age']);
  assert.deepEqual([input.manifest.composure, input.manifest.encryption, input.password], [2, { format: 'age' }, 'old one']);
  save(['new one', 'old one']);
  const [backup] = store.backups({ jobId: job.id });
  await ended(runner.startRestore(backup, { files: ['project.tar.gz.age'], path: null }));
  assert.deepEqual([workerJobs.at(-1).encryption, workerJobs.at(-1).passwords], [{ format: 'age' }, ['new one', 'old one']]);
});

test('a password of its own counts more than the destination, and is never replaced by another one', async () => {
  const saveJob = (password) => store.saveJob(job.id, { ...job, password });
  const saveDestination = (encrypted, passwords) => store.saveDestination(job.destinationId, { name: 'NAS', type: 'nfs', config: { host: 'nas', encrypted }, secrets: {}, passwords });
  const backUp = async () => {
    const { status } = await ended(runner.startBackup(store.job(job.id)));
    const { password, manifest: { composure, encryption }, parts } = workerJobs.at(-1);
    return [status, password, composure, encryption, parts[0].file];
  };
  const encrypted = (password) => ['success', password, 2, { format: 'age' }, 'project.tar.gz.age'];
  saveJob('its own');
  assert.deepEqual(await backUp(), encrypted('its own'));
  saveDestination(true, ['of the destination']);
  assert.deepEqual(await backUp(), encrypted('its own'));
  const [backup] = store.backups({ jobId: job.id });
  saveJob(null);
  // Before the next backup: goodBackup() only knows the newest one, unless both are made in the same second.
  await ended(runner.startRestore(backup, { files: ['project.tar.gz.age'], path: null }));
  assert.deepEqual(workerJobs.at(-1).passwords, ['of the destination', 'its own']);
  assert.deepEqual(await backUp(), encrypted('of the destination'));
  saveDestination(undefined, ['of the destination']);
  assert.deepEqual(await backUp(), ['success', null, 1, undefined, 'project.tar.gz']);

  // For example after SECRET_KEY has changed.
  saveJob('its own');
  store.secretBox.open = () => assert.fail('The saved credentials cannot be decrypted');
  const count = workerJobs.length;
  const run = await ended(runner.startBackup(store.job(job.id)));
  assert.deepEqual([run.status, workerJobs.length], ['failed', count]);
  assert.match(run.error, /cannot be decrypted/);
});

test('before a restore, the password of the backup has to be known', async () => {
  const backup = { destinationId: job.destinationId, manifest: { encryption: { format: 'age', check: 'the check' } } };
  work = async ({ passwords }) => ({ fits: passwords.includes('the right one') });
  await runner.unlock({ destinationId: job.destinationId, manifest: {} }, '');
  await assert.rejects(runner.unlock(backup, ''), { status: 423, message: /password is not saved here/ });
  assert.equal(workerJobs.length, 0, 'there was nothing to try');
  await assert.rejects(runner.unlock(backup, 'a wrong one'), { status: 423, message: /not the password of this backup/ });
  assert.deepEqual(store.otherPasswords(), []);
  await runner.unlock(backup, 'the right one');
  assert.deepEqual(workerJobs.at(-1), { op: 'unlock', passwords: ['the right one'], check: 'the check' });
  await runner.unlock(backup, '');
  assert.deepEqual(store.otherPasswords(), ['the right one'], 'it is remembered');
});

test('a backup that is being downloaded is not deleted meanwhile', async () => {
  await ended(runner.startBackup(job));
  const [backup] = store.backups({ jobId: job.id });
  work = (input, emit, options) => (input.op === 'download' ? new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Cancelled()))) : goodBackup(input, emit));
  const { id } = runner.downloads.start(backup);
  await assert.rejects(runner.deleteBackup(backup), { status: 409 });
  await ended(runner.startBackup(job));
  assert.deepEqual(workerJobs.at(-1).hold, [backup.dir]);
  await runner.downloads.cancel(id);
  await ended(runner.startBackup(job));
  assert.deepEqual(workerJobs.at(-1).hold, []);
});

test('a volume that is gone is mentioned, and its last backup kept, for a week', async () => {
  const save = (daysAgo, volumes) => {
    const createdAt = Date.now() - daysAgo * 86_400_000;
    store.addBackup({ destinationId: job.destinationId, jobId: job.id, folder: 'app', dir: dirName(new Date(createdAt), job.uid), createdAt, bytes: 1,
      manifest: { project: 'app', jobUid: job.uid, createdAt: new Date(createdAt).toISOString(), parts: volumes.map((name) => ({ kind: 'volume', name, file: `volumes/${name}.tar.gz` })) } });
    return dirName(new Date(createdAt), job.uid);
  };
  const warnings = (run) => store.log(run.id).filter((l) => l.level === 'warning').map((l) => l.message);
  save(2, ['app_db', 'app_gone']);
  const newest = save(1, ['app_db', 'app_gone']);
  let run = await ended(runner.startBackup(job));
  assert.equal(run.status, 'warning');
  assert.equal(warnings(run).length, 1);
  assert.match(warnings(run)[0], /^The volume "app_gone" is missing from this backup: it does not exist any more\. The newest backup with it is from .*restore it from there/);
  assert.deepEqual(workerJobs.at(-1).hold, [newest]);
  assert.deepEqual(told, ['warning']);

  // After a week and some backups without it, it was obviously removed on purpose.
  store.db.exec(`DELETE FROM backups; UPDATE runs SET created_at = created_at - ${8 * 86_400_000}`);
  const old = save(9, ['app_gone']);
  assert.deepEqual([(await ended(runner.startBackup(job))).status, workerJobs.at(-1).hold], ['warning', [old]], 'only one backup since then');
  store.db.exec('DELETE FROM backups');
  save(9, ['app_gone']);
  assert.equal((await ended(runner.startBackup(job))).status, 'warning');
  run = await ended(runner.startBackup(job));
  assert.equal(run.status, 'success', warnings(run).join());
  assert.deepEqual(workerJobs.at(-1).hold, []);
});

test('an external volume is missing after "docker compose down", but not one that was never chosen', async () => {
  const { volumes } = docker;
  const [web] = containers;
  web.Mounts = [{ Type: 'volume', Name: 'shared', Destination: '/x', RW: true }];
  docker.volumes = async () => [...(await volumes()), { Name: 'shared', Labels: {} }];
  try {
    assert.equal((await ended(runner.startBackup(job))).status, 'success');
    containers = [];
    const run = await ended(runner.startBackup(job));
    assert.equal(run.status, 'warning');
    assert.match(store.log(run.id).find((l) => l.level === 'warning').message, /"shared" is missing from this backup: no container of the project "app" uses it at the moment.*start the project again/);
    store.saveJob(job.id, { ...job, volumeMode: 'selected', volumes: ['app_db'] });
    assert.equal((await ended(runner.startBackup(job))).status, 'success');
  } finally {
    docker.volumes = volumes;
  }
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

test('an incomplete backup is remembered with its folder, even if the job gets another one', async () => {
  work = async (input, emit) => {
    await emit('ready');
    throw new Error('The connection was lost');
  };
  const failed = await ended(runner.startBackup(job));
  assert.equal(failed.leftover, 1);
  store.saveJob(job.id, { ...job, folder: 'docker/app' });
  const leftover = { folder: 'app', dir: failed.dir };
  work = async (input, emit) => ({ ...(await goodBackup(input, emit)), leftovers: input.leftovers });
  await ended(runner.startBackup(job));
  assert.deepEqual(workerJobs.at(-1).leftovers, [leftover]);
  assert.equal(workerJobs.at(-1).folder, 'docker/app');
  assert.equal(store.run(failed.id).leftover, 1, 'it could not be deleted');
  work = goodBackup;
  await ended(runner.startBackup(job));
  assert.equal(store.run(failed.id).leftover, 0);
});

test('jobs that share a folder never write to the same directory', async () => {
  // As with two hosts that back up the same project to one NAS at the same time.
  const twin = store.job(store.saveJob(null, { ...job, name: 'Twin' }));
  const dirs = [job, twin].map(({ uid }) => dirName(new Date(0), uid));
  assert.notEqual(dirs[0], dirs[1]);
  const run = await ended(runner.startBackup(job));
  assert.ok(run.dir.endsWith(`-${job.uid.slice(0, 8)}`), run.dir);
});

test('after a crash, stopped containers start again, except on half-restored data', async () => {
  const crashed = (columns) => {
    const id = store.createRun({ jobId: job.id, destinationId: job.destinationId, name: 'App', kind: 'backup', trigger: 'manual' });
    store.updateRun(id, { status: 'running', containers: [{ id: 'db', name: 'db', mode: 'stop', waitFor: [] }], ...columns });
    return id;
  };
  const backup = crashed({ folder: 'old/app', dir: '2026-12-24T03-00-00Z', leftover: 1 });
  const touched = crashed({ kind: 'restore', touched: 1 });
  const queued = store.createRun({ jobId: job.id, destinationId: job.destinationId, name: 'App', kind: 'backup', trigger: 'schedule' });
  work = async (input, emit) => (input.op === 'delete' ? {} : goodBackup(input, emit));
  await new Runner({ store, hosts, workers, version: '1', retryDelay: 20 }).recover();
  assert.equal(calls[0], 'remove stale workers');
  assert.equal(calls.filter((c) => c === 'start db').length >= 1, true);
  assert.equal(store.run(backup).status, 'failed');
  assert.match(store.run(touched).error, /left stopped: db/);
  while (store.run(queued).status !== 'success') await sleep(5);
  assert.equal(store.run(backup).leftover, 0);
  assert.equal(workerJobs.find((input) => input.op === 'delete').folder, 'old/app');
});

/** Moves the job to a source, whose Docker can be made unreachable. */
const moveToSource = (extra = {}) => {
  let reachable = true;
  const answer = (action) => async (...args) => {
    if (!reachable) throw Object.assign(new Error('Cannot reach Docker on "VPS"'), { unreachable: true });
    return action(...args);
  };
  const remoteCalls = [];
  const note = (what) => answer((id) => remoteCalls.push(`${what} ${id}`));
  remote = {
    containers: answer(async () => [container('web', 'db:service_healthy:false'), container('db')]),
    volumes: answer(async () => [{ Name: 'app_db', Mountpoint: '/var/lib/docker/volumes/app_db/_data', Labels: { [`${COMPOSE}.project`]: 'app' } }, ...(extra.volumes ?? [])]),
    info: answer(async () => ({ Name: 'vps' })),
    inspect: answer(docker.inspect),
    createVolume: answer(async (name) => ({ Name: name, Mountpoint: `/volumes/${name}` })),
    stop: note('stop'), start: note('start'),
  };
  const sourceId = store.saveDestination(null, { role: 'source', name: 'VPS', type: 'ssh', config: { host: 'vps' }, secrets: { password: 'q' } });
  store.saveJob(job.id, { ...job, sourceId, ...extra.job });
  return { sourceId, remoteCalls, connect: (on) => (reachable = on) };
};
const until = async (condition) => {
  for (let i = 0; i < 200; i += 1, await sleep(5)) if (condition()) return;
  throw new Error('timed out');
};

test('a source: its containers are stopped, its folders and volumes copied, and this host is left alone', async () => {
  const { sourceId, remoteCalls } = moveToSource();
  const run = await ended(runner.startBackup(store.job(job.id)));
  assert.equal(run.status, 'success', run.error);
  assert.deepEqual(remoteCalls, ['stop web', 'stop db', 'start db', 'start web']);
  assert.deepEqual(calls, ['proceed']);
  const [input] = workerJobs;
  assert.deepEqual(input.parts.map((p) => p.from), ['/opt/app', '/var/lib/docker/volumes/app_db/_data']);
  assert.deepEqual([input.source.id, input.source.secrets.password, input.destination.secrets.password], [sourceId, 'q', 'p']);
  assert.deepEqual(input.manifest.source, { name: 'VPS', type: 'ssh', host: 'vps', share: undefined });
  assert.ok(!JSON.stringify(input.manifest).includes('"q"'));
});

test('a source: volumes that are mounted from elsewhere are not backed up as empty folders', async () => {
  const volumes = [{ Name: 'app_nfs', Mountpoint: '/x', Options: { type: 'nfs', device: ':/export' }, Labels: { [`${COMPOSE}.project`]: 'app' } }];
  moveToSource({ volumes });
  const run = await ended(runner.startBackup(store.job(job.id)));
  assert.equal(run.status, 'warning');
  assert.match(store.log(run.id).find((l) => l.level === 'warning').message, /"app_nfs" is not stored on that computer.*not backed up/);
  store.saveJob(job.id, { ...store.job(job.id), volumeMode: 'selected', volumes: ['app_nfs'] });
  assert.equal((await ended(runner.startBackup(store.job(job.id)))).status, 'failed');
});

test('a source that is chosen while the run is waiting is the one whose containers are stopped', async () => {
  let finish;
  work = async (input, emit) => {
    if (input.manifest.jobName === 'First') await new Promise((resolve) => (finish = resolve));
    return goodBackup(input, emit);
  };
  runner.startBackup(store.job(store.saveJob(null, { ...job, name: 'First', folder: 'first', containers: 'keep' })));
  const id = runner.startBackup(job);
  const { remoteCalls } = moveToSource();
  await until(() => finish);
  calls = [];
  finish();
  assert.equal((await ended(id)).status, 'success');
  assert.deepEqual(remoteCalls, ['stop web', 'stop db', 'start db', 'start web']);
  assert.ok(!calls.includes('stop db'));
});

test('a source: folders alone need no Docker', async () => {
  const { connect } = moveToSource({ job: { project: null, volumeMode: 'selected', containers: 'keep' } });
  connect(false);
  assert.equal((await ended(runner.startBackup(store.job(job.id)))).status, 'success');
});

test('a source that is lost while its containers are stopped: they start once it is back, and other runs go on', async () => {
  const { remoteCalls, connect } = moveToSource();
  const other = store.job(store.saveJob(null, { ...job, name: 'Other', folder: 'other', sourceId: null }));
  work = async (input, emit) => {
    if (input.source) {
      await emit('ready');
      connect(false);
      throw new Error('Connection lost');
    }
    return goodBackup(input, emit);
  };
  const id = runner.startBackup(store.job(job.id));
  assert.equal((await ended(runner.startBackup(other))).status, 'success');
  assert.equal(store.run(id).status, 'running');
  assert.throws(() => runner.startBackup(store.job(job.id)), /already/);
  assert.match(store.log(id).at(-1).message, /still stopped: db and web\. Composure keeps trying/);
  connect(true);
  await until(() => store.run(id).status !== 'running');
  assert.deepEqual(remoteCalls.slice(-2), ['start db', 'start web']);
  assert.deepEqual([store.run(id).status, store.run(id).error, store.run(id).containers], ['failed', 'Connection lost.', null]);
});

test('waiting for a lost source can be cancelled, and goes on after a restart', async () => {
  const { remoteCalls, connect } = moveToSource();
  work = async (input, emit) => {
    await emit('ready');
    connect(false);
    return { backups: [], leftovers: [] };
  };
  const lose = async () => {
    connect(true);
    const id = runner.startBackup(store.job(job.id));
    await until(() => runner.waiting.has(id));
    return id;
  };
  const cancelled = await lose();
  runner.cancel(cancelled);
  await until(() => store.run(cancelled).status !== 'running');
  assert.match(store.run(cancelled).error, /Could not start again: db and web/);

  const id = await lose();
  await runner.stop();
  assert.equal(store.run(id).status, 'running');
  connect(true);
  remoteCalls.length = 0;
  runner = new Runner({ store, hosts, workers, version: '1', retryDelay: 20 });
  await runner.recover();
  assert.deepEqual(remoteCalls, ['start db', 'start web']);
  assert.equal(store.run(id).status, 'failed');
});

test('a restore goes to the chosen place only', async () => {
  const { sourceId, remoteCalls } = moveToSource();
  await ended(runner.startBackup(store.job(job.id)));
  const [backup] = store.backups({ jobId: job.id });
  const files = backup.manifest.parts.map((p) => p.file);
  work = (_, emit) => emit('ready');
  for (const target of [sourceId, null]) {
    calls = [];
    remoteCalls.length = 0;
    const run = await ended(runner.startRestore(backup, { files, path: null, sourceId: target }));
    assert.notEqual(run.status, 'failed', run.error);
    const input = workerJobs.at(-1);
    assert.deepEqual(input.parts.map((p) => p.to), target ? ['/opt/app', '/var/lib/docker/volumes/app_db/_data'] : [undefined, undefined]);
    assert.equal(input.source?.id, target ?? undefined);
    assert.deepEqual([remoteCalls.length > 0, calls.includes('stop db')], [Boolean(target), !target]);
  }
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
