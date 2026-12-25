import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Reads an environment variable. `<NAME>_FILE` takes precedence and points at a
 * file holding the value (Docker secrets).
 */
function env(source, name, fallback = '') {
  const file = source[`${name}_FILE`];
  if (file) return readFileSync(file, 'utf8').trim();
  const value = source[name];
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function port(name, raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 65535) throw new Error(`${name} must be a port number, got "${raw}"`);
  return n;
}

/** Strict, so that a typo never changes who gets in. */
function flag(name, raw) {
  if (!['true', 'false'].includes(raw.toLowerCase())) throw new Error(`${name} must be true or false, got "${raw}"`);
  return raw.toLowerCase() === 'true';
}

/** unix:///var/run/docker.sock or tcp://host:2375, as options for node:http. */
function dockerHost(raw) {
  if (raw.startsWith('unix://')) return { socketPath: raw.slice('unix://'.length) };
  let url;
  try {
    url = new URL(raw);
  } catch {
    // handled below
  }
  if (!url || !['tcp:', 'http:'].includes(url.protocol)) {
    throw new Error(`DOCKER_HOST "${raw}" is not supported; use unix:///path/to/docker.sock or tcp://host:port`);
  }
  return { host: url.hostname, port: Number(url.port || 2375) };
}

export function loadConfig(source = process.env) {
  const adminPassword = env(source, 'ADMIN_PASSWORD');
  if (adminPassword && adminPassword.length < 8) throw new Error('ADMIN_PASSWORD must have at least 8 characters');
  const disableAuth = flag('DISABLE_AUTH', env(source, 'DISABLE_AUTH', 'false'));
  if (disableAuth && adminPassword) throw new Error('ADMIN_PASSWORD and DISABLE_AUTH=true contradict each other; remove one of them');
  return {
    host: env(source, 'HOST', '0.0.0.0'),
    port: port('PORT', env(source, 'PORT', '8080')),
    dataDir: resolve(env(source, 'DATA_DIR', '/data')),
    docker: dockerHost(env(source, 'DOCKER_HOST', 'unix:///var/run/docker.sock')),
    adminPassword,
    disableAuth,
    secretKey: env(source, 'SECRET_KEY'),
    // Only needed when Composure cannot find out its own image, e.g. outside a container.
    workerImage: env(source, 'WORKER_IMAGE'),
  };
}
