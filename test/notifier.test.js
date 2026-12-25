// Notifications, with real HTTP and mail servers on this computer.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createServer as createMailServer } from 'node:net';
import { after, before, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CHANNELS } from '../server/channels.js';
import { openDatabase } from '../server/db.js';
import { mailText, sendMail } from '../server/mail.js';
import { Notifier } from '../server/notifier.js';
import { Store } from '../server/store.js';

let server;
let base;
let requests;
let answer;
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: req.url, headers: req.headers, body: body && JSON.parse(body) });
    const { status = 200, headers = {}, body: reply = '{}' } = answer(requests.length);
    res.writeHead(status, headers).end(reply);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  requests = [];
  answer = () => ({});
});

const until = async (condition) => {
  for (let i = 0; i < 400; i += 1, await sleep(5)) if (condition()) return;
  throw new Error('timed out');
};
const signal = () => AbortSignal.timeout(5000);

describe('each service', () => {
  const message = { status: 'failed', kind: 'backup', name: 'my_app', title: 'Backup failed: my_app', text: 'No *space* left', at: '2026-12-25T02:00:00.000Z' };
  const send = async (type, settings) => {
    await CHANNELS[type].send(settings, message, signal());
    return requests[0];
  };

  test('ntfy', async () => {
    const { path, headers, body } = await send('ntfy', { url: `${base}/backups`, token: 'tk_1' });
    assert.deepEqual([path, headers.authorization], ['/', 'Bearer tk_1']);
    assert.deepEqual(body, { topic: 'backups', title: message.title, message: message.text, priority: 4, tags: ['x'] });
  });

  test('Discord: names are not taken for formatting, and nobody is mentioned', async () => {
    const { body } = await send('discord', { url: `${base}/webhook` });
    assert.equal(body.content, '**Backup failed: my\\_app**');
    assert.equal(body.embeds[0].description, 'No \\*space\\* left');
    assert.deepEqual(body.allowed_mentions, { parse: [] });
  });

  test('a webhook, as Gotify expects it', async () => {
    const { method, path, body } = await send('webhook', { url: `${base}/message?token=x` });
    assert.deepEqual([method, path], ['POST', '/message?token=x']);
    assert.deepEqual(body, { title: message.title, message: message.text, priority: 8, status: 'failed', kind: 'backup', name: 'my_app', at: message.at });
  });

  test('a sign of life follows redirects, but a message is never lost in one', async () => {
    answer = (n) => (n === 1 ? { status: 301, headers: { location: '/new' } } : {});
    assert.equal((await send('heartbeat', { url: `${base}/ping` })).method, 'GET');
    assert.equal(requests[1].path, '/new');
    requests = [];
    await assert.rejects(send('webhook', { url: `${base}/secret` }), /redirects to another address/);
  });

  test('errors give the reason, and never the address', async () => {
    const fails = async (reply, expected) => {
      answer = () => reply;
      await assert.rejects(send('webhook', { url: `${base}/SECRET` }), (err) => expected.test(err.message) && !err.message.includes('SECRET'));
    };
    await fails({ status: 401, body: '{"ok":false,"description":"Unauthorized"}' }, /^127\.0\.0\.1:\d+ answered: Unauthorized \(401\)$/);
    await fails({ status: 404, body: '{"message":"Unknown Webhook","code":10015}' }, /Unknown Webhook \(404\)/);
    await fails({ status: 401, body: '{"error":"Unauthorized","errorCode":401,"errorDescription":"you need to provide a valid access token"}' }, /valid access token \(401\)/);
    await fails({ status: 502, body: '<html>SECRET</html>' }, /Bad Gateway \(502\)/);
    const closed = createServer();
    await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const { port } = closed.address();
    await new Promise((resolve) => closed.close(resolve));
    await assert.rejects(CHANNELS.webhook.send({ url: `http://127.0.0.1:${port}/SECRET` }, message, signal()), /^Error: Nothing answers at 127\.0\.0\.1:\d+$/);
    await assert.rejects(CHANNELS.webhook.send({ url: 'http://nowhere.invalid/SECRET' }, message, signal()), /"nowhere\.invalid" cannot be found/);
  });
});

describe('email', () => {
  let port;
  let mailServer;
  let received;
  let script;
  before(async () => {
    mailServer = createMailServer((socket) => {
      let data = false;
      let buffer = '';
      socket.on('error', () => {});
      if (script.greeting !== null) socket.write(script.greeting ?? '220 ready\r\n');
      socket.on('data', (chunk) => {
        buffer += chunk;
        for (let end; (end = buffer.indexOf(data ? '\r\n.\r\n' : '\r\n')) >= 0;) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + (data ? 5 : 2));
          if (line !== 'QUIT') received.push(line);
          const [word] = line.split(/[ :]/);
          if (data) {
            data = false;
            socket.write('250 queued\r\n');
          } else if (word === 'DATA') {
            data = true;
            socket.write('354 go on\r\n');
          } else socket.write(script[word] ?? '250 ok\r\n');
        }
      });
    });
    await new Promise((resolve) => mailServer.listen(0, '127.0.0.1', resolve));
    port = mailServer.address().port;
  });
  after(() => mailServer.close());
  beforeEach(() => {
    received = [];
    script = { EHLO: '250-hello\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 1000\r\n', AUTH: '235 welcome\r\n' };
  });
  const mail = { subject: 'Backup failed: Büro – 日本語 with a name that is long enough for two lines', text: '.\nThe disk is full\n' };
  const send = (more) => sendMail({ host: '127.0.0.1', port, security: 'none', user: 'me', password: 'hüsh', from: 'a@b.c', to: ['x@y.z', 'u@v.w'], ...more }, mail, signal());

  test('is sent with a login, and any characters', async () => {
    await send();
    assert.deepEqual(received.slice(0, 6), ['EHLO [127.0.0.1]', `AUTH PLAIN ${Buffer.from('\0me\0hüsh').toString('base64')}`, 'MAIL FROM:<a@b.c>', 'RCPT TO:<x@y.z>', 'RCPT TO:<u@v.w>', 'DATA']);
    const [head, body] = received[6].split('\r\n\r\n');
    const subject = /^Subject: (.*(?:\r\n .*)*)/m.exec(head)[1].split('\r\n ').map((word) => Buffer.from(/^=\?UTF-8\?B\?(.*)\?=$/.exec(word)[1], 'base64').toString()).join('');
    assert.equal(subject, mail.subject);
    assert.ok(head.split('\r\n').every((line) => line.length <= 78), head);
    assert.equal(Buffer.from(body, 'base64').toString(), '.\r\nThe disk is full\r\n');
  });

  test('also with the older way to log in, or without a login', async () => {
    script = { EHLO: '250-hello\r\n250 AUTH LOGIN\r\n', AUTH: '334 VXNlcm5hbWU6\r\n', bWU: '334 UGFzc3dvcmQ6\r\n', 'bWU=': '334 UGFzc3dvcmQ6\r\n', [Buffer.from('hüsh').toString('base64')]: '235 welcome\r\n' };
    await send();
    assert.equal(received.at(-2), 'DATA');
    received = [];
    await send({ user: '' });
    assert.equal(received[1], 'MAIL FROM:<a@b.c>');
  });

  test('says what went wrong', async () => {
    script.AUTH = '535-5.7.8 Wrong password.\r\n535 5.7.8 Try again.\r\n';
    await assert.rejects(send(), /^Error: The mail server refuses the login: 535-5\.7\.8 Wrong password\. 5\.7\.8 Try again\.$/);
    script = { RCPT: '550 unknown\r\n' };
    received = [];
    await assert.rejects(send({ user: '' }), /refuses x@y\.z: 550 unknown/);
    await assert.rejects(send(), /does not offer a login with a password without encryption/);
    await assert.rejects(send({ security: 'starttls' }), /does not offer STARTTLS/);
    assert.ok(!received.some((line) => line.startsWith('AUTH')), 'the password is never sent without encryption');
    await assert.rejects(send({ security: 'tls' }), /does not use TLS on port \d+\. Choose STARTTLS/);
    script = { greeting: null };
    await assert.rejects(sendMail({ host: '127.0.0.1', port, security: 'starttls', from: 'a@b.c', to: ['x@y.z'] }, mail, AbortSignal.timeout(100)), /does not answer on port \d+\. If this is port 465, choose TLS/);
    await assert.rejects(send({ port: 1 }), /Nothing answers/);
  });

  test('a plain subject stays readable', () => {
    assert.match(mailText({ from: 'a@b.c', to: ['x@y.z'], subject: 'Backup failed: app', text: 'x' }), /\r\nSubject: Backup failed: app\r\n/);
  });
});

describe('what is sent when', () => {
  let store;
  let notifier;
  let jobId;
  const add = (events, more = {}) => store.saveChannel(null, { name: `${events} ${store.channels().length}`, type: 'webhook', config: { host: 'x' }, secrets: { url: `${base}/${events}` }, events, ...more });
  /** Lets a run end that started a minute ago. */
  const run = (status, { error = null, trigger = 'schedule', warnings = [], kind = 'backup', bytes = null } = {}) => {
    const id = store.createRun({ jobId, destinationId: 1, name: 'App', kind, trigger });
    for (const warning of warnings) store.addLog(id, 'warning', warning);
    store.addLog(id, 'info', 'Not worth mentioning');
    store.updateRun(id, { status, error, bytes, started_at: Date.now() - 60_000, finished_at: Date.now() });
    notifier.ended(store.run(id));
    return id;
  };
  const sent = async (count) => {
    await until(() => requests.length >= count && !notifier.sending.size);
    assert.equal(requests.length, count);
    return requests.map(({ path, body }) => `${path} ${body.title}: ${body.message}`);
  };

  beforeEach(() => {
    store = new Store(openDatabase(':memory:'), { seal: JSON.stringify, open: JSON.parse });
    const destinationId = store.saveDestination(null, { name: 'NAS', type: 'nfs', config: {}, secrets: {} });
    jobId = store.saveJob(null, { name: 'App', folder: 'app', project: 'app', path: '/a', extraPaths: [], volumeMode: 'project', volumes: [], excludes: [], containers: 'stop', format: 'archive', destinationId, schedule: null, keep: 1 });
    notifier = new Notifier({ store });
  });

  test('everyone hears what they asked for', async () => {
    add('failures');
    add('problems');
    add('all');
    run('success', { bytes: 1_500_000 });
    assert.deepEqual(await sent(1), ['/all Backup successful: App: 1.5 MB in 1 min']);
    requests = [];
    run('warning', { warnings: ['One', 'Two'] });
    assert.deepEqual((await sent(2)).sort(), ['/all Backup completed with warnings: App: One\n\nTwo', '/problems Backup completed with warnings: App: One\n\nTwo']);
    requests = [];
    run('failed', { error: 'Broken.', kind: 'restore', trigger: 'manual' });
    assert.deepEqual((await sent(3))[0].replace(/^\S+ /, ''), 'Restore failed: App: Broken.');
    run('cancelled');
    await sleep(50);
    assert.equal(requests.length, 3);
  });

  test('a frequent backup does not repeat itself', async () => {
    add('problems');
    run('failed', { error: 'NAS is off.' });
    run('failed', { error: 'NAS is off.' });
    await sent(1);
    run('failed', { error: 'NAS is full.' });
    await sent(2);
    run('failed', { error: 'NAS is full.', trigger: 'manual' });
    await sent(3);
    run('success');
    const last = run('failed', { error: 'NAS is full.' });
    await sent(4); // it had worked in between
    store.updateRun(last, { finished_at: Date.now() - 13 * 3_600_000 });
    run('failed', { error: 'NAS is full.' });
    await sent(5);
  });

  test('messages wait until they can be sent, in order, and also across a restart', async () => {
    const id = add('problems');
    const other = add('failures', { secrets: { url: `${base}/other` } });
    const online = () => (answer = () => ({}));
    answer = () => (requests.at(-1).path === '/other' ? {} : { status: 503 });
    run('failed', { error: 'First.' });
    await until(() => store.channel(id).error);
    assert.match(store.channel(id).error, /Service Unavailable \(503\)/);
    assert.equal(store.channel(other).error, null, 'channels do not wait for each other');
    await until(() => !store.nextMessage(other));
    run('failed', { error: 'Second.' });
    await sleep(50);
    assert.equal(requests.filter((r) => r.path === '/problems').length, 1, 'not before the next attempt is due');
    await notifier.stop();

    requests = [];
    online();
    store.setChannelResult(id, { error: 'x', attempts: 1, retryAt: Date.now() - 1 });
    store.db.exec('UPDATE messages SET created_at = created_at - 600000');
    notifier = new Notifier({ store });
    notifier.start();
    const texts = await sent(2);
    assert.match(texts[0], /First\.\n\nThis was on Dec|This was on /);
    assert.match(texts[1], /Second\./);
    assert.deepEqual([store.channel(id).error, store.channel(id).attempts, store.nextMessage(id)], [null, 0, null]);
    await notifier.stop();
  });

  test('old messages are given up, and a test goes out at once', async () => {
    const id = add('problems');
    store.addMessage(id, { title: 'Old', text: 'x', status: 'failed' });
    store.db.exec('UPDATE messages SET created_at = created_at - 25 * 3600000');
    store.setChannelResult(id, { error: 'x', attempts: 9, retryAt: Date.now() + 60_000 });
    assert.deepEqual(await notifier.test(id), { ok: true, error: null });
    await until(() => !store.nextMessage(id));
    assert.deepEqual(requests.map((r) => r.body.title), ['Composure can reach you']);
    assert.equal(store.channel(id).error, null);
    answer = () => ({ status: 404 });
    assert.equal((await notifier.test(id)).ok, false);
    assert.match(store.channel(id).error, /404/);
  });

  test('a sign of life is sent from the start, and is no place for messages', async () => {
    const id = add('all', { type: 'heartbeat', secrets: { url: `${base}/ping` } });
    run('failed', { error: 'x' });
    notifier.stuck({ kind: 'backup', name: 'App' }, 'x');
    assert.equal(store.nextMessage(id), null);
    assert.equal(requests.length, 0);
    notifier.start();
    await until(() => requests.length);
    assert.deepEqual([requests[0].method, requests[0].path], ['GET', '/ping']);
    await notifier.stop();
  });
});
