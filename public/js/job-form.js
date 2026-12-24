import { go } from './app.js';
import { WEEKDAY_OPTIONS, buildSchedule, parseSchedule } from './schedule.js';
import { api, checkbox, choices, field, form, h, input, select, toast } from './util.js';

const EMPTY = {
  name: '', project: null, path: '', extraPaths: [], volumeMode: 'selected', volumes: [], excludes: [],
  containers: 'stop', format: 'archive', schedule: '0 3 * * *', keep: 7,
};

const lines = (text) => String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean);

function scheduleFields(cron) {
  const schedule = parseSchedule(cron);
  const kind = select('kind', schedule.kind, [['off', 'Only by hand'], ['daily', 'Every day'], ['weekly', 'Every week'], ['monthly', 'Every month'], ['custom', 'Cron expression']]);
  const days = Array.from({ length: 28 }, (_, i) => [String(i + 1), `Day ${i + 1}`]);
  if (Number(schedule.day) > 28) days.push([schedule.day, `Day ${schedule.day}`]);
  const extra = {
    weekly: select('weekday', schedule.weekday, WEEKDAY_OPTIONS, { 'aria-label': 'Day of the week' }),
    monthly: select('day', schedule.day, days, { 'aria-label': 'Day of the month' }),
    time: input('time', schedule.time, { type: 'time', required: true, 'aria-label': 'Time' }),
    custom: input('cron', schedule.cron || '0 3 * * *', { class: 'path', 'aria-label': 'Cron expression: minute, hour, day of month, month, day of week' }),
  };
  const update = () => {
    extra.weekly.hidden = kind.value !== 'weekly';
    extra.monthly.hidden = kind.value !== 'monthly';
    extra.custom.hidden = kind.value !== 'custom';
    extra.time.hidden = kind.value === 'off' || kind.value === 'custom';
  };
  kind.addEventListener('change', update);
  update();
  kind.id = 'schedule';
  return h('div', { class: 'field' }, h('label', { for: 'schedule' }, 'When'), h('div', { class: 'inline' }, kind, extra.weekly, extra.monthly, extra.time, extra.custom));
}

export const jobForm = ({ id, project: preset }) => ({
  tab: 'backups',
  load: () => api('GET', 'docker'),
  render: (state, docker) => {
    const saved = id ? state.jobs.find((j) => j.id === id) : null;
    if (id && !saved) return h('div', { class: 'alert error' }, 'This backup does not exist any more.');
    if (!state.destinations.length) {
      return [h('h1', {}, 'New backup'), h('section', { class: 'card' }, h('p', {}, 'A backup needs a destination. Add one first.'), h('a', { class: 'btn primary', href: '#/destinations/new' }, 'Add destination'))];
    }
    const job = { ...EMPTY, destinationId: state.destinations[0].id, ...saved };
    const known = (name) => docker.projects.find((p) => p.name === name);

    const name = input('name', job.name, { maxlength: 60 });
    const path = input('path', job.path, { class: 'path', placeholder: '/opt/stacks/app' });
    const projectNames = docker.projects.map((p) => p.name);
    if (job.project && !projectNames.includes(job.project)) projectNames.push(job.project);
    const project = select('project', job.project ?? '', [['', 'None'], ...projectNames.map((p) => [p, p])]);
    const extraPaths = h('textarea', { name: 'extraPaths', rows: 2, class: 'path', spellcheck: 'false', value: job.extraPaths.join('\n') });
    const outside = h('div', { class: 'alert warning', hidden: true });
    const volumes = h('div', { class: 'volumes' });

    // Folders the project's containers use, but that are not in the project folder.
    const drawOutside = () => {
      const missing = (known(project.value)?.otherPaths ?? []).filter((p) => !lines(extraPaths.value).includes(p));
      outside.hidden = !missing.length;
      outside.replaceChildren(
        h('p', {}, 'This project also uses folders outside the project folder. They are not backed up unless you add them:'),
        h('ul', { class: 'plain' }, missing.map((p) => h('li', {}, h('span', { class: 'path' }, p),
          h('button', { type: 'button', class: 'btn small', onclick: () => {
            extraPaths.value = [...lines(extraPaths.value), p].join('\n');
            drawOutside();
          } }, 'Add')))));
    };

    const drawVolumes = (mode, chosen) => {
      const own = known(project.value)?.volumes ?? [];
      const others = [...new Set([...docker.volumes, ...chosen])].filter((v) => !own.includes(v)).sort();
      const list = [...own, ...others];
      const boxes = h('div', { class: 'checks' }, list.length ? list.map((v) => checkbox('volumes', v, chosen.includes(v), v)) : h('p', { class: 'muted' }, 'There are no volumes.'));
      const radios = choices('Volumes', 'volumeMode', mode, [
        ...(project.value ? [['project', `All volumes of ${project.value}`, `${own.length ? own.join(', ') : 'None at the moment'}. New ones are included automatically.`]] : []),
        ['selected', 'Only these', 'Choose none to back up just the folders.'],
      ]);
      const update = () => (boxes.hidden = radios.querySelector(':checked')?.value !== 'selected');
      radios.addEventListener('change', update);
      update();
      volumes.replaceChildren(radios, boxes);
    };

    const choose = () => {
      const found = known(project.value);
      if (found) {
        if (!name.value || projectNames.includes(name.value)) name.value = found.name;
        path.value = found.path ?? '';
      }
      drawVolumes(project.value ? 'project' : 'selected', []);
      drawOutside();
    };
    project.addEventListener('change', choose);
    extraPaths.addEventListener('input', drawOutside);
    if (saved) {
      drawVolumes(job.volumeMode, job.volumes);
      drawOutside();
    } else {
      project.value = projectNames.includes(preset) ? preset : '';
      choose();
    }

    const format = choices('Format', 'format', job.format, [
      ['archive', 'Compressed archives', 'One .tar.gz per folder and volume. Works everywhere and keeps owners, permissions and all attributes.'],
      ['files', 'Plain files', 'Browsable folders. Unchanged files are shared between backups, so each new one only takes the space of what changed. Not for SMB.'],
    ]);
    const destination = select('destinationId', String(job.destinationId), state.destinations.map((d) => [String(d.id), d.name]));

    return [
      h('h1', {}, saved ? `Edit ${saved.name}` : 'New backup'),
      !docker.ok && h('div', { class: 'alert error' }, docker.error),
      form(
        {
          submit: saved ? 'Save' : 'Create backup',
          cancel: saved ? `#/jobs/${id}` : '#/',
          save: async (data) => {
            const value = Object.fromEntries(data);
            const result = await api(saved ? 'PUT' : 'POST', saved ? `jobs/${id}` : 'jobs', {
              name: value.name,
              project: value.project,
              path: value.path,
              extraPaths: lines(value.extraPaths),
              excludes: lines(value.excludes),
              volumeMode: value.volumeMode,
              volumes: value.volumeMode === 'selected' ? data.getAll('volumes') : [],
              containers: value.containers,
              format: value.format,
              destinationId: Number(value.destinationId),
              schedule: buildSchedule(value),
              keep: Number(value.keep || 0),
            });
            toast(saved ? 'Saved' : 'Backup created');
            go(`jobs/${result.id}`);
          },
        },
        h('section', { class: 'card' },
          h('h2', {}, 'What'),
          field('Compose project', project, 'Projects are found through their containers. A project that has never been started is not listed; enter its folder below.'),
          field('Name', name),
          field('Project folder', path, 'The folder with the Compose file, as a path on the Docker host.'),
          outside,
          field('More folders', extraPaths, 'Optional, one per line.'),
          field('Exclude', h('textarea', { name: 'excludes', rows: 2, class: 'path', spellcheck: 'false', value: job.excludes.join('\n') }),
            'Optional, one per line. "node_modules" matches at any depth, "data/cache" from the top of the folder; * and ** are wildcards.'),
          volumes),
        h('section', { class: 'card' },
          h('h2', {}, 'How'),
          choices('Containers', 'containers', job.containers, [
            ['stop', 'Stop during the backup', 'The safe choice for databases. They start again as soon as the data has been read, before a slow upload over SSH.'],
            ['pause', 'Pause during the backup', 'Faster, but a restored database starts up as if after a power cut.'],
            ['keep', 'Keep running', 'Only for data that nothing writes to. Databases copied while running are often damaged.'],
          ]),
          format),
        h('section', { class: 'card' },
          h('h2', {}, 'Where and when'),
          field('Destination', destination),
          scheduleFields(job.schedule),
          field('Backups to keep', input('keep', String(job.keep), { type: 'number', min: 0, class: 'short' }), 'Older ones are deleted after each successful backup. 0 keeps all.')),
      ),
    ];
  },
});
