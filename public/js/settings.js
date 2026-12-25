import { notificationsCard } from './notifications.js';
import { api, button, field, form, h, input, toast } from './util.js';

export function loginPage({ setup }, done) {
  const password = input('password', '', { type: 'password', autocomplete: setup ? 'new-password' : 'current-password', autofocus: true });
  queueMicrotask(() => password.focus());
  return h('div', { class: 'login card' },
    h('h1', {}, setup ? 'Welcome to Composure' : 'Composure'),
    setup && h('p', { class: 'muted' }, 'Choose a password for this web interface. Whoever has it can read and overwrite every folder on the Docker host, so make it a good one.'),
    form(
      {
        submit: setup ? 'Set password' : 'Log in',
        save: async (data) => {
          if (setup && data.get('password') !== data.get('repeat')) throw new Error('The two passwords are different');
          await api('POST', setup ? 'setup' : 'login', { password: data.get('password') });
          await done();
        },
      },
      field('Password', password, setup && 'At least 8 characters'),
      setup && field('Repeat the password', input('repeat', '', { type: 'password', autocomplete: 'new-password' })),
    ));
}

export function settingsPage() {
  return {
    tab: 'settings',
    load: () => api('GET', 'docker'),
    render: (state, docker) => [
      h('h1', {}, 'Settings'),
      h('section', { class: 'card' },
        h('h2', {}, 'System'),
        h('dl', { class: 'facts' },
          h('dt', {}, 'Docker'), h('dd', {}, docker.ok ? `Connected to ${docker.host} (Docker ${docker.version})` : h('span', { class: 'bad' }, docker.error)),
          h('dt', {}, 'Time zone'), h('dd', {}, state.timeZone, h('span', { class: 'muted' }, ' – schedules use it; set it with the TZ variable')),
          h('dt', {}, 'Version'), h('dd', {}, state.version))),
      notificationsCard(state),
      h('section', { class: 'card' },
        h('h2', {}, 'Password'),
        state.authDisabled
          ? h('p', { class: 'muted' }, 'The login is turned off with the DISABLE_AUTH variable. Whoever can open this page controls the Docker host.')
          : state.fixedPassword ? h('p', { class: 'muted' }, 'The password is set with the ADMIN_PASSWORD variable. Change it there.')
          : form(
            {
              submit: 'Change password',
              save: async (data) => {
                await api('POST', 'password', { current: data.get('current'), password: data.get('password') });
                toast('Password changed. All other sessions have ended.');
                document.querySelectorAll('input[type=password]').forEach((el) => (el.value = ''));
              },
            },
            field('Current password', input('current', '', { type: 'password', autocomplete: 'current-password' })),
            field('New password', input('password', '', { type: 'password', autocomplete: 'new-password' }), 'At least 8 characters'),
          )),
      !state.authDisabled && button('Log out', async () => {
        await api('POST', 'logout');
        window.dispatchEvent(new Event('logged-out'));
      }),
    ],
  };
}
