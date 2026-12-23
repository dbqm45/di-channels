import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { handle, INSTALL_PATH, SETTINGS_PATH, type Config, type Deps, type Request } from '../src/app.ts';
import { configFrom } from '../src/config.ts';
import { diSignature } from '../src/definition.ts';
import { fileInstallations } from '../src/installations.ts';
import { MANIFEST_SCOPES } from '../src/settings.ts';
import { CONSOLE_RESULTS, OAUTH_CALLBACK_PATH, STATE_TTL_MS, makeState, readState, slackOAuthFrom } from '../src/slack-oauth.ts';

// Step 3 of docs/plan-wielodostepnosc.md (contract 0.43.0): the console connects and disconnects an organization's
// Slack workspace through Slack's OAuth install.

const KEY = Buffer.alloc(32, 7);
const NOW = new Date('2026-12-23T12:00:00Z');
const TS = String(NOW.getTime() / 1000);
const ADMIN = 'console-admin-secret-0123456789abcdef';
const OLA = { name: 'Ola Nowak', id: '4f1c2a7e-0b1d-4c8e-9a51-2d3e4f5a6b7c' };
const schema = JSON.parse(readFileSync(new URL('../contract/channels-settings.schema.json', import.meta.url), 'utf8'));

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const OAUTH = { clientId: '111.222', clientSecret: 'client-secret-test', redirectUri: 'https://channels.example.com/slack/oauth/callback' };
const cfg: Config = {
  organization: 'acme',
  slackSigningSecret: 'slack-signing',
  slackBotToken: 'xoxb-acme-env',
  slackTeam: 'T0ACME',
  definition: { url: 'https://definition.example.com', secret: 'di' },
  workspaces: {},
  suiteAdmin: { secret: ADMIN, organization: 'acme' },
  tokenKey: KEY,
  slackOAuth: OAUTH,
};

type Answer = Record<string, unknown>;
function world(opts: { access?: Answer; revoke?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'di-channels-oauth-'));
  dirs.push(dir);
  const logs: string[] = [];
  const installations = fileInstallations(dir, KEY, (m) => void logs.push(m));
  const calls: { url: string; auth?: string; body: string }[] = [];
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    calls.push({ url: String(url), ...(auth && { auth }), body: String(init?.body ?? '') });
    const u = String(url);
    if (u === 'https://slack.com/api/oauth.v2.access') return Response.json(opts.access ?? { ok: true, token_type: 'bot', access_token: 'xoxb-globex-new', scope: MANIFEST_SCOPES.join(','), team: { id: 'T0GLOBEX', name: 'Globex' }, is_enterprise_install: false });
    if (u === 'https://slack.com/api/auth.revoke') return Response.json({ ok: opts.revoke ?? true, revoked: true });
    if (u === 'https://slack.com/api/auth.test') return Response.json({ ok: true, team: 'Globex' }, { headers: { 'x-oauth-scopes': MANIFEST_SCOPES.join(',') } });
    return Response.json({ ok: true });
  }) as typeof fetch;
  const seen = new Set<string>();
  const deps: Deps = { fetch: fakeFetch, now: () => NOW, defer: () => {}, log: (m) => void logs.push(m), seen, installations };
  return { deps, calls, logs, installations };
}

const signed = (method: string, path: string, query: string, body = '', secret = ADMIN): Request => ({
  method,
  path,
  query,
  headers: { 'x-di-timestamp': TS, 'x-di-signature': diSignature(secret, TS, `${method}.${path}?${query}.${body}`) },
  body,
});
const start = (org: string, body = JSON.stringify({ by: OLA })) => signed('POST', INSTALL_PATH, `organization=${org}`, body);
const back = (query: string): Request => ({ method: 'GET', path: OAUTH_CALLBACK_PATH, query, headers: {}, body: '' });
const stateOf = (installUrl: string) => new URL(installUrl).searchParams.get('state') ?? '';

describe('connecting a Slack workspace from the console', () => {
  it('OA-01: SLACK_CLIENT_ID, SLACK_CLIENT_SECRET and DI_CHANNELS_PUBLIC_URL go together and give the return address', () => {
    assert.deepEqual(slackOAuthFrom({}), {});
    assert.deepEqual(slackOAuthFrom({ SLACK_CLIENT_ID: '111.222', SLACK_CLIENT_SECRET: 's', DI_CHANNELS_PUBLIC_URL: 'https://channels.example.com/' }).slackOAuth?.redirectUri, 'https://channels.example.com/slack/oauth/callback');
    assert.throws(() => slackOAuthFrom({ SLACK_CLIENT_ID: '111.222' }), /go together/);
    assert.throws(() => slackOAuthFrom({ SLACK_CLIENT_ID: 'abc', SLACK_CLIENT_SECRET: 's', DI_CHANNELS_PUBLIC_URL: 'https://c.example.com' }), /SLACK_CLIENT_ID/);
    for (const url of ['http://channels.example.com', 'https://c.example.com/?x=1', 'not a url']) assert.throws(() => slackOAuthFrom({ SLACK_CLIENT_ID: '1.2', SLACK_CLIENT_SECRET: 's', DI_CHANNELS_PUBLIC_URL: url }), /DI_CHANNELS_PUBLIC_URL/);
    const env = { SLACK_SIGNING_SECRET: 's', SLACK_BOT_TOKEN: 'xoxb-1', DI_DEFINITION_URL: 'https://definition.example.com', CI_CHANNELS_SIGNING_SECRET: 'c' };
    assert.equal(configFrom({ ...env, SLACK_CLIENT_ID: '1.2', SLACK_CLIENT_SECRET: 's', DI_CHANNELS_PUBLIC_URL: 'http://localhost:3100' }).slackOAuth?.redirectUri, 'http://localhost:3100/slack/oauth/callback');
  });

  it('OA-02: the state is signed, names the organization and the person, and lasts 10 minutes', () => {
    const { state, expiresAt } = makeState(KEY, 'globex', OLA, NOW);
    assert.equal(expiresAt.getTime() - NOW.getTime(), STATE_TTL_MS);
    assert.deepEqual({ ...readState(KEY, state, NOW), nonce: 'n' }, { organization: 'globex', by: OLA, expires: expiresAt.getTime() / 1000, nonce: 'n' });
    assert.equal(readState(Buffer.alloc(32, 9), state, NOW), null, 'another key');
    assert.equal(readState(KEY, state, new Date(NOW.getTime() + STATE_TTL_MS + 1000)), null, 'expired');
    const [v, payload, mac] = state.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, 'base64url').toString()), o: 'acme' })).toString('base64url');
    assert.equal(readState(KEY, `${v}.${forged}.${mac}`, NOW), null, 'another organization under the same signature');
    assert.notEqual(makeState(KEY, 'globex', OLA, NOW).state, state, 'a new nonce each time');
  });

  it('OA-03: a signed POST gives a Slack install address for the app scopes; unsigned, malformed or not set up is refused', async () => {
    const w = world();
    const r = await handle(start('globex'), cfg, w.deps);
    assert.equal(r.status, 200);
    const body = r.body as { organization: string; install_url: string; expires_at: string };
    assert.equal(body.organization, 'globex', 'an organization DI Channels does not serve yet');
    assert.equal(body.expires_at, '2026-12-23T12:10:00Z');
    assert.match(body.install_url, new RegExp(schema.$defs.install.properties.install_url.pattern));
    const u = new URL(body.install_url);
    assert.deepEqual([u.searchParams.get('client_id'), u.searchParams.get('scope'), u.searchParams.get('redirect_uri')], ['111.222', MANIFEST_SCOPES.join(','), OAUTH.redirectUri]);
    assert.equal(readState(KEY, stateOf(body.install_url), NOW)?.organization, 'globex');
    assert.equal(r.headers?.['cache-control'], 'no-store');
    assert.equal((await handle(start('globex', JSON.stringify({ by: OLA })), cfg, w.deps)).status, 200);
    assert.equal((await handle(signed('POST', INSTALL_PATH, 'organization=globex', JSON.stringify({ by: OLA }), 'another-secret-another-secret-00000'), cfg, w.deps)).status, 401);
    assert.equal((await handle(start('Globex'), cfg, w.deps)).status, 400);
    for (const bad of ['{', '{}', JSON.stringify({ by: { ...OLA, email: 'ola@example.com' } }), JSON.stringify({ by: OLA, organization: 'acme' })]) assert.equal((await handle(start('globex', bad), cfg, w.deps)).status, 400, bad);
    const { slackOAuth: _, ...noOAuth } = cfg;
    const off = await handle(start('globex'), noOAuth, w.deps);
    assert.equal(off.status, 409);
    assert.match(String((off.body as { error: string }).error), /SLACK_CLIENT_ID/);
    const { suiteAdmin: __, ...noAdmin } = cfg;
    assert.equal((await handle(start('globex'), noAdmin, w.deps)).status, 404);
  });

  it("OA-04: Slack's return stores the workspace for the state's organization, once; the token is never shown or logged", async () => {
    const w = world();
    const url = ((await handle(start('globex'), cfg, w.deps)).body as { install_url: string }).install_url;
    const query = new URLSearchParams({ code: 'code-123', state: stateOf(url) }).toString();
    const page = await handle(back(query), cfg, w.deps);
    assert.equal(page.status, 200);
    assert.match(String(page.body), /Slack is connected to globex/);
    assert.match(String(page.body), /Globex/);
    assert.equal(page.headers?.['content-type'], 'text/html; charset=utf-8');
    assert.equal(page.headers?.['referrer-policy'], 'no-referrer');
    assert.match(page.headers?.['content-security-policy'] ?? '', /default-src 'none'/);
    const access = w.calls.find((c) => c.url.endsWith('/oauth.v2.access'))!;
    assert.equal(access.auth, `Basic ${Buffer.from('111.222:client-secret-test').toString('base64')}`);
    assert.deepEqual(Object.fromEntries(new URLSearchParams(access.body)), { code: 'code-123', redirect_uri: OAUTH.redirectUri });
    assert.deepEqual(w.installations.find('T0GLOBEX'), { team: 'T0GLOBEX', organization: 'globex', token: 'xoxb-globex-new', connected_at: '2026-12-23T12:00:00Z', connected_by: OLA });

    // The console now serves the organization, and its settings say who connected the workspace.
    const settings = await handle(signed('GET', SETTINGS_PATH, 'organization=globex'), cfg, w.deps);
    assert.equal(settings.status, 200);
    assert.deepEqual((settings.body as { slack: unknown }).slack, { state: 'connected', team: 'Globex', missing_scopes: [], source: 'console', connected_at: '2026-12-23T12:00:00Z', connected_by: OLA });
    assert.equal(w.calls.filter((c) => c.url.endsWith('/auth.test')).at(-1)?.auth, 'Bearer xoxb-globex-new');

    const again = await handle(back(query), cfg, w.deps);
    assert.equal(again.status, 400, 'a state is used once');
    assert.equal(w.calls.filter((c) => c.url.endsWith('/oauth.v2.access')).length, 1);
    const said = [...w.logs, String(page.body), String(again.body)].join('\n');
    assert.ok(!said.includes('xoxb-globex-new') && !said.includes('code-123') && !said.includes(stateOf(url)), 'never a token, code or state');
  });

  it('OA-05: a workspace of another organization, a second workspace, a cancel and Slack refusing are each a page, never stored', async () => {
    const run = async (org: string, w: ReturnType<typeof world>, extra: Record<string, string> = { code: 'c' }) => {
      const url = ((await handle(start(org), cfg, w.deps)).body as { install_url: string }).install_url;
      return handle(back(new URLSearchParams({ ...extra, state: stateOf(url) }).toString()), cfg, w.deps);
    };
    const held = world();
    held.installations.put({ team: 'T0GLOBEX', organization: 'globex', token: 'xoxb-globex-old', connected_at: '2026-12-01T00:00:00Z' });
    const other = await run('initech', held);
    assert.equal(other.status, 409);
    assert.match(String(other.body), /another organization/);
    assert.equal(held.installations.find('T0GLOBEX')?.token, 'xoxb-globex-old', "the other organization's workspace is untouched");
    assert.ok(!held.calls.some((c) => c.url.endsWith('/auth.revoke')), 'its token is not revoked: Slack may hand out the same one');
    const reinstall = await run('globex', held);
    assert.equal(reinstall.status, 200, 'the same organization reinstalls its workspace');
    assert.equal(held.installations.find('T0GLOBEX')?.token, 'xoxb-globex-new');

    const envTeam = world({ access: { ok: true, token_type: 'bot', access_token: 'xoxb-acme-2', team: { id: 'T0ACME', name: 'Acme' } } });
    assert.equal((await run('globex', envTeam)).status, 409, "the environment's workspace is the default organization's");
    assert.equal((await run('acme', envTeam)).status, 200, 'the default organization may connect it from the console');

    const second = world();
    second.installations.put({ team: 'T0FIRST', organization: 'globex', token: 'xoxb-first', connected_at: '2026-12-01T00:00:00Z' });
    const twice = await run('globex', second);
    assert.equal(twice.status, 409);
    assert.match(String(twice.body), /Disconnect it/);

    const cancelled = world();
    const c = await run('globex', cancelled, { error: 'access_denied' });
    assert.equal(c.status, 200);
    assert.match(String(c.body), /cancelled/);
    assert.ok(!cancelled.calls.some((x) => x.url.endsWith('/oauth.v2.access')));

    for (const [access, why] of [
      [{ ok: false, error: 'invalid_code' }, /invalid_code/],
      [{ ok: true, token_type: 'bot', access_token: 'xoxe.xoxb-1', refresh_token: 'xoxe-1', expires_in: 43200, team: { id: 'T0GLOBEX' } }, /token rotation/],
      [{ ok: true, is_enterprise_install: true, token_type: 'bot', access_token: 'xoxb-e', team: null }, /Enterprise Grid/],
      [{ ok: true, token_type: 'user', access_token: 'xoxp-1', team: { id: 'T0GLOBEX' } }, /no bot token/],
    ] as const) {
      const w = world({ access });
      const r = await run('globex', w);
      assert.equal(r.status, 502);
      assert.match(String(r.body), why);
      assert.deepEqual(w.installations.organizations(), []);
    }

    const forged = world();
    for (const q of ['code=c&state=v1.abc.def', 'code=c', `code=c&state=${makeState(Buffer.alloc(32, 1), 'globex', OLA, NOW).state}`, `code=c&state=${makeState(KEY, 'globex', OLA, new Date(NOW.getTime() - STATE_TTL_MS - 1000)).state}`]) {
      assert.equal((await handle(back(q), cfg, forged.deps)).status, 400, q);
    }
    assert.ok(!forged.calls.some((x) => x.url.endsWith('/oauth.v2.access')), 'no code is exchanged without a good state');
    const { slackOAuth: _, ...noOAuth } = cfg;
    assert.equal((await handle(back('code=c'), noOAuth, forged.deps)).status, 404);
  });

  it('OA-07: with the suite link every result goes back to the console\'s Channels page with a fixed code; a broken state stays a page', async () => {
    const linked: Config = { ...cfg, suite: { issuer: 'https://id.example.com/realms/suite', clientId: 'di-channels', clientSecret: 's', identityUrl: 'http://identity:3000' } };
    const run = async (org: string, w: ReturnType<typeof world>, extra: Record<string, string> = { code: 'c' }) => {
      const url = ((await handle(start(org), linked, w.deps)).body as { install_url: string }).install_url;
      const r = await handle(back(new URLSearchParams({ ...extra, state: stateOf(url) }).toString()), linked, w.deps);
      assert.equal(r.status, 303);
      assert.equal(r.body, undefined);
      assert.deepEqual({ cache: r.headers?.['cache-control'], referrer: r.headers?.['referrer-policy'] }, { cache: 'no-store', referrer: 'no-referrer' });
      assert.ok(!r.headers?.location?.includes(stateOf(url)), 'never the state');
      return r.headers?.location;
    };
    const page = (org: string, code: string) => `https://id.example.com/admin/o/${org}/channels?slack=${code}`;
    assert.equal(await run('globex', world()), page('globex', 'connected'));
    assert.equal(await run('globex', world(), { error: 'access_denied' }), page('globex', 'cancelled'));
    assert.equal(await run('globex', world({ access: { ok: false, error: 'invalid_code' } })), page('globex', 'failed'));
    const held = world();
    held.installations.put({ team: 'T0GLOBEX', organization: 'globex', token: 'xoxb-globex-old', connected_at: '2026-12-01T00:00:00Z' });
    assert.equal(await run('initech', held), page('initech', 'other_organization'));
    const second = world();
    second.installations.put({ team: 'T0FIRST', organization: 'globex', token: 'xoxb-first', connected_at: '2026-12-01T00:00:00Z' });
    assert.equal(await run('globex', second), page('globex', 'taken'));
    assert.deepEqual([...CONSOLE_RESULTS].sort(), ['cancelled', 'connected', 'failed', 'other_organization', 'taken']);
    const broken = await handle(back('code=c&state=v1.abc.def'), linked, world().deps);
    assert.equal(broken.status, 400);
    assert.match(String(broken.body), /This link no longer works/);
  });

  it("OA-06: DELETE revokes and removes a workspace connected from the console; the environment's stays", async () => {
    const w = world();
    w.installations.put({ team: 'T0GLOBEX', organization: 'globex', token: 'xoxb-globex-old', connected_at: '2026-12-01T00:00:00Z', connected_by: OLA });
    const r = await handle(signed('DELETE', INSTALL_PATH, 'organization=globex'), cfg, w.deps);
    assert.equal(r.status, 204);
    assert.equal(w.calls.find((c) => c.url.endsWith('/auth.revoke'))?.auth, 'Bearer xoxb-globex-old');
    assert.deepEqual(w.installations.organizations(), []);
    assert.equal((await handle(signed('GET', SETTINGS_PATH, 'organization=globex'), cfg, w.deps)).status, 404, 'no longer served');
    assert.equal((await handle(signed('DELETE', INSTALL_PATH, 'organization=globex'), cfg, w.deps)).status, 404);
    assert.equal((await handle(signed('DELETE', INSTALL_PATH, 'organization=acme'), cfg, w.deps)).status, 409);
    assert.equal((await handle(signed('DELETE', INSTALL_PATH, 'organization=globex', '', 'another-secret-another-secret-00000'), cfg, w.deps)).status, 401);

    const unconfirmed = world({ revoke: false });
    unconfirmed.installations.put({ team: 'T0GLOBEX', organization: 'globex', token: 'xoxb-g', connected_at: '2026-12-01T00:00:00Z' });
    assert.equal((await handle(signed('DELETE', INSTALL_PATH, 'organization=globex'), cfg, unconfirmed.deps)).status, 204);
    assert.deepEqual(unconfirmed.installations.organizations(), [], 'removed even when Slack does not confirm');
    assert.match(unconfirmed.logs.join('\n'), /did not confirm/);
    assert.ok(!unconfirmed.logs.some((l) => l.includes('xoxb')));
  });
});
