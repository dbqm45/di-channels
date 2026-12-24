import { checkRequest, detectModels, isGatewayModel, judgeAnswer, reasonOfStatus, type GatewayProtocol, type GatewayReason } from './gateway.ts';
import { GatewayFetchError, gatewayFetch } from './gateway-fetch.ts';
import { gatewayAsk, type Ask } from './model.ts';
import { SuiteTokenError, tokenSource, type SuiteLink, type TokenSource } from './suite.ts';

/**
 * The organization's model (AN14, di-contract 0.40.0 `model-connection.schema.json`, decision DS5), as DI Definition
 * reads and uses it.
 *
 * - **Reading.** The organization's admin sets the connection in the suite's Admin Console; DI Identity keeps it
 *   (address, authentication, protocol, chosen models; never a key). DI Channels reads it with its own service token
 *   (the `di-channels` client, role di-identity:model-connection-reader), `GET <DI_IDENTITY_URL>/api/suite/model-connection?organization=<SUITE_ORGANIZATION>`,
 *   kept 5 minutes. 404 = the organization set none: ANTHROPIC_API_KEY works as before (DS2). Never read successfully
 *   (the identity service does not answer): no model at all, so nothing leaves for a model the organization may not want.
 * - **Calling.** With a connection, suggestions and summaries go only to the gateway (`gatewayFetch`), with the fast model
 *   when the organization chose one, else the default; with the suite token of the model client (SUITE_MODEL_CLIENT_ID,
 *   default `di-channels-model`, and SUITE_MODEL_CLIENT_SECRET: no role; never this app's service token, which has roles
 *   in the suite) or with the app's key (DI_CHANNELS_AI_GATEWAY_KEY, never a provider's key).
 * - **One organization per credential** (di-contract 0.44.1, di-identity `docs/plan-model-wielu-firm.md` step 8b, M1 and
 *   M3). The model client's token is asked with `scope=model-gateway-<alias>`, so its audience is that organization's
 *   `di-model-gateway:<alias>` (plus the shared `di-model-gateway` until step 8f): a gateway that received it cannot use
 *   it at another organization's gateway. An organization without that scope gets no token at all (`invalid_scope`).
 *   DI_CHANNELS_AI_GATEWAY_KEY goes only to the gateway of the suite's organization (SUITE_ORGANIZATION); for any other
 *   it is `no_key`, so an organization that names its own server as its gateway never receives the installation key.
 * - **Console routes.** `GET <MODEL_PATH>/models`, `POST <MODEL_PATH>/check` and `GET <MODEL_PATH>/status`, each with
 *   `?organization=<alias>`, signed by the console with SUITE_MODEL_SECRET (the same value as MODEL_SECRET_DI_CHANNELS in
 *   di-identity) over "<timestamp>.<METHOD>.<path with query>.<body>". Without the secret they do not exist.
 */
export const MODEL_PATH = '/api/suite/model-connection';
/** Console requests per minute this process takes (a check is one gateway call). */
export const SUITE_MODEL_PER_MINUTE = 30;
const STAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const BASE_URL = /^(?!.*\/v1$)(https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?|http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?)(\/[A-Za-z0-9._~-]+)*$/;
/** How long a read connection (or "none set") is used before it is read again. */
export const MODEL_CONNECTION_CACHE_MS = 5 * 60_000;
/** After a failed read, the next try waits this long (the last known answer is used meanwhile). */
export const MODEL_CONNECTION_FAILURE_MS = 60_000;
const IDENTITY_TIMEOUT_MS = 5000;
const IDENTITY_MAX_BYTES = 256 * 1024;
/** Limits of the gateway calls: the list, the console's check, and a suggestion or a summary. */
export const GATEWAY_LIMITS = { list: { timeoutMs: 10_000, maxBytes: 2 * 1024 * 1024 }, check: { timeoutMs: 55_000, maxBytes: 256 * 1024 }, answer: { timeoutMs: 60_000, maxBytes: 1024 * 1024 } };

export interface Person {
  name: string;
  id: string;
}
export interface Listing {
  at: string;
  outcome: 'listed' | 'failed';
  reason?: GatewayReason;
  protocol: GatewayProtocol | null;
  models: string[];
  via?: string;
}
export interface Check {
  model: string;
  at: string;
  outcome: 'passed' | 'failed';
  reason?: GatewayReason;
  latency_ms?: number;
  answered_by?: string;
  via?: string;
  by?: Person;
}
export interface ModelConnection {
  organization: string;
  base_url: string;
  auth: 'suite_token' | 'app_key';
  protocol: GatewayProtocol | null;
  default_model: string | null;
  fast_model: string | null;
  listing?: Listing;
  updated_at: string;
}
export interface ModelStatus {
  app: string;
  source: 'suite' | 'env' | 'none';
  ai: 'on' | 'off';
  reason?: GatewayReason;
  key: 'present' | 'missing' | 'not_needed';
  model?: string;
  updated_at?: string;
}

/** The installation's settings for the organization's model (config.ts); present with the suite link and SUITE_ORGANIZATION. */
export interface SuiteModelConfig {
  /** The organization whose model this is. */
  organization: string;
  /** SUITE_ORGANIZATION, the only organization the installation key serves; when unset, `organization` itself. */
  suiteOrganization?: string;
  /** SUITE_MODEL_SECRET: the console's routes exist only with it. */
  secret?: string;
  /** DI_CHANNELS_AI_GATEWAY_KEY: the key for a gateway with `auth: app_key`. */
  gatewayKey?: string;
  /** SUITE_MODEL_CLIENT_ID (default `di-channels-model`) and its secret, for `auth: suite_token`. */
  modelClientId: string;
  modelClientSecret?: string;
  /** DI_CHANNELS_AI_GATEWAY_ALLOW_PRIVATE=1: a gateway may be in a private network (and on http://localhost). */
  allowPrivate: boolean;
}

/** An unavailable answer of a console route: its HTTP status and a message. */
export interface Unavailable {
  unavailable: number;
  message: string;
}

export const stamp = (at: Date) => at.toISOString().replace(/\.\d{3}Z$/, 'Z');
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isProtocol = (v: unknown): v is GatewayProtocol | null => v === null || v === 'openai' || v === 'anthropic';

class ModelConnectionError extends Error {}

/** The connection as DI Identity sends it, checked for the fields DI Channels uses; throws naming the first bad one. */
export function parseConnection(v: unknown, organization: string): ModelConnection {
  const bad = (what: string) => new ModelConnectionError(`the model connection's ${what} breaks the contract`);
  if (!isRecord(v)) throw bad('shape');
  if (v.organization !== organization) throw new ModelConnectionError('the model connection is for another organization');
  if (typeof v.base_url !== 'string' || v.base_url.length > 300 || !BASE_URL.test(v.base_url)) throw bad('base_url');
  if (v.auth !== 'suite_token' && v.auth !== 'app_key') throw bad('auth');
  if (!isProtocol(v.protocol)) throw bad('protocol');
  if (v.default_model !== null && !isGatewayModel(v.default_model)) throw bad('default_model');
  if (v.fast_model !== null && !isGatewayModel(v.fast_model)) throw bad('fast_model');
  if (typeof v.updated_at !== 'string' || !STAMP.test(v.updated_at)) throw bad('updated_at');
  let listing: Listing | undefined;
  if (v.listing !== undefined) {
    const l = v.listing;
    if (!isRecord(l) || (l.outcome !== 'listed' && l.outcome !== 'failed') || !isProtocol(l.protocol) || !Array.isArray(l.models) || !l.models.every(isGatewayModel) || typeof l.at !== 'string') throw bad('listing');
    listing = { at: l.at, outcome: l.outcome, protocol: l.protocol, models: l.models as string[] };
  }
  return { organization, base_url: v.base_url, auth: v.auth, protocol: v.protocol, default_model: v.default_model as string | null, fast_model: v.fast_model as string | null, ...(listing && { listing }), updated_at: v.updated_at };
}

/** What suggestions and summaries use now: the organization's gateway, the installation's own key, or nothing (and why). */
export type ModelChoice = { ask: Ask; model: string } | { off: GatewayReason | 'unknown'; text: string } | { env: true };

export interface SuiteModelOptions {
  /** Requests to the identity service (tokens, connection). */
  fetch: typeof fetch;
  now: () => Date;
  log: (msg: string) => void;
  /** Requests to the gateway; default `gatewayFetch` with the settings' private-network rule. */
  gatewayFetch?: (limits: { timeoutMs: number; maxBytes: number }) => typeof fetch;
}

export class SuiteModel {
  readonly app: string;
  readonly settings: SuiteModelConfig;
  private readonly connectionUrl: string;
  private readonly opts: SuiteModelOptions;
  private readonly makeGatewayFetch: (limits: { timeoutMs: number; maxBytes: number }) => typeof fetch;
  private readonly serviceToken: TokenSource;
  private readonly modelToken?: TokenSource;
  /** The last answer read (`null` = none set) and until when it is used without asking again. */
  private known?: { value: ModelConnection | null; until: number };
  private retryAt = 0;

  constructor(link: SuiteLink, settings: SuiteModelConfig, opts: SuiteModelOptions) {
    this.app = link.clientId;
    this.settings = settings;
    this.opts = opts;
    this.makeGatewayFetch = opts.gatewayFetch ?? ((limits) => gatewayFetch({ allowPrivate: settings.allowPrivate, ...limits }));
    this.connectionUrl = `${link.identityUrl}${MODEL_PATH}?${new URLSearchParams({ organization: settings.organization })}`;
    const call = (url: string, init: RequestInit) => opts.fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS) });
    const now = () => opts.now().getTime();
    this.serviceToken = tokenSource(link, call, now);
    if (settings.modelClientSecret) this.modelToken = tokenSource({ issuer: link.issuer, clientId: settings.modelClientId, clientSecret: settings.modelClientSecret }, call, now, `model-gateway-${settings.organization}`);
  }

  private now(): number {
    return this.opts.now().getTime();
  }

  /**
   * The organization's connection: from the cache, or read again (`fresh`: the console just changed it). `undefined`
   * when it was never read successfully and cannot be read now. A failure keeps the last known answer.
   */
  async connection(fresh = false): Promise<ModelConnection | null | undefined> {
    const t = this.now();
    if (!fresh && this.known && t < this.known.until) return this.known.value;
    if (!fresh && t < this.retryAt) return this.known?.value;
    try {
      const value = await this.read();
      this.known = { value, until: t + MODEL_CONNECTION_CACHE_MS };
      this.retryAt = 0;
      return value;
    } catch (e) {
      this.retryAt = t + MODEL_CONNECTION_FAILURE_MS;
      this.opts.log(`the organization's model: ${e instanceof ModelConnectionError ? e.message : 'the identity service is not reachable'}`);
      return this.known?.value;
    }
  }

  private async read(): Promise<ModelConnection | null> {
    let res = await this.ask();
    if (res.status === 401) {
      this.serviceToken.reset();
      res = await this.ask();
    }
    if (res.status === 404) {
      // di-identity's own 404 carries a JSON error; an empty one is another service at DI_IDENTITY_URL.
      const answer = safeJson(res.text);
      if (!isRecord(answer) || typeof answer.error !== 'string') throw new ModelConnectionError('DI_IDENTITY_URL answered 404 without a di-identity answer');
      return null;
    }
    if (res.status === 403) throw new ModelConnectionError('di-identity refused: the di-channels client needs the role di-identity:model-connection-reader');
    if (res.status !== 200) throw new ModelConnectionError(`the model connection answered HTTP ${res.status}`);
    const value = safeJson(res.text);
    if (value === undefined) throw new ModelConnectionError('the model connection is not JSON');
    return parseConnection(value, this.settings.organization);
  }

  private async ask(): Promise<{ status: number; text: string }> {
    const res = await this.opts.fetch(this.connectionUrl, { redirect: 'manual', signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS), headers: { accept: 'application/json', authorization: `Bearer ${await this.serviceToken()}` } });
    const text = await res.text();
    if (Buffer.byteLength(text) > IDENTITY_MAX_BYTES) throw new ModelConnectionError(`the model connection answered more than ${IDENTITY_MAX_BYTES} bytes`);
    return { status: res.status, text };
  }

  /** Whether the installation key may go to this organization's gateway: only for the suite's organization (M3). */
  private keyServes(): boolean {
    return this.settings.organization === (this.settings.suiteOrganization ?? this.settings.organization);
  }

  /** How the gateway is authenticated, or why it cannot be. */
  private credential(conn: ModelConnection): { get: () => Promise<{ kind: 'key' | 'token'; value: string }> } | { missing: string } {
    if (conn.auth === 'app_key') {
      if (!this.keyServes()) return { missing: `DI_CHANNELS_AI_GATEWAY_KEY serves only the suite's organization ${this.settings.suiteOrganization}` };
      const key = this.settings.gatewayKey;
      return key ? { get: async () => ({ kind: 'key' as const, value: key }) } : { missing: 'DI_CHANNELS_AI_GATEWAY_KEY is not set' };
    }
    const token = this.modelToken;
    return token ? { get: async () => ({ kind: 'token' as const, value: await token() }) } : { missing: `SUITE_MODEL_CLIENT_SECRET (the secret of ${this.settings.modelClientId}) is not set` };
  }

  private headers(cred: { kind: 'key' | 'token'; value: string }): Record<string, string> {
    // A key also goes as x-api-key (the Anthropic API's header); a suite token only as a bearer.
    return { authorization: `Bearer ${cred.value}`, ...(cred.kind === 'key' && { 'x-api-key': cred.value }), 'anthropic-version': '2023-06-01', accept: 'application/json' };
  }

  /** What suggestions and summaries use now. Never throws. */
  async choice(): Promise<ModelChoice> {
    const conn = await this.connection();
    if (conn === undefined) return { off: 'unknown', text: "the suite's identity service cannot be reached to read the organization's model" };
    if (conn === null || !conn.default_model || !conn.protocol) return { env: true };
    const off = this.offReason(conn);
    if (off) return { off: off.reason, text: off.text };
    const cred = this.credential(conn) as { get: () => Promise<{ kind: 'key' | 'token'; value: string }> };
    const model = conn.fast_model ?? conn.default_model;
    const ask = gatewayAsk({
      baseUrl: conn.base_url,
      protocol: conn.protocol,
      model,
      headers: async () => this.headers(await cred.get()),
      fetch: this.makeGatewayFetch(GATEWAY_LIMITS.answer),
      failed: (reason) => this.opts.log(`the organization's model did not answer: ${reason}`),
      reasonOf: (e) => this.reasonOf(e),
    });
    return { ask, model };
  }

  /** Why the organization's model cannot be used by this application, if it cannot (status `ai: off`). */
  private offReason(conn: ModelConnection): { reason: GatewayReason; text: string } | undefined {
    const cred = this.credential(conn);
    if ('missing' in cred) return { reason: 'no_key', text: `the organization's model gateway needs a credential DI Channels does not have (${cred.missing})` };
    const used = conn.fast_model ?? conn.default_model;
    if (conn.listing?.outcome === 'listed' && used && !conn.listing.models.includes(used)) return { reason: 'model_not_listed', text: `the organization's model ${used} is no longer on its gateway's list` };
    return undefined;
  }

  /** The console's "Read the model list": `GET <base>/v1/models` through the gateway. */
  async list(): Promise<Listing | Unavailable> {
    const conn = await this.connection(true);
    if (conn === undefined) return { unavailable: 503, message: "The suite's identity service cannot be reached." };
    if (conn === null) return { unavailable: 409, message: 'The organization has no model connection.' };
    const failed = (reason: GatewayReason): Listing => ({ at: stamp(this.opts.now()), outcome: 'failed', reason, protocol: null, models: [], via: this.app });
    const cred = this.credential(conn);
    if ('missing' in cred) return failed('no_key');
    try {
      const res = await this.makeGatewayFetch(GATEWAY_LIMITS.list)(`${conn.base_url}/v1/models`, { headers: this.headers(await cred.get()) });
      if (!res.ok) return failed(reasonOfStatus(res.status, false));
      let value: unknown;
      try {
        value = await res.json();
      } catch {
        return failed('unknown_protocol');
      }
      const detected = detectModels(value);
      if (!detected) return failed('unknown_protocol');
      return { at: stamp(this.opts.now()), outcome: 'listed', protocol: detected.protocol, models: detected.models, via: this.app };
    } catch (e) {
      return failed(this.reasonOf(e));
    }
  }

  /** The console's "Check the model": one short request whose answer must follow a JSON schema; nothing is kept. */
  async check(model: string, by: Person): Promise<Check | Unavailable> {
    const conn = await this.connection(true);
    if (conn === undefined) return { unavailable: 503, message: "The suite's identity service cannot be reached." };
    if (conn === null) return { unavailable: 409, message: 'The organization has no model connection.' };
    if (!conn.protocol) return { unavailable: 409, message: 'The model list has not been read yet, so the protocol is not known.' };
    const started = this.now();
    const done = (fields: Omit<Check, 'model' | 'at' | 'via' | 'by' | 'latency_ms'>, timed = true): Check => ({
      model,
      at: stamp(new Date(started)),
      ...fields,
      ...(timed && { latency_ms: Math.min(600_000, Math.max(0, Math.round(this.now() - started))) }),
      via: this.app,
      by,
    });
    const cred = this.credential(conn);
    if ('missing' in cred) return done({ outcome: 'failed', reason: 'no_key' }, false);
    try {
      const req = checkRequest(conn.protocol, model);
      const res = await this.makeGatewayFetch(GATEWAY_LIMITS.check)(`${conn.base_url}${req.path}`, { method: 'POST', headers: { ...this.headers(await cred.get()), 'content-type': 'application/json' }, body: JSON.stringify(req.body) });
      if (!res.ok) return done({ outcome: 'failed', reason: reasonOfStatus(res.status, true) });
      let value: unknown;
      try {
        value = await res.json();
      } catch {
        return done({ outcome: 'failed', reason: 'invalid_answer' });
      }
      return done(judgeAnswer(conn.protocol, model, value));
    } catch (e) {
      return done({ outcome: 'failed', reason: this.reasonOf(e) });
    }
  }

  /** The application's AI state for the console; `ownModel` = the model ANTHROPIC_API_KEY gives, if it is set. */
  async status(ownModel: string | undefined): Promise<ModelStatus | Unavailable> {
    const conn = await this.connection(true);
    if (conn === undefined) return { unavailable: 503, message: "The suite's identity service cannot be reached." };
    const keyOf = (c: ModelConnection | null): ModelStatus['key'] => (c?.auth === 'suite_token' ? 'not_needed' : this.settings.gatewayKey && this.keyServes() ? 'present' : c ? 'missing' : 'not_needed');
    if (conn === null || !conn.default_model || !conn.protocol) {
      const own = ownModel !== undefined ? { source: 'env' as const, ai: 'on' as const, ...(isGatewayModel(ownModel) && { model: ownModel }) } : { source: 'none' as const, ai: 'off' as const };
      return { app: this.app, ...own, key: keyOf(conn), ...(conn && { updated_at: conn.updated_at }) };
    }
    const off = this.offReason(conn);
    return { app: this.app, source: 'suite', ai: off ? 'off' : 'on', ...(off && { reason: off.reason }), key: keyOf(conn), model: conn.fast_model ?? conn.default_model, updated_at: conn.updated_at };
  }

  private reasonOf(e: unknown): GatewayReason {
    if (e instanceof GatewayFetchError) return e.reason;
    if ((e as Error)?.name === 'TimeoutError') return 'timeout';
    // The model client's token could not be had from the identity service: not the gateway's doing.
    if (e instanceof SuiteTokenError) return 'other';
    return 'unreachable';
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export const isPerson = (v: unknown): v is Person =>
  isRecord(v) && Object.keys(v).sort().join() === 'id,name' && typeof v.name === 'string' && v.name.length >= 1 && v.name.length <= 120 && typeof v.id === 'string' && v.id.length >= 1 && v.id.length <= 255;

/**
 * The model of each organization the installation serves (organizations.ts): one `SuiteModel` per organization, made
 * when first needed, so one organization's connection, cache, gateway and model client token are never another's.
 * The model client is the same for all of them, but each asks for a token of its own organization; the installation
 * key (DI_CHANNELS_AI_GATEWAY_KEY) serves only the suite's organization (`settings.organization`).
 */
export class SuiteModels {
  private readonly link: SuiteLink;
  private readonly settings: SuiteModelConfig;
  private readonly opts: SuiteModelOptions;
  private readonly made = new Map<string, SuiteModel>();
  private recent: number[] = [];

  /** `settings.organization` is the default organization; any other gets the same settings under its own alias. */
  constructor(link: SuiteLink, settings: SuiteModelConfig, opts: SuiteModelOptions) {
    this.link = link;
    this.settings = settings;
    this.opts = opts;
  }

  /** The model of one organization (an alias the caller checked against the organizations served). */
  of(organization: string): SuiteModel {
    let model = this.made.get(organization);
    if (!model) {
      model = new SuiteModel(this.link, { ...this.settings, organization, suiteOrganization: this.settings.organization }, this.opts);
      this.made.set(organization, model);
    }
    return model;
  }

  /** Whether the console may ask now: SUITE_MODEL_PER_MINUTE requests a minute in this process, all organizations. */
  admit(): boolean {
    const t = this.opts.now().getTime();
    this.recent = this.recent.filter((at) => t - at < 60_000);
    if (this.recent.length >= SUITE_MODEL_PER_MINUTE) return false;
    this.recent.push(t);
    return true;
  }
}
