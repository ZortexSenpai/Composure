import { refresh } from './app.js';
import { api, button, fmtBytes, fmtDate, fmtDuration, fmtTime, h, relative, statusIcon, statusLabel } from './util.js';

const KIND = { backup: 'Backup', restore: 'Restore' };

const duration = (run) => (run.startedAt ? fmtDuration((run.finishedAt ?? Date.now()) - run.startedAt) : '–');

export function progressText({ label, done, total }) {
  if (!total) return label;
  return `${label}: ${fmtBytes(Math.min(done, total))} of ${fmtBytes(total)}`;
}

export function runsTable(runs, { showName = true } = {}) {
  if (!runs.length) return h('p', { class: 'empty' }, 'Nothing has run yet.');
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, h('span', { class: 'sr-only' }, 'Status')), showName && h('th', {}, 'Name'), h('th', {}, 'Type'),
      h('th', {}, 'Started'), h('th', { class: 'num' }, 'Duration'), h('th', { class: 'num' }, 'Size'), h('th', {}, 'Result'))),
    h('tbody', {}, runs.map((run) =>
      h('tr', {},
        h('td', { class: 'icon' }, statusIcon(run.status)),
        showName && h('td', {}, run.name),
        h('td', {}, KIND[run.kind], run.trigger === 'schedule' && h('span', { class: 'muted' }, ', scheduled')),
        h('td', { class: 'nowrap' }, relative(run.startedAt ?? run.createdAt)),
        h('td', { class: 'num nowrap' }, duration(run)),
        h('td', { class: 'num nowrap' }, fmtBytes(run.bytes)),
        h('td', {}, h('a', { href: `#/runs/${run.id}`, class: run.status === 'failed' ? 'clamp bad' : 'clamp' }, run.error ?? statusLabel(run.status))))))));
}

export const activityPage = () => ({
  tab: 'activity',
  live: true,
  load: () => api('GET', 'runs'),
  render: (_, runs) => [h('h1', {}, 'Activity'), h('section', { class: 'card' }, runsTable(runs))],
});

export const runPage = (id) => ({
  tab: 'activity',
  live: true,
  load: () => api('GET', `runs/${id}`),
  render: (state, run) => {
    const running = run.status === 'running';
    const job = state.jobs.find((j) => j.id === run.jobId);
    return [
      h('div', { class: 'title' },
        h('h1', {}, `${KIND[run.kind]} of `, job ? h('a', { href: `#/jobs/${job.id}` }, run.name) : run.name),
        (run.status === 'queued' || (running && run.kind === 'backup')) &&
          button('Cancel', async () => {
            await api('POST', `runs/${id}/cancel`);
            await refresh();
          })),
      h('section', { class: 'card' },
        h('p', { class: 'run-status' }, statusIcon(run.status), h('strong', {}, statusLabel(run.status)),
          h('span', { class: 'muted' }, run.startedAt ? `${fmtDate(run.startedAt)}, ${duration(run)}` : 'Waits until the current run has ended')),
        run.error && h('div', { class: 'alert error' }, run.error),
        running && run.progress && h('div', { class: 'progress' },
          h('progress', run.progress.total ? { max: run.progress.total, value: Math.min(run.progress.done, run.progress.total) } : {}),
          h('span', { class: 'muted' }, progressText(run.progress))),
        h('ol', { class: 'log' }, run.log.map((line) => h('li', { class: line.level }, h('time', {}, fmtTime(line.at)), h('span', {}, line.message))))),
    ];
  },
});
