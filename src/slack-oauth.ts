import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Person } from './installations.ts';

/**
 * Connecting a Slack workspace from the suite's admin console (step 3 of docs/plan-wielodostepnosc.md, contract
 * 0.43.0 `channels-settings` `$defs.install`): the console asks for an install URL, the admin's browser goes to Slack,
 * and Slack comes back to `GET /slack/oauth/callback` with a code that becomes the workspace's bot token.
 *
 * The `state` Slack carries back is signed (HMAC-SHA256 under DI_CHANNELS_TOKEN_KEY), names the organization and the
 * person, lasts 10 minutes and is accepted once. Nothing here logs a code, a state or a token.
 */
export interface SlackOAuth {
  clientId: string;
  clientSecret: string;
  /** Where Slack sends the browser back: `<DI_CHANNELS_PUBLIC_URL>/slack/oauth/callback`. */
  redirectUri: string;
}

export const OAUTH_CALLBACK_PATH = '/slack/oauth/callback';
export const STATE_TTL_MS = 10 * 60 * 1000;
const ORGANIZATION = /^[a-z0-9][a-z0-9-]{0,62}$/;
const TEAM = /^T[A-Z0-9]{2,20}$/;

/** SLACK_CLIENT_ID, SLACK_CLIENT_SECRET and DI_CHANNELS_PUBLIC_URL: all three or none; throws naming what is wrong. */
export function slackOAuthFrom(env: Record<string, string | undefined>): { slackOAuth?: SlackOAuth } {
  const id = env.SLACK_CLIENT_ID?.trim();
  const secret = env.SLACK_CLIENT_SECRET?.trim();
  const url = env.DI_CHANNELS_PUBLIC_URL?.trim();
  if (!id && !secret && !url) return {};
  if (!id || !secret || !url) throw new Error('SLACK_CLIENT_ID, SLACK_CLIENT_SECRET and DI_CHANNELS_PUBLIC_URL go together');
  if (!/^\d+\.\d+$/.test(id)) throw new Error('SLACK_CLIENT_ID must look like 1234567890.1234567890 (Basic Information → App Credentials)');
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error('DI_CHANNELS_PUBLIC_URL must be the https address of DI Channels');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && loopback)) || u.search || u.hash || u.username || u.password) throw new Error('DI_CHANNELS_PUBLIC_URL must be the https address of DI Channels (http only for localhost), without a query');
  return { slackOAuth: { clientId: id, clientSecret: secret, redirectUri: `${u.origin}${u.pathname.replace(/\/+$/, '')}${OAUTH_CALLBACK_PATH}` } };
}

export interface InstallState {
  organization: string;
  by: Person;
  /** Unix seconds. */
  expires: number;
  nonce: string;
}

const mac = (key: Buffer, payload: string) => createHmac('sha256', key).update(`di-channels:slack-oauth-state:${payload}`).digest('base64url');

/** A signed state for one install: `v1.<payload>.<mac>` (base64url). */
export function makeState(key: Buffer, organization: string, by: Person, now: Date): { state: string; expiresAt: Date } {
  const expiresAt = new Date(Math.floor((now.getTime() + STATE_TTL_MS) / 1000) * 1000);
  const payload = Buffer.from(JSON.stringify({ o: organization, b: { name: by.name, id: by.id }, e: expiresAt.getTime() / 1000, n: randomBytes(16).toString('base64url') })).toString('base64url');
  return { state: `v1.${payload}.${mac(key, payload)}`, expiresAt };
}

/** The state's content when the signature holds and it has not expired; null otherwise. */
export function readState(key: Buffer, state: string, now: Date): InstallState | null {
  const m = /^v1\.([A-Za-z0-9_-]{1,1500})\.([A-Za-z0-9_-]{43})$/.exec(state);
  if (!m) return null;
  const [, payload, given] = m as unknown as [string, string, string];
  const expected = Buffer.from(mac(key, payload));
  if (expected.length !== given.length || !timingSafeEqual(expected, Buffer.from(given))) return null;
  let v: { o?: unknown; b?: { name?: unknown; id?: unknown }; e?: unknown; n?: unknown };
  try {
    v = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof v.o !== 'string' || !ORGANIZATION.test(v.o) || typeof v.e !== 'number' || typeof v.n !== 'string' || typeof v.b?.name !== 'string' || typeof v.b?.id !== 'string') return null;
  if (now.getTime() / 1000 > v.e) return null;
  return { organization: v.o, by: { name: v.b.name, id: v.b.id }, expires: v.e, nonce: v.n };
}

/** Slack's authorize address for the app's scopes, returning to DI Channels with the state. */
export function installUrl(oauth: SlackOAuth, scopes: readonly string[], state: string): string {
  const q = new URLSearchParams({ client_id: oauth.clientId, scope: scopes.join(','), redirect_uri: oauth.redirectUri, state });
  return `https://slack.com/oauth/v2/authorize?${q.toString()}`;
}

export type Exchanged = { ok: true; team: string; teamName: string; token: string; scopes: string[] } | { ok: false; reason: string };

/**
 * The code Slack gave the browser, exchanged for the workspace's bot token (`oauth.v2.access`). Refuses what DI Channels
 * cannot keep: a user token only, an Enterprise Grid org-wide install, an expiring token (token rotation is on).
 * The reason is a fixed phrase, never Slack's text with the token.
 */
export async function exchangeCode(fetchImpl: typeof fetch, oauth: SlackOAuth, code: string, timeoutMs = 5000): Promise<Exchanged> {
  let body: Record<string, unknown>;
  try {
    const res = await fetchImpl('https://slack.com/api/oauth.v2.access', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from(`${oauth.clientId}:${oauth.clientSecret}`).toString('base64')}` },
      body: new URLSearchParams({ code, redirect_uri: oauth.redirectUri }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'Slack did not answer' };
  }
  if (body.ok !== true) return { ok: false, reason: `Slack refused the code (${typeof body.error === 'string' ? body.error.replace(/[^a-z_]/g, '').slice(0, 40) : 'no reason'})` };
  const team = body.team as { id?: unknown; name?: unknown } | null | undefined;
  if (body.is_enterprise_install === true) return { ok: false, reason: 'an Enterprise Grid org-wide install is not supported: install the app in one workspace' };
  if (body.refresh_token !== undefined || body.expires_in !== undefined) return { ok: false, reason: 'the Slack app has token rotation on: turn it off (OAuth & Permissions) and connect again' };
  if (body.token_type !== 'bot' || typeof body.access_token !== 'string' || !body.access_token.startsWith('xoxb-')) return { ok: false, reason: 'Slack gave no bot token' };
  if (typeof team?.id !== 'string' || !TEAM.test(team.id)) return { ok: false, reason: 'Slack named no workspace' };
  const scopes = typeof body.scope === 'string' ? body.scope.split(',').filter(Boolean) : [];
  return { ok: true, team: team.id, teamName: typeof team.name === 'string' && team.name.trim() ? team.name.trim().slice(0, 120) : team.id, token: body.access_token, scopes };
}

/**
 * Revokes a workspace's bot token (Slack then removes the app from it): `revoked`, `refused` (Slack answered without
 * revoking, e.g. the token was already revoked or the app removed) or `no-answer` (Slack could not be reached).
 */
export async function revokeOutcome(fetchImpl: typeof fetch, token: string, timeoutMs = 3000): Promise<'revoked' | 'refused' | 'no-answer'> {
  let body: unknown;
  try {
    const res = await fetchImpl('https://slack.com/api/auth.revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Bearer ${token}` }, body: '', signal: AbortSignal.timeout(timeoutMs) });
    body = await res.json();
  } catch {
    return 'no-answer';
  }
  return (body as { ok?: unknown } | null)?.ok === true ? 'revoked' : 'refused';
}

/** Revokes a workspace's bot token (Slack then removes the app from it); false when Slack did not confirm. */
export async function revokeToken(fetchImpl: typeof fetch, token: string, timeoutMs = 3000): Promise<boolean> {
  return (await revokeOutcome(fetchImpl, token, timeoutMs)) === 'revoked';
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The page the browser lands on after Slack: plain HTML, no script, no outside resource. */
export function resultPage(title: string, text: string): string {
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)} — DI Channels</title></head>\n<body><main><h1>${escape(title)}</h1><p>${escape(text)}</p><p>You can close this tab and go back to the suite's admin console.</p></main></body></html>\n`;
}

/**
 * With the suite link, the browser goes back to the console's Channels page instead of that page, with one of these
 * codes (`?slack=<code>`); the console shows its own fixed text for each (`SLACK_RESULTS` in dbqm45/di-identity
 * src/admin/pages.ts). A broken or used state stays a page here: it names no organization to go back to.
 */
export const CONSOLE_RESULTS = ['connected', 'cancelled', 'failed', 'other_organization', 'taken'] as const;
export type ConsoleResult = (typeof CONSOLE_RESULTS)[number];

/** The console is served on the suite issuer's origin (`<origin>/admin`): its address comes from SUITE_ISSUER, never from a request. */
export function consoleChannelsPage(issuer: string, organization: string, result: ConsoleResult): string {
  return `${new URL(issuer).origin}/admin/o/${encodeURIComponent(organization)}/channels?slack=${result}`;
}

/** Headers of that page: it carries the state in its address, so no referrer and no cache. */
export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};
