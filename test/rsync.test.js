// How the worker runs rsync, with a script in place of the real one.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { retry, rsync } from '../worker/rsync.js';

const dir = mkdtempSync(join(tmpdir(), 'composure-rsync-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Runs rsync() with a script that prints the given output and ends with the given code. */
async function run({ out = '', err = '', code = 0 }) {
  writeFileSync(join(dir, 'out'), out);
  writeFileSync(join(dir, 'err'), err);
  writeFileSync(join(dir, 'rsync'), `#!/bin/sh\ncat "${dir}/out"\ncat "${dir}/err" >&2\nexit ${code}\n`, { mode: 0o700 });
  const seen = [];
  const result = await rsync([], { onProgress: (done) => seen.push(done), env: { PATH: `${dir}:${process.env.PATH}` } }).catch((error) => error);
  return { result, seen };
}

const RESET = 'Read from remote host nas: Connection reset by peer\r\nclient_loop: send disconnect: Broken pipe\r\nrsync: [sender] write error: Broken pipe (32)\nrsync error: error in socket IO (code 10) at io.c(848) [sender=3.5.2]\n';

test('progress is understood with and without a unit', async () => {
  assert.deepEqual((await run({ out: '\r     50,000,000B  16%   62.2MB/s    0:00:03 (xfr#1, to-chk=5/7)' })).seen, [50_000_000]);
  assert.deepEqual((await run({ out: '\r     50,000,000  16%   62.2MB/s    0:00:03 (xfr#1, to-chk=5/7)' })).seen, [50_000_000]);
});

test('a lost connection is worth a retry, and the error says how far the copy got', async () => {
  const { result } = await run({ out: '\r 1,000B   0%\r 2,000,000B   1%   1.0MB/s    0:00:01 (xfr#1, to-chk=5/7)', err: RESET, code: 10 });
  assert.equal(result.message, 'The connection was lost: Read from remote host nas: Connection reset by peer');
  assert.equal(result.retry, true);
  assert.equal(result.done, 2_000_000);
  assert.equal(result.files, 1);
  assert.equal((await run({ err: 'rsync: write failed: No space left on device (28)\n', code: 11 })).result.retry, false);
});

test('a failure without any explanation is tried again, to learn the reason', async () => {
  const script = (explainAt) => writeFileSync(join(dir, 'rsync'), `#!/bin/sh
echo x >> "${dir}/count"
echo "Warning: Permanently added 'composure' (ED25519) to the list of known hosts." >&2
[ $(wc -l < "${dir}/count") -lt ${explainAt} ] || echo 'rsync: [Receiver] mkdir "/a/b" failed: No such file or directory (2)' >&2
exit 11
`, { mode: 0o700 });
  const failure = async (explainAt) => {
    writeFileSync(join(dir, 'count'), '');
    script(explainAt);
    const err = await rsync([], { env: { PATH: `${dir}:${process.env.PATH}` } }).catch((error) => error);
    return { missing: err.missing, message: err.message, count: readFileSync(join(dir, 'count'), 'utf8').length / 2 };
  };
  assert.deepEqual(await failure(2), { missing: true, message: 'rsync failed: rsync: [Receiver] mkdir "/a/b" failed: No such file or directory (2)', count: 2 });
  assert.deepEqual(await failure(99), { missing: false, message: 'rsync failed: exit code 11', count: 3 });
});

describe('retry', () => {
  const MB = 1e6;
  /** Each attempt loses the connection after the given number of files and bytes; one more would succeed. */
  const attempts = async (lost) => {
    let count = 0;
    const action = async () => {
      if (count === lost.length) return 'done';
      const [files, done] = lost[count];
      count += 1;
      throw Object.assign(new Error('lost'), { retry: true, files, done });
    };
    return { result: await retry(action, [0, 0]).catch((err) => err.message), count };
  };

  test('goes on for as long as every attempt gets further', async () => {
    const oneBigFile = Array.from({ length: 30 }, (_, i) => [0, (i + 1) * 100 * MB]);
    assert.deepEqual(await attempts(oneBigFile), { result: 'done', count: 30 });
    assert.deepEqual(await attempts(Array(30).fill([5, 100 * MB])), { result: 'done', count: 30 }, 'many files');
  });

  test('gives up after several attempts in a row that get no further', async () => {
    const none = [0, 0];
    const same = [0, 500 * MB];
    assert.deepEqual(await attempts([none, none, none, none]), { result: 'lost', count: 3 });
    assert.deepEqual(await attempts([same, none, none, none]), { result: 'lost', count: 3 });
    assert.deepEqual(await attempts([same, same, same, same]), { result: 'lost', count: 3 }, 'always at the same point');
    assert.deepEqual(await attempts([none, none, [1, 0], none, none, none]), { result: 'lost', count: 5 });
    assert.deepEqual(await attempts([none, none, same, none, [0, 600 * MB]]), { result: 'done', count: 5 });
  });

  test('other errors end it at once, and nothing goes on forever', async () => {
    await assert.rejects(retry(async () => { throw new Error('full'); }, [0]), /full/);
    const { result, count } = await attempts(Array(10_000).fill([1, 100 * MB]));
    assert.equal(result, 'lost');
    assert.ok(count < 1000);
  });
});
