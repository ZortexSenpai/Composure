import { go } from './app.js';
import { checkRepeated, passwordFields } from './encryption.js';
import { chooseDestinationFolder, chooseSourceFolder } from './folders.js';
import { WEEKDAY_OPTIONS, buildSchedule, parseSchedule } from './schedule.js';
import { api, browseField, checkbox, choices, field, form, h, input, location, select, toast } from './util.js';

const EMPTY = {
  name: '', project: null, path: '', extraPaths: [], volumeMode: 'selected', volumes: [], excludes: [],
  containers: 'stop', format: 'archive', schedule: '0 3 * * *', keep: 7,
};

/** The folder a backup gets unless another one is chosen. The same as slug() in worker/names.js. */
const folderFor = (name) =>
  name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9_]+/g, '-').replace(/^[-_]+|-+$/g, '').slice(0, 63).replace(/-+$/, '')
  || (name && 'backup');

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

const NO_DOCKER = { ok: true, projects: [], volumes: [] };

export const jobForm = ({ id, project: preset, sourceId = null }) => ({
  tab: 'backups',
  render: (state) => {
    const saved = id ? state.jobs.find((j) => j.id === id) : null;
    if (id && !saved) return h('div', { class: 'alert error' }, 'This backup does not exist any more.');
    if (!state.destinations.length) {
      return [h('h1', {}, 'New backup'), h('section', { class: 'card' }, h('p', {}, 'A backup needs a destination. Add one first.'), h('a', { class: 'btn primary', href: '#/destinations/new' }, 'Add destination'))];
    }
    const job = { ...EMPTY, sourceId, destinationId: state.destinations[0].id, ...saved };
    let docker = NO_DOCKER; // of the chosen source, once it has answered
    const known = (name) => docker.projects.find((p) => p.name === name);

    const source = select('sourceId', String(job.sourceId ?? ''), [['', 'This Docker host'], ...state.sources.map((s) => [String(s.id), s.name])]);
    const chosenSource = () => state.sources.find((s) => String(s.id) === source.value) ?? null;
    const isShare = () => Boolean(chosenSource() && chosenSource().type !== 'ssh');
    const connection = h('div', { class: 'connection', role: 'status' });

    const name = input('name', job.name, { maxlength: 60 });
    const path = input('path', job.path, { class: 'path' });
    const project = select('project', '', []);
    const setProjects = (chosen) => {
      const names = docker.projects.map((p) => p.name);
      if (chosen && !names.includes(chosen)) names.push(chosen);
      project.replaceChildren(...[['', 'None'], ...names.map((p) => [p, p])].map(([key, label]) => h('option', { value: key }, label)));
      project.value = chosen ?? '';
    };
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

    const chosenVolumes = () => [...volumes.querySelectorAll('[name=volumes]:checked')].map((box) => box.value);

    // Where the backups go. The folder follows the name until another one is chosen.
    const destination = select('destinationId', String(job.destinationId), state.destinations.map((d) => [String(d.id), d.name]));
    const folder = input('folder', job.folder ?? '', { class: 'path', maxlength: 1024 });
    const target = h('span', { class: 'path' });
    const moved = h('div', { class: 'alert warning', hidden: true },
      'Backups made so far stay in the old folder. You can still restore them, but they are no longer deleted automatically.');
    let ownFolder = Boolean(saved);
    const cleanFolder = () => folder.value.trim().split(/[\\/]+/).filter(Boolean).join('/');
    const chosenDestination = () => state.destinations.find((d) => d.id === Number(destination.value));
    const encryption = choices('Encryption', 'encryption', job.hasPassword ? 'own' : 'destination', [
      ['destination', 'Same as the destination', ' '],
      ['own', 'Own password', 'Only this backup uses it, for example if other people may open the others.'],
    ]);
    const ownPassword = passwordFields(job.hasPassword);
    const drawEncryption = () => {
      const { name: at, config } = chosenDestination();
      encryption.querySelector('small').textContent = config.encrypted ? `"${at}" encrypts new backups.` : `"${at}" does not encrypt backups.`;
      ownPassword.hidden = encryption.querySelector(':checked').value !== 'own';
    };
    encryption.addEventListener('change', drawEncryption);
    destination.addEventListener('change', drawEncryption);
    drawEncryption();
    const drawTarget = () => {
      target.textContent = location(chosenDestination(), cleanFolder());
      moved.hidden = !saved?.backups || (cleanFolder() === saved.folder && chosenDestination().id === saved.destinationId);
    };
    const followName = () => {
      if (!ownFolder) folder.value = folderFor(name.value);
      drawTarget();
    };
    name.addEventListener('input', followName);
    destination.addEventListener('change', drawTarget);
    folder.addEventListener('input', () => {
      ownFolder = true;
      drawTarget();
    });
    const folderField = browseField('Folder', folder, ['Backups are stored in ', target, '. It is created if it does not exist.'], () =>
      chooseDestinationFolder(chosenDestination(), {
        folder: folder.value,
        suggestion: folderFor(name.value),
        choose: (chosen) => {
          folder.value = chosen;
          ownFolder = true;
          drawTarget();
          folder.focus();
        },
      }));

    let filled = {}; // what was taken from the chosen project, and may be replaced by another one
    const choose = () => {
      const found = known(project.value);
      if (!name.value || name.value === filled.name) name.value = found?.name ?? '';
      if (found || path.value === filled.path) path.value = found?.path ?? '';
      filled = { name: found?.name, path: found?.path };
      followName();
      drawVolumes(project.value ? 'project' : 'selected', []);
      drawOutside();
    };
    project.addEventListener('change', choose);
    extraPaths.addEventListener('input', drawOutside);

    const projectField = field('Compose project', project, 'Projects are found through their containers. A project that has never been started is not listed; enter its folder below.');
    const pathField = browseField('Project folder', path, h('span', {}), () => chooseSourceFolder(chosenSource(), {
      folder: path.value,
      choose: (chosen) => {
        path.value = chosen;
        path.focus();
      },
    }));
    const containers = choices('Containers', 'containers', job.containers, [
      ['stop', 'Stop during the backup', 'The safe choice for databases.'],
      ['pause', 'Pause during the backup', 'Faster, but a restored database starts up as if after a power cut.'],
      ['keep', 'Keep running', 'Only for data that nothing writes to. Databases copied while running are often damaged.'],
    ]);

    /** Adapts the form to the source, and asks it for its projects. The first time, `job` is kept as it is. */
    let request = 0;
    const connect = async (first) => {
      const id = (request += 1);
      const from = chosenSource();
      const share = isShare();
      projectField.hidden = volumes.hidden = containers.hidden = share;
      path.placeholder = share ? '/app' : '/opt/stacks/app';
      pathField.querySelector('.hint').textContent = share
        ? `The folder with the Compose file, from the top of the share. A single / is the whole share.`
        : `The folder with the Compose file, as a path on ${from ? `"${from.name}"` : 'the Docker host'}.`;
      containers.querySelector('small').textContent = from
        ? 'The safe choice for databases. Most data is copied before that, so they are only stopped while the latest changes are copied.'
        : 'The safe choice for databases. They start again as soon as the data has been read, before a slow upload over SSH or to S3.';

      const wanted = { project: first ? (saved ? saved.project : preset) : project.value, volumes: first ? job.volumes : [] };
      docker = NO_DOCKER;
      setProjects(wanted.project);
      drawVolumes(saved && first ? job.volumeMode : wanted.project ? 'project' : 'selected', wanted.volumes);
      drawOutside();
      connection.replaceChildren();
      if (share) return;
      project.disabled = true;
      connection.replaceChildren(h('p', { class: 'loading muted' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), from ? `Connecting to ${from.name}…` : 'Looking for projects…'));
      const answer = await api('GET', from ? `sources/${from.id}/docker` : 'docker').catch((err) => ({ ...NO_DOCKER, ok: false, error: err.message }));
      if (id !== request) return;
      docker = answer;
      project.disabled = false;
      connection.replaceChildren(...(docker.ok ? [] : [h('div', { class: 'alert error' }, h('p', {}, docker.error),
        docker.connected && h('p', {}, 'Without Docker, only folders can be backed up: enter them below, choose no volumes, and let the containers keep running.'))]));
      if (saved && first) {
        // What was changed while waiting counts.
        const mode = volumes.querySelector('[name=volumeMode]:checked')?.value ?? job.volumeMode;
        setProjects(wanted.project);
        drawVolumes(mode, chosenVolumes());
        drawOutside();
        filled = { path: known(wanted.project)?.path };
      } else {
        setProjects(known(wanted.project) ? wanted.project : '');
        choose();
      }
    };
    source.addEventListener('change', () => connect(false));
    connect(true);
    if (saved) drawTarget();
    else followName();

    const format = choices('Format', 'format', job.format, [
      ['archive', 'Compressed archives', 'One .tar.gz per folder and volume. Works everywhere and keeps owners, permissions and all attributes.'],
      ['files', 'Plain files', 'Browsable folders. Unchanged files are shared between backups, so each new one only takes the space of what changed. Not for SMB and S3, and not encrypted.'],
    ]);

    return [
      h('h1', {}, saved ? `Edit ${saved.name}` : 'New backup'),
      form(
        {
          submit: saved ? 'Save' : 'Create backup',
          cancel: saved ? `#/jobs/${id}` : '#/',
          save: async (data) => {
            const value = Object.fromEntries(data);
            if (value.encryption === 'own') checkRepeated(data);
            const share = isShare();
            const result = await api(saved ? 'PUT' : 'POST', saved ? `jobs/${id}` : 'jobs', {
              name: value.name,
              sourceId: Number(value.sourceId) || null,
              project: share ? null : project.value,
              path: value.path,
              extraPaths: lines(value.extraPaths),
              excludes: lines(value.excludes),
              volumeMode: share ? 'selected' : value.volumeMode,
              volumes: !share && value.volumeMode === 'selected' ? data.getAll('volumes') : [],
              containers: share ? 'keep' : value.containers,
              format: value.format,
              destinationId: Number(value.destinationId),
              folder: value.folder,
              encryption: value.encryption,
              encryptionPassword: value.encryptionPassword,
              schedule: buildSchedule(value),
              keep: Number(value.keep || 0),
            });
            toast(saved ? 'Saved' : 'Backup created');
            go(`jobs/${result.id}`);
          },
        },
        h('section', { class: 'card' },
          h('h2', {}, 'What'),
          field('Source', source, ['Where the project is. ', h('a', { href: '#/sources/new' }, 'Add another computer or a share')]),
          connection,
          projectField,
          field('Name', name),
          pathField,
          outside,
          field('More folders', extraPaths, 'Optional, one per line.'),
          field('Exclude', h('textarea', { name: 'excludes', rows: 2, class: 'path', spellcheck: 'false', value: job.excludes.join('\n') }),
            'Optional, one per line. "node_modules" matches at any depth, "data/cache" from the top of the folder; * and ** are wildcards.'),
          volumes),
        h('section', { class: 'card' },
          h('h2', {}, 'How'),
          containers,
          format),
        h('section', { class: 'card' },
          h('h2', {}, 'Where and when'),
          field('Destination', destination),
          folderField,
          moved,
          encryption,
          ownPassword,
          scheduleFields(job.schedule),
          field('Backups to keep', input('keep', String(job.keep), { type: 'number', min: 0, class: 'short' }), 'Older ones are deleted after each successful backup. 0 keeps all.')),
      ),
    ];
  },
});
