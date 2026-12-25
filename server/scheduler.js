import { nextRun } from './cron.js';

/**
 * Starts scheduled backups. Times that passed while Composure was not running are skipped,
 * so that starting it never stops containers unexpectedly.
 */
export class Scheduler {
  constructor({ store, runner }) {
    Object.assign(this, { store, runner });
    this.entries = new Map(); // job id → { schedule, next }
  }

  start() {
    this.refresh();
    this.timer = setInterval(() => this.tick(), 5_000);
  }

  stop() {
    clearInterval(this.timer);
  }

  /** Call after jobs have changed. */
  refresh(now = new Date()) {
    const jobs = new Map(this.store.jobs().filter((job) => job.schedule).map((job) => [job.id, job]));
    for (const id of this.entries.keys()) if (!jobs.has(id)) this.entries.delete(id);
    for (const { id, schedule } of jobs.values()) {
      if (this.entries.get(id)?.schedule !== schedule) this.entries.set(id, { schedule, next: nextRun(schedule, now) });
    }
  }

  tick(now = new Date()) {
    for (const [id, entry] of this.entries) {
      if (!entry.next || entry.next > now) continue;
      entry.next = nextRun(entry.schedule, now);
      try {
        this.runner.startBackup(this.store.job(id), 'schedule');
      } catch (err) {
        console.warn(`Skipped a scheduled backup: ${err.message}`);
      }
    }
  }

  next(jobId) {
    return this.entries.get(jobId)?.next?.getTime() ?? null;
  }
}
