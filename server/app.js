import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { DockerError } from './docker.js';
import { HttpError, badRequest, conflict, notFound } from './errors.js';
import { findProjects } from './projects.js';
import { destinationInput, fingerprint, jobInput, restoreInput } from './validate.js';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
};

const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; " +
  "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** Loads the static frontend into memory (it is small) with ETags. */
function loadStatic(dir) {
  const files = new Map();
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const path = join(d, name);
      if (statSync(path).isDirectory()) walk(path);
      else {
        const body = readFileSync(path);
        files.set(`/${relative(dir, path).split(sep).join('/')}`, {
          body,
          type: CONTENT_TYPES[extname(name)] ?? 'application/octet-stream',
          etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`,
        });
      }
    }
  };
  walk(dir);
  files.set('/', files.get('/index.html'));
  return files;
}

function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
}

async function readJson(req, limit = 256 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw badRequest('Invalid JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw badRequest('Expected a JSON object');
  return body;
}

/** Turns a violated UNIQUE constraint into a message for the form. */
function unique(what, action) {
  try {
    return action();
  } catch (err) {
    if (/UNIQUE constraint failed/.test(err.message)) throw conflict(`There is already a ${what} with this name`);
    throw err;
  }
}

/** @param {{store: object, docker: object, runner: object, scheduler: object, auth: object, version: string, publicDir: string}} deps */
export function createApp({ store, docker, runner, scheduler, auth, version, publicDir }) {
  const staticFiles = loadStatic(publicDir);

  const find = (what, row) => {
    if (!row) throw notFound(`This ${what} does not exist any more`);
    return row;
  };
  const destination = (id) => find('destination', store.destination(id));
  const job = (id) => find('backup', store.job(id));
  const backup = (id) => find('backup', store.backup(id));

  const showDestination = (d) => ({ ...d, fingerprint: fingerprint(d.config.hostKey) });
  const showRun = (run) => run && { ...run, containers: undefined, progress: runner.progress(run.id) };
  const showBackup = ({ manifest, ...b }) => ({
    ...b,
    format: manifest.format,
    jobName: manifest.jobName,
    host: manifest.host,
    project: manifest.project,
    parts: manifest.parts.map(({ kind, name, path, file, files, size, bytes }) => ({ kind, name, path, file, files, size, bytes })),
  });

  const open = {
    'GET /healthz': () => ({ ok: true }),
    'GET /api/session': ({ req }) => ({ setup: auth.needsSetup, authenticated: auth.isAuthenticated(req) }),
    'POST /api/setup': async ({ req, body }) => ({ cookie: await auth.setup(req, body.password) }),
    'POST /api/login': async ({ req, body }) => ({ cookie: await auth.login(req, body.password) }),
  };

  const routes = {
    'POST /api/logout': ({ req }) => ({ cookie: auth.logout(req) }),
    'POST /api/password': async ({ req, body }) => ({ cookie: await auth.changePassword(req, body) }),

    /** Everything the pages show apart from Docker's projects and single runs. */
    'GET /api/state': () => {
      const stats = store.backupStats();
      return {
        version,
        ready: runner.ready,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        fixedPassword: auth.fixed,
        destinations: store.destinations().map((d) => ({ ...showDestination(d), backups: stats.byDestination.get(d.id) ?? null })),
        jobs: store.jobs().map((j) => ({
          ...j,
          next: scheduler.next(j.id),
          lastRun: showRun(store.lastRun(j.id, 'backup')),
          backups: stats.byJob.get(j.id) ?? null,
        })),
        active: store.activeRuns().map(showRun),
      };
    },

    'GET /api/docker': async () => {
      try {
        const [containers, volumes, info] = await Promise.all([docker.containers(), docker.volumes(), docker.info()]);
        return {
          ok: true,
          host: info.Name,
          version: info.ServerVersion,
          projects: findProjects(containers, volumes),
          volumes: volumes.map((v) => v.Name).sort(),
        };
      } catch (err) {
        return { ok: false, error: err.message, projects: [], volumes: [] };
      }
    },

    'POST /api/destinations': async ({ body }) => {
      const { name, type, config, secrets } = await destinationInput(body, null);
      const id = unique('destination', () => store.saveDestination(null, { name, type, config, secrets }));
      return showDestination(destination(id));
    },
    'PUT /api/destinations/:id': async ({ id, body }) => {
      const existing = destination(id);
      if (runner.isBusy({ destinationId: id })) throw conflict('Wait until the current run to this destination has ended');
      // Unreadable after SECRET_KEY has changed. Entering them again must still be possible.
      let saved = {};
      try {
        saved = store.destinationSecrets(id);
      } catch {
        // fall through: destinationInput asks for whatever is missing
      }
      const input = await destinationInput(body, existing, saved);
      unique('destination', () => store.saveDestination(id, input));
      return showDestination(destination(id));
    },
    'DELETE /api/destinations/:id': ({ id }) => {
      const { name } = destination(id);
      const users = store.jobs().filter((j) => j.destinationId === id);
      if (users.length) throw conflict(`"${name}" is still used by ${users.map((j) => `"${j.name}"`).join(', ')}`);
      if (runner.isBusy({ destinationId: id })) throw conflict('Wait until the current run to this destination has ended');
      store.deleteDestination(id);
    },
    'POST /api/destinations/:id/test': async ({ id }) => {
      destination(id);
      return runner.testDestination(id);
    },
    'POST /api/destinations/:id/scan': async ({ id }) => {
      destination(id);
      if (runner.isBusy({ destinationId: id })) throw conflict('Wait until the current run to this destination has ended');
      return runner.scanDestination(id);
    },

    'POST /api/jobs': ({ body }) => {
      const input = jobInput(body, { destinations: store.destinations() });
      const id = unique('backup', () => store.saveJob(null, input));
      scheduler.refresh();
      return job(id);
    },
    'PUT /api/jobs/:id': ({ id, body }) => {
      job(id);
      if (runner.isBusy({ jobId: id })) throw conflict('Wait until the current run of this backup has ended');
      const input = jobInput(body, { destinations: store.destinations() });
      unique('backup', () => store.saveJob(id, input));
      scheduler.refresh();
      return job(id);
    },
    'DELETE /api/jobs/:id': ({ id }) => {
      job(id);
      if (runner.isBusy({ jobId: id })) throw conflict('Wait until the current run of this backup has ended');
      store.deleteJob(id);
      scheduler.refresh();
    },
    'POST /api/jobs/:id/run': ({ id }) => ({ run: runner.startBackup(job(id)) }),

    'GET /api/runs': ({ params }) => store.runs({ jobId: Number(params.get('job')) || null, limit: 100 }).map(showRun),
    'GET /api/runs/:id': ({ id, params }) => ({
      ...showRun(find('run', store.run(id))),
      log: store.log(id, Number(params.get('after')) || 0),
    }),
    'POST /api/runs/:id/cancel': ({ id }) => runner.cancel(id),

    'GET /api/backups': ({ params }) => {
      const jobId = Number(params.get('job')) || null;
      const destinationId = Number(params.get('destination')) || null;
      if (!jobId && !destinationId) throw badRequest('Expected job or destination');
      return store.backups({ jobId, destinationId }).map(showBackup);
    },
    'POST /api/backups/:id/restore': ({ id, body }) => {
      const target = backup(id);
      return { run: runner.startRestore(target, restoreInput(body, target.manifest)) };
    },
    'DELETE /api/backups/:id': ({ id }) => runner.deleteBackup(backup(id)),
  };

  function match(table, method, path) {
    if (table[`${method} ${path}`]) return { route: table[`${method} ${path}`] };
    const [, prefix, id, rest = ''] = /^(\/api\/[a-z]+)\/(\d{1,15})(\/[a-z]+)?$/.exec(path) ?? [];
    const route = prefix && table[`${method} ${prefix}/:id${rest}`];
    return route ? { route, id: Number(id) } : null;
  }

  async function handleApi(req, res, url) {
    let found = match(open, req.method, url.pathname);
    if (!found) {
      if (!auth.isAuthenticated(req)) throw new HttpError(401, 'Log in first');
      found = match(routes, req.method, url.pathname);
    }
    if (!found) throw notFound('Not found');
    // Browsers send this content type cross-site only after a CORS preflight, which this server
    // never approves. With the SameSite cookie, other sites cannot trigger any changes.
    if (req.method !== 'GET' && !(req.headers['content-type'] ?? '').startsWith('application/json')) {
      throw new HttpError(415, 'Expected Content-Type: application/json');
    }
    const body = req.method === 'GET' ? null : await readJson(req);
    const result = (await found.route({ req, id: found.id, params: url.searchParams, body })) ?? { ok: true };
    if (result.cookie) sendJson(res, 200, { ok: true }, { 'set-cookie': result.cookie });
    else sendJson(res, 200, result);
  }

  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;

    if (path.startsWith('/api/') || path === '/healthz') {
      try {
        await handleApi(req, res, url);
      } catch (err) {
        const status = err instanceof HttpError ? err.status : err instanceof DockerError ? 502 : 500;
        if (status === 500) console.error(`${req.method} ${path}: ${err.stack}`);
        sendJson(res, status, { error: err.message });
      }
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { ...SECURITY_HEADERS, allow: 'GET, HEAD' });
      res.end();
      return;
    }
    const file = staticFiles.get(path);
    if (!file) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'content-type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const headers = { ...SECURITY_HEADERS, 'content-type': file.type, etag: file.etag, 'cache-control': 'no-cache' };
    if (file.type.startsWith('text/html')) headers['content-security-policy'] = CSP;
    if (req.headers['if-none-match'] === file.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': file.body.length });
    res.end(req.method === 'HEAD' ? undefined : file.body);
  };
}
