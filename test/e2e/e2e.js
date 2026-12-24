// Started by run.sh with the name of a test group. Drives Composure through its HTTP API and
// checks the results with Docker. Groups do not share anything, so that they can run in parallel.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const GROUP = process.argv[2];
const DIR = process.env.E2E_DIR;
const NAME = process.env.E2E_NAME; // containers and volumes: <name>, <name>-servers, <name>-data, <name>-demo…
const [PORT, SSH_PORT, SMB_PORT] = process.env.E2E_PORTS.split(' ').map(Number);
const DEMO = `${NAME}-demo`;
const PROJECT = `${DIR}/stacks/demo`;
const BASE = `http://127.0.0.1:${PORT}`;

// Compose reports its progress on stderr; anything else there belongs to a failure.
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', args[0] === 'compose' ? 'pipe' : 'inherit'] }).trim();
const sudo = (...args) => execFileSync('sudo', args, { encoding: 'utf8' }).trim();

let step = '';
const started = Date.now();
const check = async (name, action) => {
  step = name;
  const from = Date.now();
  await action();
  console.log(`ok   ${name} (${((Date.now() - from) / 1000).toFixed(1)} s)`);
};

// ---------- Composure ----------

let cookie = '';

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { cookie, ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${data.error}`);
  return data;
}

async function until(what, condition, seconds = 60) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(200)) {
    const value = await condition();
    if (value) return value;
  }
  throw new Error(`Timed out waiting until ${what}`);
}

const ready = () => until('Composure is ready', () => fetch(`${BASE}/healthz`).then((r) => r.ok, () => false));

function startComposure() {
  docker('run', '-d', '--name', NAME, '-p', `127.0.0.1:${PORT}:8080`, '-v', '/var/run/docker.sock:/var/run/docker.sock',
    '-v', `${NAME}-data:/data`, 'composure:e2e');
}

async function finish(runId) {
  const run = await until(`run ${runId} has ended`, async () => {
    const r = await api('GET', `/api/runs/${runId}`);
    return !['queued', 'running'].includes(r.status) && r;
  }, 120);
  run.text = run.log.map((l) => `${l.level}: ${l.message}`).join('\n');
  return run;
}

async function succeed(runId) {
  const run = await finish(runId);
  assert.equal(run.status, 'success', `${run.error}\n${run.text}`);
  return run;
}

// ---------- The project that is backed up ----------

const COMPOSE = `
services:
  db:
    image: alpine:3.23
    init: true
    command: sleep infinity
    volumes: [db:/data]
    healthcheck: { test: "true", interval: 1s }
  web:
    image: alpine:3.23
    init: true
    command: sleep infinity
    volumes: ["./config:/config"]
    depends_on: { db: { condition: service_healthy } }
volumes:
  db:
`;

const inProject = (script) => docker('run', '--rm', '--cap-add', 'SETFCAP', '-v', `${DEMO}_db:/db`, '-v', `${PROJECT}:/project`, 'composure-e2e-servers', 'sh', '-euc', script);

/** Everything a restore must bring back: names, types, modes, owners, times, links, attributes and content. */
const fingerprint = () => inProject(`
  for d in /db /project; do cd $d
    find . -path ./media -prune -o -printf '%P|%y|%m|%U:%G|%s|%T@|%l|%n\\n' | LC_ALL=C sort | sed -E '/\\|d\\|/s/\\|[0-9]+\\|([0-9.]+)\\|\\|[0-9]+$/|\\1/'
    find . -path ./media -prune -o -type f -exec sha256sum {} + | LC_ALL=C sort
    getfattr -h -P -R -d -m - . || true; getfacl -P -R -n . | grep user:1234 || true
  done`);

const ATTRIBUTES = `setfattr -n user.note -v hello /db/caps; setfattr -n security.capability -v 0sAQAAAgAEAAAAAAAAAAAAAAAAAAA= /db/caps
    setfacl -m u:1234:r /db/changes`;

function createProject() {
  mkdirSync(PROJECT, { recursive: true });
  writeFileSync(`${PROJECT}/compose.yaml`, COMPOSE);
  writeFileSync(`${PROJECT}/.env`, 'PASSWORD=secret\n', { mode: 0o600 });
  docker('compose', '-p', DEMO, '--project-directory', PROJECT, 'up', '-d', '--wait', '--quiet-pull');
  inProject(`
    mkdir -p /db/base/1 "/project/config/with space" /project/media /project/node_modules/x
    head -c 3000000 /dev/urandom > /db/base/1/table; chown 999:999 /db /db/base /db/base/1 /db/base/1/table; chmod 700 /db; chmod 600 /db/base/1/table
    echo one > /db/changes; ln /db/changes /db/hardlink; ln -s base/1/table /db/link; ln -s /nowhere /db/dangling
    touch "/db/$(printf 'latin1-\\351')" "/db/unicode-é" "/db/- dash" "/db/line
break"
    truncate -s 50M /db/sparse; mkfifo /db/fifo; touch -d '2001-02-03 04:05:06' /db/old
    cp /bin/busybox /db/caps; ${ATTRIBUTES}
    echo config > "/project/config/with space/file"; echo big > /project/media/film; echo dep > /project/node_modules/x/y`);
}

const change = () => inProject(`
  echo two > /db/changes; rm /db/link /db/caps; echo new > /db/new-file; chmod 777 /db; chown 0:0 /db/base/1/table
  echo changed > "/project/config/with space/file"; echo extra > /project/extra; echo more > /project/media/film2`);

const startedAt = () => docker('inspect', '-f', '{{.State.Running}} {{.State.StartedAt}}', `${DEMO}-db-1`, `${DEMO}-web-1`);
const allRunning = () => assert.match(startedAt(), /^true .*\ntrue /);

const job = (name, destinationId, extra = {}) => ({
  name, destinationId, project: DEMO, path: PROJECT, volumeMode: 'project', excludes: ['media', 'node_modules'],
  containers: 'stop', format: 'archive', keep: 2, schedule: '', ...extra,
});

// ---------- Tests ----------

async function backupAndRestore(label, destination, format) {
  await check(`${label}, ${format}: back up, change everything, restore`, async () => {
    const created = await api('POST', '/api/jobs', job(`${label} ${format}`, destination.id, { format }));
    const before = fingerprint();
    const first = await succeed((await api('POST', `/api/jobs/${created.id}/run`)).run);
    assert.match(first.text, new RegExp(`Stopped ${DEMO}-db-1 and ${DEMO}-web-1`));
    assert.match(first.text, new RegExp(`Started ${DEMO}-db-1 and ${DEMO}-web-1`));
    allRunning();

    change();
    assert.notEqual(fingerprint(), before);
    await sleep(1100); // backups are named after the second they start in
    await succeed((await api('POST', `/api/jobs/${created.id}/run`)).run);

    let backups = await api('GET', `/api/backups?job=${created.id}`);
    assert.equal(backups.length, 2);
    const oldest = backups[1];
    assert.deepEqual(oldest.parts.map((p) => p.kind), ['project', 'volume']);
    const restored = await succeed((await api('POST', `/api/backups/${oldest.id}/restore`, { files: oldest.parts.map((p) => p.file) })).run);
    assert.match(restored.text, new RegExp(`Started ${DEMO}-db-1 and ${DEMO}-web-1`));
    assert.equal(fingerprint(), before);
    assert.equal(inProject('cat /project/media/film /project/media/film2 /project/node_modules/x/y'), 'big\nmore\ndep', 'excluded files stay');
    inProject('rm /project/media/film2');
    allRunning();

    await sleep(1100);
    const third = await succeed((await api('POST', `/api/jobs/${created.id}/run`)).run);
    assert.match(third.text, /Deleted the old backup/);
    backups = await api('GET', `/api/backups?job=${created.id}`);
    assert.equal(backups.length, 2);
    assert.ok(!backups.some((b) => b.id === oldest.id));
    await api('DELETE', `/api/backups/${backups[1].id}`);
    const { found, added, removed } = await api('POST', `/api/destinations/${destination.id}/scan`);
    assert.deepEqual({ added, removed }, { added: 0, removed: 0 });
    assert.ok(found >= 1);
  });
}

const add = async (body) => {
  const destination = await api('POST', '/api/destinations', body);
  const answer = JSON.stringify(destination);
  assert.ok(!answer.includes('PRIVATE KEY') && !(body.password && answer.includes(JSON.stringify(body.password))), 'credentials must not be sent back');
  return destination;
};
const test = async ({ id }) => {
  const result = await api('POST', `/api/destinations/${id}/test`);
  assert.ok(result.ok, result.error);
  return result;
};


const sharesUnchangedFiles = (jobName, find) =>
  check(`${jobName}: unchanged files take no extra space`, async () => {
    const { id } = (await api('GET', '/api/state')).jobs.find((j) => j.name === jobName);
    await sleep(1100);
    await succeed((await api('POST', `/api/jobs/${id}/run`)).run);
    const links = find('-name', 'table', '-printf', '%n %i\n').split('\n');
    assert.equal(links.length, 2);
    assert.equal(links[0], links[1]);
    assert.match(links[0], /^2 /);
  });

const connectNfs = async (name = 'NFS') => {
  const nfs = await add({ type: 'nfs', name, host: '127.0.0.1', share: `${DIR}/nfs`, folder: 'composure/backups' });
  assert.ok((await test(nfs)).free > 0);
  return nfs;
};

async function connectSsh() {
  const ssh = await add({ type: 'ssh', name: 'SSH key', host: '127.0.0.1', port: SSH_PORT, user: 'backup', folder: 'my backups', auth: 'key' });
  assert.match((await api('POST', `/api/destinations/${ssh.id}/test`)).error, /authorized_keys/);
  docker('exec', `${NAME}-servers`, 'sh', '-c', `echo '${ssh.config.publicKey}' > /home/backup/.ssh/authorized_keys; chown backup /home/backup/.ssh/authorized_keys`);
  await test(ssh);
  return ssh;
}

const GROUPS = {
  async nfs() {
    const nfs = await connectNfs();
    await backupAndRestore('NFS', nfs, 'archive');
    await check('a damaged archive is refused before anything changes', async () => {
      const { id } = (await api('GET', '/api/state')).jobs.find((j) => j.name === 'NFS archive');
      const [latest] = await api('GET', `/api/backups?job=${id}`);
      sudo('sh', '-c', `printf x | dd of=${DIR}/nfs/composure/backups/${latest.folder}/${latest.dir}/volumes/${DEMO}_db.tar.gz bs=1 seek=1000 conv=notrunc 2>/dev/null`);
      const before = fingerprint();
      const run = await finish((await api('POST', `/api/backups/${latest.id}/restore`, { files: latest.parts.map((p) => p.file) })).run);
      assert.equal(run.status, 'failed');
      assert.match(run.error, /damaged.*Nothing was changed/);
      assert.equal(fingerprint(), before);
      allRunning();
    });
  },

  async 'nfs-files'() {
    const nfs = await connectNfs();
    await check('NFS, files: attributes that NFS cannot store cause a warning, not a failure', async () => {
      const { id } = await api('POST', '/api/jobs', job('NFS attributes', nfs.id, { format: 'files' }));
      const run = await finish((await api('POST', `/api/jobs/${id}/run`)).run);
      assert.equal(run.status, 'warning', run.text);
      assert.match(run.text, /cannot store the ACLs or extended attributes/);
      inProject('setfattr -x user.note /db/caps; setfattr -x security.capability /db/caps; setfacl -b /db/changes');
    });
    await backupAndRestore('NFS', nfs, 'files');
    await sharesUnchangedFiles('NFS files', (...args) => sudo('find', `${DIR}/nfs/composure/backups/nfs-files`, ...args));
  },

  async smb() {
    let smb;
    await check('SMB: connect, with a comma and a space in the password', async () => {
      smb = await add({ type: 'smb', name: 'SMB', host: '127.0.0.1', share: 'backups', folder: 'docker', user: 'backup', password: 'smb,pass word', options: `port=${SMB_PORT}` });
      await test(smb);
      await assert.rejects(api('POST', '/api/jobs', job('SMB files', smb.id, { format: 'files' })), /archive format/);
    });
    await backupAndRestore('SMB', smb, 'archive');
    await check('an unreachable destination does not stop any container', async () => {
      const before = startedAt();
      const bad = await add({ type: 'nfs', name: 'Wrong export', host: '127.0.0.1', share: '/does/not/exist', folder: '' });
      const { id } = await api('POST', '/api/jobs', job('Unreachable', bad.id));
      const run = await finish((await api('POST', `/api/jobs/${id}/run`)).run);
      assert.equal(run.status, 'failed');
      assert.match(run.error, /Cannot mount the NFS share/);
      assert.equal(startedAt(), before);
    });
  },

  async ssh() {
    let ssh;
    await check('SSH: log in with a generated key', async () => {
      ssh = await connectSsh();
    });
    await check('SSH: log in with a password', async () => {
      const password = await add({ type: 'ssh', name: 'SSH password', host: '127.0.0.1', port: SSH_PORT, user: 'backup', folder: '/home/backup/pw', auth: 'password', password: 'ssh pass, "word"' });
      await test(password);
      const wrong = await add({ type: 'ssh', name: 'SSH wrong', host: '127.0.0.1', port: SSH_PORT, user: 'backup', folder: 'x', auth: 'password', password: 'nope' });
      assert.match((await api('POST', `/api/destinations/${wrong.id}/test`)).error, /refused the login/);
    });
    await backupAndRestore('SSH', ssh, 'archive');
    await check('a changed host key is refused', async () => {
      docker('exec', `${NAME}-servers`, 'sh', '-c', 'rm /etc/ssh/ssh_host_*; ssh-keygen -A; kill -HUP $(cat /run/sshd.pid)');
      await until('sshd is back', async () => /host key is not the one saved/.test((await api('POST', `/api/destinations/${ssh.id}/test`)).error));
      await api('PUT', `/api/destinations/${ssh.id}`, { ...ssh.config, name: ssh.name, forgetHostKey: true });
      await test(ssh);
    });
    await check('a new host: find the backups at the destination and restore the lost project', async () => {
      const before = fingerprint();
      const state = await api('GET', '/api/state');
      await succeed((await api('POST', `/api/jobs/${state.jobs.find((j) => j.name === 'SSH archive').id}/run`)).run);
      docker('compose', '-p', DEMO, 'down', '-v');
      sudo('rm', '-rf', PROJECT);
      docker('rm', '-fv', NAME);
      docker('volume', 'rm', `${NAME}-data`);
      startComposure();
      await ready();
      await api('POST', '/api/setup', { password: 'correct horse' });
      await until('Docker is connected', async () => (await api('GET', '/api/state')).ready);
      const destination = await add({ type: 'ssh', name: 'SSH', host: '127.0.0.1', port: SSH_PORT, user: 'backup', folder: 'my backups', auth: 'password', password: 'ssh pass, "word"' });
      assert.ok((await api('POST', `/api/destinations/${destination.id}/scan`)).added >= 2);
      const [latest] = (await api('GET', `/api/backups?destination=${destination.id}`)).filter((b) => b.folder === 'ssh-archive');
      await succeed((await api('POST', `/api/backups/${latest.id}/restore`, { files: latest.parts.map((p) => p.file) })).run);
      inProject('mkdir -p /project/media /project/node_modules; rmdir /project/media /project/node_modules');
      const strip = (text) => text.split('\n').filter((line) => !/^media|node_modules|^\|d\|/.test(line)).join('\n');
      assert.equal(strip(fingerprint()), strip(before));
      const output = execFileSync('sh', ['-c', `docker compose -p ${DEMO} --project-directory ${PROJECT} up -d --wait 2>&1`], { encoding: 'utf8' });
      assert.doesNotMatch(output, /was not created by Docker Compose|already exists but/);
      allRunning();
    });
  },

  async 'ssh-files'() {
    await backupAndRestore('SSH', await connectSsh(), 'files');
    await sharesUnchangedFiles('SSH files', (...args) => docker('exec', `${NAME}-servers`, 'find', '/home/backup/my backups/ssh-files', ...args));
  },

  async 'ssh-root'() {
    const root = await add({ type: 'ssh', name: 'SSH root', host: '127.0.0.1', port: SSH_PORT, user: 'root', folder: '/srv/ssh', auth: 'password', password: 'root-pass' });
    await test(root);
    await backupAndRestore('SSH root', root, 'files');
  },

  async interrupted() {
    const nfs = await connectNfs();
    const nothingIncomplete = () => until('the incomplete backup is gone', () => !sudo('find', `${DIR}/nfs`, '-mindepth', '4', '-path', '*slow-*'), 15);
    const slow = async () => {
      inProject('head -c 1500000000 /dev/urandom > /db/huge');
      const { id } = await api('POST', '/api/jobs', job(`Slow ${Date.now()}`, nfs.id));
      const { run } = await api('POST', `/api/jobs/${id}/run`);
      await until('the containers are stopped', async () => (await api('GET', `/api/runs/${run}`)).log.some((l) => /^Stopped/.test(l.message)));
      assert.match(startedAt(), /false/);
      return { id, run };
    };

    await check('cancel a backup: containers start again and nothing incomplete stays behind', async () => {
      const { run } = await slow();
      await api('POST', `/api/runs/${run}/cancel`);
      assert.equal((await finish(run)).status, 'cancelled');
      allRunning();
      await nothingIncomplete();
    });

    await check('kill Composure during a backup: containers start again when it is back', async () => {
      const { run } = await slow();
      docker('kill', NAME);
      assert.match(startedAt(), /false/);
      docker('start', NAME);
      await ready();
      const ended = await finish(run);
      assert.equal(ended.status, 'failed');
      allRunning();
      await nothingIncomplete();
    });

    await check('docker stop during a backup: containers start again before Composure exits', async () => {
      await slow();
      docker('stop', '-t', '60', NAME);
      allRunning();
      docker('start', NAME);
      await ready();
      inProject('rm /db/huge');
    });
  },
};

try {
  await check('create the project and start Composure', async () => {
    startComposure();
    createProject();
    await ready();
    assert.deepEqual(await api('GET', '/api/session'), { setup: true, authenticated: false });
    await assert.rejects(api('GET', '/api/state'), /Log in/);
    await api('POST', '/api/setup', { password: 'correct horse' });
    await until('Docker is connected', async () => (await api('GET', '/api/state')).ready);
    const { projects } = await api('GET', '/api/docker');
    const demo = projects.find((p) => p.name === DEMO);
    assert.equal(demo.path, PROJECT);
    assert.deepEqual(demo.volumes, [`${DEMO}_db`]);
  });
  await GROUPS[GROUP]();
  console.log(`All passed in ${Math.round((Date.now() - started) / 1000)} s`);
} catch (err) {
  console.error(`FAIL ${step}\n${err.stack}`);
  process.exitCode = 1;
}
