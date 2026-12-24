import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { handle, type Config, type Deps, type Request } from '../src/app.ts';
import { configFrom } from '../src/config.ts';
import { diSignature } from '../src/definition.ts';
import { GatewayFetchError, gatewayFetch, isPrivateAddress } from '../src/gateway-fetch.ts';
import { slackSignature } from '../src/slack.ts';
import { MODEL_CONNECTION_FAILURE_MS, MODEL_PATH, SUITE_MODEL_PER_MINUTE, SuiteModel, SuiteModels, parseConnection, type SuiteModelConfig } from '../src/suite-model.ts';
import { defViolations } from './schema.ts';

// AN14 for DI Channels (di-contract 0.40.0 `model-connection`, decision DS5): DI Channels reads the organization's model
// connection from DI Identity, sends suggestions and summaries to the organization's gateway, and answers the suite
// console's signed list, check and status requests. Every gateway and identity service here is a fake: nothing reaches
// a real model.

const schema = JSON.parse(readFileSync(new URL('../contract/model-connection.schema.json', import.meta.url), 'utf8'));
const example = JSON.parse(readFileSync(new URL('../contract/examples/model-connection.json', import.meta.url), 'utf8'));
const conforms = (def: string, value: unknown) => assert.deepEqual(defViolations(schema, def, value), [], JSON.stringify(value));

const SECRET = 'dummy-suite-model-secret-0123456789abcdef';
const ISSUER = 'https://id.example.com/realms/suite';
const IDENTITY = 'https://id.example.com';
const NOW = new Date('2026-12-18T10:00:00Z');
const OLA = { name: 'Ola Nowak', id: '4f1c2a7e-0b1d-4c8e-9a51-2d3e4f5a6b7c' };
const suite = { issuer: ISSUER, clientId: 'di-channels', clientSecret: 'dummy-suite-secret', identityUrl: IDENTITY };
const json = (v: unknown) => JSON.stringify(v);

// ------------------------------------------------------------------ a fake gateway on 127.0.0.1
interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}
let gateway: Server;
let base = '';
let seen: Seen[] = [];
let answer: (s: Seen) => { status?: number; headers?: Record<string, string>; body?: string | Buffer; hang?: boolean } = () => ({ status: 404 });
before(async () => {
  gateway = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const s = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString() };
      seen.push(s);
      const a = answer(s);
      if (a.hang) return;
      res.writeHead(a.status ?? 200, { 'content-type': 'application/json', ...a.headers });
      res.end(a.body ?? '');
    });
  });
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
  const addr = gateway.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});
after(async () => {
  gateway.closeAllConnections();
  await new Promise((r) => gateway.close(r));
});

const anthropicList = { data: [{ type: 'model', id: 'delivery-default' }, { type: 'model', id: 'delivery-fast' }], has_more: false, first_id: 'delivery-default', last_id: 'delivery-fast' };
const openaiList = { object: 'list', data: [{ id: 'gpt-team', object: 'model' }, { id: 'gpt-team-mini', object: 'model' }] };
const anthropicMessage = (text: string, model: string) => ({ id: 'msg_1', type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });
const openaiMessage = (content: string, model: string) => ({ id: 'c1', object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
const PROBLEM = { kind: 'problem', title: 'Checkout fails with an expiring card', who: 'Customers', cannot: 'Finish the order', impact: 'Lost orders' };
const SUMMARY = { summary: 'The team discussed the checkout failure.', decision: null, problem: null };
/** A gateway that lists, checks and answers suggestions and summaries in the given protocol. */
const workingGateway = (protocol: 'anthropic' | 'openai', answeredBy?: string) => (s: Seen) => {
  if (s.method === 'GET' && s.url === '/v1/models') return { body: json(protocol === 'anthropic' ? anthropicList : openaiList) };
  const body = JSON.parse(s.body || '{}') as { model: string; system?: string; messages: { role: string; content: string }[] };
  const user = body.messages.find((m) => m.role === 'user')?.content ?? '';
  const text = user.startsWith('This is a connection check') ? json({ ok: true, word: 'suite' }) : user.startsWith('<thread>') && !user.includes('<message>') ? json(SUMMARY) : json(PROBLEM);
  if (protocol === 'anthropic' && s.method === 'POST' && s.url === '/v1/messages') return { body: json(anthropicMessage(text, answeredBy ?? body.model)) };
  if (protocol === 'openai' && s.method === 'POST' && s.url === '/v1/chat/completions') return { body: json(openaiMessage(text, answeredBy ?? body.model)) };
  return { status: 404 };
};

// ------------------------------------------------------------------ a fake identity service and Slack (fetch)
let connection: Record<string, unknown> | null;
let identityDown = false;
let tokenRequests: string[] = [];
/** The `scope` of each model client token request (`-` when none). */
let tokenScopes: string[] = [];
/** Connections of organizations other than acme, by alias (step 8b); an alias missing here is unknown to the fake. */
let others: Record<string, Record<string, unknown>> = {};
let connectionReads = 0;
let outside: string[] = [];
const connectionOf = (patch: Record<string, unknown> = {}) => ({
  organization: 'acme',
  base_url: base,
  auth: 'suite_token',
  protocol: 'anthropic',
  default_model: 'delivery-default',
  fast_model: 'delivery-fast',
  listing: { at: '2026-12-18T09:12:00Z', outcome: 'listed', protocol: 'anthropic', models: ['delivery-default', 'delivery-fast'], via: 'di-definition' },
  updated_at: '2026-12-18T09:13:00Z',
  updated_by: OLA,
  ...patch,
});
const fakeFetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  const reply = (status: number, v?: unknown) => new Response(v === undefined ? '' : json(v), { status, headers: { 'content-type': 'application/json' } });
  if (url === `${ISSUER}/protocol/openid-connect/token`) {
    if (identityDown) throw new TypeError('fetch failed');
    const form = new URLSearchParams(String(init?.body));
    const client = form.get('client_id') ?? '';
    tokenRequests.push(client);
    const known: Record<string, string> = { 'di-channels': 'dummy-suite-secret', 'di-channels-model': 'dummy-model-client-secret' };
    if (form.get('grant_type') !== 'client_credentials' || known[client] !== form.get('client_secret')) return reply(401, { error: 'invalid_client' });
    const scope = form.get('scope');
    if (client === 'di-channels-model') tokenScopes.push(scope ?? '-');
    if (scope === null) return reply(200, { access_token: `dummy-token-of-${client}`, expires_in: 300 });
    // Like Keycloak after `configure` (di-identity step 8a): only the organizations it knows have a gateway scope.
    const org = /^model-gateway-([a-z0-9-]+)$/.exec(scope)?.[1];
    if (client !== 'di-channels-model' || !org || !['acme', 'globex'].includes(org)) return reply(400, { error: 'invalid_scope' });
    return reply(200, { access_token: `dummy-token-of-${client}-for-${org}`, expires_in: 300 });
  }
  const other = /^https:\/\/id\.example\.com\/api\/suite\/model-connection\?organization=([a-z0-9-]+)$/.exec(url)?.[1];
  if (other && other !== 'acme' && others[other]) return reply(200, others[other]);
  if (url === `${IDENTITY}${MODEL_PATH}?organization=acme`) {
    if (identityDown) throw new TypeError('fetch failed');
    connectionReads++;
    // Only DI Channels' own service token reads the connection; the model client has no role for it.
    if ((init?.headers as Record<string, string>).authorization !== 'Bearer dummy-token-of-di-channels') return reply(403, { error: 'forbidden' });
    return connection ? reply(200, connection) : reply(404, { error: 'the organization has no model connection' });
  }
  outside.push(url);
  if (url.startsWith('https://api.anthropic.com/')) return reply(200, { content: [{ type: 'text', text: json(PROBLEM) }] });
  if (url === 'https://slack.com/api/conversations.replies') return reply(200, { ok: true, messages: [{ user: 'U1', text: 'The checkout fails for everyone', ts: '1700000000.000100' }] });
  return reply(200, { ok: true });
}) as typeof fetch;

const settingsOf = (patch: Partial<SuiteModelConfig> = {}): SuiteModelConfig => ({ organization: 'acme', secret: SECRET, modelClientId: 'di-channels-model', modelClientSecret: 'dummy-model-client-secret', allowPrivate: true, ...patch });
let clock = NOW.getTime();
const logs: string[] = [];
const modelOf = (patch: Partial<SuiteModelConfig> = {}) => new SuiteModel(suite, settingsOf(patch), { fetch: fakeFetch, now: () => new Date(clock), log: (m) => void logs.push(m) });

beforeEach(() => {
  seen = [];
  tokenRequests = [];
  tokenScopes = [];
  others = {};
  connectionReads = 0;
  outside = [];
  logs.length = 0;
  identityDown = false;
  clock = NOW.getTime();
  connection = connectionOf();
  answer = workingGateway('anthropic');
});

describe('gatewayFetch: the only way to the organization gateway', () => {
  const quick = (opts: Partial<Parameters<typeof gatewayFetch>[0]> = {}) => gatewayFetch({ allowPrivate: false, timeoutMs: 2000, maxBytes: 64 * 1024, ...opts });
  const reason = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e instanceof GatewayFetchError ? e.reason : `not a GatewayFetchError: ${String(e)}`;
    }
    return 'no error';
  };

  it('GF-01: https only; http only to a loopback name when private networks are allowed; no credentials in the address', async () => {
    assert.equal(await reason(quick()('http://llm.acme.example.com/v1/models')), 'not_https');
    assert.equal(await reason(quick()(`${base}/v1/models`)), 'not_https');
    assert.equal(await reason(quick({ allowPrivate: true })('http://llm.acme.example.com/v1/models')), 'not_https');
    assert.equal(await reason(quick({ resolve: async () => [{ address: '93.184.216.34', family: 4 }] })('https://user:pass@llm.acme.example.com/v1/models')), 'other');
    answer = () => ({ body: json(openaiList) });
    const res = await quick({ allowPrivate: true })(`${base}/v1/models`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), openaiList);
  });

  it('GF-02: every address a name resolves to must be public, IPv4-mapped ones too, unless private networks are allowed', async () => {
    for (const address of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.20.0.5', '192.168.1.10', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', 'not-an-ip']) assert.equal(isPrivateAddress(address), true, address);
    for (const address of ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946', '::ffff:93.184.216.34']) assert.equal(isPrivateAddress(address), false, address);
    const resolve = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.7', family: 4 },
    ];
    assert.equal(await reason(quick({ resolve })('https://llm.acme.example.com/v1/models')), 'private_address');
    assert.equal(await reason(quick()('https://[::ffff:a00:1]/v1/models')), 'private_address');
    assert.equal(await reason(quick({ resolve: async () => [] })('https://llm.acme.example.com/v1/models')), 'unreachable');
    assert.equal(await reason(quick({ resolve: async () => Promise.reject(new Error('ENOTFOUND')) })('https://llm.acme.example.com/v1/models')), 'unreachable');
  });

  it('GF-03: the connection goes to the checked address, resolved once', async () => {
    answer = () => ({ body: json(openaiList) });
    let lookups = 0;
    const port = new URL(base).port;
    const res = await quick({ allowPrivate: true, resolve: async () => (lookups++, [{ address: '127.0.0.1', family: 4 }]) })(`http://localhost:${port}/v1/models`);
    assert.equal(res.status, 200);
    assert.equal(lookups, 1);
    assert.equal(seen[0]!.headers.host, `localhost:${port}`);
  });

  it('GF-04: a redirect is an answer, never followed; the size limit holds, compressed answers included', async () => {
    answer = () => ({ status: 302, headers: { location: 'http://127.0.0.1:1/elsewhere' } });
    assert.equal((await quick({ allowPrivate: true })(`${base}/v1/models`)).status, 302);
    assert.equal(seen.length, 1);
    answer = () => ({ body: 'x'.repeat(5000) });
    assert.equal(await reason(quick({ allowPrivate: true, maxBytes: 1000 })(`${base}/v1/models`)), 'other');
    answer = () => ({ headers: { 'content-encoding': 'gzip' }, body: gzipSync(Buffer.from('y'.repeat(50_000))) });
    assert.equal(await reason(quick({ allowPrivate: true, maxBytes: 10_000 })(`${base}/v1/models`)), 'other');
    answer = () => ({ headers: { 'content-encoding': 'gzip' }, body: gzipSync(Buffer.from(json(openaiList))) });
    assert.deepEqual(await (await quick({ allowPrivate: true })(`${base}/v1/models`)).json(), openaiList);
    assert.equal(seen.at(-1)!.headers['accept-encoding'], 'identity');
  });

  it('GF-05: no answer in time is a timeout', async () => {
    answer = () => ({ hang: true });
    assert.equal(await reason(quick({ allowPrivate: true, timeoutMs: 150 })(`${base}/v1/models`)), 'timeout');
  });
});

const PROMPT = { system: 'Answer with JSON.', user: '<message>\nThe checkout fails\n</message>', maxTokens: 500, timeoutMs: 10_000 };

describe('SuiteModel: the organization model', () => {
  it('SM-01: no connection set (404) leaves the installation settings; its status says where the AI comes from', async () => {
    connection = null;
    const m = modelOf();
    assert.deepEqual(await m.choice(), { env: true });
    for (const [own, want] of [
      ['claude-haiku-5-5', { app: 'di-channels', source: 'env', ai: 'on', model: 'claude-haiku-5-5', key: 'not_needed' }],
      [undefined, { app: 'di-channels', source: 'none', ai: 'off', key: 'not_needed' }],
    ] as const) {
      const status = await m.status(own);
      assert.deepEqual(status, want);
      conforms('status', status);
    }
    assert.equal(seen.length, 0, 'no gateway call');
  });

  it("SM-02: suite_token: the gateway gets only the model client's token, the fast model, and the prompt in its protocol", async () => {
    const m = modelOf();
    const choice = await m.choice();
    assert.ok('ask' in choice);
    assert.equal(choice.model, 'delivery-fast');
    assert.equal(await choice.ask(PROMPT), json(PROBLEM));
    const call = seen.at(-1)!;
    assert.equal(call.url, '/v1/messages');
    assert.equal(call.headers.authorization, 'Bearer dummy-token-of-di-channels-model-for-acme', "the token is for the organization's own gateway");
    assert.deepEqual(tokenScopes, ['model-gateway-acme']);
    assert.equal(call.headers['x-api-key'], undefined, 'a suite token goes only as a bearer');
    assert.deepEqual(JSON.parse(call.body), { model: 'delivery-fast', max_tokens: 500, system: 'Answer with JSON.', messages: [{ role: 'user', content: PROMPT.user }] });
    assert.deepEqual(tokenRequests.sort(), ['di-channels', 'di-channels-model']);
    assert.deepEqual(outside, [], 'never the provider API');

    connection = connectionOf({ fast_model: null });
    const plain = await modelOf().choice();
    assert.ok('ask' in plain && plain.model === 'delivery-default');
  });

  it('SM-03: app_key with an OpenAI-shaped gateway: list, check and an answer, each in the contract', async () => {
    answer = workingGateway('openai');
    connection = connectionOf({ auth: 'app_key', protocol: 'openai', default_model: 'gpt-team', fast_model: 'gpt-team-mini', listing: { at: '2026-12-18T09:12:00Z', outcome: 'listed', protocol: 'openai', models: ['gpt-team', 'gpt-team-mini'] } });
    const m = modelOf({ gatewayKey: 'dummy-gateway-key', modelClientSecret: undefined });
    const listing = await m.list();
    assert.deepEqual(listing, { at: '2026-12-18T10:00:00Z', outcome: 'listed', protocol: 'openai', models: ['gpt-team', 'gpt-team-mini'], via: 'di-channels' });
    conforms('listing', listing);
    assert.equal(seen[0]!.headers.authorization, 'Bearer dummy-gateway-key');
    assert.equal(seen[0]!.headers['x-api-key'], 'dummy-gateway-key');
    const check = await m.check('gpt-team', OLA);
    assert.equal((check as { outcome: string }).outcome, 'passed');
    conforms('check', check);
    const choice = await m.choice();
    assert.ok('ask' in choice);
    assert.equal(await choice.ask(PROMPT), json(PROBLEM));
    const call = seen.at(-1)!;
    assert.equal(call.url, '/v1/chat/completions');
    assert.deepEqual(JSON.parse(call.body).messages, [
      { role: 'system', content: 'Answer with JSON.' },
      { role: 'user', content: PROMPT.user },
    ]);
    const status = await m.status('claude-haiku-5-5');
    assert.deepEqual(status, { app: 'di-channels', source: 'suite', ai: 'on', key: 'present', model: 'gpt-team-mini', updated_at: '2026-12-18T09:13:00Z' });
    conforms('status', status);
  });

  it('SM-04: the gateway failing is a fixed reason, never its text; an answer that fails is null', async () => {
    const m = modelOf();
    for (const [status, reason] of [
      [401, 'unauthorized'],
      [403, 'forbidden'],
      [404, 'not_found'],
      [429, 'rate_limited'],
      [500, 'other'],
    ] as const) {
      answer = () => ({ status, body: json({ error: 'secret details of the gateway' }) });
      const listing = await m.list();
      assert.deepEqual(listing, { at: '2026-12-18T10:00:00Z', outcome: 'failed', reason, protocol: null, models: [], via: 'di-channels' });
      conforms('listing', listing);
    }
    answer = () => ({ status: 400 });
    const check = await m.check('delivery-default', OLA);
    assert.equal((check as { reason: string }).reason, 'no_structured_output');
    conforms('check', check);
    answer = () => ({ body: json({ ...anthropicMessage('', 'delivery-fast'), stop_reason: 'refusal' }) });
    const choice = await m.choice();
    assert.ok('ask' in choice);
    assert.equal(await choice.ask(PROMPT), null);
    answer = () => ({ status: 500, body: 'secret details of the gateway' });
    assert.equal(await choice.ask(PROMPT), null);
    assert.ok(logs.some((l) => l.includes('refused')) && logs.some((l) => l.endsWith(': other')));
    assert.ok(logs.every((l) => !l.includes('secret details') && !l.includes('checkout')), 'the log holds neither the gateway text nor the prompt');
  });

  it("SM-05: AI is off with a reason when DI Channels lacks the credential or the model left the gateway's list", async () => {
    const noSecret = await modelOf({ modelClientSecret: undefined }).choice();
    assert.deepEqual(noSecret, { off: 'no_key', text: "the organization's model gateway needs a credential DI Channels does not have (SUITE_MODEL_CLIENT_SECRET (the secret of di-channels-model) is not set)" });
    const keyStatus = await modelOf({ modelClientSecret: undefined }).status(undefined);
    assert.deepEqual(keyStatus, { app: 'di-channels', source: 'suite', ai: 'off', reason: 'no_key', key: 'not_needed', model: 'delivery-fast', updated_at: '2026-12-18T09:13:00Z' });
    conforms('status', keyStatus);
    connection = connectionOf({ auth: 'app_key' });
    const noKey = await modelOf().status(undefined);
    assert.equal((noKey as { key: string }).key, 'missing');
    conforms('status', noKey);
    connection = connectionOf({ listing: { at: '2026-12-18T09:12:00Z', outcome: 'listed', protocol: 'anthropic', models: ['delivery-default'] } });
    const gone = await modelOf().choice();
    assert.ok('off' in gone && gone.off === 'model_not_listed');
    const listing = await modelOf({ modelClientSecret: undefined }).list();
    assert.equal((listing as { reason: string }).reason, 'no_key');
    assert.equal(seen.length, 0, 'nothing reaches the gateway without a credential');
  });

  it('SM-06: the connection is kept 5 minutes; a failed read keeps the last one; never read = no AI at all', async () => {
    const m = modelOf();
    await m.choice();
    await m.choice();
    assert.equal(connectionReads, 1);
    clock += 5 * 60_000 + 1;
    identityDown = true;
    assert.ok('ask' in (await m.choice()), 'the last known connection is used');
    clock += MODEL_CONNECTION_FAILURE_MS / 2;
    await m.choice();
    identityDown = false;
    clock += MODEL_CONNECTION_FAILURE_MS;
    await m.choice();
    assert.equal(connectionReads, 2, 'one retry after the pause');
    identityDown = true;
    const never = await modelOf().choice();
    assert.deepEqual(never, { off: 'unknown', text: "the suite's identity service cannot be reached to read the organization's model" });
    assert.equal((await modelOf().status(undefined) as { unavailable: number }).unavailable, 503);
  });

  it('SM-07: the connection is checked before use; the contract example passes', () => {
    assert.equal(parseConnection(example, example.organization).base_url, example.base_url);
    assert.throws(() => parseConnection({ ...connectionOf(), organization: 'other' }, 'acme'), /another organization/);
    assert.throws(() => parseConnection({ ...connectionOf(), base_url: 'https://llm.example.com/v1' }, 'acme'), /base_url/);
    assert.throws(() => parseConnection({ ...connectionOf(), base_url: 'http://llm.example.com' }, 'acme'), /base_url/);
    assert.throws(() => parseConnection({ ...connectionOf(), default_model: 'has space' }, 'acme'), /default_model/);
  });
});

// ------------------------------------------------------------------ the console routes and the app
const SLACK = 'slack-signing-test';
const TS = String(NOW.getTime() / 1000);
const cfg: Config = {
  organization: 'acme',
  slackSigningSecret: SLACK,
  slackBotToken: 'xoxb-test',
  definition: { url: 'https://definition.example.com', secret: 'di' },
  workspaces: {},
  pdi: { url: 'https://pdi.example.com', secret: 'p' },
  suite,
  model: settingsOf(),
  suggest: { watch: ['C0WATCH'], classifier: { apiKey: 'sk-test', model: 'claude-haiku-5-5' } },
};
function world(c: Config = cfg) {
  const work: Promise<unknown>[] = [];
  const out: string[] = [];
  const deps: Deps = { fetch: fakeFetch, now: () => new Date(clock), defer: (w) => void work.push(w), log: (m) => void out.push(m), seen: new Set(), ...(c.model && c.suite && { suiteModels: new SuiteModels(c.suite, c.model, { fetch: fakeFetch, now: () => new Date(clock), log: (m) => void out.push(m) }) }) };
  return { deps, logs: out, settle: () => Promise.all(work) };
}
const consoleReq = (method: string, route: string, body = '', query = 'organization=acme', sign = SECRET): Request => ({
  method,
  path: `${MODEL_PATH}/${route}`,
  query,
  headers: { 'x-di-timestamp': TS, 'x-di-signature': diSignature(sign, TS, `${method}.${MODEL_PATH}/${route}?${query}.${body}`) },
  body,
});
const checkBody = json({ model: 'delivery-default', by: OLA });

describe('the console routes (GET models, POST check, GET status)', () => {
  it('RT-01: without SUITE_MODEL_SECRET (or without the suite) the routes do not exist', async () => {
    const { secret: _s, ...noSecret } = settingsOf();
    for (const c of [{ ...cfg, model: noSecret }, { ...cfg, model: undefined }]) assert.equal((await handle(consoleReq('GET', 'status'), c, world(c).deps)).status, 404);
    assert.equal((await handle(consoleReq('GET', 'nothing'), cfg, world().deps)).status, 404);
    assert.equal((await handle(consoleReq('GET', 'check'), cfg, world().deps)).status, 404, 'a check is a POST');
  });

  it('RT-02: signed by the console over method, path with query and body; anything else is a 401 before any work', async () => {
    const w = world();
    assert.equal((await handle(consoleReq('GET', 'status', '', 'organization=acme', 'another-secret-0123456789abcdef-xyz'), cfg, w.deps)).status, 401);
    const tampered = { ...consoleReq('POST', 'check', checkBody), body: json({ model: 'other', by: OLA }) };
    assert.equal((await handle(tampered, cfg, w.deps)).status, 401);
    assert.equal((await handle({ ...consoleReq('GET', 'status'), headers: {} }, cfg, w.deps)).status, 401);
    assert.equal(connectionReads, 0);
    assert.ok(w.logs.every((l) => !l.includes(SECRET)));
  });

  it('RT-03: only the installation organization; the check body is exactly { model, by }; answers in the contract, not cached', async () => {
    const w = world();
    assert.equal((await handle(consoleReq('GET', 'status', '', 'organization=other'), cfg, w.deps)).status, 404);
    assert.equal((await handle(consoleReq('GET', 'status', '', 'organization=Bad!'), cfg, w.deps)).status, 400);
    for (const body of ['not json', json({ model: 'delivery-default' }), json({ model: 'delivery-default', by: OLA, extra: 1 }), json({ model: 'has space', by: OLA }), json({ model: 'x', by: { name: 'Ola', id: 'x', email: 'ola@example.com' } })])
      assert.equal((await handle(consoleReq('POST', 'check', body), cfg, w.deps)).status, 400, body);
    const models = await handle(consoleReq('GET', 'models'), cfg, w.deps);
    assert.equal(models.status, 200);
    assert.equal(models.headers?.['cache-control'], 'no-store');
    conforms('listing', models.body);
    const check = await handle(consoleReq('POST', 'check', checkBody), cfg, w.deps);
    assert.equal((check.body as { outcome: string }).outcome, 'passed');
    assert.deepEqual((check.body as { by: unknown }).by, OLA);
    conforms('check', check.body);
    const status = await handle(consoleReq('GET', 'status'), cfg, w.deps);
    conforms('status', status.body);
    assert.equal((status.body as { source: string }).source, 'suite');
  });

  it('RT-04: identity unreachable is a 503; no connection set is a 409 for the list; too many requests are a 429', async () => {
    identityDown = true;
    const down = await handle(consoleReq('GET', 'models'), cfg, world().deps);
    assert.equal(down.status, 503);
    assert.equal(down.headers?.['retry-after'], '60');
    identityDown = false;
    connection = null;
    assert.equal((await handle(consoleReq('GET', 'models'), cfg, world().deps)).status, 409);
    const w = world();
    for (let i = 0; i < SUITE_MODEL_PER_MINUTE; i++) await handle(consoleReq('GET', 'status'), cfg, w.deps);
    assert.equal((await handle(consoleReq('GET', 'status'), cfg, w.deps)).status, 429);
  });
});

describe('suggestions and summaries on the organization model', () => {
  const TEXT = 'Customers cannot finish the order when the card expires this month, checkout just fails';
  const message = json({ type: 'event_callback', team_id: 'T0TEAM', event: { type: 'message', channel: 'C0WATCH', user: 'U012AB3CD', text: TEXT, ts: '1700000000.000100' } });
  const slackReq = (path: string, body: string): Request => ({ method: 'POST', path, headers: { 'x-slack-request-timestamp': TS, 'x-slack-signature': slackSignature(SLACK, TS, body) }, body });
  const shortcut = () => {
    const payload = json({ type: 'message_action', callback_id: 'di_summarize_thread', team: { id: 'T0TEAM', domain: 'acme' }, channel: { id: 'C0WATCH' }, user: { id: 'U1' }, message: { ts: '1700000000.000100' }, response_url: 'https://hooks.slack.com/actions/T0/1/abc' });
    return slackReq('/slack/interactions', new URLSearchParams({ payload }).toString());
  };

  it('AP-01: with the organization connection the gateway answers, never the provider API, even with ANTHROPIC_API_KEY set', async () => {
    const w = world();
    await handle(slackReq('/slack/events', message), cfg, w.deps);
    await w.settle();
    assert.equal(seen.filter((s) => s.url === '/v1/messages').length, 1);
    assert.equal(outside.filter((u) => u.startsWith('https://api.anthropic.com')).length, 0);
    assert.equal(outside.filter((u) => u === 'https://slack.com/api/chat.postEphemeral').length, 1);
    assert.ok(w.logs.every((l) => !l.includes('Customers') && !l.includes('checkout')), 'the log never holds the message');
  });

  it('AP-02: no connection set (404): ANTHROPIC_API_KEY as before; without it, AI is not set up', async () => {
    connection = null;
    const w = world();
    await handle(slackReq('/slack/events', message), cfg, w.deps);
    await w.settle();
    assert.equal(outside.filter((u) => u.startsWith('https://api.anthropic.com')).length, 1);
    assert.equal(seen.length, 0);
    outside = [];
    const noKey: Config = { ...cfg, suggest: { watch: ['C0WATCH'] } };
    const w2 = world(noKey);
    await handle(slackReq('/slack/events', message), noKey, w2.deps);
    await w2.settle();
    assert.deepEqual(outside, []);
    assert.ok(w2.logs.includes('suggestion: no model: the organization set no model and ANTHROPIC_API_KEY is not set'));
  });

  it('AP-03: the identity service never answered: nothing goes to any model', async () => {
    identityDown = true;
    const w = world();
    await handle(slackReq('/slack/events', message), cfg, w.deps);
    await w.settle();
    assert.equal(seen.length, 0);
    assert.equal(outside.filter((u) => u.startsWith('https://api.anthropic.com')).length, 0);
  });

  it('AP-04: a thread summary goes to the gateway; when the model is off the person is told so', async () => {
    const w = world();
    await handle(shortcut(), cfg, w.deps);
    await w.settle();
    assert.equal(seen.filter((s) => s.url === '/v1/messages').length, 1);
    assert.equal(outside.filter((u) => u.startsWith('https://api.anthropic.com')).length, 0);
    const replyBodies: string[] = [];
    const { modelClientSecret: _m, ...noClientSecret } = settingsOf();
    const off: Config = { ...cfg, model: noClientSecret };
    const w2 = world(off);
    const recording = w2.deps.fetch;
    w2.deps.fetch = (async (u: string | URL, init?: RequestInit) => (String(u).startsWith('https://hooks.slack.com/') && replyBodies.push(String(init?.body)), recording(u, init))) as typeof fetch;
    await handle(shortcut(), off, w2.deps);
    await w2.settle();
    assert.match(replyBodies[0] ?? '', /organization's model cannot be used/);
    assert.ok(w2.logs.some((l) => l.startsWith('summary: no model:') && l.includes('SUITE_MODEL_CLIENT_SECRET')));
  });
});

describe('configuration', () => {
  const env = { SLACK_SIGNING_SECRET: 's', SLACK_BOT_TOKEN: 'x', DI_DEFINITION_URL: 'https://d.example.com', CI_CHANNELS_SIGNING_SECRET: 'c', PDI_URL: 'https://pdi.example.com', PDI_DI_CHANNELS_SIGNING_SECRET: 'p' };
  const linked = { ...env, SUITE_ISSUER: ISSUER, SUITE_CLIENT_SECRET: 'x', DI_IDENTITY_URL: IDENTITY, SUITE_ORGANIZATION: 'acme' };

  it('CF-01: the suite link and the organization turn the organization model on; suggestions then need no provider key', () => {
    assert.equal(configFrom(env).model, undefined);
    assert.deepEqual(configFrom(linked).model, { organization: 'acme', modelClientId: 'di-channels-model', allowPrivate: false });
    assert.deepEqual(configFrom({ ...linked, DI_CHANNELS_WATCH: 'C0A' }).suggest, { watch: ['C0A'] });
    assert.deepEqual(configFrom(linked).suggest, {});
    assert.deepEqual(configFrom({ ...linked, SUITE_MODEL_SECRET: SECRET, SUITE_MODEL_CLIENT_SECRET: 'm', DI_CHANNELS_AI_GATEWAY_KEY: 'k', DI_CHANNELS_AI_GATEWAY_ALLOW_PRIVATE: '1', SUITE_MODEL_CLIENT_ID: 'acme-model' }).model, {
      organization: 'acme',
      secret: SECRET,
      gatewayKey: 'k',
      modelClientId: 'acme-model',
      modelClientSecret: 'm',
      allowPrivate: true,
    });
  });

  it('CF-02: a bad setting stops the start, naming it and never its value', () => {
    assert.throws(() => configFrom({ ...env, SUITE_MODEL_SECRET: SECRET }), /SUITE_MODEL_SECRET needs the suite link/);
    assert.throws(() => configFrom({ ...linked, SUITE_MODEL_SECRET: 'short' }), /at least 32/);
    assert.throws(() => configFrom({ ...linked, SUITE_MODEL_SECRET: SECRET, SUITE_ADMIN_SECRET: SECRET }), /must differ/);
    assert.throws(() => configFrom({ ...linked, DI_CHANNELS_AI_GATEWAY_ALLOW_PRIVATE: 'yes' }), /1 or 0/);
    assert.throws(() => configFrom({ ...linked, SUITE_MODEL_CLIENT_ID: 'Bad Id' }), /SUITE_MODEL_CLIENT_ID/);
    assert.throws(() => configFrom({ ...env, DI_CHANNELS_WATCH: 'C0A' }), /needs ANTHROPIC_API_KEY or the organization's model/);
    for (const bad of [() => configFrom({ ...linked, SUITE_MODEL_SECRET: 'short-secret-value' })]) assert.throws(bad, (e: Error) => !e.message.includes('short-secret-value'));
  });
});

// Step 1 of docs/plan-wielodostepnosc.md: one model per organization, never another organization's connection.
describe('SuiteModels: a model per organization', () => {
  it("SM-20: each organization is read under its own alias and cached apart; one organization's connection is never another's", async () => {
    connection = connectionOf();
    identityDown = false;
    const models = new SuiteModels(suite, settingsOf(), { fetch: fakeFetch, now: () => new Date(clock), log: (m) => void logs.push(m) });
    assert.equal(models.of('acme'), models.of('acme'), 'made once');
    assert.notEqual(models.of('globex'), models.of('acme'));
    assert.equal(models.of('globex').settings.organization, 'globex');
    assert.equal((await models.of('acme').connection())?.organization, 'acme');
    // The fake identity service knows only acme: globex's own question gets no connection, not acme's cached one.
    assert.equal(await models.of('globex').connection(), undefined);
    assert.ok(outside.includes(`${IDENTITY}${MODEL_PATH}?organization=globex`));
    assert.equal(((await models.of('globex').choice()) as { off?: string }).off, 'unknown', 'nothing goes to a model for globex');
  });

  it("SM-22: each organization's gateway gets a token for that organization only (scope model-gateway-<alias>)", async () => {
    others.globex = connectionOf({ organization: 'globex' });
    const models = new SuiteModels(suite, settingsOf(), { fetch: fakeFetch, now: () => new Date(clock), log: (m) => void logs.push(m) });
    for (const org of ['acme', 'globex']) {
      const choice = await models.of(org).choice();
      assert.ok('ask' in choice, org);
      assert.equal(await choice.ask(PROMPT), json(PROBLEM));
      assert.equal(seen.at(-1)!.headers.authorization, `Bearer dummy-token-of-di-channels-model-for-${org}`, org);
    }
    assert.deepEqual(tokenScopes.sort(), ['model-gateway-acme', 'model-gateway-globex'], 'one token per organization, each asked with its own scope');
    assert.deepEqual(outside, []);
  });

  it("SM-23: DI_CHANNELS_AI_GATEWAY_KEY goes only to the suite organization's gateway; another organization gets no_key", async () => {
    answer = workingGateway('openai');
    const appKey = { auth: 'app_key', protocol: 'openai', default_model: 'gpt-team', fast_model: null, listing: { at: '2026-12-18T09:12:00Z', outcome: 'listed', protocol: 'openai', models: ['gpt-team'] } };
    connection = connectionOf(appKey);
    others.globex = connectionOf({ organization: 'globex', ...appKey });
    const models = new SuiteModels(suite, settingsOf({ gatewayKey: 'dummy-gateway-key' }), { fetch: fakeFetch, now: () => new Date(clock), log: (m) => void logs.push(m) });
    const home = await models.of('acme').choice();
    assert.ok('ask' in home, 'the suite organization keeps its key');
    assert.equal(await home.ask(PROMPT), json(PROBLEM));
    assert.equal(seen.at(-1)!.headers['x-api-key'], 'dummy-gateway-key');
    seen = [];
    const globex = models.of('globex');
    assert.deepEqual(await globex.choice(), { off: 'no_key', text: "the organization's model gateway needs a credential DI Channels does not have (DI_CHANNELS_AI_GATEWAY_KEY serves only the suite's organization acme)" });
    const status = await globex.status(undefined);
    assert.deepEqual(status, { app: 'di-channels', source: 'suite', ai: 'off', reason: 'no_key', key: 'missing', model: 'gpt-team', updated_at: '2026-12-18T09:13:00Z' });
    conforms('status', status);
    assert.equal(((await globex.list()) as { reason: string }).reason, 'no_key');
    assert.equal(((await globex.check('gpt-team', OLA)) as { reason: string }).reason, 'no_key');
    assert.equal(seen.length, 0, "the installation key never reaches another organization's gateway");
  });

  it('SM-24: an organization the identity service has no gateway scope for gets no token and nothing reaches its gateway', async () => {
    others.initech = connectionOf({ organization: 'initech' });
    const models = new SuiteModels(suite, settingsOf(), { fetch: fakeFetch, now: () => new Date(clock), log: (m) => void logs.push(m) });
    const listing = await models.of('initech').list();
    assert.equal((listing as { outcome: string; reason: string }).outcome, 'failed');
    assert.equal((listing as { reason: string }).reason, 'other');
    const choice = await models.of('initech').choice();
    assert.ok('ask' in choice);
    assert.equal(await choice.ask(PROMPT), null);
    assert.deepEqual(tokenScopes, ['model-gateway-initech', 'model-gateway-initech']);
    assert.equal(seen.length, 0, 'invalid_scope: no token, no gateway call');
  });

  it('SM-21: the console may ask SUITE_MODEL_PER_MINUTE times a minute in all, whatever the organization', () => {
    const models = new SuiteModels(suite, settingsOf(), { fetch: fakeFetch, now: () => new Date(clock), log: () => {} });
    for (let i = 0; i < SUITE_MODEL_PER_MINUTE; i++) assert.ok(models.admit());
    assert.equal(models.admit(), false);
  });
});
