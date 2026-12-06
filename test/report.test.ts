import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { handle, type Config, type Deps, type Request } from '../src/app.ts';
import { configFrom } from '../src/config.ts';
import { CONTRACT_VERSION, REPORT_MODAL, REPORT_PROBLEM_CALLBACK, parseReport, reportEvent, reportModal } from '../src/report.ts';
import { slackSignature } from '../src/slack.ts';

const SLACK = 'slack-signing-test';
const PDI = 'pdi-channels-test';
const NOW = new Date('2026-12-06T09:30:00Z');
const TS = String(NOW.getTime() / 1000);
const read = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));

const cfg: Config = {
  slackSigningSecret: SLACK,
  slackBotToken: 'xoxb-test',
  definition: { url: 'https://definition.example.com', secret: 'di' },
  workspaces: {},
  pdi: { url: 'https://pdi.example.com', secret: PDI },
};

/** The part of JSON Schema the contract's `problem_reported` uses: required, additionalProperties, type, enum, length, pattern. */
function violations(schema: any, value: any, path = 'payload'): string[] {
  const out: string[] = [];
  if (schema.type === 'object') {
    for (const key of schema.required ?? []) if (!(key in value)) out.push(`${path}.${key} is required`);
    for (const [key, v] of Object.entries(value)) {
      if (!schema.properties?.[key]) out.push(`${path}.${key} is not in the contract`);
      else out.push(...violations(schema.properties[key], v, `${path}.${key}`));
    }
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') return [`${path} is not a string`];
    if (schema.enum && !schema.enum.includes(value)) out.push(`${path} is not one of ${schema.enum.join('/')}`);
    if (schema.minLength && value.length < schema.minLength) out.push(`${path} is too short`);
    if (schema.maxLength && value.length > schema.maxLength) out.push(`${path} is too long`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) out.push(`${path} does not match ${schema.pattern}`);
  }
  return out;
}

const eventSchema = read('contract/event.schema.json');
const state = { team: 'T0TEAM', link: 'https://acme.slack.com/archives/C0123ABCD/p1700000000000100' };
const report = { title: 'Card expires mid-order', who: 'Customers with an expiring card', cannot: 'Finish the order', impact: 'Abandoned carts', workaround: 'Use another card' };
const values = (v: Record<string, string>) => Object.fromEntries(Object.entries(v).map(([k, value]) => [k, { value: { value } }]));

describe('the contract', () => {
  it('is the version this app builds events for, and the pinned one', () => {
    assert.equal(read('contract/contract.json').version, CONTRACT_VERSION);
    assert.equal(read('tools/contract-pin.json').version, CONTRACT_VERSION);
  });

  it('knows di-channels and problem.reported', () => {
    assert.ok(eventSchema.properties.source.enum.includes('di-channels'));
    assert.ok(eventSchema.properties.type.enum.includes('problem.reported'));
  });

  it('accepts the event this app builds, with and without a workaround and a suite person', () => {
    const base = { windowId: 'V0123', occurredAt: NOW, state, user: 'U012AB3CD' };
    for (const e of [reportEvent({ ...base, report }), reportEvent({ ...base, report: { ...report, workaround: undefined }, suiteId: 'sub-1' })]) {
      assert.deepEqual(violations(eventSchema.$defs.problem_reported, e.payload), []);
      assert.match(e.id, /^[A-Za-z0-9._-]{1,128}$/);
      assert.match(e.occurred_at, new RegExp(eventSchema.properties.occurred_at.pattern));
      assert.equal(e.contract_version, read('contract/contract.json').version);
    }
  });

  it('accepts its own example and refuses a payload that drifted from the contract', () => {
    assert.deepEqual(violations(eventSchema.$defs.problem_reported, read('contract/examples/event-problem.reported.json').payload), []);
    const drifted = { ...reportEvent({ windowId: 'V1', occurredAt: NOW, report, state, user: 'U1' }).payload, extra: 'x' };
    assert.deepEqual(violations(eventSchema.$defs.problem_reported, drifted), ['payload.extra is not in the contract']);
  });

  it('the modal fields stay within the contract limits', () => {
    const limits = eventSchema.$defs.problem_reported.properties;
    const fields = (reportModal(state).blocks as any[]).filter((b) => b.type === 'input');
    for (const f of fields) assert.equal(f.element.max_length, limits[f.block_id].maxLength, f.block_id);
  });
});

describe('the window', () => {
  it('refuses empty and too long fields, naming the block', () => {
    assert.deepEqual(Object.keys((parseReport(values({ title: ' ', who: 'a', cannot: 'b', impact: 'c' })) as any).errors), ['title']);
    assert.deepEqual(Object.keys((parseReport(values({ title: 't', who: 'a', cannot: 'b'.repeat(2001), impact: '' })) as any).errors).sort(), ['cannot', 'impact']);
  });

  it('keeps the person\'s words and drops an empty workaround', () => {
    const r = (parseReport(values({ title: ' t ', who: 'a', cannot: 'b', impact: 'c', workaround: '  ' })) as any).report;
    assert.deepEqual(r, { title: 't', who: 'a', cannot: 'b', impact: 'c' });
  });
});

interface Sent { url: string; headers: Record<string, string>; body: string }

function world(pdi: { status: number; body: unknown } | 'down' = { status: 202, body: { status: 'created', item: null, problem: 'PRB-12' } }) {
  const sent: Sent[] = [];
  const logs: string[] = [];
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body: String(init?.body ?? '') });
    if (String(url).startsWith('https://pdi.example.com/')) {
      if (pdi === 'down') throw new Error('connection refused');
      return new Response(JSON.stringify(pdi.body), { status: pdi.status });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  const deps: Deps = { fetch: fakeFetch, now: () => NOW, defer: () => undefined, log: (m) => void logs.push(m) };
  return { sent, logs, deps };
}

const signed = (body: string): Request => ({ method: 'POST', path: '/slack/interactions', headers: { 'x-slack-request-timestamp': TS, 'x-slack-signature': slackSignature(SLACK, TS, body) }, body });
const payloadBody = (payload: unknown) => new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
const submission = (v: Record<string, string>, extra: Record<string, unknown> = {}) => ({
  type: 'view_submission',
  team: { id: 'T0TEAM' },
  user: { id: 'U012AB3CD', name: 'ola' },
  view: { id: 'V0123', callback_id: REPORT_MODAL, private_metadata: JSON.stringify(state), state: { values: values(v) }, ...extra },
});
const filled = { title: report.title, who: report.who, cannot: report.cannot, impact: report.impact };

describe('Report a problem in Slack', () => {
  it('opens the window with the message link as the source', async () => {
    const w = world();
    const res = await handle(signed(payloadBody({ type: 'message_action', callback_id: REPORT_PROBLEM_CALLBACK, trigger_id: 't1', team: { id: 'T0TEAM', domain: 'acme' }, channel: { id: 'C0123ABCD' }, message: { text: 'secret words', ts: '1700000000.000100' } })), cfg, w.deps);
    const opened = JSON.parse(w.sent[0]!.body);

    assert.equal(res.status, 200);
    assert.equal(w.sent[0]!.url, 'https://slack.com/api/views.open');
    assert.equal(opened.view.callback_id, REPORT_MODAL);
    assert.deepEqual(JSON.parse(opened.view.private_metadata), state);
    assert.ok(!w.sent[0]!.body.includes('secret words'), 'the message text is not copied into the window');
  });

  it('says it is not set up when pdi is not configured', async () => {
    const w = world();
    await handle(signed(payloadBody({ type: 'message_action', callback_id: REPORT_PROBLEM_CALLBACK, trigger_id: 't1', team: { id: 'T0TEAM', domain: 'acme' }, channel: { id: 'C0123ABCD' }, message: { ts: '1700000000.000100' } })), { ...cfg, pdi: undefined }, w.deps);

    assert.match(w.sent[0]!.body, /not set up/);
  });

  it('sends a signed event to pdi and shows the PRB number', async () => {
    const w = world();
    const body = payloadBody(submission(filled));
    const res = await handle(signed(body), cfg, w.deps);
    const toPdi = w.sent.find((s) => s.url === 'https://pdi.example.com/events/di-channels')!;
    const event = JSON.parse(toPdi.body);

    assert.match(JSON.stringify(res.body), /Reported as PRB-12/);
    assert.equal(event.id, 'slack-T0TEAM-V0123');
    assert.equal(event.payload.reporter, 'slack:T0TEAM/U012AB3CD');
    assert.equal(event.payload.source_url, state.link);
    assert.equal(toPdi.headers['x-pdi-event'], 'problem.reported');
    const expected = `v1=${createHmac('sha256', PDI).update(`${toPdi.headers['x-pdi-timestamp']}.${toPdi.body}`).digest('hex')}`;
    assert.equal(toPdi.headers['x-pdi-signature'], expected);
    assert.ok(w.logs.every((l) => !l.includes(report.cannot) && !l.includes(report.title)), 'the log never holds the report');
  });

  it('sends the suite person as the reporter when di-identity knows them', async () => {
    const w = world();
    await handle(signed(payloadBody(submission(filled))), cfg, { ...w.deps, suitePerson: async () => ({ sub: 'sub-ola', name: 'Ola Nowak' }) });

    assert.equal(JSON.parse(w.sent.find((s) => s.url.startsWith('https://pdi.example.com'))!.body).payload.reporter, 'sub-ola');
  });

  it('a repeat of the same window is the same event id, and pdi\'s duplicate answer is shown', async () => {
    const w = world({ status: 200, body: { status: 'duplicate', item: null, problem: 'PRB-12' } });
    const first = await handle(signed(payloadBody(submission(filled))), cfg, w.deps);
    await handle(signed(payloadBody(submission(filled))), cfg, w.deps);
    const ids = w.sent.filter((s) => s.url.startsWith('https://pdi.example.com')).map((s) => JSON.parse(s.body).id);

    assert.match(JSON.stringify(first.body), /Already reported as PRB-12/);
    assert.equal(new Set(ids).size, 1);
  });

  it('keeps the window open with a clear message when pdi does not answer', async () => {
    const w = world('down');
    const res = await handle(signed(payloadBody(submission(filled))), cfg, w.deps);

    assert.equal((res.body as any).response_action, 'errors');
    assert.match((res.body as any).errors.title, /did not answer/);
  });

  it('shows what pdi refused, without the report', async () => {
    const w = world({ status: 400, body: { error: 'Zdarzenie niezgodne z kontraktem' } });
    const res = await handle(signed(payloadBody(submission(filled))), cfg, w.deps);

    assert.match((res.body as any).errors.title, /did not accept/);
  });

  it('refuses an incomplete window before calling pdi', async () => {
    const w = world();
    const res = await handle(signed(payloadBody(submission({ ...filled, who: '' }))), cfg, w.deps);

    assert.deepEqual(Object.keys((res.body as any).errors), ['who']);
    assert.equal(w.sent.length, 0);
  });

  it('refuses a request Slack did not sign', async () => {
    const w = world();
    const res = await handle({ ...signed(payloadBody(submission(filled))), headers: {} }, cfg, w.deps);

    assert.equal(res.status, 401);
    assert.equal(w.sent.length, 0);
  });
});

describe('configuration', () => {
  const base = { SLACK_SIGNING_SECRET: 's', SLACK_BOT_TOKEN: 'x', DI_DEFINITION_URL: 'https://d.example.com', CI_CHANNELS_SIGNING_SECRET: 'c' };

  it('turns reporting on with the pdi address and the shared secret together', () => {
    assert.deepEqual(configFrom({ ...base, PDI_URL: 'https://pdi.example.com/', PDI_DI_CHANNELS_SIGNING_SECRET: 'p' }).pdi, { url: 'https://pdi.example.com', secret: 'p' });
    assert.equal(configFrom(base).pdi, undefined);
    assert.throws(() => configFrom({ ...base, PDI_URL: 'https://pdi.example.com' }), /go together/);
    assert.throws(() => configFrom({ ...base, PDI_URL: 'http://pdi.example.com', PDI_DI_CHANNELS_SIGNING_SECRET: 'p' }), /https/);
  });
});
