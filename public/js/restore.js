import { go } from './app.js';
import { chooseSourceFolder } from './folders.js';
import { api, browseField, checkbox, dialog, field, fmtBytes, fmtDate, form, h, input, plural, select } from './util.js';

export function restoreDialog(backup, sources) {
  const project = backup.parts.find((part) => part.kind === 'project');
  const describe = (part) => [
    h('strong', {}, { project: 'Project folder', folder: part.path, volume: `Volume ${part.name}` }[part.kind]),
    h('small', {}, `${plural(part.files, 'file')}, ${fmtBytes(part.size)}`),
  ];
  const boxes = backup.parts.map((part) => checkbox('files', part.file, true, describe(part)));

  // Back to where it came from, unless another place is chosen. If that is unknown, it has to be.
  const origin = backup.sourceId === undefined ? 'unknown' : String(backup.sourceId ?? '');
  const target = select('sourceId', origin, [
    ...(origin === 'unknown' ? [['unknown', 'Choose…']] : []),
    ['', 'This Docker host'],
    ...sources.map((s) => [String(s.id), s.name]),
  ]);
  const chosenSource = () => sources.find((s) => String(s.id) === target.value) ?? null;
  const path = project && input('path', project.path, { class: 'path' });
  const containers = h('span', {});
  // Only shown when it turns out that no saved password fits.
  const password = input('password', '', { type: 'password', autocomplete: 'off' });
  const passwordField = field('Password of this backup', password, 'It was set in Composure when the backup was made. It is saved for the next time.');
  passwordField.hidden = true;
  const update = () => {
    const isShare = chosenSource() && chosenSource().type !== 'ssh';
    containers.textContent = isShare
      ? 'Stop the containers that use them yourself: Composure cannot do that on a share.'
      : 'Containers using them are stopped until the restore is done.';
    for (const [i, { kind }] of backup.parts.entries()) {
      const box = boxes[i].querySelector('input');
      box.disabled = kind === 'volume' && isShare;
      // Other folders would replace whatever is at the same path elsewhere.
      box.checked = !box.disabled && (kind !== 'folder' || target.value === origin);
    }
  };
  target.addEventListener('change', update);
  update();

  dialog((close) => {
    const el = form(
      {
        submit: 'Replace with backup',
        save: async (data) => {
          if (target.value === 'unknown') throw new Error('Choose where to restore to');
          const { run } = await api('POST', `backups/${backup.id}/restore`, {
            files: data.getAll('files'),
            path: data.get('path') || null,
            sourceId: Number(target.value) || null,
            password: password.value,
          }).catch((err) => {
            if (err.status === 423) {
              passwordField.hidden = false;
              password.focus();
            }
            throw err;
          });
          close();
          go(`runs/${run}`);
        },
      },
      (sources.length > 0 || origin !== '') && field('Restore to', target,
        origin === 'unknown' && `This backup was made from "${backup.source.name}", which is not one of your sources any more.`),
      h('fieldset', { class: 'choices' }, h('legend', {}, 'What to restore'), boxes),
      project && browseField('Restore the project folder to', path, 'Choose another path to restore a copy next to the original.',
        () => chooseSourceFolder(chosenSource(), { folder: path.value, choose: (chosen) => (path.value = chosen) })),
      h('div', { class: 'alert warning' },
        'Everything in the selected folders and volumes is deleted and replaced with the backup. Files that this backup excludes stay as they are. ', containers),
      passwordField,
    );
    const submit = el.querySelector('[type=submit]');
    submit.classList.replace('primary', 'danger');
    submit.after(h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel'));
    const from = backup.source ? `"${backup.source.name}"` : backup.host;
    return [h('h2', {}, `Restore ${backup.jobName}`), h('p', { class: 'muted' }, `Backup from ${fmtDate(backup.createdAt)}${from ? `, made on ${from}` : ''}`), el];
  });
}
