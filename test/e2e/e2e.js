// Started by run.sh with the name of a test group. Drives Composure through its HTTP API and
// checks the results with Docker. Groups do not share anything, so that they can run in parallel.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

const GROUP = process.argv[2];
const DIR = process.env.E2E_DIR;
const NAME = process.env.E2E_NAME; // containers and volumes: <name>, <name>-servers, <name>-data, <name>-demo…
const [PORT, SSH_PORT, SMB_PORT, S3_PORT] = process.env.E2E_PORTS.split(' ').map(Number);
const DEMO = `${NAME}-demo`;
const PROJECT = `${DIR}/stacks/demo`;
const BASE = `http://127.0.0.1:${PORT}`;

// Compose reports its progress on stderr; anything else there belongs to a failure.
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', args.includes('compose') ? 'pipe' : 'inherit'] }).trim();
const VPS = `${NAME}-vps`;
const ON_VPS = GROUP.startsWith('vps');
/** Docker on the host that the demo project runs on. */
const demoDocker = (...args) => (ON_VPS ? docker('exec', VPS, 'docker', ...args) : docker(...args));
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
    // A new connection each time: while docker() blocks this process, it does not notice that Composure
    // has closed one that was idle, and would use it for the next request.
    headers: { cookie, connection: 'close', ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  }).catch((err) => {
    throw new Error(`${method} ${path}: ${err.message} (${err.cause?.code}: ${err.cause?.message})`); // "fetch failed" alone does not help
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

const ready = () => until('Composure is ready', () => api('GET', '/healthz').then(() => true, () => false));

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

const withData = (db, project) => ['run', '--rm', '--cap-add', 'SETFCAP', '-v', `${db}:/db`, '-v', `${project}:/project`, 'composure-e2e-servers', 'sh', '-euc'];
const inProject = (script) => demoDocker(...withData(`${DEMO}_db`, PROJECT), script);

/** Everything a restore must bring back: names, types, modes, owners, times, links, attributes and content. */
const FINGERPRINT = `
  for d in /db /project; do cd $d
    find . -path ./media -prune -o -printf '%P|%y|%m|%U:%G|%s|%T@|%l|%n\\n' | LC_ALL=C sort | sed -E '/\\|d\\|/s/\\|[0-9]+\\|([0-9.]+)\\|\\|[0-9]+$/|\\1/'
    find . -path ./media -prune -o -type f -exec sha256sum {} + | LC_ALL=C sort
    getfattr -h -P -R -d -m - . || true; getfacl -P -R -n . | grep user:1234 || true
  done`;
const fingerprint = () => inProject(FINGERPRINT);

const ATTRIBUTES = `setfattr -n user.note -v hello /db/caps; setfattr -n security.capability -v 0sAQAAAgAEAAAAAAAAAAAAAAAAAAA= /db/caps
    setfacl -m u:1234:r /db/changes`;

function createProject() {
  const folder = ON_VPS ? `${DIR}/vps/demo` : PROJECT;
  mkdirSync(folder, { recursive: true });
  writeFileSync(`${folder}/compose.yaml`, COMPOSE);
  writeFileSync(`${folder}/.env`, 'PASSWORD=secret\n', { mode: 0o600 });
  demoDocker('compose', '-p', DEMO, '--project-directory', PROJECT, 'up', '-d', '--wait', '--quiet-pull');
  inProject(`
    mkdir -p /db/base/1 "/project/config/with space" /project/media /project/node_modules/x
    head -c 3000000 /dev/urandom > /db/base/1/table; chown 999:999 /db /db/base /db/base/1 /db/base/1/table; chmod 700 /db; chmod 600 /db/base/1/table
    echo one > /db/changes; ln /db/changes /db/hardlink; ln -s base/1/table /db/link; ln -s /nowhere /db/dangling
    touch "/db/$(printf 'latin1-\\351')" "/db/unicode-é" "/db/- dash" "/db/line
break"
    truncate -s 50M /db/sparse; mkfifo /db/fifo; touch -d '2001-02-03 04:05:06' /db/old
    cp /bin/busybox /db/caps; ${ATTRIBUTES}
    echo config > "/project/config/with space/file"; echo big > /project/media/film; echo big > /project/disk.iso; echo dep > /project/node_modules/x/y`);
}

const change = () => inProject(`
  echo two > /db/changes; rm /db/link /db/caps; echo new > /db/new-file; chmod 777 /db; chown 0:0 /db/base/1/table
  echo changed > "/project/config/with space/file"; echo extra > /project/extra; echo more > /project/media/film2`);

const startedAt = () => demoDocker('inspect', '-f', '{{.State.Running}} {{.State.StartedAt}}', `${DEMO}-db-1`, `${DEMO}-web-1`);
const allRunning = () => assert.match(startedAt(), /^true .*\ntrue /);

const job = (name, destinationId, extra = {}) => ({
  name, destinationId, project: DEMO, path: PROJECT, volumeMode: 'project', excludes: ['media', 'node_modules', '*.iso'],
  containers: 'stop', format: 'archive', keep: 2, schedule: '', ...extra,
});

// ---------- Downloads ----------

let downloads = 0;

/** Starts a download, and resolves to its ID once the file is ready. */
async function prepareDownload(backup, body) {
  const { id } = await api('POST', `/api/backups/${backup.id}/download`, body);
  const { error } = await until('the download is ready', async () => {
    const now = await api('GET', `/api/downloads/${id}`);
    return now.state !== 'preparing' && now;
  }, 120);
  assert.equal(error, null);
  return id;
}

const fetchFile = (id, options) => fetch(`${BASE}/api/downloads/${id}/file`, { headers: { cookie, connection: 'close' }, ...options });

/** Downloads a backup like a browser, and unpacks it as root. Returns the folder of the backup in it. */
async function download(backup, body) {
  const id = await prepareDownload(backup, body);
  const target = `${DIR}/download-${(downloads += 1)}`;
  mkdirSync(target);
  const res = await fetchFile(id);
  assert.match(res.headers.get('content-disposition'), /^attachment; filename="[a-z0-9-]+-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ\.tar"$/);
  await pipeline(res.body, createWriteStream(`${target}.tar`));
  if (backup.format === 'archive') assert.equal(statSync(`${target}.tar`).size, Number(res.headers.get('content-length')));
  await until('the download is done', async () => (await api('GET', `/api/downloads/${id}`)).state === 'done');
  sudo('tar', '-xpf', `${target}.tar`, '-C', target, '--numeric-owner', '--acls', '--xattrs', '--xattrs-include=*');
  sudo('rm', `${target}.tar`);
  return `${target}/${backup.dir}`;
}

/** The same as fingerprint(), but of a downloaded backup. */
function fingerprintOf(folder, { format }) {
  let [db, project] = [`${folder}/volumes/${DEMO}_db`, `${folder}/project`];
  if (format === 'archive') {
    for (const path of [db, project]) sudo('sh', '-euc', `mkdir "${path}"; tar -xzpf "${path}.tar.gz" -C "${path}" --numeric-owner --acls --xattrs --xattrs-include='*'`);
  }
  return docker(...withData(db, project), FINGERPRINT);
}

/** Excluded files, and the folders they are in, are only in the project. */
const withoutExcluded = (text) => text.split('\n').filter((line) => !/node_modules|disk\.iso/.test(line)).join('\n');

// ---------- Tests ----------

async function backupAndRestore(label, destination, format, sourceId = null) {
  await check(`${label}, ${format}: back up, change everything, restore`, async () => {
    const created = await api('POST', '/api/jobs', job(`${label} ${format}`, destination.id, { format, sourceId }));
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
    assert.equal(fingerprintOf(await download(oldest), oldest), withoutExcluded(before));
    const restored = await succeed((await api('POST', `/api/backups/${oldest.id}/restore`, { sourceId, files: oldest.parts.map((p) => p.file) })).run);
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

const add = async (body, role = 'destination') => {
  const destination = await api('POST', `/api/${role}s`, body);
  const answer = JSON.stringify(destination);
  const secret = body.password ?? body.secretKey;
  assert.ok(!answer.includes('PRIVATE KEY') && !(secret && answer.includes(JSON.stringify(secret))), 'credentials must not be sent back');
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

/**
 * Picks folders at a destination as the web UI does, and stores two projects in different ones.
 * `sh` runs a script in the destination's folder, on the server.
 */
async function chooseFolders(label, destination, sh) {
  const browse = (folder) => api('GET', `/api/destinations/${destination.id}/folders?folder=${encodeURIComponent(folder)}`);
  const nested = "Docker Backups/Büro & Co (it's $5; {a,b} ~ #1)";
  await check(`${label}: browse the folders`, async () => {
    sh(`mkdir -p "Docker Backups/Büro & Co (it's \\$5; {a,b} ~ #1)/old" 'Docker Backups/app 10' 'Docker Backups/app 9' '#recycle/x' .hidden locked; touch 'Docker Backups/file'; ln -s 'Docker Backups' link`);
    const top = await browse('');
    assert.ok(top.folders.includes('Docker Backups'));
    // An SMB server follows symlinks itself. Elsewhere they are not shown.
    assert.ok(!top.folders.some((name) => (destination.type === 'smb' ? /recycle|hidden/ : /recycle|hidden|link/).test(name)), top.folders.join());
    assert.deepEqual(await browse('Docker Backups'), { folder: 'Docker Backups', folders: ['app 9', 'app 10', nested.split('/')[1]], backups: 0 });
    assert.deepEqual(await browse(nested), { folder: nested, folders: ['old'], backups: 0 });
    assert.equal((await browse('Docker Backups/new/one')).folder, 'Docker Backups', 'the closest one that exists');
    assert.equal((await browse('Docker Backups/file')).folder, 'Docker Backups');
  });

  await check(`${label}: two backups in folders of their own, found again by a search`, async () => {
    const rights = () => sh(`stat -c '%a %U %Y %n' 'Docker Backups/app 9' locked; find 'Docker Backups' -maxdepth 1 -printf '%m %u %f\n' | sort`);
    const before = rights();
    const folders = [nested, 'Docker Backups/app 9/new/deep'];
    const ids = [];
    for (const [i, folder] of folders.entries()) {
      const { id } = await api('POST', '/api/jobs', job(`${label} folder ${i}`, destination.id, { folder, containers: 'keep', keep: 1 }));
      ids.push(id);
      await succeed((await api('POST', `/api/jobs/${id}/run`)).run);
    }
    assert.equal(rights().replace(/ \d{10} /, ' '), before.replace(/ \d{10} /, ' '), 'existing folders keep their owner and rights');
    assert.equal((await browse(nested)).backups, 1);
    assert.deepEqual((await browse(nested)).folders, ['old']);

    const lists = () => Promise.all(ids.map((id) => api('GET', `/api/backups?job=${id}`)));
    const listed = await lists();
    assert.deepEqual(listed.map(([b]) => b.folder), folders);
    const { found, added, removed } = await api('POST', `/api/destinations/${destination.id}/scan`);
    assert.deepEqual({ added, removed }, { added: 0, removed: 0 }, `${found} found`);

    // Move one job. Its old backup stays where it is and can be restored; the new place has its own.
    const [first] = listed[0];
    await api('PUT', `/api/jobs/${ids[0]}`, job(`${label} folder 0`, destination.id, { folder: 'Docker Backups/moved', containers: 'keep', keep: 1 }));
    await sleep(1100);
    await succeed((await api('POST', `/api/jobs/${ids[0]}/run`)).run);
    const [moved] = await lists();
    assert.deepEqual(moved.map((b) => b.folder).sort(), [nested, 'Docker Backups/moved'].sort());
    const restored = await finish((await api('POST', `/api/backups/${first.id}/restore`, { files: ['project.tar.gz'], path: `${DIR}/stacks/copy` })).run);
    assert.equal(restored.status, 'success', restored.text);
    assert.equal(sudo('cat', `${DIR}/stacks/copy/.env`), 'PASSWORD=secret');
    for (const b of moved) await api('DELETE', `/api/backups/${b.id}`);
    assert.equal(sh(`find 'Docker Backups' -name '20*' | grep -vc 'app 9' || true`), '0');
    for (const id of ids) await api('DELETE', `/api/jobs/${id}`);
  });
}

/**
 * Backs up to a server and restores from there, while every connection is reset after `limit` MB. SSH
 * has only one, so it says that it was lost. With S3, sending a part twice is nothing special.
 */
async function overFlakyConnection(format, place = { type: 'ssh', host: '127.0.0.1', user: 'root', folder: '/srv/flaky', auth: 'password', password: 'root-pass' }, { server = SSH_PORT, limit = 55, more } = {}) {
  const port = SSH_PORT + 200;
  const proxy = spawn('node', [`${import.meta.dirname}/flaky-proxy.js`, port, server, limit, 30], { stdio: ['ignore', 'pipe', 'inherit'] });
  let resets = 0;
  proxy.stdout.setEncoding('utf8').on('data', (text) => (resets += text.match(/^reset/gm)?.length ?? 0));
  try {
    const destination = await add({ ...place, name: 'Flaky', ...(place.type === 's3' ? { endpoint: `http://127.0.0.1:${port}` } : { port }) });
    await until('the proxy is ready', async () => (await api('POST', `/api/destinations/${destination.id}/test`)).ok);
    // The project's file with 50 MB of holes must fit between two resets: nothing of it is kept.
    inProject('head -c 190000000 /dev/urandom > /db/huge');
    /** Ends well although the connection was lost at least three times, and shows how far it got. */
    const survive = async (path, body) => {
      const before = resets;
      const { run: id } = await api('POST', path, body);
      const progress = new Set();
      const run = await until('the run has ended', async () => {
        const now = await api('GET', `/api/runs/${id}`);
        if (now.progress) progress.add(now.progress.done);
        return now.finishedAt && now;
      }, 150);
      const text = run.log.map((l) => l.message).join('\n');
      assert.equal(run.status, place.type === 's3' ? 'success' : 'warning', `${run.error}\n${text}`);
      if (place.type !== 's3') assert.match(text, /The connection was lost: .*Connection reset by peer\. Continuing in \d+ seconds/);
      assert.ok(resets - before >= 3, `${resets - before} resets`);
      assert.ok([...progress].some((done) => done > 60e6 && done < 189e6), `progress: ${[...progress]}`);
    };
    const { id } = await api('POST', '/api/jobs', job(`Flaky ${format}`, destination.id, { format }));
    const before = fingerprint();
    await check(`a connection that keeps breaking, ${format}: back up`, () => survive(`/api/jobs/${id}/run`));
    await check(`a connection that keeps breaking, ${format}: restore`, async () => {
      change();
      inProject('rm /db/huge');
      const [backup] = await api('GET', `/api/backups?job=${id}`);
      await survive(`/api/backups/${backup.id}/restore`, { files: backup.parts.map((p) => p.file) });
      assert.equal(fingerprint(), before);
      allRunning();
    });
    await check(`a connection that keeps breaking, ${format}: download`, async () => {
      const [backup] = await api('GET', `/api/backups?job=${id}`);
      const count = resets;
      assert.equal(fingerprintOf(await download(backup), backup), withoutExcluded(before));
      assert.ok(resets - count >= 3, `${resets - count} resets`);
    });
    await more?.(id);
  } finally {
    proxy.kill();
  }
}

const connectNfs = async (more = {}) => {
  const nfs = await add({ type: 'nfs', name: 'NFS', host: '127.0.0.1', share: `${DIR}/nfs`, folder: 'composure/backups', ...more });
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
    const sh = (script) => sudo('sh', '-euc', `cd ${DIR}/nfs/composure/backups; ${script}`);
    await chooseFolders('NFS', nfs, sh);
    await check('NFS: a symlink out of the share is refused before any container stops', async () => {
      sh('ln -s /tmp outside');
      const { id } = await api('POST', '/api/jobs', job('Symlink', nfs.id, { folder: 'outside' }));
      const before = startedAt();
      const run = await finish((await api('POST', `/api/jobs/${id}/run`)).run);
      assert.match(run.error, /symbolic link that leads out of the mounted folder/);
      assert.equal(startedAt(), before);
      await api('DELETE', `/api/jobs/${id}`);
    });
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
    await chooseFolders('SMB', smb, (script) => docker('exec', '-u', 'backup', `${NAME}-servers`, 'sh', '-euc', `cd /srv/smb/docker; ${script}`));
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
    const sh = (script) => docker('exec', '-u', 'backup', `${NAME}-servers`, 'sh', '-euc', `cd '/home/backup/my backups'; ${script}`);
    await chooseFolders('SSH', ssh, sh);
    await check('SSH: a symlinked folder is used and not replaced, and an unreadable one does not end the search', async () => {
      sh('mkdir -p real/below; ln -s real symlink; mkdir forbidden; chmod 0 forbidden');
      const { id } = await api('POST', '/api/jobs', job('Symlink', ssh.id, { folder: 'symlink/below/app', containers: 'keep' }));
      await succeed((await api('POST', `/api/jobs/${id}/run`)).run);
      assert.equal(sh('readlink symlink; ls real/below'), 'real\napp');
      const { added, removed } = await api('POST', `/api/destinations/${ssh.id}/scan`);
      assert.deepEqual({ added, removed }, { added: 0, removed: 0 }, 'found once, where it is known to be');
      await assert.rejects(api('GET', `/api/destinations/${ssh.id}/folders?folder=forbidden`), /no permission to read the folder "forbidden"/);
      const [{ id: backup }] = await api('GET', `/api/backups?job=${id}`);
      await api('DELETE', `/api/backups/${backup}`);
      await api('DELETE', `/api/jobs/${id}`);
      sh('chmod 700 forbidden; rm -r real symlink forbidden');
    });
    await backupAndRestore('SSH', ssh, 'archive');
    await check('a changed host key is refused', async () => {
      docker('exec', `${NAME}-servers`, 'sh', '-c', 'rm /etc/ssh/ssh_host_*; ssh-keygen -A; kill -HUP $(cat /run/sshd.pid)');
      await until('sshd is back', async () => /host key is not the one that was saved/.test((await api('POST', `/api/destinations/${ssh.id}/test`)).error));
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
      const strip = (text) => withoutExcluded(text).split('\n').filter((line) => !/^media|^\|d\|/.test(line)).join('\n');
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

  'ssh-flaky': () => overFlakyConnection('archive'),
  'ssh-flaky-files': () => overFlakyConnection('files'),

  async s3() {
    const login = { type: 's3', endpoint: `http://127.0.0.1:${S3_PORT}`, bucket: 'backups', folder: 'my docker', accessKey: 'admin', secretKey: 'pass/+= word' };
    docker('run', '-d', '--name', `${NAME}-s3`, '-p', `127.0.0.1:${S3_PORT}:9000`, '-e', `MINIO_ROOT_USER=${login.accessKey}`, '-e', `MINIO_ROOT_PASSWORD=${login.secretKey}`,
      '-e', 'MINIO_SITE_REGION=eu-test-1', 'composure-e2e-s3', 'minio', 'server', '/data');
    await until('MinIO is ready', () => fetch(`${login.endpoint}/minio/health/live`).then((r) => r.ok, () => false));
    const mc = (...args) => docker('exec', `${NAME}-s3`, 'mcli', '--quiet', ...args);
    const objects = (folder = '') => mc('find', `m/backups/${folder}`).split('\n').filter(Boolean).map((path) => path.replace('m/backups/', ''));
    const browse = (folder) => api('GET', `/api/destinations/${s3.id}/folders?folder=${encodeURIComponent(folder)}`);
    const nested = "Büro & Co (it's $5; {a,b} ~ #1) 100%/a+b";
    let s3;

    await check('S3: connect, and find out the region', async () => {
      mc('alias', 'set', 'm', 'http://127.0.0.1:9000', login.accessKey, login.secretKey);
      s3 = await add({ ...login, name: 'S3' });
      const problem = async () => (await api('POST', `/api/destinations/${s3.id}/test`)).error;
      assert.match(await problem(), /The bucket "backups" does not exist/);
      mc('mb', 'm/backups');
      await test(s3);
      await api('PUT', `/api/destinations/${s3.id}`, { ...login, name: 'S3', secretKey: 'wrong' });
      assert.match(await problem(), /The secret key does not belong to the access key/);
      await api('PUT', `/api/destinations/${s3.id}`, { ...login, name: 'S3' });
      await test(s3);
      assert.deepEqual(objects(), [], 'the test leaves nothing behind');
      await assert.rejects(api('POST', '/api/jobs', job('S3 files', s3.id, { format: 'files' })), /archive format/);
    });

    await check('S3: an unreachable bucket does not stop any container', async () => {
      const before = startedAt();
      const { id } = await api('POST', '/api/jobs', job('Unreachable', (await add({ ...login, name: 'Gone', endpoint: 'http://127.0.0.1:9' })).id));
      const run = await finish((await api('POST', `/api/jobs/${id}/run`)).run);
      assert.match(run.error, /Nothing answers at 127\.0\.0\.1:9/);
      assert.equal(startedAt(), before);
    });

    await check('S3: folders of the bucket, next to other objects', async () => {
      docker('exec', `${NAME}-s3`, 'sh', '-euc', `echo photo > /tmp/x; for f in "$@"; do mcli --quiet cp /tmp/x "m/backups/$f"; done`, 'sh',
        `my docker/${nested}/old/x`, 'my docker/app 10/x', 'my docker/app 9/x', 'my docker/#recycle/x', 'my docker/file', 'photos/x');
      assert.deepEqual(await browse(''), { folder: '', folders: ['app 9', 'app 10', nested.split('/')[0]], backups: 0 });
      assert.deepEqual(await browse(nested), { folder: nested, folders: ['old'], backups: 0 });
      assert.equal((await browse('app 9/new/one')).folder, 'app 9', 'the closest one that exists');
      const others = objects();
      const { id } = await api('POST', '/api/jobs', job('S3 folder', s3.id, { folder: nested, containers: 'keep' }));
      await succeed((await api('POST', `/api/jobs/${id}/run`)).run);
      assert.equal((await browse(nested)).backups, 1);

      const whole = await add({ ...login, name: 'Whole bucket', folder: '' });
      assert.deepEqual(await api('POST', `/api/destinations/${whole.id}/scan`), { found: 1, added: 1, removed: 0, locked: false });
      const [found] = await api('GET', `/api/backups?destination=${whole.id}`);
      assert.equal(found.folder, `my docker/${nested}`);
      const restored = await finish((await api('POST', `/api/backups/${found.id}/restore`, { files: ['project.tar.gz'], path: `${DIR}/stacks/copy` })).run);
      assert.equal(restored.status, 'success', restored.text);
      assert.equal(sudo('cat', `${DIR}/stacks/copy/.env`), 'PASSWORD=secret');
      const own = (await api('GET', `/api/backups?destination=${s3.id}`)).find((b) => b.folder === nested); // the same one
      await api('DELETE', `/api/backups/${own.id}`);
      assert.deepEqual(objects(), others, 'only the backup is deleted');
    });

    await backupAndRestore('S3', s3, 'archive');
    await check('S3: a missing archive is noticed before anything changes', async () => {
      const { id } = (await api('GET', '/api/state')).jobs.find((j) => j.name === 'S3 archive');
      const [latest] = await api('GET', `/api/backups?job=${id}`);
      const folder = `my docker/s3-archive/${latest.dir}`;
      assert.deepEqual(objects('my docker/s3-archive').sort(), [`${folder}/manifest.json`, `${folder}/project.tar.gz`, `${folder}/volumes/${DEMO}_db.tar.gz`]);
      mc('rm', `m/backups/${folder}/volumes/${DEMO}_db.tar.gz`);
      const before = fingerprint();
      const run = await finish((await api('POST', `/api/backups/${latest.id}/restore`, { files: latest.parts.map((p) => p.file) })).run);
      assert.match(run.error, /_db\.tar\.gz is missing from the backup\. Nothing was changed/);
      assert.equal(fingerprint(), before);
      allRunning();
    });
  },

  async 's3-flaky'() {
    const login = { type: 's3', bucket: 'backups', accessKey: `GK${'1a'.repeat(12)}`, secretKey: '2b'.repeat(32) };
    docker('run', '-d', '--name', `${NAME}-s3`, '-p', `127.0.0.1:${S3_PORT}:9000`, 'composure-e2e-s3', 'garage', 'server');
    const garage = (...args) => execFileSync('docker', ['exec', `${NAME}-s3`, 'garage', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const node = await until('Garage is ready', () => { try { return garage('node', 'id', '-q').split('@')[0]; } catch { return null; } });
    garage('layout', 'assign', '-z', 'here', '-c', '10G', node);
    garage('layout', 'apply', '--version', '1');
    garage('bucket', 'create', login.bucket);
    garage('key', 'import', '--yes', login.accessKey, login.secretKey);
    garage('bucket', 'allow', '--read', '--write', login.bucket, '--key', login.accessKey);

    await overFlakyConnection('archive', login, {
      server: S3_PORT, limit: 20, more: (id) => check('cancel during the upload: containers are running, and nothing incomplete stays in the bucket', async () => {
        inProject('head -c 400000000 /dev/urandom > /db/huge');
        const stored = () => garage('bucket', 'info', login.bucket).split('\n').filter((line) => /^(Size|Objects|Unfinished)/.test(line)).join('\n');
        const before = stored();
        const { run } = await api('POST', `/api/jobs/${id}/run`);
        await until('the upload has begun', async () => (await api('GET', `/api/runs/${run}`)).progress?.label === 'upload', 120);
        await until('the containers are running again', () => /^true .*\ntrue /.test(startedAt()));
        await until('there are parts in the bucket', () => /^Unfinished.* [1-9]/m.test(stored()));
        await api('POST', `/api/runs/${run}/cancel`);
        assert.equal((await finish(run)).status, 'cancelled');
        await until(`the bucket is as before: ${before}`, () => stored() === before, 20);
      }),
    });
  },

  async vps() {
    const host = docker('inspect', '-f', '{{.NetworkSettings.Networks.bridge.IPAddress}}', VPS);
    const login = { type: 'ssh', name: 'VPS', host, user: 'admin', auth: 'key' };
    let vps;
    let local;
    await check('VPS: log in with a key, and use Docker there with sudo', async () => {
      vps = await add(login, 'source');
      assert.match((await api('POST', `/api/sources/${vps.id}/test`)).error, /authorized_keys/);
      docker('exec', VPS, 'sh', '-c', `echo '${vps.config.publicKey}' > /home/admin/.ssh/authorized_keys; chown admin /home/admin/.ssh/authorized_keys`);
      const plain = await api('POST', `/api/sources/${vps.id}/test`);
      assert.ok(plain.ok, plain.error);
      assert.match(plain.docker.error, /"admin" may not use Docker there/);
      const refused = await finish((await api('POST', `/api/jobs/${(await api('POST', '/api/jobs', job('No sudo', (await add({ type: 'local', name: 'Tmp', path: DIR })).id, { sourceId: vps.id, containers: 'keep', volumeMode: 'selected', project: null }))).id}/run`)).run);
      assert.match(refused.error, /may not read ".*\.env" on "VPS".*sudo/);
      await api('PUT', `/api/sources/${vps.id}`, { ...login, sudo: 'yes' });
      const { docker: found } = await api('POST', `/api/sources/${vps.id}/test`);
      assert.ok(found.ok, found.error);
    });
    await check('VPS: find its projects and browse its folders', async () => {
      const { projects } = await api('GET', `/api/sources/${vps.id}/docker`);
      assert.deepEqual(projects.map((p) => [p.name, p.path, p.volumes]), [[DEMO, PROJECT, [`${DEMO}_db`]]]);
      const { folders } = await api('GET', `/api/sources/${vps.id}/folders?folder=${encodeURIComponent(`${DIR}/stacks`)}`);
      assert.deepEqual(folders, ['demo']);
      const here = await api('GET', `/api/docker/folders?folder=${encodeURIComponent(DIR)}`);
      assert.ok(here.folders.includes('nfs') && here.folders.includes('vps'), here.folders.join());
    });
    await check('a local folder as the destination: it must exist, and not be inside the data', async () => {
      const path = `${DIR}/local backups`;
      local = await add({ type: 'local', name: 'Disk', path });
      assert.match((await api('POST', `/api/destinations/${local.id}/test`)).error, /does not exist on the Docker host.*disk is mounted/);
      mkdirSync(path);
      assert.ok((await test(local)).free > 0);
      await assert.rejects(api('POST', '/api/jobs', job('Inside', local.id, { path: DIR, project: null, volumeMode: 'selected' })), /stored inside a folder/);
      await api('POST', '/api/jobs', job('Elsewhere', local.id, { sourceId: vps.id, path: DIR, project: null, volumeMode: 'selected' })); // the same path, but on the VPS
    });
    await backupAndRestore('VPS', local, 'archive', vps.id);

    await check('VPS: containers stop only after the first copy', async () => {
      const [latest] = (await api('GET', '/api/runs')).filter((r) => r.name === 'VPS archive' && r.kind === 'backup');
      const text = (await finish(latest.id)).text;
      const order = ['while the containers there keep running', 'Stopped', 'what has changed since', 'Packing'].map((part) => text.indexOf(part));
      assert.deepEqual(order, [...order].sort((a, b) => a - b), text);
      assert.ok(!order.includes(-1), text);
    });

    await check('VPS: restore a backup from there to this Docker host', async () => {
      const id = (await api('GET', '/api/state')).jobs.find((j) => j.name === 'VPS archive').id;
      const [latest] = await api('GET', `/api/backups?job=${id}`);
      assert.equal(latest.sourceId, vps.id);
      assert.equal(latest.source.name, 'VPS');
      const before = startedAt();
      const copy = `${DIR}/copy`;
      await succeed((await api('POST', `/api/backups/${latest.id}/restore`, { sourceId: null, files: latest.parts.map((p) => p.file), path: copy })).run);
      assert.equal(startedAt(), before, 'nothing happened on the VPS');
      const sums = "cd /db && find . -type f -exec sha256sum {} + | sort; cd /project && find . -path ./media -prune -o -path ./node_modules -prune -o -name '*.iso' -o -type f -exec sha256sum {} + | sort";
      const here = docker('run', '--rm', '-v', `${DEMO}_db:/db`, '-v', `${copy}:/project`, 'composure-e2e-servers', 'sh', '-euc', sums);
      assert.equal(here, inProject(sums));
    });

    await check('VPS: the connection is lost while containers are stopped: they start as soon as it is back', async () => {
      demoDocker('run', '-d', '--name', 'stubborn', '--stop-timeout', '5', '-v', `${DEMO}_db:/data`, 'alpine:3.23', 'sh', '-c', 'trap "" TERM; while :; do sleep 1; done');
      const id = (await api('GET', '/api/state')).jobs.find((j) => j.name === 'VPS archive').id;
      const { run } = await api('POST', `/api/jobs/${id}/run`);
      const states = () => demoDocker('ps', '-a', '--format', '{{.State}}').split('\n');
      await until('a container is stopped', async () => states().includes('exited'));
      docker('exec', VPS, 'sh', '-c', 'pkill -9 sshd || true');
      await until('Composure notices', async () => (await api('GET', `/api/runs/${run}`)).log.some((l) => /still stopped: .*keeps trying/.test(l.message)));
      assert.equal((await api('GET', `/api/runs/${run}`)).status, 'running');
      docker('exec', VPS, '/usr/sbin/sshd');
      const ended = await finish(run);
      assert.equal(ended.status, 'failed');
      assert.doesNotMatch(ended.error, /Could not start/);
      assert.deepEqual([...new Set(states())], ['running']);
      demoDocker('rm', '-f', 'stubborn');
    });
  },

  async 'vps-files'() {
    const host = docker('inspect', '-f', '{{.NetworkSettings.Networks.bridge.IPAddress}}', VPS);
    const vps = await add({ type: 'ssh', name: 'VPS', host, user: 'root', auth: 'password', password: 'root-pass' }, 'source');
    const { docker: found, error } = await api('POST', `/api/sources/${vps.id}/test`);
    assert.ok(found?.ok, error ?? found.error);
    mkdirSync(`${DIR}/local`);
    const local = await add({ type: 'local', name: 'Disk', path: `${DIR}/local` });
    await backupAndRestore('VPS', local, 'files', vps.id);
    // Files from the last hour are always copied again, see distrustRecent().
    inProject("touch -d '2020-01-01 00:00:00' /db/base/1/table");
    await check('VPS: changes between the two copies get into the backup, and not into the previous one', async () => {
      const { id } = (await api('GET', '/api/state')).jobs.find((j) => j.name === 'VPS files');
      const now = Math.floor(Date.now() / 1000);
      // Containers write when they are asked to stop. Same size and time: only the content tells.
      demoDocker('run', '-d', '--name', 'late', '-v', `${DEMO}_db:/data`, 'alpine:3.23', 'sh', '-c',
        `trap 'echo two > /data/late; touch -d @${now} /data/late; chown 7:7 /data/old; exit' TERM; echo one > /data/late; touch -d @${now} /data/late; while :; do sleep 0.1; done`);
      await until('the container has written', async () => inProject('cat /db/late || true') === 'one');
      await sleep(1100);
      await succeed((await api('POST', `/api/jobs/${id}/run`)).run);
      demoDocker('rm', '-f', 'late');
      const [latest, previous] = (await api('GET', `/api/backups?job=${id}`)).map((b) => `${DIR}/local/vps-files/${b.dir}`);
      assert.equal(sudo('cat', `${latest}/volumes/${DEMO}_db/late`), 'two');
      assert.equal(sudo('stat', '-c', '%u', `${latest}/volumes/${DEMO}_db/old`), '7');
      assert.equal(sudo('stat', '-c', '%u', `${previous}/volumes/${DEMO}_db/old`), '0');
      assert.deepEqual(sudo('ls', latest).split('\n'), ['manifest.json', 'project', 'volumes']);
      inProject('rm /db/late; chown 0:0 /db/old');
    });
    await sharesUnchangedFiles('VPS files', (...args) => sudo('find', `${DIR}/local/vps-files`, ...args));
    await backupAndRestore('VPS to SSH', await connectSsh(), 'files', vps.id);
  },

  async encrypted() {
    const encryptionPassword = 'correct hörse "$battery';
    const nfs = await connectNfs({ encrypted: 'yes', encryptionPassword });
    await backupAndRestore('Encrypted', nfs, 'archive');
    await check('encrypted: nothing is readable, except with the age tool and the password', async () => {
      const folder = `${DIR}/nfs/composure/backups/encrypted-archive`;
      const [dir] = sudo('ls', '-r', folder).split('\n');
      const files = sudo('find', `${folder}/${dir}`, '-type', 'f', '-printf', '%P\n').split('\n').sort();
      assert.deepEqual(files, ['manifest.json', 'project.tar.gz.age', `volumes/${DEMO}_db.tar.gz.age`]);
      assert.ok(!sudo('cat', `${folder}/${dir}/manifest.json`).includes('battery'));
      for (const file of files.slice(1)) assert.equal(sudo('head', '-n1', `${folder}/${dir}/${file}`), 'age-encryption.org/v1');
      mkdirSync(`${DIR}/by-hand`);
      const command = 'age -d /backup/project.tar.gz.age | tar -xzpf - -C /out';
      docker('run', '--rm', '-e', `PASSWORD=${encryptionPassword}`, '-v', `${folder}/${dir}:/backup:ro`, '-v', `${DIR}/by-hand:/out`, 'composure-e2e-servers',
        'expect', '-c', `spawn sh -c "${command}"; expect "passphrase:"; send -- "$env(PASSWORD)\r"; expect eof; exit [lindex [wait] 3]`);
      assert.equal(sudo('cat', `${DIR}/by-hand/.env`), 'PASSWORD=secret');
    });

    const login = { type: 'ssh', host: '127.0.0.1', port: SSH_PORT, user: 'root', folder: '/srv/ssh', auth: 'password', password: 'root-pass' };
    await check('encrypted, over SSH: a new installation needs the password that was used', async () => {
      const ssh = await add({ ...login, name: 'SSH', encrypted: 'yes', encryptionPassword });
      const { id } = await api('POST', '/api/jobs', job('Encrypted SSH', ssh.id));
      const before = fingerprint();
      await succeed((await api('POST', `/api/jobs/${id}/run`)).run);

      const other = await add({ ...login, name: 'New installation' });
      const scan = () => api('POST', `/api/destinations/${other.id}/scan`);
      assert.deepEqual(await scan(), { found: 1, added: 1, removed: 0, locked: true });
      const [backup] = await api('GET', `/api/backups?destination=${other.id}`);
      assert.equal(backup.encrypted, true);
      const restore = (password) => api('POST', `/api/backups/${backup.id}/restore`, { files: backup.parts.map((p) => p.file), password });
      change();
      const [changed, running] = [fingerprint(), startedAt()];
      await assert.rejects(restore(), /password is not saved here/);
      await api('PUT', `/api/destinations/${other.id}`, { ...login, name: other.name, encrypted: 'yes', encryptionPassword: 'for its new backups' });
      await assert.rejects(restore(), /password is not saved here/);
      await assert.rejects(restore('not the right one'), /not the password of this backup/);
      assert.deepEqual([fingerprint(), startedAt()], [changed, running]);
      await assert.rejects(download(backup), /password is not saved here/);
      await assert.rejects(download(backup, { password: 'not the right one' }), /not the password of this backup/);

      await succeed((await restore(encryptionPassword)).run);
      assert.equal(fingerprint(), before);
      allRunning();
      assert.equal((await scan()).locked, false, 'the password is remembered');
      change();
      await succeed((await restore()).run);
      assert.equal(fingerprint(), before);
    });

    await check('own password: only the backups of this job have it, also after the job is gone', async () => {
      mkdirSync(`${DIR}/local`);
      const place = await add({ type: 'local', name: 'Local', path: `${DIR}/local` });
      const own = 'only for this backup';
      const { id } = await api('POST', '/api/jobs', { ...job('Own password', place.id), encryption: 'own', encryptionPassword: own });
      const { id: open } = await api('POST', '/api/jobs', job('Without password', place.id));
      const before = fingerprint();
      await Promise.all([id, open].map(async (one) => succeed((await api('POST', `/api/jobs/${one}/run`)).run)));
      const files = (folder) => sudo('find', `${DIR}/local/${folder}`, '-name', 'project*', '-printf', '%f\n');
      assert.deepEqual([files('own-password'), files('without-password')], ['project.tar.gz.age', 'project.tar.gz']);
      const [backup] = await api('GET', `/api/backups?job=${id}`);
      await api('DELETE', `/api/jobs/${id}`);
      change();
      await succeed((await api('POST', `/api/backups/${backup.id}/restore`, { files: backup.parts.map((p) => p.file) })).run);
      assert.equal(fingerprint(), before);

      // What was downloaded is a backup again wherever it is unpacked, now without a password.
      const folder = await download(backup);
      mkdirSync(`${DIR}/unpacked`);
      sudo('cp', '-a', folder, `${DIR}/unpacked`);
      const other = await add({ type: 'local', name: 'Unpacked', path: `${DIR}/unpacked` });
      assert.deepEqual(await api('POST', `/api/destinations/${other.id}/scan`), { found: 1, added: 1, removed: 0, locked: false });
      const [found] = await api('GET', `/api/backups?destination=${other.id}`);
      assert.deepEqual([found.encrypted, found.parts.map((p) => p.file)], [false, ['project.tar.gz', `volumes/${DEMO}_db.tar.gz`]]);
      change();
      await succeed((await api('POST', `/api/backups/${found.id}/restore`, { files: found.parts.map((p) => p.file) })).run);
      assert.equal(fingerprint(), before);
    });
  },

  async notifications() {
    const received = [];
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      received.push(JSON.parse(body));
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
    const host = docker('network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}');
    try {
      await check('notifications: a test arrives', async () => {
        const { id } = await api('POST', '/api/channels', { type: 'webhook', name: 'Hook', events: 'problems', url: `http://${host}:${server.address().port}/` });
        assert.deepEqual(await api('POST', `/api/channels/${id}/test`), { ok: true, error: null });
        assert.equal(received.pop().status, 'test');
      });
      await check('a volume that disappears causes a warning, and its last backup is kept', async () => {
        const nfs = await connectNfs();
        const { id } = await api('POST', '/api/jobs', job('Volumes', nfs.id, { keep: 1 }));
        const backUp = async () => {
          await sleep(1100);
          return finish((await api('POST', `/api/jobs/${id}/run`)).run);
        };
        const before = fingerprint();
        assert.equal((await backUp()).status, 'success');
        assert.equal(received.length, 0);
        const [complete] = await api('GET', `/api/backups?job=${id}`);
        docker('compose', '-p', DEMO, '--project-directory', PROJECT, 'down', '-v');
        for (const count of [2, 2]) {
          const run = await backUp();
          assert.equal(run.status, 'warning', run.text);
          assert.match(run.text, new RegExp(`"${DEMO}_db" is missing from this backup: it does not exist any more`));
          const kept = await api('GET', `/api/backups?job=${id}`);
          assert.deepEqual([kept.length, kept.at(-1).id], [count, complete.id]);
          await until('the notification has arrived', () => received.length);
          const { title, message, status } = received.pop();
          assert.deepEqual([title, status], ['Backup completed with warnings: Volumes', 'warning']);
          assert.match(message, new RegExp(`${DEMO}_db`));
        }
        await succeed((await api('POST', `/api/backups/${complete.id}/restore`, { files: complete.parts.map((p) => p.file) })).run);
        docker('compose', '-p', DEMO, '--project-directory', PROJECT, 'up', '-d', '--wait');
        assert.equal(fingerprint(), before);
        assert.equal((await backUp()).status, 'success');
        assert.equal((await api('GET', `/api/backups?job=${id}`)).length, 1);
      });
      await check('a failed backup is reported with its reason', async () => {
        const bad = await add({ type: 'nfs', name: 'Wrong export', host: '127.0.0.1', share: '/does/not/exist', folder: '' });
        const { id } = await api('POST', '/api/jobs', job('Unreachable', bad.id));
        await finish((await api('POST', `/api/jobs/${id}/run`)).run);
        await until('the notification has arrived', () => received.length);
        const { title, message } = received.pop();
        assert.equal(title, 'Backup failed: Unreachable');
        assert.match(message, /Cannot mount the NFS share/);
      });
    } finally {
      server.close();
      server.closeAllConnections();
    }
  },

  async shares() {
    const sums = () => inProject('cd /project && find . -type f -exec sha256sum {} + | sort');
    const folders = { project: null, volumeMode: 'selected', containers: 'keep', excludes: ['media'] };
    mkdirSync(`${DIR}/local`);
    const local = await add({ type: 'local', name: 'Disk', path: `${DIR}/local` });
    sudo('exportfs', '-o', 'rw,no_root_squash,no_subtree_check,insecure,fsid=4790', `127.0.0.1:${DIR}/stacks`);
    const nfs = await add({ type: 'nfs', name: 'NFS source', host: '127.0.0.1', share: `${DIR}/stacks` }, 'source');
    const smb = await add({ type: 'smb', name: 'SMB source', host: '127.0.0.1', share: 'backups', user: 'backup', password: 'smb,pass word', options: `port=${SMB_PORT}` }, 'source');
    const shareProject = () => docker('exec', '-u', 'backup', `${NAME}-servers`, 'sh', '-euc', 'cd /srv/smb/stacks/app; find . -type f -exec sha256sum {} + | sort');
    try {
      await check('shares as sources: only folders, browsed from the top of the share', async () => {
        docker('exec', '-u', 'backup', `${NAME}-servers`, 'sh', '-euc', 'mkdir -p "/srv/smb/stacks/app/some data"; cd /srv/smb/stacks/app; echo services > compose.yaml; echo 1 > "some data/fi le"; head -c 300000 /dev/urandom > big');
        for (const source of [nfs, smb]) {
          const { ok, error } = await api('POST', `/api/sources/${source.id}/test`);
          assert.ok(ok, error);
        }
        assert.deepEqual((await api('GET', `/api/sources/${nfs.id}/folders`)).folders, ['demo']);
        assert.deepEqual((await api('GET', `/api/sources/${smb.id}/folders?folder=stacks/app`)).folders, ['some data']);
        await assert.rejects(api('POST', '/api/jobs', job('Volumes', local.id, { sourceId: nfs.id, path: 'demo' })), /is a share, so there is no Docker/);
        const missing = await api('POST', '/api/jobs', job('Missing', local.id, { ...folders, sourceId: nfs.id, path: 'nope' }));
        assert.match((await finish((await api('POST', `/api/jobs/${missing.id}/run`)).run)).error, /"\/nope" does not exist on "NFS source"/);
      });
      for (const [source, path, format, read] of [[nfs, 'demo', 'archive', sums], [nfs, 'demo', 'files', sums], [smb, 'stacks/app', 'archive', shareProject], [smb, '/stacks/app/', 'files', shareProject]]) {
        await check(`${source.name}, ${format}: back up, change, restore`, async () => {
          const { id, path: saved } = await api('POST', '/api/jobs', job(`${source.name} ${format}`, local.id, { ...folders, sourceId: source.id, path, format }));
          assert.equal(saved, `/${path.replaceAll(/^\/|\/$/g, '')}`);
          const before = read();
          const run = await finish((await api('POST', `/api/jobs/${id}/run`)).run);
          assert.ok(['success', 'warning'].includes(run.status), run.text);
          if (source === nfs) inProject('echo x > /project/.env; rm /project/compose.yaml; echo y > /project/new');
          else docker('exec', '-u', 'backup', `${NAME}-servers`, 'sh', '-euc', 'cd /srv/smb/stacks/app; echo x > compose.yaml; rm big; echo y > new');
          assert.notEqual(read(), before);
          const [backup] = await api('GET', `/api/backups?job=${id}`);
          const restored = await finish((await api('POST', `/api/backups/${backup.id}/restore`, { sourceId: source.id, files: ['project' + (format === 'archive' ? '.tar.gz' : '')] })).run);
          assert.equal(restored.status, 'success', `${restored.error}\n${restored.text}`);
          assert.equal(read(), before);
        });
      }
    } finally {
      sudo('exportfs', '-u', `127.0.0.1:${DIR}/stacks`);
    }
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
    });

    const instance = docker('exec', NAME, 'node', '-e', `console.log(new (require('node:sqlite').DatabaseSync)('/data/composure.db').prepare("SELECT value FROM settings WHERE key = 'instance'").get().value)`);
    const workers = () => docker('ps', '-aq', '--filter', `label=composure.worker=${instance}`);
    inProject('head -c 300000000 /dev/urandom > /db/huge');
    const { id } = await api('POST', '/api/jobs', job('To download', nfs.id));
    await succeed((await api('POST', `/api/jobs/${id}/run`)).run);
    const [backup] = await api('GET', `/api/backups?job=${id}`);
    /** Starts to load the file. The rest waits until somebody reads it. */
    const begin = async () => {
      const download = await prepareDownload(backup);
      const controller = new AbortController();
      const reader = (await fetchFile(download, { signal: controller.signal })).body.getReader();
      await reader.read();
      assert.notEqual(workers(), '');
      return { reader, controller, show: () => api('GET', `/api/downloads/${download}`) };
    };

    await check('leave a download: its worker goes too', async () => {
      const { controller, show } = await begin();
      await sleep(2000);
      assert.equal((await show()).state, 'sending', 'nothing is lost while the browser pauses');
      await assert.rejects(api('DELETE', `/api/backups/${backup.id}`), /download of this backup/);
      controller.abort();
      await until('the download is cancelled', async () => (await show()).state === 'cancelled', 10);
      assert.equal(workers(), '');
    });

    await check('docker stop during a download: it breaks off, and no worker stays behind', async () => {
      const { reader } = await begin();
      const from = Date.now();
      docker('stop', '-t', '60', NAME);
      assert.ok(Date.now() - from < 20_000);
      assert.equal(workers(), '');
      await assert.rejects(async () => {
        while (!(await reader.read()).done);
      }, /terminated/);
      docker('start', NAME);
      await ready();
    });

    await check('a damaged archive: the download breaks off at the end and says why', async () => {
      const archive = sudo('find', `${DIR}/nfs`, '-path', '*to-download*', '-name', '*_db.tar.gz');
      sudo('sh', '-euc', `printf damaged | dd of=${archive} bs=1 seek=250000000 conv=notrunc status=none`);
      const { reader, show } = await begin();
      await assert.rejects(async () => {
        while (!(await reader.read()).done);
      }, /terminated/);
      const { state, error } = await show();
      assert.deepEqual([state, error], ['failed', `volumes/${DEMO}_db.tar.gz is damaged: its checksum does not match.`]);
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
    if (ON_VPS) return;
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
