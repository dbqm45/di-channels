import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

/**
 * The notification rules of this installation (Admin Console AC4, contract 0.37.0 `channels-settings`): quiet hours,
 * the fallback approver, the watched channels and which suggestions are on, for each organization. DI Channels owns
 * them: they live in `settings/<organization>.json` in DI_CHANNELS_STATE_DIR (every replica mounts it; without
 * SUITE_ORGANIZATION the installation's own `settings.json`) and are read again for every message, so a change made in
 * the console needs no restart. A value set in the environment wins and the console cannot change it
 * (`managed`); without the variable the file counts, and without the file the defaults below.
 */
export interface QuietHours {
  /** Full local hour the quiet starts; `from` = `until` means no quiet on working days. */
  from: number;
  /** Full local hour the quiet ends. */
  until: number;
  /** Saturday and Sunday are quiet all day. */
  weekends: boolean;
  time_zone: string;
}

/** A suite person (`id` = `sub` in the suite's identity service); never an e-mail (DI3). */
export interface Person {
  name: string;
  id: string;
}

export interface Settings {
  quiet_hours: QuietHours;
  /** Gets "waiting for you" when pdi names nobody, and the approver digest; null = nobody. */
  approver: Person | null;
  /** Public Slack channels where suggestions are made. */
  watch: string[];
  suggestions: { problems: boolean; decisions: boolean };
}

export const FIELDS = ['quiet_hours', 'approver', 'watch', 'suggestions'] as const;
export type Field = (typeof FIELDS)[number];

/** The rules before AC4: 18:00–8:00 and weekends in Warsaw, nobody, no channel, both suggestions. */
export const DEFAULTS: Settings = {
  quiet_hours: { from: 18, until: 8, weekends: true, time_zone: 'Europe/Warsaw' },
  approver: null,
  watch: [],
  suggestions: { problems: true, decisions: true },
};

/** What the environment sets (it wins); the approver there is a Slack user id, not a suite person. */
export interface EnvSettings {
  quiet_hours?: QuietHours;
  approver?: string;
  watch?: string[];
}

export interface HistoryEntry {
  at: string;
  by: string;
  what: string;
}

/** The file's content: only the fields a person set, the time of the last change and the latest changes. */
export interface Stored {
  settings: Partial<Settings>;
  updated_at?: string;
  history: HistoryEntry[];
}

export interface SettingsStore {
  /** False: there is nowhere to keep a change (no DI_CHANNELS_STATE_DIR). */
  editable: boolean;
  reason?: string;
  read(): Stored;
  write(next: Stored): void;
}

/** The settings of one organization (organizations.ts); undefined: the installation's own, without an organization. */
export type SettingsStores = (organization: string | undefined) => SettingsStore;

export const SETTINGS_FILE = 'settings.json';
/** The folder of the organizations' settings in the state directory: `settings/<organization>.json`. */
export const SETTINGS_DIR = 'settings';
const ORGANIZATION = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const MAX_HISTORY = 20;
export const MAX_WATCH = 20;
const CHANNEL = /^C[A-Z0-9]{2,20}$/;
const ZONE = /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export const stamp = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Without DI_CHANNELS_STATE_DIR: the defaults (and the environment), and the console may only look. */
export function noSettings(): SettingsStore {
  return {
    editable: false,
    reason: 'DI_CHANNELS_STATE_DIR is not set, so DI Channels has nowhere to keep the settings.',
    read: () => ({ settings: {}, history: [] }),
    write: () => {
      throw new Error('settings cannot be written without DI_CHANNELS_STATE_DIR');
    },
  };
}

/** Where an organization's settings live; an organization is an alias, so it never leaves the folder. */
export function settingsPath(dir: string, organization: string | undefined): string {
  if (organization === undefined) return join(dir, SETTINGS_FILE);
  if (!ORGANIZATION.test(organization)) throw new Error('settings: an organization must be a suite organization alias');
  return join(dir, SETTINGS_DIR, `${organization}.json`);
}

/**
 * One organization's file in the state directory (`settingsPath`). A broken or unreadable file never stops a delivery:
 * it counts as no file (the defaults) and is logged; the next change from the console replaces it. A write goes to a
 * temporary file first and is renamed over the old one, so a replica never reads half a file.
 */
export function fileSettings(dir: string, log: (msg: string) => void, organization?: string): SettingsStore {
  const path = settingsPath(dir, organization);
  const name = organization === undefined ? SETTINGS_FILE : `${SETTINGS_DIR}/${organization}.json`;
  return {
    editable: true,
    read: () => {
      if (!existsSync(path)) return { settings: {}, history: [] };
      try {
        return storedFrom(JSON.parse(readFileSync(path, 'utf8')));
      } catch (e) {
        log(`settings: ${name} cannot be read, the defaults apply: ${e instanceof Error ? e.message : 'unknown error'}`);
        return { settings: {}, history: [] };
      }
    },
    write: (next) => {
      if (organization !== undefined) mkdirSync(join(dir, SETTINGS_DIR), { recursive: true });
      const tmp = join(path, '..', `.${organization ?? 'settings'}.${process.pid}.${randomBytes(4).toString('hex')}`);
      writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
      renameSync(tmp, path);
    },
  };
}

/** The settings of every organization in the state directory, each in its own file. */
export const organizationSettings =
  (dir: string, log: (msg: string) => void): SettingsStores =>
  (organization) =>
    fileSettings(dir, log, organization);

/** Without DI_CHANNELS_STATE_DIR: the defaults for every organization, and the console may only look. */
export const noOrganizationSettings = (): SettingsStores => () => noSettings();

/**
 * Before organizations, the one `settings.json` held the settings of the organization the installation served. At
 * start it becomes the default organization's file, once: never over a file that organization already has (then it
 * stays and is no longer read, and the log says so). Returns what happened, for the log.
 */
export function moveSettings(dir: string, organization: string): 'moved' | 'none' | 'kept' {
  const old = join(dir, SETTINGS_FILE);
  if (!existsSync(old)) return 'none';
  const path = settingsPath(dir, organization);
  mkdirSync(join(dir, SETTINGS_DIR), { recursive: true });
  try {
    // A hard link never replaces a file that is there: the organization's own settings always win.
    linkSync(old, path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return 'kept';
    // Another replica moved it first.
    if (code === 'ENOENT') return 'none';
    throw e;
  }
  rmSync(old, { force: true });
  return 'moved';
}

/** The file's content checked field by field; what does not pass is left out (and the default applies). */
function storedFrom(raw: unknown): Stored {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const checked = settingsProblems(r.settings);
  const settings = 'settings' in checked ? checked.settings : {};
  const history = Array.isArray(r.history)
    ? (r.history as unknown[])
        .filter((h): h is HistoryEntry => !!h && typeof h === 'object' && ['at', 'by', 'what'].every((k) => typeof (h as Record<string, unknown>)[k] === 'string'))
        .slice(0, MAX_HISTORY)
    : [];
  return { settings, ...(typeof r.updated_at === 'string' && STAMP.test(r.updated_at) && { updated_at: r.updated_at }), history };
}

export function validTimeZone(zone: string): boolean {
  if (!ZONE.test(zone) || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const onlyKeys = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every((k) => keys.includes(k)) && keys.every((k) => k in v);
const hour = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 23;
const text = (v: unknown, max: number) => typeof v === 'string' && v.length >= 1 && v.length <= max;

/** The settings in a body (the contract's `$defs.settings`; `updated_at` is ignored), or what is wrong with them. */
export function settingsProblems(raw: unknown): { settings: Partial<Settings> } | { problems: string[] } {
  if (!isObject(raw)) return { problems: ['settings must be an object'] };
  const problems: string[] = [];
  const out: Partial<Settings> = {};
  for (const key of Object.keys(raw)) if (key !== 'updated_at' && !(FIELDS as readonly string[]).includes(key)) problems.push(`${key} is not a setting`);
  const q = raw.quiet_hours;
  if (q !== undefined) {
    if (!isObject(q) || !onlyKeys(q, ['from', 'until', 'weekends', 'time_zone'])) problems.push('quiet_hours needs exactly from, until, weekends and time_zone');
    else if (!hour(q.from) || !hour(q.until)) problems.push('quiet_hours: from and until are full hours 0–23');
    else if (typeof q.weekends !== 'boolean') problems.push('quiet_hours.weekends must be true or false');
    else if (typeof q.time_zone !== 'string' || !validTimeZone(q.time_zone)) problems.push('quiet_hours.time_zone is not a known time zone (e.g. Europe/Warsaw)');
    else out.quiet_hours = { from: q.from as number, until: q.until as number, weekends: q.weekends, time_zone: q.time_zone };
  }
  const a = raw.approver;
  if (a !== undefined) {
    if (a === null) out.approver = null;
    else if (!isObject(a) || !onlyKeys(a, ['name', 'id']) || !text(a.name, 120) || !text(a.id, 255)) problems.push('approver must be a suite person (name and id only) or null');
    else out.approver = { name: a.name as string, id: a.id as string };
  }
  const w = raw.watch;
  if (w !== undefined) {
    if (!Array.isArray(w) || w.length > MAX_WATCH || !w.every((c) => typeof c === 'string' && CHANNEL.test(c))) problems.push(`watch: at most ${MAX_WATCH} public channel ids (C…)`);
    else if (new Set(w).size !== w.length) problems.push('watch: a channel is listed twice');
    else out.watch = [...(w as string[])];
  }
  const s = raw.suggestions;
  if (s !== undefined) {
    if (!isObject(s) || !onlyKeys(s, ['problems', 'decisions']) || typeof s.problems !== 'boolean' || typeof s.decisions !== 'boolean') problems.push('suggestions needs problems and decisions, each true or false');
    else out.suggestions = { problems: s.problems, decisions: s.decisions };
  }
  return problems.length ? { problems } : { settings: out };
}

/** The values in force and the fields the environment sets. */
export function effective(env: EnvSettings, stored: Partial<Settings>): { settings: Settings; managed: Field[] } {
  const managed = FIELDS.filter((f) => env[f as keyof EnvSettings] !== undefined);
  return {
    settings: {
      quiet_hours: env.quiet_hours ?? stored.quiet_hours ?? DEFAULTS.quiet_hours,
      // An approver from the environment is a Slack user id: there is no suite person to show.
      approver: env.approver !== undefined ? null : (stored.approver ?? DEFAULTS.approver),
      watch: env.watch ?? stored.watch ?? DEFAULTS.watch,
      suggestions: stored.suggestions ?? DEFAULTS.suggestions,
    },
    managed,
  };
}

export interface Update {
  settings: Partial<Settings>;
  base: string | null;
  by: Person;
  what: string;
}

export type Checked = { update: Update } | { status: 400 | 403 | 422; body: Record<string, unknown> };

/**
 * A PUT body (the contract's `$defs.update`) against what this installation can do.
 * @param can what the settings depend on: the suite link (an approver is a suite person found in Slack through it)
 *   and suggestions (watched channels need the model key and pdi)
 */
export function checkUpdate(raw: unknown, managed: Field[], can: { suite: boolean; suggestions: boolean }): Checked {
  if (!isObject(raw) || !onlyKeys(raw, ['settings', 'base', 'by', 'what'])) return { status: 400, body: { error: 'the body needs exactly settings, base, by and what' } };
  if (!(raw.base === null || (typeof raw.base === 'string' && raw.base.length <= 40))) return { status: 400, body: { error: 'base must be the updated_at seen, or null' } };
  const by = raw.by;
  if (!isObject(by) || !onlyKeys(by, ['name', 'id']) || !text(by.name, 120) || !text(by.id, 255)) return { status: 400, body: { error: 'by must be the suite person making the change' } };
  if (!text(raw.what, 200)) return { status: 400, body: { error: 'what must say what changed (at most 200 characters)' } };
  const set = isObject(raw.settings) ? managed.filter((f) => f in (raw.settings as Record<string, unknown>)) : [];
  if (set.length) return { status: 403, body: { error: `set in the environment, not here: ${set.join(', ')}` } };
  const checked = settingsProblems(raw.settings);
  if ('problems' in checked) return { status: 422, body: { problems: checked.problems } };
  const problems: string[] = [];
  if (checked.settings.approver && !can.suite) problems.push('an approver needs the suite link (SUITE_ISSUER, SUITE_CLIENT_SECRET and DI_IDENTITY_URL) to be found in Slack');
  if (checked.settings.watch?.length && !can.suggestions) problems.push("watched channels need suggestions to be set up (a model: the organization's or ANTHROPIC_API_KEY; and PDI_URL)");
  if (problems.length) return { status: 422, body: { problems } };
  return { update: { settings: checked.settings, base: raw.base as string | null, by: { name: by.name as string, id: by.id as string }, what: raw.what as string } };
}

/** The file after a change: a fresh `updated_at` (always later than the one it replaces) and the newest history first. */
export function applied(old: Stored, u: Update, now: Date): Stored {
  let at = stamp(now);
  if (old.updated_at && at <= old.updated_at) at = stamp(new Date(Date.parse(old.updated_at) + 1000));
  return { settings: u.settings, updated_at: at, history: [{ at, by: u.by.name, what: u.what }, ...old.history].slice(0, MAX_HISTORY) };
}

/** The bot scopes in slack/manifest.yaml (test/settings.test.ts keeps them equal). */
export const MANIFEST_SCOPES = ['commands', 'chat:write', 'im:write', 'users:read', 'users:read.email', 'channels:history'];
const EXPIRED = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive']);

export interface SlackInstall {
  state: 'connected' | 'expired' | 'error' | 'unknown';
  team?: string;
  missing_scopes: string[];
}

/**
 * The Slack installation as `auth.test` sees it: the workspace and the manifest's scopes the token lacks; never the
 * token. Without a usable token (a connected workspace whose token does not open) it is an error.
 */
export async function slackInstall(fetchImpl: typeof fetch, token: string | undefined, timeoutMs = 2000): Promise<SlackInstall> {
  if (!token) return { state: 'error', missing_scopes: [] };
  let res: Response;
  try {
    res = await fetchImpl('https://slack.com/api/auth.test', { method: 'POST', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return { state: 'unknown', missing_scopes: [] };
  }
  let body: { ok?: unknown; error?: unknown; team?: unknown } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { state: 'unknown', missing_scopes: [] };
  }
  if (body.ok !== true) return { state: typeof body.error === 'string' && EXPIRED.has(body.error) ? 'expired' : 'error', missing_scopes: [] };
  const granted = res.headers.get('x-oauth-scopes');
  const have = new Set((granted ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  const team = typeof body.team === 'string' && body.team.length >= 1 ? body.team.slice(0, 120) : undefined;
  return { state: 'connected', ...(team && { team }), missing_scopes: granted === null ? [] : MANIFEST_SCOPES.filter((s) => !have.has(s)) };
}
