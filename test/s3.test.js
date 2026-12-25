// The S3 client, with a server that causes trouble. The end-to-end tests use real ones.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { S3, regionIn, sign } from '../worker/s3.js';

const dir = mkdtempSync(join(tmpdir(), 'composure-s3-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('requests are signed as in the examples of Amazon', () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
  const login = { region: 'us-east-1', accessKey: 'AKIAIOSFODNN7EXAMPLE', secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
  const host = 'examplebucket.s3.amazonaws.com';
  const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const signature = (request) => sign({ query: '', bodyHash: empty, ...request, headers: { host, ...request.headers } }, login, new Date('2013-05-24T00:00:00Z')).authorization.split('Signature=')[1];
  assert.equal(signature({ method: 'GET', path: '/test.txt', headers: { range: 'bytes=0-9' } }), 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  assert.equal(signature({ method: 'GET', path: '/', query: 'max-keys=2&prefix=J' }), '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
  assert.equal(signature({
    method: 'PUT', path: '/test%24file.text', headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
    bodyHash: '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072',
  }), '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
});

test('the region is taken from the address, if it is in there', () => {
  assert.equal(regionIn('https://s3.us-west-004.backblazeb2.com'), 'us-west-004');
  assert.equal(regionIn('https://s3.eu-central-1.amazonaws.com'), 'eu-central-1');
  for (const other of ['', 'https://s3.example.com', 'http://nas.lan:9000', 'https://fsn1.your-objectstorage.com', 'https://acc.r2.cloudflarestorage.com']) assert.equal(regionIn(other), null, other);
});

/**
 * An S3 server that keeps objects in memory. `trouble` is called with every request that has arrived,
 * and may answer it in its own way by returning true. Returns a client, the objects and the requests.
 */
async function serve(t, trouble = () => false) {
  const objects = new Map();
  const uploads = new Map();
  const requests = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const key = decodeURIComponent(url.pathname).slice('/bucket/'.length);
    const query = Object.fromEntries(url.searchParams);
    const name = [req.method, key, ...Object.keys(query).filter((k) => /^(uploads|uploadId|partNumber)$/.test(k)).map((k) => (k === 'partNumber' ? `part ${query[k]}` : k))].join(' ');
    requests.push(name); // before its content, which may never arrive completely
    const count = requests.filter((r) => r === name).length;
    const body = Buffer.concat(await req.toArray().catch(() => []));
    const answer = (status, text = '', headers = {}) => res.writeHead(status, headers).end(text);
    if (trouble({ name, count, req, res, answer, objects, body })) return;
    if (req.method === 'POST' && 'uploads' in query) {
      uploads.set('id<1>', []);
      answer(200, '<R><UploadId>id&lt;1&gt;</UploadId></R>');
    } else if (query.uploadId && !uploads.has(query.uploadId)) answer(404, '<Error><Code>NoSuchUpload</Code></Error>');
    else if (query.partNumber) {
      uploads.get(query.uploadId)[query.partNumber - 1] = body;
      answer(200, '', { etag: `"${query.partNumber}"` });
    } else if (req.method === 'POST') {
      const parts = uploads.get(query.uploadId);
      assert.deepEqual([...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>"(\d+)"<\/ETag>/g)].map((m) => [Number(m[1]), Number(m[2])]), parts.map((_, i) => [i + 1, i + 1]));
      objects.set(key, Buffer.concat(parts));
      uploads.delete(query.uploadId);
      if (!trouble({ name: 'completed', count, req, res, answer })) answer(200, '<CompleteMultipartUploadResult/>');
    } else if (req.method === 'DELETE') answer(204, '', uploads.delete(query.uploadId) || objects.delete(key));
    else if (req.method === 'PUT') answer(200, '', objects.set(key, body) && { etag: '"x"' });
    else if (!objects.has(key)) answer(404, '<Error><Code>NoSuchKey</Code></Error>');
    else {
      const from = Number(/bytes=(\d+)-/.exec(req.headers.range)?.[1] ?? 0);
      const content = objects.get(key).subarray(from);
      answer(from ? 206 : 200, req.method === 'HEAD' ? '' : content, { 'content-length': content.length });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const s3 = new S3({ endpoint: `http://127.0.0.1:${server.address().port}`, bucket: 'bucket', region: '', accessKey: 'a' }, { secretKey: 'b' });
  t.after(() => (s3.close(), server.close(), server.closeAllConnections()));
  return { s3, objects, uploads, requests };
}

const MB = 1024 * 1024;
let n = 0;
function file(size) {
  const path = join(dir, `f${(n += 1)}`);
  const content = Buffer.alloc(size, 'the quick brown fox ').fill('end', size - 3);
  writeFileSync(path, content);
  return { path, content };
}

describe('with a server that causes trouble', { concurrency: true }, () => {
  test('a part that fails is sent again, and only that one', async (t) => {
    const { s3, objects, requests } = await serve(t, ({ name, count, req, answer }) => {
      if (name === 'PUT big part 2 uploadId' && count === 1) return answer(503, '<Error><Code>SlowDown</Code></Error>') ?? true;
      if (name === 'PUT big part 3 uploadId' && count === 1) return req.socket.resetAndDestroy() ?? true;
      return false;
    });
    const { path, content } = file(35 * MB);
    const seen = [];
    await s3.upload(path, 'big', (done) => seen.push(done));
    assert.ok(objects.get('big').equals(content));
    assert.deepEqual([1, 2, 3, 4, 5].map((i) => requests.filter((r) => r === `PUT big part ${i} uploadId`).length), [1, 2, 2, 1, 1]);
    assert.equal(seen.at(-1), content.length, 'what is sent twice counts once');
    assert.ok(Math.max(...seen) <= content.length);
  });

  test('when one part fails for good, the upload is given up and its parts are deleted', async (t) => {
    const { s3, objects, uploads, requests } = await serve(t, ({ name, answer }) =>
      name === 'PUT big part 2 uploadId' && (answer(403, '<Error><Code>QuotaExceeded</Code><Message>Bucket is full</Message></Error>') ?? true));
    await assert.rejects(s3.upload(file(200 * MB).path, 'big'), /QuotaExceeded, Bucket is full/);
    assert.equal(objects.size + uploads.size, 0);
    assert.equal(requests.at(-1), 'DELETE big uploadId');
    assert.ok(requests.length < 15, `${requests.length} requests`);
  });

  test('the answer to the last request may get lost, or be an error after "200 OK"', async (t) => {
    const lost = await serve(t, ({ name, count, req }) => name === 'completed' && count === 1 && (req.socket.resetAndDestroy() ?? true));
    const { path, content } = file(9 * MB);
    await lost.s3.upload(path, 'big');
    assert.ok(lost.objects.get('big').equals(content));
    assert.equal(lost.requests.at(-1), 'HEAD big');
    const late = await serve(t, ({ name, count, answer }) => name === 'POST big uploadId' && count === 1 && (answer(200, '  <Error><Code>InternalError</Code></Error>') ?? true));
    await late.s3.upload(path, 'big');
    assert.ok(late.objects.get('big').equals(content));
  });

  test('a download continues where it stopped, also if the server cannot do that', async (t) => {
    const { path, content } = file(6 * MB);
    for (const canContinue of [true, false]) {
      const ranges = [];
      const { s3, objects } = await serve(t, ({ name, count, req, res }) => {
        if (name !== 'GET big') return false;
        ranges.push(req.headers.range);
        const from = canContinue ? Number(/\d+/.exec(req.headers.range)?.[0] ?? 0) : 0;
        if (count > 2 && canContinue) return false;
        const rest = content.subarray(from);
        res.writeHead(from ? 206 : 200, { 'content-length': rest.length });
        if (count > 2) res.end(rest);
        else res.write(rest.subarray(0, 2 * MB), () => setTimeout(() => req.socket.destroy(), 50));
        return true;
      });
      objects.set('big', content);
      const target = `${path}.${canContinue}`;
      await s3.download('big', target);
      assert.ok(readFileSync(target).equals(content));
      assert.equal(ranges.length, 3);
      assert.equal(ranges[0], undefined);
      assert.match(ranges[1], /^bytes=[1-9]\d*-$/);
    }
  });

  test('a refusal is not tried again', async (t) => {
    const { s3, requests } = await serve(t, ({ name, answer }) => name === 'GET ' && (answer(403, '<Error><Code>AccessDenied</Code><Message>No.</Message></Error>') ?? true));
    await assert.rejects(s3.check(''), /^Error: The access key is not allowed to do this in the bucket "bucket" \(No\)$/);
    assert.equal(requests.length, 1);
  });

  test('something else than an S3 server is noticed', async (t) => {
    const { s3 } = await serve(t, ({ answer }) => answer(200, '<!doctype html><title>Console</title>') ?? true);
    await assert.rejects(s3.check(''), /There is no S3 server at/);
  });
});
