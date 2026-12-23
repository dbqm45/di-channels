import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { handle, SETTINGS_PATH, type Config, type Deps, type Request } from '../src/app.ts';
import { configFrom } from '../src/config.ts';
import { diSignature } from '../src/definition.ts';
import { DEFAULTS, MANIFEST_SCOPES, SETTINGS_DIR, SETTINGS_FILE, fileSettings, moveSettings, noSettings, organizationSettings, settingsPath, settingsProblems, type SettingsStore } from '../src/settings.ts';
import { deliverAt, pdiSignature } from '../src/waiting.ts';
import { slackSignature } from '../src/slack.ts';

// Admin Console AC4 (contract 0.37.0, channels-settings): the console reads and changes DI Channels' notification
// rules; DI Channels keeps them in its state directory, the environment wins, and every message reads them again.

const SECRET = 'console-admin-secret-0123456789abcdef';
const NOW = new Date('2026-12-08T10:00:00Z'); // Tuesday 11:00 in Warsaw
const TS = String(NOW.getTime() / 1000);
const PDI = 'pdi-channels-test';
const OLA = { name: 'Ola Nowak', id: '4f1c2a7e-0b1d-4c8e-9a51-2d3e4f5a6b7c' };
const schema = JSON.parse(readFileSync(new URL('../contract/channels-settings.schema.json', import.meta.url), 'utf8'));

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'di-channels-settings-'));
  dirs.push(d);
  return d;
};

const base: Config = {
  organization: 'acme',
  slackSigningSecret: 'slack',
  slackBotToken: 'xoxb-test',
  definition: { url: 'https://definition.example.com', secret: 'di' },
  workspaces: {},
  suiteAdmin: { secret: SECRET, organization: 'acme' },
  waiting: { secret: PDI },
  suite: { issuer: 'https://id.example.com/realms/suite', clientId: 'di-channels', clientSecret: 's', identityUrl: 'https://identity.example.com' },
  pdi: { url: 'https://pdi.example.com', secret: 'p' },
  suggest: { classifier: { apiKey: 'sk-test', model: 'claude-haiku-5-5' } },
};

function world(store: SettingsStore = fileSettings(tempDir(), () => {}), opts: { scopes?: string | null; auth?: unknown; now?: Date } = {}) {
  const calls: { url: string; body: string }[] = [];
  const logs: string[] = [];
  const work: Promise<unknown>[] = [];
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: String(init?.body ?? '') });
    if (String(url) === 'https://slack.com/api/auth.test') {
      const headers: Record<string, string> = {};
      const scopes = opts.scopes === undefined ? MANIFEST_SCOPES.join(',') : opts.scopes;
      if (scopes !== null) headers['x-oauth-scopes'] = scopes;
      return new Response(JSON.stringify(opts.auth ?? { ok: true, team: 'Acme', user_id: 'U0BOT' }), { status: 200, headers });
    }
    if (String(url).startsWith('https://api.anthropic.com/')) return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ kind: 'problem', title: 'Checkout fails', who: 'Customers', cannot: 'Pay', impact: 'Lost orders' }) }] }));
    return new Response(JSON.stringify({ ok: true, channel: { id: 'D0DM' } }), { status: 200 });
  }) as typeof fetch;
  const deps: Deps = {
    fetch: fakeFetch,
    now: () => opts.now ?? NOW,
    defer: (w) => void work.push(w),
    log: (m) => void logs.push(m),
    seen: new Set(),
    settings: () => store,
    slackUserOf: async (id) => (id === OLA.id ? 'U0OLA' : null),
  };
  return { calls, logs, deps, store, settle: () => Promise.all(work) };
}

const consoleReq = (method: string, body = '', query = 'organization=acme', sign = SECRET, ts = TS): Request => ({
  method,
  path: SETTINGS_PATH,
  query,
  headers: { 'x-di-timestamp': ts, 'x-di-signature': diSignature(sign, ts, `${method}.${SETTINGS_PATH}?${query}.${body}`) },
  body,
});
const put = (w: ReturnType<typeof world>, update: unknown, cfg = base) => {
  const body = JSON.stringify(update);
  return handle(consoleReq('PUT', body), cfg, w.deps);
};
const change = (settings: Record<string, unknown>, baseAt: string | null = null) => ({ settings, base: baseAt, by: OLA, what: 'quiet hours' });

/** The part of JSON Schema the contract uses here: enough to check an answer against `$defs.state`. */
function violations(s: any, v: any, path = '$'): string[] {
  if (s.$ref) {
    const name = String(s.$ref).replace('#/$defs/', '');
    return violations({ ...schema.$defs[name], ...Object.fromEntries(Object.entries(s).filter(([k]) => k !== '$ref')) }, v, path);
  }
  if (s.oneOf) return (s.oneOf as any[]).filter((o) => violations(o, v, path).length === 0).length === 1 ? [] : [`${path} matches not exactly one`];
  if (s.enum && !s.enum.includes(v)) return [`${path} not in enum`];
  const out: string[] = [];
  const t = s.type;
  if (t === 'null' && v !== null) return [`${path} not null`];
  if (t === 'boolean' && typeof v !== 'boolean') return [`${path} not boolean`];
  if (t === 'integer' && !(Number.isInteger(v) && v >= (s.minimum ?? -Infinity) && v <= (s.maximum ?? Infinity))) return [`${path} not an integer in range`];
  if (t === 'string') {
    if (typeof v !== 'string') return [`${path} not string`];
    if ((s.minLength && v.length < s.minLength) || (s.maxLength && v.length > s.maxLength)) out.push(`${path} length`);
    if (s.pattern && !new RegExp(s.pattern).test(v)) out.push(`${path} pattern`);
  }
  if (t === 'array') {
    if (!Array.isArray(v)) return [`${path} not array`];
    if (s.maxItems !== undefined && v.length > s.maxItems) out.push(`${path} too many`);
    if (s.uniqueItems && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) out.push(`${path} not unique`);
    v.forEach((x, i) => out.push(...violations(s.items, x, `${path}[${i}]`)));
  }
  if (t === 'object') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return [`${path} not object`];
    for (const k of s.required ?? []) if (!(k in v)) out.push(`${path}.${k} required`);
    for (const [k, x] of Object.entries(v)) out.push(...(s.properties?.[k] ? violations(s.properties[k], x, `${path}.${k}`) : [`${path}.${k} not allowed`]));
  }
  return out;
}

describe('the settings route', () => {
  it('CS-01: off without SUITE_ADMIN_SECRET; refused without the console signature over method, path and body', async () => {
    const w = world();
    const { suiteAdmin: _, ...off } = base;
    assert.equal((await handle(consoleReq('GET'), off, w.deps)).status, 404);
    assert.equal((await handle(consoleReq('GET', '', 'organization=acme', 'another-secret-0123456789abcdefghij'), base, w.deps)).status, 401);
    const connectionsStyle = { ...consoleReq('GET'), headers: { 'x-di-timestamp': TS, 'x-di-signature': diSignature(SECRET, TS, `${SETTINGS_PATH}?organization=acme`) } };
    assert.equal((await handle(connectionsStyle, base, w.deps)).status, 401);
    const replayed = { ...consoleReq('GET'), method: 'PUT', body: JSON.stringify(change({})) };
    assert.equal((await handle(replayed, base, w.deps)).status, 401);
    assert.equal((await handle(consoleReq('GET', '', 'organization=acme', SECRET, String(NOW.getTime() / 1000 - 600)), base, w.deps)).status, 401);
    assert.equal((await handle(consoleReq('GET', '', 'organization=Acme!'), base, w.deps)).status, 400);
    assert.equal((await handle(consoleReq('GET', '', 'organization=globex'), base, w.deps)).status, 404);
  });

  it('CS-02: without a file the defaults, editable, with the Slack installation; the answer is the contract state', async () => {
    const w = world(undefined, { scopes: 'commands,chat:write,im:write,users:read' });
    const res = await handle(consoleReq('GET'), base, w.deps);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      organization: 'acme',
      settings: DEFAULTS,
      managed: [],
      editable: true,
      slack: { state: 'connected', team: 'Acme', missing_scopes: ['users:read.email', 'channels:history'], source: 'env' },
      history: [],
    });
    assert.deepEqual(violations({ $ref: '#/$defs/state' }, res.body), []);
    const call = w.calls.find((c) => c.url === 'https://slack.com/api/auth.test');
    assert.ok(call, 'asks Slack who the token is');
  });

  it('CS-03: a change is written with its time and author; a change from an old view is 409', async () => {
    const w = world();
    const update = change({ quiet_hours: { from: 19, until: 7, weekends: false, time_zone: 'Europe/London' }, approver: OLA, watch: ['C0ABC'], suggestions: { problems: true, decisions: false } });
    assert.deepEqual(violations({ $ref: '#/$defs/update' }, update), []);
    const res = await put(w, update);
    assert.equal(res.status, 200);
    const body = res.body as any;
    assert.equal(body.settings.updated_at, '2026-12-08T10:00:00Z');
    assert.deepEqual(body.settings.approver, OLA);
    assert.deepEqual(body.history, [{ at: '2026-12-08T10:00:00Z', by: 'Ola Nowak', what: 'quiet hours' }]);
    assert.deepEqual(violations({ $ref: '#/$defs/state' }, body), []);
    assert.match(w.logs.join('\n'), /settings changed from the admin console: quiet_hours, approver, watch, suggestions/);
    assert.doesNotMatch(w.logs.join('\n'), /Ola/);
    // Another console view still based on "no file" loses; one based on the new time wins, with a later time.
    assert.equal((await put(w, change({ watch: [] }))).status, 409);
    const again = await put(w, change({ watch: [] }, '2026-12-08T10:00:00Z'));
    assert.equal(again.status, 200);
    assert.equal((again.body as any).settings.updated_at, '2026-12-08T10:00:01Z');
    assert.deepEqual((again.body as any).settings.quiet_hours, DEFAULTS.quiet_hours, 'a field left out is the default again');
    assert.equal((again.body as any).history.length, 2);
  });

  it('CS-04: a field set in the environment is managed: shown, and a change to it is 403', async () => {
    const w = world();
    const cfg: Config = { ...base, waiting: { secret: PDI, approver: 'U0ENV', timeZone: 'Europe/Berlin' }, suggest: { watch: ['C0ENV'], classifier: base.suggest!.classifier } };
    const res = await handle(consoleReq('GET'), cfg, w.deps);
    const body = res.body as any;
    assert.deepEqual(body.managed, ['quiet_hours', 'approver', 'watch']);
    assert.deepEqual(body.settings.quiet_hours, { from: 18, until: 8, weekends: true, time_zone: 'Europe/Berlin' });
    assert.equal(body.settings.approver, null, 'a Slack id from the environment has no suite person to show');
    assert.deepEqual(body.settings.watch, ['C0ENV']);
    const refused = await put(w, change({ approver: OLA }), cfg);
    assert.equal(refused.status, 403);
    assert.match((refused.body as any).error, /approver/);
    assert.equal((await put(w, change({ suggestions: { problems: false, decisions: true } }), cfg)).status, 200);
  });

  it('CS-05: wrong settings are 422 with what is wrong; a broken body is 400', async () => {
    const w = world();
    const bad = await put(w, change({ quiet_hours: { from: 24, until: 8, weekends: true, time_zone: 'Europe/Warsaw' }, approver: { ...OLA, email: 'ola@example.com' }, watch: ['G0PRIVATE'] }));
    assert.equal(bad.status, 422);
    assert.equal((bad.body as any).problems.length, 3);
    assert.equal((await put(w, change({ quiet_hours: { from: 18, until: 8, weekends: true, time_zone: 'Mars/Base' } }))).status, 422);
    assert.equal((await put(w, change({ colour: 'red' }))).status, 422);
    const { suite: _s, ...noSuite } = base;
    assert.match(JSON.stringify((await put(w, change({ approver: OLA }), noSuite)).body), /suite link/);
    const { suggest: _g, ...noModel } = base;
    assert.match(JSON.stringify((await put(w, change({ watch: ['C0ABC'] }), noModel)).body), /ANTHROPIC_API_KEY/);
    assert.equal((await handle(consoleReq('PUT', 'not json'), base, w.deps)).status, 400);
    assert.equal((await put(w, { settings: {}, base: null, by: { name: 'Ola' }, what: 'x' })).status, 400);
    assert.equal(existsFile(w), false, 'nothing refused is written');
  });

  it('CS-06: without the state directory the console only looks', async () => {
    const w = world(noSettings());
    const res = await handle(consoleReq('GET'), base, w.deps);
    assert.equal((res.body as any).editable, false);
    assert.match((res.body as any).reason, /DI_CHANNELS_STATE_DIR/);
    assert.equal((await put(w, change({}))).status, 403);
  });

  it('CS-07: Slack refusing the token is expired; Slack not answering is unknown', async () => {
    const expired = await handle(consoleReq('GET'), base, world(undefined, { auth: { ok: false, error: 'token_revoked' } }).deps);
    assert.deepEqual((expired.body as any).slack, { state: 'expired', missing_scopes: [], source: 'env' });
    const w = world();
    w.deps.fetch = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    assert.deepEqual(((await handle(consoleReq('GET'), base, w.deps)).body as any).slack, { state: 'unknown', missing_scopes: [], source: 'env' });
  });

  it('CS-08: a broken file counts as no file and is logged; the next change replaces it', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, SETTINGS_FILE), '{ not json');
    const logs: string[] = [];
    const w = world(fileSettings(dir, (m) => void logs.push(m)));
    assert.deepEqual(((await handle(consoleReq('GET'), base, w.deps)).body as any).settings, DEFAULTS);
    assert.match(logs.join('\n'), /cannot be read, the defaults apply/);
    assert.equal((await put(w, change({ watch: ['C0ABC'] }))).status, 200);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, SETTINGS_FILE), 'utf8')).settings, { watch: ['C0ABC'] });
  });
});

const existsFile = (w: ReturnType<typeof world>) => w.store.read().updated_at !== undefined;

describe('the settings in force', () => {
  const waitingMsg = (now: Date) => {
    const body = JSON.stringify({ id: 'waiting-1', type: 'gate.waiting', item: 'evt-1', kind: 'gate', summary: 'Plan ready', due: '2026-12-15', business_days: 5, where: 'sdlc open' });
    const ts = String(Math.floor(now.getTime() / 1000));
    return { method: 'POST', path: '/pdi/waiting', headers: { 'x-pdi-timestamp': ts, 'x-pdi-signature': pdiSignature(PDI, ts, body) }, body };
  };

  it('CS-09: the approver from the settings gets "waiting for you"; with nobody set nothing is sent', async () => {
    const w = world();
    const none = await handle(waitingMsg(NOW), base, w.deps);
    assert.deepEqual(none.body, { delivered: 'no_approver' });
    assert.match(w.logs.join('\n'), /no approver set/);
    await put(w, change({ approver: OLA }));
    const sent = await handle(waitingMsg(NOW), { ...base }, { ...w.deps, seen: new Set() });
    assert.deepEqual(sent.body, { delivered: 'now' });
    assert.ok(w.calls.some((c) => c.url.endsWith('conversations.open') && c.body.includes('U0OLA')));
  });

  it('CS-10: quiet hours from the settings hold a message, read again for every message', async () => {
    const w = world();
    await put(w, change({ approver: OLA }));
    assert.deepEqual((await handle(waitingMsg(NOW), base, { ...w.deps, seen: new Set() })).body, { delivered: 'now' });
    await put(w, change({ approver: OLA, quiet_hours: { from: 9, until: 14, weekends: true, time_zone: 'Europe/Warsaw' } }, '2026-12-08T10:00:00Z'));
    assert.deepEqual((await handle(waitingMsg(NOW), base, { ...w.deps, seen: new Set() })).body, { delivered: 'scheduled', at: '2026-12-08T13:00:00.000Z' });
  });

  it('CS-11: watched channels and the two suggestion switches come from the settings', async () => {
    const event = (channel: string, text: string) => {
      const body = JSON.stringify({ type: 'event_callback', team_id: 'T0', event: { type: 'message', channel, user: 'U0A', text, ts: '1700000000.000100' } });
      const ts = TS;
      return { method: 'POST', path: '/slack/events', headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': slackSignature('slack', ts, body) }, body };
    };
    const problem = 'Customers cannot finish the order, checkout just fails for everyone';
    const w = world();
    await handle(event('C0ABC', problem), base, w.deps);
    await w.settle();
    assert.equal(w.calls.filter((c) => c.url.startsWith('https://api.anthropic.com/')).length, 0, 'no channel watched by default');
    await put(w, change({ watch: ['C0ABC'], suggestions: { problems: false, decisions: true } }));
    await handle(event('C0ABC', problem), base, w.deps);
    await w.settle();
    assert.equal(w.calls.filter((c) => c.url.startsWith('https://api.anthropic.com/')).length, 0, 'problem suggestions off: not even the model is asked');
    await put(w, change({ watch: ['C0ABC'], suggestions: { problems: true, decisions: true } }, '2026-12-08T10:00:00Z'));
    await handle(event('C0ABC', `${problem}!`), base, { ...w.deps, seen: new Set() });
    await w.settle();
    assert.equal(w.calls.filter((c) => c.url.startsWith('https://api.anthropic.com/')).length, 1);
    assert.ok(w.calls.some((c) => c.url.endsWith('chat.postEphemeral')));
  });

  it('CS-12: quiet hours of any shape: none on working days, within one day, without weekends', () => {
    const at = (iso: string, q: object) => deliverAt(new Date(iso), { ...DEFAULTS.quiet_hours, ...q })?.toISOString() ?? null;
    assert.equal(at('2026-12-08T22:00:00Z', { from: 0, until: 0 }), null); // Tue 23:00, no quiet on working days
    assert.equal(at('2026-12-12T10:00:00Z', { from: 0, until: 0 }), '2026-12-13T23:00:00.000Z'); // Sat → Mon 0:00
    assert.equal(at('2026-12-08T11:30:00Z', { from: 12, until: 14 }), '2026-12-08T13:00:00.000Z'); // Tue 12:30 → 14:00
    assert.equal(at('2026-12-12T10:00:00Z', { weekends: false }), null); // Sat 11:00 is not quiet without weekends
    assert.equal(at('2026-12-12T20:00:00Z', { weekends: false }), '2026-12-13T07:00:00.000Z'); // Sat 21:00 → Sun 8:00
  });
});

describe('settings, manifest and configuration', () => {
  it('CS-13: the scopes compared are the manifest bot scopes', () => {
    const manifest = readFileSync(new URL('../slack/manifest.yaml', import.meta.url), 'utf8');
    const bot = manifest.split('bot:\n')[1]!.split('\nsettings:')[0]!;
    assert.deepEqual([...bot.matchAll(/^\s+- ([a-z:.]+)/gm)].map((m) => m[1]), MANIFEST_SCOPES);
  });

  it('CS-14: the example of the pinned contract passes the settings check', () => {
    const example = JSON.parse(readFileSync(new URL('../contract/examples/channels-settings.json', import.meta.url), 'utf8'));
    assert.ok('settings' in settingsProblems(example));
    assert.deepEqual(violations(schema, example), []);
  });

  it('CS-15: SUITE_ADMIN_SECRET needs the organization, 32 characters and its own value', () => {
    const env = { SLACK_SIGNING_SECRET: 's', SLACK_BOT_TOKEN: 'x', DI_DEFINITION_URL: 'https://d.example.com', CI_CHANNELS_SIGNING_SECRET: 'c' };
    const other = 'connections-secret-0123456789abcdef';
    assert.deepEqual(configFrom({ ...env, SUITE_ADMIN_SECRET: SECRET, SUITE_ORGANIZATION: 'acme' }).suiteAdmin, { secret: SECRET, organization: 'acme' });
    assert.equal(configFrom({ ...env, SUITE_ADMIN_SECRET: SECRET, SUITE_ORGANIZATION: 'acme' }).suiteConnections, undefined);
    assert.throws(() => configFrom({ ...env, SUITE_ADMIN_SECRET: SECRET }), /go together/);
    assert.throws(() => configFrom({ ...env, SUITE_ADMIN_SECRET: 'short', SUITE_ORGANIZATION: 'acme' }), /at least 32/);
    assert.throws(() => configFrom({ ...env, SUITE_ADMIN_SECRET: other, SUITE_CONNECTIONS_SECRET: other, SUITE_ORGANIZATION: 'acme' }), /must differ/);
    assert.throws(() => configFrom({ ...env, SUITE_ORGANIZATION: 'acme' }), /needs SUITE_CONNECTIONS_SECRET or SUITE_ADMIN_SECRET/);
  });
});

// Step 1 of docs/plan-wielodostepnosc.md: the settings of each organization in their own file; the old file becomes
// the default organization's; the console reaches only the organizations served.
describe('settings per organization', () => {
  const stored = (approver: typeof OLA) => ({ settings: { approver }, updated_at: '2026-12-01T10:00:00Z', history: [] });

  it("CS-12: each organization has its own file; one organization's settings are never another's", () => {
    const dir = tempDir();
    const stores = organizationSettings(dir, () => {});
    stores('acme').write(stored(OLA));
    assert.deepEqual(stores('acme').read().settings, { approver: OLA });
    assert.deepEqual(stores('globex').read(), { settings: {}, history: [] });
    assert.deepEqual(stores(undefined).read(), { settings: {}, history: [] }, 'nor the installation\'s own file');
    assert.ok(existsSync(join(dir, SETTINGS_DIR, 'acme.json')));
    assert.ok(!existsSync(join(dir, SETTINGS_FILE)));
  });

  it('CS-13: an organization that is not an alias never names a file', () => {
    for (const bad of ['../acme', 'acme/x', 'Acme', '', '.acme']) assert.throws(() => settingsPath('/state', bad), /alias/, bad);
    assert.equal(settingsPath('/state', 'acme'), join('/state', SETTINGS_DIR, 'acme.json'));
    assert.equal(settingsPath('/state', undefined), join('/state', SETTINGS_FILE));
  });

  it("CS-14: the old settings.json becomes the default organization's once, never over its own file", () => {
    const dir = tempDir();
    assert.equal(moveSettings(dir, 'acme'), 'none');
    writeFileSync(join(dir, SETTINGS_FILE), JSON.stringify(stored(OLA)));
    assert.equal(moveSettings(dir, 'acme'), 'moved');
    assert.ok(!existsSync(join(dir, SETTINGS_FILE)));
    assert.deepEqual(organizationSettings(dir, () => {})('acme').read().settings, { approver: OLA });
    assert.equal(moveSettings(dir, 'acme'), 'none', 'once');

    const other = { name: 'Jan Kowal', id: '0b1d4c8e-9a51-4f1c-2a7e-2d3e4f5a6b7c' };
    writeFileSync(join(dir, SETTINGS_FILE), JSON.stringify(stored(other)));
    assert.equal(moveSettings(dir, 'acme'), 'kept');
    assert.deepEqual(organizationSettings(dir, () => {})('acme').read().settings, { approver: OLA }, "the organization's own file wins");
    assert.ok(existsSync(join(dir, SETTINGS_FILE)), 'the old file stays, unread');
  });

  it('CS-15: the console reaches only the organizations served, and the messages use only their settings', async () => {
    const dir = tempDir();
    const w = world();
    w.deps.settings = organizationSettings(dir, () => {});
    const globex = (method: string, body = '') => handle(consoleReq(method, body, 'organization=globex'), base, w.deps);
    assert.equal((await globex('GET')).status, 404);
    assert.equal((await globex('PUT', JSON.stringify(change({ approver: OLA })))).status, 404);
    assert.ok(!existsSync(join(dir, SETTINGS_DIR, 'globex.json')), 'nothing written for an organization not served');

    // An approver in another organization's file never gets the served organization's messages.
    mkdirSync(join(dir, SETTINGS_DIR), { recursive: true });
    writeFileSync(join(dir, SETTINGS_DIR, 'globex.json'), JSON.stringify(stored(OLA)));
    const body = JSON.stringify({ id: 'waiting-2', type: 'gate.waiting', item: 'evt-2', kind: 'gate', summary: 'Plan ready', due: '2026-12-15', business_days: 5, where: 'sdlc open' });
    const waiting = () => ({ method: 'POST', path: '/pdi/waiting', headers: { 'x-pdi-timestamp': TS, 'x-pdi-signature': pdiSignature(PDI, TS, body) }, body });
    assert.deepEqual((await handle(waiting(), base, { ...w.deps, seen: new Set() })).body, { delivered: 'no_approver' });

    assert.equal((await put(w, change({ approver: OLA }))).status, 200);
    assert.ok(existsSync(join(dir, SETTINGS_DIR, 'acme.json')), "the console writes the served organization's file");
    assert.deepEqual((await handle(waiting(), base, { ...w.deps, seen: new Set() })).body, { delivered: 'now' });
  });

  it('CS-16: SUITE_ORGANIZATION is the default organization', () => {
    const env = { SLACK_SIGNING_SECRET: 's', SLACK_BOT_TOKEN: 'xoxb-1', DI_DEFINITION_URL: 'https://definition.example.com', CI_CHANNELS_SIGNING_SECRET: 'c' };
    assert.equal(configFrom({ ...env, SUITE_ADMIN_SECRET: SECRET, SUITE_ORGANIZATION: 'acme' }).organization, 'acme');
    assert.equal(configFrom(env).organization, undefined);
  });
});
