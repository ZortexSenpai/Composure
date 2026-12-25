// Tells people how backups went. Messages wait in the database until they have been sent: when a
// backup fails, the network is often down for them too.

import { formatBytes } from '../worker/report.js';
import { CHANNELS } from './channels.js';

const MINUTE = 60_000;
const TIMEOUT = 20_000;
const RETRY = [1, 5, 15, 30, 60]; // minutes until the next attempt
const EXPIRES = 24 * 60 * MINUTE;
/** A backup that fails every few minutes for the same reason is mentioned only this often. */
const REPEAT = 12 * 60 * MINUTE;
const MAX_TEXT = 1500;

const KIND = { backup: 'Backup', restore: 'Restore' };
const RESULT = { success: 'successful', warning: 'completed with warnings', failed: 'failed' };
const WANTED = { failures: ['failed'], problems: ['failed', 'warning'], all: ['failed', 'warning', 'success'] };
const dateFormat = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });

function duration(ms) {
  const minutes = Math.round(ms / MINUTE);
  if (minutes < 1) return 'less than a minute';
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export class Notifier {
  constructor({ store, channels = CHANNELS }) {
    Object.assign(this, { store, channels });
    this.sending = new Map(); // channel ID → promise
    this.controller = new AbortController();
    this.timer = null;
  }

  /** Sends what is waiting, and from now on a sign of life every minute. */
  start() {
    if (this.controller.signal.aborted) return;
    this.timer = setInterval(() => this.#tick(), MINUTE);
    this.#tick();
  }

  /** What has not been sent by now is sent after the next start. */
  async stop() {
    clearInterval(this.timer);
    this.controller.abort();
    await Promise.all(this.sending.values());
  }

  // ---------- What to say ----------

  /** A run has ended. */
  ended(run) {
    const { id, kind, name, status, error } = run;
    if (!RESULT[status]) return; // cancelled
    const text = this.#clip({
      failed: () => error,
      warning: () => this.store.log(id).filter((l) => l.level === 'warning').map((l) => l.message).join('\n\n'),
      success: () => [run.bytes !== null && formatBytes(run.bytes), `in ${duration(run.finishedAt - run.startedAt)}`].filter(Boolean).join(' '),
    }[status]());
    if (status !== 'success' && run.trigger === 'schedule') {
      const last = this.store.lastReported(run.jobId);
      if (last?.status === status && last.reported === text && Date.now() - last.finishedAt < REPEAT) return;
    }
    this.store.updateRun(id, { reported: text });
    this.#add({ status, kind, name, title: `${KIND[kind]} ${RESULT[status]}: ${name}`, text });
  }

  /** A run cannot start its containers again, and may go on trying for a long time. */
  stuck({ kind, name }, text) {
    this.#add({ status: 'failed', kind, name, title: `Containers still stopped: ${name}`, text: this.#clip(text) });
  }

  #clip(text) {
    return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
  }

  #add(message) {
    const wanting = this.store.channels().filter((c) => c.type !== 'heartbeat' && WANTED[c.events].includes(message.status));
    for (const { id } of wanting) this.store.addMessage(id, { ...message, at: new Date().toISOString() });
    for (const { id } of wanting) this.#deliver(id);
  }

  // ---------- Sending ----------

  async #send(id, message) {
    const { type, config } = this.store.channel(id);
    await this.channels[type].send({ ...config, ...this.store.channelSecrets(id) }, message, AbortSignal.any([this.controller.signal, AbortSignal.timeout(TIMEOUT)]));
  }

  #tick() {
    for (const { id, type } of this.store.channels()) {
      if (type === 'heartbeat') this.#once(id, () => this.#beat(id));
      else this.#deliver(id);
    }
  }

  #deliver(id) {
    this.#once(id, () => this.#empty(id));
  }

  /** One thing at a time per channel, so that messages stay in order. Channels do not wait for each other. */
  #once(id, action) {
    if (this.sending.has(id) || this.controller.signal.aborted) return;
    this.sending.set(id, action().catch((err) => console.error(err)).finally(() => this.sending.delete(id)));
  }

  async #beat(id) {
    const error = await this.#attempt(id);
    // Only changes, instead of writing to the disk every minute.
    if (error !== null && (error || null) !== this.store.channel(id)?.error) this.store.setChannelResult(id, { error: error || null });
  }

  /** Sends the waiting messages of a channel until one fails. */
  async #empty(id) {
    for (;;) {
      const channel = this.store.channel(id);
      const message = channel && this.store.nextMessage(id);
      if (!message || channel.retryAt > Date.now()) return;
      const { content, createdAt } = message;
      if (Date.now() - createdAt > EXPIRES) {
        console.error(`Gave up sending "${content.title}" to "${channel.name}"`);
        this.store.deleteMessage(message.id);
        continue;
      }
      if (Date.now() - createdAt > 5 * MINUTE) content.text += `\n\nThis was on ${dateFormat.format(createdAt)}.`;
      const error = await this.#attempt(id, content);
      if (error === null) return;
      if (error) {
        const attempts = channel.attempts + 1;
        const wait = RETRY[Math.min(attempts, RETRY.length) - 1] * MINUTE;
        console.error(`Cannot send a notification to "${channel.name}": ${error}`);
        // The timer may fire a moment early.
        return this.store.setChannelResult(id, { error, attempts, retryAt: Date.now() + wait - 5000 });
      }
      this.store.deleteMessage(message.id);
      this.store.setChannelResult(id);
    }
  }

  /** Resolves to "" if it worked, to the reason if not, and to null if Composure is being stopped. */
  async #attempt(id, message) {
    try {
      await this.#send(id, message);
      return '';
    } catch (err) {
      return this.controller.signal.aborted ? null : err.message;
    }
  }

  /** Sends a message at once, whether or not others are waiting. */
  async test(id) {
    const { name } = this.store.channel(id);
    const error = await this.#attempt(id, {
      status: 'test', kind: 'test', name, title: 'Composure can reach you', text: `This is a test of the notification "${name}".`, at: new Date().toISOString(),
    });
    if (this.store.channel(id)) this.store.setChannelResult(id, { error: error || null });
    if (!error) this.#deliver(id);
    return { ok: !error, error: error || null };
  }
}
