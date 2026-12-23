import { askDefinition, type AskResult, type ChannelQuestion, type DefinitionLink } from './definition.ts';
import { deliverAt, parseWaiting, pdiSignatureProblem, waitingText, type Waiting, type WaitingConfig } from './waiting.ts';
import { within, type FindSlackUser, type FindSuitePerson, type SuiteLink } from './suite.ts';
import { askedText, digestEmpty, digestText, escalatedText, parseAsked, parseDigest, parseEscalated } from './team.ts';
import { SUMMARY_PATH, connectionsSummary, consoleSignatureProblem, healthOf, organizationOf, type SlackHealths, type SuiteConnections } from './connections.ts';
import { DECISION_MODAL, RECORD_DECISION_CALLBACK, decisionEvent, decisionModal, decisionText, parseDecision, threadReply, type DecisionState } from './decision.ts';
import { CONTEXT_MESSAGES, SUGGEST_DECISION_ACTION, SUGGEST_DISMISS_ACTION, SUGGEST_REPORT_ACTION, classify, looksLikeCandidate, looksLikeDecision, looksLikeProblem, parseSuggestion, suggestionBlocks, type ClassifierLink } from './suggest.ts';
import { sendDecision } from './report.ts';
import { providerAsk, type Ask } from './model.ts';
import { MODEL_PATH, isPerson, type SuiteModelConfig, type SuiteModels, type Unavailable } from './suite-model.ts';
import { organizationOfPdi, serves, workspaceOfOrganization, workspaceOfTeam, type Workspace } from './organizations.ts';
import type { InstallationStore, Person } from './installations.ts';
import { OAUTH_CALLBACK_PATH, PAGE_HEADERS, consoleChannelsPage, exchangeCode, installUrl, makeState, readState, resultPage, revokeToken, type ConsoleResult, type SlackOAuth } from './slack-oauth.ts';
import { isGatewayModel } from './gateway.ts';
import type { Marks } from './marks.ts';
import { MANIFEST_SCOPES, applied, checkUpdate, effective, noSettings, slackInstall, stamp, type EnvSettings, type SettingsStores } from './settings.ts';
import { SUMMARIZE_CALLBACK, rootAndNewest, summarize, summaryText, threadText, type ThreadMessage } from './thread.ts';
import { REPORT_MODAL, REPORT_PROBLEM_CALLBACK, parseReport, reportEvent, reportModal, reportOutcome, reportText, sendReport, type PdiLink, type ReportState } from './report.ts';
import { ADD_QUESTION_CALLBACK, QUESTION_MODAL, itemKeyIn, messageLink, parseCommand, questionModal, slackSignatureProblem, type ModalState } from './slack.ts';

export interface Config {
  /**
   * The default organization (SUITE_ORGANIZATION): the data that has no organization of its own belongs to it, and
   * for now it is the only organization served (organizations.ts).
   */
  organization?: string;
  slackSigningSecret: string;
  /** The bot token of the default organization's Slack workspace (organizations.ts). */
  slackBotToken: string;
  /**
   * The workspace (team id) of SLACK_BOT_TOKEN; unset: any workspace, while no other is connected (organizations.ts).
   */
  slackTeam?: string;
  /** DI_CHANNELS_TOKEN_KEY: seals the bot tokens of the workspaces connected to organizations (installations.ts). */
  tokenKey?: Buffer;
  /** SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, DI_CHANNELS_PUBLIC_URL: connecting workspaces from the console. */
  slackOAuth?: SlackOAuth;
  definition: DefinitionLink;
  /** Slack channel id → DI Definition workspace id; a channel not listed goes to the default workspace. */
  workspaces: Record<string, string>;
  /** How long the modal waits for DI Definition before answering Slack (Slack allows 3 s in all). */
  modalTimeoutMs?: number;
  /** DI Decision (pdi) receiving "Report a problem" (`problem.reported`); without it the shortcut says it is not set up. */
  pdi?: PdiLink;
  /**
   * Automatic suggestions in listed channels (needs `pdi`) and thread summaries; without it Slack events are
   * acknowledged and ignored. `classifier` is the installation's own model (ANTHROPIC_API_KEY); without it only the
   * organization's model (`model`) answers.
   */
  suggest?: { watch?: string[]; classifier?: ClassifierLink };
  /** The organization's model (AN14): read with the suite link; the console's model routes only with its `secret`. */
  model?: SuiteModelConfig;
  /** "Waiting for you" from DI Decision (step 17); without it POST /pdi/waiting is 404. */
  waiting?: WaitingConfig;
  /** The suite identity service, to send the suite person as the author (ADR 17); without it the Slack name. */
  suite?: SuiteLink;
  /** The admin console's question about the Slack connection (Connections step 1b); without it the route is 404. */
  suiteConnections?: SuiteConnections;
  /** The admin console's reading and changing of the settings (AC4); without it the route is 404. */
  suiteAdmin?: SuiteConnections;
}

export interface Request {
  method: string;
  path: string;
  /** The query as received, without `?` (signed by the admin console). */
  query?: string;
  headers: Record<string, string | undefined>;
  body: string;
}

export interface Response {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface Deps {
  fetch: typeof fetch;
  now: () => Date;
  /** Work after the answer to Slack (the slash command replies through its response_url). */
  defer: (work: Promise<unknown>) => void;
  log: (msg: string) => void;
  /** Ids of pdi messages already delivered (a retried delivery is not sent twice); shared with DI_CHANNELS_STATE_DIR. */
  seen?: Marks;
  /** The suite person behind a Slack user (suite.ts); null when there is none or the suite does not answer. */
  suitePerson?: FindSuitePerson;
  /** The Slack user of a suite person (suite.ts, DI Team T6); null when there is none. */
  slackUserOf?: FindSlackUser;
  /** What the last Slack API calls said, per workspace (connections.ts `trackSlack`). */
  slackHealth?: SlackHealths;
  /** The Slack workspaces connected to organizations (installations.ts); without it only SLACK_BOT_TOKEN's. */
  installations?: InstallationStore;
  /** Each organization's settings file (settings.ts); without it the defaults and the environment apply, unchangeable. */
  settings?: SettingsStores;
  /** Each organization's model (suite-model.ts), made from `Config.model` and the suite link. */
  suiteModels?: SuiteModels;
}

/** How long the modal waits for the suite person before sending the question with the Slack name. */
const MODAL_SUITE_MS = 800;

/** The question's author: the suite person when found, else the Slack name. */
async function authorOf(user: string, slackName: string, find: FindSuitePerson | undefined, place: Workspace): Promise<ChannelQuestion['author']> {
  const person = find && user ? await find(user, place) : null;
  return person ? { name: person.name, user, suite_id: person.sub } : { name: slackName.slice(0, 80), user };
}

const ok = (body?: unknown): Response => ({ status: 200, ...(body !== undefined && { body }) });
const RESPONSE_URL = /^https:\/\/hooks\.slack\.com\/[A-Za-z0-9/_-]+$/;
const eventId = (team: string, trigger: string) => `slack-${team}-${trigger}`.replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 128);

/** One line for the person in Slack; never the content of the question. */
export function replyText(r: AskResult, key: string): string {
  if (r.ok) return `${r.duplicate ? 'Already added' : 'Added'}: your question is on ${key}${r.url ? ` — ${r.url}` : ''}. It counts for readiness once the Product Owner accepts it.`;
  if (r.reason === 'unknown_item') return `There is no story ${key} in DI Definition. Check the key and try again.`;
  if (r.reason === 'rejected') return `DI Definition did not accept the question${r.detail ? `: ${r.detail}` : ''}.`;
  return 'DI Definition did not answer. Try again in a moment — sending the same question twice does not add it twice.';
}

/** What happened to a question, for the log: never its text. */
export const outcome = (r: AskResult) => (r.ok ? (r.duplicate ? 'already added' : 'added') : r.reason === 'rejected' ? 'rejected by DI Definition' : r.reason === 'unknown_item' ? 'no such story' : 'DI Definition did not answer');

export async function handle(req: Request, cfg: Config, deps: Deps): Promise<Response> {
  if (req.method === 'GET' && req.path === '/health') return ok({ ok: true });
  if (req.method === 'GET' && req.path === SUMMARY_PATH) return connections(req, cfg, deps);
  if ((req.method === 'GET' || req.method === 'PUT') && req.path === SETTINGS_PATH) return channelsSettings(req, cfg, deps);
  if ((req.method === 'POST' || req.method === 'DELETE') && req.path === INSTALL_PATH) return slackInstallRoute(req, cfg, deps);
  if (req.method === 'GET' && req.path === OAUTH_CALLBACK_PATH) return oauthCallback(req, cfg, deps);
  if (req.path.startsWith(`${MODEL_PATH}/`)) return modelRoute(req, cfg, deps);
  if (req.method === 'POST' && req.path === '/pdi/waiting') return waiting(req, cfg, deps);
  if (req.method === 'POST' && req.path === '/pdi/asked') return asked(req, cfg, deps);
  if (req.method === 'POST' && req.path === '/pdi/digest') return digest(req, cfg, deps);
  if (req.method === 'POST' && req.path === '/pdi/escalated') return escalated(req, cfg, deps);
  if (req.method !== 'POST' || (req.path !== '/slack/commands' && req.path !== '/slack/interactions' && req.path !== '/slack/events')) return { status: 404 };
  const problem = slackSignatureProblem(cfg.slackSigningSecret, req.headers['x-slack-request-timestamp'], req.body, req.headers['x-slack-signature'], deps.now());
  if (problem) {
    deps.log(`refused a Slack request: ${problem}`);
    return { status: 401 };
  }
  if (req.path === '/slack/events') return events(req, cfg, deps);
  const form = new URLSearchParams(req.body);
  return req.path === '/slack/commands' ? command(form, cfg, deps) : interaction(form, cfg, deps);
}

/** The admin console asks for the state of the Slack connection, signed over the path with its query. */
function connections(req: Request, cfg: Config, deps: Deps): Response {
  const link = cfg.suiteConnections;
  if (!link) return { status: 404 };
  const pathWithQuery = req.query ? `${req.path}?${req.query}` : req.path;
  const problem = consoleSignatureProblem(link.secret, req.headers['x-di-timestamp'], pathWithQuery, req.headers['x-di-signature'], deps.now());
  if (problem) {
    deps.log(`refused a console request: ${problem}`);
    return { status: 401 };
  }
  const organization = organizationOf(req.query ?? '');
  if (!organization) return { status: 400, body: { error: 'organization must be one suite organization alias' } };
  const place = serves(cfg, deps, organization) ? workspaceOfOrganization(cfg, deps, organization) : undefined;
  // The channel map (DI_CHANNELS_WORKSPACES) is the environment's workspace's.
  const channels = place?.source === 'env' ? Object.keys(cfg.workspaces).length : 0;
  return ok(connectionsSummary({ organization, served: serves(cfg, deps, organization), health: healthOf(deps.slackHealth, place?.token), channels, now: deps.now() }));
}

export const SETTINGS_PATH = '/api/suite/channels-settings';

/** What the environment sets: it wins over the settings file. */
export function envSettings(cfg: Config): EnvSettings {
  return {
    ...(cfg.waiting?.timeZone && { quiet_hours: { from: 18, until: 8, weekends: true, time_zone: cfg.waiting.timeZone } }),
    ...(cfg.waiting?.approver && { approver: cfg.waiting.approver }),
    ...(cfg.suggest?.watch && { watch: cfg.suggest.watch }),
  };
}

/** One organization's settings file; undefined without SUITE_ORGANIZATION (the installation's own). */
const settingsOf = (deps: Deps, organization: string | undefined) => deps.settings?.(organization) ?? noSettings();

/** An organization's settings in force now, read again for every message (a change in the console needs no restart). */
const inForce = (cfg: Config, deps: Deps, organization: string | undefined) => effective(envSettings(cfg), settingsOf(deps, organization).read().settings).settings;

/** The approver's Slack user: from DI_CHANNELS_APPROVER, else the settings' suite person found in Slack; null = nobody. */
async function approverUser(cfg: Config, deps: Deps, place: Workspace): Promise<string | null> {
  // DI_CHANNELS_APPROVER is a Slack user of the default organization's workspace, never of another organization's.
  if (cfg.waiting?.approver && place.organization === cfg.organization) return cfg.waiting.approver;
  const person = inForce(cfg, deps, place.organization).approver;
  if (!person || !cfg.suite || !deps.slackUserOf) return null;
  return deps.slackUserOf(person.id, place);
}

/**
 * The admin console reads and changes the settings (AC4, contract 0.37.0 `channels-settings`), signed over
 * `<METHOD>.<path with query>.<body>` with SUITE_ADMIN_SECRET. The answer is always the state in force.
 */
async function channelsSettings(req: Request, cfg: Config, deps: Deps): Promise<Response> {
  const link = cfg.suiteAdmin;
  if (!link) return { status: 404 };
  const pathWithQuery = req.query ? `${req.path}?${req.query}` : req.path;
  const problem = consoleSignatureProblem(link.secret, req.headers['x-di-timestamp'], `${req.method}.${pathWithQuery}.${req.body}`, req.headers['x-di-signature'], deps.now());
  if (problem) {
    deps.log(`refused a console request: ${problem}`);
    return { status: 401 };
  }
  const organization = organizationOf(req.query ?? '');
  if (!organization) return { status: 400, body: { error: 'organization must be one suite organization alias' } };
  if (!serves(cfg, deps, organization)) return { status: 404 };
  const store = settingsOf(deps, organization);
  const env = envSettings(cfg);
  if (req.method === 'PUT') {
    if (!store.editable) return { status: 403, body: { error: store.reason } };
    let body: unknown;
    try {
      body = JSON.parse(req.body);
    } catch {
      return { status: 400, body: { error: 'the body is not JSON' } };
    }
    const checked = checkUpdate(body, effective(env, {}).managed, { suite: !!cfg.suite, suggestions: !!cfg.suggest && !!cfg.pdi });
    if (!('update' in checked)) return { status: checked.status, body: checked.body };
    const old = store.read();
    if (checked.update.base !== (old.updated_at ?? null)) return { status: 409, body: { error: 'the settings changed meanwhile: read them again' } };
    store.write(applied(old, checked.update, deps.now()));
    deps.log(`settings changed from the admin console: ${Object.keys(checked.update.settings).join(', ') || 'all defaults'}`);
  }
  const stored = store.read();
  const { settings, managed } = effective(env, stored.settings);
  return ok({
    organization,
    settings: { ...(stored.updated_at && { updated_at: stored.updated_at }), ...settings },
    managed,
    editable: store.editable,
    ...(store.reason && { reason: store.reason }),
    slack: { ...(await slackInstall(deps.fetch, workspaceOfOrganization(cfg, deps, organization)?.token)), ...slackSource(cfg, deps, organization) },
    history: stored.history,
  });
}

/** Where the organization's workspace comes from (contract 0.43.0 `state.slack.source`), and who connected it. */
function slackSource(cfg: Config, deps: Deps, organization: string): { source?: 'env' | 'console'; connected_at?: string; connected_by?: Person } {
  const info = deps.installations?.infoOf(organization);
  if (info) return { source: 'console', connected_at: info.connected_at, ...(info.connected_by && { connected_by: info.connected_by }) };
  return organization === cfg.organization ? { source: 'env' } : {};
}

export const INSTALL_PATH = '/api/suite/slack-install';
const NO_STORE = { 'cache-control': 'no-store' };

/** A suite person as the console sends them: a name and the suite id, nothing else. */
function personOf(v: unknown): Person | null {
  const p = v as Record<string, unknown> | null;
  if (!p || typeof p !== 'object' || Object.keys(p).some((k) => k !== 'name' && k !== 'id')) return null;
  if (typeof p.name !== 'string' || !p.name.trim() || p.name.length > 120 || typeof p.id !== 'string' || !p.id || p.id.length > 255) return null;
  return { name: p.name.trim(), id: p.id };
}

/**
 * The console connects (POST: an install URL) or disconnects (DELETE) an organization's Slack workspace (step 3 of
 * docs/plan-wielodostepnosc.md, contract 0.43.0), signed like the settings with SUITE_ADMIN_SECRET. The console checks
 * that the person is the organization's admin; POST may name an organization DI Channels does not serve yet.
 */
async function slackInstallRoute(req: Request, cfg: Config, deps: Deps): Promise<Response> {
  const link = cfg.suiteAdmin;
  if (!link) return { status: 404 };
  const pathWithQuery = req.query ? `${req.path}?${req.query}` : req.path;
  const problem = consoleSignatureProblem(link.secret, req.headers['x-di-timestamp'], `${req.method}.${pathWithQuery}.${req.body}`, req.headers['x-di-signature'], deps.now());
  if (problem) {
    deps.log(`refused a console request: ${problem}`);
    return { status: 401 };
  }
  const organization = organizationOf(req.query ?? '');
  if (!organization) return { status: 400, body: { error: 'organization must be one suite organization alias' }, headers: NO_STORE };
  const store = deps.installations;
  if (req.method === 'DELETE') {
    const held = store?.infoOf(organization);
    if (!store || !held) {
      if (organization === cfg.organization) return { status: 409, body: { error: "this organization's Slack workspace is set in DI Channels' environment (SLACK_BOT_TOKEN): its operator removes it there" }, headers: NO_STORE };
      return { status: 404, body: { error: 'the organization has no Slack workspace connected' }, headers: NO_STORE };
    }
    const opened = store.ofOrganization(organization);
    const revoked = opened ? await revokeToken(deps.fetch, opened.token) : false;
    store.remove(held.team);
    deps.log(`Slack workspace of ${organization} disconnected from the admin console${revoked ? '' : ' (Slack did not confirm revoking the token: remove the app in the workspace if it stays)'}`);
    return { status: 204, headers: NO_STORE };
  }
  if (!cfg.slackOAuth || !cfg.tokenKey || !store) {
    return { status: 409, body: { error: 'connecting Slack from the console is not set up in DI Channels (SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, DI_CHANNELS_PUBLIC_URL, DI_CHANNELS_TOKEN_KEY, DI_CHANNELS_STATE_DIR)' }, headers: NO_STORE };
  }
  let by: Person | null = null;
  try {
    const body = JSON.parse(req.body) as Record<string, unknown>;
    by = body && typeof body === 'object' && Object.keys(body).every((k) => k === 'by') ? personOf(body.by) : null;
  } catch {
    /* refused below */
  }
  if (!by) return { status: 400, body: { error: 'the body must be { "by": { "name", "id" } }: the suite person connecting Slack' }, headers: NO_STORE };
  const { state, expiresAt } = makeState(cfg.tokenKey, organization, by, deps.now());
  deps.log(`Slack install started from the admin console for ${organization}`);
  return { status: 200, body: { organization, install_url: installUrl(cfg.slackOAuth, MANIFEST_SCOPES, state), expires_at: stamp(expiresAt) }, headers: NO_STORE };
}

const page = (status: number, title: string, text: string): Response => ({ status, body: resultPage(title, text), headers: PAGE_HEADERS });

/**
 * Slack sends the admin's browser back with a code (or an error) and the state. The state must be ours, fresh and
 * unused; then the code becomes the workspace's bot token, kept for the state's organization (decision 2: a workspace
 * of another organization is refused, and its token is left alone, since Slack may hand out the same bot token).
 */
async function oauthCallback(req: Request, cfg: Config, deps: Deps): Promise<Response> {
  const oauth = cfg.slackOAuth;
  const store = deps.installations;
  if (!oauth || !cfg.tokenKey || !store) return { status: 404 };
  const q = new URLSearchParams(req.query ?? '');
  const st = readState(cfg.tokenKey, q.get('state') ?? '', deps.now());
  const used = st ? `slack-oauth:${st.nonce}` : '';
  if (!st || deps.seen?.has(used)) {
    deps.log('refused a Slack install return: the state is not ours, has expired or was used');
    return page(400, 'This link no longer works', 'It has expired or was already used. Start again from the suite’s admin console.');
  }
  deps.seen?.add(used);
  // With the suite link the admin goes back to where they started; the page below is only for a DI Channels without it.
  const issuer = cfg.suite?.issuer;
  const result = (code: ConsoleResult, status: number, title: string, text: string): Response =>
    issuer
      ? { status: 303, headers: { location: consoleChannelsPage(issuer, st.organization, code), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } }
      : page(status, title, text);
  if (q.get('error') || !q.get('code')) {
    deps.log(`Slack install for ${st.organization} cancelled in Slack`);
    return result('cancelled', 200, 'Slack was not connected', 'The installation was cancelled in Slack.');
  }
  const got = await exchangeCode(deps.fetch, oauth, q.get('code') ?? '');
  if (!got.ok) {
    deps.log(`Slack install for ${st.organization} failed: ${got.reason}`);
    return result('failed', 502, 'Slack was not connected', `${got.reason[0]?.toUpperCase()}${got.reason.slice(1)}.`);
  }
  const own = store.infoOf(st.organization);
  const elsewhere = store.has(got.team) ? own?.team !== got.team : got.team === cfg.slackTeam && st.organization !== cfg.organization;
  if (elsewhere) {
    deps.log(`Slack install for ${st.organization} refused: the workspace belongs to another organization`);
    return result('other_organization', 409, 'Slack was not connected', 'This Slack workspace is already connected to another organization in the suite.');
  }
  if (own && own.team !== got.team) {
    deps.log(`Slack install for ${st.organization} refused: the organization already has another workspace`);
    return result('taken', 409, 'Slack was not connected', 'Your organization already has another Slack workspace connected. Disconnect it in the admin console first.');
  }
  store.put({ team: got.team, organization: st.organization, token: got.token, connected_at: stamp(deps.now()), connected_by: st.by });
  const missing = MANIFEST_SCOPES.filter((s) => !got.scopes.includes(s));
  deps.log(`Slack workspace connected to ${st.organization} from the admin console${missing.length ? ` (missing scopes: ${missing.join(', ')})` : ''}`);
  return result('connected', 200, `Slack is connected to ${st.organization}`, `The workspace ${got.teamName} now uses DI Suite for your organization.`);
}

const MODEL_ROUTES: Record<string, string> = { models: 'GET', check: 'POST', status: 'GET' };

/**
 * The console's model routes (AN14, contract 0.40.0 `model-connection`): the model list, "Check the model" and the
 * app's AI state, signed over `<METHOD>.<path with query>.<body>` with SUITE_MODEL_SECRET. They exist only with it.
 */
async function modelRoute(req: Request, cfg: Config, deps: Deps): Promise<Response> {
  const route = req.path.slice(MODEL_PATH.length + 1);
  const models = deps.suiteModels;
  const secret = cfg.model?.secret;
  if (!models || !secret || MODEL_ROUTES[route] !== req.method) return { status: 404 };
  const noStore = { 'cache-control': 'no-store' };
  const pathWithQuery = req.query ? `${req.path}?${req.query}` : req.path;
  const problem = consoleSignatureProblem(secret, req.headers['x-di-timestamp'], `${req.method}.${pathWithQuery}.${req.body}`, req.headers['x-di-signature'], deps.now());
  if (problem) {
    deps.log(`refused a console request: ${problem}`);
    return { status: 401 };
  }
  // Counted only once signed: a stranger cannot use up the console's minute; the console cannot flood the gateway.
  if (!models.admit()) return { status: 429, body: { error: 'too many requests: try again in a minute' }, headers: { ...noStore, 'retry-after': '60' } };
  const organization = organizationOf(req.query ?? '');
  if (!organization) return { status: 400, body: { error: 'organization must be one suite organization alias' }, headers: noStore };
  if (!serves(cfg, deps, organization)) return { status: 404 };
  const model = models.of(organization);
  const answer = (v: object | Unavailable): Response =>
    'unavailable' in v ? { status: v.unavailable, body: { error: v.message }, headers: { ...noStore, ...(v.unavailable === 503 && { 'retry-after': '60' }) } } : { status: 200, body: v, headers: noStore };
  if (route === 'models') return answer(await model.list());
  if (route === 'status') return answer(await model.status(cfg.suggest?.classifier?.model));
  let body: unknown;
  try {
    body = JSON.parse(req.body);
  } catch {
    body = undefined;
  }
  const r = body as { model?: unknown; by?: unknown } | undefined;
  if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).sort().join() !== 'by,model' || !isGatewayModel(r.model) || !isPerson(r.by))
    return { status: 400, body: { error: 'the body must be { "model": <a model id>, "by": { "name": …, "id": … } } and nothing else' }, headers: noStore };
  deps.log(`the console checks the organization's model ${r.model}`);
  return answer(await model.check(r.model, r.by));
}

/**
 * The model for suggestions and summaries now (AN14, DS5): the organization's gateway when it set one (then never the
 * installation's key), else ANTHROPIC_API_KEY; `off` says why there is none (for the log, never for the channel).
 */
async function modelNow(cfg: Config, deps: Deps, organization: string | undefined): Promise<{ ask: Ask } | { off: string; notSetUp?: true }> {
  const choice = deps.suiteModels && organization ? await deps.suiteModels.of(organization).choice() : { env: true as const };
  if ('ask' in choice) return { ask: choice.ask };
  if ('off' in choice) return { off: choice.text };
  const own = cfg.suggest?.classifier;
  return own ? { ask: providerAsk({ ...own, fetch: deps.fetch }) } : { off: 'the organization set no model and ANTHROPIC_API_KEY is not set', notSetUp: true };
}

/** The workspace of a signed Slack request, or undefined (then ignored, with a log line naming nothing said there). */
function placeOf(cfg: Config, deps: Deps, team: string | undefined): Workspace | undefined {
  const place = workspaceOfTeam(cfg, deps, team);
  if (!place) deps.log('ignored a Slack request from a workspace without an installation');
  return place;
}

/**
 * Whether this workspace's organization may use the actions towards DI Decision and DI Definition (decision 3 of
 * docs/plan-wielodostepnosc.md): only the default organization (SUITE_ORGANIZATION) until those apps serve others.
 */
const linked = (cfg: Config, place: Workspace): boolean => place.organization === cfg.organization;

/** What a person in another organization's workspace is told instead of an action towards DI Decision or DI Definition. */
export const NOT_YET = 'This is not set up for your organization yet.';

const notYetModal = (title: string) => ({ type: 'modal', title: { type: 'plain_text', text: title }, close: { type: 'plain_text', text: 'Close' }, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: NOT_YET } }] });

async function command(form: URLSearchParams, cfg: Config, deps: Deps): Promise<Response> {
  const team = form.get('team_id') ?? '';
  const place = placeOf(cfg, deps, team);
  if (!place) return ok({ response_type: 'ephemeral', text: 'This app is not set up for this Slack workspace.' });
  if (!linked(cfg, place)) return ok({ response_type: 'ephemeral', text: NOT_YET });
  const parsed = parseCommand(form.get('text') ?? '');
  if ('help' in parsed) return ok({ response_type: 'ephemeral', text: parsed.help });
  const responseUrl = form.get('response_url') ?? '';
  if (!RESPONSE_URL.test(responseUrl)) return { status: 400 };
  const channel = form.get('channel_id') ?? '';
  const user = form.get('user_id') ?? '';
  const q: ChannelQuestion = {
    id: eventId(team, form.get('trigger_id') ?? `${channel}-${deps.now().getTime()}`),
    platform: 'slack',
    ...(place.source === 'env' && cfg.workspaces[channel] && { workspace: cfg.workspaces[channel] }),
    item: parsed.key,
    text: parsed.text,
    author: { name: (form.get('user_name') || user).slice(0, 80), user },
  };
  deps.defer(
    authorOf(user, q.author.name, deps.suitePerson, place).then(async (author) => {
      const r = await askDefinition({ ...cfg.definition, fetch: deps.fetch }, { ...q, author });
      deps.log(`question on ${q.item} from /di-question: ${outcome(r)}`);
      const sent = await deps.fetch(responseUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ response_type: 'ephemeral', text: replyText(r, q.item) }) });
      if (!sent.ok) deps.log(`reply to Slack failed: HTTP ${sent.status}`);
    }),
  );
  return ok({ response_type: 'ephemeral', text: `Adding your question to ${parsed.key}…` });
}

interface SlackEvent {
  type?: string;
  challenge?: string;
  team_id?: string;
  event?: { type?: string; subtype?: string; bot_id?: string; user?: string; channel?: string; text?: string; ts?: string; thread_ts?: string };
}

/** Slack Events API (signed like every Slack request): the URL check, and messages in the watched channels. */
async function events(req: Request, cfg: Config, deps: Deps): Promise<Response> {
  let e: SlackEvent;
  try {
    e = JSON.parse(req.body);
  } catch {
    return { status: 400 };
  }
  if (e.type === 'url_verification') return ok({ challenge: e.challenge ?? '' });
  if (req.headers['x-slack-retry-num'] || !cfg.suggest || !cfg.pdi || e.type !== 'event_callback') return ok();
  const place = placeOf(cfg, deps, e.team_id);
  if (!place || !linked(cfg, place)) return ok(); // "Report it?" and "Save decision" only where DI Decision is set up
  const m = e.event;
  if (m?.type !== 'message' || m.subtype || m.bot_id || !m.user || !m.text || !m.channel || !m.ts) return ok();
  const reply = !!m.thread_ts && m.thread_ts !== m.ts;
  const organization = place.organization;
  const now = inForce(cfg, deps, organization);
  const on = now.suggestions;
  const looks = (on.problems && looksLikeProblem(m.text)) || (on.decisions && looksLikeDecision(m.text, reply));
  if (!now.watch.includes(m.channel) || !looks) return ok();
  const key = `suggest:${m.channel}:${m.ts}`;
  if (deps.seen?.has(key)) return ok();
  deps.seen?.add(key);
  const { channel, user, text, ts } = m;
  const threadTs = m.thread_ts ?? ts;
  const link = `https://slack.com/app_redirect?team=${encodeURIComponent(e.team_id ?? '')}&channel=${encodeURIComponent(channel)}&message_ts=${encodeURIComponent(ts)}`;
  deps.defer(
    (reply ? threadBefore(deps, place.token, channel, threadTs, ts) : Promise.resolve(undefined)).then(async (thread) => {
      // A short agreement means nothing without its thread: when the thread cannot be read, judge only a full message.
      if (reply && thread === undefined && !looksLikeCandidate(text)) return deps.log('suggestion: a short reply without its thread, not judged');
      const model = await modelNow(cfg, deps, organization);
      if ('off' in model) return deps.log(`suggestion: no model: ${model.off}`);
      const found = await classify(model.ask, text, thread);
      if (!found) return deps.log('suggestion: nothing to suggest, or the model did not answer');
      if (!(found.kind === 'decision' ? on.decisions : on.problems)) return deps.log(`suggestion: ${found.kind} suggestions are off`);
      const ref = found.kind === 'decision' ? { link, decision: { statement: found.statement, why: found.why }, at: { channel, ts } } : { link, candidate: { title: found.title, who: found.who, cannot: found.cannot, impact: found.impact } };
      const sent = await slackApi(deps, place.token, 'chat.postEphemeral', { channel, user, thread_ts: threadTs, text: found.kind === 'decision' ? 'This looks like a decision. Save it to DI Decision?' : 'This looks like a problem. Report it to DI Decision?', blocks: suggestionBlocks(ref) });
      deps.log(sent.ok ? `suggestion (${found.kind}${thread ? ', from the thread' : ''}): shown to the author` : `suggestion: Slack refused it: ${sent.error ?? 'unknown'}`);
    }),
  );
  return ok();
}

/** Pages of `conversations.replies` read for one thread: a longer thread keeps its root and is cut there. */
export const THREAD_PAGES = 5;
const THREAD_PAGE_SIZE = 200;

/**
 * A thread's messages (form-encoded, as `conversations.replies` expects; the bot must be in the channel), page by page,
 * at most THREAD_PAGES pages; with `latest` only those before it. A page that fails after the first keeps what was read.
 */
async function readReplies(deps: Deps, token: string, channel: string, threadTs: string, latest?: string): Promise<{ ok: true; messages: ThreadMessage[] } | { ok: false; error: string }> {
  const messages: ThreadMessage[] = [];
  let cursor = '';
  for (let page = 0; page < THREAD_PAGES; page++) {
    const params = new URLSearchParams({ channel, ts: threadTs, ...(latest && { latest, inclusive: 'false' }), limit: String(THREAD_PAGE_SIZE), ...(cursor && { cursor }) });
    const res = await deps
      .fetch('https://slack.com/api/conversations.replies', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Bearer ${token}` }, body: params.toString() })
      .catch(() => undefined);
    const json = (await res?.json().catch(() => undefined)) as { ok?: boolean; error?: string; messages?: ThreadMessage[]; response_metadata?: { next_cursor?: string } } | undefined;
    if (!json?.ok) return page > 0 ? { ok: true, messages } : { ok: false, error: json?.error ?? 'no answer' };
    messages.push(...(json.messages ?? []));
    cursor = json.response_metadata?.next_cursor ?? '';
    if (!cursor) break;
  }
  return { ok: true, messages };
}

/**
 * The thread's messages before `ts` as model data: its first message (the proposal is often there) and the newest
 * others up to CONTEXT_MESSAGES, however long the thread; undefined when Slack does not give them.
 */
async function threadBefore(deps: Deps, token: string, channel: string, threadTs: string, ts: string): Promise<string | undefined> {
  const read = await readReplies(deps, token, channel, threadTs, ts);
  return read.ok ? contextOf(read.messages, ts) : undefined;
}

/** The root and the newest people's messages before `ts`, at most CONTEXT_MESSAGES and MAX_THREAD_CHARS, oldest first. */
export function contextOf(messages: ThreadMessage[], ts: string): string | undefined {
  return threadText(rootAndNewest(messages, { max: CONTEXT_MESSAGES, before: ts }).kept) || undefined;
}

interface Interaction {
  type?: string;
  callback_id?: string;
  trigger_id?: string;
  response_url?: string;
  team?: { id?: string; domain?: string };
  user?: { id?: string; name?: string; username?: string };
  channel?: { id?: string };
  message?: { text?: string; ts?: string; thread_ts?: string };
  actions?: { action_id?: string; value?: string }[];
  view?: { id?: string; callback_id?: string; private_metadata?: string; state?: { values?: Record<string, Record<string, { value?: string | null }>> } };
}

async function interaction(form: URLSearchParams, cfg: Config, deps: Deps): Promise<Response> {
  let p: Interaction;
  try {
    p = JSON.parse(form.get('payload') ?? '');
  } catch {
    return { status: 400 };
  }
  const place = placeOf(cfg, deps, p.team?.id);
  if (!place) return ok();

  // Message shortcut "Add question to a story": open the modal, prefilled from the message.
  if (p.type === 'message_action' && p.callback_id === ADD_QUESTION_CALLBACK) {
    const text = p.message?.text ?? '';
    const state: ModalState = { channel: p.channel?.id ?? '', ...(messageLink(p.team?.domain, p.channel?.id, p.message?.ts) && { link: messageLink(p.team?.domain, p.channel?.id, p.message?.ts) }) };
    const res = await deps.fetch('https://slack.com/api/views.open', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${place.token}` },
      body: JSON.stringify({ trigger_id: p.trigger_id, view: linked(cfg, place) ? questionModal(state, itemKeyIn(text), text) : notYetModal('Question for a story') }),
    }).catch(() => undefined);
    const answer = (await res?.json().catch(() => undefined)) as { ok?: boolean; error?: string } | undefined;
    if (!answer?.ok) deps.log(`views.open failed: ${answer?.error ?? 'no answer'}`);
    return ok();
  }

  // A button under a private suggestion: open the same window prefilled, or take the suggestion away.
  if (p.type === 'block_actions') {
    const action = p.actions?.find((x) => x.action_id === SUGGEST_REPORT_ACTION || x.action_id === SUGGEST_DECISION_ACTION || x.action_id === SUGGEST_DISMISS_ACTION);
    if (action?.action_id === SUGGEST_DISMISS_ACTION && RESPONSE_URL.test(p.response_url ?? '')) {
      await deps.fetch(p.response_url!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ delete_original: true }) }).catch(() => undefined);
    }
    if (action?.action_id === SUGGEST_REPORT_ACTION || action?.action_id === SUGGEST_DECISION_ACTION) {
      const ref = parseSuggestion(action.value);
      const team = p.team?.id ?? '';
      const view = !ref || !cfg.pdi || !linked(cfg, place) ? undefined : ref.decision && ref.at ? decisionModal({ team, channel: ref.at.channel, ts: ref.at.ts, link: ref.link, draft: ref.decision }) : ref.candidate ? reportModal({ team, link: ref.link }, ref.candidate) : undefined;
      if (view) {
        const answer = await slackApi(deps, place.token, 'views.open', { trigger_id: p.trigger_id, view });
        if (!answer.ok) deps.log(`views.open failed: ${answer.error ?? 'no answer'}`);
        if (answer.ok && RESPONSE_URL.test(p.response_url ?? '')) {
          await deps.fetch(p.response_url!, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ delete_original: true }) }).catch(() => undefined);
        }
      }
    }
    return ok();
  }

  // Message shortcut "Summarize thread": read the thread, answer privately (response_url) with the summary and buttons.
  if (p.type === 'message_action' && p.callback_id === SUMMARIZE_CALLBACK) {
    const responseUrl = p.response_url ?? '';
    if (!RESPONSE_URL.test(responseUrl)) return ok();
    const answer = (extra: Record<string, unknown>) => deps.fetch(responseUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ response_type: 'ephemeral', replace_original: false, ...(p.message?.thread_ts && { thread_ts: p.message.thread_ts }), ...extra }) }).catch(() => undefined);
    if (!cfg.suggest) {
      deps.defer(answer({ text: 'Summaries are not set up for this workspace yet. Ask the person who installed DI Suite.' }));
      return ok();
    }
    const channel = p.channel?.id ?? '';
    const rootTs = p.message?.thread_ts ?? p.message?.ts ?? '';
    const team = p.team?.id ?? '';
    const link = messageLink(p.team?.domain, channel, rootTs) ?? `https://slack.com/app_redirect?team=${encodeURIComponent(team)}&channel=${encodeURIComponent(channel)}&message_ts=${encodeURIComponent(rootTs)}`;
    deps.defer(
      (async () => {
        const model = await modelNow(cfg, deps, place.organization);
        if ('off' in model) {
          deps.log(`summary: no model: ${model.off}`);
          return void (await answer({ text: model.notSetUp ? 'Summaries are not set up for this workspace yet. Ask the person who installed DI Suite.' : "Summaries are off right now: your organization's model cannot be used. Ask the person who looks after DI Suite." }));
        }
        const read = await readReplies(deps, place.token, channel, rootTs);
        if (!read.ok) {
          deps.log(`summary: could not read the thread: ${read.error}`);
          return void (await answer({ text: read.error === 'not_in_channel' || read.error === 'channel_not_found' ? 'I can only read threads in channels I am a member of. Add the app to this channel (`/invite`) and try again.' : 'I could not read this thread.' }));
        }
        const text = summaryText(read.messages);
        if (!text) return void (await answer({ text: 'There is nothing to summarize in this thread yet.' }));
        const s = await summarize(model.ask, text);
        if (!s) {
          deps.log('summary: the model did not answer');
          return void (await answer({ text: 'I could not summarize this thread right now. Try again in a moment.' }));
        }
        // Another organization gets the summary without "Save decision" and "Report it" (decision 3).
        const actions = linked(cfg, place);
        const ref = { link, ...(actions && s.decision && { decision: s.decision, at: { channel, ts: rootTs } }), ...(actions && s.problem && { candidate: s.problem }) };
        deps.log(`summary: shown to the person who asked (${s.decision ? 'decision' : 'no decision'}, ${s.problem ? 'problem' : 'no problem'})`);
        await answer({ text: 'Thread summary', blocks: suggestionBlocks(ref, s.summary) });
      })(),
    );
    return ok();
  }

  // Message shortcut "Save a decision": the person types what was decided; nothing comes from a model.
  if (p.type === 'message_action' && p.callback_id === RECORD_DECISION_CALLBACK) {
    const team = p.team?.id ?? '';
    const channel = p.channel?.id ?? '';
    const ts = p.message?.ts ?? '';
    const link = messageLink(p.team?.domain, channel, ts) ?? `https://slack.com/app_redirect?team=${encodeURIComponent(team)}&channel=${encodeURIComponent(channel)}&message_ts=${encodeURIComponent(ts)}`;
    const view = !linked(cfg, place)
      ? notYetModal('Save a decision')
      : cfg.pdi
      ? decisionModal({ team, channel, ts, link })
      : { type: 'modal', title: { type: 'plain_text', text: 'Save a decision' }, close: { type: 'plain_text', text: 'Close' }, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Saving decisions is not set up for this workspace yet. Ask the person who installed DI Suite.' } }] };
    const answer = await slackApi(deps, place.token, 'views.open', { trigger_id: p.trigger_id, view });
    if (!answer.ok) deps.log(`views.open failed: ${answer.error ?? 'no answer'}`);
    return ok();
  }

  // The decision window sent: DI Decision records it within Slack's time limit; the same window twice is one decision.
  if (p.type === 'view_submission' && p.view?.callback_id === DECISION_MODAL) {
    if (!linked(cfg, place)) return ok({ response_action: 'errors', errors: { statement: NOT_YET } });
    if (!cfg.pdi) return ok({ response_action: 'errors', errors: { statement: 'Saving decisions is not set up for this workspace' } });
    const parsed = parseDecision(p.view.state?.values ?? {});
    if ('errors' in parsed) return ok({ response_action: 'errors', errors: parsed.errors });
    let state: DecisionState | undefined;
    try {
      state = JSON.parse(p.view.private_metadata ?? '{}') as DecisionState;
    } catch {
      /* refused below */
    }
    if (!state?.link || !state.channel || !state.ts) return ok({ response_action: 'errors', errors: { statement: 'The message link is missing — close this window and start again from the message' } });
    state = { ...state, team: state.team || (p.team?.id ?? '') };
    const user = p.user?.id ?? '';
    const author = await authorOf(user, p.user?.name || p.user?.username || user, deps.suitePerson && within(deps.suitePerson, MODAL_SUITE_MS), place);
    const event = decisionEvent({ windowId: p.view.id ?? `${user}-${deps.now().getTime()}`, occurredAt: deps.now(), decision: parsed.decision, state, decidedBy: author.name, ...(author.suite_id && { decidedById: author.suite_id }) });
    const r = await sendDecision({ ...cfg.pdi, fetch: deps.fetch, timeoutMs: cfg.modalTimeoutMs ?? 2500 }, event);
    deps.log(`decision from the window: ${r.ok ? (r.duplicate ? 'already saved' : 'saved') : r.reason === 'rejected' ? 'rejected by DI Decision' : 'DI Decision did not answer'}`);
    if (!r.ok) return ok({ response_action: 'errors', errors: { statement: decisionText(r) } });
    // A new decision is announced once in its thread, with the link to its page; a repeated window posts nothing.
    if (!r.duplicate) {
      const text = threadReply({ decision: r.decision, statement: parsed.decision.statement, user, ...(r.url && { url: r.url }) });
      deps.defer(
        slackApi(deps, place.token, 'chat.postMessage', { channel: state.channel, thread_ts: state.ts, text, unfurl_links: false }).then((a) => {
          if (!a.ok) deps.log(`decision: could not reply in the thread: ${a.error ?? 'no answer'}`);
        }),
      );
    }
    return ok({ response_action: 'update', view: { type: 'modal', title: { type: 'plain_text', text: 'Save a decision' }, close: { type: 'plain_text', text: 'Close' }, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: decisionText(r) } }] } });
  }

  // Message shortcut "Report a problem": a window the person fills in (who, what they cannot do, the effect).
  if (p.type === 'message_action' && p.callback_id === REPORT_PROBLEM_CALLBACK) {
    const team = p.team?.id ?? '';
    const link = messageLink(p.team?.domain, p.channel?.id, p.message?.ts) ?? `https://slack.com/app_redirect?team=${encodeURIComponent(team)}&channel=${encodeURIComponent(p.channel?.id ?? '')}`;
    const view = !linked(cfg, place)
      ? notYetModal('Report a problem')
      : cfg.pdi
      ? reportModal({ team, link })
      : { type: 'modal', title: { type: 'plain_text', text: 'Report a problem' }, close: { type: 'plain_text', text: 'Close' }, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Reporting problems is not set up for this workspace yet. Ask the person who installed DI Suite.' } }] };
    const answer = await slackApi(deps, place.token, 'views.open', { trigger_id: p.trigger_id, view });
    if (!answer.ok) deps.log(`views.open failed: ${answer.error ?? 'no answer'}`);
    return ok();
  }

  // The window sent: DI Decision records it within Slack's time limit; the same window sent twice is one report.
  if (p.type === 'view_submission' && p.view?.callback_id === REPORT_MODAL) {
    if (!linked(cfg, place)) return ok({ response_action: 'errors', errors: { title: NOT_YET } });
    if (!cfg.pdi) return ok({ response_action: 'errors', errors: { title: 'Reporting is not set up for this workspace' } });
    const parsed = parseReport(p.view.state?.values ?? {});
    if ('errors' in parsed) return ok({ response_action: 'errors', errors: parsed.errors });
    let state: ReportState = { team: p.team?.id ?? '', link: '' };
    try {
      state = { ...state, ...JSON.parse(p.view.private_metadata ?? '{}') };
    } catch {
      /* the link is required by the contract: refused below */
    }
    if (!state.link) return ok({ response_action: 'errors', errors: { title: 'The message link is missing — close this window and start again from the message' } });
    const user = p.user?.id ?? '';
    const author = await authorOf(user, p.user?.name || p.user?.username || user, deps.suitePerson && within(deps.suitePerson, MODAL_SUITE_MS), place);
    const event = reportEvent({ windowId: p.view.id ?? `${user}-${deps.now().getTime()}`, occurredAt: deps.now(), report: parsed.report, state, user, ...(author.suite_id && { suiteId: author.suite_id }) });
    const r = await sendReport({ ...cfg.pdi, fetch: deps.fetch, timeoutMs: cfg.modalTimeoutMs ?? 2500 }, event);
    deps.log(`problem report from the shortcut: ${reportOutcome(r)}`);
    // A failure stays in the window: the person presses Report again and the same window id keeps it one report.
    if (!r.ok) return ok({ response_action: 'errors', errors: { title: reportText(r) } });
    return ok({
      response_action: 'update',
      view: { type: 'modal', title: { type: 'plain_text', text: 'Report a problem' }, close: { type: 'plain_text', text: 'Close' }, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: reportText(r) } }] },
    });
  }

  // The modal sent: ask DI Definition within Slack's time limit and show the result in the modal.
  if (p.type === 'view_submission' && p.view?.callback_id === QUESTION_MODAL) {
    if (!linked(cfg, place)) return ok({ response_action: 'errors', errors: { item: NOT_YET } });
    const values = p.view.state?.values ?? {};
    const key = (values.item?.value?.value ?? '').trim().toUpperCase();
    const text = (values.text?.value?.value ?? '').trim();
    if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) return ok({ response_action: 'errors', errors: { item: 'A story key such as PAY-123' } });
    if (!text) return ok({ response_action: 'errors', errors: { text: 'Write the question' } });
    let state: ModalState = { channel: '' };
    try {
      state = JSON.parse(p.view.private_metadata ?? '{}');
    } catch {
      /* no channel: default workspace */
    }
    const user = p.user?.id ?? '';
    const q: ChannelQuestion = {
      id: eventId(p.team?.id ?? '', p.trigger_id ?? `${user}-${deps.now().getTime()}`),
      platform: 'slack',
      ...(place.source === 'env' && cfg.workspaces[state.channel] && { workspace: cfg.workspaces[state.channel] }),
      item: key,
      text,
      ...(state.link && { link: state.link }),
      author: await authorOf(user, p.user?.name || p.user?.username || user, deps.suitePerson && within(deps.suitePerson, MODAL_SUITE_MS), place),
    };
    const r = await askDefinition({ ...cfg.definition, fetch: deps.fetch, timeoutMs: cfg.modalTimeoutMs ?? 2500 }, q);
    deps.log(`question on ${key} from the shortcut: ${outcome(r)}`);
    if (!r.ok && r.reason === 'unknown_item') return ok({ response_action: 'errors', errors: { item: `There is no story ${key} in DI Definition` } });
    return ok({
      response_action: 'update',
      view: { type: 'modal', title: { type: 'plain_text', text: 'Question for a story' }, close: { type: 'plain_text', text: 'Close' }, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: replyText(r, key) } }] },
    });
  }
  return ok();
}

const slackApi = async (deps: Deps, token: string, method: string, body: unknown): Promise<{ ok?: boolean; error?: string; channel?: { id?: string } }> => {
  const res = await deps
    .fetch(`https://slack.com/api/${method}`, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
    .catch(() => undefined);
  return ((await res?.json().catch(() => undefined)) as { ok?: boolean; error?: string; channel?: { id?: string } } | undefined) ?? { ok: false, error: 'no answer' };
};

type Delivery = { ok: true; at: Date | null } | { ok: false; detail: string };

/** A direct message to one Slack user; inside quiet hours Slack holds it until 8:00 of the next working day. */
async function directMessage(cfg: Config, deps: Deps, place: Workspace, user: string, text: string, label: string): Promise<Delivery> {
  const dm = await slackApi(deps, place.token, 'conversations.open', { users: user });
  if (!dm.ok || !dm.channel?.id) {
    deps.log(`${label}: conversations.open failed: ${dm.error ?? 'no channel'}`);
    return { ok: false, detail: 'Slack did not open the direct message' };
  }
  const later = deliverAt(deps.now(), inForce(cfg, deps, place.organization).quiet_hours);
  const sent = later
    ? await slackApi(deps, place.token, 'chat.scheduleMessage', { channel: dm.channel.id, text, post_at: Math.floor(later.getTime() / 1000) })
    : await slackApi(deps, place.token, 'chat.postMessage', { channel: dm.channel.id, text });
  if (!sent.ok) {
    deps.log(`${label}: Slack refused the message: ${sent.error ?? 'unknown'}`);
    return { ok: false, detail: 'Slack did not accept the message' };
  }
  return { ok: true, at: later };
}

/** A signed JSON message from pdi, or the answer refusing it. */
function pdiBody(req: Request, cfg: Config, deps: Deps): { json: unknown } | { refused: Response } {
  if (!cfg.waiting) return { refused: { status: 404 } };
  const problem = pdiSignatureProblem(cfg.waiting.secret, req.headers['x-pdi-timestamp'], req.body, req.headers['x-pdi-signature'], deps.now());
  if (problem) {
    deps.log(`refused a pdi message: ${problem}`);
    return { refused: { status: 401 } };
  }
  try {
    return { json: JSON.parse(req.body) };
  } catch {
    return { refused: { status: 400, body: { detail: 'the body is not JSON' } } };
  }
}

/** The Slack users of the people pdi named in `to` (N1); empty without the suite link or when none is in Slack. */
async function deciders(w: Waiting, cfg: Config, deps: Deps, place: Workspace): Promise<string[]> {
  if (!w.to || !cfg.suite || !deps.slackUserOf) return [];
  const users: string[] = [];
  for (const person of w.to) {
    const user = await deps.slackUserOf(person, place);
    if (user && !users.includes(user)) users.push(user);
  }
  return users;
}

/**
 * The organization a message from DI Decision is for and the Slack workspace it goes through (step 5). An organization
 * with no workspace at all is answered 200 `no_workspace`: it does not use Slack, so DI Decision should not retry. One
 * whose workspace cannot be used now (a token that does not open) is refused with 503, so DI Decision retries.
 */
type PdiPlace = { place: Workspace; key: (id: string) => string } | { refused: Response };
function pdiPlace(cfg: Config, deps: Deps, json: unknown): PdiPlace {
  const org = organizationOfPdi(cfg, json);
  if ('problem' in org) return { refused: { status: 400, body: { detail: org.problem } } };
  const place = workspaceOfOrganization(cfg, deps, org.organization);
  if (place) {
    // Marks of another organization's messages are kept apart: two DI Decisions may give the same id.
    const own = org.organization && org.organization !== cfg.organization ? `${org.organization}:` : '';
    return { place, key: (id) => `${own}${id}` };
  }
  if (org.organization && org.organization !== cfg.organization && !deps.installations?.organizations().includes(org.organization)) {
    deps.log(`a message from DI Decision for ${org.organization}: no Slack workspace is connected for it`);
    return { refused: ok({ delivered: 'no_workspace' }) };
  }
  deps.log('a message from DI Decision: the organization has no usable Slack workspace');
  return { refused: { status: 503, body: { detail: "the organization's Slack workspace is not connected or its token cannot be opened" } } };
}

/** pdi → a direct message to who decides: the people in `to` found in Slack, else the approver (step 17, N1). */
async function waiting(req: Request, cfg: Config, deps: Deps): Promise<Response> {
  const got = pdiBody(req, cfg, deps);
  if ('refused' in got) return got.refused;
  const w = parseWaiting(got.json);
  const where = pdiPlace(cfg, deps, got.json);
  if ('refused' in where) return where.refused;
  const { place, key } = where;
  if (typeof w === 'string') return { status: 400, body: { detail: w } };
  if (deps.seen?.has(key(w.id))) return ok({ delivered: 'duplicate' });
  const named = await deciders(w, cfg, deps, place);
  if (named.length > 0) {
    let at: Date | undefined;
    for (const user of named) {
      if (deps.seen?.has(key(`${w.id}:${user}`))) continue; // a retry after a partial failure reaches only the rest
      const one = await directMessage(cfg, deps, place, user, waitingText(w), `waiting ${w.item}`);
      if (!one.ok) return { status: 502, body: { detail: one.detail } };
      deps.seen?.add(key(`${w.id}:${user}`));
      at = one.at ?? at;
    }
    deps.seen?.add(key(w.id));
    deps.log(`waiting ${w.item} (${w.stage}) to ${named.length} named: ${at ? `scheduled for ${at.toISOString()}` : 'sent'}`);
    return ok({ delivered: at ? 'scheduled' : 'now', to: named.length, ...(at && { at: at.toISOString() }) });
  }
  const approver = await approverUser(cfg, deps, place);
  if (!approver) {
    deps.log(`waiting ${w.item} (${w.stage}): nobody to send it to (no approver set)`);
    return ok({ delivered: 'no_approver' });
  }
  const sent = await directMessage(cfg, deps, place, approver, waitingText(w), `waiting ${w.item}`);
  if (!sent.ok) return { status: 502, body: { detail: sent.detail } };
  deps.seen?.add(key(w.id));
  deps.log(`waiting ${w.item} (${w.stage}): ${sent.at ? `scheduled for ${sent.at.toISOString()}` : 'sent'}`);
  return ok({ delivered: sent.at ? 'scheduled' : 'now', ...(sent.at && { at: sent.at.toISOString() }) });
}

/** "Ask team" in pdi → a direct message to every asked person found in Slack (DI Team T6). */
async function asked(req: Request, cfg: Config, deps: Deps): Promise<Response> {
  if (!cfg.suite || !deps.slackUserOf) return { status: 404 };
  const got = pdiBody(req, cfg, deps);
  if ('refused' in got) return got.refused;
  const a = parseAsked(got.json);
  const where = pdiPlace(cfg, deps, got.json);
  if ('refused' in where) return where.refused;
  const { place, key: mark } = where;
  if (typeof a === 'string') return { status: 400, body: { detail: a } };
  const text = askedText(a, inForce(cfg, deps, place.organization).quiet_hours.time_zone);
  const delivered: { person: string; status: string }[] = [];
  for (const person of a.people) {
    const user = await deps.slackUserOf(person, place);
    if (!user) {
      delivered.push({ person, status: 'not_in_slack' });
      continue;
    }
    const key = mark(`${a.id}:${person}`);
    if (deps.seen?.has(key)) {
      delivered.push({ person, status: 'duplicate' });
      continue;
    }
    const sent = await directMessage(cfg, deps, place, user, text, `asked ${a.item}`);
    if (sent.ok) deps.seen?.add(key);
    delivered.push({ person, status: sent.ok ? (sent.at ? 'scheduled' : 'now') : 'failed' });
  }
  deps.log(`asked ${a.item}: ${delivered.map((d) => d.status).join(', ')}`);
  return ok({ delivered });
}

/** The daily digest for the approver or one person (DI Team T6); an empty one sends nothing. */
async function digest(req: Request, cfg: Config, deps: Deps): Promise<Response> {
  const got = pdiBody(req, cfg, deps);
  if ('refused' in got) return got.refused;
  const d = parseDigest(got.json);
  const where = pdiPlace(cfg, deps, got.json);
  if ('refused' in where) return where.refused;
  const { place, key } = where;
  if (typeof d === 'string') return { status: 400, body: { detail: d } };
  if (digestEmpty(d)) return ok({ delivered: 'empty' });
  if (deps.seen?.has(key(d.id))) return ok({ delivered: 'duplicate' });
  let user: string | null;
  if ('approver' in d.to) user = await approverUser(cfg, deps, place);
  else if (!cfg.suite || !deps.slackUserOf) return { status: 404 };
  else user = await deps.slackUserOf(d.to.person, place);
  if (!user) return ok({ delivered: 'not_in_slack' });
  const sent = await directMessage(cfg, deps, place, user, digestText(d, inForce(cfg, deps, place.organization).quiet_hours.time_zone), `digest ${d.day}`);
  if (!sent.ok) return { status: 502, body: { detail: sent.detail } };
  deps.seen?.add(key(d.id));
  deps.log(`digest ${d.day}: ${sent.at ? `scheduled for ${sent.at.toISOString()}` : 'sent'}`);
  return ok({ delivered: sent.at ? 'scheduled' : 'now', ...(sent.at && { at: sent.at.toISOString() }) });
}

/** "Escalate" in pdi → a direct message to the person who decides now (DI Team T7). */
async function escalated(req: Request, cfg: Config, deps: Deps): Promise<Response> {
  if (!cfg.suite || !deps.slackUserOf) return { status: 404 };
  const got = pdiBody(req, cfg, deps);
  if ('refused' in got) return got.refused;
  const e = parseEscalated(got.json);
  const where = pdiPlace(cfg, deps, got.json);
  if ('refused' in where) return where.refused;
  const { place, key } = where;
  if (typeof e === 'string') return { status: 400, body: { detail: e } };
  if (deps.seen?.has(key(e.id))) return ok({ delivered: 'duplicate' });
  const user = await deps.slackUserOf(e.to, place);
  if (!user) return ok({ delivered: 'not_in_slack' });
  const sent = await directMessage(cfg, deps, place, user, escalatedText(e), `escalated ${e.item}`);
  if (!sent.ok) return { status: 502, body: { detail: sent.detail } };
  deps.seen?.add(key(e.id));
  deps.log(`escalated ${e.item}: ${sent.at ? `scheduled for ${sent.at.toISOString()}` : 'sent'}`);
  return ok({ delivered: sent.at ? 'scheduled' : 'now', ...(sent.at && { at: sent.at.toISOString() }) });
}
