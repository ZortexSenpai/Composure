import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Each entry upgrades the schema by one version. Append only: released entries never change.
const MIGRATIONS = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);

  CREATE TABLE destinations (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,             -- local, s3 (only destinations) | nfs | smb | ssh
    config TEXT NOT NULL,           -- JSON, nothing secret
    secrets TEXT,                   -- encrypted JSON, see secrets.js
    test TEXT,                      -- JSON: result of the last connection test
    created_at INTEGER NOT NULL
  );

  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,       -- written into every backup, so that jobs never touch each other's backups
    name TEXT NOT NULL UNIQUE,
    folder TEXT NOT NULL,           -- where backups go, below the destination's folder
    project TEXT,                   -- Compose project name
    path TEXT,                      -- project folder on the Docker host
    extra_paths TEXT NOT NULL,      -- JSON array: more folders on the Docker host
    volume_mode TEXT NOT NULL,      -- project (all of the project's volumes) | selected
    volumes TEXT NOT NULL,          -- JSON array, for volume_mode = selected
    excludes TEXT NOT NULL,         -- JSON array of patterns
    containers TEXT NOT NULL,       -- stop | pause | keep
    format TEXT NOT NULL,           -- archive | files
    destination_id INTEGER NOT NULL REFERENCES destinations(id),
    schedule TEXT,                  -- cron expression, or NULL for manual only
    keep INTEGER NOT NULL,          -- newest backups to keep, 0 = all
    created_at INTEGER NOT NULL
  );

  CREATE TABLE runs (
    id INTEGER PRIMARY KEY,
    job_id INTEGER REFERENCES jobs(id) ON DELETE CASCADE,
    backup_id INTEGER,              -- the backup being restored
    destination_id INTEGER,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,             -- backup | restore
    trigger TEXT NOT NULL,          -- manual | schedule
    status TEXT NOT NULL,           -- queued | running | success | warning | failed | cancelled
    params TEXT,                    -- JSON: what to restore
    dir TEXT,                       -- backup directory this run writes
    leftover INTEGER NOT NULL DEFAULT 0, -- dir may hold an incomplete backup at the destination
    touched INTEGER NOT NULL DEFAULT 0,  -- a restore has begun to change data
    containers TEXT,                -- JSON: containers to start again after the run
    bytes INTEGER,
    error TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX runs_job ON runs (job_id, id);
  CREATE INDEX runs_status ON runs (status);

  CREATE TABLE run_log (
    id INTEGER PRIMARY KEY,
    run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    level TEXT NOT NULL,            -- info | warning | error
    message TEXT NOT NULL
  );
  CREATE INDEX run_log_run ON run_log (run_id, id);

  CREATE TABLE backups (
    id INTEGER PRIMARY KEY,
    destination_id INTEGER NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
    job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
    folder TEXT NOT NULL,
    dir TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    manifest TEXT NOT NULL,         -- JSON, a copy of manifest.json
    UNIQUE (destination_id, folder, dir)
  );
  CREATE INDEX backups_job ON backups (job_id, created_at);
  `,
  // The folder of a job can change, so runs remember in which one their directory is.
  `
  ALTER TABLE runs ADD COLUMN folder TEXT;
  UPDATE runs SET folder = (SELECT folder FROM jobs WHERE jobs.id = runs.job_id) WHERE dir IS NOT NULL;
  `,
  // Sources are where projects are, if not on this Docker host. They are saved like destinations.
  `
  ALTER TABLE destinations ADD COLUMN role TEXT NOT NULL DEFAULT 'destination'; -- destination | source
  ALTER TABLE jobs ADD COLUMN source_id INTEGER REFERENCES destinations(id);    -- NULL: this Docker host
  ALTER TABLE runs ADD COLUMN source_id INTEGER;  -- where the data is read, or restored to
  `,
  // Encryption of backups, and notifications.
  `
  ALTER TABLE destinations ADD COLUMN passwords TEXT; -- encrypted JSON array: for the backups, the current one first

  CREATE TABLE channels (           -- where notifications go
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,             -- see channels.js
    config TEXT NOT NULL,           -- JSON, nothing secret
    secrets TEXT,                   -- encrypted JSON
    events TEXT NOT NULL,           -- failures | problems | all
    error TEXT,                     -- why the last message could not be sent
    attempts INTEGER NOT NULL DEFAULT 0, -- failed ones in a row
    retry_at INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE messages (           -- waiting to be sent
    id INTEGER PRIMARY KEY,
    channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    content TEXT NOT NULL,          -- JSON
    created_at INTEGER NOT NULL
  );
  CREATE INDEX messages_channel ON messages (channel_id, id);

  ALTER TABLE runs ADD COLUMN reported TEXT; -- the text of the notification about it
  `,
  // A backup can have its own password instead of the one of its destination.
  'ALTER TABLE jobs ADD COLUMN password TEXT; -- encrypted, for new backups. NULL: as the destination says',
];

export function openDatabase(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  if (version > MIGRATIONS.length) {
    throw new Error(`${file} was written by a newer version of Composure (schema ${version}); update Composure to open it`);
  }
  for (let v = version; v < MIGRATIONS.length; v += 1) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db;
}
