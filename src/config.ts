import { MIN_SECRET_LENGTH } from './connections.ts';
import type { Config } from './app.ts';
import { watchFrom } from './suggest.ts';
import { validTimeZone } from './settings.ts';

/** Configuration from the environment; a missing setting stops the start with its name (never its value). */
export function configFrom(env: Record<string, string | undefined>): Config {
  const need = (name: string) => {
    const v = env[name]?.trim();
    if (!v) throw new Error(`${name} is not set`);
    return v;
  };
  const url = need('DI_DEFINITION_URL');
  const u = new URL(url);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) throw new Error('DI_DEFINITION_URL must be https:// (http only for localhost)');
  const workspaces: Record<string, string> = {};
  for (const pair of (env.DI_CHANNELS_WORKSPACES ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [channel, ws] = pair.split('=').map((s) => s.trim());
    if (!channel || !ws || !/^[A-Z0-9]{2,20}$/.test(channel) || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(ws)) throw new Error(`DI_CHANNELS_WORKSPACES: "${pair}" is not CHANNEL_ID=workspace`);
    workspaces[channel] = ws;
  }
  return {
    slackSigningSecret: need('SLACK_SIGNING_SECRET'),
    slackBotToken: need('SLACK_BOT_TOKEN'),
    ...(env.SLACK_TEAM_ID?.trim() && { slackTeam: env.SLACK_TEAM_ID.trim() }),
    definition: { url, secret: need('CI_CHANNELS_SIGNING_SECRET') },
    workspaces,
    ...pdiFrom(env),
    ...suggestFrom(env),
    ...waitingFrom(env),
    ...suiteFrom(env),
    ...suiteConnectionsFrom(env),
    ...suiteAdminFrom(env),
  };
}

/** "Report a problem" is on only with the pdi address and the secret shared with it (`PDI_DI_CHANNELS_SIGNING_SECRET`). */
function pdiFrom(env: Record<string, string | undefined>): Pick<Config, 'pdi'> {
  const url = env.PDI_URL?.trim();
  const secret = env.PDI_DI_CHANNELS_SIGNING_SECRET?.trim();
  if (!url && !secret) return {};
  if (!url || !secret) throw new Error('PDI_URL and PDI_DI_CHANNELS_SIGNING_SECRET go together');
  return { pdi: { url: httpsOrLoopback('PDI_URL', url), secret } };
}

/**
 * The model behind suggestions and summaries (`ANTHROPIC_API_KEY`). The watched channels come from the settings
 * (AC4); `DI_CHANNELS_WATCH`, when set, wins over them and needs the key and "Report a problem" (`PDI_URL`).
 */
function suggestFrom(env: Record<string, string | undefined>): Pick<Config, 'suggest'> {
  const watch = watchFrom(env.DI_CHANNELS_WATCH);
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!watch.length && !apiKey) return {};
  if (!apiKey) throw new Error('DI_CHANNELS_WATCH needs ANTHROPIC_API_KEY');
  if (watch.length && !env.PDI_URL?.trim()) throw new Error('DI_CHANNELS_WATCH needs PDI_URL (suggestions end in "Report a problem")');
  return { suggest: { ...(watch.length && { watch }), classifier: { apiKey, model: env.DI_CHANNELS_CLASSIFIER_MODEL?.trim() || 'claude-haiku-5-5' } } };
}

/** The organization this installation serves: needed by either of the console's secrets, and only with one. */
function organizationFrom(env: Record<string, string | undefined>, secretName: string): string | undefined {
  const organization = env.SUITE_ORGANIZATION?.trim();
  const secret = env[secretName]?.trim();
  if (!secret) {
    if (organization && !env.SUITE_CONNECTIONS_SECRET?.trim() && !env.SUITE_ADMIN_SECRET?.trim()) throw new Error('SUITE_ORGANIZATION needs SUITE_CONNECTIONS_SECRET or SUITE_ADMIN_SECRET');
    return undefined;
  }
  if (!organization) throw new Error(`${secretName} and SUITE_ORGANIZATION go together`);
  if (secret.length < MIN_SECRET_LENGTH) throw new Error(`${secretName} must be at least ${MIN_SECRET_LENGTH} characters`);
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(organization)) throw new Error('SUITE_ORGANIZATION must be a suite organization alias');
  return organization;
}

/** The admin console's question about the Slack connection: the secret it shares (≥ 32 characters) and the organization. */
function suiteConnectionsFrom(env: Record<string, string | undefined>): Pick<Config, 'suiteConnections'> {
  const organization = organizationFrom(env, 'SUITE_CONNECTIONS_SECRET');
  return organization ? { suiteConnections: { secret: env.SUITE_CONNECTIONS_SECRET!.trim(), organization } } : {};
}

/** The admin console's reading and changing of the settings (AC4): its own secret, never the connections' one. */
function suiteAdminFrom(env: Record<string, string | undefined>): Pick<Config, 'suiteAdmin'> {
  const organization = organizationFrom(env, 'SUITE_ADMIN_SECRET');
  if (!organization) return {};
  const secret = env.SUITE_ADMIN_SECRET!.trim();
  if (secret === env.SUITE_CONNECTIONS_SECRET?.trim()) throw new Error('SUITE_ADMIN_SECRET must differ from SUITE_CONNECTIONS_SECRET');
  return { suiteAdmin: { secret, organization } };
}

const httpsOrLoopback = (name: string, raw: string): string => {
  const u = new URL(raw);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) throw new Error(`${name} must be https:// (http only for localhost)`);
  return raw.replace(/\/+$/, '');
};

/** The suite person as author (ADR 17) is on only with the suite issuer, this app's client secret and di-identity. */
function suiteFrom(env: Record<string, string | undefined>): Pick<Config, 'suite'> {
  const issuer = env.SUITE_ISSUER?.trim();
  const secret = env.SUITE_CLIENT_SECRET?.trim();
  const identity = env.DI_IDENTITY_URL?.trim();
  if (!issuer && !secret && !identity) return {};
  if (!issuer || !secret || !identity) throw new Error('SUITE_ISSUER, SUITE_CLIENT_SECRET and DI_IDENTITY_URL go together');
  return {
    suite: {
      issuer: httpsOrLoopback('SUITE_ISSUER', issuer),
      clientId: env.SUITE_CLIENT_ID?.trim() || 'di-channels',
      clientSecret: secret,
      identityUrl: httpsOrLoopback('DI_IDENTITY_URL', identity),
    },
  };
}

/**
 * "Waiting for you" (step 17) is on with the pdi secret. The approver and the quiet hours' time zone come from the
 * settings (AC4); `DI_CHANNELS_APPROVER` (a Slack user id) and `DI_CHANNELS_TIMEZONE`, when set, win over them.
 */
function waitingFrom(env: Record<string, string | undefined>): Pick<Config, 'waiting'> {
  const secret = env.PDI_CHANNELS_SIGNING_SECRET?.trim();
  const approver = env.DI_CHANNELS_APPROVER?.trim();
  const timeZone = env.DI_CHANNELS_TIMEZONE?.trim();
  if (!secret) {
    if (approver) throw new Error('DI_CHANNELS_APPROVER needs PDI_CHANNELS_SIGNING_SECRET');
    return {};
  }
  if (approver && !/^[UW][A-Z0-9]{2,20}$/.test(approver)) throw new Error('DI_CHANNELS_APPROVER must be a Slack user id (U…)');
  if (timeZone && !validTimeZone(timeZone)) throw new Error('DI_CHANNELS_TIMEZONE is not a time zone');
  return { waiting: { secret, ...(approver && { approver }), ...(timeZone && { timeZone }) } };
}
