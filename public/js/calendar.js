// A month of backups: what is scheduled, and what has run.

import { api, dialog, h, statusIcon, statusLabel } from './util.js';

const PER_DAY = 4; // more are behind a button

// Days come as "2026-12-24" in the server's time zone, so the browser's must not shift them.
const format = (options) => {
  const fmt = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' });
  return (date) => fmt.format(new Date(`${date}T00:00:00Z`));
};
const fmtMonth = format({ month: 'long', year: 'numeric' });
const fmtLong = format({ weekday: 'long', day: 'numeric', month: 'long' });
const fmtWeekday = format({ weekday: 'short' });

/** Switches between the two views of the backups. */
export const viewSwitch = (current) =>
  h('nav', { class: 'switch', 'aria-label': 'View' }, [['list', 'List', '#/'], ['calendar', 'Calendar', '#/calendar']].map(([view, label, href]) =>
    h('a', { href, 'aria-current': view === current && 'page' }, label)));

function neighbour(month, offset) {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number - 1 + offset, 1)).toISOString().slice(0, 7);
}

function entryLink(entry, onclick) {
  const { jobId, runId, name, status, time, last, count } = entry;
  const what = status ? statusLabel(status) : 'Scheduled';
  const when = count > 1 ? `${count} times from ${time} to ${last}` : `at ${time}`;
  return h('a', { class: status ? 'entry' : 'entry planned', href: runId ? `#/runs/${runId}` : `#/jobs/${jobId}`, title: `${name}: ${what.toLowerCase()} ${when}`, onclick },
    status && statusIcon(status),
    h('span', { class: 'time' }, time),
    h('span', { class: 'name' }, name),
    count > 1 && h('span', { class: 'count' }, `×${count}`),
    !status && h('span', { class: 'sr-only' }, ', scheduled'));
}

const showDay = ({ date, entries }) =>
  dialog((close) => [
    h('h2', {}, fmtLong(date)),
    h('ul', { class: 'day-list' }, entries.map((entry) => h('li', {}, entryLink(entry, close)))),
    h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn', onclick: close }, 'Close')),
  ]);

function dayCell(day, { month, today }) {
  const { date, entries } = day;
  const shown = entries.length > PER_DAY ? entries.slice(0, PER_DAY - 1) : entries;
  const hidden = entries.slice(shown.length);
  const classes = ['day', !date.startsWith(month) && 'other', date === today && 'today', !entries.length && date !== today && 'free'];
  return h('li', { class: classes.filter(Boolean).join(' ') },
    h('time', { datetime: date, 'aria-current': date === today && 'date' },
      h('span', { class: 'number', 'aria-hidden': 'true' }, Number(date.slice(8))),
      h('span', { class: 'long' }, fmtLong(date))),
    shown.map((entry) => entryLink(entry)),
    hidden.length > 0 && h('button', { type: 'button', class: 'link more', onclick: () => showDay(day) },
      hidden.some((entry) => entry.status === 'failed') && statusIcon('failed'), `${hidden.length} more`));
}

/** On phones, the month is a long list, and today may be far down. */
const showToday = () => matchMedia('(max-width: 760px)').matches && document.querySelector('.day.today:not(.other)')?.scrollIntoView({ block: 'center' });

export const calendarPage = (month, opened = false) => ({
  tab: 'backups',
  live: true,
  load: () => api('GET', `calendar${month ? `?month=${month}` : ''}`),
  render: (state, calendar) => {
    const unscheduled = state.jobs.filter((job) => !job.schedule);
    if (!opened) requestAnimationFrame(showToday);
    opened = true;
    const elsewhere = state.timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone;
    const go = (offset, label, text) => h('a', { class: 'btn', href: `#/calendar/${neighbour(calendar.month, offset)}`, 'aria-label': label }, text);
    return [
      h('div', { class: 'title' }, h('h1', {}, 'Backups'), viewSwitch('calendar'), h('a', { class: 'btn primary', href: '#/jobs/new' }, 'New backup')),
      h('section', {},
        h('div', { class: 'title month' },
          h('h2', {}, fmtMonth(`${calendar.month}-01`)),
          go(-1, 'Previous month', '‹'),
          h('a', { class: 'btn', href: '#/calendar', onclick: showToday }, 'Today'),
          go(1, 'Next month', '›')),
        h('div', { class: 'card flush calendar' },
          h('div', { class: 'weekdays', 'aria-hidden': 'true' }, calendar.days.slice(0, 7).map(({ date }) => h('span', {}, fmtWeekday(date)))),
          h('ol', { class: 'days' }, calendar.days.map((day) => dayCell(day, calendar))),
          h('p', { class: 'nothing' }, 'Nothing is scheduled and nothing has run in this month.'))),
      unscheduled.length > 0 && h('p', { class: 'muted' }, 'Without a schedule: ',
        unscheduled.map((job, i) => [i > 0 && ', ', h('a', { href: `#/jobs/${job.id}/edit` }, job.name)])),
      elsewhere && h('p', { class: 'muted' }, `Days and times are those of the server (${state.timeZone}).`),
    ];
  },
});
