import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { handle, type Config, type Deps, type Request } from '../src/app.ts';
import { DECISION_MODAL, RECORD_DECISION_CALLBACK, decisionEvent, decisionModal, parseDecision, threadReply } from '../src/decision.ts';
import { slackSignature } from '../src/slack.ts';
import { SUGGEST_DECISION_ACTION, looksLikeDecision, suggestionBlocks, parseSuggestion } from '../src/suggest.ts';
import { violations } from './schema.ts';

const SLACK = 'slack-signing-test';
const NOW = new Date('2026-12-06T10:00:00Z');
const TS = String(NOW.getTime() / 1000);
const read = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
const eventSchema = read('contract/event.schema.json');
const cfg: Config = { slackSigningSecret: SLACK, slackBotToken: 'xoxb-test', definition: { url: 'https://definition.example.com', secret: 'di' }, workspaces: {}, pdi: { url: 'https://pdi.example.com', secret: 'p' }, suggest: { watch: ['C0WATCH'], classifier: { apiKey: 'k', model: 'm' } } };
const state = { team: 'T0TEAM', channel: 'C0WATCH', ts: '1700000000.000100', link: 'https://acme.slack.com/archives/C0WATCH/p1700000000000100' };
const draft = { statement: 'Cards that expire this month are accepted until month end', why: 'The bank honours them' };

describe('the decision event', () => {
  it('matches the contract, for a typed decision and for an edited suggestion', () => {
    for (const s of [state, { ...state, draft }]) {
      const e = decisionEvent({ windowId: 'V1', occurredAt: NOW, decision: { ...draft, why: 'Changed' }, state: s, decidedBy: 'Ola Nowak', decidedById: 'sub-ola' });
      assert.deepEqual(violations(eventSchema.$defs.decision_recorded, e.payload), []);
      assert.equal(e.contract_version, read('contract/contract.json').version);
      assert.equal(e.payload.origin.app, 'di-channels');
    }
  });

  it('says who drafted it and whether the person changed it', () => {
    const make = (s: object, d = draft) => decisionEvent({ windowId: 'V1', occurredAt: NOW, decision: d, state: { ...state, ...s }, decidedBy: 'Ola' }).payload as any;
    assert.equal(make({}).drafted_by, 'human');
    assert.equal('draft_edited' in make({}), false);
    assert.deepEqual([make({ draft }).drafted_by, make({ draft }).draft_edited], ['ai', false]);
    assert.equal(make({ draft }, { ...draft, why: 'Other' }).draft_edited, true);
  });

  it('the origin is the thread, so a repeat of the same window keeps one decision', () => {
    const e = decisionEvent({ windowId: 'V1', occurredAt: NOW, decision: draft, state, decidedBy: 'Ola' });
    assert.deepEqual(e.payload.origin, { app: 'di-channels', scope: 'slack/T0TEAM', local_id: 'C0WATCH/1700000000.000100', url: state.link });
  });
});

describe('the gate and the suggestion', () => {
  it('sees a decision by its words', () => {
    assert.ok(looksLikeDecision('We decided to go with Postgres for the ledger'));
    assert.ok(looksLikeDecision('Ustaliliśmy, że karty wygasające przyjmujemy do końca miesiąca'));
  });

  it('carries the decision and where it was said in the button', () => {
    const blocks = suggestionBlocks({ link: state.link, decision: draft, at: { channel: state.channel, ts: state.ts } }) as any[];
    assert.equal(blocks[1].elements[0].action_id, SUGGEST_DECISION_ACTION);
    assert.deepEqual(parseSuggestion(blocks[1].elements[0].value)?.decision, draft);
    assert.equal(parseSuggestion(JSON.stringify({ link: state.link, decision: draft })), null, 'without its place it is refused');
  });
});

interface Sent { url: string; body: string }
function world(pdi: { status: number; body: unknown } | 'down' = { status: 200, body: { status: 'recorded', item: null, decision: 'DEC-7' } }) {
  const sent: Sent[] = [];
  const logs: string[] = [];
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), body: String(init?.body ?? '') });
    if (String(url).startsWith('https://pdi.example.com/')) {
      if (pdi === 'down') throw new Error('refused');
      return new Response(JSON.stringify(pdi.body), { status: pdi.status });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  const later: Promise<unknown>[] = [];
  const deps: Deps = { fetch: fakeFetch, now: () => NOW, defer: (work) => void later.push(work), log: (m) => void logs.push(m), seen: new Set() };
  return { sent, logs, deps, settle: () => Promise.all(later) };
}
const signed = (body: string): Request => ({ method: 'POST', path: '/slack/interactions', headers: { 'x-slack-request-timestamp': TS, 'x-slack-signature': slackSignature(SLACK, TS, body) }, body });
const form = (payload: unknown) => new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
const values = (v: Record<string, string>) => Object.fromEntries(Object.entries(v).map(([k, value]) => [k, { value: { value } }]));
const submit = (v: Record<string, string>, s: object = state) => ({ type: 'view_submission', team: { id: 'T0TEAM' }, user: { id: 'U1', name: 'ola' }, view: { id: 'V9', callback_id: DECISION_MODAL, private_metadata: JSON.stringify(s), state: { values: values(v) } } });

describe('Save a decision in Slack', () => {
  it('the shortcut opens an empty window with the message as the place', async () => {
    const w = world();
    await handle(signed(form({ type: 'message_action', callback_id: RECORD_DECISION_CALLBACK, trigger_id: 't', team: { id: 'T0TEAM', domain: 'acme' }, channel: { id: 'C0WATCH' }, message: { ts: '1700000000.000100' } })), cfg, w.deps);
    const view = JSON.parse(w.sent[0]!.body).view;
    assert.equal(view.callback_id, DECISION_MODAL);
    assert.deepEqual(JSON.parse(view.private_metadata), { team: 'T0TEAM', channel: 'C0WATCH', ts: '1700000000.000100', link: state.link });
    assert.ok(!view.blocks.some((b: any) => b.element?.initial_value));
  });

  it('"Save decision" under a suggestion opens it prefilled, then removes the suggestion', async () => {
    const w = world();
    const value = JSON.stringify({ link: state.link, decision: draft, at: { channel: state.channel, ts: state.ts } });
    await handle(signed(form({ type: 'block_actions', trigger_id: 't', team: { id: 'T0TEAM' }, user: { id: 'U1' }, response_url: 'https://hooks.slack.com/actions/T/1/a', actions: [{ action_id: SUGGEST_DECISION_ACTION, value }] })), cfg, w.deps);
    const view = JSON.parse(w.sent[0]!.body).view;
    assert.equal(view.blocks.find((b: any) => b.block_id === 'statement').element.initial_value, draft.statement);
    assert.equal(JSON.parse(view.private_metadata).draft.why, draft.why);
    assert.equal(w.sent.filter((s) => s.url.startsWith('https://hooks.slack.com/')).length, 1);
  });

  it('records the decision in pdi as the person who pressed Save, and shows the number', async () => {
    const w = world();
    const res = await handle(signed(form(submit({ statement: draft.statement, why: draft.why }, { ...state, draft }))), cfg, w.deps);
    const event = JSON.parse(w.sent.find((s) => s.url === 'https://pdi.example.com/events/di-channels')!.body);

    assert.match(JSON.stringify(res.body), /Saved as DEC-7/);
    assert.equal(event.type, 'decision.recorded');
    assert.equal(event.payload.decided_by, 'ola');
    assert.equal(event.payload.draft_edited, false);
    assert.ok(w.logs.every((l) => !l.includes(draft.statement)), 'the log never holds the decision');
  });

  it('answers in the thread with the number and the link to the decision page', async () => {
    const w = world({ status: 200, body: { status: 'recorded', item: null, decision: 'DEC-7', decision_url: 'https://pdi.example.com/decisions/DEC-7' } });
    await handle(signed(form(submit({ statement: draft.statement, why: draft.why }))), cfg, w.deps);
    await w.settle();
    const post = w.sent.find((s) => s.url === 'https://slack.com/api/chat.postMessage');
    const reply = JSON.parse(post!.body);

    assert.equal(reply.channel, state.channel);
    assert.equal(reply.thread_ts, state.ts);
    assert.equal(reply.text, `<@U1> recorded this as <https://pdi.example.com/decisions/DEC-7|DEC-7> in DI Decision: ${draft.statement}`);
    assert.ok(w.logs.every((l) => !l.includes(draft.statement)), 'the log never holds the decision');
  });

  it('answers in the thread once: a repeated window and pdi without a console link', async () => {
    const repeat = world({ status: 200, body: { status: 'duplicate', item: null, decision: 'DEC-7', decision_url: 'https://pdi.example.com/decisions/DEC-7' } });
    await handle(signed(form(submit({ statement: 'S', why: 'W' }))), cfg, repeat.deps);
    await repeat.settle();
    assert.ok(!repeat.sent.some((s) => s.url.endsWith('/chat.postMessage')));

    const plain = world({ status: 200, body: { status: 'recorded', item: null, decision: 'DEC-8', decision_url: 'javascript:alert(1)' } });
    await handle(signed(form(submit({ statement: 'S', why: 'W' }))), cfg, plain.deps);
    await plain.settle();
    assert.match(JSON.parse(plain.sent.find((s) => s.url.endsWith('/chat.postMessage'))!.body).text, /recorded this as DEC-8 in DI Decision: S$/);
  });

  it('logs a reply Slack refused, without its text', async () => {
    const w = world();
    const failing = w.deps.fetch;
    w.deps.fetch = (async (url: string | URL, init?: RequestInit) => (String(url).endsWith('/chat.postMessage') ? new Response(JSON.stringify({ ok: false, error: 'not_in_channel' })) : failing(url, init))) as typeof fetch;
    await handle(signed(form(submit({ statement: draft.statement, why: draft.why }))), cfg, w.deps);
    await w.settle();
    assert.ok(w.logs.includes('decision: could not reply in the thread: not_in_channel'));
  });

  it('keeps the window open when pdi does not answer, and shows pdi\'s refusal', async () => {
    for (const [pdi, text] of [['down', /did not answer/], [{ status: 400, body: { error: 'zły origin' } }, /did not accept/]] as const) {
      const res = await handle(signed(form(submit({ statement: 'S', why: 'W' }))), cfg, world(pdi).deps);
      assert.match((res.body as any).errors.statement, text);
    }
  });

  it('refuses an empty field before calling pdi, and a window without its place', async () => {
    const w = world();
    const empty = await handle(signed(form(submit({ statement: ' ', why: 'W' }))), cfg, w.deps);
    const lost = await handle(signed(form(submit({ statement: 'S', why: 'W' }, { team: 'T0TEAM' }))), cfg, w.deps);

    assert.deepEqual(Object.keys((empty.body as any).errors), ['statement']);
    assert.match((lost.body as any).errors.statement, /link is missing/);
    assert.equal(w.sent.length, 0);
  });
});

describe('the thread reply', () => {
  it('escapes Slack control characters and shortens a long statement', () => {
    const text = threadReply({ decision: 'DEC-1', statement: `<!channel> A & B ${'x'.repeat(400)}`, user: '' });
    assert.ok(text.startsWith('Recorded as DEC-1 in DI Decision: &lt;!channel&gt; A &amp; B '));
    assert.ok(text.endsWith('…'));
    assert.ok(!text.includes('<!channel>'));
  });
});

describe('the window fields', () => {
  it('stay within the limits of the model and of the window', () => {
    const fields = decisionModal({ ...state, draft }).blocks.filter((b: any) => b.type === 'input') as any[];
    assert.deepEqual(fields.map((f) => f.element.max_length), [500, 1000]);
  });
});
