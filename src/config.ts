import { tokenKeyFrom } from './installations.ts';
import { slackOAuthFrom } from './slack-oauth.ts';
import { MIN_SECRET_LENGTH } from './connections.ts';
import type { Config } from './app.ts';
import { watchFrom } from './suggest.ts';
import { validTimeZone } from './settings.ts';
import type { SuiteLink } from './suite.ts';
import type { SuiteModelConfig } from './suite-model.ts';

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
  const suite = suiteFrom(env);
  const model = modelFrom(env, suite.suite);
  const connections = suiteConnectionsFrom(env);
  const admin = suiteAdminFrom(env);
  // SUITE_ORGANIZATION, once one of the parts that need it accepted it: the default organization (organizations.ts).
  const organization = admin.suiteAdmin?.organization ?? connections.suiteConnections?.organization ?? model.model?.organization;
  return {
    slackSigningSecret: need('SLACK_SIGNING_SECRET'),
    slackBotToken: need('SLACK_BOT_TOKEN'),
    ...(env.SLACK_TEAM_ID?.trim() && { slackTeam: env.SLACK_TEAM_ID.trim() }),
    ...(env.DI_CHANNELS_TOKEN_KEY?.trim() && { tokenKey: tokenKeyFrom(env.DI_CHANNELS_TOKEN_KEY.trim()) }),
    ...slackOAuthFrom(env),
    definition: { url, secret: need('CI_CHANNELS_SIGNING_SECRET') },
    workspaces,
    ...pdiFrom(env),
    ...suggestFrom(env, !!model.model),
    ...waitingFrom(env),
    ...suite,
    ...model,
    ...connections,
    ...admin,
    ...(organization && { organization }),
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
 * The model behind suggestions and summaries: the organization's (AN14, `model` below) or the installation's own
 * (`ANTHROPIC_API_KEY`). The watched channels come from the settings (AC4); `DI_CHANNELS_WATCH`, when set, wins over
 * them and needs a model and "Report a problem" (`PDI_URL`).
 */
function suggestFrom(env: Record<string, string | undefined>, suiteModel: boolean): Pick<Config, 'suggest'> {
  const watch = watchFrom(env.DI_CHANNELS_WATCH);
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!watch.length && !apiKey && !suiteModel) return {};
  if (!apiKey && !suiteModel) throw new Error("DI_CHANNELS_WATCH needs ANTHROPIC_API_KEY or the organization's model (the suite link and SUITE_ORGANIZATION)");
  if (watch.length && !env.PDI_URL?.trim()) throw new Error('DI_CHANNELS_WATCH needs PDI_URL (suggestions end in "Report a problem")');
  const classifier = apiKey ? { classifier: { apiKey, model: env.DI_CHANNELS_CLASSIFIER_MODEL?.trim() || 'claude-haiku-5-5' } } : {};
  return { suggest: { ...(watch.length && { watch }), ...classifier } };
}

/**
 * The organization's model (AN14, suite-model.ts): read whenever the suite link and SUITE_ORGANIZATION are set. The
 * model client's secret, the app's gateway key and the console's secret are each optional here; what is missing shows
 * as the reason the console gives (`no_key`) or as routes that do not exist.
 */
function modelFrom(env: Record<string, string | undefined>, suite: SuiteLink | undefined): Pick<Config, 'model'> {
  const organization = env.SUITE_ORGANIZATION?.trim();
  const secret = env.SUITE_MODEL_SECRET?.trim();
  const named = ['SUITE_MODEL_SECRET', 'SUITE_MODEL_CLIENT_SECRET', 'DI_CHANNELS_AI_GATEWAY_KEY'].filter((n) => env[n]?.trim());
  if (named.length && (!suite || !organization)) throw new Error(`${named[0]} needs the suite link (SUITE_ISSUER, SUITE_CLIENT_SECRET, DI_IDENTITY_URL) and SUITE_ORGANIZATION`);
  if (!suite || !organization) return {};
  if (!ORGANIZATION.test(organization)) throw new Error('SUITE_ORGANIZATION must be a suite organization alias');
  if (secret && secret.length < MIN_SECRET_LENGTH) throw new Error(`SUITE_MODEL_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
  if (secret && [env.SUITE_CONNECTIONS_SECRET?.trim(), env.SUITE_ADMIN_SECRET?.trim()].includes(secret)) throw new Error('SUITE_MODEL_SECRET must differ from SUITE_CONNECTIONS_SECRET and SUITE_ADMIN_SECRET');
  const allow = env.DI_CHANNELS_AI_GATEWAY_ALLOW_PRIVATE?.trim();
  if (allow && allow !== '1' && allow !== '0') throw new Error('DI_CHANNELS_AI_GATEWAY_ALLOW_PRIVATE must be 1 or 0');
  const modelClientId = env.SUITE_MODEL_CLIENT_ID?.trim() || `${suite.clientId}-model`;
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(modelClientId)) throw new Error('SUITE_MODEL_CLIENT_ID must be a suite client id');
  const clientSecret = env.SUITE_MODEL_CLIENT_SECRET?.trim();
  const key = env.DI_CHANNELS_AI_GATEWAY_KEY?.trim();
  return {
    model: {
      organization,
      ...(secret && { secret }),
      ...(key && { gatewayKey: key }),
      modelClientId,
      ...(clientSecret && { modelClientSecret: clientSecret }),
      allowPrivate: allow === '1',
    } satisfies SuiteModelConfig,
  };
}

const ORGANIZATION = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The organization this installation serves: needed by either of the console's secrets, and only with one. */
function organizationFrom(env: Record<string, string | undefined>, secretName: string): string | undefined {
  const organization = env.SUITE_ORGANIZATION?.trim();
  const secret = env[secretName]?.trim();
  if (!secret) {
    const suiteLink = env.SUITE_ISSUER?.trim() && env.SUITE_CLIENT_SECRET?.trim() && env.DI_IDENTITY_URL?.trim();
    if (organization && !env.SUITE_CONNECTIONS_SECRET?.trim() && !env.SUITE_ADMIN_SECRET?.trim() && !suiteLink) throw new Error("SUITE_ORGANIZATION needs SUITE_CONNECTIONS_SECRET or SUITE_ADMIN_SECRET, or the suite link (the organization's model)");
    return undefined;
  }
  if (!organization) throw new Error(`${secretName} and SUITE_ORGANIZATION go together`);
  if (secret.length < MIN_SECRET_LENGTH) throw new Error(`${secretName} must be at least ${MIN_SECRET_LENGTH} characters`);
  if (!ORGANIZATION.test(organization)) throw new Error('SUITE_ORGANIZATION must be a suite organization alias');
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
