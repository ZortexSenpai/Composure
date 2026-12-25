// What ran and what is going to run in a month, by day. Days and times are those of the
// server's time zone (TZ), as in the schedules.

import { parseCron, runsOn } from './cron.js';
import { badRequest } from './errors.js';

const two = (n) => String(n).padStart(2, '0');
const dateOf = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const timeOf = (d) => `${two(d.getHours())}:${two(d.getMinutes())}`;

// Of several runs on a day, the calendar shows the result that needs attention most.
const IMPORTANCE = ['success', 'cancelled', 'warning', 'failed', 'queued', 'running'];

/** One entry for all runs of a job on a day, so that a backup every few minutes takes one line. */
const entry = (job, times, more) => ({ jobId: job.id, name: job.name, at: times[0].getTime(), time: timeOf(times[0]), last: timeOf(times.at(-1)), count: times.length, ...more });

function finished(runs, jobs) {
  const byJob = Map.groupBy(runs, (run) => run.jobId);
  return [...byJob].map(([jobId, mine]) => {
    const shown = mine.reduce((a, b) => (IMPORTANCE.indexOf(b.status) >= IMPORTANCE.indexOf(a.status) ? b : a));
    return entry(jobs.get(jobId), mine.map((run) => new Date(run.createdAt)), { status: shown.status, runId: shown.id });
  });
}

/**
 * The weeks, from Monday to Sunday, that the month ("2026-12", or null for the current one) is in.
 * Up to now, days hold what has run; after that, what is scheduled.
 */
export function calendar(store, month, now = new Date()) {
  const [, year, number] = /^(20\d\d)-(0[1-9]|1[0-2])$/.exec(month ?? dateOf(now).slice(0, 7)) ?? [];
  if (!year) throw badRequest('Expected a month like 2026-12');
  const day = new Date(Number(year), Number(number) - 1, 1);
  const end = new Date(Number(year), Number(number), 1);
  day.setDate(1 - ((day.getDay() + 6) % 7));
  end.setDate(1 + ((8 - end.getDay()) % 7));

  const jobs = new Map(store.jobs().map((job) => [job.id, job]));
  const scheduled = [...jobs.values()].filter((job) => job.schedule).map((job) => ({ job, cron: parseCron(job.schedule) }));
  const runs = Map.groupBy(store.backupRunsBetween(day.getTime(), end.getTime()), (run) => dateOf(new Date(run.createdAt)));
  const days = [];
  for (; day < end; day.setDate(day.getDate() + 1)) {
    const date = dateOf(day);
    const planned = scheduled
      .map(({ job, cron }) => ({ job, times: runsOn(cron, day).filter((time) => time > now) }))
      .filter(({ times }) => times.length)
      .map(({ job, times }) => entry(job, times, { status: null, runId: null }));
    const entries = [...finished(runs.get(date) ?? [], jobs), ...planned];
    days.push({ date, entries: entries.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name)) });
  }
  return { month: `${year}-${number}`, today: dateOf(now), days };
}
