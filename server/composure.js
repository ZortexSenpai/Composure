// Puts the parts together. Used by index.js, the tests and the development server.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { Auth } from './auth.js';
import { openDatabase } from './db.js';
import { Docker } from './docker.js';
import { Hosts, removeStaleLogins } from './hosts.js';
import { Runner } from './runner.js';
import { Scheduler } from './scheduler.js';
import { createSecretBox } from './secrets.js';
import { Store } from './store.js';
import { Workers } from './worker.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export async function startComposure(config) {
  const db = openDatabase(join(config.dataDir, 'composure.db'));
  const store = new Store(db, createSecretBox(config));
  if (!store.setting('instance')) store.setSetting('instance', randomUUID());
  const docker = new Docker(config.docker);
  const workers = new Workers(docker, { image: config.workerImage, instance: store.setting('instance') });
  const hosts = new Hosts({ store, docker });
  const runner = new Runner({ store, hosts, workers, version });
  const scheduler = new Scheduler({ store, runner });
  const auth = await Auth.create({ store, adminPassword: config.adminPassword, disabled: config.disableAuth });
  const handler = createApp({ store, hosts, runner, scheduler, auth, version, publicDir: fileURLToPath(new URL('../public', import.meta.url)) });

  const server = createServer((req, res) => {
    handler(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.keepAliveTimeout = 65_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  scheduler.start();
  await removeStaleLogins();
  const recovered = runner.recover();

  return {
    server, store, runner, scheduler, recovered, version,
    async stop() {
      scheduler.stop();
      server.close();
      server.closeAllConnections();
      await runner.stop();
      db.close();
    },
  };
}
