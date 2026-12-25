// Access to another computer over SSH: the worker runs rsync through it, and the server Docker.

import { mkdir, readFile, writeFile } from 'node:fs/promises';

/** The name of the other computer in the configuration written by sshAccess(). */
export const SSH_HOST = 'composure';

const HINTS = [
  [/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/, "The other computer's host key is not the one that was saved. If you reinstalled it, forget the host key in its settings here and test it again. Otherwise something may be intercepting the connection."],
  [/Permission denied \((publickey|password|keyboard|gssapi|hostbased)/, 'The other computer refused the login. Check the user name and the password; with a key, check that its public key is in ~/.ssh/authorized_keys there.'],
  [/sudo: .*(password|terminal|tty)/, 'sudo on the other computer asks for a password. Allow it without one (NOPASSWD), or log in as root.'],
  [/sudo: (command )?not found|not found: sudo/, 'sudo is not installed on the other computer.'],
];

/** Explains why a login or sudo failed, or returns null if it was something else. */
export const sshProblem = (stderr) => HINTS.find(([re]) => re.test(stderr))?.[1] ?? null;

/** Writes what ssh needs into the directory `dir`. Returns how to call it. */
export async function sshAccess(dir, { config, secrets }) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const knownHosts = `${dir}/known_hosts`;
  const password = config.auth === 'password';
  await writeFile(knownHosts, config.hostKey ? `${SSH_HOST} ${config.hostKey}\n` : '');
  await writeFile(`${dir}/askpass`, '#!/bin/sh\nprintf "%s\\n" "$COMPOSURE_SSH_PASSWORD"\n', { mode: 0o700 });
  if (!password) await writeFile(`${dir}/key`, `${secrets.privateKey.trim()}\n`, { mode: 0o600 });
  const options = {
    HostName: config.host,
    Port: config.port,
    User: config.user,
    HostKeyAlias: SSH_HOST,
    UserKnownHostsFile: knownHosts,
    GlobalKnownHostsFile: '/dev/null',
    StrictHostKeyChecking: config.hostKey ? 'yes' : 'accept-new',
    UpdateHostKeys: 'no',
    ConnectTimeout: 20,
    ServerAliveInterval: 15,
    ServerAliveCountMax: 4,
    ...(password
      ? { PreferredAuthentications: 'password,keyboard-interactive', PubkeyAuthentication: 'no', NumberOfPasswordPrompts: 1 }
      : { PreferredAuthentications: 'publickey', IdentityFile: `${dir}/key`, IdentitiesOnly: 'yes', BatchMode: 'yes' }),
  };
  await writeFile(`${dir}/config`, `Host ${SSH_HOST}\n${Object.entries(options).map(([k, v]) => `  ${k} ${v}\n`).join('')}`);
  return {
    args: ['-F', `${dir}/config`],
    env: { SSH_ASKPASS_REQUIRE: 'force', SSH_ASKPASS: `${dir}/askpass`, COMPOSURE_SSH_PASSWORD: secrets.password ?? '' },
    /** The other computer's key if it was not known before; call it after a successful login. */
    async newHostKey() {
      if (config.hostKey) return null;
      return (await readFile(knownHosts, 'utf8')).trim().split('\n')[0]?.split(' ').slice(1, 3).join(' ') || null;
    },
  };
}
