import { go } from './app.js';
import { api, checkbox, dialog, field, fmtBytes, fmtDate, form, h, input, plural } from './util.js';

export function restoreDialog(backup) {
  const project = backup.parts.find((part) => part.kind === 'project');
  const describe = (part) => [
    h('strong', {}, { project: 'Project folder', folder: part.path, volume: `Volume ${part.name}` }[part.kind]),
    h('small', {}, `${plural(part.files, 'file')}, ${fmtBytes(part.size)}`),
  ];
  dialog((close) => {
    const el = form(
      {
        submit: 'Replace with backup',
        save: async (data) => {
          const files = data.getAll('files');
          const { run } = await api('POST', `backups/${backup.id}/restore`, { files, path: data.get('path') || null });
          close();
          go(`runs/${run}`);
        },
      },
      h('fieldset', { class: 'choices' }, h('legend', {}, 'What to restore'), backup.parts.map((part) => checkbox('files', part.file, true, describe(part)))),
      project && field('Restore the project folder to', input('path', project.path, { class: 'path' }), 'Choose another path to restore a copy next to the original.'),
      h('div', { class: 'alert warning' },
        'Everything in the selected folders and volumes is deleted and replaced with the backup. Files that this backup excludes stay as they are. Containers using them are stopped until the restore is done.'),
    );
    const submit = el.querySelector('[type=submit]');
    submit.classList.replace('primary', 'danger');
    submit.after(h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel'));
    return [h('h2', {}, `Restore ${backup.jobName}`), h('p', { class: 'muted' }, `Backup from ${fmtDate(backup.createdAt)}${backup.host ? `, made on ${backup.host}` : ''}`), el];
  });
}
