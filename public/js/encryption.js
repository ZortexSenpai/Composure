// The fields for the password of encrypted backups, for a destination or for a single backup.

import { field, h, input } from './util.js';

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
