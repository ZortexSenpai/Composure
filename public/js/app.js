// Session, navigation and the shared state that all pages show.

import { activityPage, runPage } from './activity.js';
import { backupsPage, jobPage } from './backups.js';
import { calendarPage } from './calendar.js';
import { jobForm } from './job-form.js';
import { notificationForm } from './notifications.js';
import { placeForm, placePage, placesPage } from './places.js';
import { loginPage, settingsPage } from './settings.js';
import { api, h } from './util.js';

// A page is { tab, render(state) → children, live }. Live pages are drawn again whenever
// something changed; forms are drawn once, so that nobody loses what they typed.
const ROUTES = [
  [/^$/, backupsPage],
  [/^calendar(?:\/(\d{4}-\d{2}))?$/, calendarPage],
  [/^jobs\/new(?:\?(.*))?$/, (query) => {
    const params = new URLSearchParams(query);
    return jobForm({ project: params.get('project'), sourceId: Number(params.get('source')) || null });
  }],
  [/^jobs\/(\d+)$/, (id) => jobPage(Number(id))],
  [/^jobs\/(\d+)\/edit$/, (id) => jobForm({ id: Number(id) })],
  [/^(source|destination)s$/, placesPage],
  [/^(source|destination)s\/new$/, (role) => placeForm(role)],
  [/^(source|destination)s\/(\d+)$/, (role, id) => placePage(role, Number(id))],
  [/^(source|destination)s\/(\d+)\/edit$/, (role, id) => placeForm(role, Number(id))],
  [/^activity$/, activityPage],
  [/^runs\/(\d+)$/, (id) => runPage(Number(id))],
  [/^settings$/, settingsPage],
  [/^notifications\/new$/, () => notificationForm()],
  [/^notifications\/(\d+)$/, (id) => notificationForm(Number(id))],
];

const root = document.getElementById('page');
const topbar = document.getElementById('topbar');
let page = null;
let state = null;
let drawn = '';
let timer = null;

function showRunning() {
  const el = document.getElementById('running');
  const run = state.active.find((r) => r.status === 'running') ?? state.active[0];
  el.hidden = !run;
  if (!run) return;
  el.href = `#/runs/${run.id}`;
  el.replaceChildren(h('span', { class: 'spinner running' }), `${run.kind === 'restore' ? 'Restoring' : 'Backing up'} ${run.name}`);
}

async function draw(force = false) {
  const current = page;
  const data = current.load ? await current.load() : null;
  if (page !== current) return; // navigated away in the meantime
  // Relative times go stale, so draw at least once a minute.
  const key = JSON.stringify([state, data, Math.floor(Date.now() / 60_000)]);
  if (!force && (!current.live || key === drawn)) return;
  drawn = key;
  root.replaceChildren(...[current.render(state, data)].flat(Infinity).filter(Boolean));
}

/** Loads the state and draws the page. Called on navigation, after actions, and by the timer. */
export async function refresh({ force = false } = {}) {
  clearTimeout(timer);
  try {
    state = await api('GET', 'state');
    showRunning();
    await draw(force);
  } catch (err) {
    if (err.status === 401) return;
    if (force) root.replaceChildren(h('div', { class: 'alert error' }, err.message));
  }
  clearTimeout(timer);
  timer = setTimeout(refresh, state?.active.length ? 1000 : 10_000);
}

export const go = (path) => {
  if (location.hash === `#/${path}`) refresh({ force: true });
  else location.hash = `#/${path}`;
};

async function navigate() {
  const path = location.hash.replace(/^#\/?/, '');
  const [route, match] = ROUTES.map(([re, create]) => [create, re.exec(path)]).find(([, m]) => m) ?? [];
  if (!route) return go('');
  page = route(...match.slice(1));
  for (const a of document.querySelectorAll('[data-tab]')) {
    if (a.dataset.tab === page.tab) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  document.querySelector('dialog[open]')?.close();
  scrollTo(0, 0);
  await refresh({ force: true });
}

async function start() {
  clearTimeout(timer);
  const session = await api('GET', 'session').catch((err) => ({ error: err.message }));
  topbar.hidden = !session.authenticated;
  if (session.error) {
    root.replaceChildren(h('div', { class: 'alert error' }, session.error));
    timer = setTimeout(start, 5000);
  } else if (session.authenticated) await navigate();
  else root.replaceChildren(loginPage(session, start));
}

window.addEventListener('hashchange', () => !topbar.hidden && navigate());
window.addEventListener('logged-out', () => !topbar.hidden && start());
document.addEventListener('visibilitychange', () => !document.hidden && !topbar.hidden && refresh());
start();
