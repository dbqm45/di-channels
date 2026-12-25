import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { handle, NOT_YET, SETTINGS_PATH, type Config, type Deps, type Request } from '../src/app.ts';
import { DECISION_MODAL, RECORD_DECISION_CALLBACK } from '../src/decision.ts';
import { configFrom } from '../src/config.ts';
import { diSignature } from '../src/definition.ts';
import { INSTALLATIONS_FILE, fileInstallations, openToken, sealToken, tokenKeyFrom } from '../src/installations.ts';
import { servedOrganizations, workspaceOfOrganization, workspaceOfTeam } from '../src/organizations.ts';
import { REPORT_MODAL, REPORT_PROBLEM_CALLBACK } from '../src/report.ts';
import { ADD_QUESTION_CALLBACK, QUESTION_MODAL, slackSignature } from '../src/slack.ts';
import { SUGGEST_REPORT_ACTION } from '../src/suggest.ts';
import { slackUsers, suitePeople, type SuiteLink } from '../src/suite.ts';
import { pdiSignature } from '../src/waiting.ts';
import { violations } from './schema.ts';

// Step 2 of docs/plan-wielodostepnosc.md: Slack workspaces connected to organizations, each with its own sealed bot
// token; every Slack request and every Slack API call uses the workspace's own token, never another's.

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);
const NOW = new Date('2026-12-23T12:00:00Z');
const TS = String(NOW.getTime() / 1000);
const SLACK = 'slack-signing-test';
const PDI = 'pdi-channels-test';
const ADMIN = 'console-admin-secret-0123456789abcdef';
const OLA = { name: 'Ola Nowak', id: '4f1c2a7e-0b1d-4c8e-9a51-2d3e4f5a6b7c' };

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'di-channels-installations-'));
  dirs.push(d);
  return d;
};
const globex = { team: 'T0GLOBEX', organization: 'globex', token: 'xoxb-globex-secret', connected_at: '2026-12-23T11:00:00Z', connected_by: OLA };

describe('sealed bot tokens and the installation store', () => {
  it('IN-01: a sealed token opens only with its key, workspace and organization', () => {
    const sealed = sealToken(KEY, 'T0GLOBEX', 'globex', 'xoxb-globex-secret');
    assert.equal(openToken(KEY, 'T0GLOBEX', 'globex', sealed), 'xoxb-globex-secret');
    assert.equal(openToken(OTHER_KEY, 'T0GLOBEX', 'globex', sealed), null, 'another key');
    assert.equal(openToken(KEY, 'T0ACME', 'globex', sealed), null, 'copied to another workspace');
    assert.equal(openToken(KEY, 'T0GLOBEX', 'acme', sealed), null, 'copied to another organization');
    assert.equal(openToken(KEY, 'T0GLOBEX', 'globex', `${sealed.slice(0, -2)}AA`), null, 'damaged');
    assert.notEqual(sealToken(KEY, 'T0GLOBEX', 'globex', 'xoxb-globex-secret'), sealed, 'a new nonce each time');
  });

  it('IN-02: the store keeps one workspace per organization, the token only sealed, the file for the owner only', () => {
    const dir = tempDir();
    const logs: string[] = [];
    const store = fileInstallations(dir, KEY, (m) => void logs.push(m));
    store.put(globex);
    assert.deepEqual(store.find('T0GLOBEX'), globex);
    assert.deepEqual(store.ofOrganization('globex'), globex);
    assert.equal(store.find('T0ACME'), undefined);
    assert.deepEqual(store.organizations(), ['globex']);
    const text = readFileSync(join(dir, INSTALLATIONS_FILE), 'utf8');
    assert.ok(!text.includes('xoxb-globex-secret'), 'never the token in the file');
    assert.equal(statSync(join(dir, INSTALLATIONS_FILE)).mode & 0o777, 0o600);
    assert.throws(() => store.put({ ...globex, organization: 'acme' }), /another organization/);
    assert.throws(() => store.put({ ...globex, team: 'T0SECOND' }), /already has another workspace/);
    store.put({ ...globex, token: 'xoxb-globex-new' });
    assert.equal(store.find('T0GLOBEX')?.token, 'xoxb-globex-new', 'a reinstall replaces the token');
    assert.equal(store.remove('T0GLOBEX'), true);
    assert.equal(store.remove('T0GLOBEX'), false);
    assert.deepEqual(store.organizations(), []);
    assert.ok(!logs.some((l) => l.includes('xoxb')), 'never a token in the log');
  });

  it('IN-03: without the key or with another one, a workspace is known but never usable, and nothing is added', () => {
    const dir = tempDir();
    fileInstallations(dir, KEY, () => {}).put(globex);
    const logs: string[] = [];
    const noKey = fileInstallations(dir, undefined, (m) => void logs.push(m));
    assert.equal(noKey.has('T0GLOBEX'), true);
    assert.equal(noKey.find('T0GLOBEX'), undefined);
    assert.match(logs.join('\n'), /DI_CHANNELS_TOKEN_KEY is not set/);
    assert.throws(() => noKey.put(globex), /without DI_CHANNELS_TOKEN_KEY/);
    assert.equal(fileInstallations(dir, OTHER_KEY, () => {}).find('T0GLOBEX'), undefined);
  });

  it('IN-04: broken entries are left out and logged; a broken file counts as none', () => {
    const dir = tempDir();
    const good = { team: 'T0GLOBEX', organization: 'globex', token: sealToken(KEY, 'T0GLOBEX', 'globex', 'xoxb-g'), connected_at: '2026-12-23T11:00:00Z' };
    writeFileSync(join(dir, INSTALLATIONS_FILE), JSON.stringify({ installations: [good, { ...good, team: 'bad' }, { ...good, organization: '../x' }, { ...good }] }));
    const logs: string[] = [];
    const store = fileInstallations(dir, KEY, (m) => void logs.push(m));
    assert.equal(store.find('T0GLOBEX')?.token, 'xoxb-g');
    assert.match(logs.join('\n'), /3 broken entries/);
    writeFileSync(join(dir, INSTALLATIONS_FILE), '{');
    assert.deepEqual(store.organizations(), []);
  });

  it('IN-05: DI_CHANNELS_TOKEN_KEY is 32 bytes in base64', () => {
    const env = { SLACK_SIGNING_SECRET: 's', SLACK_BOT_TOKEN: 'xoxb-1', DI_DEFINITION_URL: 'https://definition.example.com', CI_CHANNELS_SIGNING_SECRET: 'c' };
    assert.deepEqual(configFrom({ ...env, DI_CHANNELS_TOKEN_KEY: KEY.toString('base64') }).tokenKey, KEY);
    assert.equal(configFrom(env).tokenKey, undefined);
    for (const bad of ['short', Buffer.alloc(16).toString('base64'), `${KEY.toString('base64')}x`]) assert.throws(() => tokenKeyFrom(bad), /32 bytes/);
  });
});

// ------------------------------------------------------------------ two organizations, two workspaces
const LINK: SuiteLink = { issuer: 'https://id.example.com/realms/suite', clientId: 'di-channels', clientSecret: 's', identityUrl: 'https://identity.example.com' };
const cfg: Config = {
  organization: 'acme',
  slackSigningSecret: SLACK,
  slackBotToken: 'xoxb-acme-env',
  slackTeam: 'T0ACME',
  definition: { url: 'https://definition.example.com', secret: 'di' },
  workspaces: { C0ACME: 'mobile' },
  pdi: { url: 'https://pdi.example.com', secret: 'p' },
  waiting: { secret: PDI },
  suite: LINK,
  suiteAdmin: { secret: ADMIN, organization: 'acme' },
  tokenKey: KEY,
};

function world(c: Config = cfg) {
  const dir = tempDir();
  const installations = fileInstallations(dir, KEY, () => {});
  installations.put(globex);
  const calls: { url: string; token?: string; body: string }[] = [];
  const logs: string[] = [];
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    calls.push({ url: String(url), ...(auth?.startsWith('Bearer xoxb') && { token: auth.slice(7) }), body: String(init?.body ?? '') });
    if (String(url).startsWith('https://slack.com/api/')) return Response.json({ ok: true, channel: { id: 'D0DM' }, team: 'Workspace' });
    return Response.json({});
  }) as typeof fetch;
  const deps: Deps = { fetch: fakeFetch, now: () => NOW, defer: () => {}, log: (m) => void logs.push(m), seen: new Set(), installations };
  return { deps, calls, logs, installations, slackTokens: () => calls.filter((x) => x.url.startsWith('https://slack.com/api/')).map((x) => x.token) };
}

const shortcut = (team: string): Request => {
  const body = new URLSearchParams({ payload: JSON.stringify({ type: 'message_action', callback_id: REPORT_PROBLEM_CALLBACK, trigger_id: 'trig', team: { id: team, domain: 'ws' }, channel: { id: 'C0X' }, message: { ts: '1700000000.000100', text: 'x' }, user: { id: 'U1' } }) }).toString();
  return { method: 'POST', path: '/slack/interactions', headers: { 'x-slack-request-timestamp': TS, 'x-slack-signature': slackSignature(SLACK, TS, body) }, body };
};

describe('workspaces of organizations', () => {
  it("WS-01: each workspace's requests use its own token; a workspace the app does not know is ignored", async () => {
    const w = world();
    await handle(shortcut('T0GLOBEX'), cfg, w.deps);
    await handle(shortcut('T0ACME'), cfg, w.deps);
    assert.deepEqual(w.slackTokens(), ['xoxb-globex-secret', 'xoxb-acme-env']);
    const before = w.calls.length;
    assert.equal((await handle(shortcut('T0STRANGER'), cfg, w.deps)).status, 200);
    assert.equal(w.calls.length, before, 'no Slack call for a stranger');
    assert.match(w.logs.join('\n'), /ignored a Slack request from a workspace without an installation/);
    assert.ok(!w.logs.some((l) => l.includes('xoxb')), 'never a token in the log');
  });

  it("WS-02: a connected workspace whose token does not open is no workspace, never the environment's", async () => {
    const dir = tempDir();
    fileInstallations(dir, KEY, () => {}).put({ ...globex, team: 'T0ACME', organization: 'acme' });
    const w = world();
    w.deps.installations = fileInstallations(dir, OTHER_KEY, () => {});
    assert.equal(workspaceOfTeam(cfg, w.deps, 'T0ACME'), undefined, 'SLACK_TEAM_ID matches, but the stored workspace wins');
    assert.equal((await handle(shortcut('T0ACME'), cfg, w.deps)).status, 200);
    assert.deepEqual(w.slackTokens(), [], "never SLACK_BOT_TOKEN for a workspace connected through the console");
  });

  it('WS-03: without SLACK_TEAM_ID the environment answers any workspace only while none is connected', () => {
    const { slackTeam: _, ...noTeam } = cfg;
    assert.equal(workspaceOfTeam(noTeam, {}, 'T0ANY')?.token, 'xoxb-acme-env');
    const w = world();
    assert.equal(workspaceOfTeam(noTeam, w.deps, 'T0ANY'), undefined);
    assert.equal(workspaceOfTeam(noTeam, w.deps, 'T0GLOBEX')?.organization, 'globex');
    assert.equal(workspaceOfTeam(cfg, w.deps, 'T0ACME')?.organization, 'acme');
  });

  it("WS-04: the organizations served are the default one and those with a workspace; each gets its own workspace's state", async () => {
    const w = world();
    assert.deepEqual(servedOrganizations(cfg, w.deps), ['acme', 'globex']);
    assert.equal(workspaceOfOrganization(cfg, w.deps, 'globex')?.token, 'xoxb-globex-secret');
    assert.equal(workspaceOfOrganization(cfg, w.deps, 'acme')?.token, 'xoxb-acme-env');
    assert.equal(workspaceOfOrganization(cfg, w.deps, 'initech'), undefined);
    const get = (org: string) => {
      const query = `organization=${org}`;
      return handle({ method: 'GET', path: SETTINGS_PATH, query, headers: { 'x-di-timestamp': TS, 'x-di-signature': diSignature(ADMIN, TS, `GET.${SETTINGS_PATH}?${query}.`) }, body: '' }, cfg, w.deps);
    };
    const r = await get('globex');
    assert.equal(r.status, 200);
    assert.equal((r.body as { organization: string }).organization, 'globex');
    assert.deepEqual(w.slackTokens(), ['xoxb-globex-secret'], "auth.test with globex's token");
    assert.equal((await get('initech')).status, 404);
  });

  it("WS-05: DI Decision's messages go through the default organization's workspace; without a usable one they are refused", async () => {
    const body = JSON.stringify({ id: 'waiting-evt-1', type: 'gate.waiting', source: 'pdi', item: 'evt-1', kind: 'gate', summary: 'Plan ready', received_at: '2026-12-23T11:00:00Z', due: '2026-12-30', business_days: 5, where: 'sdlc open' });
    const msg = { method: 'POST', path: '/pdi/waiting', headers: { 'x-pdi-timestamp': TS, 'x-pdi-signature': pdiSignature(PDI, TS, body) }, body };
    const w = world({ ...cfg, waiting: { secret: PDI, approver: 'U0APPROVER' } });
    const sent = await handle(msg, { ...cfg, waiting: { secret: PDI, approver: 'U0APPROVER' } }, w.deps);
    assert.equal(sent.status, 200);
    assert.ok(w.slackTokens().every((t) => t === 'xoxb-acme-env'));

    // The default organization connected its own workspace, but its token does not open: refused, never the environment's.
    const dir = tempDir();
    fileInstallations(dir, KEY, () => {}).put({ ...globex, team: 'T0ACME2', organization: 'acme' });
    const locked = world();
    locked.deps.installations = fileInstallations(dir, OTHER_KEY, () => {});
    const refused = await handle(msg, { ...cfg, waiting: { secret: PDI, approver: 'U0APPROVER' } }, { ...locked.deps, seen: new Set() });
    assert.equal(refused.status, 503);
    assert.deepEqual(locked.slackTokens(), []);
  });
});

describe('suite people per workspace', () => {
  const people = (organizations: string[]) => {
    const tokens: string[] = [];
    const logs: string[] = [];
    const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
      if (u.hostname === 'slack.com') {
        tokens.push(auth.slice(7));
        return u.pathname === '/api/users.lookupByEmail' ? Response.json({ ok: true, user: { id: 'U0OLA' } }) : Response.json({ ok: true, user: { profile: { email: 'ola@acme.com' } } });
      }
      if (u.pathname.endsWith('/token')) return Response.json({ access_token: 'service', expires_in: 300 });
      if (u.pathname === '/api/people') return Response.json({ sub: OLA.id, name: OLA.name, organizations });
      if (u.pathname.startsWith('/api/people/')) return Response.json({ sub: OLA.id, name: OLA.name, email: 'ola@acme.com', organizations });
      return new Response('', { status: 404 });
    }) as typeof fetch;
    const opts = { fetch: fakeFetch, now: () => NOW, log: (m: string) => void logs.push(m) };
    return { find: suitePeople(LINK, opts), slackOf: slackUsers(LINK, opts), tokens, logs };
  };

  it("SP-01: a person di-identity does not see in the workspace's organization is no suite person there", async () => {
    const p = people(['acme']);
    const acme = { token: 'xoxb-acme', organization: 'acme', team: 'T0ACME' };
    const glx = { token: 'xoxb-globex', organization: 'globex', team: 'T0GLOBEX' };
    assert.deepEqual(await p.find('U1', acme), { sub: OLA.id, name: OLA.name });
    assert.equal(await p.find('U1', glx), null, 'the same Slack id in another workspace is another lookup');
    assert.equal(await p.slackOf(OLA.id, acme), 'U0OLA');
    assert.equal(await p.slackOf(OLA.id, glx), null);
    assert.deepEqual(p.tokens, ['xoxb-acme', 'xoxb-globex', 'xoxb-acme'], "each workspace's own token; no lookup in Slack for a person outside it");
    assert.match(p.logs.join('\n'), /not in this Slack workspace's organization/);
  });
});

// ------------------------------------------------------------------ step 5: messages from DI Decision name their organization
describe('messages from DI Decision for an organization', () => {
  const PERSON = OLA.id;
  const signed = (path: string, value: Record<string, unknown>) => {
    const body = JSON.stringify(value);
    return { method: 'POST', path, headers: { 'x-pdi-timestamp': TS, 'x-pdi-signature': pdiSignature(PDI, TS, body) }, body };
  };
  const waitingFor = (extra: Record<string, unknown> = {}) => ({ id: 'waiting-evt-1', type: 'gate.waiting', source: 'pdi', item: 'evt-1', kind: 'gate', summary: 'Plan ready', received_at: '2026-12-23T11:00:00Z', due: '2026-12-30', business_days: 5, where: 'sdlc open', to: [PERSON], ...extra });
  const c: Config = { ...cfg, waiting: { secret: PDI, approver: 'U0APPROVER' } };
  /** The suite person is found only in the organization the workspace belongs to (as di-identity says, SP-01). */
  const inOrg = (w: ReturnType<typeof world>, member: string[]) => {
    const asked: (string | undefined)[] = [];
    w.deps.slackUserOf = async (_person, place) => {
      asked.push(place.organization);
      return place.organization && member.includes(place.organization) ? `U0OLA-${place.organization}` : null;
    };
    return asked;
  };

  it("PO-01: a message naming its organization goes through that organization's workspace, to its people only", async () => {
    const w = world(c);
    const asked = inOrg(w, ['globex']);
    const r = await handle(signed('/pdi/waiting', waitingFor({ organization: 'globex' })), c, w.deps);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { delivered: 'now', to: 1 });
    assert.deepEqual(asked, ['globex'], 'the person is looked up in globex');
    assert.ok(w.slackTokens().length > 0 && w.slackTokens().every((t) => t === 'xoxb-globex-secret'), "only globex's token");
    assert.ok(w.calls.some((x) => x.body.includes('U0OLA-globex')));

    // Without the field: the default organization, as before step 5.
    const d = world(c);
    const askedDefault = inOrg(d, ['acme']);
    assert.equal((await handle(signed('/pdi/waiting', waitingFor()), c, d.deps)).status, 200);
    assert.deepEqual(askedDefault, ['acme']);
    assert.ok(d.slackTokens().every((t) => t === 'xoxb-acme-env'));
  });

  it("PO-02: a person outside the named organization is not reached, also not through the default organization's approver", async () => {
    const w = world(c);
    inOrg(w, ['acme']);
    const r = await handle(signed('/pdi/waiting', waitingFor({ organization: 'globex' })), c, w.deps);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { delivered: 'no_approver' }, "globex has no approver set; acme's DI_CHANNELS_APPROVER is not used");
    assert.deepEqual(w.slackTokens(), []);
  });

  it('PO-03: an organization without any workspace is answered no_workspace (no retry); a bad alias 400; an unusable workspace 503', async () => {
    const w = world(c);
    inOrg(w, ['initech']);
    const none = await handle(signed('/pdi/waiting', waitingFor({ organization: 'initech' })), c, w.deps);
    assert.equal(none.status, 200);
    assert.deepEqual(none.body, { delivered: 'no_workspace' });
    assert.deepEqual(w.slackTokens(), []);
    assert.match(w.logs.join('\n'), /for initech: no Slack workspace is connected for it/);
    for (const bad of ['Globex', '../acme', 7, '', null]) {
      assert.equal((await handle(signed('/pdi/waiting', waitingFor({ organization: bad })), c, w.deps)).status, 400, String(bad));
    }
    const dir = tempDir();
    fileInstallations(dir, KEY, () => {}).put(globex);
    const locked = world(c);
    locked.deps.installations = fileInstallations(dir, OTHER_KEY, () => {});
    assert.equal((await handle(signed('/pdi/waiting', waitingFor({ organization: 'globex' })), c, locked.deps)).status, 503);
    assert.deepEqual(locked.slackTokens(), []);
  });

  it('PO-04: the same message id from two organizations is two messages; a repeat in one is a duplicate', async () => {
    const w = world(c);
    inOrg(w, ['acme', 'globex']);
    assert.deepEqual((await handle(signed('/pdi/waiting', waitingFor()), c, w.deps)).body, { delivered: 'now', to: 1 });
    assert.deepEqual((await handle(signed('/pdi/waiting', waitingFor({ organization: 'globex' })), c, w.deps)).body, { delivered: 'now', to: 1 });
    assert.deepEqual((await handle(signed('/pdi/waiting', waitingFor({ organization: 'globex' })), c, w.deps)).body, { delivered: 'duplicate' });
    assert.deepEqual((await handle(signed('/pdi/waiting', waitingFor({ organization: 'acme' })), c, w.deps)).body, { delivered: 'duplicate' }, 'naming the default organization is the same as not naming it');
  });

  it("PO-05: \"Ask team\", \"Escalate\" and a person's digest follow the organization too", async () => {
    const w = world(c);
    const asked = inOrg(w, ['globex']);
    const ask = await handle(signed('/pdi/asked', { type: 'team.asked', id: 'asked-evt-1-1', item: 'evt-1', summary: 'B2', asked_by: 'Adm', people: [PERSON], options: ['approved'], closes_at: '2026-12-24T13:00:00Z', organization: 'globex' }), c, w.deps);
    assert.deepEqual(ask.body, { delivered: [{ person: PERSON, status: 'now' }] });
    const esc = await handle(signed('/pdi/escalated', { type: 'team.escalated', id: 'escalated-evt-1', item: 'evt-1', summary: 'B5', by: 'Adm', to: PERSON, reason: 'payments', due: '2026-12-24', organization: 'globex' }), c, w.deps);
    assert.deepEqual(esc.body, { delivered: 'now' });
    const dig = await handle(signed('/pdi/digest', { type: 'team.digest', id: 'digest-ola-2026-12-23', to: { person: PERSON }, day: '2026-12-23', waiting: { total: 1, items: [{ item: 'evt-1', summary: 'B2', stage: 'new', due: '2026-12-24' }] }, with_team: [], asked_of_you: [], to_discuss: { count: 0 }, unreachable: [], organization: 'globex' }), c, w.deps);
    assert.equal(dig.status, 200, JSON.stringify(dig.body));
    assert.deepEqual(asked, ['globex', 'globex', 'globex']);
    assert.ok(w.slackTokens().every((t) => t === 'xoxb-globex-secret'));
    const elsewhere = await handle(signed('/pdi/escalated', { type: 'team.escalated', id: 'escalated-evt-2', item: 'evt-2', summary: 'B5', by: 'Adm', to: PERSON, reason: 'x', due: '2026-12-24', organization: 'initech' }), c, w.deps);
    assert.deepEqual(elsewhere.body, { delivered: 'no_workspace' });
  });
});

// ------------------------------------------------------------------ step 9: actions in every organization, named in the signed body
describe('actions towards DI Decision and DI Definition name the organization', () => {
  const slackReq = (path: string, body: string): Request => ({ method: 'POST', path, headers: { 'x-slack-request-timestamp': TS, 'x-slack-signature': slackSignature(SLACK, TS, body) }, body });
  const interaction = (payload: Record<string, unknown>) => slackReq('/slack/interactions', new URLSearchParams({ payload: JSON.stringify(payload) }).toString());
  const views = (w: ReturnType<typeof world>) => w.calls.filter((x) => x.url.endsWith('/views.open')).map((x) => JSON.stringify(JSON.parse(x.body).view));
  const shortcutOf = (callback: string, team: string) => interaction({ type: 'message_action', callback_id: callback, trigger_id: 'trig', team: { id: team, domain: 'ws' }, channel: { id: 'C0X' }, message: { ts: '1700000000.000100', text: 'PAY-1 cannot pay' }, user: { id: 'U1' } });
  const submit = (callback: string, team: string, values: Record<string, unknown>, metadata: Record<string, unknown>) => interaction({ type: 'view_submission', team: { id: team }, user: { id: 'U1', name: 'ola' }, view: { id: 'V1', callback_id: callback, private_metadata: JSON.stringify(metadata), state: { values } } });
  const field = (v: Record<string, string>) => Object.fromEntries(Object.entries(v).map(([k, value]) => [k, { value: { value } }]));
  const reportValues = field({ title: 'Checkout fails', who: 'Customers', cannot: 'Pay', impact: 'Lost orders' });
  const decisionValues = field({ statement: 'Ship on Friday', why: 'The fix is in' });
  const questionValues = field({ item: 'PAY-1', text: 'Refunds?' });
  const eventSchema = JSON.parse(readFileSync(new URL('../contract/event.schema.json', import.meta.url), 'utf8'));
  const envelope = { ...eventSchema, required: eventSchema.required.filter((k: string) => k !== 'payload') };
  /** A world whose DI Decision and DI Definition answer as given, recording what they were sent and the headers. */
  const answering = (pdi: () => Response, definition: () => Response) => {
    const w = world();
    const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
    const slack = w.deps.fetch;
    w.deps.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.startsWith('https://pdi.example.com') || u.startsWith('https://definition.example.com')) {
        sent.push({ url: u, headers: init?.headers as Record<string, string>, body: String(init?.body ?? '') });
        return u.startsWith('https://pdi.example.com') ? pdi() : definition();
      }
      return slack(url, init);
    }) as typeof fetch;
    return { ...w, sent };
  };
  const recorded = () => answering(
    () => Response.json({ status: 'new', problem: 'PRB-7', decision: 'DEC-3' }, { status: 202 }),
    () => Response.json({ question: { id: 'q-1' }, duplicate: false }),
  );

  it('OR-01: /di-question names another organization to DI Definition; the default organization sends what it did', async () => {
    const form = (team: string) => new URLSearchParams({ team_id: team, text: 'PAY-1 Does it cover refunds?', response_url: 'https://hooks.slack.com/commands/T/1/x', channel_id: 'C0X', user_id: 'U1', user_name: 'ola', trigger_id: 't1' }).toString();
    for (const [team, organization] of [['T0GLOBEX', 'globex'], ['T0ACME', undefined]] as const) {
      const w = recorded();
      const pending: Promise<unknown>[] = [];
      w.deps.defer = (p) => void pending.push(p);
      const r = await handle(slackReq('/slack/commands', form(team)), cfg, w.deps);
      assert.match(String((r.body as { text: string }).text), /Adding your question to PAY-1/);
      await Promise.all(pending);
      const [q] = w.sent;
      assert.ok(q, `${team}: the question reaches DI Definition`);
      const body = JSON.parse(q.body);
      assert.equal(body.organization, organization, team);
      if (!organization) assert.ok(!('organization' in body), 'no field at all for the default organization');
      assert.equal(q.headers['x-di-signature'], diSignature('di', q.headers['x-di-timestamp']!, q.body), 'the organization is signed with the body');
    }
  });

  it('OR-02: the shortcuts open the usual windows in every organization, each with its own token', async () => {
    for (const callback of [ADD_QUESTION_CALLBACK, RECORD_DECISION_CALLBACK, REPORT_PROBLEM_CALLBACK]) {
      const w = world();
      await handle(shortcutOf(callback, 'T0GLOBEX'), cfg, w.deps);
      await handle(shortcutOf(callback, 'T0ACME'), cfg, w.deps);
      const [glx, acme] = views(w);
      assert.ok(glx && !glx.includes(NOT_YET), `${callback}: globex gets the usual window`);
      assert.equal(glx.replaceAll('T0GLOBEX', 'T0ACME'), acme, `${callback}: the same window in both`);
      assert.deepEqual(w.slackTokens(), ['xoxb-globex-secret', 'xoxb-acme-env']);
    }
  });

  it('OR-03: a report and a decision from another organization carry its alias in the signed envelope, within the contract', async () => {
    for (const [team, organization] of [['T0GLOBEX', 'globex'], ['T0ACME', undefined]] as const) {
      const w = recorded();
      const report = await handle(submit(REPORT_MODAL, team, reportValues, { team, link: 'https://ws.slack.com/x' }), cfg, w.deps);
      assert.equal((report.body as { response_action: string }).response_action, 'update', JSON.stringify(report.body));
      const decision = await handle(submit(DECISION_MODAL, team, decisionValues, { team, channel: 'C0X', ts: '1700000000.000100', link: 'https://ws.slack.com/x' }), cfg, w.deps);
      assert.equal((decision.body as { response_action: string }).response_action, 'update', JSON.stringify(decision.body));
      assert.equal(w.sent.length, 2);
      for (const e of w.sent) {
        const event = JSON.parse(e.body);
        assert.equal(event.organization, organization, `${team} ${event.type}`);
        if (!organization) assert.ok(!('organization' in event), 'the default organization sends no field');
        const { payload: _payload, ...head } = event;
        assert.deepEqual(violations(envelope, head, 'event'), [], `${team} ${event.type}`);
        assert.equal(e.headers['x-pdi-signature'], pdiSignature('p', e.headers['x-pdi-timestamp']!, e.body));
      }
    }
  });

  it('OR-04: when DI Decision or DI Definition does not serve the organization, the person is told so; other answers stay', async () => {
    const w = answering(() => Response.json({ error: 'refused' }, { status: 403 }), () => Response.json({ detail: 'No organization globex' }, { status: 404 }));
    const report = await handle(submit(REPORT_MODAL, 'T0GLOBEX', reportValues, { team: 'T0GLOBEX', link: 'https://ws.slack.com/x' }), cfg, w.deps);
    assert.deepEqual(report.body, { response_action: 'errors', errors: { title: NOT_YET } });
    const decision = await handle(submit(DECISION_MODAL, 'T0GLOBEX', decisionValues, { team: 'T0GLOBEX', channel: 'C0X', ts: '1', link: 'https://ws.slack.com/x' }), cfg, w.deps);
    assert.deepEqual(decision.body, { response_action: 'errors', errors: { statement: NOT_YET } });
    const question = await handle(submit(QUESTION_MODAL, 'T0GLOBEX', questionValues, { channel: 'C0X' }), cfg, w.deps);
    assert.ok(JSON.stringify(question.body).includes(NOT_YET), JSON.stringify(question.body));
    assert.ok(w.logs.some((l) => l.includes('not set up in DI Decision for the organization')));
    assert.ok(w.logs.some((l) => l.includes('not set up in DI Definition for the organization')));
    assert.ok(!w.logs.some((l) => l.includes('globex')), 'no alias in the log');

    const noWorkspace = answering(() => Response.json({}, { status: 500 }), () => Response.json({ detail: 'No workspace default in the organization globex' }, { status: 404 }));
    const q2 = await handle(submit(QUESTION_MODAL, 'T0GLOBEX', questionValues, { channel: 'C0X' }), cfg, noWorkspace.deps);
    assert.ok(JSON.stringify(q2.body).includes(NOT_YET), 'an organization without a workspace for questions is not set up either');
    const unknown = answering(() => Response.json({}, { status: 500 }), () => Response.json({ detail: 'No work item PAY-1' }, { status: 404 }));
    const q3 = await handle(submit(QUESTION_MODAL, 'T0GLOBEX', questionValues, { channel: 'C0X' }), cfg, unknown.deps);
    assert.deepEqual(q3.body, { response_action: 'errors', errors: { item: 'There is no story PAY-1 in DI Definition' } });
    const down = await handle(submit(REPORT_MODAL, 'T0GLOBEX', reportValues, { team: 'T0GLOBEX', link: 'https://ws.slack.com/x' }), cfg, noWorkspace.deps);
    assert.match(JSON.stringify(down.body), /DI Decision did not answer/, 'a 500 is still "did not answer"');
  });

  it("OR-05: another organization's watched channel gets suggestions, and their buttons open the window", async () => {
    const c: Config = { ...cfg, suggest: { watch: ['C0X'], classifier: { apiKey: 'k', model: 'm' } } };
    const watched = { editable: true, read: () => ({ settings: { watch: ['C0X'] }, history: [] }), write: () => {} };
    const message = (team: string) => slackReq('/slack/events', JSON.stringify({ type: 'event_callback', team_id: team, event: { type: 'message', user: 'U1', channel: 'C0X', text: 'Checkout is broken, customers cannot pay since the release', ts: '1700000000.000200' } }));
    let deferred = 0;
    const w = world(c);
    w.deps.settings = () => watched;
    w.deps.defer = () => void deferred++;
    await handle(message('T0GLOBEX'), c, w.deps);
    assert.equal(deferred, 1, 'globex: the message is judged in its own watched channel');

    const b = world(c);
    const value = JSON.stringify({ link: 'https://ws.slack.com/x', candidate: { title: 't', who: 'w', cannot: 'c', impact: 'i' } });
    await handle(interaction({ type: 'block_actions', team: { id: 'T0GLOBEX' }, trigger_id: 'trig', actions: [{ action_id: SUGGEST_REPORT_ACTION, value }] }), c, b.deps);
    assert.equal(views(b).length, 1, 'the report window opens');
    assert.deepEqual(b.slackTokens(), ['xoxb-globex-secret']);
  });
});
