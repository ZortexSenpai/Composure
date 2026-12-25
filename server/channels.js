// The services that notifications can be sent to. Each one checks its form and sends a message.
//
// A message is { status, title, text, name, kind, at }. The status is "failed", "warning", "success"
// or "test". Addresses that anyone could use to send messages are secrets, like passwords.

import { badRequest } from './errors.js';
import { sendMail } from './mail.js';

export const EVENTS = ['failures', 'problems', 'all'];

const clip = (text, length) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

function line(value, label, { required = true, max = 500 } = {}) {
  const text = String(value ?? '').trim();
  if (required && !text) throw badRequest(`${label} is missing`);
  if (text.length > max) throw badRequest(`${label} is too long`);
  if (/[\x00-\x1f\x7f]/.test(text)) throw badRequest(`${label} contains invalid characters`);
  return text;
}

function address(value, label) {
  const url = URL.parse(value);
  if (!url || !/^https?:$/.test(url.protocol)) throw badRequest(`${label} must be an address that starts with https:// or http://`);
  return url;
}

/** An address that is a secret itself. Only its host is shown later. */
function secretAddress(value, saved, label) {
  const text = line(value, label, { required: !saved.url, max: 2000 });
  const url = text ? address(text, label).href : saved.url;
  return { config: { host: new URL(url).host }, secrets: { url } };
}

const MAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+$/;

// ---------- HTTP ----------

/** The reason that a service gives for refusing a message. */
function reason(body) {
  try {
    const { description, errorDescription, message, error } = JSON.parse(body);
    return [description, errorDescription, message, error].find((text) => typeof text === 'string' && text) ?? '';
  } catch {
    return '';
  }
}

/** Errors never contain the address: it may be a secret. */
async function request(url, { signal, ...options }) {
  const { host } = new URL(url);
  let res;
  let body;
  try {
    res = await fetch(url, { ...options, signal });
    body = await res.text();
  } catch (err) {
    const { code, message } = err.cause ?? err;
    if (err.name === 'TimeoutError') throw new Error(`${host} does not answer`);
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') throw new Error(`"${host}" cannot be found`);
    if (code === 'ECONNREFUSED') throw new Error(`Nothing answers at ${host}`);
    throw new Error(`The connection to ${host} failed: ${message || code}`);
  }
  if (res.status >= 300 && res.status < 400) throw new Error(`${host} redirects to another address. Enter that one.`);
  if (!res.ok) throw new Error(`${host} answered: ${clip(reason(body) || res.statusText || 'an error', 300)} (${res.status})`);
}

const post = (url, body, signal, headers = {}) =>
  // Following a redirect would turn this into a GET, and the message would be lost without an error.
  request(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });

// ---------- The services ----------

const COLORS = { failed: 0xd1242f, warning: 0xbf8700, success: 0x1a7f37, test: 0x0969da };

export const CHANNELS = {
  ntfy: {
    input(input, old, saved) {
      const url = address(line(input.url, 'Address of the topic'), 'Address of the topic');
      const topic = url.pathname.replace(/^\/|\/$/g, '');
      if (!/^[-_A-Za-z0-9]{1,64}$/.test(topic)) throw badRequest('Address of the topic must end with the name of the topic, like https://ntfy.sh/my-backups');
      const token = line(input.token, 'Access token', { required: false });
      const config = { url: `${url.origin}/${topic}` };
      if (input.removeToken) return { config, secrets: {} };
      if (!token && saved.token && url.origin !== new URL(old.url).origin) throw badRequest('Enter the access token again, because the address has changed');
      return { config, secrets: token ? { token } : saved };
    },
    send({ url, token }, { status, title, text }, signal) {
      const { origin, pathname } = new URL(url);
      return post(origin, {
        topic: pathname.slice(1), title, message: text,
        priority: { failed: 4, success: 2 }[status] ?? 3,
        tags: [{ failed: 'x', warning: 'warning', success: 'white_check_mark', test: 'wave' }[status]],
      }, signal, token ? { authorization: `Bearer ${token}` } : {});
    },
  },

  discord: {
    input: (input, _, saved) => secretAddress(input.url, saved, 'Webhook URL'),
    send: ({ url }, { status, title, text }, signal) => {
      const plain = (s) => s.replace(/[\\*_~`|]/g, '\\$&');
      return post(url, { content: `**${plain(title)}**`, embeds: [{ description: plain(text), color: COLORS[status] }], allowed_mentions: { parse: [] } }, signal);
    },
  },

  telegram: {
    input(input, _, saved) {
      const token = line(input.token, 'Bot token', { required: !saved.token });
      if (token && !/^\d+:[\w-]+$/.test(token)) throw badRequest('Bot token must look like 123456:ABC-DEF');
      const chat = line(input.chat, 'Chat ID');
      if (!/^(-?\d+|@\w+)$/.test(chat)) throw badRequest('Chat ID must be a number, or the @name of a channel');
      return { config: { chat }, secrets: { token: token || saved.token } };
    },
    send: ({ token, chat }, { title, text }, signal) =>
      post(`https://api.telegram.org/bot${token}/sendMessage`, { chat_id: chat, text: `${title}\n\n${text}`, link_preview_options: { is_disabled: true } }, signal),
  },

  email: {
    input(input, old, saved) {
      const security = input.security;
      if (!['starttls', 'tls', 'none'].includes(security)) throw badRequest('Choose an encryption');
      const config = {
        host: line(input.host, 'Mail server'),
        port: Number(input.port || { starttls: 587, tls: 465, none: 25 }[security]),
        security,
        user: line(input.user, 'User', { required: false }),
        from: line(input.from, 'From'),
        to: line(input.to, 'To').split(/[\s,;]+/).filter(Boolean),
      };
      if (!/^[A-Za-z0-9_][A-Za-z0-9._:-]*$/.test(config.host)) throw badRequest('Mail server must be a host name or an IP address');
      if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw badRequest('Port must be a number from 1 to 65535');
      const invalid = [config.from, ...config.to].find((mail) => !MAIL.test(mail));
      if (invalid) throw badRequest(`"${invalid}" is not an email address`);
      if (!config.user) return { config, secrets: {} };
      const password = typeof input.password === 'string' ? input.password : '';
      if (!password && !saved.password) throw badRequest('Password is missing');
      if (!password && (config.host !== old.host || config.port !== old.port)) throw badRequest('Enter the password again, because the mail server has changed');
      return { config, secrets: { password: password || saved.password } };
    },
    send: (server, { title, text }, signal) => sendMail(server, { subject: title, text: `${text}\n` }, signal),
  },

  webhook: {
    input: (input, _, saved) => secretAddress(input.url, saved, 'Address'),
    // "title", "message" and "priority" are what Gotify expects.
    send: ({ url }, { title, text, ...more }, signal) =>
      post(url, { title, message: text, priority: { failed: 8, success: 2 }[more.status] ?? 5, ...more }, signal),
  },

  /** Not for messages: it is called every minute, so that another service notices when Composure is gone. */
  heartbeat: {
    input: (input, _, saved) => secretAddress(input.url, saved, 'Address'),
    send: ({ url }, _, signal) => request(url, { signal }),
  },
};

/** Checks a form. `existing` and `saved` are what is stored so far; an empty secret means "keep the saved one". */
export function channelInput(input, existing, saved = {}) {
  const type = existing?.type ?? input.type;
  if (!Object.hasOwn(CHANNELS, type)) throw badRequest('Choose a service');
  const events = type === 'heartbeat' ? 'all' : input.events;
  if (!EVENTS.includes(events)) throw badRequest('Choose what to be notified about');
  return { name: line(input.name, 'Name', { max: 60 }), type, events, ...CHANNELS[type].input(input, existing?.config ?? {}, saved) };
}
