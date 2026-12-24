// Translates between cron expressions and the simple choices in the form.

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const WEEKDAY_OPTIONS = [1, 2, 3, 4, 5, 6, 0].map((day) => [String(day), WEEKDAYS[day]]);

/** { kind: 'off' | 'daily' | 'weekly' | 'monthly' | 'custom', time, weekday, day, cron } */
export function parseSchedule(cron) {
  const out = { kind: 'custom', time: '03:00', weekday: '0', day: '1', cron: cron ?? '' };
  if (!cron) return { ...out, kind: 'off' };
  const match = /^(\d{1,2}) (\d{1,2}) (\*|\d{1,2}) \* (\*|[0-7])$/.exec(cron);
  if (!match) return out;
  const [, minute, hour, day, weekday] = match;
  out.time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
  if (day === '*' && weekday === '*') return { ...out, kind: 'daily' };
  if (day === '*') return { ...out, kind: 'weekly', weekday: String(Number(weekday) % 7) };
  if (weekday === '*') return { ...out, kind: 'monthly', day };
  return out;
}

export function buildSchedule({ kind, time, weekday, day, cron }) {
  if (kind === 'off') return '';
  if (kind === 'custom') return cron;
  const [hour, minute] = time.split(':').map(Number);
  return `${minute} ${hour} ${kind === 'monthly' ? Number(day) : '*'} * ${kind === 'weekly' ? weekday : '*'}`;
}

export function describeSchedule(cron) {
  const { kind, time, weekday, day } = parseSchedule(cron);
  if (kind === 'off') return 'Only when started by hand';
  if (kind === 'daily') return `Every day at ${time}`;
  if (kind === 'weekly') return `Every ${WEEKDAYS[weekday]} at ${time}`;
  if (kind === 'monthly') return `Every month on day ${day} at ${time}`;
  return `Cron: ${cron}`;
}
