import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The Slack workspaces DI Channels is installed in, each belonging to one suite organization (step 2 of
 * docs/plan-wielodostepnosc.md). They live in `installations.json` in DI_CHANNELS_STATE_DIR: the workspace
 * (`team_id`), its organization, who connected it and when, and its bot token sealed with AES-256-GCM under
 * DI_CHANNELS_TOKEN_KEY. The workspace and the organization are the associated data, so a sealed token copied to
 * another workspace or organization does not open. A token is never logged and never in an answer.
 *
 * The workspace of SLACK_BOT_TOKEN (and SLACK_TEAM_ID) is not here: it is read from the environment and belongs to the
 * default organization (organizations.ts).
 */
export interface Person {
  name: string;
  id: string;
}

export interface Installation {
  team: string;
  organization: string;
  token: string;
  connected_at: string;
  connected_by?: Person;
}

/** What the file keeps of an installation: the token only sealed. */
interface Stored {
  team: string;
  organization: string;
  token: string;
  connected_at: string;
  connected_by?: Person;
}

export interface InstallationStore {
  /** The installation of a workspace, its token opened; undefined when there is none or it cannot be opened. */
  find(team: string): Installation | undefined;
  /** The installation of an organization (one workspace per organization), its token opened. */
  ofOrganization(organization: string): Installation | undefined;
  /** The organizations with an installation, whether or not its token opens. */
  organizations(): string[];
  /** What the console may show of an organization's installation, without opening its token. */
  infoOf(organization: string): Omit<Installation, 'token'> | undefined;
  /** Whether a workspace has an installation, whether or not its token opens. */
  has(team: string): boolean;
  /**
   * Adds or replaces a workspace's installation; refuses a workspace another organization has, and a second workspace
   * for one organization (for now one each: DI Decision's messages go to the organization's workspace).
   */
  put(installation: Installation): void;
  /** Removes a workspace's installation; false when there was none. */
  remove(team: string): boolean;
}

export const INSTALLATIONS_FILE = 'installations.json';
const TEAM = /^T[A-Z0-9]{2,20}$/;
const ORGANIZATION = /^[a-z0-9][a-z0-9-]{0,62}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const SEALED = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/;

/** DI_CHANNELS_TOKEN_KEY: 32 random bytes in base64 (`openssl rand -base64 32`); throws naming what is wrong. */
export function tokenKeyFrom(raw: string): Buffer {
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32 || key.toString('base64') !== raw.replace(/\s/g, '')) throw new Error('DI_CHANNELS_TOKEN_KEY must be 32 bytes in base64 (openssl rand -base64 32)');
  return key;
}

const aad = (team: string, organization: string) => Buffer.from(`di-channels:slack-bot-token:${team}:${organization}`);

/** A bot token sealed for one workspace of one organization: `v1.<iv>.<ciphertext>.<tag>` (base64url). */
export function sealToken(key: Buffer, team: string, organization: string, token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(team, organization));
  const sealed = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), sealed.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.');
}

/** The token, or null when it was sealed with another key or for another workspace or organization, or is broken. */
export function openToken(key: Buffer, team: string, organization: string, sealed: string): string | null {
  if (!SEALED.test(sealed)) return null;
  const [, iv, body, tag] = sealed.split('.') as [string, string, string, string];
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAAD(aad(team, organization));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

const isPerson = (v: unknown): v is Person =>
  !!v && typeof v === 'object' && typeof (v as Person).name === 'string' && typeof (v as Person).id === 'string' && (v as Person).name.length <= 200 && (v as Person).id.length <= 64;

/** The file's entries checked one by one; one that does not pass is left out (and logged once per read). */
function storedFrom(raw: unknown, log: (msg: string) => void): Stored[] {
  const list = raw && typeof raw === 'object' && Array.isArray((raw as { installations?: unknown }).installations) ? ((raw as { installations: unknown[] }).installations) : [];
  const out: Stored[] = [];
  let bad = 0;
  for (const v of list) {
    const r = v as Record<string, unknown>;
    if (!r || typeof r !== 'object' || typeof r.team !== 'string' || !TEAM.test(r.team) || typeof r.organization !== 'string' || !ORGANIZATION.test(r.organization) || typeof r.token !== 'string' || !SEALED.test(r.token) || typeof r.connected_at !== 'string' || !STAMP.test(r.connected_at) || (r.connected_by !== undefined && !isPerson(r.connected_by)) || out.some((o) => o.team === r.team)) {
      bad++;
      continue;
    }
    out.push({ team: r.team, organization: r.organization, token: r.token, connected_at: r.connected_at, ...(r.connected_by !== undefined && { connected_by: r.connected_by as Person }) });
  }
  if (bad) log(`installations: ${bad} broken entr${bad === 1 ? 'y' : 'ies'} in ${INSTALLATIONS_FILE} left out`);
  return out;
}

/**
 * `installations.json` in the state directory, read again for every request (a workspace connected on another replica
 * counts at once). Without DI_CHANNELS_TOKEN_KEY the stored workspaces are known but not usable, and nothing can be
 * added. A write goes to a temporary file (owner only) renamed over the old one.
 */
export function fileInstallations(dir: string, key: Buffer | undefined, log: (msg: string) => void): InstallationStore {
  const path = join(dir, INSTALLATIONS_FILE);
  const read = (): Stored[] => {
    if (!existsSync(path)) return [];
    try {
      return storedFrom(JSON.parse(readFileSync(path, 'utf8')), log);
    } catch (e) {
      log(`installations: ${INSTALLATIONS_FILE} cannot be read, no workspace from it counts: ${e instanceof Error ? e.message : 'unknown error'}`);
      return [];
    }
  };
  const write = (list: Stored[]) => {
    const tmp = join(dir, `.${INSTALLATIONS_FILE}.${process.pid}.${randomBytes(4).toString('hex')}`);
    writeFileSync(tmp, `${JSON.stringify({ installations: list }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  };
  const opened = (s: Stored | undefined): Installation | undefined => {
    if (!s) return undefined;
    const token = key ? openToken(key, s.team, s.organization, s.token) : null;
    if (token === null) {
      log(`installations: the bot token of a workspace of ${s.organization} cannot be opened (${key ? 'another DI_CHANNELS_TOKEN_KEY, or a damaged entry' : 'DI_CHANNELS_TOKEN_KEY is not set'})`);
      return undefined;
    }
    return { ...s, token };
  };
  return {
    find: (team) => opened(read().find((s) => s.team === team)),
    ofOrganization: (organization) => opened(read().find((s) => s.organization === organization)),
    organizations: () => [...new Set(read().map((s) => s.organization))],
    infoOf: (organization) => {
      const s = read().find((x) => x.organization === organization);
      if (!s) return undefined;
      const { token: _, ...info } = s;
      return info;
    },
    has: (team) => read().some((s) => s.team === team),
    put: (i) => {
      if (!key) throw new Error('a workspace cannot be added without DI_CHANNELS_TOKEN_KEY');
      if (!TEAM.test(i.team) || !ORGANIZATION.test(i.organization) || !STAMP.test(i.connected_at) || !i.token) throw new Error('installations: not an installation');
      const list = read();
      const held = list.find((s) => s.team === i.team);
      if (held && held.organization !== i.organization) throw new Error('installations: the workspace belongs to another organization');
      if (list.some((s) => s.organization === i.organization && s.team !== i.team)) throw new Error('installations: the organization already has another workspace');
      const entry: Stored = { team: i.team, organization: i.organization, token: sealToken(key, i.team, i.organization, i.token), connected_at: i.connected_at, ...(i.connected_by && { connected_by: i.connected_by }) };
      write([...list.filter((s) => s.team !== i.team), entry]);
    },
    remove: (team) => {
      const list = read();
      if (!list.some((s) => s.team === team)) return false;
      write(list.filter((s) => s.team !== team));
      return true;
    },
  };
}
