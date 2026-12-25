// Backups on their way to the browser. A worker gets everything ready first, so that problems can
// still be explained on the page. It sends the data once the browser asks for the file.

import { once } from 'node:events';
import { slug } from '../worker/names.js';
import { conflict, notFound } from './errors.js';
import { Cancelled } from './worker.js';

const ENDED = ['done', 'failed', 'cancelled'];

export class Downloads {
  /**
   * `run` starts the worker for a backup, with options as for Workers.run(). A download that nobody
   * has asked about for `patience` ms is given up; browsers let pages in the background ask once a minute.
   */
  constructor(run, { patience = 180_000 } = {}) {
    Object.assign(this, { run, patience });
    this.all = new Map();
    this.lastId = Date.now(); // starting from 1, a page could take another download for its own after a restart
  }

  /** The backups that are being downloaded. They must not be deleted. */
  get backups() {
    return [...this.all.values()].filter((d) => !ENDED.includes(d.state)).map((d) => d.backup);
  }

  start(backup) {
    const download = {
      id: (this.lastId += 1),
      backup,
      name: `${slug(backup.manifest.jobName)}-${backup.dir.slice(0, 20)}.tar`,
      state: 'preparing', // then ready, sending, and one of ENDED
      progress: null, error: null, size: null, sent: 0,
      controller: new AbortController(),
    };
    this.all.set(download.id, download);
    download.ended = this.#follow(download);
    return this.show(download.id);
  }

  async #follow(download) {
    const { signal } = download.controller;
    try {
      const { bytes } = await this.run(download.backup, {
        signal,
        onEvent: (event, { proceed }) => {
          if (event.type === 'progress') download.progress = { label: event.label, done: event.done, total: event.total };
          else if (event.type === 'log') download.progress = { label: event.message };
          else if (event.type === 'ready') Object.assign(download, { state: 'ready', size: event.size, proceed });
        },
        output: async (chunk) => {
          download.sent += chunk.length;
          if (!download.res.write(chunk)) await once(download.res, 'drain', { signal });
        },
      });
      if (bytes !== download.sent) throw new Error('The end of the file got lost on its way from the worker');
      download.res.end();
      download.state = 'done';
    } catch (err) {
      download.state = err instanceof Cancelled ? 'cancelled' : 'failed';
      download.error = err.message;
      if (download.state === 'failed') console.error(`Download of ${download.name}: ${err.message}`);
      // Without a proper end, the browser notices that the file is not complete.
      download.res?.destroy();
    }
    this.#after(download, () => this.all.delete(download.id));
  }

  /** Does something when nobody has asked about the download for a while. */
  #after(download, action) {
    clearTimeout(download.timer);
    download.timer = setTimeout(action, this.patience).unref();
  }

  #find(id) {
    const download = this.all.get(id);
    if (!download) throw notFound('This download does not exist any more. Start it again from the list of backups.');
    return download;
  }

  /** How a download is going. */
  show(id) {
    const download = this.#find(id);
    const { state, progress, error, name, size } = download;
    if (state === 'preparing' || state === 'ready') this.#after(download, () => this.cancel(id));
    return { id, state, progress, error, name, size };
  }

  /** Sends the file, whose headers have been written already. */
  async send(id, res) {
    const download = this.#find(id);
    download.res = res;
    res.on('close', () => {
      // The browser may leave as soon as it has everything.
      if (download.sent !== download.size) download.controller.abort();
    });
    await download.proceed();
  }

  /** What the browser has to know about the file before it is sent, which happens only once. */
  open(id) {
    const download = this.#find(id);
    if (download.state !== 'ready') throw conflict('This file can be downloaded only once. Start the download again from the list of backups.');
    download.state = 'sending';
    clearTimeout(download.timer);
    return { name: download.name, size: download.size };
  }

  async cancel(id) {
    const download = this.#find(id);
    download.controller.abort();
    await download.ended;
  }

  async stop() {
    for (const download of this.all.values()) download.controller.abort();
    await Promise.all([...this.all.values()].map((download) => download.ended));
  }
}
