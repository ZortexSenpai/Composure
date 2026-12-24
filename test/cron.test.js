process.env.TZ = 'Europe/Berlin';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSchedule, describeSchedule, parseSchedule } from '../public/js/schedule.js';
import { nextRun, parseCron } from '../server/cron.js';

const next = (cron, after) => {
  const d = nextRun(cron, new Date(after));
  return d && `${d.toLocaleDateString('sv')} ${d.toLocaleTimeString('sv').slice(0, 5)}`;
};

test('finds the next run', () => {
  assert.equal(next('0 3 * * *', '2026-12-24T02:59:59'), '2026-12-24 03:00');
  assert.equal(next('0 3 * * *', '2026-12-24T03:00:00'), '2026-12-25 03:00', 'never the same time again');
  assert.equal(next('*/15 * * * *', '2026-12-31T23:50:00'), '2027-01-01 00:00');
  assert.equal(next('30 4 * * 0', '2026-12-24T12:00:00'), '2026-12-27 04:30');
  assert.equal(next('30 4 * * 7', '2026-12-24T12:00:00'), '2026-12-27 04:30', '7 is Sunday too');
  assert.equal(next('0 0 29 2 *', '2026-01-01T00:00:00'), '2028-02-29 00:00');
  assert.equal(next('0 8-18/5 * * 1-5', '2026-12-25T13:30:00'), '2026-12-25 18:00');
});

test('with both day fields set, either one is enough', () => {
  assert.equal(next('0 0 1 * 1', '2026-12-24T00:00:00'), '2026-12-28 00:00');
  assert.equal(next('0 0 1 * 1', '2026-12-28T00:00:00'), '2027-01-01 00:00');
});

test('runs once on days when the clock changes', () => {
  assert.equal(next('30 2 * * *', '2027-03-28T00:00:00'), '2027-03-28 03:30', '02:30 does not exist');
  const first = nextRun('30 2 * * *', new Date('2027-10-31T00:00:00'));
  assert.equal(first.toISOString(), '2027-10-31T00:30:00.000Z', 'the first of the two 02:30');
  assert.equal(next('30 2 * * *', first), '2027-11-01 02:30');
});

test('refuses invalid expressions', () => {
  for (const cron of ['', '* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '5-1 * * * *', '*/0 * * * *', 'a * * * *', '@daily']) {
    assert.throws(() => parseCron(cron), /Schedule/, cron);
  }
  assert.equal(nextRun('0 0 31 2 *'), null);
});

test('the form understands the schedules it creates', () => {
  for (const cron of ['', '0 3 * * *', '5 23 * * 0', '30 4 12 * *', '*/10 * * * *', '0 3 1 * 1']) {
    assert.equal(buildSchedule(parseSchedule(cron)), cron);
  }
  assert.equal(describeSchedule('5 9 * * 7'), 'Every Sunday at 09:05');
  assert.equal(describeSchedule(null), 'Only when started by hand');
});
