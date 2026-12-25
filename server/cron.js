// Five-field cron expressions (minute hour day-of-month month day-of-week) in the
// server's time zone (TZ).

import { badRequest } from './errors.js';

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 }, // 0 and 7 are Sunday
];

function parseField(text, { name, min, max }) {
  const values = new Set();
  for (const part of text.split(',')) {
    const match = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!match) throw badRequest(`Schedule: "${part}" is not valid for the ${name}`);
    const step = match[3] === undefined ? 1 : Number(match[3]);
    const from = match[1] === undefined ? min : Number(match[1]);
    // "5/15" means "from 5 on, every 15", like "5-59/15".
    const to = match[2] !== undefined ? Number(match[2]) : match[1] === undefined || match[3] !== undefined ? max : from;
    if (step < 1 || from < min || to > max || from > to) throw badRequest(`Schedule: "${part}" is out of range for the ${name}`);
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return values;
}

export function parseCron(expression) {
  const parts = String(expression).trim().split(/\s+/);
  if (parts.length !== 5) throw badRequest('Schedule: a cron expression needs five fields, e.g. "0 3 * * *"');
  const [minutes, hours, days, months, weekdays] = parts.map((part, i) => parseField(part, FIELDS[i]));
  if (weekdays.has(7)) weekdays.add(0);
  const sorted = (set) => [...set].sort((a, b) => a - b);
  return {
    minutes: sorted(minutes),
    hours: sorted(hours),
    days,
    months,
    weekdays,
    // As in cron: with both day fields restricted, a day matching either one counts.
    anyDay: parts[2].startsWith('*') || parts[4].startsWith('*'),
  };
}

/**
 * All runs on the day that starts at `day`, in order. Every matching wall-clock time runs once: a time
 * skipped by the switch to summer time runs right after the gap, a repeated one runs the first time.
 */
export function runsOn(cron, day) {
  if (!cron.months.has(day.getMonth() + 1)) return [];
  const inDays = cron.days.has(day.getDate());
  const inWeekdays = cron.weekdays.has(day.getDay());
  if (cron.anyDay ? !(inDays && inWeekdays) : !(inDays || inWeekdays)) return [];
  const times = cron.hours.flatMap((hour) =>
    cron.minutes.map((minute) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute).getTime()));
  return [...new Set(times)].sort((a, b) => a - b).map((time) => new Date(time));
}

/** The first run after `after`, or null if there is none (e.g. 31 February). */
export function nextRun(expression, after = new Date()) {
  const cron = parseCron(expression);
  const day = new Date(after.getFullYear(), after.getMonth(), after.getDate());
  // Leap days can be up to eight years apart (around 2100).
  for (let i = 0; i < 366 * 8 + 2; i += 1, day.setDate(day.getDate() + 1)) {
    const next = runsOn(cron, day).find((time) => time > after);
    if (next) return next;
  }
  return null;
}
