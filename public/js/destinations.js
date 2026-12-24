import { go, refresh } from './app.js';
import { backupsTable } from './backups.js';
import { api, button, checkbox, choices, confirmDialog, copyText, field, fmtBytes, form, h, input, plural, relative, select, statusIcon, toast } from './util.js';

const TYPES = { nfs: 'NFS share', smb: 'SMB share', ssh: 'SSH (rsync)' };

function address({ type, config: c }) {
  if (type === 'nfs') return `${c.host}:${c.share}${c.folder ? `/${c.folder}` : ''}`;
  if (type === 'smb') return `//${c.host}/${c.share}${c.folder ? `/${c.folder}` : ''}`;
  return `${c.user}@${c.host}${c.port === 22 ? '' : `:${c.port}`}:${c.folder}`;
}

async function test(destination) {
  const result = await api('POST', `destinations/${destination.id}/test`);
  toast(result.ok ? `${destination.name} works` : result.error, { error: !result.ok });
  await refresh();
}

const testButton = (destination) => button('Test', () => test(destination), { busy: 'Testing…', 'aria-label': `Test ${destination.name}` });

function testResult({ test: result }) {
  if (!result) return h('span', { class: 'muted' }, 'Not tested yet');
  if (!result.ok) return [h('span', { class: 'bad clamp' }, result.error)];
  return ['Works', result.free !== undefined && `, ${fmtBytes(result.free)} free`, h('div', { class: 'muted small' }, 'Tested ', relative(result.at))];
}

export const destinationsPage = () => ({
  tab: 'destinations',
  live: true,
  render: ({ destinations }) => [
    h('div', { class: 'title' }, h('h1', {}, 'Destinations'), h('a', { class: 'btn primary', href: '#/destinations/new' }, 'Add destination')),
    destinations.length
      ? h('section', { class: 'card flush' }, h('ul', { class: 'rows' }, destinations.map((d) =>
        h('li', { class: 'row' },
          statusIcon(d.test ? (d.test.ok ? 'success' : 'failed') : 'none'),
          h('div', { class: 'row-main' }, h('a', { class: 'row-title', href: `#/destinations/${d.id}` }, d.name), h('div', { class: 'muted path' }, address(d))),
          h('div', { class: 'row-info' }, h('div', { class: 'label' }, 'Connection'), h('div', {}, testResult(d))),
          h('div', { class: 'row-info' }, h('div', { class: 'label' }, 'Backups'), h('div', {}, d.backups ? `${plural(d.backups.count, 'backup')}, ${fmtBytes(d.backups.bytes)}` : 'None')),
          testButton(d)))))
      : h('section', { class: 'card' }, h('p', { class: 'empty' }, 'Add the NFS or SMB share, or the computer with SSH, that should hold your backups.')),
  ],
});

function publicKey({ config }) {
  const command = `mkdir -p ~/.ssh && echo '${config.publicKey}' >> ~/.ssh/authorized_keys && chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys`;
  return h('section', { class: 'card' },
    h('h2', {}, 'Public key'),
    h('p', { class: 'muted' }, `Composure logs in with this key. Allow it by running this on ${config.host}, as ${config.user}:`),
    h('pre', { class: 'code' }, command),
    button('Copy command', () => copyText(command)));
}

export const destinationPage = (id) => ({
  tab: 'destinations',
  live: true,
  load: () => api('GET', `backups?destination=${id}`),
  render: (state, backups) => {
    const d = state.destinations.find((x) => x.id === id);
    if (!d) return h('div', { class: 'alert error' }, 'This destination does not exist any more.');
    const groups = Map.groupBy(backups, (b) => `${b.folder}\n${b.jobName}`);
    const users = state.jobs.filter((job) => job.destinationId === id);
    return [
      h('div', { class: 'title' }, h('h1', {}, d.name),
        h('a', { class: 'btn', href: `#/destinations/${id}/edit` }, 'Edit'),
        button('Remove…', () => confirmDialog({
          title: `Remove "${d.name}"?`,
          text: 'Composure forgets this destination and its credentials. The backups stored there are not deleted.',
          action: 'Remove',
          run: async () => {
            await api('DELETE', `destinations/${id}`);
            go('destinations');
          },
        }), { disabled: users.length > 0, title: users.length ? 'Still used by a backup' : null }),
        testButton(d)),
      h('section', { class: 'card' }, h('dl', { class: 'facts' },
        h('dt', {}, 'Type'), h('dd', {}, TYPES[d.type]),
        h('dt', {}, 'Address'), h('dd', { class: 'path' }, address(d)),
        h('dt', {}, 'Connection'), h('dd', {}, testResult(d)),
        d.fingerprint && [h('dt', {}, 'Host key'), h('dd', { class: 'path' }, d.fingerprint)],
        users.length > 0 && [h('dt', {}, 'Used by'), h('dd', {}, users.map((job, i) => [i > 0 && ', ', h('a', { href: `#/jobs/${job.id}` }, job.name)]))])),
      d.config.publicKey && !d.test?.ok && publicKey(d),
      h('div', { class: 'title' }, h('h2', { class: 'section-title' }, 'Backups stored here'),
        button('Look for backups', async () => {
          const { found, added, removed } = await api('POST', `destinations/${id}/scan`);
          toast(`Found ${plural(found, 'backup')}${added ? `, ${added} new` : ''}${removed ? `, ${removed} gone` : ''}`);
          await refresh();
        }, { busy: 'Looking…' })),
      backups.length
        ? [...groups.values()].map((group) => h('section', { class: 'card' }, h('h2', {}, group[0].jobName), h('p', { class: 'muted path small' }, group[0].folder), backupsTable(group, {})))
        : h('div', { class: 'card' }, h('p', { class: 'empty' }, 'None known. If this destination holds backups from an earlier installation, look for them.')),
    ];
  },
});

const VERSION_OPTIONS = {
  nfs: [['', 'Automatic'], ['4.2', 'NFS 4.2'], ['4.1', 'NFS 4.1'], ['4', 'NFS 4.0'], ['3', 'NFS 3']],
  smb: [['', 'Automatic'], ['3.1.1', 'SMB 3.1.1'], ['3.0', 'SMB 3.0'], ['2.1', 'SMB 2.1'], ['2.0', 'SMB 2.0'], ['1.0', 'SMB 1 (insecure)']],
};

function fieldsFor(type, d) {
  const c = d?.config ?? {};
  const password = (label) => field(label, input('password', '', { type: 'password', autocomplete: 'new-password', placeholder: d?.hasSecrets && c.auth !== 'key' ? 'Saved – leave empty to keep it' : '' }),
    'Stored encrypted, and never shown again.');
  const advanced = h('details', { open: Boolean(c.version || c.options) }, h('summary', {}, 'Advanced'),
    field('Protocol version', select('version', c.version ?? '', VERSION_OPTIONS[type] ?? [])),
    field('Mount options', input('options', c.options, { class: 'path' }), 'Optional, separated by commas.'));

  if (type === 'nfs') {
    return [
      field('Server', input('host', c.host, { placeholder: 'nas.lan' }), 'Host name or IP address'),
      field('Export', input('share', c.share, { class: 'path', placeholder: '/mnt/user/backups' }), 'The full path that the server exports.'),
      field('Folder', input('folder', c.folder, { class: 'path' }), 'Optional: a folder inside the export. It is created if it does not exist.'),
      advanced,
    ];
  }
  if (type === 'smb') {
    return [
      field('Server', input('host', c.host, { placeholder: 'nas.lan' }), 'Host name or IP address'),
      field('Share', input('share', c.share, { placeholder: 'backups' }), 'Just the name of the share.'),
      field('Folder', input('folder', c.folder, { class: 'path' }), 'Optional: a folder inside the share. It is created if it does not exist.'),
      field('User', input('user', c.user), 'Leave empty for guest access.'),
      password('Password'),
      field('Domain', input('domain', c.domain), 'Optional, only for Windows domains.'),
      advanced,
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
    field('User', input('user', c.user)),
    field('Folder', input('folder', c.folder, { class: 'path', placeholder: '/srv/backups' }), 'An absolute path, or one relative to the home folder.'),
    login, keys, passwords,
    c.hostKey && checkbox('forgetHostKey', 'yes', false, 'Forget the host key. Do this if you have reinstalled the other computer.'),
  ];
}

export const destinationForm = ({ id }) => ({
  tab: 'destinations',
  render: (state) => {
    const saved = id ? state.destinations.find((d) => d.id === id) : null;
    if (id && !saved) return h('div', { class: 'alert error' }, 'This destination does not exist any more.');
    const fields = h('div', {});
    const type = !saved && choices('Type', 'type', 'nfs', [['nfs', 'NFS share', 'For a NAS or Linux server'], ['smb', 'SMB share', 'For a NAS or Windows'], ['ssh', 'Another computer', 'With rsync over SSH']]);
    if (type) {
      type.classList.add('across');
      type.addEventListener('change', () => fields.replaceChildren(...fieldsFor(type.querySelector(':checked').value).flat().filter(Boolean)));
    }
    fields.replaceChildren(...fieldsFor(saved?.type ?? 'nfs', saved).flat().filter(Boolean));
    return [
      h('h1', {}, saved ? `Edit ${saved.name}` : 'Add destination'),
      form(
        {
          submit: saved ? 'Save and test' : 'Add and test',
          cancel: saved ? `#/destinations/${id}` : '#/destinations',
          save: async (data) => {
            const result = await api(saved ? 'PUT' : 'POST', saved ? `destinations/${id}` : 'destinations', Object.fromEntries(data));
            // A new key has to be allowed on the other computer first; its page says how.
            const newKey = result.config.publicKey && result.config.publicKey !== saved?.config.publicKey;
            if (!newKey) await test(result);
            go(`destinations/${result.id}`);
          },
        },
        h('section', { class: 'card' }, type, field('Name', input('name', saved?.name, { maxlength: 60, placeholder: 'NAS' })), fields),
      ),
    ];
  },
});
