import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { decrypt, encrypt, findPassword, passwordCheck } from '../worker/age.js';
import { excludeMatcher, excludeProblem, rsyncExcludes } from '../worker/excludes.js';
import { checkSpace, clear, distrustRecent, listFiles, pack, sha256, unpack } from '../worker/files.js';
import { backupPath, dirName, folderProblem, slug } from '../worker/names.js';

const temp = mkdtempSync(join(tmpdir(), 'composure-files-'));
after(() => rmSync(temp, { recursive: true, force: true }));
let n = 0;
const folder = (files = {}) => {
  const root = join(temp, `f${(n += 1)}`);
  mkdirSync(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
};
const listed = (root, excludes = []) => {
  const file = join(temp, 'list');
  const totals = listFiles(root, excludes, file);
  return { ...totals, paths: readFileSync(file, 'utf8').split('\0').filter(Boolean) };
};
const packed = async (root, excludes = []) => {
  const target = join(temp, `a${(n += 1)}.tar.gz`);
  const listFile = `${target}.list`;
  listFiles(root, excludes, listFile);
  return { target, ...(await pack({ root, listFile, target })) };
};
const members = (archive) => execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n').map((m) => m.replace(/\/$/, ''));

describe('names', () => {
  test('are safe on every file system', () => {
    assert.equal(dirName(new Date('2026-12-24T03:04:05.678Z'), '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed'), '2026-12-24T03-04-05Z-1b9d6bcd');
    assert.equal(slug('Nextcloud (Büro) / test'), 'nextcloud-buro-test');
    assert.equal(slug('…'), 'backup');
    assert.ok(slug('x'.repeat(200)).length <= 63);
  });

  test('only backup directories can be deleted', () => {
    const dir = '2026-12-24T03-04-05Z-1b9d6bcd';
    assert.equal(backupPath('app', dir), `app/${dir}`);
    assert.equal(backupPath('Büro & Co/app', dir), `Büro & Co/app/${dir}`);
    assert.equal(backupPath('', dir), dir);
    assert.equal(backupPath('app', '2026-12-24T03-04-05Z'), 'app/2026-12-24T03-04-05Z', 'as named by the first version');
    for (const [f, d] of [['..', dir], ['a/../..', dir], ['/etc', dir], ['a//b', dir], ['a*', dir], ['app', ''], ['app', '.'], ['app', '../x'], ['app', '*'], ['app', `${dir}/x`], ['', '']]) {
      assert.throws(() => backupPath(f, d), /not a backup directory/, `${f} ${d}`);
    }
  });

  test('folders for backups are not system folders, backups or too deep', () => {
    for (const good of ['', 'app', 'Docker Backups/Büro (alt)', "it's & more/5$", 'a/b/c/d/e/f']) assert.equal(folderProblem(good), null, good);
    for (const bad of ['a/b/c/d/e/f/g', '.snapshots/app', '#recycle', '@eaDir', '$RECYCLE.BIN', 'a:b', 'a\nb', 'a[1]', 'x/2026-12-24T03-04-05Z-1b9d6bcd']) {
      assert.match(folderProblem(bad), /must not/, bad);
    }
  });
});

describe('excludes', () => {
  const matches = (pattern, path) => excludeMatcher([pattern])(path);

  test('match names at any depth and paths from the top', () => {
    assert.ok(matches('node_modules', 'node_modules'));
    assert.ok(matches('node_modules/', 'a/b/node_modules'));
    assert.ok(!matches('node_modules', 'my_node_modules'));
    assert.ok(matches('data/cache', 'data/cache'));
    assert.ok(matches('/data', 'data'));
    assert.ok(matches('./data/cache/', 'data/cache'));
    assert.ok(!matches('data/cache', 'x/data/cache'));
    assert.ok(matches('*.log', 'a/b.log'));
    assert.ok(!matches('*.log', 'a/b.logs'));
    assert.ok(!matches('data/*', 'data/a/b'));
    assert.ok(matches('data/**', 'data/a/b'));
    assert.ok(matches('file?', 'file1'));
    assert.ok(!matches('a.c', 'abc'), 'a dot is just a dot');
    assert.ok(matches('b[1]', 'b[1]'));
    assert.ok(matches('Müll', Buffer.from('Müll').toString('latin1')), 'names are compared as bytes');
  });

  test('refuse patterns that make no sense', () => {
    for (const pattern of ['/', '*', '**', './', 'a/../b', 'a\\b']) assert.ok(excludeProblem(pattern), pattern);
    assert.equal(excludeProblem('data/*.tmp'), null);
  });

  test('mean the same to rsync', () => {
    assert.deepEqual(rsyncExcludes(['cache/', '/a/b', 'x/*.log', 'b[1]']), ['--exclude=cache', '--exclude=/a/b', '--exclude=/x/*.log', '--exclude=b\\[1]']);
  });
});

describe('listing', () => {
  test('includes the root and leaves out excluded folders', () => {
    const root = folder({ 'a.txt': 'hello', 'cache/x': '1', 'sub/cache/y': '1', 'sub/z': '22' });
    const { paths, files, size } = listed(root, ['cache']);
    assert.deepEqual(paths, ['.', './a.txt', './sub', './sub/z']);
    assert.deepEqual({ files, size }, { files: 2, size: 7 });
  });

  test('skips sockets', async () => {
    const root = folder({ a: '1' });
    const server = createServer();
    await new Promise((resolve) => server.listen(join(root, 's'), resolve));
    const { paths, sockets } = listed(root);
    server.close();
    assert.deepEqual(paths, ['.', './a']);
    assert.equal(sockets, 1);
  });

  test('fails for a folder it cannot read, unless that is excluded', { skip: process.getuid() === 0 }, () => {
    const root = folder({ 'secret/x': '1' });
    chmodSync(join(root, 'secret'), 0);
    assert.throws(() => listed(root), /Cannot read "secret" \(EACCES\)/);
    assert.deepEqual(listed(root, ['secret']).paths, ['.']);
    chmodSync(join(root, 'secret'), 0o700);
  });
});

describe('packing', () => {
  test('never loses the contents of a small folder', async () => {
    // tar ends within milliseconds here. Its output was once discarded before anything had read it.
    const root = folder({ '.env': 'A=1', 'compose.yaml': 'services: {}' });
    const results = await Promise.all(Array.from({ length: 25 }, () => packed(root)));
    for (const { target } of results) assert.deepEqual(members(target).sort(), ['.', './.env', './compose.yaml']);
  });

  test('restores contents, modes, times and links', async () => {
    const root = folder({ 'a b/ü': 'content', '- x': 'dash', run: '#!' });
    chmodSync(join(root, 'run'), 0o751);
    utimesSync(join(root, 'run'), 1000, 981_173_106);
    symlinkSync('/nowhere', join(root, 'link'));
    const { target, sha256: hash, bytes } = await packed(root);
    assert.equal(await sha256(target), hash);
    assert.equal(statSync(target).size, bytes);
    const out = folder();
    await unpack({ archive: target, target: out });
    assert.equal(readFileSync(join(out, 'a b/ü'), 'utf8'), 'content');
    assert.equal(readFileSync(join(out, '- x'), 'utf8'), 'dash');
    assert.equal(statSync(join(out, 'run')).mode & 0o777, 0o751);
    assert.equal(statSync(join(out, 'run')).mtimeMs, 981_173_106_000);
    assert.equal(readlinkSync(join(out, 'link')), '/nowhere');
  });

  test('fails if the archive cannot be written or is damaged', async () => {
    const root = folder({ a: '1' });
    const listFile = join(temp, 'l');
    listFiles(root, [], listFile);
    await assert.rejects(pack({ root, listFile, target: join(temp, 'missing/a.tar.gz') }), /ENOENT/);
    const damaged = join(temp, 'damaged.tar.gz');
    writeFileSync(damaged, 'not an archive');
    await assert.rejects(unpack({ archive: damaged, target: folder() }), /tar failed/);
  });

  test('tolerates files that vanish after listing', async () => {
    const root = folder({ a: '1', b: '2' });
    const target = join(temp, 'vanish.tar.gz');
    listFiles(root, [], `${target}.list`);
    rmSync(join(root, 'b'));
    const { changed } = await pack({ root, listFile: `${target}.list`, target });
    assert.equal(changed, 1);
    assert.deepEqual(members(target), ['.', './a']);
  });
});

describe('encryption', () => {
  const password = 'correct hörse battery';
  // Made with "age -p" 1.2.1.
  const official = Buffer.from('YWdlLWVuY3J5cHRpb24ub3JnL3YxCi0+IHNjcnlwdCA3UjhqREE4TmJJZnhkMzNnQVRlWjhRIDE4ClFIT1RVQlRwckY5Vmd3TmVhZ0RrZUZGZE03cWpuREQ0K0RTaXR4dnhlbEkKLS0tIFdzem54MlhnMzRCKy9ScmhpdHFLM2p0Q29jRlZ0RFNoZGoxZXJTTktBcXMKzG/15Q0bz8hmGPKNmJAO/zrC1R5EyBt9ijmOrHK/HIGmfnQprDzU2zwJfgZ8gLl1vj44IClvgg==', 'base64');
  const through = async (stream, data, size = data.length || 1) => {
    const out = stream.toArray();
    for (let i = 0; i < data.length; i += size) stream.write(data.subarray(i, i + size));
    stream.end();
    return Buffer.concat(await out);
  };

  test('reads what the age tool has written, however it arrives', async () => {
    for (const size of [1, 50, 1000]) assert.equal((await through(decrypt(password), official, size)).toString(), 'Grüße aus dem Backup\n');
    await assert.rejects(through(decrypt('correct horse battery'), official), /password is wrong/);
  });

  test('brings back every length, and notices every change', async () => {
    const piece = 65_536;
    const data = Buffer.alloc(3 * piece, 'some data ');
    // Together, because making the key from the password takes long on purpose.
    await Promise.all([0, 1, piece - 1, piece, piece + 1, 3 * piece].map(async (length) => {
      const plain = data.subarray(0, length);
      const sealed = await through(encrypt(password), plain, 50_000);
      assert.ok((await through(decrypt(password), sealed, 70_000)).equals(plain), `${length} bytes`);
    }));
    const sealed = await through(encrypt(password), data);
    const start = sealed.length - 3 * (piece + 16);
    const changed = Buffer.from(sealed);
    changed[start + 100_000] ^= 1;
    const swapped = Buffer.concat([sealed.subarray(0, start), sealed.subarray(start + piece + 16, start + 2 * (piece + 16)), sealed.subarray(start, start + piece + 16), sealed.subarray(start + 2 * (piece + 16))]);
    const bad = { changed, swapped, 'cut off': sealed.subarray(0, start + 2 * (piece + 16)), longer: Buffer.concat([sealed, Buffer.from('x')]), 'only a header': sealed.subarray(0, 50) };
    await Promise.all(Object.entries(bad).map(([what, data]) => assert.rejects(through(decrypt(password), data), /damaged or incomplete/, what)));
  });

  test('archives are unpacked with the right password only', async () => {
    const root = folder({ '.env': 'TOKEN=visible' });
    const target = join(temp, 'secret.tar.gz.age');
    listFiles(root, [], `${target}.list`);
    const { bytes, sha256: hash } = await pack({ root, listFile: `${target}.list`, target, password });
    assert.deepEqual([statSync(target).size, await sha256(target)], [bytes, hash]);
    assert.ok(!readFileSync(target).includes('.env'));
    const out = folder();
    await unpack({ archive: target, target: out, password });
    assert.equal(readFileSync(join(out, '.env'), 'utf8'), 'TOKEN=visible');
    await assert.rejects(unpack({ archive: target, target: folder(), password: 'another one' }), /password is wrong/);
    writeFileSync(target, readFileSync(target).subarray(0, -1));
    await assert.rejects(unpack({ archive: target, target: folder(), password }), /damaged or incomplete/);
  });

  test('the right password is found among several', async () => {
    const check = await passwordCheck(password);
    assert.equal(await findPassword(['new password', password], check), password);
    assert.equal(await findPassword(['new password'], check), null);
    assert.equal(await findPassword([], check), null);
    await assert.rejects(findPassword([password], 'x'), /damaged/);
  });
});

test('clearing keeps excluded files and does not follow links', () => {
  const outside = folder({ precious: '1' });
  const root = folder({ a: '1', 'media/film': '1', 'sub/media/x': '1', 'sub/b': '1', 'gone/c': '1' });
  symlinkSync(outside, join(root, 'link'));
  clear(root, ['media']);
  assert.deepEqual(listed(root).paths, ['.', './media', './media/film', './sub', './sub/media', './sub/media/x']);
  assert.ok(existsSync(join(outside, 'precious')));
  assert.throws(() => lstatSync(join(root, 'link')), /ENOENT/);
});

test('recently written files of a copy are compared again, without touching older backups', () => {
  const root = folder({ 'old/a': 'a', 'new/b': 'b', 'new/shared': 's' });
  linkSync(join(root, 'new/shared'), join(root, 'previous'));
  utimesSync(join(root, 'old/a'), 1000, 1000);
  symlinkSync('/nowhere', join(root, 'link'));
  const copy = join(root, 'new');
  distrustRecent(copy);
  distrustRecent(join(root, 'old'));
  assert.equal(statSync(join(copy, 'b')).mtimeMs, 0);
  assert.equal(readFileSync(join(copy, 'b'), 'utf8'), 'b');
  assert.ok(!existsSync(join(copy, 'shared')), 'copied again');
  assert.ok(Date.now() - statSync(join(root, 'previous')).mtimeMs < 60_000);
  assert.equal(statSync(join(root, 'old/a')).mtimeMs, 1_000_000);
});

test('a restore that does not fit is refused', () => {
  assert.doesNotThrow(() => checkSpace(temp, 1000, 0));
  assert.throws(() => checkSpace(temp, 1e18, 0), /Not enough free space.*Nothing was changed/);
});
