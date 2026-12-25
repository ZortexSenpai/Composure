// The HTTP API with a real server and database, but without Docker.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { startComposure } from '../server/composure.js';
import { loadConfig } from '../server/config.js';
import { Cancelled } from '../server/worker.js';

const dataDir = mkdtempSync(join(tmpdir(), 'composure-app-'));
const config = { host: '127.0.0.1', port: 0, dataDir, docker: { socketPath: join(dataDir, 'no.sock') }, adminPassword: '', secretKey: '', workerImage: 'x' };
let composure;
let base;
let cookie = '';

async function call(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { cookie, ...(method === 'GET' ? {} : { 'content-type': 'application/json' }), ...headers },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const set = res.headers.get('set-cookie');
  return { status: res.status, body: await res.json().catch(() => null), set, headers: res.headers };
}
const login = async (password) => {
  const res = await call('POST', '/api/login', { password });
  if (res.set) cookie = res.set.split(';')[0];
  return res;
};

before(async () => {
  composure = await startComposure(config);
  base = `http://127.0.0.1:${composure.server.address().port}`;
});
after(async () => {
  await composure.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('access', () => {
  test('nothing is available before a password is set', async () => {
    assert.deepEqual((await call('GET', '/api/session')).body, { setup: true, authenticated: false });
    assert.equal((await call('GET', '/api/state')).status, 401);
    assert.equal((await call('POST', '/api/login', { password: '' })).status, 401);
    assert.equal((await call('POST', '/api/setup', { password: 'short' })).status, 400);
  });

  test('the password can be set once', async () => {
    const res = await call('POST', '/api/setup', { password: 'correct horse' });
    assert.equal(res.status, 200);
    assert.match(res.set, /HttpOnly; SameSite=Strict/);
    assert.deepEqual(res.body, { ok: true }, 'the token is only in the cookie');
    cookie = res.set.split(';')[0];
    assert.equal((await call('GET', '/api/state')).status, 200);
    assert.equal((await call('POST', '/api/setup', { password: 'another one' })).status, 409);
  });

  test('other sites cannot trigger changes', async () => {
    const res = await call('POST', '/api/jobs', {}, { 'content-type': 'text/plain' });
    assert.equal(res.status, 415);
  });

  test('changing the password ends other sessions', async () => {
    const other = cookie;
    await login('correct horse');
    assert.equal((await call('POST', '/api/password', { current: 'wrong', password: 'new password' })).status, 403);
    const res = await call('POST', '/api/password', { current: 'correct horse', password: 'new password' });
    const mine = res.set.split(';')[0];
    cookie = other;
    assert.equal((await call('GET', '/api/state')).status, 401);
    cookie = mine;
    assert.equal((await call('GET', '/api/state')).status, 200);
  });

  test('logging out ends the session', async () => {
    const old = cookie;
    await call('POST', '/api/logout');
    assert.equal((await call('GET', '/api/state')).status, 401);
    await login('new password');
    assert.notEqual(cookie, old);
  });

  test('guessing is slowed down', async () => {
    const results = [];
    for (let i = 0; i < 6; i += 1) results.push((await call('POST', '/api/login', { password: `guess ${i}` })).status);
    assert.deepEqual(results, [401, 401, 401, 401, 401, 429]);
    assert.equal((await call('GET', '/api/state')).status, 200, 'existing sessions go on');
  });

  test('pages have security headers and unknown paths do not leak files', async () => {
    const page = await fetch(`${base}/`);
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'.*frame-ancestors 'none'/);
    for (const path of ['/../server/index.js', '/%2e%2e/package.json', '/server/index.js', '/js/']) assert.equal((await fetch(base + path)).status, 404, path);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  });
});

describe('destinations', () => {
  const smb = { type: 'smb', name: 'NAS', host: 'nas.lan', share: 'backups', user: 'me', password: 'top,secret 1' };
  let id;

  test('credentials are encrypted and never sent back', async () => {
    const res = await call('POST', '/api/destinations', smb);
    assert.equal(res.status, 200, res.body.error);
    id = res.body.id;
    assert.equal(res.body.hasSecrets, true);
    const state = await call('GET', '/api/state');
    assert.ok(!JSON.stringify([res.body, state.body]).includes('top,secret'));
    composure.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.ok(!readFileSync(join(dataDir, 'composure.db')).includes('top,secret'));
    assert.equal(composure.store.destinationSecrets(id).password, 'top,secret 1');
    assert.equal(statSync(join(dataDir, 'secret.key')).mode & 0o777, 0o600);
  });

  test('an empty password keeps the saved one, but not for another address', async () => {
    const { body } = await call('PUT', `/api/destinations/${id}`, { ...smb, name: 'NAS 2', password: '' });
    assert.equal(body.name, 'NAS 2');
    assert.equal(composure.store.destinationSecrets(id).password, 'top,secret 1');
    const moved = await call('PUT', `/api/destinations/${id}`, { ...smb, host: 'evil.lan', password: '' });
    assert.match(moved.body.error, /Enter the password again/);
  });

  test('an SSH key is generated, and only its public half is shown', async () => {
    const ssh = { type: 'ssh', name: 'Server', host: 'server.lan', user: 'backup', folder: '~/composure/', auth: 'key' };
    const { body } = await call('POST', '/api/destinations', ssh);
    assert.match(body.config.publicKey, /^ssh-ed25519 /);
    assert.equal(body.config.folder, 'composure');
    assert.ok(!JSON.stringify(body).includes('PRIVATE'));
    const { privateKey } = composure.store.destinationSecrets(body.id);
    const same = await call('PUT', `/api/destinations/${body.id}`, ssh);
    assert.equal(same.body.config.publicKey, body.config.publicKey);
    const pasted = await call('PUT', `/api/destinations/${body.id}`, { ...ssh, privateKey: privateKey.replaceAll('\n', '\r\n') });
    assert.equal(pasted.body.config.publicKey.split(' ')[1], body.config.publicKey.split(' ')[1]);
    const renewed = await call('PUT', `/api/destinations/${body.id}`, { ...ssh, newKey: 'yes' });
    assert.notEqual(renewed.body.config.publicKey, body.config.publicKey);
    assert.match((await call('PUT', `/api/destinations/${body.id}`, { ...ssh, privateKey: 'nonsense' })).body.error, /not a valid private key/);
  });

  test('the host key is forgotten when the address changes or on request', async () => {
    const ssh = { type: 'ssh', name: 'Host key', host: 'a.lan', user: 'backup', folder: '/b', auth: 'password', password: 'secret' };
    const { body } = await call('POST', '/api/destinations', ssh);
    const saveKey = () => composure.store.saveHostKey(body.id, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEhEuMlwrPlw3WTrbKU8g');
    saveKey();
    const kept = await call('PUT', `/api/destinations/${body.id}`, ssh);
    assert.match(kept.body.fingerprint, /^SHA256:/);
    assert.equal((await call('PUT', `/api/destinations/${body.id}`, { ...ssh, forgetHostKey: 'yes' })).body.fingerprint, null);
    saveKey();
    assert.equal((await call('PUT', `/api/destinations/${body.id}`, { ...ssh, host: 'b.lan' })).body.fingerprint, null);
  });

  test('an S3 bucket: the address is tidied up, and the secret key stays secret', async () => {
    const s3 = { type: 's3', name: 'Cloud', endpoint: 's3.example.com/', bucket: 'backups', folder: '/docker//hosts/', accessKey: 'AKIA1', secretKey: 'hush/hush+' };
    const { body, status } = await call('POST', '/api/destinations', s3);
    assert.equal(status, 200, body.error);
    assert.deepEqual(body.config, { endpoint: 'https://s3.example.com', region: '', bucket: 'backups', folder: 'docker/hosts', accessKey: 'AKIA1', addressing: '' });
    assert.ok(body.hasSecrets && !JSON.stringify([body, (await call('GET', '/api/state')).body]).includes('hush/'));
    assert.deepEqual(composure.store.destinationSecrets(body.id), { secretKey: 'hush/hush+' });
    const save = async (more) => (await call('PUT', `/api/destinations/${body.id}`, { ...s3, secretKey: '', ...more })).body;
    assert.equal((await save({ bucket: 'other' })).config.bucket, 'other');
    assert.deepEqual(composure.store.destinationSecrets(body.id), { secretKey: 'hush/hush+' }, 'kept');
    assert.match((await save({ endpoint: 'https://evil.example' })).error, /Enter the secret key again/);
    const endpoint = async (address) => (await save({ endpoint: address, secretKey: 'x' })).config?.endpoint;
    assert.equal(await endpoint('https://acc.r2.example.com/backups'), 'https://acc.r2.example.com', 'copied with the bucket');
    assert.equal(await endpoint('http://[fd00::1]:9000'), 'http://[fd00::1]:9000');
    assert.equal(await endpoint('https://x.example.co/storage/v1/s3'), 'https://x.example.co/storage/v1/s3');
    assert.equal(await endpoint(''), '', 'Amazon');
    for (const bad of [
      { bucket: '' }, { bucket: 'a/b' }, { bucket: '../x' }, { accessKey: '' }, { accessKey: 'a\nb' }, { accessKey: 'a/b' }, { folder: 'a/../b' }, { region: 'x.evil.com/' },
      { endpoint: 'ftp://x' }, { endpoint: 'https://user:pw@x' }, { endpoint: 'https://x/?a=b' }, { endpoint: 'https://' }, { addressing: 'other' },
    ]) assert.equal((await call('PUT', `/api/destinations/${body.id}`, { ...s3, ...bad })).status, 400, JSON.stringify(bad));
    assert.equal((await call('POST', '/api/destinations', { ...s3, name: 'Cloud 2', secretKey: '' })).status, 400);
    assert.equal((await call('POST', '/api/sources', { ...s3, name: 'Cloud 3' })).status, 400, 'only for backups');
    await call('DELETE', `/api/destinations/${body.id}`);
  });

  test('values that could reach a command line or config file are checked', async () => {
    const ssh = { type: 'ssh', name: 'Bad', host: 'h', user: 'u', folder: '/b', auth: 'password', password: 'p' };
    const nfs = { type: 'nfs', name: 'Bad', host: 'h', share: '/x' };
    const bad = [
      { ...ssh, host: '-oProxyCommand=id' }, { ...ssh, host: 'a b' }, { ...ssh, host: 'a\nProxyCommand id' },
      { ...ssh, user: 'a b' }, { ...ssh, user: '-l' }, { ...ssh, port: 70000 }, { ...ssh, folder: '/b$(id)' }, { ...ssh, folder: '../x' }, { ...ssh, folder: '' },
      { ...ssh, password: 'a\nb' }, { ...nfs, share: 'x' }, { ...nfs, folder: 'a/../../b' }, { ...nfs, options: 'a;b' }, { ...nfs, version: '9' },
      { ...smb, name: 'Bad', share: 'a/b' }, { ...smb, name: 'Bad', user: '' }, { type: 'ftp', name: 'Bad', host: 'h' }, { ...nfs, name: '' },
    ];
    for (const body of bad) assert.equal((await call('POST', '/api/destinations', body)).status, 400, JSON.stringify(body));
    assert.equal((await call('POST', '/api/destinations', { ...nfs, name: 'NAS 2' })).status, 409);
  });
});

describe('jobs', () => {
  let destinationId;
  const job = (extra) => ({
    name: 'Nextcloud', project: 'nextcloud', path: '/opt/stacks/nextcloud/', volumeMode: 'project', excludes: ['cache'],
    containers: 'stop', format: 'archive', destinationId, schedule: '0 3 * * *', keep: 7, ...extra,
  });
  before(async () => {
    destinationId = (await call('POST', '/api/destinations', { type: 'nfs', name: 'NFS', host: 'nas', share: '/x' })).body.id;
  });

  test('can be created, changed and deleted', async () => {
    const { body } = await call('POST', '/api/jobs', job());
    assert.equal(body.path, '/opt/stacks/nextcloud');
    assert.equal(body.folder, 'nextcloud');
    const [listed] = (await call('GET', '/api/state')).body.jobs;
    assert.ok(listed.next > Date.now());
    const renamed = await call('PUT', `/api/jobs/${body.id}`, job({ name: 'Cloud', schedule: '' }));
    assert.equal(renamed.body.folder, 'nextcloud', 'existing backups stay where they are');
    assert.equal(renamed.body.schedule, null);
    const used = await call('DELETE', `/api/destinations/${destinationId}`);
    assert.match(used.body.error, /still used by "Cloud"/);
    assert.equal((await call('DELETE', `/api/jobs/${body.id}`)).status, 200);
    assert.equal((await call('GET', `/api/runs/999`)).status, 404);
  });

  test('each have a folder of their own at the destination', async () => {
    const { body: other } = await call('POST', '/api/destinations', { type: 'nfs', name: 'Other', host: 'nas', share: '/y' });
    const { body: first } = await call('POST', '/api/jobs', job({ name: 'One', folder: '/Docker\\Büro & Co//one/' }));
    assert.equal(first.folder, 'Docker/Büro & Co/one');
    const taken = await call('POST', '/api/jobs', job({ name: 'Two', folder: 'docker/büro & co/ONE' }));
    assert.equal(taken.status, 400);
    assert.match(taken.body.error, /already used by the backup "One".*like "docker\/büro & co\/two"/);
    await call('PUT', `/api/jobs/${first.id}`, job({ name: 'One', folder: 'all' }));
    assert.match((await call('POST', '/api/jobs', job({ name: 'Two', folder: 'all' }))).body.error, /like "all\/two"/);
    await call('PUT', `/api/jobs/${first.id}`, job({ name: 'One', folder: first.folder }));
    const elsewhere = await call('POST', '/api/jobs', job({ name: 'Two', folder: first.folder, destinationId: other.id }));
    assert.equal(elsewhere.status, 200, elsewhere.body.error);
    const top = await call('PUT', `/api/jobs/${elsewhere.body.id}`, job({ name: 'Two', folder: '' }));
    assert.equal(top.body.folder, '');
    assert.equal((await call('PUT', `/api/jobs/${first.id}`, job({ name: 'One' }))).body.folder, first.folder, 'kept when not sent');
    for (const folder of ['../x', 'a/../../b', '.zfs/x', 'a*', 'a/2026-12-24T02-00-00Z']) {
      assert.equal((await call('POST', '/api/jobs', job({ name: 'Bad', folder }))).status, 400, folder);
      assert.equal((await call('GET', `/api/destinations/${other.id}/folders?folder=${encodeURIComponent(folder)}`)).status, 400, folder);
    }
    assert.equal((await call('GET', '/api/destinations/999/folders')).status, 404);
    for (const { id } of [first, elsewhere.body]) await call('DELETE', `/api/jobs/${id}`);
  });

  test('are in the calendar: what has run, and what is scheduled', async () => {
    const { body: { id } } = await call('POST', '/api/jobs', job({ schedule: '0 3 * * *' }));
    const add = composure.store.sql("INSERT INTO runs (job_id, name, kind, trigger, status, created_at) VALUES (?, 'x', ?, 'schedule', ?, ?)");
    const past = new Date(2024, 1, 29, 3).getTime();
    const failed = Number(add.run(id, 'backup', 'failed', past).lastInsertRowid);
    add.run(id, 'restore', 'success', past); // not a backup
    const entries = async (month) => (await call('GET', `/api/calendar?month=${month}`)).body.days.filter(({ date }) => date.startsWith(month)).flatMap((d) => d.entries);
    assert.deepEqual((await entries('2024-02')).map((e) => [e.jobId, e.time, e.status, e.runId]), [[id, '03:00', 'failed', failed]]);
    const planned = await entries('2098-05');
    assert.equal(planned.length, 31);
    assert.deepEqual([planned[0].name, planned[0].time, planned[0].status], [job().name, '03:00', null]);
    const { body: now } = await call('GET', '/api/calendar');
    assert.ok(now.today.startsWith(now.month));
    assert.equal((await call('GET', '/api/calendar?month=2026-13')).status, 400);
    await call('DELETE', `/api/jobs/${id}`);
    assert.deepEqual(await entries('2024-02'), []);
  });

  test('are checked', async () => {
    const { body: smb } = await call('POST', '/api/destinations', { type: 'smb', name: 'SMB', host: 'nas', share: 'x' });
    const { body: s3 } = await call('POST', '/api/destinations', { type: 's3', name: 'S3', bucket: 'backups', accessKey: 'a', secretKey: 'b' });
    const bad = [
      job({ name: '' }), job({ path: 'relative' }), job({ path: '/' }), job({ path: '/a/../..' }), job({ extraPaths: ['/'] }), job({ destinationId: 999 }),
      job({ schedule: '0 25 * * *' }), job({ schedule: '0 0 31 2 *' }), job({ keep: -1 }), job({ excludes: ['*'] }), job({ containers: 'explode' }),
      job({ project: '', volumeMode: 'project' }), job({ path: '', volumeMode: 'selected', volumes: [] }), job({ volumeMode: 'selected', volumes: ['../x'] }),
      job({ destinationId: smb.id, format: 'files' }), job({ destinationId: s3.id, format: 'files' }),
    ];
    for (const body of bad) assert.equal((await call('POST', '/api/jobs', body)).status, 400, JSON.stringify(body));
  });

  test('sources: a VPS, or a share without Docker', async () => {
    const ssh = { type: 'ssh', name: 'VPS', host: 'vps.example', user: 'admin', auth: 'password', password: 'hush hush', sudo: 'yes' };
    const { body: vps, status } = await call('POST', '/api/sources', ssh);
    assert.equal(status, 200, vps.error);
    assert.deepEqual([vps.config.sudo, vps.config.folder], [true, undefined]);
    const { body: nas } = await call('POST', '/api/sources', { type: 'nfs', name: 'Stacks', host: 'nas', share: '/x' });
    const { body: state } = await call('GET', '/api/state');
    assert.deepEqual(state.sources.map((s) => s.name), ['Stacks', 'VPS']);
    assert.ok(!state.destinations.some((d) => d.name === 'VPS') && !JSON.stringify(state).includes('hush'));
    assert.equal((await call('GET', `/api/destinations/${vps.id}/folders`)).status, 404);
    assert.equal((await call('POST', '/api/sources', { type: 'local', name: 'Local', path: '/x' })).status, 400);
    assert.equal((await call('POST', '/api/jobs', job({ destinationId: vps.id }))).status, 400);

    const { body: saved } = await call('POST', '/api/jobs', job({ sourceId: vps.id }));
    assert.equal(saved.sourceId, vps.id);
    assert.match((await call('DELETE', `/api/sources/${vps.id}`)).body.error, /still used by "Nextcloud"/);
    const folders = { name: 'Share', sourceId: nas.id, project: null, volumeMode: 'selected', containers: 'keep' };
    const { body: share } = await call('POST', '/api/jobs', job({ ...folders, path: 'my\\stacks//app/' }));
    assert.equal(share.path, '/my/stacks/app');
    assert.equal((await call('PUT', `/api/jobs/${share.id}`, job({ ...folders, path: '/sub' }))).status, 200);
    const bad = [
      job({ ...folders, containers: 'stop' }), job({ ...folders, volumes: ['x'] }), job({ ...folders, project: 'x' }), job({ ...folders, path: '../x' }),
      job({ sourceId: 999 }), job({ sourceId: destinationId }), job({ sourceId: vps.id, path: '/' }), job({ sourceId: vps.id, path: 'relative' }),
      job({ sourceId: vps.id, path: '/a*' }), job({ sourceId: vps.id, path: '/a\nb' }),
    ];
    for (const body of bad) assert.equal((await call('POST', '/api/jobs', { ...body, name: 'Bad' })).status, 400, JSON.stringify(body));
    for (const { id } of [saved, share]) await call('DELETE', `/api/jobs/${id}`);
    assert.equal((await call('DELETE', `/api/sources/${vps.id}`)).status, 200);
  });

  test('backups are never stored inside the folders they are made of', async () => {
    const { body: disk } = await call('POST', '/api/destinations', { type: 'local', name: 'Disk', path: '/opt/stacks/nextcloud/backups/' });
    assert.equal(disk.config.path, '/opt/stacks/nextcloud/backups');
    const { body: export_ } = await call('POST', '/api/sources', { type: 'nfs', name: 'Export', host: 'NAS', share: '/x' });
    const folders = { project: null, volumeMode: 'selected', containers: 'keep' };
    for (const body of [
      job({ destinationId: disk.id }), job({ destinationId: disk.id, path: '/other', extraPaths: ['/opt'] }),
      job({ ...folders, sourceId: export_.id, path: '/' }), job({ ...folders, sourceId: export_.id, path: '/nextcloud' }),
    ]) assert.match((await call('POST', '/api/jobs', body)).body.error ?? '', /stored inside a folder/, JSON.stringify(body));
    const { body: fine } = await call('POST', '/api/jobs', job({ destinationId: disk.id, path: '/opt/stacks/nextcloud2' }));
    assert.ok(fine.id, fine.error);
    const { body: moved } = await call('PUT', `/api/destinations/${disk.id}`, { name: 'Disk', path: '/opt/stacks/nextcloud2/b' });
    assert.match(moved.error, /would be stored inside/);
    await call('DELETE', `/api/jobs/${fine.id}`);
  });

  test('a backup goes back to where it came from, unless another place is chosen', async () => {
    const { store, runner } = composure;
    const { body: vps } = await call('POST', '/api/sources', { type: 'ssh', name: 'Origin', host: 'origin', user: 'root', auth: 'password', password: 'p' });
    const { body: disk } = await call('POST', '/api/destinations', { type: 'local', name: 'Backups', path: '/srv/backups' });
    const { body: saved } = await call('POST', '/api/jobs', job({ name: 'Restore', sourceId: vps.id, destinationId: disk.id }));
    const backup = (dir, source) => ({
      folder: 'restore', dir,
      manifest: {
        composure: 1, jobUid: store.job(saved.id).uid, jobName: 'Restore', createdAt: '2026-12-24T02:00:00Z', bytes: 1, format: 'archive', excludes: [], source,
        parts: [{ kind: 'project', file: 'project.tar.gz', path: '/srv/app' }, { kind: 'volume', file: 'volumes/db.tar.gz', name: 'db' }],
      },
    });
    store.setJobBackups(store.job(saved.id), [
      backup('2026-12-24T02-00-00Z-00000001', { name: 'Origin', type: 'ssh', host: 'origin' }),
      backup('2026-12-23T02-00-00Z-00000001', { name: 'Gone', type: 'ssh', host: 'gone' }),
      backup('2026-12-22T02-00-00Z-00000001', null),
    ]);
    const { body: backups } = await call('GET', `/api/backups?job=${saved.id}`);
    const by = (name) => backups.find((b) => (b.source?.name ?? null) === name);
    assert.deepEqual([by('Origin').sourceId, by('Gone').sourceId, by(null).sourceId], [vps.id, undefined, null]);

    const started = [];
    const { startRestore } = runner;
    runner.startRestore = (_, params) => started.push(params.sourceId);
    const files = ['project.tar.gz'];
    const restore = (b, extra) => call('POST', `/api/backups/${b.id}/restore`, { files, ...extra });
    await restore(by('Origin'));
    await restore(by('Origin'), { sourceId: null });
    await restore(by(null));
    assert.deepEqual(started, [vps.id, null, null]);
    assert.match((await restore(by('Gone'))).body.error, /Choose where to restore to/);
    assert.match((await restore(by(null), { path: '/srv' })).body.error, /"\/srv" contains the destination "Backups"/);
    assert.equal(started.length, 3);
    runner.startRestore = startRestore;
    await call('DELETE', `/api/jobs/${saved.id}`);
  });

  test('missing Docker is reported instead of failing', async () => {
    const { body } = await call('GET', '/api/docker');
    assert.equal(body.ok, false);
    assert.match(body.error, /Is the Docker socket mounted/);
  });
});

/** Runs an action against another Composure, with its own settings and data. */
async function session(settings, action) {
  const c = await startComposure({ ...config, ...settings });
  const saved = [base, cookie];
  [base, cookie] = [`http://127.0.0.1:${c.server.address().port}`, ''];
  try {
    await action(c);
  } finally {
    [base, cookie] = saved;
    await c.stop();
  }
}

test('DISABLE_AUTH lets everyone in, but nobody choose a password for later', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'composure-app-'));
  await session({ dataDir: dir, disableAuth: true }, async () => {
    assert.deepEqual((await call('GET', '/api/session')).body, { setup: false, authenticated: true });
    const state = await call('GET', '/api/state');
    assert.equal(state.status, 200);
    assert.equal(state.body.authDisabled, true);
    assert.equal((await call('POST', '/api/jobs', {}, { 'content-type': 'text/plain' })).status, 415, 'other sites still cannot trigger changes');
    for (const path of ['setup', 'login', 'password']) assert.equal((await call('POST', `/api/${path}`, { password: 'correct horse' })).status, 409);
  });
  await session({ dataDir: dir }, async () => {
    assert.deepEqual((await call('GET', '/api/session')).body, { setup: true, authenticated: false });
    assert.equal((await call('GET', '/api/state')).status, 401);
    assert.equal((await call('POST', '/api/setup', { password: 'correct horse' })).status, 200);
  });
  await session({ dataDir: dir, disableAuth: true }, async () => assert.equal((await call('GET', '/api/state')).status, 200));
  await session({ dataDir: dir }, async () => {
    assert.equal((await call('GET', '/api/state')).status, 401);
    assert.equal((await login('correct horse')).status, 200, 'the password from before still counts');
  });
  rmSync(dir, { recursive: true, force: true });
});

test('ADMIN_PASSWORD replaces a forgotten password, and a new SECRET_KEY asks for credentials again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'composure-app-'));
  const smb = { type: 'smb', name: 'NAS', host: 'nas', share: 'x', user: 'me', password: 'secret' };
  let id;
  let oldCookie;
  await session({ dataDir: dir, secretKey: 'one' }, async () => {
    cookie = (await call('POST', '/api/setup', { password: 'forgotten' })).set.split(';')[0];
    oldCookie = cookie;
    id = (await call('POST', '/api/destinations', smb)).body.id;
  });
  await session({ dataDir: dir, secretKey: 'two', adminPassword: 'from the environment' }, async ({ store }) => {
    cookie = oldCookie;
    assert.equal((await call('GET', '/api/state')).status, 401, 'old sessions have ended');
    assert.equal((await login('forgotten')).status, 401);
    assert.equal((await login('from the environment')).status, 200);
    assert.throws(() => store.destinationSecrets(id), /enter the credentials again/);
    assert.equal((await call('PUT', `/api/destinations/${id}`, smb)).status, 200);
    assert.equal(store.destinationSecrets(id).password, 'secret');
  });
  rmSync(dir, { recursive: true, force: true });
});

describe('encryption of backups', () => {
  const nfs = { type: 'nfs', name: 'Encrypted', host: 'nas', share: '/backups' };
  const passwords = (id) => composure.store.destinationPasswords(id);
  let id;

  test('needs a good password, which is never sent back', async () => {
    for (const [encryptionPassword, problem] of [[undefined, /Enter a password/], ['too short', /at least 12/], ['a good password ', /end with a space/], ['a good\npassword', /invalid characters/]]) {
      const { status, body } = await call('POST', '/api/destinations', { ...nfs, encrypted: 'yes', encryptionPassword });
      assert.equal(status, 400);
      assert.match(body.error, problem);
    }
    const { body } = await call('POST', '/api/destinations', { ...nfs, encrypted: 'yes', encryptionPassword: 'the first password' });
    id = body.id;
    assert.equal(body.config.encrypted, true);
    assert.ok(!JSON.stringify([body, (await call('GET', '/api/state')).body]).includes('the first'));
    assert.deepEqual(passwords(id), ['the first password']);
  });

  test('earlier passwords are kept for earlier backups, also when it is turned off', async () => {
    const save = async (more) => assert.equal((await call('PUT', `/api/destinations/${id}`, { ...nfs, ...more })).status, 200);
    await save({ encrypted: 'yes', encryptionPassword: '' });
    assert.deepEqual(passwords(id), ['the first password']);
    await save({ encrypted: 'yes', encryptionPassword: 'the second password' });
    assert.deepEqual(passwords(id), ['the second password', 'the first password']);
    await save({ encrypted: 'yes', encryptionPassword: 'the first password' });
    assert.deepEqual(passwords(id), ['the first password', 'the second password']);
    await save({});
    assert.equal(composure.store.destination(id).config.encrypted, undefined);
    assert.equal(passwords(id).length, 2);
  });

  test('is refused for plain files, from both sides', async () => {
    const files = { name: 'Plain', path: '/opt/plain', volumeMode: 'selected', containers: 'keep', format: 'files', destinationId: id, keep: 1 };
    const { body: job } = await call('POST', '/api/jobs', files);
    const refused = await call('PUT', `/api/destinations/${id}`, { ...nfs, encrypted: 'yes' });
    assert.match(refused.body.error, /"Plain" is stored here as plain files, which cannot be encrypted/);
    assert.equal((await call('PUT', `/api/jobs/${job.id}`, { ...files, format: 'archive' })).status, 200);
    assert.equal((await call('PUT', `/api/destinations/${id}`, { ...nfs, encrypted: 'yes' })).status, 200);
    assert.match((await call('PUT', `/api/jobs/${job.id}`, files)).body.error, /encrypts its backups, which is not possible with plain files/);
    await call('DELETE', `/api/jobs/${job.id}`);
  });

  test('a backup can have its own password, which is never sent back, and remembered for its earlier backups', async () => {
    const { store } = composure;
    const { body: plain } = await call('POST', '/api/destinations', { ...nfs, name: 'Not encrypted' });
    const fields = { name: 'Own', path: '/opt/own', volumeMode: 'selected', containers: 'keep', format: 'archive', destinationId: plain.id, keep: 1 };
    const refused = async (more, problem) => {
      const { status, body } = await call('POST', '/api/jobs', { ...fields, ...more });
      assert.equal(status, 400);
      assert.match(body.error, problem);
    };
    await refused({ encryption: 'own' }, /Enter a password/);
    await refused({ encryption: 'own', encryptionPassword: 'too short' }, /at least 12/);
    await refused({ encryption: 'own', encryptionPassword: 'only for this one', format: 'files' }, /Plain files cannot be encrypted/);
    await refused({ encryption: 'other' }, /Encryption/);

    const { body: job } = await call('POST', '/api/jobs', { ...fields, encryption: 'own', encryptionPassword: 'only for this one' });
    assert.equal(job.hasPassword, true);
    assert.ok(!JSON.stringify([job, (await call('GET', '/api/state')).body]).includes('only for'));
    assert.ok(!JSON.stringify(store.sql('SELECT * FROM jobs').all()).includes('only for'));
    assert.deepEqual(passwords(plain.id), [], 'the destination does not get it');

    const save = async (more) => (await call('PUT', `/api/jobs/${job.id}`, { ...fields, ...more })).body.hasPassword;
    assert.equal(await save({ encryption: 'own', encryptionPassword: '' }), true);
    assert.equal(await save({}), true, 'a request that does not mention it changes nothing');
    assert.equal(store.jobPassword(job.id), 'only for this one');
    await save({ encryption: 'own', encryptionPassword: 'another one for it' });
    assert.equal(await save({ encryption: 'destination', encryptionPassword: 'does not matter' }), false);
    assert.equal(store.jobPassword(job.id), null);
    await call('DELETE', `/api/jobs/${job.id}`);
    assert.deepEqual(store.otherPasswords(), ['another one for it', 'only for this one']);
    await call('DELETE', `/api/destinations/${plain.id}`);
  });

  test('restoring asks for a password that is not known', async () => {
    const { store } = composure;
    const { body: place } = await call('POST', '/api/destinations', { ...nfs, name: 'From another host' });
    store.setSetting('other_passwords', '');
    const part = { kind: 'project', path: '/opt/app', file: 'project.tar.gz.age', files: 1, size: 1, bytes: 1 };
    store.addBackup({ destinationId: place.id, jobId: null, folder: 'app', dir: '2026-01-01T00-00-00Z-12345678', createdAt: 1, bytes: 1,
      manifest: { composure: 2, jobName: 'App', format: 'archive', createdAt: new Date(1).toISOString(), encryption: { format: 'age', check: 'x' }, parts: [part] } });
    const [backup] = store.backups({ destinationId: place.id });
    const { status, body } = await call('POST', `/api/backups/${backup.id}/restore`, { files: [part.file], sourceId: null });
    assert.deepEqual([status, /password is not saved here/.test(body.error)], [423, true]);
    assert.equal(store.runs().some((run) => run.backupId === backup.id), false);
    await call('DELETE', `/api/destinations/${place.id}`);
  });
});

describe('downloads', () => {
  const DIR = '2026-01-01T00-00-00Z-12345678';
  let backup;
  let place;
  let work; // stands in for the worker
  let aborted;
  before(async () => {
    const { store, runner } = composure;
    ({ body: place } = await call('POST', '/api/destinations', { type: 'nfs', name: 'For downloads', host: 'nas', share: '/backups' }));
    store.addBackup({ destinationId: place.id, jobId: null, folder: 'app', dir: DIR, createdAt: 1, bytes: 1,
      manifest: { composure: 1, jobName: 'Mein "Büro"', format: 'archive', createdAt: new Date(1).toISOString(), parts: [{ kind: 'project', path: '/opt/app', file: 'project.tar.gz', files: 1, size: 1, bytes: 1 }] } });
    [backup] = store.backups({ destinationId: place.id });
    runner.workers.run = async (job, options) => {
      aborted = false;
      const cancelled = new Promise((_, reject) => options.signal.addEventListener('abort', () => (aborted = true, reject(new Cancelled()))));
      cancelled.catch(() => {});
      let proceed;
      const asked = new Promise((resolve) => (proceed = async () => resolve()));
      const wait = (promise) => Promise.race([promise, cancelled]);
      return wait(work({ job, ...options, wait, ready: (size) => (options.onEvent({ type: 'ready', size }, { proceed }), wait(asked)) }));
    };
  });
  after(() => call('DELETE', `/api/destinations/${place.id}`));

  const start = async () => (await call('POST', `/api/backups/${backup.id}/download`)).body;
  const reached = async (id, state) => {
    for (let i = 0; i < 200; i += 1, await sleep(5)) {
      const { body } = await call('GET', `/api/downloads/${id}`);
      if (body.state === state) return body;
    }
    throw new Error(`never ${state}`);
  };
  const get = (id) => fetch(`${base}/api/downloads/${id}/file`, { headers: { cookie } });

  test('a file is prepared, and then sent once', async () => {
    work = async ({ job, onEvent, ready, output }) => {
      assert.deepEqual([job.op, job.folder, job.dir, job.destination.type, job.passwords], ['download', 'app', DIR, 'nfs', []]);
      onEvent({ type: 'progress', label: 'Copying', done: 1, total: 2 }, {});
      await sleep(30);
      await ready(6);
      await output(Buffer.from('abc'));
      await output(Buffer.from('def'));
      return { bytes: 6 };
    };
    const { id, state, name } = await start();
    assert.deepEqual([state, name], ['preparing', 'mein-buro-2026-01-01T00-00-00Z.tar']);
    assert.deepEqual((await call('GET', `/api/downloads/${id}`)).body.progress, { label: 'Copying', done: 1, total: 2 });
    assert.equal((await call('GET', `/api/downloads/${id}/file`)).status, 409, 'too early');
    await reached(id, 'ready');
    assert.equal((await call('DELETE', `/api/backups/${backup.id}`)).status, 409, 'not while it is needed');
    assert.equal((await fetch(`${base}/api/downloads/${id}/file`)).status, 401, 'only after logging in');

    const res = await get(id);
    assert.deepEqual(['content-type', 'content-disposition', 'content-length', 'cache-control', 'x-content-type-options'].map((h) => res.headers.get(h)),
      ['application/x-tar', 'attachment; filename="mein-buro-2026-01-01T00-00-00Z.tar"', '6', 'no-store', 'nosniff']);
    assert.equal(await res.text(), 'abcdef');
    await reached(id, 'done');
    assert.equal((await get(id)).status, 409);
    assert.equal((await get(1)).status, 404);
    assert.equal(aborted, false);
  });

  test('what goes wrong is explained, and a file never looks complete when it is not', async () => {
    work = async () => {
      throw new Error('project.tar.gz is missing from the backup.');
    };
    assert.equal((await reached((await start()).id, 'failed')).error, 'project.tar.gz is missing from the backup.');
    const ways = {
      'is damaged': async ({ output }) => (await output(Buffer.from('abc')), Promise.reject(new Error('it is damaged'))),
      'got lost': async ({ output }) => (await output(Buffer.from('abc')), { bytes: 6 }),
    };
    for (const [message, way] of Object.entries(ways)) {
      for (const size of [6, null]) {
        work = async (worker) => (await worker.ready(size), way(worker));
        const { id } = await start();
        await reached(id, 'ready');
        await assert.rejects(get(id).then((res) => res.text()), /terminated|fetch failed/, `${message}, size ${size}`);
        assert.match((await reached(id, 'failed')).error, new RegExp(message));
      }
    }
  });

  test('the worker is stopped when nobody wants the file any more', async () => {
    const endless = async ({ ready, output }) => {
      await ready(null);
      for (;;) await output(Buffer.alloc(1 << 20));
    };
    work = endless;
    const first = await start();
    await reached(first.id, 'ready');
    const res = await get(first.id);
    const reader = res.body.getReader();
    await reader.read();
    await reader.cancel();
    await reached(first.id, 'cancelled');
    assert.ok(aborted);

    const second = await start();
    assert.equal((await call('DELETE', `/api/downloads/${second.id}`)).status, 200);
    assert.ok(aborted);

    composure.runner.downloads.patience = 50;
    const third = await start();
    await sleep(120);
    assert.ok(aborted, 'nobody has asked about it');
    composure.runner.downloads.patience = 180_000;
    assert.notEqual((await call('GET', `/api/downloads/${third.id}`)).body?.state, 'ready');
  });

  test('a password is asked for if none fits', async () => {
    const { store } = composure;
    const { manifest } = backup;
    store.setSetting('other_passwords', '');
    store.addBackup({ destinationId: place.id, jobId: null, folder: 'app', dir: DIR.replace('01-01', '01-02'), createdAt: 2, bytes: 1, manifest: { ...manifest, composure: 2, encryption: { format: 'age', check: 'x' } } });
    const secret = store.backups({ destinationId: place.id }).find((b) => b.manifest.encryption);
    work = async ({ job }) => ({ fits: job.passwords.includes('the right one') });
    assert.equal((await call('POST', `/api/backups/${secret.id}/download`)).status, 423);
    assert.equal((await call('POST', `/api/backups/${secret.id}/download`, { password: 'wrong' })).status, 423);
    let passwords;
    work = async ({ job }) => (job.op === 'unlock' ? { fits: true } : ((passwords = job.passwords), Promise.reject(new Error('enough'))));
    const { status, body } = await call('POST', `/api/backups/${secret.id}/download`, { password: ' the right one ' });
    assert.equal(status, 200);
    await reached(body.id, 'failed');
    assert.deepEqual(passwords, ['the right one']);
  });
});

describe('notifications', () => {
  let id;

  test('secrets are never sent back, and are kept when a form leaves them empty', async () => {
    const res = await call('POST', '/api/channels', { type: 'telegram', name: 'Bot', events: 'problems', token: '123:SECRET-x', chat: '-42' });
    assert.equal(res.status, 200, res.body.error);
    id = res.body.id;
    assert.ok(!JSON.stringify([res.body, (await call('GET', '/api/state')).body]).includes('SECRET'));
    const { body } = await call('PUT', `/api/channels/${id}`, { type: 'webhook', name: 'Bot 2', events: 'all', token: '', chat: '43' });
    assert.deepEqual([body.type, body.name, body.events, body.config], ['telegram', 'Bot 2', 'all', { chat: '43' }], 'the type stays');
    assert.equal(composure.store.channelSecrets(id).token, '123:SECRET-x');
  });

  test('a saved password is not sent to another server', async () => {
    const mail = { type: 'email', name: 'Mail', events: 'all', host: 'mail.lan', port: '587', security: 'starttls', user: 'me', password: 'hush', from: 'a@b.c', to: 'x@y.z, u@v.w' };
    const { body } = await call('POST', '/api/channels', mail);
    assert.deepEqual(body.config.to, ['x@y.z', 'u@v.w']);
    assert.match((await call('PUT', `/api/channels/${body.id}`, { ...mail, password: '', host: 'evil.lan' })).body.error, /Enter the password again/);
    const ntfy = { type: 'ntfy', name: 'Push', events: 'all', url: 'https://ntfy.lan/topic', token: 'tk_1' };
    const { body: push } = await call('POST', '/api/channels', ntfy);
    assert.match((await call('PUT', `/api/channels/${push.id}`, { ...ntfy, token: '', url: 'https://evil.lan/topic' })).body.error, /Enter the access token again/);
    assert.equal((await call('PUT', `/api/channels/${push.id}`, { ...ntfy, token: '', url: 'https://ntfy.lan/other' })).body.hasSecrets, true);
    assert.equal((await call('PUT', `/api/channels/${push.id}`, { ...ntfy, token: '', removeToken: 'yes' })).body.hasSecrets, false);
  });

  test('mistakes in the forms are explained', async () => {
    const base = { name: 'X', events: 'all' };
    for (const [form, problem] of [
      [{ type: 'pigeon' }, /Choose a service/],
      [{ type: 'constructor' }, /Choose a service/],
      [{ type: 'ntfy', url: 'ntfy.sh/topic' }, /starts with https/],
      [{ type: 'ntfy', url: 'https://ntfy.sh/' }, /must end with the name of the topic/],
      [{ type: 'discord', url: 'javascript:alert(1)' }, /starts with https/],
      [{ type: 'telegram', token: 'x', chat: '1' }, /Bot token must look like/],
      [{ type: 'telegram', token: '1:x', chat: 'me' }, /Chat ID/],
      [{ type: 'email', host: 'm', security: 'tls', from: 'a@b.c', to: 'x@y.z\r\nBcc: all@y.z' }, /To contains invalid/],
      [{ type: 'email', host: 'm', security: 'tls', from: 'a@b.c', to: 'nobody' }, /"nobody" is not an email address/],
      [{ type: 'webhook', url: 'http://x', events: 'some' }, /what to be notified about/],
      [{ type: 'telegram', name: 'Bot 2', token: '1:x', chat: '1' }, /already a notification with this name/],
    ]) {
      const { status, body } = await call('POST', '/api/channels', { ...base, ...form });
      assert.ok(status === 400 || status === 409, `${status} ${JSON.stringify(form)}`);
      assert.match(body.error, problem);
    }
  });

  test('can be removed', async () => {
    composure.store.addMessage(id, { title: 'x', text: 'x' });
    assert.equal((await call('DELETE', `/api/channels/${id}`)).status, 200);
    assert.equal(composure.store.nextMessage(id), null);
    assert.equal((await call('POST', `/api/channels/${id}/test`)).status, 404);
  });
});

test('settings come from the environment', () => {
  assert.deepEqual(loadConfig({ DOCKER_HOST: 'tcp://proxy:2375' }).docker, { host: 'proxy', port: 2375 });
  assert.equal(loadConfig({}).docker.socketPath, '/var/run/docker.sock');
  assert.throws(() => loadConfig({ DOCKER_HOST: 'ssh://x' }), /not supported/);
  assert.throws(() => loadConfig({ PORT: 'x' }), /PORT/);
  assert.throws(() => loadConfig({ ADMIN_PASSWORD: 'short' }), /at least 8/);
  assert.equal(loadConfig({}).disableAuth, false);
  assert.equal(loadConfig({ DISABLE_AUTH: 'false' }).disableAuth, false);
  assert.equal(loadConfig({ DISABLE_AUTH: 'true' }).disableAuth, true);
  assert.throws(() => loadConfig({ DISABLE_AUTH: 'yes' }), /true or false/);
  assert.throws(() => loadConfig({ DISABLE_AUTH: 'true', ADMIN_PASSWORD: 'long enough' }), /contradict/);
});
