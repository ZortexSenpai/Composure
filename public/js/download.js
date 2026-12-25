// Downloading a backup. The server gets the file ready first, and the browser then loads it like any other file.

import { progressText } from './activity.js';
import { missingPassword } from './encryption.js';
import { origins } from './restore.js';
import { api, button, dialog, fmtBytes, form, h, toast } from './util.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves once the download is in one of the states. */
async function reach(id, states, wait, onProgress = () => {}) {
  for (;;) {
    const download = await api('GET', `downloads/${id}`).catch((err) => {
      if (err.status === 0) return { state: 'unknown' }; // the connection may come back
      throw err;
    });
    if (states.includes(download.state)) return download;
    onProgress(download.progress);
    await sleep(wait);
  }
}

/** The browser only knows that a download has failed, but not why. */
async function explainFailure(id, name) {
  const { state, error } = await reach(id, ['done', 'failed', 'cancelled'], 5000);
  if (state !== 'failed') return;
  dialog((close) => [
    h('h2', {}, 'The download has failed'),
    h('p', {}, `${name} is not complete. If your browser has kept it, delete it.`),
    h('div', { class: 'alert error' }, error),
    h('div', { class: 'actions' }, button('Close', close)),
  ]);
}

export function downloadDialog(backup, destination) {
  const password = missingPassword();
  const archive = backup.format === 'archive';
  const isCopied = ['ssh', 's3'].includes(destination.type);
  let waitingFor = null; // the download that is being prepared

  const prepare = async (el, id) => {
    const bar = h('progress', { 'aria-label': 'Progress' });
    const text = h('span', { class: 'muted' }, 'Connecting to the destination');
    el.replaceChildren(
      h('h2', {}, `Preparing ${backup.jobName}`),
      h('div', { class: 'progress', role: 'status' }, bar, text),
      h('p', { class: 'muted' }, 'The download starts by itself. Keep this page open until then.'),
      h('div', { class: 'actions' }, button('Cancel', () => el.close())));
    const { state, error, name } = await reach(id, ['ready', 'failed', 'cancelled'], 500, (progress) => {
      if (!progress) return;
      text.textContent = progressText(progress);
      if (progress.total) Object.assign(bar, { max: progress.total, value: Math.min(progress.done, progress.total) });
    });
    if (!waitingFor) return; // closed in the meantime
    waitingFor = null;
    if (state === 'ready') {
      h('a', { href: `api/downloads/${id}/file`, download: name }).click();
      el.close();
      toast('The download has started');
      explainFailure(id, name).catch(() => {});
      return;
    }
    el.replaceChildren(
      h('h2', {}, `Download ${backup.jobName}`),
      h('div', { class: 'alert error', role: 'alert' }, error),
      h('div', { class: 'actions' }, button('Close', () => el.close())));
  };

  const el = dialog((close) => {
    const start = form(
      {
        submit: 'Download',
        save: async () => {
          const { id } = await password.send(`backups/${backup.id}/download`);
          waitingFor = id;
          prepare(el, id).catch((err) => {
            el.close();
            toast(err.message, { error: true });
          });
        },
      },
      h('p', {}, `You get one .tar file of about ${fmtBytes(backup.bytes)}. ${archive ? 'It contains a compressed archive for each folder and volume.' : 'It contains the files of every folder and volume.'}`),
      isCopied && h('p', {}, `Composure first copies the backup from "${destination.name}" to the Docker host. That needs ${fmtBytes(backup.bytes)} of free space there, and can take a while.`),
      backup.encrypted && h('div', { class: 'alert warning' }, 'The backup is decrypted for the download. Anyone who gets the file can read everything in it, including the passwords in .env files.'),
      password.field,
    );
    start.querySelector('[type=submit]').after(h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel'));
    return [h('h2', {}, `Download ${backup.jobName}`), h('p', { class: 'muted' }, origins(backup)), start];
  });
  el.addEventListener('close', () => {
    if (waitingFor) api('DELETE', `downloads/${waitingFor}`).catch(() => {});
    waitingFor = null;
  });
}
