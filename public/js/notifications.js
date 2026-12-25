import { go, refresh } from './app.js';
import { api, button, checkbox, choices, confirmDialog, field, form, h, input, select, toast } from './util.js';

/** Name, explanation for the list to choose from, and where messages go. */
const TYPES = {
  ntfy: ['ntfy', 'Push messages to your phone, with ntfy.sh or your own server', (c) => c.url],
  discord: ['Discord', 'A message in a channel', () => 'Discord webhook'],
  telegram: ['Telegram', 'A message from a bot', (c) => `Chat ${c.chat}`],
  email: ['Email', 'Through your mail server', (c) => c.to.join(', ')],
  webhook: ['Webhook', 'JSON for Gotify, Home Assistant, n8n and others', (c) => c.host],
  heartbeat: ['Sign of life', 'For Healthchecks.io, Uptime Kuma and others: they alert you when Composure itself is down', (c) => c.host],
};

const EVENTS = { failures: 'Failures', problems: 'Failures and warnings', all: 'Every backup and restore' };

async function test(channel) {
  const { ok, error } = await api('POST', `channels/${channel.id}/test`);
  const sent = channel.type === 'heartbeat' ? 'reached' : 'was sent a test message';
  toast(ok ? `${channel.name} ${sent}` : error, { error: !ok });
}

/** The part of the settings page. */
export const notificationsCard = ({ channels }) => [
  h('div', { class: 'title' }, h('h2', { class: 'section-title' }, 'Notifications'), h('a', { class: 'btn', href: '#/notifications/new' }, 'Add notification')),
  channels.length
    ? h('section', { class: 'card flush' }, h('ul', { class: 'rows' }, channels.map((c) =>
      h('li', { class: 'row' },
        h('div', { class: 'row-main' }, h('a', { class: 'row-title', href: `#/notifications/${c.id}` }, c.name), h('div', { class: 'muted path' }, TYPES[c.type][2](c.config))),
        h('div', { class: 'row-info' }, c.error
          ? h('span', { class: 'bad clamp' }, c.error)
          : h('span', { class: 'muted' }, c.type === 'heartbeat' ? 'Every minute' : EVENTS[c.events])),
        button('Test', async () => {
          await test(c);
          await refresh({ force: true });
        }, { busy: 'Sending…', 'aria-label': `Test ${c.name}` })))))
    : h('section', { class: 'card' }, h('p', { class: 'empty' }, 'Composure can tell you when a backup fails, through ntfy, Discord, Telegram, email or a webhook.')),
];

/** Shown on the start page when messages do not arrive. */
export const undelivered = ({ channels }) =>
  channels.filter((c) => c.error).map((c) => h('a', { class: 'alert warning', href: `#/notifications/${c.id}` }, `Notifications to "${c.name}" do not work: ${c.error}`));

function fieldsFor(type, saved) {
  const c = saved?.config ?? {};
  const secret = (label, name, hint, { kept = Boolean(saved), ...attrs } = {}) =>
    field(label, input(name, '', { type: 'password', autocomplete: 'new-password', placeholder: kept ? 'Saved – leave empty to keep it' : '', ...attrs }), hint);

  if (type === 'ntfy') {
    return [
      field('Address of the topic', input('url', c.url, { class: 'path', placeholder: 'https://ntfy.sh/my-backups' }),
        'Subscribe to the same topic in the ntfy app. On ntfy.sh, whoever knows the name of a topic can read it, so choose one that nobody can guess.'),
      secret('Access token', 'token', 'Optional, for topics that are protected.', { kept: saved?.hasSecrets }),
      saved?.hasSecrets && checkbox('removeToken', 'yes', false, 'Remove the saved token'),
    ];
  }
  if (type === 'discord') return [secret('Webhook URL', 'url', 'In Discord: Edit channel → Integrations → Webhooks → New webhook → Copy webhook URL.')];
  if (type === 'telegram') {
    return [
      secret('Bot token', 'token', 'Create a bot by writing to @BotFather. Then send your bot a message, or it may not write to you.'),
      field('Chat ID', input('chat', c.chat, { class: 'path', placeholder: '123456789' }), '@userinfobot tells you your own. Those of groups begin with a minus.'),
    ];
  }
  if (type === 'email') {
    const security = select('security', c.security ?? 'starttls', [['starttls', 'STARTTLS (usually port 587)'], ['tls', 'TLS (usually port 465)'], ['none', 'None (only inside your own network)']]);
    const port = input('port', String(c.port ?? 587), { type: 'number', min: 1, max: 65535, class: 'short' });
    security.addEventListener('change', () => (port.value = { starttls: 587, tls: 465, none: 25 }[security.value]));
    return [
      field('Mail server', input('host', c.host, { placeholder: 'smtp.example.com' })),
      field('Encryption', security),
      field('Port', port),
      field('User', input('user', c.user), 'Leave empty if the server needs no login.'),
      secret('Password', 'password', 'Many providers need an app password here instead of your normal one.', { kept: Boolean(c.user) }),
      field('From', input('from', c.from, { type: 'email', placeholder: 'composure@example.com' })),
      field('To', input('to', c.to?.join(', '), { placeholder: 'me@example.com' }), 'Separate several addresses with commas.'),
    ];
  }
  if (type === 'webhook') {
    return [secret('Address', 'url', 'Composure sends a POST request with JSON there: title, message, priority, status, kind, name and at. For Gotify, use https://gotify.example.com/message?token=…')];
  }
  return [
    secret('Address', 'url', 'Composure calls it every minute. Healthchecks.io calls it ping URL, Uptime Kuma push URL.'),
    h('p', { class: 'hint' }, 'Set the service up to expect a call every minute, and to wait 5 minutes or more before it alerts you: updates and restarts take a moment. It does not learn about failed backups this way, so add a notification for those too.'),
  ];
}

export const notificationForm = (id = null) => ({
  tab: 'settings',
  render: (state) => {
    const saved = id ? state.channels.find((c) => c.id === id) : null;
    if (id && !saved) return h('div', { class: 'alert error' }, 'This notification does not exist any more.');
    const name = input('name', saved?.name, { maxlength: 60 });
    const fields = h('div', {});
    const events = choices('Tell me about', 'events', saved?.events ?? 'problems', [
      ['problems', 'Failures and warnings', 'A warning means that the backup exists, but that something needs a look.'],
      ['failures', 'Only failures'],
      ['all', EVENTS.all],
    ]);
    const type = !saved && choices('Service', 'type', 'ntfy', Object.entries(TYPES).map(([key, [title, hint]]) => [key, title, hint]));
    const draw = (chosen) => {
      if (!saved) name.value = TYPES[chosen][0];
      fields.replaceChildren(...fieldsFor(chosen, saved).filter(Boolean));
      events.hidden = chosen === 'heartbeat';
    };
    if (type) {
      type.classList.add('across');
      type.addEventListener('change', () => draw(type.querySelector(':checked').value));
    }
    draw(saved?.type ?? 'ntfy');
    return [
      h('div', { class: 'title' }, h('h1', {}, saved ? `Edit ${saved.name}` : 'Add notification'),
        saved && button('Remove…', () => confirmDialog({
          title: `Remove "${saved.name}"?`,
          text: 'Nothing will be sent there any more.',
          action: 'Remove',
          run: async () => {
            await api('DELETE', `channels/${id}`);
            go('settings');
          },
        }))),
      saved?.error && h('div', { class: 'alert error' }, saved.error),
      form(
        {
          submit: saved ? 'Save and test' : 'Add and test',
          cancel: '#/settings',
          save: async (data) => {
            const channel = await api(saved ? 'PUT' : 'POST', saved ? `channels/${id}` : 'channels', Object.fromEntries(data));
            await test(channel);
            go('settings');
          },
        },
        h('section', { class: 'card' }, type, field('Name', name), fields, events),
      ),
    ];
  },
});
