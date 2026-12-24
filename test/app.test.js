// The HTTP API with a real server and database, but without Docker.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startComposure } from '../server/composure.js';
import { loadConfig } from '../server/config.js';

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
    const saveKey = () => composure.runner.saveHostKey(body.id, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEhEuMlwrPlw3WTrbKU8g');
    saveKey();
    const kept = await call('PUT', `/api/destinations/${body.id}`, ssh);
    assert.match(kept.body.fingerprint, /^SHA256:/);
    assert.equal((await call('PUT', `/api/destinations/${body.id}`, { ...ssh, forgetHostKey: 'yes' })).body.fingerprint, null);
    saveKey();
    assert.equal((await call('PUT', `/api/destinations/${body.id}`, { ...ssh, host: 'b.lan' })).body.fingerprint, null);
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

  test('are checked', async () => {
    const { body: smb } = await call('POST', '/api/destinations', { type: 'smb', name: 'SMB', host: 'nas', share: 'x' });
    const bad = [
      job({ name: '' }), job({ path: 'relative' }), job({ path: '/' }), job({ path: '/a/../..' }), job({ extraPaths: ['/'] }), job({ destinationId: 999 }),
      job({ schedule: '0 25 * * *' }), job({ schedule: '0 0 31 2 *' }), job({ keep: -1 }), job({ excludes: ['*'] }), job({ containers: 'explode' }),
      job({ project: '', volumeMode: 'project' }), job({ path: '', volumeMode: 'selected', volumes: [] }), job({ volumeMode: 'selected', volumes: ['../x'] }),
      job({ destinationId: smb.id, format: 'files' }),
    ];
    for (const body of bad) assert.equal((await call('POST', '/api/jobs', body)).status, 400, JSON.stringify(body));
  });

  test('missing Docker is reported instead of failing', async () => {
    const { body } = await call('GET', '/api/docker');
    assert.equal(body.ok, false);
    assert.match(body.error, /Is the Docker socket mounted/);
  });
});

test('ADMIN_PASSWORD replaces a forgotten password, and a new SECRET_KEY asks for credentials again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'composure-app-'));
  const smb = { type: 'smb', name: 'NAS', host: 'nas', share: 'x', user: 'me', password: 'secret' };
  const session = async (settings, action) => {
    const c = await startComposure({ ...config, dataDir: dir, ...settings });
    const saved = [base, cookie];
    [base, cookie] = [`http://127.0.0.1:${c.server.address().port}`, ''];
    try {
      await action(c);
    } finally {
      [base, cookie] = saved;
      await c.stop();
    }
  };
  let id;
  let oldCookie;
  await session({ secretKey: 'one' }, async () => {
    cookie = (await call('POST', '/api/setup', { password: 'forgotten' })).set.split(';')[0];
    oldCookie = cookie;
    id = (await call('POST', '/api/destinations', smb)).body.id;
  });
  await session({ secretKey: 'two', adminPassword: 'from the environment' }, async ({ store }) => {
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

test('settings come from the environment', () => {
  assert.deepEqual(loadConfig({ DOCKER_HOST: 'tcp://proxy:2375' }).docker, { host: 'proxy', port: 2375 });
  assert.equal(loadConfig({}).docker.socketPath, '/var/run/docker.sock');
  assert.throws(() => loadConfig({ DOCKER_HOST: 'ssh://x' }), /not supported/);
  assert.throws(() => loadConfig({ PORT: 'x' }), /PORT/);
  assert.throws(() => loadConfig({ ADMIN_PASSWORD: 'short' }), /at least 8/);
});
