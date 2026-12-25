import { progressText, runsTable } from './activity.js';
import { go, refresh } from './app.js';
import { viewSwitch } from './calendar.js';
import { downloadDialog } from './download.js';
import { undelivered } from './notifications.js';
import { restoreDialog } from './restore.js';
import { describeSchedule } from './schedule.js';
import { api, button, confirmDialog, fmtBytes, fmtDate, h, location, plural, relative, statusIcon, toast } from './util.js';

export const partLabel = (part) => ({ project: 'Project folder', folder: part.path, volume: part.name })[part.kind];

function contents(job) {
  const out = [];
  if (job.path) out.push('project folder');
  if (job.extraPaths.length) out.push(plural(job.extraPaths.length, 'more folder'));
  if (job.volumeMode === 'project') out.push('all volumes');
  else if (job.volumes.length) out.push(plural(job.volumes.length, 'volume'));
  return out.join(', ').replace(/^./, (c) => c.toUpperCase());
}

async function start(job) {
  await api('POST', `jobs/${job.id}/run`);
  await refresh();
}

function lastResult(job) {
  const run = job.lastRun;
  if (!run) return 'No backup yet';
  if (run.status === 'queued') return 'Waiting for another run to end';
  if (run.status === 'running') return run.progress ? progressText(run.progress) : 'Running…';
  const when = relative(run.finishedAt);
  if (run.status === 'failed') return [h('span', { class: 'bad' }, 'Failed '), when, h('span', { class: 'clamp' }, run.error)];
  if (run.status === 'cancelled') return ['Cancelled ', when];
  return [when, `, ${fmtBytes(run.bytes)}`, run.status === 'warning' && h('span', { class: 'warn' }, ' with warnings')];
}

const isActive = (job) => ['queued', 'running'].includes(job.lastRun?.status);

function jobRow(job, { sources, destinations }) {
  const source = sources.find((s) => s.id === job.sourceId);
  return h('li', { class: 'row' },
    statusIcon(job.lastRun?.status ?? 'none'),
    h('div', { class: 'row-main' },
      h('a', { class: 'row-title', href: `#/jobs/${job.id}` }, job.name),
      h('div', { class: 'muted' }, `${contents(job)}${source ? ` from ${source.name}` : ''} to ${destinations.find((d) => d.id === job.destinationId).name}`)),
    h('div', { class: 'row-info' }, h('div', { class: 'label' }, 'Last backup'), h('div', {}, lastResult(job))),
    h('div', { class: 'row-info' }, h('div', { class: 'label' }, 'Next backup'), h('div', {}, job.next ? relative(job.next) : h('span', { class: 'muted' }, 'Not scheduled'))),
    button('Back up now', () => start(job), { disabled: isActive(job), 'aria-label': `Back up ${job.name} now` }));
}

function firstSteps(state) {
  const step = (n, title, text, href, label, active) =>
    h('li', { class: active ? '' : 'later' }, h('span', { class: 'step' }, n), h('div', {}, h('strong', {}, title), h('p', { class: 'muted' }, text)),
      active && h('a', { class: 'btn primary', href }, label));
  const hasDestination = state.destinations.length > 0;
  return h('section', { class: 'card' }, h('ol', { class: 'steps' },
    step('1', 'Add a destination', 'An NFS or SMB share, another computer reached over SSH, an S3 bucket, or a folder on this host.', '#/destinations/new', 'Add destination', !hasDestination),
    step('2', 'Set up a backup', 'Choose a Compose project, and when to back it up.', '#/jobs/new', 'New backup', hasDestination)),
    h('p', { class: 'muted' }, 'Is the project on another computer, such as a VPS? ', h('a', { href: '#/sources/new' }, 'Add it as a source'), '.'));
}

export const backupsPage = () => ({
  tab: 'backups',
  live: true,
  load: () => api('GET', 'docker'),
  render: (state, docker) => {
    const covered = new Set(state.jobs.filter((job) => !job.sourceId).map((job) => job.project));
    const uncovered = docker.projects.filter((p) => !covered.has(p.name));
    return [
      h('div', { class: 'title' }, h('h1', {}, 'Backups'), state.jobs.length > 0 && viewSwitch('list'), state.jobs.length > 0 && h('a', { class: 'btn primary', href: '#/jobs/new' }, 'New backup')),
      !docker.ok && h('div', { class: 'alert error' }, docker.error),
      undelivered(state),
      state.jobs.length
        ? h('section', { class: 'card flush' }, h('ul', { class: 'rows' }, state.jobs.map((job) => jobRow(job, state))))
        : firstSteps(state),
      state.destinations.length > 0 && uncovered.length > 0 && h('section', {},
        h('h2', { class: 'section-title' }, 'Compose projects without a backup'),
        h('div', { class: 'card flush' }, h('ul', { class: 'rows' }, uncovered.map((p) =>
          h('li', { class: 'row' },
            h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, p.name), h('div', { class: 'muted path' }, p.path ?? 'Folder unknown')),
            h('div', { class: 'row-info muted' }, `${plural(p.containers.length, 'container')}, ${plural(p.volumes.length, 'volume')}`),
            h('a', { class: 'btn', href: `#/jobs/new?project=${encodeURIComponent(p.name)}`, 'aria-label': `Set up a backup of ${p.name}` }, 'Set up backup')))))),
    ];
  },
});

/** A table of backups with buttons to restore, download and delete them. */
export function backupsTable(backups, { sources, destinations }, empty) {
  if (!backups.length) return h('p', { class: 'empty' }, empty);
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Date'), h('th', {}, 'Contents'), h('th', { class: 'num' }, 'Size'), h('th', {}, h('span', { class: 'sr-only' }, 'Actions')))),
    h('tbody', {}, backups.map((backup) =>
      h('tr', {},
        h('td', { class: 'nowrap' }, h('div', {}, fmtDate(backup.createdAt)), h('div', { class: 'muted small' }, relative(backup.createdAt))),
        h('td', {}, h('ul', { class: 'parts' }, backup.parts.map((part) => h('li', {}, partLabel(part), h('span', { class: 'muted' }, ` ${fmtBytes(part.size)}`))))),
        h('td', { class: 'num nowrap' }, h('div', {}, fmtBytes(backup.bytes)), backup.encrypted && h('div', { class: 'muted small' }, 'Encrypted')),
        h('td', { class: 'actions-cell' },
          button('Restore…', () => restoreDialog(backup, sources)),
          button('Download…', () => downloadDialog(backup, destinations.find((d) => d.id === backup.destinationId))),
          button('Delete…', () => confirmDialog({
            title: 'Delete this backup?',
            text: `The backup of "${backup.jobName}" from ${fmtDate(backup.createdAt)} will be deleted from the destination. This cannot be undone.`,
            action: 'Delete backup',
            run: async () => {
              await api('DELETE', `backups/${backup.id}`);
              toast('Backup deleted');
              await refresh();
            },
          }), { kind: 'ghost' })))))));
}

export const jobPage = (id) => ({
  tab: 'backups',
  live: true,
  load: () => Promise.all([api('GET', `backups?job=${id}`), api('GET', `runs?job=${id}`)]),
  render: (state, [backups, runs]) => {
    const job = state.jobs.find((j) => j.id === id);
    if (!job) return h('div', { class: 'alert error' }, 'This backup does not exist any more.');
    const destination = state.destinations.find((d) => d.id === job.destinationId);
    const source = state.sources.find((s) => s.id === job.sourceId);
    const row = (label, ...value) => [h('dt', {}, label), h('dd', {}, ...value)];
    return [
      h('div', { class: 'title' }, h('h1', {}, job.name),
        h('a', { class: 'btn', href: `#/jobs/${id}/edit` }, 'Edit'),
        button('Delete…', () => confirmDialog({
          title: `Delete "${job.name}"?`,
          text: `It will no longer be backed up. Backups already made stay on "${destination.name}", and you can still restore them from its page.`,
          action: 'Delete',
          run: async () => {
            await api('DELETE', `jobs/${id}`);
            go('');
          },
        })),
        button('Back up now', () => start(job), { kind: 'primary', disabled: isActive(job) })),
      isActive(job) && h('a', { class: 'alert', href: `#/runs/${job.lastRun.id}` }, statusIcon(job.lastRun.status), h('span', {}, lastResult(job))),
      h('section', { class: 'card' }, h('dl', { class: 'facts' },
        source && row('Source', h('a', { href: `#/sources/${source.id}` }, source.name)),
        job.path && row('Project folder', h('span', { class: 'path' }, job.path)),
        job.extraPaths.length > 0 && row('More folders', job.extraPaths.map((path) => h('div', { class: 'path' }, path))),
        row('Volumes', job.volumeMode === 'project' ? `All volumes of ${job.project}` : job.volumes.join(', ') || 'None'),
        job.excludes.length > 0 && row('Excluded', h('span', { class: 'path' }, job.excludes.join(', '))),
        source?.type !== 'nfs' && source?.type !== 'smb' && row('Containers', { stop: 'Stopped during the backup', pause: 'Paused during the backup', keep: 'Keep running' }[job.containers]),
        row('Destination', h('a', { href: `#/destinations/${destination.id}` }, destination.name), ` as ${job.format === 'files' ? 'plain files' : job.hasPassword ? 'encrypted archives with their own password' : destination.config.encrypted ? 'encrypted archives' : 'compressed archives'}`),
        row('Stored in', h('span', { class: 'path' }, location(destination, job.folder))),
        row('Schedule', describeSchedule(job.schedule), job.next && h('span', { class: 'muted' }, ` – next ${fmtDate(job.next)}`)),
        row('Keep', job.keep ? `The newest ${plural(job.keep, 'backup')}` : 'All backups'))),
      h('section', {}, h('h2', { class: 'section-title' }, 'Backups'), h('div', { class: 'card' }, backupsTable(backups, state, 'There are no backups yet.'))),
      h('section', {}, h('h2', { class: 'section-title' }, 'History'), h('div', { class: 'card' }, runsTable(runs, { showName: false }))),
    ];
  },
});
