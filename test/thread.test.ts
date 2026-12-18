import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { handle, type Config, type Deps, type Request } from '../src/app.ts';
import { slackSignature } from '../src/slack.ts';
import { SUGGEST_DECISION_ACTION, SUGGEST_DISMISS_ACTION, SUGGEST_REPORT_ACTION, parseSuggestion } from '../src/suggest.ts';
import { MAX_MESSAGES, SUMMARIZE_CALLBACK, rootAndNewest, summarize, summaryText, threadText } from '../src/thread.ts';
import { providerAsk } from '../src/model.ts';

const SLACK = 'slack-signing-test';
const NOW = new Date('2026-12-06T11:00:00Z');
const TS = String(NOW.getTime() / 1000);
const RESPONSE = 'https://hooks.slack.com/actions/T0TEAM/1/abc';
const cfg: Config = { slackSigningSecret: SLACK, slackBotToken: 'xoxb-test', definition: { url: 'https://definition.example.com', secret: 'di' }, workspaces: {}, pdi: { url: 'https://pdi.example.com', secret: 'p' }, suggest: { watch: ['C0WATCH'], classifier: { apiKey: 'k', model: 'm' } } };
const modelSays = (obj: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });
const FOUND = modelSays({ summary: 'The team compared two databases and chose Postgres; checkout also fails for expiring cards.', decision: { statement: 'Use Postgres for the ledger', why: 'Team knows it' }, problem: { title: 'Checkout fails', who: 'Customers', cannot: 'Finish the order', impact: 'Lost orders' } });
const REPLIES = { ok: true, messages: [{ user: 'U1', text: 'Postgres or MySQL for the ledger?', ts: '1.1' }, { user: 'U2', text: 'We decided: Postgres, the team knows it', ts: '1.2' }, { bot_id: 'B1', text: 'bot noise', ts: '1.3' }] };

function world(opts: { replies?: unknown | ((form: URLSearchParams) => unknown); model?: { status: number; body: unknown } | 'down' } = {}) {
  const sent: { url: string; body: string }[] = [];
  const logs: string[] = [];
  const work: Promise<unknown>[] = [];
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), body: String(init?.body ?? '') });
    if (String(url).endsWith('/conversations.replies')) {
      const replies = typeof opts.replies === 'function' ? opts.replies(new URLSearchParams(String(init?.body ?? ''))) : (opts.replies ?? REPLIES);
      return new Response(JSON.stringify(replies), { status: 200 });
    }
    if (String(url).startsWith('https://api.anthropic.com/')) {
      if (opts.model === 'down') throw new Error('offline');
      const m = opts.model ?? { status: 200, body: FOUND };
      return new Response(JSON.stringify(m.body), { status: m.status });
    }
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  const deps: Deps = { fetch: fakeFetch, now: () => NOW, defer: (w) => void work.push(w), log: (m) => void logs.push(m), seen: new Set() };
  return { sent, logs, deps, settle: () => Promise.all(work) };
}
const signed = (body: string): Request => ({ method: 'POST', path: '/slack/interactions', headers: { 'x-slack-request-timestamp': TS, 'x-slack-signature': slackSignature(SLACK, TS, body) }, body });
const shortcut = (message: Record<string, unknown> = { ts: '1.1' }) => new URLSearchParams({ payload: JSON.stringify({ type: 'message_action', callback_id: SUMMARIZE_CALLBACK, trigger_id: 't', response_url: RESPONSE, team: { id: 'T0TEAM', domain: 'acme' }, channel: { id: 'C0ANY' }, user: { id: 'U9' }, message }) }).toString();
const answers = (w: ReturnType<typeof world>) => w.sent.filter((s) => s.url === RESPONSE).map((s) => JSON.parse(s.body));

describe('the thread text', () => {
  it('keeps people only, oldest first, clipped, and marks the author by id', () => {
    const t = threadText([{ user: 'U1', text: ' hello ' }, { bot_id: 'B', text: 'noise' }, { user: 'U2', text: 'x'.repeat(2000) }, { user: 'U3', text: '  ' }]);
    const lines = t.split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^<message from="U1">hello<\/message>$/);
    assert.ok(lines[1]!.length < 700);
  });
  it('stops at the message and size limits', () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ user: 'U1', text: `m${i}` }));
    assert.equal(threadText(many).split('\n').length, MAX_MESSAGES);
    assert.ok(threadText(Array.from({ length: 30 }, () => ({ user: 'U1', text: 'y'.repeat(600) }))).length <= 9000);
  });
});

describe('the summary', () => {
  const link = (body: unknown, status = 200) => providerAsk({ apiKey: 'k', model: 'm', fetch: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch });
  it('reads the summary with a decision and a problem, defaulting what is missing', async () => {
    const s = await summarize(link(modelSays({ summary: ' S ', decision: { statement: 'D' }, problem: { title: 'T', cannot: 'C' } })), 'x');
    assert.deepEqual(s, { summary: 'S', decision: { statement: 'D', why: 'Not stated' }, problem: { title: 'T', who: 'Unknown', cannot: 'C', impact: 'Not stated' } });
  });
  it('leaves out a decision or a problem the model did not state', async () => {
    assert.deepEqual(await summarize(link(modelSays({ summary: 'S', decision: null, problem: { title: 'T' } })), 'x'), { summary: 'S' });
  });
  it('says nothing for a failure, a bad answer or no summary', async () => {
    assert.equal(await summarize(link({}, 500), 'x'), null);
    assert.equal(await summarize(link({ content: [{ type: 'text', text: 'sure' }] }), 'x'), null);
    assert.equal(await summarize(link(modelSays({ decision: { statement: 'D' } })), 'x'), null);
  });
});

describe('a long thread for the summary', () => {
  const thread = (n: number, text = (i: number) => `message ${i}`) => Array.from({ length: n }, (_, i) => ({ user: `U0P${i}`, ts: `${1700000000 + i * 10}.000100`, text: text(i) }));
  const froms = (t: string) => [...t.matchAll(/<message from="(U0P\d+)">/g)].map((m) => m[1]);

  it('a thread that fits is sent whole, without a mark', () => {
    const t = summaryText(thread(12));
    assert.equal(froms(t).length, 12);
    assert.doesNotMatch(t, /skipped/);
  });
  it('a longer one keeps the first message and the newest, and says how many were left out between', () => {
    const t = summaryText(thread(100));
    const lines = t.split('\n');
    assert.equal(froms(t).length, MAX_MESSAGES);
    assert.equal(froms(t)[0], 'U0P0');
    assert.equal(lines[1], `<skipped messages="${100 - MAX_MESSAGES}"/>`);
    assert.deepEqual(froms(t).slice(1), Array.from({ length: MAX_MESSAGES - 1 }, (_, i) => `U0P${100 - MAX_MESSAGES + 1 + i}`));
  });
  it('long messages reach the size limit before the count, the mark included', () => {
    const t = summaryText(thread(60, (i) => `${i}: ${'y'.repeat(700)}`));
    assert.ok(t.length <= 9000, String(t.length));
    assert.equal(froms(t).at(-1), 'U0P59');
    assert.match(t, /<skipped messages="\d+"\/>/);
  });
  it('leaves out bots, repeats across pages and messages from the reply on', () => {
    const msgs = [...thread(5), { bot_id: 'B', text: 'noise', ts: '1700000001.000100' }, thread(5)[2]!];
    assert.equal(rootAndNewest(msgs, { max: 40 }).kept.length, 5);
    assert.deepEqual(rootAndNewest(msgs, { max: 40, before: thread(5)[3]!.ts }).kept.map((m) => m.user), ['U0P0', 'U0P1', 'U0P2']);
  });
});

describe('Summarize thread in Slack', () => {
  it('acknowledges at once, then answers privately with the summary and one button per finding', async () => {
    const w = world();
    const res = await handle(signed(shortcut({ ts: '1.2', thread_ts: '1.1' })), cfg, w.deps);
    assert.equal(res.status, 200);
    await w.settle();
    const [a] = answers(w);

    assert.equal(a.response_type, 'ephemeral');
    assert.equal(a.thread_ts, '1.1');
    assert.match(a.blocks[0].text.text, /Summary:/);
    assert.deepEqual(a.blocks[1].elements.map((e: any) => e.action_id), [SUGGEST_DECISION_ACTION, SUGGEST_REPORT_ACTION, SUGGEST_DISMISS_ACTION]);
    assert.deepEqual(parseSuggestion(a.blocks[1].elements[0].value)?.at, { channel: 'C0ANY', ts: '1.1' });
    assert.ok(parseSuggestion(a.blocks[1].elements[1].value)?.candidate);
    const replies = w.sent.find((s) => s.url.endsWith('/conversations.replies'))!;
    assert.equal(new URLSearchParams(replies.body).get('ts'), '1.1');
  });

  it('sends the thread to the model without bot messages, and never logs it', async () => {
    const w = world();
    await handle(signed(shortcut()), cfg, w.deps);
    await w.settle();
    const model = JSON.parse(w.sent.find((s) => s.url.startsWith('https://api.anthropic.com/'))!.body).messages[0].content as string;

    assert.match(model, /Postgres or MySQL/);
    assert.ok(!model.includes('bot noise'));
    assert.ok(w.logs.every((l) => !l.includes('Postgres') && !l.includes('checkout')));
  });

  it('says what to do when the app is not in the channel', async () => {
    const w = world({ replies: { ok: false, error: 'not_in_channel' } });
    await handle(signed(shortcut()), cfg, w.deps);
    await w.settle();

    assert.match(answers(w)[0].text, /member of/);
    assert.equal(w.sent.filter((s) => s.url.startsWith('https://api.anthropic.com/')).length, 0);
  });

  it('says so when the model does not answer or the thread is empty', async () => {
    const down = world({ model: 'down' });
    await handle(signed(shortcut()), cfg, down.deps);
    await down.settle();
    assert.match(answers(down)[0].text, /could not summarize/);

    const empty = world({ replies: { ok: true, messages: [{ bot_id: 'B', text: 'x' }] } });
    await handle(signed(shortcut()), cfg, empty.deps);
    await empty.settle();
    assert.match(answers(empty)[0].text, /nothing to summarize/);
  });

  it('is off without the model settings, and ignores a response address that is not Slack\'s', async () => {
    const off = world();
    await handle(signed(shortcut()), { ...cfg, suggest: undefined }, off.deps);
    await off.settle();
    assert.match(answers(off)[0].text, /not set up/);

    const evil = world();
    const body = new URLSearchParams({ payload: JSON.stringify({ type: 'message_action', callback_id: SUMMARIZE_CALLBACK, trigger_id: 't', response_url: 'https://evil.example.com/x', channel: { id: 'C1' }, message: { ts: '1.1' } }) }).toString();
    await handle(signed(body), cfg, evil.deps);
    await evil.settle();
    assert.equal(evil.sent.length, 0);
  });

  it('a summary with no decision or problem has only Close', async () => {
    const w = world({ model: { status: 200, body: modelSays({ summary: 'Lunch plans.' }) } });
    await handle(signed(shortcut()), cfg, w.deps);
    await w.settle();

    assert.deepEqual(answers(w)[0].blocks[1].elements.map((e: any) => e.action_id), [SUGGEST_DISMISS_ACTION]);
  });

  it('reads a long thread page by page and sends the model its first message and the newest', async () => {
    const all = Array.from({ length: 120 }, (_, i) => ({ user: `U0P${i}`, ts: `${1700000000 + i * 10}.000100`, text: i === 0 ? 'Should we move the nightly batch?' : `Point ${i}` }));
    const pages: URLSearchParams[] = [];
    const w = world({
      replies: (form: URLSearchParams) => {
        pages.push(form);
        const from = Number(form.get('cursor') ?? 0);
        return { ok: true, messages: all.slice(from, from + 50), ...(from + 50 < all.length && { response_metadata: { next_cursor: String(from + 50) } }) };
      },
    });
    await handle(signed(shortcut({ ts: all[7]!.ts, thread_ts: all[0]!.ts })), cfg, w.deps);
    await w.settle();
    const model = JSON.parse(w.sent.find((s) => s.url.startsWith('https://api.anthropic.com/'))!.body).messages[0].content as string;
    const froms = [...model.matchAll(/<message from="(U0P\d+)">/g)].map((m) => m[1]);

    assert.equal(pages.length, 3);
    assert.deepEqual(pages.map((p) => [p.get('ts'), p.get('cursor'), p.get('latest')]), [[all[0]!.ts, null, null], [all[0]!.ts, '50', null], [all[0]!.ts, '100', null]]);
    assert.equal(froms[0], 'U0P0');
    assert.equal(froms.at(-1), 'U0P119', 'the newest message, not the one the shortcut was used on');
    assert.match(model, new RegExp(`<skipped messages="${120 - MAX_MESSAGES}"/>`));
    assert.match(answers(w)[0].blocks[0].text.text, /Summary:/);
  });

  it('a page that fails after the first summarizes what was read; a first page that fails says so', async () => {
    const part = world({ replies: (form: URLSearchParams) => (form.get('cursor') ? { ok: false, error: 'ratelimited' } : { ...REPLIES, response_metadata: { next_cursor: 'next' } }) });
    await handle(signed(shortcut()), cfg, part.deps);
    await part.settle();
    assert.match(answers(part)[0].blocks[0].text.text, /Summary:/);

    const none = world({ replies: { ok: false, error: 'ratelimited' } });
    await handle(signed(shortcut()), cfg, none.deps);
    await none.settle();
    assert.match(answers(none)[0].text, /could not read/);
  });
});
