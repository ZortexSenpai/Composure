// Finds Compose projects through the labels Docker Compose puts on containers and volumes.

import { WORKER_LABEL } from './worker.js';

const LABEL = 'com.docker.compose.';

/** Mounted into many containers, but nothing anyone wants to back up. */
const SYSTEM_PATH = /^\/($|(proc|sys|dev|run|var\/run|tmp)(\/|$)|etc\/(localtime|timezone|hosts|resolv\.conf|ssl|passwd|group)(\/|$)|lib\/modules)|\.sock$/;

export const inside = (path, folder) => path === folder || path.startsWith(folder.endsWith('/') ? folder : `${folder}/`);

const containerName = (c) => (c.Names?.[0] ?? c.Id).replace(/^\//, '');

export function findProjects(containers, volumes) {
  const projects = new Map();
  const get = (name) => {
    if (!projects.has(name)) projects.set(name, { name, path: null, containers: [], volumes: new Set(), otherPaths: new Set() });
    return projects.get(name);
  };
  for (const c of containers) {
    const name = c.Labels?.[`${LABEL}project`];
    if (!name) continue;
    const project = get(name);
    project.path ??= c.Labels[`${LABEL}project.working_dir`] || null;
    project.containers.push({ name: containerName(c), service: c.Labels[`${LABEL}service`] ?? null, state: c.State });
    for (const mount of c.Mounts ?? []) {
      if (mount.Type === 'volume' && mount.Name) project.volumes.add(mount.Name);
      if (mount.Type === 'bind' && !SYSTEM_PATH.test(mount.Source)) project.otherPaths.add(mount.Source);
    }
  }
  for (const v of volumes) {
    const name = v.Labels?.[`${LABEL}project`];
    if (name) get(name).volumes.add(v.Name);
  }
  return [...projects.values()]
    .map((p) => {
      // Bind mounts outside the project folder are not covered by backing up that folder.
      const others = [...p.otherPaths].filter((path) => !p.path || !inside(path, p.path)).sort();
      return {
        ...p,
        containers: p.containers.sort((a, b) => a.name.localeCompare(b.name)),
        volumes: [...p.volumes].sort(),
        otherPaths: others.filter((path) => !others.some((other) => other !== path && inside(path, other))),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The running containers that belong to the project, or that can write to the given volumes or
 * inside the given folders. Containers that mount a parent folder (Dockge, Portainer, file
 * managers) do not count: they would be stopped by every backup.
 */
export function affectedContainers(containers, { project, volumes, paths }) {
  return containers.filter((c) => {
    if (c.State !== 'running' && c.State !== 'restarting') return false;
    if (c.Labels?.[WORKER_LABEL] !== undefined) return false; // a restore's worker writes to the volumes itself
    if (project && c.Labels?.[`${LABEL}project`] === project) return true;
    return (c.Mounts ?? []).some(
      (m) =>
        m.RW &&
        ((m.Type === 'volume' && volumes.includes(m.Name)) || (m.Type === 'bind' && paths.some((path) => inside(m.Source, path)))),
    );
  });
}

/**
 * Where the data of a volume is on its host, for copying it without Docker. Throws for volumes
 * that Docker mounts from elsewhere: their folder is empty while no container uses them.
 */
export function volumePath({ Name: name, Driver: driver, Options: options, Mountpoint: path }) {
  if (driver && driver !== 'local') throw new Error(`The volume "${name}" uses the driver "${driver}", which only Docker itself can read`);
  if (options?.type === 'none' && options.device) return options.device;
  if (options?.device || options?.type) throw new Error(`The volume "${name}" is not stored on that computer but mounted from ${options.device ?? options.type}`);
  return path;
}

/** Sorts containers so that each one comes after the ones it depends on (depends_on in the Compose file). */
export function startOrder(containers) {
  const key = (project, service) => `${project}/${service}`;
  const byService = new Map();
  for (const c of containers) {
    const id = key(c.Labels?.[`${LABEL}project`], c.Labels?.[`${LABEL}service`]);
    byService.set(id, [...(byService.get(id) ?? []), c]);
  }
  const ordered = [];
  const seen = new Set();
  const visit = (c) => {
    if (seen.has(c.Id)) return;
    seen.add(c.Id);
    for (const { service } of dependencies(c.Labels)) {
      for (const dependency of byService.get(key(c.Labels[`${LABEL}project`], service)) ?? []) visit(dependency);
    }
    ordered.push(c);
  };
  containers.forEach(visit);
  return ordered;
}

/** Parses "db:service_healthy:false,cache:service_started:true". */
export const dependencies = (labels) =>
  (labels?.[`${LABEL}depends_on`] ?? '')
    .split(',')
    .filter(Boolean)
    .map((entry) => {
      const [service, condition] = entry.split(':');
      return { service, condition };
    });

export { containerName };
