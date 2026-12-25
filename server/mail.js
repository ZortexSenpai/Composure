// Sends an email through an SMTP server.

import { connect, isIP } from 'node:net';
import { hostname } from 'node:os';
import { connect as connectTls } from 'node:tls';
import { randomUUID } from 'node:crypto';

/** One reply, which may have several lines: "250-first", "250 last". */
const REPLY = /^(?:\d{3}-.*\r?\n)*(\d{3})(?: .*)?\r?\n/;

const base64 = (text) => Buffer.from(text).toString('base64');

/** A header with any characters (RFC 2047), in lines of at most 78 characters with its name. */
function encoded(text) {
  if (/^[\x20-\x7e]*$/.test(text) && !text.includes('=?')) return text;
  const words = [''];
  for (const char of text) {
    if (Buffer.byteLength(words.at(-1) + char) > 42) words.push('');
    words[words.length - 1] += char;
  }
  return words.map((word) => `=?UTF-8?B?${base64(word)}?=`).join('\r\n ');
}

export const mailText = ({ from, to, subject, text }) => [
  `From: Composure <${from}>`,
  `To: ${to.join(', ')}`,
  `Subject: ${encoded(subject)}`,
  `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
  `Message-ID: <${randomUUID()}@${from.split('@')[1]}>`,
  'Auto-Submitted: auto-generated',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: base64',
  '',
  ...base64(text.replace(/\r?\n/g, '\r\n')).match(/.{1,76}/g), // no line can begin with a dot
  '',
].join('\r\n');

/** Sends commands on a socket and waits for the replies. */
class Conversation {
  constructor(socket, signal) {
    this.socket = socket;
    this.received = '';
    this.failure = null;
    this.wake = () => {};
    const fail = (err) => {
      this.failure ??= err;
      this.wake();
    };
    this.listeners = {
      data: (data) => {
        this.received += data.toString('latin1');
        this.wake();
      },
      error: fail,
      close: () => fail(new Error('The mail server closed the connection')),
    };
    for (const [event, listener] of Object.entries(this.listeners)) socket.on(event, listener);
    signal.addEventListener('abort', () => socket.destroy(signal.reason), { once: true });
  }

  /** Hands the socket over to TLS. */
  release() {
    if (this.received) throw new Error('The mail server sent something before the encryption began');
    for (const [event, listener] of Object.entries(this.listeners)) this.socket.off(event, listener);
    return this.socket;
  }

  async reply() {
    for (;;) {
      const match = REPLY.exec(this.received);
      if (match) {
        this.received = this.received.slice(match[0].length);
        return { code: Number(match[1]), text: Buffer.from(match[0], 'latin1').toString('utf8').trim() };
      }
      if (this.failure) throw this.failure;
      if (this.received.length > 100_000) throw new Error('This is not a mail server');
      await new Promise((resolve) => (this.wake = resolve));
    }
  }

  /** `problem` is what a refusal means. */
  async command(line, expected, problem) {
    this.socket.write(`${line}\r\n`);
    return this.expect(expected, problem);
  }

  async expect(expected, problem) {
    const { code, text } = await this.reply();
    if (!expected.includes(code)) throw new Error(`${problem}: ${text.replace(/\r?\n\d{3}[- ]/g, ' ')}`);
    return text;
  }
}

function explain(err, { host, port, security }) {
  if (err.name === 'TimeoutError') return `${host} does not answer on port ${port}${security === 'tls' ? '' : '. If this is port 465, choose TLS'}`;
  const { code = '', message } = err;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `"${host}" cannot be found`;
  if (code === 'ECONNREFUSED') return `Nothing answers at ${host}, port ${port}`;
  if (/^(CERT_|ERR_TLS_CERT|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_)/.test(code)) return `The certificate of ${host} cannot be verified: ${message.split(';')[0]}`;
  if (code === 'EPROTO' || code.startsWith('ERR_SSL')) return `${host} does not use TLS on port ${port}${security === 'tls' ? '. Choose STARTTLS' : ''}`;
  return message || code;
}

/**
 * @param {{host: string, port: number, security: 'starttls'|'tls'|'none', user?: string, password?: string, from: string, to: string[]}} server
 * @param {{subject: string, text: string}} mail
 */
export async function sendMail(server, { subject, text }, signal) {
  const { host, port, security, user, password, from, to } = server;
  const tls = { servername: isIP(host) ? undefined : host, host };
  let socket = security === 'tls' ? connectTls({ ...tls, port }) : connect({ host, port });
  try {
    let talk = new Conversation(socket, signal);
    await talk.expect([220], 'The mail server refuses the connection');
    // An address is always acceptable here; the name of a container is not.
    const address = socket.localAddress?.replace(/^::ffff:/, '');
    const greeting = `EHLO ${!address ? hostname() : isIP(address) === 6 ? `[IPv6:${address}]` : `[${address}]`}`;
    let offers = await talk.command(greeting, [250], 'The mail server does not accept Composure');
    if (security === 'starttls') {
      if (!/^250[- ]STARTTLS\s*$/im.test(offers)) throw new Error('The mail server does not offer STARTTLS');
      await talk.command('STARTTLS', [220], 'The mail server cannot start the encryption');
      socket = connectTls({ ...tls, socket: talk.release() });
      talk = new Conversation(socket, signal);
      offers = await talk.command(greeting, [250], 'The mail server does not accept Composure');
    }
    if (user) {
      const methods = /^250[- ]AUTH[ =](.*)$/im.exec(offers)?.[1].toUpperCase().split(/\s+/) ?? [];
      const refused = 'The mail server refuses the login';
      if (methods.includes('PLAIN')) await talk.command(`AUTH PLAIN ${base64(`\0${user}\0${password}`)}`, [235], refused);
      else if (methods.includes('LOGIN')) {
        await talk.command('AUTH LOGIN', [334], refused);
        await talk.command(base64(user), [334], refused);
        await talk.command(base64(password), [235], refused);
      } else throw new Error(`The mail server does not offer a login with a password${security === 'none' ? ' without encryption' : ''}`);
    }
    await talk.command(`MAIL FROM:<${from}>`, [250], 'The mail server refuses the sender');
    for (const address of to) await talk.command(`RCPT TO:<${address}>`, [250, 251], `The mail server refuses ${address}`);
    await talk.command('DATA', [354], 'The mail server refuses the message');
    await talk.command(`${mailText({ from, to, subject, text })}.`, [250], 'The mail server refuses the message');
    socket.write('QUIT\r\n');
  } catch (err) {
    throw new Error(explain(err, server));
  } finally {
    socket.end();
    setTimeout(() => socket.destroy(), 1000).unref();
  }
}
