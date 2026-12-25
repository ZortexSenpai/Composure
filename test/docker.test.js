import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { logLines, tarFile } from '../server/docker.js';
import { affectedContainers, findProjects, startOrder, volumePath } from '../server/projects.js';
import { WORKER_LABEL } from '../server/worker.js';

const container = (name, { project = 'app', state = 'running', dependsOn = '', mounts = [], labels = {} } = {}) => ({
  Id: name,
  Names: [`/${name}`],
  State: state,
  Labels: {
    ...(project && {
      'com.docker.compose.project': project,
      'com.docker.compose.service': name,
      'com.docker.compose.project.working_dir': `/opt/stacks/${project}`,
      'com.docker.compose.depends_on': dependsOn,
    }),
    ...labels,
  },
  Mounts: mounts,
});
const volume = (Name, RW = true) => ({ Type: 'volume', Name, RW });
const bind = (Source, RW = true) => ({ Type: 'bind', Source, RW });
const ids = (list) => list.map((c) => c.Id);

test('splits log streams into lines, whatever the chunks look like', async () => {
  const frame = (stream, text) => {
    const body = Buffer.from(text);
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(body.length, 4);
    return Buffer.concat([header, body]);
  };
  const ü = Buffer.from('ü');
  const all = Buffer.concat([frame(1, 'one\ntw'), frame(2, 'problem\n'), frame(1, 'o\n'), frame(1, ü.subarray(0, 1)), frame(1, ü.subarray(1)), frame(1, '\nend')]);
  const expected = [['stdout', 'one'], ['stderr', 'problem'], ['stdout', 'two'], ['stdout', 'ü'], ['stdout', 'end']];
  for (const size of [1, 3, 7, 1000]) {
    const chunks = Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.subarray(i * size, (i + 1) * size));
    const lines = [];
    for await (const { stream, line } of logLines(Readable.from(chunks))) lines.push([stream, line]);
    assert.deepEqual(lines, expected);
  }
});

test('a file on stdout stays as it is, between the lines on stderr', async () => {
  const frame = (stream, body) => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(body.length, 4);
    return Buffer.concat([header, body]);
  };
  const file = Buffer.from([0, 10, 255, 200, 10, 0]);
  const all = Buffer.concat([frame(2, Buffer.from('{"type":')), frame(1, file.subarray(0, 4)), frame(2, Buffer.from('"ready"}\n')), frame(1, file.subarray(4))]);
  const [data, lines] = [[], []];
  for await (const part of logLines(Readable.from([all.subarray(0, 21), all.subarray(21)]), { raw: 'stdout' })) (part.data ? data : lines).push(part.data ?? part.line);
  assert.ok(Buffer.concat(data).equals(file));
  assert.deepEqual(lines, ['{"type":"ready"}']);
});

test('writes a valid tar archive', () => {
  for (const content of ['{"a":"ü"}', 'x'.repeat(512), 'x'.repeat(100_000)]) {
    assert.equal(execFileSync('tar', ['-xOf', '-', 'job.json'], { input: tarFile('job.json', content), encoding: 'utf8' }), content);
  }
});

test('finds projects, their volumes and the folders outside the project folder', () => {
  const [app, other] = findProjects(
    [
      container('web', { mounts: [volume('app_web'), bind('/opt/stacks/app/config'), bind('/mnt/user/photos'), bind('/mnt/user/photos/raw'), bind('/var/run/docker.sock'), bind('/etc/localtime')] }),
      container('db', { state: 'exited', mounts: [volume('app_db')] }),
      container('single', { project: null, mounts: [volume('x')] }),
      container('o', { project: 'other' }),
    ],
    [{ Name: 'app_old', Labels: { 'com.docker.compose.project': 'app' } }, { Name: 'app_db', Labels: null }],
  );
  assert.equal(app.path, '/opt/stacks/app');
  assert.deepEqual(app.volumes, ['app_db', 'app_old', 'app_web']);
  assert.deepEqual(app.otherPaths, ['/mnt/user/photos']);
  assert.deepEqual(app.containers.map((c) => [c.name, c.state]), [['db', 'exited'], ['web', 'running']]);
  assert.equal(other.name, 'other');
});

test('knows where volumes are on their host, and which are mounted from elsewhere', () => {
  const Mountpoint = '/var/lib/docker/volumes/x/_data';
  assert.equal(volumePath({ Name: 'x', Driver: 'local', Options: null, Mountpoint }), Mountpoint);
  assert.equal(volumePath({ Name: 'x', Driver: 'local', Options: { type: 'none', o: 'bind', device: '/mnt/x' }, Mountpoint }), '/mnt/x');
  assert.throws(() => volumePath({ Name: 'x', Driver: 'local', Options: { type: 'nfs', device: ':/x' }, Mountpoint }), /mounted from :\/x/);
  assert.throws(() => volumePath({ Name: 'x', Driver: 'rclone', Mountpoint }), /driver "rclone"/);
});

test('stops what can write to the data, and nothing else', () => {
  const list = [
    container('web'),
    container('stopped', { state: 'exited' }),
    container('volume-user', { project: 'other', mounts: [volume('app_db')] }),
    container('volume-reader', { project: 'other', mounts: [volume('app_db', false)] }),
    container('folder-user', { project: null, mounts: [bind('/opt/stacks/app/data')] }),
    container('similar-folder', { project: null, mounts: [bind('/opt/stacks/app2')] }),
    container('dockge', { project: 'dockge', mounts: [bind('/opt/stacks')] }),
    container('worker', { project: null, mounts: [volume('app_db')], labels: { [WORKER_LABEL]: 'x' } }),
  ];
  assert.deepEqual(ids(affectedContainers(list, { project: 'app', volumes: ['app_db'], paths: ['/opt/stacks/app'] })), ['web', 'volume-user', 'folder-user']);
  assert.deepEqual(affectedContainers(list, { project: null, volumes: [], paths: [] }), []);
});

test('starts dependencies first, also with circles and unknown services', () => {
  const list = [
    container('web', { dependsOn: 'api:service_started:false,gone:service_started:false' }),
    container('api', { dependsOn: 'db:service_healthy:false,cache:service_started:true' }),
    container('cache'),
    container('db'),
    container('a', { project: 'loop', dependsOn: 'b:service_started:false' }),
    container('b', { project: 'loop', dependsOn: 'a:service_started:false' }),
    container('plain', { project: null }),
  ];
  assert.deepEqual(ids(startOrder(list)), ['db', 'cache', 'api', 'web', 'b', 'a', 'plain']);
});
