// DOM, formatting and API helpers. All data is inserted as text, never as HTML.

const SVG_NS = 'http://www.w3.org/2000/svg';

function build(el, attrs, children) {
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'value') el.value = value;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

/** Creates an HTML element. */
export const h = (tag, attrs, ...children) => build(document.createElement(tag), attrs, children);

const ICONS = {
  success: ['M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1Z', 'm4.8 8.2 2.1 2.1 4.3-4.5'],
  warning: ['M8 1.2 15.2 14H.8L8 1.2Z', 'M8 6v3.6M8 11.8v.1'],
  failed: ['M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1Z', 'm5.6 5.6 4.8 4.8M10.4 5.6l-4.8 4.8'],
  cancelled: ['M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1Z', 'M4.8 8h6.4'],
  none: ['M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1Z', ''],
};

const STATUS_LABELS = {
  success: 'Successful', warning: 'Completed with warnings', failed: 'Failed', cancelled: 'Cancelled',
  running: 'Running', queued: 'Waiting', none: 'Not run yet',
};

export const statusLabel = (status) => STATUS_LABELS[status] ?? status;

/** A status icon with a text alternative. */
export function statusIcon(status) {
  if (status === 'running' || status === 'queued') {
    return h('span', { class: `spinner ${status}`, role: 'img', 'aria-label': statusLabel(status), title: statusLabel(status) });
  }
  const svg = document.createElementNS(SVG_NS, 'svg');
  build(svg, { viewBox: '0 0 16 16', class: `status ${status}`, role: 'img', 'aria-label': statusLabel(status) }, []);
  const title = document.createElementNS(SVG_NS, 'title');
  title.textContent = statusLabel(status);
  svg.append(title, ...ICONS[status].filter(Boolean).map((d) => build(document.createElementNS(SVG_NS, 'path'), { d }, [])));
  return svg;
}

export function folderIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  return build(svg, { viewBox: '0 0 16 16', class: 'folder-icon', 'aria-hidden': 'true' }, [
    build(document.createElementNS(SVG_NS, 'path'), { d: 'M1.5 4.2c0-.7.5-1.2 1.2-1.2h3.1l1.6 1.7h5.9c.7 0 1.2.5 1.2 1.2v6c0 .7-.5 1.2-1.2 1.2H2.7c-.7 0-1.2-.5-1.2-1.2Z' }, []),
  ]);
}

// ---------- Formatting ----------

const intFmt = new Intl.NumberFormat('en');
const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const timeFmt = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
const relFmt = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

export const fmtDate = (ms) => dateFmt.format(ms);
export const fmtTime = (ms) => timeFmt.format(ms);
export const plural = (n, word) => `${intFmt.format(n)} ${word}${n === 1 ? '' : 's'}`;

export function fmtBytes(bytes) {
  if (bytes === null || bytes === undefined) return '–';
  let n = bytes;
  let unit = 0;
  for (; n >= 1000 && unit < 5; unit += 1) n /= 1000;
  return `${unit === 0 || n >= 100 ? Math.round(n) : n.toFixed(1)} ${['B', 'KB', 'MB', 'GB', 'TB', 'PB'][unit]}`;
}

/** "in 5 hours", "2 days ago" */
export function fmtRelative(ms) {
  const seconds = (ms - Date.now()) / 1000;
  const size = Math.abs(seconds);
  if (size < 45) return seconds > 0 ? 'in a moment' : 'just now';
  if (size < 3600) return relFmt.format(Math.round(seconds / 60), 'minute');
  if (size < 86_400) return relFmt.format(Math.round(seconds / 3600), 'hour');
  return relFmt.format(Math.round(seconds / 86_400), 'day');
}

export const relative = (ms) => h('time', { datetime: new Date(ms).toISOString(), title: fmtDate(ms) }, fmtRelative(ms));

export function fmtDuration(ms) {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

/** Where a destination or source is, or a folder in it. */
export function location({ type, config: c }, folder = '') {
  const path = [c.folder, folder].filter(Boolean).join('/');
  if (type === 'local') return `${c.path}${path && `/${path}`}`;
  if (type === 'nfs') return `${c.host}:${c.share}${path && `/${path}`}`;
  if (type === 'smb') return `//${c.host}/${c.share}${path && `/${path}`}`;
  if (type === 's3') return `${c.endpoint || 's3:/'}/${c.bucket}${path && `/${path}`}`;
  return `${c.user}@${c.host}${c.port === 22 ? '' : `:${c.port}`}${path && `:${path}`}`;
}

// ---------- API ----------

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`api/${path}`, {
      method,
      headers: method === 'GET' ? {} : { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
  } catch {
    throw new ApiError('Composure cannot be reached', 0);
  }
  const data = await res.json().catch(() => null);
  if (res.status === 401 && path !== 'login') window.dispatchEvent(new Event('logged-out'));
  if (!res.ok) throw new ApiError(data?.error ?? `${res.status} ${res.statusText}`, res.status);
  return data;
}

// ---------- Feedback ----------

let toastTimer;
export function toast(message, { error = false } = {}) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.toggle('error', error);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), error ? 8000 : 3000);
}

/** A button that is disabled while its action runs, and shows a failure as a toast. */
export function button(label, action, { kind = '', busy = label, ...attrs } = {}) {
  const el = h('button', { type: 'button', class: `btn ${kind}`, ...attrs }, label);
  el.addEventListener('click', async () => {
    el.disabled = true;
    el.textContent = busy;
    try {
      await action();
    } catch (err) {
      toast(err.message, { error: true });
    } finally {
      el.disabled = false;
      el.textContent = label;
    }
  });
  return el;
}

/** Opens a dialog. `content(close)` returns its children. */
export function dialog(content) {
  const el = h('dialog', { class: 'dialog' });
  const close = () => el.close();
  el.append(...[content(close)].flat(Infinity).filter(Boolean));
  el.addEventListener('close', () => el.remove());
  document.body.append(el);
  el.showModal();
  return el;
}

export function confirmDialog({ title, text, action, run, kind = 'danger' }) {
  dialog((close) => [
    h('h2', {}, title),
    h('p', {}, text),
    h('div', { class: 'actions' },
      button('Cancel', close),
      button(action, async () => {
        await run();
        close();
      }, { kind })),
  ]);
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied');
  } catch {
    // The clipboard API needs HTTPS; Composure often runs on plain HTTP in a home network.
    const area = h('textarea', { value: text, class: 'sr-only' });
    (document.querySelector('dialog[open]') ?? document.body).append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    toast(ok ? 'Copied' : 'Cannot copy; select the text instead', { error: !ok });
  }
}

// ---------- Forms ----------

let ids = 0;

/** A labelled control with an optional hint. */
export function field(label, control, hint) {
  const id = `f${(ids += 1)}`;
  control.id ||= id;
  if (hint) control.setAttribute('aria-describedby', `${id}-hint`);
  return h('div', { class: 'field' }, h('label', { for: control.id }, label), control, hint && h('p', { class: 'hint', id: `${id}-hint` }, hint));
}

/** The same for a text field with a "Browse…" button. */
export function browseField(label, control, hint, browse) {
  const el = field(label, control, hint);
  const row = h('div', { class: 'with-button' });
  control.replaceWith(row);
  row.append(control, h('button', { type: 'button', class: 'btn', onclick: browse }, 'Browse…'));
  return el;
}

export const input = (name, value, attrs = {}) => h('input', { type: 'text', name, value: value ?? '', autocomplete: 'off', spellcheck: 'false', ...attrs });

export function select(name, value, options, attrs = {}) {
  const el = h('select', { name, ...attrs }, options.map(([key, label]) => h('option', { value: key }, label)));
  el.value = value;
  return el;
}

/** Radio buttons with a title and an explanation each. */
export function choices(legend, name, value, options) {
  return h('fieldset', { class: 'choices' }, h('legend', {}, legend),
    options.map(([key, title, hint]) =>
      h('label', { class: 'choice' },
        h('input', { type: 'radio', name, value: key, checked: key === value }),
        h('span', {}, h('strong', {}, title), hint && h('small', {}, hint)))));
}

export const checkbox = (name, value, checked, ...label) =>
  h('label', { class: 'check' }, h('input', { type: 'checkbox', name, value, checked }), h('span', {}, ...label));

/** Runs `save` on submit and shows a failure at the end of the form. */
export function form({ submit, save, cancel }, ...children) {
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const send = h('button', { type: 'submit', class: 'btn primary' }, submit);
  const el = h('form', { novalidate: true }, ...children, error,
    h('div', { class: 'actions' }, send, cancel && h('a', { class: 'btn', href: cancel }, 'Cancel')));
  el.addEventListener('submit', async (event) => {
    event.preventDefault();
    send.disabled = true;
    error.hidden = true;
    try {
      await save(new FormData(el));
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      error.scrollIntoView({ block: 'nearest' });
    } finally {
      send.disabled = false;
    }
  });
  return el;
}
