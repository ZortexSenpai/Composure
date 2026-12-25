// Checks what the web UI sends. Messages are shown next to the form.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { excludeProblem } from '../worker/excludes.js';
import { finished } from '../worker/process.js';
import { folderProblem, joinPath, slug, sourceNameProblem } from '../worker/names.js';
import { nextRun } from './cron.js';
import { badRequest } from './errors.js';
import { inside } from './projects.js';

const CONTROL = /[\x00-\x1f\x7f]/;

function text(value, label, { required = false, max = 255 } = {}) {
  const out = String(value ?? '').trim();
  if (required && !out) throw badRequest(`${label} is missing`);
  if (out.length > max) throw badRequest(`${label} is too long`);
  if (CONTROL.test(out)) throw badRequest(`${label} contains invalid characters`);
  return out;
}

function choice(value, label, options) {
  if (!options.includes(value)) throw badRequest(`${label}: "${value}" is not one of ${options.filter(Boolean).join(', ')}`);
  return value;
}

function strings(value, label) {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) throw badRequest(`${label} must be a list`);
  return [...new Set(value.map((v) => v.trim()).filter(Boolean))];
}

function noParent(path, label) {
  if (path.split('/').includes('..')) throw badRequest(`${label} must not contain ".."`);
  return path;
}

function hostPath(value, label) {
  const path = noParent(text(value, label, { max: 4096 }), label).replace(/\/{2,}/g, '/').replace(/(?<=.)\/$/, '');
  if (path === '/') throw badRequest(`${label} cannot be the whole file system`);
  if (!path.startsWith('/')) throw badRequest(`${label} must be an absolute path on the Docker host, like /opt/stacks/app`);
  return path;
}

/** The path of a folder on a source, or without one on the Docker host. In shares, "/" is the share itself. */
function sourcePath(value, label, source) {
  if (!source) return hostPath(value, label);
  let path = text(value, label, { max: 4096 });
  if (source.type !== 'ssh') {
    path = noParent(`/${path.replaceAll('\\', '/')}`, label).replace(/\/{2,}/g, '/').replace(/(?<=.)\/$/, '');
  } else {
    if (!path.startsWith('/')) throw badRequest(`${label} must be an absolute path on "${source.name}", like /opt/stacks/app`);
    path = hostPath(path, label);
  }
  const problem = sourceNameProblem(path, source.type);
  if (problem) throw badRequest(`${label} ${problem}`);
  return path;
}

// ---------- Destinations and sources ----------

const TYPES = { destination: ['local', 'nfs', 'smb', 'ssh', 's3'], source: ['nfs', 'smb', 'ssh'] };

const VERSIONS = {
  nfs: ['', '4.2', '4.1', '4', '3'],
  smb: ['', '3.1.1', '3.0', '2.1', '2.0', '1.0'],
};

async function sshKeygen(args) {
  const child = spawn('ssh-keygen', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  const { code, stderr } = await finished(child, 'ssh-keygen');
  return { ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function withTempDir(action) {
  const dir = await mkdtemp(join(tmpdir(), 'composure-key-'));
  try {
    return await action(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const generateKey = () =>
  withTempDir(async (dir) => {
    const file = join(dir, 'key');
    const { ok, stderr } = await sshKeygen(['-q', '-t', 'ed25519', '-N', '', '-C', 'composure', '-f', file]);
    if (!ok) throw new Error(`Cannot generate an SSH key: ${stderr}`);
    return { privateKey: await readFile(file, 'utf8'), publicKey: (await readFile(`${file}.pub`, 'utf8')).trim() };
  });

const checkKey = (privateKey) =>
  withTempDir(async (dir) => {
    const file = join(dir, 'key');
    await writeFile(file, `${privateKey.replaceAll('\r', '').trim()}\n`, { mode: 0o600 });
    const { ok, stdout, stderr } = await sshKeygen(['-y', '-P', '', '-f', file]);
    if (ok) return { privateKey: await readFile(file, 'utf8'), publicKey: stdout };
    throw badRequest(
      /passphrase/i.test(stderr)
        ? 'This key is protected with a passphrase. Paste a key without one, or let Composure generate a key.'
        : 'This is not a valid private key. Paste the whole file, including the BEGIN and END lines.',
    );
  });

export function fingerprint(hostKey) {
  if (!hostKey) return null;
  return `SHA256:${createHash('sha256').update(Buffer.from(hostKey.split(' ')[1] ?? '', 'base64')).digest('base64').replace(/=+$/, '')}`;
}

/** The address of an S3 server, or empty for Amazon. */
function s3Endpoint(value, bucket) {
  const address = text(value, 'Endpoint');
  if (!address) return '';
  const url = URL.parse(/^[a-z]+:\/\//i.test(address) ? address : `https://${address}`);
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw badRequest('Endpoint must be the address of the S3 server, like https://s3.example.com');
  }
  // Some providers show it together with the bucket.
  const path = url.pathname.replace(/\/+$/, '');
  return url.origin + (path.endsWith(`/${bucket}`) ? path.slice(0, -bucket.length - 1) : path);
}

function s3Input(input, old, savedSecrets) {
  const bucket = text(input.bucket, 'Bucket', { required: true });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]+$/.test(bucket)) throw badRequest('Bucket must be just the name of the bucket, without folders');
  const config = {
    endpoint: s3Endpoint(input.endpoint, bucket),
    region: text(input.region, 'Region'),
    bucket,
    folder: noParent(text(input.folder, 'Folder', { max: 512 }), 'Folder').split('/').filter(Boolean).join('/'),
    accessKey: text(input.accessKey, 'Access key', { required: true }),
    addressing: choice(String(input.addressing ?? ''), 'Address of the bucket', ['', 'path', 'host']),
  };
  if (!/^[A-Za-z0-9-]*$/.test(config.region)) throw badRequest('Region must be a name like eu-central-1');
  if (!/^[\x21-\x7e]+$/.test(config.accessKey) || /[/,]/.test(config.accessKey)) throw badRequest('Access key contains invalid characters');
  const secretKey = text(input.secretKey, 'Secret key');
  if (!secretKey && savedSecrets.secretKey && config.endpoint !== old.endpoint) throw badRequest('Enter the secret key again, because the endpoint has changed');
  if (!secretKey && !savedSecrets.secretKey) throw badRequest('Secret key is missing');
  return { config, secrets: { secretKey: secretKey || savedSecrets.secretKey } };
}

const MIN_PASSWORD = 12;

/** The password that new backups get: the one entered, or else the one saved so far. */
function encryptionPassword(input, saved) {
  const password = typeof input.encryptionPassword === 'string' ? input.encryptionPassword.normalize('NFC') : '';
  if (!password && !saved) throw badRequest('Enter a password for the encryption');
  if (!password) return saved;
  if ([...password].length < MIN_PASSWORD) throw badRequest(`The password for the encryption must have at least ${MIN_PASSWORD} characters`);
  if (password.length > 1000 || CONTROL.test(password)) throw badRequest('The password for the encryption is too long or contains invalid characters');
  if (password !== password.trim()) throw badRequest('The password for the encryption must not begin or end with a space');
  return password;
}

/**
 * Whether a destination encrypts new backups, and the passwords. Earlier ones are kept, also after
 * turning encryption off: the backups made with them can still be restored.
 */
function encryptionInput(input, saved) {
  if (!input.encrypted) return { encrypted: undefined, passwords: saved };
  const password = encryptionPassword(input, saved[0]);
  return { encrypted: true, passwords: [password, ...saved.filter((other) => other !== password)] };
}

/**
 * Checks the form of a destination or source. `existing` and `saved` are what is stored so far: credentials
 * are never sent to the browser, so an empty password field means "keep the saved one".
 */
export async function placeInput(role, input, existing, { secrets = {}, passwords = [] } = {}) {
  const place = await connectionInput(role, input, existing, secrets);
  if (role === 'source') return place;
  const { encrypted, passwords: all } = encryptionInput(input, passwords);
  return { ...place, config: { ...place.config, encrypted }, passwords: all };
}

async function connectionInput(role, input, existing, savedSecrets) {
  const type = choice(existing?.type ?? input.type, 'Type', TYPES[role]);
  const name = text(input.name, 'Name', { required: true, max: 60 });
  if (type === 'local') return { role, name, type, config: { path: hostPath(input.path, 'Folder') }, secrets: {} };
  if (type === 's3') return { role, name, type, ...s3Input(input, existing?.config ?? {}, savedSecrets) };
  const host = text(input.host, 'Host', { required: true });
  if (!/^[A-Za-z0-9_[]?[A-Za-z0-9._:\]-]*$/.test(host)) throw badRequest('Host must be a host name or an IP address');
  const config = { host: host.replace(/^\[|\]$/g, '') };
  const old = existing?.config ?? {};
  const secrets = {};

  const password = typeof input.password === 'string' ? input.password : '';
  if (/[\r\n\0]/.test(password)) throw badRequest('The password must not contain line breaks');
  const takePassword = () => {
    if (password) secrets.password = password;
    else if (savedSecrets.password !== undefined) {
      // Otherwise anyone at the browser could have the saved password sent to a computer of their own.
      if (config.host !== old.host || config.port !== old.port) throw badRequest('Enter the password again, because the address has changed');
      secrets.password = savedSecrets.password;
    }
  };

  if (type === 'ssh') {
    config.port = Number(input.port || 22);
    if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw badRequest('Port must be a number from 1 to 65535');
    config.user = text(input.user, 'User', { required: true });
    if (!/^[A-Za-z0-9_][A-Za-z0-9._@+-]*$/.test(config.user)) throw badRequest('User contains invalid characters');
    if (role === 'source') config.sudo = Boolean(input.sudo);
    else {
      config.folder = noParent(text(input.folder, 'Folder', { required: true, max: 1024 }), 'Folder').replace(/^~\//, '').replace(/(?<=.)\/+$/, '');
      if (/[*?[\]"'`$\\;|&<>(){}!#~]/.test(config.folder)) throw badRequest('Folder contains characters that a shell would treat specially');
    }
    config.auth = choice(input.auth, 'Login', ['key', 'password']);
    if (config.auth === 'password') {
      takePassword();
      if (!secrets.password) throw badRequest('Password is missing');
    } else {
      const key = input.privateKey
        ? await checkKey(String(input.privateKey))
        : savedSecrets.privateKey && !input.newKey
          ? { privateKey: savedSecrets.privateKey, publicKey: old.publicKey }
          : await generateKey();
      secrets.privateKey = key.privateKey;
      config.publicKey = key.publicKey;
    }
    if (old.hostKey && !input.forgetHostKey && config.host === old.host && config.port === old.port) config.hostKey = old.hostKey;
    return { role, name, type, config, secrets };
  }

  config.version = choice(String(input.version ?? ''), 'Version', VERSIONS[type]);
  config.options = text(input.options, 'Mount options').replaceAll(' ', '');
  if (!/^[\w=.,:/@%+-]*$/.test(config.options)) throw badRequest('Mount options contain invalid characters');
  if (role === 'destination') config.folder = noParent(text(input.folder, 'Folder', { max: 1024 }), 'Folder').replace(/^\/+|\/+$/g, '');
  if (type === 'nfs') {
    config.share = noParent(text(input.share, 'Export', { required: true, max: 1024 }), 'Export');
    if (!config.share.startsWith('/')) throw badRequest('Export must be the full path from the NFS server, like /mnt/user/backups');
  } else {
    config.share = text(input.share, 'Share', { required: true }).replace(/^[\\/]+|[\\/]+$/g, '');
    if (!config.share || /[\\/:*?"<>|,]/.test(config.share)) throw badRequest('Share must be just the name of the share, without folders');
    config.user = text(input.user, 'User');
    config.domain = text(input.domain, 'Domain');
    if (config.user) takePassword();
    else if (password) throw badRequest('Enter the user this password belongs to');
  }
  return { role, name, type, config, secrets };
}

/** Which computer or share something is on, and its path there, to compare a source with a destination. */
function whereabouts(place, path) {
  if (!place) return ['', path];
  const { type, config: c } = place;
  if (type === 'local') return ['', `${c.path}/${path}`];
  if (type === 'nfs') return [`nfs ${c.host}`, `${c.share}/${c.folder ?? ''}/${path}`];
  if (type === 'smb') return [`smb ${c.host}/${c.share}`, `/${c.folder ?? ''}/${path}`.toLowerCase()];
  if (type === 's3') return [`s3 ${c.endpoint}/${c.bucket}`, `/${c.folder}/${path}`];
  return [`ssh ${c.host}:${c.port}`, `${c.folder ?? ''}/${path}`];
}

/** Whether backups of the job would be stored inside a folder that it backs up, and so contain each other. */
export function containsItself(job, source, destination) {
  const [there, folder] = whereabouts(destination, job.folder);
  const clean = (path) => path.replace(/\/{2,}/g, '/').replace(/(?<=.)\/$/, '');
  return [job.path, ...job.extraPaths].filter(Boolean).some((path) => {
    const [here, data] = whereabouts(source, path);
    return here.toLowerCase() === there.toLowerCase() && inside(clean(folder), clean(data));
  });
}

// ---------- Backup jobs ----------

/** A folder below the destination's own folder; empty for that one itself. */
export function destinationFolder(value) {
  const folder = text(value, 'Folder', { max: 1024 }).replaceAll('\\', '/').replace(/\/{2,}/g, '/').replace(/^\/|\/$/g, '');
  const problem = folderProblem(folder);
  if (problem) throw badRequest(`Folder ${problem}`);
  return folder;
}

const sameFolder = (a, b) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();

/** Checks a backup form. `existing` and its own `password` are what is stored so far, and `jobs` are all jobs. */
export function jobInput(input, { destinations, sources, jobs, existing = null, password }) {
  const sourceId = Number(input.sourceId) || null;
  const source = sources.find((s) => s.id === sourceId);
  if (sourceId && !source) throw badRequest('Choose a source');
  const job = {
    sourceId,
    name: text(input.name, 'Name', { required: true, max: 60 }),
    project: text(input.project, 'Project') || null,
    path: input.path ? sourcePath(input.path, 'Project folder', source) : null,
    extraPaths: [...new Set(strings(input.extraPaths ?? [], 'More folders').map((path) => sourcePath(path, 'Folder', source)))],
    volumeMode: choice(input.volumeMode, 'Volumes', ['project', 'selected']),
    volumes: strings(input.volumes ?? [], 'Volumes'),
    excludes: strings(input.excludes ?? [], 'Excludes'),
    containers: choice(input.containers, 'Containers', ['stop', 'pause', 'keep']),
    format: choice(input.format, 'Format', ['archive', 'files']),
    destinationId: Number(input.destinationId),
    schedule: text(input.schedule, 'Schedule') || null,
    keep: Number(input.keep),
  };
  job.folder = input.folder === undefined ? (existing?.folder ?? slug(job.name)) : destinationFolder(input.folder);
  const encryption = choice(input.encryption ?? (existing?.hasPassword ? 'own' : 'destination'), 'Encryption', ['destination', 'own']);
  job.password = encryption === 'own' ? encryptionPassword(input, password) : null;
  if (job.volumeMode === 'project') {
    if (!job.project) throw badRequest('All volumes of a project can only be chosen when the backup belongs to a Compose project');
    job.volumes = [];
  }
  if (source && source.type !== 'ssh' && (job.project || job.volumes.length || job.containers !== 'keep')) {
    throw badRequest(`"${source.name}" is a share, so there is no Docker: only folders can be backed up, and containers keep running`);
  }
  const invalid = job.volumes.find((name) => !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name));
  if (invalid) throw badRequest(`"${invalid}" is not a volume name`);
  if (!job.path && !job.extraPaths.length && job.volumeMode === 'selected' && !job.volumes.length) {
    throw badRequest('Choose a project folder or at least one volume');
  }
  for (const pattern of job.excludes) {
    const problem = excludeProblem(pattern);
    if (problem) throw badRequest(`Exclude "${pattern}": ${problem}`);
  }
  const destination = destinations.find((d) => d.id === job.destinationId);
  if (!destination) throw badRequest('Choose a destination');
  const other = jobs.find((j) => j.id !== existing?.id && j.destinationId === job.destinationId && sameFolder(j.folder, job.folder));
  if (other) {
    const where = job.folder ? `The folder "${job.folder}"` : `The top folder of "${destination.name}"`;
    // Next to a folder that is named after the other backup, or else inside the common one.
    const names = job.folder.split('/');
    const parent = sameFolder(names.at(-1), slug(other.name)) ? joinPath(...names.slice(0, -1)) : job.folder;
    throw badRequest(`${where} is already used by the backup "${other.name}". Choose another one, like "${joinPath(parent, slug(job.name))}"`);
  }
  if (job.format === 'files' && destination.type === 'smb') {
    throw badRequest('SMB shares cannot store Linux owners and permissions. Use the archive format, which keeps them.');
  }
  if (job.format === 'files' && destination.type === 's3') {
    throw badRequest('S3 buckets cannot store Linux owners, permissions and links. Use the archive format, which keeps them.');
  }
  if (job.format === 'files' && job.password) {
    throw badRequest('Plain files cannot be encrypted, so this backup cannot have its own password. Use the archive format instead.');
  }
  if (job.format === 'files' && destination.config.encrypted) {
    throw badRequest(`"${destination.name}" encrypts its backups, which is not possible with plain files. Use the archive format, or another destination.`);
  }
  if (containsItself(job, source, destination)) {
    throw badRequest('The backups would be stored inside a folder that is backed up, and grow with every backup. Choose another destination or folder.');
  }
  if (job.schedule && !nextRun(job.schedule)) throw badRequest('Schedule: this date never comes');
  if (!Number.isInteger(job.keep) || job.keep < 0 || job.keep > 10_000) throw badRequest('The number of backups to keep must be 0 (all) or more');
  return job;
}

/** Checks what to restore from a backup, and where to. */
export function restoreInput(input, { manifest }, { sources, destinations }) {
  const files = strings(input.files ?? [], 'Contents');
  if (!files.length) throw badRequest('Choose what to restore');
  const unknown = files.find((file) => !manifest.parts.some((part) => part.file === file));
  if (unknown) throw badRequest(`"${unknown}" is not in this backup`);
  const sourceId = Number(input.sourceId) || null;
  const source = sources.find((s) => s.id === sourceId);
  if (input.sourceId === undefined || (sourceId && !source)) throw badRequest('Choose where to restore to');
  const parts = manifest.parts.filter((part) => files.includes(part.file));
  if (source && source.type !== 'ssh' && parts.some((part) => part.kind === 'volume')) {
    throw badRequest(`"${source.name}" is a share, so volumes cannot be restored there`);
  }
  const path = input.path ? sourcePath(input.path, 'Folder', source) : null;
  // Restoring replaces everything in a folder, also a destination in there with all its backups.
  for (const part of parts.filter((p) => p.kind !== 'volume')) {
    const target = sourcePath(part.kind === 'project' && path ? path : part.path, 'Folder', source);
    const inThere = destinations.find((d) => containsItself({ path: target, extraPaths: [], folder: '' }, source, d));
    if (inThere) throw badRequest(`"${target}" contains the destination "${inThere.name}". Restoring would delete the backups there.`);
  }
  return { files, path, sourceId };
}
