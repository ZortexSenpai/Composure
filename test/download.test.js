// The file that a backup becomes for the browser. test/app.test.js has the way there.

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { passwordCheck } from '../worker/age.js';
import { downloadSize, packBackup } from '../worker/download.js';
import { listFiles, pack, sha256 } from '../worker/files.js';
import { padding, tarHeader } from '../worker/tar.js';

const temp = mkdtempSync(join(tmpdir(), 'composure-download-'));
after(() => rmSync(temp, { recursive: true, force: true }));
const DIR = '2026-12-24T02-00-00Z-1b9d6bcd';
const password = 'correct hörse battery';
let n = 0;

/** A backup as it is at a destination. The volume is a bit over 64 KB, so that it takes several encrypted pieces. */
async function stored({ format = 'archive', encrypted = false } = {}) {
  const base = join(temp, `b${(n += 1)}`);
  const root = join(base, DIR);
  const contents = { project: { '.env': 'TOKEN=secret' }, 'volumes/app_db': { table: Buffer.alloc(200_000).map(() => Math.random() * 256), 'with space': '' } };
  const parts = [];
  for (const [name, files] of Object.entries(contents)) {
    const source = format === 'files' ? join(root, name) : join(base, 'source', name);
    mkdirSync(source, { recursive: true });
    mkdirSync(join(root, name, '..'), { recursive: true });
    for (const [file, content] of Object.entries(files)) writeFileSync(join(source, file), content);
    const list = listFiles(source, [], join(temp, 'list'));
    const file = format === 'files' ? name : `${name}.tar.gz${encrypted ? '.age' : ''}`;
    const packed = format === 'files' ? { bytes: list.size } : await pack({ root: source, listFile: join(temp, 'list'), target: join(root, file), password: encrypted && password });
    parts.push({ kind: name === 'project' ? 'project' : 'volume', name, file, files: list.files, size: list.size, bytes: packed.bytes, sha256: packed.sha256 });
  }
  const manifest = {
    composure: encrypted ? 2 : 1, jobName: 'App', createdAt: '2026-12-24T02:00:00.000Z', format,
    encryption: encrypted ? { format: 'age', check: await passwordCheck(password) } : undefined,
    bytes: parts.reduce((sum, p) => sum + p.bytes, 0), parts,
  };
  writeFileSync(join(root, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { root, dir: DIR, manifest, contents, password: encrypted ? password : null };
}

const collect = async (chunks) => Buffer.concat(await Array.fromAsync(chunks));
function unpacked(tar, ...options) {
  const target = join(temp, `u${(n += 1)}`);
  mkdirSync(target);
  execFileSync('tar', ['-x', ...options, '-f', '-', '-C', target], { input: tar });
  return target;
}

for (const encrypted of [false, true]) {
  test(`the archives of ${encrypted ? 'an encrypted' : 'a'} backup are in one file, ${encrypted ? 'decrypted' : 'unchanged'}, and its size is known before`, async () => {
    const backup = await stored({ encrypted });
    const file = await collect(packBackup(backup));
    assert.equal(file.length, downloadSize(backup.manifest, DIR));

    const target = join(unpacked(file), DIR);
    assert.deepEqual(readdirSync(target, { recursive: true }).sort(), ['manifest.json', 'project.tar.gz', 'volumes', 'volumes/app_db.tar.gz']);
    assert.equal(statSync(target).mode & 0o777, 0o700);
    const manifest = JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8'));
    assert.deepEqual([manifest.composure, manifest.encryption, manifest.jobName], [1, undefined, 'App']);
    for (const part of manifest.parts) {
      const archive = join(target, part.file);
      assert.deepEqual([statSync(archive).size, await sha256(archive)], [part.bytes, part.sha256], 'Composure can restore it');
    }
    assert.equal(manifest.bytes, manifest.parts.reduce((sum, p) => sum + p.bytes, 0));
    const volume = unpacked(readFileSync(join(target, 'volumes/app_db.tar.gz')), '-z');
    assert.ok(readFileSync(join(volume, 'table')).equals(backup.contents['volumes/app_db'].table));
    if (!encrypted) assert.deepEqual(manifest, JSON.parse(JSON.stringify(backup.manifest)));
  });

  test(`a damaged ${encrypted ? 'encrypted ' : ''}archive makes it fail`, async () => {
    const backup = await stored({ encrypted });
    const archive = join(backup.root, backup.manifest.parts[1].file);
    const data = readFileSync(archive);
    data[150_000] ^= 1;
    writeFileSync(archive, data);
    await assert.rejects(collect(packBackup(backup)), /damaged/);
  });
}

test('plain files are in it as files', async () => {
  const backup = await stored({ format: 'files' });
  linkSync(join(backup.root, 'project/.env'), join(backup.root, 'project/link'));
  assert.equal(downloadSize(backup.manifest, DIR), null);
  const target = join(unpacked(await collect(packBackup(backup))), DIR);
  assert.deepEqual(JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8')).parts.map((p) => p.file), ['project', 'volumes/app_db']);
  assert.equal(readFileSync(join(target, 'project/.env'), 'utf8'), 'TOKEN=secret');
  assert.equal(statSync(join(target, 'project/.env')).ino, statSync(join(target, 'project/link')).ino);
  assert.ok(readFileSync(join(target, 'volumes/app_db/table')).equals(backup.contents['volumes/app_db'].table));
  rmSync(join(backup.root, 'volumes'), { recursive: true });
  await assert.rejects(collect(packBackup(backup)), /tar failed: .*volumes/);
});

test('long names and files over 8 GB are possible', () => {
  const name = `${DIR}/volumes/${'long-ü'.repeat(20)}.tar.gz`;
  const small = Buffer.concat([tarHeader({ name, size: 3 }), Buffer.from('abc'), padding(3), Buffer.alloc(1024)]);
  assert.equal(readFileSync(join(unpacked(small), name), 'utf8'), 'abc');
  // The content is missing, which tar only notices after listing it.
  const { stdout } = spawnSync('tar', ['-tvf', '-'], { input: tarHeader({ name: 'huge.tar.gz', size: 60_000_000_123 }), encoding: 'utf8' });
  assert.match(stdout, / 60000000123 .*huge\.tar\.gz/);
});

test('the worker sends events to stderr, and the file to stdout once it is asked to', async () => {
  const backup = await stored({ encrypted: true });
  const root = `${join(temp, 'worker')}/`;
  const run = async (job) => {
    mkdirSync(`${root}job`, { recursive: true });
    mkdirSync(`${root}mnt`, { recursive: true });
    rmSync(`${root}mnt/destination`, { recursive: true, force: true });
    execFileSync('cp', ['-R', join(backup.root, '..'), `${root}mnt/destination`]);
    if (job.damage) job.damage(`${root}mnt/destination/${DIR}`);
    writeFileSync(`${root}job/job.json`, JSON.stringify({ op: 'download', destination: { type: 'local', config: { folder: '' } }, folder: '', dir: DIR, manifest: backup.manifest, passwords: ['another', password], ...job }));
    const child = spawn('node', [join(import.meta.dirname, '../worker/index.js')], { env: { ...process.env, WORKER_ROOT: root } });
    const events = [];
    const file = child.stdout.toArray();
    for await (const line of createInterface({ input: child.stderr })) {
      events.push(JSON.parse(line));
      if (events.at(-1).type !== 'ready') continue;
      assert.equal(child.stdout.readableLength, 0);
      child.kill('SIGUSR2');
    }
    return { events, file: Buffer.concat(await file) };
  };
  const { events, file } = await run({});
  assert.deepEqual(events, [{ type: 'ready', size: file.length }, { type: 'result', result: { bytes: file.length } }]);
  assert.ok(readdirSync(join(unpacked(file), DIR)).includes('project.tar.gz'));

  const refused = async (job) => {
    const { events: [event], file: { length } } = await run(job);
    assert.deepEqual([event.type, length], ['error', 0]);
    return event.message;
  };
  assert.match(await refused({ passwords: ['another'] }), /none of the saved passwords fits/);
  assert.match(await refused({ damage: (path) => rmSync(`${path}/project.tar.gz.age`) }), /project\.tar\.gz\.age is missing/);
  assert.match(await refused({ damage: (path) => writeFileSync(`${path}/project.tar.gz.age`, 'x') }), /project\.tar\.gz\.age is damaged: it should have \d+ bytes, but has 1/);
});
