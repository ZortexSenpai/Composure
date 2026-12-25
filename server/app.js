import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { calendar } from './calendar.js';
import { channelInput } from './channels.js';
import { DockerError } from './docker.js';
import { HttpError, badRequest, conflict, notFound } from './errors.js';
import { findProjects } from './projects.js';
import { containsItself, destinationFolder, fingerprint, jobInput, placeInput, restoreInput } from './validate.js';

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

/** Saved credentials, or undefined after SECRET_KEY has changed. Entering them again must still be possible. */
function readable(read) {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** @param {{store: object, docker: object, runner: object, scheduler: object, notifier: object, auth: object, version: string, publicDir: string}} deps */
export function createApp({ store, hosts, runner, scheduler, notifier, auth, version, publicDir }) {
  const staticFiles = loadStatic(publicDir);

  const find = (what, row) => {
    if (!row) throw notFound(`This ${what} does not exist any more`);
    return row;
  };
  const destination = (id) => find('destination', store.destination(id));
  const source = (id) => find('source', store.source(id));
  const job = (id) => find('backup', store.job(id));
  const backup = (id) => find('backup', store.backup(id));
  const channel = (id) => find('notification', store.channel(id));

  const showPlace = (d) => ({ ...d, fingerprint: fingerprint(d.config.hostKey) });
  const showRun = (run) => run && { ...run, containers: undefined, progress: runner.progress(run.id) };
  /** The source a backup was made from: null for a Docker host, undefined if there is none like it here. */
  const origin = ({ jobId, manifest: { source: made } }) => {
    if (!made) return null;
    const alike = store.sources().filter((s) => s.type === made.type && s.config.host === made.host && s.config.share === made.share);
    const used = jobId && store.job(jobId).sourceId;
    return (alike.find((s) => s.id === used) ?? alike[0])?.id;
  };
  const showBackup = ({ manifest, ...b }) => ({
    ...b,
    sourceId: origin({ jobId: b.jobId, manifest }),
    source: manifest.source ?? null,
    format: manifest.format,
    encrypted: Boolean(manifest.encryption),
    jobName: manifest.jobName,
    host: manifest.host,
    project: manifest.project,
    parts: manifest.parts.map(({ kind, name, path, file, files, size, bytes }) => ({ kind, name, path, file, files, size, bytes })),
  });

  /** The projects and volumes of a source, or of this host without one. */
  const showDocker = async (sourceId) => {
    try {
      const [containers, volumes, info] = await hosts.use(sourceId, (docker) => Promise.all([docker.containers(), docker.volumes(), docker.info()]));
      return {
        ok: true,
        host: info.Name,
        version: info.ServerVersion,
        projects: findProjects(containers, volumes),
        volumes: volumes.map((v) => v.Name).sort(),
      };
    } catch (err) {
      return { ok: false, error: err.message, connected: Boolean(err.connected), projects: [], volumes: [] };
    }
  };

  const sourceFolder = (params) => {
    const folder = (params.get('folder') ?? '').split('/').filter(Boolean);
    if (folder.some((name) => name === '..' || name === '.')) throw badRequest('Folder must not contain ".."');
    return folder.join('/');
  };

  /** Destinations and sources are managed in the same way. */
  const placeRoutes = (role, get) => {
    const key = `${role}Id`; // in jobs and runs
    const idle = (id) => {
      if (runner.isBusy({ [key]: id })) throw conflict(`Wait until the current run with this ${role} has ended`);
    };
    const save = (id, input) => {
      for (const j of store.jobs().filter((other) => id && other[key] === id)) {
        const places = { source: j.sourceId && store.source(j.sourceId), destination: store.destination(j.destinationId), [role]: input };
        if (containsItself(j, places.source, places.destination)) throw badRequest(`The backups of "${j.name}" would be stored inside a folder that it backs up`);
        if (places.destination.config.encrypted && j.format === 'files') throw badRequest(`"${j.name}" is stored here as plain files, which cannot be encrypted. Change it to compressed archives first, or give it another destination.`);
      }
      return showPlace(get(unique('destination or source', () => store.saveDestination(id, input))));
    };
    return {
      [`POST /api/${role}s`]: async ({ body }) => save(null, await placeInput(role, body, null)),
      [`PUT /api/${role}s/:id`]: async ({ id, body }) => {
        const existing = get(id);
        idle(id);
        return save(id, await placeInput(role, body, existing, {
          secrets: readable(() => store.destinationSecrets(id)),
          passwords: readable(() => store.destinationPasswords(id)),
        }));
      },
      [`DELETE /api/${role}s/:id`]: ({ id }) => {
        const { name } = get(id);
        const users = store.jobs().filter((j) => j[key] === id);
        if (users.length) throw conflict(`"${name}" is still used by ${users.map((j) => `"${j.name}"`).join(', ')}`);
        idle(id);
        store.deleteDestination(id);
      },
      [`POST /api/${role}s/:id/test`]: ({ id }) => {
        get(id);
        return runner.test(role, id);
      },
    };
  };

  const unlock = (target, { password }) => runner.unlock(target, typeof password === 'string' ? password.normalize('NFC').trim() : '');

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
        authDisabled: auth.disabled,
        destinations: store.destinations().map((d) => ({ ...showPlace(d), backups: stats.byDestination.get(d.id) ?? null })),
        sources: store.sources().map(showPlace),
        jobs: store.jobs().map((j) => ({
          ...j,
          next: scheduler.next(j.id),
          lastRun: showRun(store.lastRun(j.id, 'backup')),
          backups: stats.byJob.get(j.id) ?? null,
        })),
        active: store.activeRuns().map(showRun),
        channels: store.channels(),
      };
    },

    'GET /api/calendar': ({ params }) => calendar(store, params.get('month')),

    'GET /api/docker': () => showDocker(null),
    /** The folders to choose from on this Docker host. */
    'GET /api/docker/folders': ({ params }) => runner.browseSource(null, sourceFolder(params)),

    ...placeRoutes('destination', destination),
    ...placeRoutes('source', source),
    'GET /api/sources/:id/docker': ({ id }) => {
      source(id);
      return showDocker(id);
    },
    'GET /api/sources/:id/folders': ({ id, params }) => {
      source(id);
      return runner.browseSource(id, sourceFolder(params));
    },
    'POST /api/destinations/:id/scan': async ({ id }) => {
      destination(id);
      if (runner.isBusy({ destinationId: id })) throw conflict('Wait until the current run to this destination has ended');
      return runner.scanDestination(id);
    },
    /** The folders to choose from for a backup. */
    'GET /api/destinations/:id/folders': ({ id, params }) => {
      destination(id);
      return runner.browseDestination(id, destinationFolder(params.get('folder')));
    },

    'POST /api/channels': ({ body }) => channel(unique('notification', () => store.saveChannel(null, channelInput(body, null)))),
    'PUT /api/channels/:id': ({ id, body }) => {
      const input = channelInput(body, channel(id), readable(() => store.channelSecrets(id)));
      unique('notification', () => store.saveChannel(id, input));
      return channel(id);
    },
    'DELETE /api/channels/:id': ({ id }) => {
      channel(id);
      store.deleteChannel(id);
    },
    'POST /api/channels/:id/test': ({ id }) => {
      channel(id);
      return notifier.test(id);
    },

    'POST /api/jobs': ({ body }) => {
      const input = jobInput(body, { destinations: store.destinations(), sources: store.sources(), jobs: store.jobs() });
      const id = unique('backup', () => store.saveJob(null, input));
      scheduler.refresh();
      return job(id);
    },
    'PUT /api/jobs/:id': ({ id, body }) => {
      const existing = job(id);
      if (runner.isBusy({ jobId: id })) throw conflict('Wait until the current run of this backup has ended');
      const input = jobInput(body, { destinations: store.destinations(), sources: store.sources(), jobs: store.jobs(), existing, password: readable(() => store.jobPassword(id)) });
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
    'POST /api/backups/:id/restore': async ({ id, body }) => {
      const target = backup(id);
      const input = restoreInput({ sourceId: origin(target), ...body }, target, { sources: store.sources(), destinations: store.destinations() });
      await unlock(target, body);
      return { run: runner.startRestore(target, input) };
    },
    'POST /api/backups/:id/download': async ({ id, body }) => {
      const target = backup(id);
      await unlock(target, body);
      return runner.downloads.start(target);
    },
    'DELETE /api/backups/:id': ({ id }) => runner.deleteBackup(backup(id)),

    'GET /api/downloads/:id': ({ id }) => runner.downloads.show(id),
    'DELETE /api/downloads/:id': ({ id }) => runner.downloads.cancel(id),
    'GET /api/downloads/:id/file': ({ id, res }) => {
      const { name, size } = runner.downloads.open(id);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': 'application/x-tar',
        'content-disposition': `attachment; filename="${name}"`,
        'cache-control': 'no-store',
        ...(size !== null && { 'content-length': size }),
      });
      return runner.downloads.send(id, res);
    },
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
    const result = (await found.route({ req, res, id: found.id, params: url.searchParams, body })) ?? { ok: true };
    if (res.headersSent) return; // a file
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
        if (res.headersSent) res.destroy();
        else sendJson(res, status, { error: err.message });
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
