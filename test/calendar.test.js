process.env.TZ = 'Europe/Berlin';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calendar } from '../server/calendar.js';

const NOW = new Date('2026-12-25T12:00:00');
const at = (text) => new Date(text).getTime();

/** The calendar of some jobs ([name, schedule]) and runs ([job id, time, status]). */
function show({ jobs, runs = [], month = '2026-12', now = NOW }) {
  const all = runs.map(([jobId, time, status], i) => ({ id: i + 1, jobId, createdAt: at(time), status }));
  const store = {
    jobs: () => jobs.map(([name, schedule], i) => ({ id: i + 1, name, schedule })),
    backupRunsBetween: (from, to) => all.filter((run) => run.createdAt >= from && run.createdAt < to),
  };
  const { days, ...rest } = calendar(store, month, now);
  const text = ({ time, name, count, last, status, runId }) => `${time} ${name}${count > 1 ? ` x${count} until ${last}` : ''}${status ? ` ${status} #${runId}` : ''}`;
  return { ...rest, dates: days.map((d) => d.date), on: (date) => days.find((d) => d.date === date).entries.map(text) };
}

test('shows whole weeks from Monday to Sunday', () => {
  const december = show({ jobs: [] });
  assert.equal(december.month, '2026-12');
  assert.equal(december.today, '2026-12-25');
  assert.deepEqual([december.dates[0], december.dates.at(-1), december.dates.length], ['2026-11-30', '2027-01-03', 35]);
  const february = show({ jobs: [], month: '2027-02' }); // starts on a Monday and has four weeks
  assert.deepEqual([february.dates[0], february.dates.at(-1)], ['2027-02-01', '2027-02-28']);
  const august = show({ jobs: [], month: '2027-08' }); // starts on a Sunday
  assert.deepEqual([august.dates[0], august.dates.at(-1)], ['2027-07-26', '2027-09-05']);
  assert.equal(show({ jobs: [], month: null }).month, '2026-12', 'the current month without one');
  for (const month of ['2026-13', '2026-1', '1999-01', 'x']) assert.throws(() => show({ jobs: [], month }), /month like/);
});

test('shows what is scheduled from now on, in order', () => {
  const { on } = show({ jobs: [['Nextcloud', '0 3 * * *'], ['Paperless', '30 2 * * 0'], ['By hand', '']] });
  assert.deepEqual(on('2026-12-24'), [], 'nothing is made up for the past');
  assert.deepEqual(on('2026-12-25'), [], '03:00 is over');
  assert.deepEqual(on('2026-12-26'), ['03:00 Nextcloud']);
  assert.deepEqual(on('2026-12-27'), ['02:30 Paperless', '03:00 Nextcloud']);
  assert.deepEqual(on('2027-01-03'), ['02:30 Paperless', '03:00 Nextcloud'], 'also in the days of the next month');
});

test('takes one line for frequent backups', () => {
  const { on } = show({ jobs: [['Database', '*/15 * * * *']] });
  assert.deepEqual(on('2026-12-26'), ['00:00 Database x96 until 23:45']);
  assert.deepEqual(on('2026-12-25'), ['12:15 Database x47 until 23:45'], 'only what is still to come');
});

test('shows what has run, with the result that needs attention', () => {
  const { on } = show({
    jobs: [['Nextcloud', '0 3 * * *'], ['Database', '0 */6 * * *']],
    runs: [
      [1, '2026-12-24T03:00:02', 'success'],
      [2, '2026-12-24T06:00:01', 'success'], [2, '2026-12-24T12:00:01', 'failed'], [2, '2026-12-24T18:00:01', 'warning'],
      [2, '2026-12-25T11:59:00', 'running'],
      [1, '2026-10-01T03:00:00', 'failed'],
    ],
  });
  assert.deepEqual(on('2026-12-24'), ['03:00 Nextcloud success #1', '06:00 Database x3 until 18:00 failed #3']);
  assert.deepEqual(on('2026-12-25'), ['11:59 Database running #5', '18:00 Database'], 'today has both');
});

test('is right on days when the clock changes', () => {
  const now = new Date('2027-01-01T00:00:00');
  const jobs = [['Daily', '30 2 * * *'], ['Hourly', '0 * * * *']];
  const march = show({ jobs, month: '2027-03', now });
  assert.equal(march.dates.filter((d) => d.startsWith('2027-03')).length, 31);
  assert.deepEqual(march.on('2027-03-28'), ['00:00 Hourly x23 until 23:00', '03:30 Daily'], '02:30 does not exist');
  const october = show({ jobs, month: '2027-10', now });
  assert.deepEqual(october.on('2027-10-31'), ['00:00 Hourly x24 until 23:00', '02:30 Daily']);
});
