import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { handle, type Config, type Deps } from '../src/app.ts';
import { configFrom } from '../src/config.ts';
import { connectionsSummary, tokenKey, trackSlack, type SlackHealth, type SlackHealths } from '../src/connections.ts';
import { diSignature } from '../src/definition.ts';

// Connections step 1b of the suite's admin console (contract 0.29.0, connections-summary): DI Channels reports the
// state of its Slack connection, signed for the console, only when set up for it.

const SECRET = 'console-connections-secret-0123456789';
const NOW = new Date('2026-12-01T10:00:00Z');
const TS = String(NOW.getTime() / 1000);
const cfg: Config = {
  organization: 'acme',
  slackSigningSecret: 'slack', slackBotToken: 'xoxb-test', definition: { url: 'https://definition.example.com', secret: 'di' },
  workspaces: { C0MOBILE: 'mobile', C0WEB: 'web' }, suiteConnections: { secret: SECRET, organization: 'acme' },
};
const deps = (health: SlackHealth = {}): Deps => ({ fetch: (async () => new Response('{}')) as typeof fetch, now: () => NOW, defer: () => {}, log: () => {}, slackHealth: new Map([[tokenKey('xoxb-test'), health]]) });
const ask = (query: string, c: Config = cfg, health?: SlackHealth, sign = SECRET, ts = TS) =>
  handle({ method: 'GET', path: '/api/suite/connections', query, headers: { 'x-di-timestamp': ts, 'x-di-signature': diSignature(sign, ts, `/api/suite/connections?${query}`) }, body: '' }, c, deps(health));

describe('connection state for the admin console', () => {
  it('CN-01: the organization served gets Slack with its channels and last call; another organization gets none', async () => {
    const res = await ask('organization=acme', cfg, { okAt: new Date('2026-12-01T09:58:12.345Z') });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      app: 'di-channels', organization: 'acme', generated_at: '2026-12-01T10:00:00Z',
      connections: [{ tool: 'slack', state: 'connected', scope: { count: 2, unit: 'channels' }, last_fetch_at: '2026-12-01T09:58:12Z' }],
    });
    assert.deepEqual((await ask('organization=globex')).body, { app: 'di-channels', organization: 'globex', generated_at: '2026-12-01T10:00:00Z', connections: [] });
  });

  it('CN-02: unsigned, wrongly signed, stale or re-pointed requests are 401; a bad organization is 400; without the setting 404', async () => {
    assert.equal((await ask('organization=acme', cfg, {}, 'another-secret-another-secret-0000')).status, 401);
    assert.equal((await ask('organization=acme', cfg, {}, SECRET, String(Number(TS) - 600))).status, 401);
    const moved = await handle({ method: 'GET', path: '/api/suite/connections', query: 'organization=globex', headers: { 'x-di-timestamp': TS, 'x-di-signature': diSignature(SECRET, TS, '/api/suite/connections?organization=acme') }, body: '' }, cfg, deps());
    assert.equal(moved.status, 401, 'the signature covers the query');
    assert.equal((await ask('organization=ACME')).status, 400);
    assert.equal((await ask('organization=acme&organization=globex')).status, 400);
    const { suiteConnections: _, ...without } = cfg;
    assert.equal((await ask('organization=acme', without)).status, 404);
  });

  it('CN-03: a revoked token is expired, another failure an error, both with a fixed phrase; a later success clears it', async () => {
    const healths: SlackHealths = new Map();
    let answer: unknown = { ok: false, error: 'token_revoked' };
    const tracked = trackSlack((async () => new Response(JSON.stringify(answer))) as typeof fetch, healths, () => NOW);
    const auth = { authorization: 'Bearer xoxb-test' };
    await tracked('https://slack.com/api/chat.postMessage', { method: 'POST', headers: auth });
    const health = healths.get(tokenKey('xoxb-test'))!;
    const expired = connectionsSummary({ organization: 'acme', served: true, health, channels: 0, now: NOW });
    assert.deepEqual(expired.connections, [{ tool: 'slack', state: 'expired', error: 'Slack no longer accepts the bot token: reinstall the app or set a new SLACK_BOT_TOKEN.' }]);
    answer = { ok: false, error: 'channel_not_found' };
    await tracked('https://slack.com/api/chat.postMessage', { method: 'POST', headers: auth });
    assert.equal(health.failure?.kind, 'error');
    answer = { ok: true };
    await tracked('https://slack.com/api/users.info', { method: 'POST', headers: auth });
    assert.deepEqual([health.failure, health.okAt], [undefined, NOW]);
    await tracked('https://definition.example.com/api/x');
    assert.equal(health.okAt, NOW, 'other hosts are not counted');
  });

  it('CN-04: configuration: the secret and the organization go together, the secret is long enough', () => {
    const base = { SLACK_SIGNING_SECRET: 's', SLACK_BOT_TOKEN: 'xoxb', DI_DEFINITION_URL: 'https://d.example.com', CI_CHANNELS_SIGNING_SECRET: 'c' };
    assert.equal(configFrom(base).suiteConnections, undefined);
    assert.deepEqual(configFrom({ ...base, SUITE_CONNECTIONS_SECRET: SECRET, SUITE_ORGANIZATION: 'acme' }).suiteConnections, { secret: SECRET, organization: 'acme' });
    assert.throws(() => configFrom({ ...base, SUITE_CONNECTIONS_SECRET: SECRET }), /go together/);
    assert.throws(() => configFrom({ ...base, SUITE_CONNECTIONS_SECRET: 'short', SUITE_ORGANIZATION: 'acme' }), /at least 32/);
  });
});
