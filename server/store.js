// All SQL lives here. Rows come out as plain objects with JSON columns parsed.

import { randomUUID } from 'node:crypto';

const JSON_COLUMNS = {
  destinations: ['config', 'test'],
  jobs: ['extra_paths', 'volumes', 'excludes'],
  runs: ['params', 'containers'],
  backups: ['manifest'],
  channels: ['config'],
  messages: ['content'],
};

const camel = (key) => key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

function parse(table, row) {
  if (!row) return null;
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    out[camel(key)] = JSON_COLUMNS[table].includes(key) && value !== null ? JSON.parse(value) : value;
  }
  return out;
}

export class Store {
  constructor(db, secretBox) {
    this.db = db;
    this.secretBox = secretBox;
    this.statements = new Map();
  }

  sql(text) {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, (statement = this.db.prepare(text)));
    return statement;
  }

  // ---------- Settings and sessions ----------

  setting(key) {
    return this.sql('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
  }

  setSetting(key, value) {
    this.sql('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  addSession(tokenHash, expiresAt) {
    this.sql('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    this.sql('INSERT INTO sessions (token_hash, expires_at) VALUES (?, ?)').run(tokenHash, expiresAt);
  }

  hasSession(tokenHash) {
    return Boolean(this.sql('SELECT 1 FROM sessions WHERE token_hash = ? AND expires_at > ?').get(tokenHash, Date.now()));
  }

  deleteSession(tokenHash) {
    this.sql('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  // ---------- Destinations and sources ----------

  #destination(row) {
    const destination = parse('destinations', row);
    if (destination) {
      destination.hasSecrets = destination.secrets !== null;
      destination.hasPasswords = destination.passwords !== null;
      delete destination.secrets;
      delete destination.passwords;
    }
    return destination;
  }

  destinations() {
    return this.#places('destination');
  }

  sources() {
    return this.#places('source');
  }

  #places(role) {
    return this.sql('SELECT * FROM destinations WHERE role = ? ORDER BY name COLLATE NOCASE').all(role).map((row) => this.#destination(row));
  }

  destination(id) {
    return this.#destination(this.sql("SELECT * FROM destinations WHERE id = ? AND role = 'destination'").get(id));
  }

  source(id) {
    return this.#destination(this.sql("SELECT * FROM destinations WHERE id = ? AND role = 'source'").get(id));
  }

  /** Decrypted credentials of either; only for connecting, never for the browser. */
  destinationSecrets(id) {
    const row = this.sql('SELECT secrets FROM destinations WHERE id = ?').get(id);
    return row?.secrets ? this.secretBox.open(row.secrets) : {};
  }

  /** The passwords of a destination: the current one, and those that older backups may have. */
  destinationPasswords(id) {
    const row = this.sql('SELECT passwords FROM destinations WHERE id = ?').get(id);
    return row?.passwords ? this.secretBox.open(row.passwords) : [];
  }

  #seal(secrets) {
    return Object.keys(secrets).length ? this.secretBox.seal(secrets) : null;
  }

  saveDestination(id, { role = 'destination', name, type, config, secrets, passwords = [] }) {
    const values = [name, type, JSON.stringify(config), this.#seal(secrets), this.#seal(passwords)];
    if (id) {
      this.sql('UPDATE destinations SET name = ?, type = ?, config = ?, secrets = ?, passwords = ?, test = NULL WHERE id = ?').run(...values, id);
      return id;
    }
    return Number(
      this.sql('INSERT INTO destinations (name, type, config, secrets, passwords, role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(...values, role, Date.now()).lastInsertRowid,
    );
  }

  /** Remembers the host key seen on the first connection. */
  saveHostKey(id, hostKey) {
    const config = JSON.parse(this.sql('SELECT config FROM destinations WHERE id = ?').get(id).config);
    if (!config.hostKey) this.sql('UPDATE destinations SET config = ? WHERE id = ?').run(JSON.stringify({ ...config, hostKey }), id);
  }

  setDestinationTest(id, test) {
    this.sql('UPDATE destinations SET test = ? WHERE id = ?').run(test && JSON.stringify(test), id);
  }

  deleteDestination(id) {
    this.sql('DELETE FROM destinations WHERE id = ?').run(id);
  }

  /** Passwords that some backups have, but no destination: their jobs had their own, or they were entered to restore them. */
  otherPasswords() {
    const sealed = this.setting('other_passwords');
    try {
      return sealed ? this.secretBox.open(sealed) : [];
    } catch {
      return []; // SECRET_KEY has changed. Whoever restores such a backup is asked for its password.
    }
  }

  rememberPassword(password) {
    this.setSetting('other_passwords', this.secretBox.seal([password, ...this.otherPasswords().filter((other) => other !== password)]));
  }

  // ---------- Jobs ----------

  #job(row) {
    const job = parse('jobs', row);
    if (job) {
      job.hasPassword = job.password !== null;
      delete job.password;
    }
    return job;
  }

  jobs() {
    return this.sql('SELECT * FROM jobs ORDER BY name COLLATE NOCASE').all().map((row) => this.#job(row));
  }

  job(id) {
    return this.#job(this.sql('SELECT * FROM jobs WHERE id = ?').get(id));
  }

  /** The password that only this job's new backups get, or null. */
  jobPassword(id) {
    const row = this.sql('SELECT password FROM jobs WHERE id = ?').get(id);
    return row?.password ? this.secretBox.open(row.password) : null;
  }

  saveJob(id, job) {
    if (job.password) this.rememberPassword(job.password); // its backups can outlive the job, and this password
    const values = [
      job.name, job.project, job.path, JSON.stringify(job.extraPaths), job.volumeMode, JSON.stringify(job.volumes),
      JSON.stringify(job.excludes), job.containers, job.format, job.sourceId ?? null, job.destinationId, job.folder, job.schedule, job.keep,
      job.password ? this.secretBox.seal(job.password) : null,
    ];
    if (id) {
      this.sql(
        `UPDATE jobs SET name = ?, project = ?, path = ?, extra_paths = ?, volume_mode = ?, volumes = ?,
         excludes = ?, containers = ?, format = ?, source_id = ?, destination_id = ?, folder = ?, schedule = ?, keep = ?, password = ? WHERE id = ?`,
      ).run(...values, id);
      return id;
    }
    return Number(
      this.sql(
        `INSERT INTO jobs (name, project, path, extra_paths, volume_mode, volumes, excludes, containers, format,
         source_id, destination_id, folder, schedule, keep, password, uid, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(...values, randomUUID(), Date.now()).lastInsertRowid,
    );
  }

  deleteJob(id) {
    this.sql('DELETE FROM jobs WHERE id = ?').run(id);
  }

  // ---------- Runs ----------

  createRun({ jobId = null, backupId = null, sourceId = null, destinationId, name, kind, trigger, params = null }) {
    return Number(
      this.sql(
        `INSERT INTO runs (job_id, backup_id, source_id, destination_id, name, kind, trigger, status, params, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
      ).run(jobId, backupId, sourceId, destinationId, name, kind, trigger, params && JSON.stringify(params), Date.now()).lastInsertRowid,
    );
  }

  /** Sets the given columns, e.g. updateRun(1, { status: 'running', started_at: 0 }). Keys come from the code, never from requests. */
  updateRun(id, columns) {
    const keys = Object.keys(columns);
    const values = keys.map((key) =>
      columns[key] !== null && JSON_COLUMNS.runs.includes(key) ? JSON.stringify(columns[key]) : columns[key],
    );
    this.sql(`UPDATE runs SET ${keys.map((key) => `${key} = ?`).join(', ')} WHERE id = ?`).run(...values, id);
  }

  run(id) {
    return parse('runs', this.sql('SELECT * FROM runs WHERE id = ?').get(id));
  }

  runs({ jobId = null, limit = 50 } = {}) {
    const rows = jobId
      ? this.sql('SELECT * FROM runs WHERE job_id = ? ORDER BY id DESC LIMIT ?').all(jobId, limit)
      : this.sql('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map((row) => parse('runs', row));
  }

  /** The backups that were started, or due, in a period. */
  backupRunsBetween(from, to) {
    return this.sql("SELECT * FROM runs WHERE kind = 'backup' AND created_at >= ? AND created_at < ? ORDER BY id").all(from, to).map((row) => parse('runs', row));
  }

  activeRuns() {
    return this.sql("SELECT * FROM runs WHERE status IN ('queued', 'running') ORDER BY id").all().map((row) => parse('runs', row));
  }

  lastRun(jobId, kind) {
    return parse('runs', this.sql('SELECT * FROM runs WHERE job_id = ? AND kind = ? ORDER BY id DESC LIMIT 1').get(jobId, kind));
  }

  /** How many backups of a job were completed after a time. */
  completedSince(jobId, time) {
    return this.sql("SELECT count(*) AS n FROM runs WHERE job_id = ? AND kind = 'backup' AND status IN ('success', 'warning') AND created_at > ?").get(jobId, time).n;
  }

  /** The last run of a job that there was a notification about, unless one has succeeded since. */
  lastReported(jobId) {
    const run = parse('runs', this.sql('SELECT * FROM runs WHERE job_id = ? AND reported IS NOT NULL ORDER BY id DESC LIMIT 1').get(jobId));
    return run && !this.sql("SELECT 1 FROM runs WHERE job_id = ? AND status = 'success' AND id > ? LIMIT 1").get(jobId, run.id) ? run : null;
  }

  /** Directories of failed runs that may still hold an incomplete backup. */
  leftovers(jobId, destinationId) {
    return this.sql("SELECT id, folder, dir FROM runs WHERE job_id = ? AND destination_id = ? AND leftover = 1 AND status <> 'running'").all(jobId, destinationId);
  }

  addLog(runId, level, message) {
    this.sql('INSERT INTO run_log (run_id, at, level, message) VALUES (?, ?, ?, ?)').run(runId, Date.now(), level, message);
  }

  log(runId, after = 0) {
    return this.sql('SELECT id, at, level, message FROM run_log WHERE run_id = ? AND id > ? ORDER BY id LIMIT 2000').all(runId, after);
  }

  /** Keeps the newest runs per job. Runs with leftovers stay until those are cleaned up. */
  trimRuns(keep = 100) {
    this.sql(
      `DELETE FROM runs WHERE leftover = 0 AND id IN (
         SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY job_id ORDER BY id DESC) AS n FROM runs) WHERE n > ?)`,
    ).run(keep);
  }

  // ---------- Notifications ----------

  #channel(row) {
    const channel = parse('channels', row);
    if (channel) {
      channel.hasSecrets = channel.secrets !== null;
      delete channel.secrets;
    }
    return channel;
  }

  channels() {
    return this.sql('SELECT * FROM channels ORDER BY name COLLATE NOCASE').all().map((row) => this.#channel(row));
  }

  channel(id) {
    return this.#channel(this.sql('SELECT * FROM channels WHERE id = ?').get(id));
  }

  channelSecrets(id) {
    const row = this.sql('SELECT secrets FROM channels WHERE id = ?').get(id);
    return row?.secrets ? this.secretBox.open(row.secrets) : {};
  }

  saveChannel(id, { name, type, config, secrets, events }) {
    const values = [name, type, JSON.stringify(config), this.#seal(secrets), events];
    if (id) {
      this.sql('UPDATE channels SET name = ?, type = ?, config = ?, secrets = ?, events = ?, error = NULL, attempts = 0, retry_at = 0 WHERE id = ?').run(...values, id);
      return id;
    }
    return Number(this.sql('INSERT INTO channels (name, type, config, secrets, events, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(...values, Date.now()).lastInsertRowid);
  }

  /** Remembers whether the last attempt to send something worked. */
  setChannelResult(id, { error = null, attempts = 0, retryAt = 0 } = {}) {
    this.sql('UPDATE channels SET error = ?, attempts = ?, retry_at = ? WHERE id = ?').run(error, attempts, retryAt, id);
  }

  deleteChannel(id) {
    this.sql('DELETE FROM channels WHERE id = ?').run(id);
  }

  addMessage(channelId, content) {
    this.sql('INSERT INTO messages (channel_id, content, created_at) VALUES (?, ?, ?)').run(channelId, JSON.stringify(content), Date.now());
  }

  nextMessage(channelId) {
    return parse('messages', this.sql('SELECT * FROM messages WHERE channel_id = ? ORDER BY id LIMIT 1').get(channelId));
  }

  deleteMessage(id) {
    this.sql('DELETE FROM messages WHERE id = ?').run(id);
  }

  // ---------- Backups ----------

  addBackup({ destinationId, jobId, folder, dir, createdAt, bytes, manifest }) {
    this.sql(
      `INSERT INTO backups (destination_id, job_id, folder, dir, created_at, bytes, manifest) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (destination_id, folder, dir) DO UPDATE SET job_id = excluded.job_id, bytes = excluded.bytes, manifest = excluded.manifest`,
    ).run(destinationId, jobId, folder, dir, createdAt, bytes, JSON.stringify(manifest));
  }

  backup(id) {
    return parse('backups', this.sql('SELECT * FROM backups WHERE id = ?').get(id));
  }

  backups({ jobId = null, destinationId = null } = {}) {
    const rows = jobId
      ? this.sql('SELECT * FROM backups WHERE job_id = ? ORDER BY created_at DESC').all(jobId)
      : this.sql('SELECT * FROM backups WHERE destination_id = ? ORDER BY folder, created_at DESC').all(destinationId);
    return rows.map((row) => parse('backups', row));
  }

  backupStats() {
    const byKey = (column) =>
      new Map(
        this.sql(`SELECT ${column} AS id, count(*) AS count, sum(bytes) AS bytes, max(created_at) AS latest FROM backups GROUP BY ${column}`)
          .all()
          .map((row) => [row.id, { count: row.count, bytes: row.bytes, latest: row.latest }]),
      );
    return { byJob: byKey('job_id'), byDestination: byKey('destination_id') };
  }

  deleteBackup(id) {
    this.sql('DELETE FROM backups WHERE id = ?').run(id);
  }

  /** Replaces the list of a job's backups at its destination with what the worker found there. */
  setJobBackups(job, found) {
    const known = new Map(
      this.backups({ jobId: job.id })
        .filter((b) => b.destinationId === job.destinationId && b.folder === job.folder)
        .map((b) => [b.dir, b.id]),
    );
    for (const { folder, dir, manifest } of found) {
      known.delete(dir);
      this.addBackup({
        destinationId: job.destinationId, jobId: job.id, folder, dir, manifest,
        createdAt: Date.parse(manifest.createdAt),
        bytes: manifest.bytes,
      });
    }
    for (const id of known.values()) this.deleteBackup(id);
  }

  /** Makes the list of a destination's backups match what a scan found there. */
  syncBackups(destinationId, found) {
    const jobIds = new Map(this.jobs().map((job) => [job.uid, job.id]));
    const known = new Map(this.backups({ destinationId }).map((b) => [`${b.folder}/${b.dir}`, b.id]));
    let added = 0;
    for (const { folder, dir, manifest } of found) {
      if (!known.delete(`${folder}/${dir}`)) added += 1;
      this.addBackup({
        destinationId, folder, dir, manifest,
        jobId: jobIds.get(manifest.jobUid) ?? null,
        createdAt: Date.parse(manifest.createdAt),
        bytes: manifest.bytes,
      });
    }
    for (const id of known.values()) this.deleteBackup(id);
    return { found: found.length, added, removed: known.size };
  }
}
