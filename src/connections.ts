import { createHash, timingSafeEqual } from 'node:crypto';
import { diSignature } from './definition.ts';

/**
 * The state of DI Channels' connection to Slack for the suite's admin console (Connections, step 1b; contract 0.29.0,
 * `connections-summary`). Only with `SUITE_CONNECTIONS_SECRET` (shared with the console as
 * `CONNECTIONS_SECRET_DI_CHANNELS`) and `SUITE_ORGANIZATION`; without them the route is 404 and DI Channels loses
 * nothing (DS2). The answer holds only the state, the number of mapped channels and the time of the last Slack API
 * call that worked: never a token, a channel id or anything said in Slack.
 */
export const SUMMARY_PATH = '/api/suite/connections';
export const MIN_SECRET_LENGTH = 32;
const TOLERANCE_SECONDS = 300;
export const ORG = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Slack's answers that mean the token no longer works: the app was removed, the token revoked or never valid. */
const EXPIRED = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive']);

export interface SuiteConnections {
  secret: string;
  organization: string;
}

/** What the last Slack API calls of this process said; kept in memory only. */
export interface SlackHealth {
  okAt?: Date;
  failure?: { at: Date; kind: 'expired' | 'error' };
}

/** The health of each Slack workspace, by its bot token's fingerprint (`tokenKey`); never the token itself. */
export type SlackHealths = Map<string, SlackHealth>;

/** A short fingerprint of a bot token, to tell workspaces apart in memory without keeping the token. */
export const tokenKey = (token: string) => createHash('sha256').update(token).digest('base64url').slice(0, 16);

/** The health of the workspace with this token (empty when no call was made with it yet). */
export const healthOf = (healths: SlackHealths | undefined, token: string | undefined): SlackHealth => (token && healths?.get(tokenKey(token))) || {};

const bearerOf = (init?: RequestInit): string | undefined => {
  const h = init?.headers;
  const v = h instanceof Headers ? h.get('authorization') : Array.isArray(h) ? undefined : (h as Record<string, string> | undefined)?.authorization;
  return v?.startsWith('Bearer ') ? v.slice(7) : undefined;
};

/**
 * A fetch that notes the outcome of each Slack API call in the health of the workspace whose token it carries (the
 * answer itself is passed on untouched).
 */
export function trackSlack(inner: typeof fetch, healths: SlackHealths, now: () => Date): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const token = bearerOf(init);
    if (!url.startsWith('https://slack.com/api/') || !token) return inner(input, init);
    const key = tokenKey(token);
    const health = healths.get(key) ?? {};
    healths.set(key, health);
    let res: Response;
    try {
      res = await inner(input, init);
    } catch (e) {
      health.failure = { at: now(), kind: 'error' };
      throw e;
    }
    let body: { ok?: unknown; error?: unknown } = {};
    try {
      body = (await res.clone().json()) as typeof body;
    } catch {
      body = {};
    }
    if (res.ok && body.ok === true) {
      health.okAt = now();
      delete health.failure;
    } else {
      health.failure = { at: now(), kind: typeof body.error === 'string' && EXPIRED.has(body.error) ? 'expired' : 'error' };
    }
    return res;
  }) as typeof fetch;
}

const stamp = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Why a request for the summary is refused (401), or null. The signed text is `<timestamp>.<path with query>`. */
export function consoleSignatureProblem(secret: string, timestamp: string | undefined, pathWithQuery: string, signature: string | undefined, now: Date): string | null {
  if (!timestamp || !/^\d{1,12}$/.test(timestamp)) return 'missing or invalid X-DI-Timestamp';
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return 'the console timestamp is too old or in the future';
  const expected = diSignature(secret, timestamp, pathWithQuery);
  if (!signature || signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return 'invalid X-DI-Signature';
  return null;
}

/**
 * The summary for one organization: its Slack workspace when the installation serves it (organizations.ts), else no
 * connection.
 * @param channels how many Slack channels are mapped to a DI Definition workspace
 */
export function connectionsSummary(input: { organization: string; served: boolean; health: SlackHealth; channels: number; now: Date }): Record<string, unknown> {
  const { health } = input;
  const slack: Record<string, unknown> = { tool: 'slack', state: health.failure?.kind ?? 'connected' };
  if (input.channels > 0) slack.scope = { count: input.channels, unit: 'channels' };
  if (health.okAt) slack.last_fetch_at = stamp(health.okAt);
  if (health.failure?.kind === 'expired') slack.error = 'Slack no longer accepts the bot token: reinstall the app or set a new SLACK_BOT_TOKEN.';
  else if (health.failure) slack.error = 'The last call to the Slack API failed.';
  return {
    app: 'di-channels',
    organization: input.organization,
    generated_at: stamp(input.now),
    connections: input.served ? [slack] : [],
  };
}

/** The organization asked, or null when the query has none or one that is not an alias. */
export function organizationOf(query: string): string | null {
  const params = new URLSearchParams(query);
  const org = params.get('organization');
  return params.getAll('organization').length === 1 && org && ORG.test(org) ? org : null;
}
