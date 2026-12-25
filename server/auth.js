// One password protects the web UI. It is set on first use, or with ADMIN_PASSWORD.
// DISABLE_AUTH lets everyone in, for a reverse proxy that has a login of its own.

import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError, badRequest, conflict } from './errors.js';

const COOKIE = 'composure_session';
const SESSION_DAYS = 30;
const MAX_FAILURES = 5;
const LOCK_MS = 30_000;
const derive = promisify(scrypt);

async function hashPassword(password, salt = randomBytes(16)) {
  return `${salt.toString('base64')}:${(await derive(password, salt, 32)).toString('base64')}`;
}

const equal = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class Auth {
  /** @param {{store: object, adminPassword?: string, disabled?: boolean}} options */
  static async create({ store, adminPassword = '', disabled = false }) {
    const auth = new Auth();
    auth.store = store;
    auth.disabled = disabled;
    auth.fixed = Boolean(adminPassword);
    auth.failures = new Map();
    auth.verifier = store.setting('password');
    if (adminPassword && !(await auth.#matches(adminPassword))) {
      auth.verifier = await hashPassword(adminPassword);
      store.setSetting('password', auth.verifier);
    }
    return auth;
  }

  get needsSetup() {
    return !this.disabled && !this.verifier;
  }

  async #matches(password) {
    if (!this.verifier) return false;
    return equal(await hashPassword(password, Buffer.from(this.verifier.split(':')[0], 'base64')), this.verifier);
  }

  /** Keyed with the password's hash, so that changing the password ends all sessions. */
  #tokenHash(token) {
    return createHmac('sha256', this.verifier ?? '').update(token).digest('base64');
  }

  #token(req) {
    const match = /(?:^|;\s*)composure_session=([\w-]+)/.exec(req.headers.cookie ?? '');
    return match?.[1] ?? null;
  }

  isAuthenticated(req) {
    if (this.disabled) return true;
    const token = this.#token(req);
    return Boolean(this.verifier && token && this.store.hasSession(this.#tokenHash(token)));
  }

  #cookie(req, value, maxAge) {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
  }

  /** Returns the Set-Cookie header of a new session. */
  #startSession(req) {
    const token = randomBytes(32).toString('base64url');
    const maxAge = SESSION_DAYS * 86_400;
    this.store.addSession(this.#tokenHash(token), Date.now() + maxAge * 1000);
    return this.#cookie(req, token, maxAge);
  }

  async #setPassword(password) {
    if (typeof password !== 'string' || password.length < 8) throw badRequest('The password needs at least 8 characters');
    const verifier = await hashPassword(password);
    this.verifier = verifier;
    this.store.setSetting('password', verifier);
  }

  /** Otherwise anyone could choose the password that counts once the login is back on. */
  #requireEnabled() {
    if (this.disabled) throw conflict('The login is turned off with DISABLE_AUTH');
  }

  async setup(req, password) {
    this.#requireEnabled();
    if (!this.needsSetup) throw conflict('A password has already been set');
    await this.#setPassword(password);
    return this.#startSession(req);
  }

  async login(req, password) {
    this.#requireEnabled();
    const ip = req.socket.remoteAddress;
    const now = Date.now();
    const failed = this.failures.get(ip) ?? { count: 0, until: 0 };
    if (failed.until > now) throw new HttpError(429, `Too many attempts. Try again in ${Math.ceil((failed.until - now) / 1000)} seconds.`);
    // Counted before checking, so that parallel attempts do not slip through.
    failed.count += 1;
    if (failed.count >= MAX_FAILURES) failed.until = now + LOCK_MS;
    this.failures.set(ip, failed);
    if (!(await this.#matches(String(password ?? '')))) throw new HttpError(401, 'Wrong password');
    this.failures.delete(ip);
    return this.#startSession(req);
  }

  logout(req) {
    const token = this.#token(req);
    if (token) this.store.deleteSession(this.#tokenHash(token));
    return this.#cookie(req, '', 0);
  }

  async changePassword(req, { current, password }) {
    this.#requireEnabled();
    if (this.fixed) throw conflict('The password is set with ADMIN_PASSWORD; change it there');
    if (!(await this.#matches(String(current ?? '')))) throw new HttpError(403, 'The current password is wrong');
    await this.#setPassword(password);
    return this.#startSession(req);
  }
}
