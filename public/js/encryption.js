// The fields for the password of encrypted backups, for a destination or for a single backup.

import { api, field, h, input } from './util.js';

export function passwordFields(saved) {
  const password = (label, name, hint) => field(label, input(name, '', { type: 'password', autocomplete: 'new-password', placeholder: saved ? 'Saved – leave empty to keep it' : '' }), hint);
  return h('div', { class: 'field' },
    password('Password', 'encryptionPassword', saved ? 'With a new password, backups that exist already keep theirs. Composure remembers it to restore them.' : 'At least 12 characters.'),
    password('Repeat the password', 'encryptionRepeat'),
    h('div', { class: 'alert warning' }, 'Write this password down somewhere else, for example in a password manager. If this host is lost, nobody can restore the backups without it. Composure cannot show it to you later.'),
    h('p', { class: 'hint' }, 'Encrypted backups are always compressed archives. The names of folders and volumes, and their sizes, stay readable, so that Composure can find the backups again.'));
}

export function checkRepeated(data) {
  if (data.get('encryptionPassword') !== data.get('encryptionRepeat')) throw new Error('The two passwords for the encryption are different');
}

/** A field for the password of a backup. It appears when a request sent with send() fails because no saved password fits. */
export function missingPassword() {
  const password = input('password', '', { type: 'password', autocomplete: 'off' });
  const el = field('Password of this backup', password, 'It was set in Composure when the backup was made. It is saved for the next time.');
  el.hidden = true;
  return {
    field: el,
    send: (path, body) => api('POST', path, { ...body, password: password.value }).catch((err) => {
      if (err.status === 423) {
        el.hidden = false;
        password.focus();
      }
      throw err;
    }),
  };
}
