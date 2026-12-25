import { go, refresh } from './app.js';
import { backupsTable } from './backups.js';
import { chooseSourceFolder } from './folders.js';
import { api, browseField, button, checkbox, choices, confirmDialog, copyText, field, fmtBytes, form, h, input, location, plural, relative, select, statusIcon, toast } from './util.js';

// Destinations hold the backups. Sources are where projects are, if not on this Docker host.
// They are managed in the same way, so these pages take the "role".
const TEXTS = {
  source: {
    title: 'Sources',
    intro: 'Projects on this Docker host need no source. Add one to back up projects that are on another computer, such as a VPS, or on an NFS or SMB share.',
    remove: 'Composure forgets this source and its credentials. Nothing is deleted there.',
  },
  destination: {
    title: 'Destinations',
    intro: 'Add the NFS or SMB share, the computer with SSH, the S3 bucket, or the folder on this host that should hold your backups.',
    remove: 'Composure forgets this destination and its credentials. The backups stored there are not deleted.',
  },
};

const TYPES = { nfs: 'NFS share', smb: 'SMB share', ssh: 'Another computer (SSH)', s3: 'S3 bucket', local: 'Folder on this Docker host' };

async function test(role, place) {
  const result = await api('POST', `${role}s/${place.id}/test`);
  toast(result.ok ? `${place.name} works${result.docker?.ok === false ? ', but Docker cannot be used there' : ''}` : result.error, { error: !result.ok });
  await refresh();
}

const testButton = (role, place) => button('Test', () => test(role, place), { busy: 'Testing…', 'aria-label': `Test ${place.name}` });

const testStatus = ({ test: result }) => (!result ? 'none' : !result.ok ? 'failed' : result.docker?.ok === false ? 'warning' : 'success');

function testResult({ test: result }) {
  if (!result) return h('span', { class: 'muted' }, 'Not tested yet');
  if (!result.ok) return [h('span', { class: 'bad clamp' }, result.error)];
  return [
    'Works',
    result.free !== undefined && `, ${fmtBytes(result.free)} free`,
    result.docker?.ok && `, with Docker ${result.docker.version}`,
    result.docker?.ok === false && [', but only for folders. ', h('span', { class: 'warn clamp' }, result.docker.error)],
    h('div', { class: 'muted small' }, 'Tested ', relative(result.at)),
  ];
}

const usersOf = (state, role, id) => state.jobs.filter((job) => job[`${role}Id`] === id);

export const placesPage = (role) => ({
  tab: `${role}s`,
  live: true,
  render: (state) => {
    const places = state[`${role}s`];
    const holds = (place) => {
      if (role === 'source') return ['Used by', plural(usersOf(state, role, place.id).length, 'backup job')];
      return ['Backups', place.backups ? `${plural(place.backups.count, 'backup')}, ${fmtBytes(place.backups.bytes)}` : 'None'];
    };
    return [
      h('div', { class: 'title' }, h('h1', {}, TEXTS[role].title), h('a', { class: 'btn primary', href: `#/${role}s/new` }, `Add ${role}`)),
      places.length
        ? h('section', { class: 'card flush' }, h('ul', { class: 'rows' }, places.map((place) => {
          const [label, value] = holds(place);
          return h('li', { class: 'row' },
            statusIcon(testStatus(place)),
            h('div', { class: 'row-main' }, h('a', { class: 'row-title', href: `#/${role}s/${place.id}` }, place.name), h('div', { class: 'muted path' }, location(place))),
            h('div', { class: 'row-info' }, h('div', { class: 'label' }, 'Connection'), h('div', {}, testResult(place))),
            h('div', { class: 'row-info' }, h('div', { class: 'label' }, label), h('div', {}, value)),
            testButton(role, place));
        })))
        : h('section', { class: 'card' }, h('p', { class: 'empty' }, TEXTS[role].intro)),
    ];
  },
});

function publicKey({ config }) {
  const command = `mkdir -p ~/.ssh && echo '${config.publicKey}' >> ~/.ssh/authorized_keys && chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys`;
  return h('section', { class: 'card' },
    h('h2', {}, 'Public key'),
    h('p', { class: 'muted' }, `Composure logs in with this key. Allow it by running this on ${config.host}, as ${config.user}:`),
    h('pre', { class: 'code' }, command),
    button('Copy command', () => copyText(command)));
}

/** The Compose projects on a source. Asked for once, not with every refresh: each time logs in there. */
function projectsOn(source) {
  const el = h('div', { class: 'card' }, h('p', { class: 'loading muted' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Looking for projects…'));
  api('GET', `sources/${source.id}/docker`).catch((err) => ({ ok: false, error: err.message })).then(({ ok, error, projects }) => {
    if (!ok || !projects.length) {
      el.replaceChildren(h('p', { class: ok ? 'empty' : 'bad' }, ok ? 'There are none. Projects are found through their containers.' : error));
      return;
    }
    el.classList.add('flush');
    el.replaceChildren(h('ul', { class: 'rows' }, projects.map((p) => h('li', { class: 'row' },
      h('div', { class: 'row-main' }, h('div', { class: 'row-title' }, p.name), h('div', { class: 'muted path' }, p.path ?? 'Folder unknown')),
      h('div', { class: 'row-info muted' }, `${plural(p.containers.length, 'container')}, ${plural(p.volumes.length, 'volume')}`),
      h('a', { class: 'btn', href: `#/jobs/new?${new URLSearchParams({ source: source.id, project: p.name })}`, 'aria-label': `Set up a backup of ${p.name}` }, 'Set up backup')))));
  });
  return el;
}

export function placePage(role, id) {
  let projects = null;
  return {
    tab: `${role}s`,
    live: true,
    load: () => (role === 'destination' ? api('GET', `backups?destination=${id}`) : null),
    render: (state, backups) => {
      const place = state[`${role}s`].find((x) => x.id === id);
      if (!place) return h('div', { class: 'alert error' }, `This ${role} does not exist any more.`);
      const users = usersOf(state, role, id);
      if (role === 'source' && place.test?.docker?.ok) projects ??= projectsOn(place);
      return [
        h('div', { class: 'title' }, h('h1', {}, place.name),
          h('a', { class: 'btn', href: `#/${role}s/${id}/edit` }, 'Edit'),
          button('Remove…', () => confirmDialog({
            title: `Remove "${place.name}"?`,
            text: TEXTS[role].remove,
            action: 'Remove',
            run: async () => {
              await api('DELETE', `${role}s/${id}`);
              go(`${role}s`);
            },
          }), { disabled: users.length > 0, title: users.length ? 'Still used by a backup' : null }),
          testButton(role, place)),
        h('section', { class: 'card' }, h('dl', { class: 'facts' },
          h('dt', {}, 'Type'), h('dd', {}, TYPES[place.type]),
          h('dt', {}, place.type === 'local' ? 'Folder' : 'Address'), h('dd', { class: 'path' }, location(place)),
          h('dt', {}, 'Connection'), h('dd', {}, testResult(place)),
          role === 'destination' && [h('dt', {}, 'Encryption'), h('dd', {}, place.config.encrypted ? 'New backups are encrypted' : 'Off')],
          place.fingerprint && [h('dt', {}, 'Host key'), h('dd', { class: 'path' }, place.fingerprint)],
          users.length > 0 && [h('dt', {}, 'Used by'), h('dd', {}, users.map((job, i) => [i > 0 && ', ', h('a', { href: `#/jobs/${job.id}` }, job.name)]))])),
        place.config.publicKey && !place.test?.ok && publicKey(place),
        projects && h('section', {}, h('h2', { class: 'section-title' }, 'Compose projects there'), projects),
        role === 'source' && place.type !== 'ssh' && h('section', { class: 'card' }, h('p', {}, 'Set up a backup and choose a folder of this share. '), h('a', { class: 'btn', href: `#/jobs/new?source=${id}` }, 'Set up backup')),
        role === 'destination' && storedBackups(state, place, backups),
      ];
    },
  };
}

function storedBackups(state, d, backups) {
  const groups = Map.groupBy(backups, (b) => `${b.folder}\n${b.jobName}`);
  return [
    h('div', { class: 'title' }, h('h2', { class: 'section-title' }, 'Backups stored here'),
      button('Look for backups', async () => {
        const { found, added, removed, locked } = await api('POST', `destinations/${d.id}/scan`);
        const result = `Found ${plural(found, 'backup')}${added ? `, ${added} new` : ''}${removed ? `, ${removed} gone` : ''}`;
        toast(locked ? `${result}. The newest encrypted one has another password than this destination. To restore it, choose Edit and enter that one.` : result, { error: locked });
        await refresh();
      }, { busy: 'Looking…' })),
    backups.length
      ? [...groups.values()].map((group) => h('section', { class: 'card' }, h('h2', {}, group[0].jobName), h('p', { class: 'muted path small' }, location(d, group[0].folder)), backupsTable(group, state)))
      : h('div', { class: 'card' }, h('p', { class: 'empty' }, 'None known. If this destination holds backups from an earlier installation, look for them.')),
  ];
}

const VERSION_OPTIONS = {
  nfs: [['', 'Automatic'], ['4.2', 'NFS 4.2'], ['4.1', 'NFS 4.1'], ['4', 'NFS 4.0'], ['3', 'NFS 3']],
  smb: [['', 'Automatic'], ['3.1.1', 'SMB 3.1.1'], ['3.0', 'SMB 3.0'], ['2.1', 'SMB 2.1'], ['2.0', 'SMB 2.0'], ['1.0', 'SMB 1 (insecure)']],
};

function fieldsFor(role, type, d) {
  const c = d?.config ?? {};
  const isSource = role === 'source';
  const password = (label, name = 'password') => field(label, input(name, '', { type: 'password', autocomplete: 'new-password', placeholder: d?.hasSecrets && c.auth !== 'key' ? 'Saved – leave empty to keep it' : '' }),
    'Stored encrypted, and never shown again.');
  const advanced = h('details', { open: Boolean(c.version || c.options) }, h('summary', {}, 'Advanced'),
    field('Protocol version', select('version', c.version ?? '', VERSION_OPTIONS[type] ?? [])),
    field('Mount options', input('options', c.options, { class: 'path' }), 'Optional, separated by commas.'));

  if (type === 'local') {
    const path = input('path', c.path, { class: 'path', placeholder: '/mnt/backups' });
    return [
      browseField('Folder', path, 'An existing folder on the Docker host. Each backup gets its own folder in there.',
        () => chooseSourceFolder(null, { folder: path.value, choose: (chosen) => (path.value = chosen) })),
    ];
  }
  if (type === 'nfs') {
    return [
      field('Server', input('host', c.host, { placeholder: 'nas.lan' }), 'Host name or IP address'),
      field('Export', input('share', c.share, { class: 'path', placeholder: isSource ? '/mnt/user/stacks' : '/mnt/user/backups' }), 'The full path that the server exports.'),
      !isSource && field('Folder', input('folder', c.folder, { class: 'path' }), 'Optional: a folder inside the export, created if it does not exist. Each backup gets its own folder in there.'),
      advanced,
    ];
  }
  if (type === 'smb') {
    return [
      field('Server', input('host', c.host, { placeholder: 'nas.lan' }), 'Host name or IP address'),
      field('Share', input('share', c.share, { placeholder: isSource ? 'stacks' : 'backups' }), 'Just the name of the share.'),
      !isSource && field('Folder', input('folder', c.folder, { class: 'path' }), 'Optional: a folder inside the share, created if it does not exist. Each backup gets its own folder in there.'),
      field('User', input('user', c.user), 'Leave empty for guest access.'),
      password('Password'),
      field('Domain', input('domain', c.domain), 'Optional, only for Windows domains.'),
      advanced,
    ];
  }

  if (type === 's3') {
    return [
      field('Endpoint', input('endpoint', c.endpoint, { class: 'path', placeholder: 'https://s3.example.com' }), 'The address of the S3 server, from your provider. Leave empty for Amazon S3.'),
      field('Bucket', input('bucket', c.bucket, { placeholder: 'my-backups' }), 'It must exist already.'),
      field('Folder', input('folder', c.folder, { class: 'path' }), 'Optional: a folder inside the bucket. Each backup gets its own folder in there.'),
      field('Access key', input('accessKey', c.accessKey, { class: 'path' }), 'Also called access key ID.'),
      password('Secret key', 'secretKey'),
      h('details', { open: Boolean(c.region || c.addressing) }, h('summary', {}, 'Advanced'),
        field('Region', input('region', c.region, { placeholder: 'Automatic' }), 'Only needed if the test complains about it.'),
        field('Address of the bucket', select('addressing', c.addressing ?? '', [['', 'Automatic'], ['path', 'In the path: s3.example.com/my-backups'], ['host', 'In the host name: my-backups.s3.example.com']]))),
    ];
  }

  const auth = c.auth ?? 'key';
  const keys = h('div', {},
    c.publicKey && checkbox('newKey', 'yes', false, 'Generate a new key'),
    h('details', {}, h('summary', {}, 'Use a key of my own'),
      field('Private key', h('textarea', { name: 'privateKey', rows: 5, class: 'path', spellcheck: 'false', placeholder: '-----BEGIN OPENSSH PRIVATE KEY-----' }), 'Without a passphrase. Stored encrypted, and never shown again.')));
  const passwords = password('Password');
  const login = choices('Log in with', 'auth', auth, [
    ['key', 'SSH key', c.publicKey ? 'The saved key is used.' : 'Composure generates one. After saving, you get a command that allows it on the other computer.'],
    ['password', 'Password'],
  ]);
  const update = () => {
    const chosen = login.querySelector(':checked').value;
    keys.hidden = chosen !== 'key';
    passwords.hidden = chosen !== 'password';
  };
  login.addEventListener('change', update);
  update();
  return [
    field('Computer', input('host', c.host, { placeholder: 'server.lan' }), 'Host name or IP address. It needs rsync and an SSH server.'),
    field('Port', input('port', String(c.port ?? 22), { type: 'number', min: 1, max: 65535, class: 'short' })),
    field('User', input('user', c.user), isSource && 'Reading all files and volumes takes root, or a user that may use sudo.'),
    isSource
      ? checkbox('sudo', 'yes', c.sudo, h('strong', {}, 'Use sudo'), h('small', {}, 'For users other than root. sudo must not ask for a password there.'))
      : field('Folder', input('folder', c.folder, { class: 'path', placeholder: '/srv/backups' }), 'An absolute path, or one relative to the home folder. Each backup gets its own folder in there.'),
    login, keys, passwords,
    c.hostKey && checkbox('forgetHostKey', 'yes', false, 'Forget the host key. Do this if you have reinstalled the other computer.'),
  ];
}

/** Whether the backups at a destination are encrypted. It counts for all types. */
function encryptionFields(saved) {
  const wasOn = saved?.hasPasswords;
  const on = checkbox('encrypted', 'yes', saved?.config.encrypted, h('strong', {}, 'Encrypt new backups with a password'),
    h('small', {}, 'Recommended for S3 and for computers of other people: otherwise whoever can read the backups can read your data, and passwords in .env files.'));
  const password = (label, name, hint) => field(label, input(name, '', { type: 'password', autocomplete: 'new-password', placeholder: wasOn ? 'Saved – leave empty to keep it' : '' }), hint);
  const fields = h('div', {},
    password('Password', 'encryptionPassword', wasOn ? 'With a new password, backups that exist already keep theirs. Composure remembers it to restore them.' : 'At least 12 characters.'),
    password('Repeat the password', 'encryptionRepeat'),
    h('div', { class: 'alert warning' }, 'Write this password down somewhere else, for example in a password manager. If this host is lost, nobody can restore the backups without it. Composure cannot show it to you later.'),
    h('p', { class: 'hint' }, 'Encrypted backups are always compressed archives. The names of folders and volumes, and their sizes, stay readable, so that Composure can find the backups again.'));
  const update = () => (fields.hidden = !on.querySelector('input').checked);
  on.addEventListener('change', update);
  update();
  return h('section', { class: 'card' }, h('h2', {}, 'Encryption'), on, fields);
}

export const placeForm = (role, id = null) => ({
  tab: `${role}s`,
  render: (state) => {
    const saved = id ? state[`${role}s`].find((d) => d.id === id) : null;
    if (id && !saved) return h('div', { class: 'alert error' }, `This ${role} does not exist any more.`);
    const fields = h('div', {});
    const drawFields = (chosen) => fields.replaceChildren(...fieldsFor(role, chosen, saved).flat().filter(Boolean));
    const ssh = ['ssh', 'Another computer', role === 'source' ? 'Such as a VPS, over SSH' : 'With rsync over SSH'];
    const shares = [['nfs', 'NFS share', 'For a NAS or Linux server'], ['smb', 'SMB share', 'For a NAS or Windows']];
    const type = !saved && choices('Type', 'type', role === 'source' ? 'ssh' : 'nfs', role === 'source'
      ? [ssh, ...shares]
      : [...shares, ssh, ['s3', 'S3 bucket', 'Amazon S3, Backblaze B2, MinIO and others'], ['local', 'Folder on this host', 'For backups of other computers, or on another disk']]);
    if (type) {
      type.classList.add('across');
      type.addEventListener('change', () => drawFields(type.querySelector(':checked').value));
    }
    drawFields(saved?.type ?? type.querySelector(':checked').value);
    return [
      h('h1', {}, saved ? `Edit ${saved.name}` : `Add ${role}`),
      form(
        {
          submit: saved ? 'Save and test' : 'Add and test',
          cancel: saved ? `#/${role}s/${id}` : `#/${role}s`,
          save: async (data) => {
            if (data.get('encrypted') && data.get('encryptionPassword') !== data.get('encryptionRepeat')) throw new Error('The two passwords for the encryption are different');
            const result = await api(saved ? 'PUT' : 'POST', saved ? `${role}s/${id}` : `${role}s`, Object.fromEntries(data));
            // A new key has to be allowed on the other computer first; its page says how.
            const newKey = result.config.publicKey && result.config.publicKey !== saved?.config.publicKey;
            if (!newKey) await test(role, result);
            go(`${role}s/${result.id}`);
          },
        },
        h('section', { class: 'card' }, type, field('Name', input('name', saved?.name, { maxlength: 60, placeholder: role === 'source' ? 'VPS' : 'NAS' })), fields),
        role === 'destination' && encryptionFields(saved),
      ),
    ];
  },
});
