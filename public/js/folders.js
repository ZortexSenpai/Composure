import { api, dialog, field, folderIcon, form, h, input, location, plural } from './util.js';

const join = (...names) => names.filter(Boolean).join('/');

/**
 * Lets the user pick a folder, starting at `folder` or the closest one above it that exists.
 * `place` is the API path of what holds the folders, `name` and `address` describe it. Calls
 * `choose` with the path below it. With `suggestion`, a name, new folders can be added. They are
 * not created here: the first backup does that. Without `top`, the top itself cannot be chosen.
 */
function folderDialog({ place, name: placeName, address, folder: start, suggestion = null, top = true, choose }) {
  const known = new Map(); // folder -> what the server said, so that going back is instant
  let request = 0;
  let current = '';

  const trail = h('nav', { class: 'trail', 'aria-label': 'Path' });
  const list = h('div', { class: 'folders', tabindex: '-1', role: 'group', 'aria-label': 'Folders' });
  const where = h('p', { class: 'hint', role: 'status' });
  const name = input('name', '', { class: 'path', maxlength: 100 });
  const use = h('button', { type: 'button', class: 'btn primary' }, 'Use this folder');
  const add = h('button', { type: 'button', class: 'btn' }, 'New folder');
  const actions = h('div', { class: 'actions' }, use, add);

  const show = (folder, content, status = '') => {
    current = folder;
    const names = folder ? folder.split('/') : [];
    const crumb = (label, target) =>
      target === folder
        ? h('span', { 'aria-current': 'true' }, label)
        : h('button', { type: 'button', class: 'link', onclick: () => open(target) }, label);
    trail.replaceChildren(crumb(placeName, ''), ...names.flatMap((label, i) => [h('span', { class: 'muted', 'aria-hidden': 'true' }, '/'), crumb(label, names.slice(0, i + 1).join('/'))]));
    list.replaceChildren(...[content].flat());
    where.textContent = status;
  };

  const draw = (folder, { folders, backups, isNew }) => {
    const status = isNew
      ? 'This folder does not exist yet. The first backup creates it.'
      : backups ? `Holds ${plural(backups, 'backup')} already.` : '';
    show(folder, folders.length
      ? folders.map((label) => h('button', { type: 'button', class: 'folder', onclick: () => open(join(folder, label)) }, folderIcon(), h('span', {}, label)))
      : h('p', { class: 'empty' }, 'There are no folders in here.'), status);
    use.disabled = !folder && !top;
    add.disabled = false;
  };

  async function open(folder) {
    const id = (request += 1);
    naming(false);
    use.disabled = add.disabled = true;
    if (!known.has(folder)) {
      show(folder, h('p', { class: 'loading muted' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Loading…'));
      try {
        const found = await api('GET', `${place}/folders?folder=${encodeURIComponent(folder)}`);
        known.set(found.folder, found);
        if (id === request) folder = found.folder;
      } catch (err) {
        if (id !== request) return;
        show(folder, [h('p', { class: 'form-error', role: 'alert' }, err.message), h('button', { type: 'button', class: 'btn', onclick: () => open(folder) }, 'Try again')]);
        return;
      }
    }
    if (id !== request) return;
    draw(folder, known.get(folder));
    list.scrollTop = 0;
    list.focus();
  }

  const newFolder = form(
    {
      submit: 'Add',
      save: async () => {
        const label = name.value.trim();
        if (!label || /[\\/]/.test(label)) throw new Error('Enter a name without slashes');
        const folder = join(current, label);
        const exists = known.get(current).folders.find((other) => other.toLowerCase() === label.toLowerCase());
        if (exists) {
          await open(join(current, exists));
          return;
        }
        if (!known.has(folder)) known.set(folder, { folders: [], backups: 0, isNew: true });
        known.get(current).folders.push(label);
        await open(folder);
      },
    },
    field('Name of the new folder', name),
  );
  newFolder.querySelector('.actions').append(h('button', { type: 'button', class: 'btn', onclick: () => naming(false) }, 'Back'));
  // Only one set of buttons at a time: a name that was typed but not added would be easy to miss.
  function naming(on) {
    newFolder.hidden = !on;
    actions.hidden = on;
  }
  add.addEventListener('click', () => {
    naming(true);
    name.value = known.get(current).folders.includes(suggestion) ? '' : suggestion;
    name.select();
  });

  add.hidden = suggestion === null;
  dialog((close) => {
    use.addEventListener('click', () => {
      close();
      choose(current);
    });
    actions.append(h('button', { type: 'button', class: 'btn', onclick: close }, 'Cancel'));
    return [
      h('h2', {}, 'Choose a folder'),
      h('p', { class: 'muted path small' }, address),
      trail, list, where, newFolder,
      actions,
    ];
  });
  open(start);
}

const clean = (path) => path.trim().split(/[\\/]+/).filter(Boolean).join('/');

/** Picks a folder at a destination for the backups of a job. */
export const chooseDestinationFolder = (destination, { folder, suggestion, choose }) =>
  folderDialog({ place: `destinations/${destination.id}`, name: destination.name, address: location(destination), folder: clean(folder), suggestion, choose });

/** Picks a folder on a source, or without one on the Docker host. `choose` gets an absolute path. */
export const chooseSourceFolder = (source, { folder, choose }) =>
  folderDialog({
    place: source ? `sources/${source.id}` : 'docker',
    name: source?.name ?? 'Docker host',
    address: source ? location(source) : 'The host that Composure runs on',
    folder: clean(folder),
    top: Boolean(source && source.type !== 'ssh'),
    choose: (path) => choose(`/${path}`),
  });
