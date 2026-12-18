import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { handle, type Config, type Deps, type Request } from '../src/app.ts';
import { configFrom } from '../src/config.ts';
import { REPORT_MODAL } from '../src/report.ts';
import { slackSignature } from '../src/slack.ts';
import { SUGGEST_DECISION_ACTION, SUGGEST_DISMISS_ACTION, SUGGEST_REPORT_ACTION, classify, looksLikeCandidate, looksLikeDecision, looksLikeProblem, parseSuggestion, suggestionBlocks } from '../src/suggest.ts';
import { providerAsk } from '../src/model.ts';

const SLACK = 'slack-signing-test';
const NOW = new Date('2026-12-06T09:30:00Z');
const TS = String(NOW.getTime() / 1000);
const TEXT = 'Customers cannot finish the order when the card expires this month, checkout just fails';
const cfg: Config = {
  slackSigningSecret: SLACK,
  slackBotToken: 'xoxb-test',
  definition: { url: 'https://definition.example.com', secret: 'di' },
  workspaces: {},
  pdi: { url: 'https://pdi.example.com', secret: 'p' },
  suggest: { watch: ['C0WATCH'], classifier: { apiKey: 'sk-test', model: 'claude-haiku-5-5' } },
};
const modelSays = (obj: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });
const PROBLEM = modelSays({ kind: 'problem', title: 'Checkout fails with an expiring card', who: 'Customers', cannot: 'Finish the order', impact: 'Lost orders' });

interface Sent { url: string; body: string }
function world(model: { status: number; body: unknown } | 'down' = { status: 200, body: PROBLEM }, replies: unknown | ((form: URLSearchParams) => unknown) = { ok: true, messages: [] }) {
  const sent: Sent[] = [];
  const logs: string[] = [];
  const work: Promise<unknown>[] = [];
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), body: String(init?.body ?? '') });
    if (String(url).startsWith('https://api.anthropic.com/')) {
      if (model === 'down') throw new Error('offline');
      return new Response(JSON.stringify(model.body), { status: model.status });
    }
    if (String(url) === 'https://slack.com/api/conversations.replies') return new Response(JSON.stringify(typeof replies === 'function' ? replies(new URLSearchParams(String(init?.body))) : replies), { status: 200 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  const deps: Deps = { fetch: fakeFetch, now: () => NOW, defer: (w) => void work.push(w), log: (m) => void logs.push(m), seen: new Set() };
  return { sent, logs, deps, settle: () => Promise.all(work) };
}
const slackReq = (path: string, body: string, extra: Record<string, string> = {}): Request => ({ method: 'POST', path, headers: { 'x-slack-request-timestamp': TS, 'x-slack-signature': slackSignature(SLACK, TS, body), ...extra }, body });
const message = (over: Record<string, unknown> = {}) => JSON.stringify({ type: 'event_callback', team_id: 'T0TEAM', event: { type: 'message', channel: 'C0WATCH', user: 'U012AB3CD', text: TEXT, ts: '1700000000.000100', ...over } });
const post = (w: ReturnType<typeof world>, body: string, c = cfg, extra: Record<string, string> = {}) => handle(slackReq('/slack/events', body, extra), c, w.deps);
const calls = (w: ReturnType<typeof world>, prefix: string) => w.sent.filter((s) => s.url.startsWith(prefix));

describe('the gate', () => {
  it('needs enough text and a word that names a failure', () => {
    assert.ok(looksLikeProblem(TEXT));
    assert.ok(looksLikeProblem('Klienci nie mogą dokończyć zamówienia, płatność wywala błąd'));
    assert.ok(!looksLikeProblem('cannot'));
    assert.ok(!looksLikeProblem('Lunch at noon, who is coming along with us today?'));
  });
  it('lets a short agreement through only as a reply in a thread', () => {
    for (const t of ["Agreed, let's do that.", 'OK, zgoda', 'Robimy tak.']) {
      assert.ok(looksLikeDecision(t, true), t);
      assert.ok(!looksLikeCandidate(t), t);
    }
    assert.ok(!looksLikeDecision('Thanks!', true));
    assert.ok(!looksLikeDecision('ok', true));
  });
});

describe('the classifier', () => {
  const link = (body: unknown, status = 200) => providerAsk({ apiKey: 'k', model: 'm', fetch: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch });
  it('returns the fields, trimmed, with defaults for what the message did not say', async () => {
    const c = await classify(link(modelSays({ kind: 'problem', title: ' T ', cannot: 'C' })), TEXT);
    assert.deepEqual(c, { kind: 'problem', title: 'T', who: 'Unknown', cannot: 'C', impact: 'Not stated' });
  });
  it('reads a decision, with the reason defaulted when the message gives none', async () => {
    assert.deepEqual(await classify(link(modelSays({ kind: 'decision', statement: ' Go with Postgres ' })), TEXT), { kind: 'decision', statement: 'Go with Postgres', why: 'Not stated' });
    assert.equal(await classify(link(modelSays({ kind: 'decision', why: 'x' })), TEXT), null);
  });
  it('says nothing for "not a problem", a bad answer, an error status or no title', async () => {
    assert.equal(await classify(link(modelSays({ kind: 'none' })), TEXT), null);
    assert.equal(await classify(link({ content: [{ type: 'text', text: 'sure!' }] }), TEXT), null);
    assert.equal(await classify(link({}, 500), TEXT), null);
    assert.equal(await classify(link(modelSays({ kind: 'problem', cannot: 'C' })), TEXT), null);
  });
  it('sends the message as data inside tags, to the fixed address, with the key in a header', async () => {
    let seen: { url: string; headers: Record<string, string>; body: string } | undefined;
    await classify(providerAsk({ apiKey: 'k', model: 'm', fetch: (async (url: string, init: RequestInit) => ((seen = { url, headers: init.headers as Record<string, string>, body: String(init.body) }), new Response('{}'))) as unknown as typeof fetch }), 'a'.repeat(5000));
    assert.equal(seen!.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(seen!.headers['x-api-key'], 'k');
    assert.ok(JSON.parse(seen!.body).messages[0].content.length < 2100);
  });
});

describe('a message in a watched channel', () => {
  it('answers the URL check', async () => {
    const res = await post(world(), JSON.stringify({ type: 'url_verification', challenge: 'abc' }));
    assert.deepEqual(res.body, { challenge: 'abc' });
  });

  it('refuses an event Slack did not sign', async () => {
    const w = world();
    const res = await handle({ ...slackReq('/slack/events', message()), headers: {} }, cfg, w.deps);
    assert.equal(res.status, 401);
    assert.equal(w.sent.length, 0);
  });

  it('asks the model and shows a private suggestion to the author only', async () => {
    const w = world();
    const res = await post(w, message());
    await w.settle();
    const [ephemeral] = calls(w, 'https://slack.com/api/chat.postEphemeral').map((s) => JSON.parse(s.body));

    assert.equal(res.status, 200);
    assert.equal(calls(w, 'https://api.anthropic.com').length, 1);
    assert.equal(ephemeral.user, 'U012AB3CD');
    assert.equal(ephemeral.channel, 'C0WATCH');
    assert.equal(ephemeral.thread_ts, '1700000000.000100');
    assert.equal(ephemeral.blocks[1].elements[0].action_id, SUGGEST_REPORT_ACTION);
    assert.ok(w.logs.every((l) => !l.includes('Customers') && !l.includes('checkout')), 'the log never holds the message');
  });

  it('does nothing outside the watched channels, for bots, edits, retries and other workspaces', async () => {
    const w = world();
    await post(w, message({ channel: 'C0OTHER' }));
    await post(w, message({ bot_id: 'B1' }));
    await post(w, message({ subtype: 'message_changed' }));
    await post(w, message({ text: 'Lunch at noon, who is coming along with us today?' }));
    await post(w, message(), cfg, { 'x-slack-retry-num': '1' });
    await post(w, message(), { ...cfg, slackTeam: 'T0ELSE' });
    await w.settle();
    assert.equal(w.sent.length, 0);
  });

  it('asks the model once per message', async () => {
    const w = world();
    await post(w, message());
    await post(w, message());
    await w.settle();
    assert.equal(calls(w, 'https://api.anthropic.com').length, 1);
  });

  it('shows nothing when the model says it is not a problem or is down', async () => {
    for (const model of [{ status: 200, body: modelSays({ kind: 'none' }) }, 'down' as const]) {
      const w = world(model);
      await post(w, message());
      await w.settle();
      assert.equal(calls(w, 'https://slack.com/api/chat.postEphemeral').length, 0);
    }
  });

  it('is off without the suggestion settings', async () => {
    const w = world();
    await post(w, message(), { ...cfg, suggest: undefined });
    await w.settle();
    assert.equal(w.sent.length, 0);
  });
});

describe('a reply in a thread', () => {
  const ROOT = '1700000000.000100';
  const REPLY = '1700000100.000300';
  const thread = { ok: true, messages: [
    { user: 'U0ANNA', ts: ROOT, text: 'Proposal: accept cards expiring this month until the end of the month, the bank allows it' },
    { user: 'U0PIOTR', ts: '1700000050.000200', text: 'Fine by me, fewer lost orders' },
    { bot_id: 'B1', ts: '1700000060.000250', text: 'a bot line' },
    { user: 'U012AB3CD', ts: REPLY, text: "Agreed, let's do that." },
    { user: 'U0LATER', ts: '1700000200.000400', text: 'A later message, not context' },
  ] };
  const DECISION = modelSays({ kind: 'decision', statement: 'Accept cards expiring this month until the end of the month', why: 'The bank allows it; fewer lost orders' });
  const reply = (text = "Agreed, let's do that.") => message({ text, ts: REPLY, thread_ts: ROOT });

  it('is judged with the earlier messages of its thread, and the suggestion carries the decision the thread reached', async () => {
    const w = world({ status: 200, body: DECISION }, thread);
    await post(w, reply());
    await w.settle();
    const read = new URLSearchParams(calls(w, 'https://slack.com/api/conversations.replies')[0]!.body);
    const model = JSON.parse(calls(w, 'https://api.anthropic.com')[0]!.body);
    const content: string = model.messages[0].content;
    const [ephemeral] = calls(w, 'https://slack.com/api/chat.postEphemeral').map((s) => JSON.parse(s.body));
    const button = ephemeral.blocks[1].elements[0];

    assert.equal(read.get('channel'), 'C0WATCH');
    assert.equal(read.get('ts'), ROOT);
    assert.equal(read.get('latest'), REPLY);
    assert.equal(read.get('inclusive'), 'false');
    assert.match(model.system, /reply in a thread/);
    assert.match(content, /^<thread>\n<message from="U0ANNA">Proposal: accept cards/);
    assert.match(content, /<message from="U0PIOTR">Fine by me/);
    assert.ok(!content.includes('a bot line') && !content.includes('A later message'), 'only people, only before the reply');
    assert.match(content, /<\/thread>\n<message>\nAgreed, let's do that\.\n<\/message>$/);
    assert.equal(ephemeral.thread_ts, ROOT);
    assert.equal(button.action_id, SUGGEST_DECISION_ACTION);
    assert.equal(JSON.parse(button.value).decision.statement, 'Accept cards expiring this month until the end of the month');
    assert.ok(w.logs.includes('suggestion (decision, from the thread): shown to the author'));
    assert.ok(w.logs.every((l) => !l.includes('cards') && !l.includes('Agreed')), 'the log never holds the thread');
  });

  it('a short reply is not judged when the thread cannot be read; a full message still is, alone', async () => {
    const short = world({ status: 200, body: DECISION }, { ok: false, error: 'not_in_channel' });
    await post(short, reply());
    await short.settle();
    assert.equal(calls(short, 'https://api.anthropic.com').length, 0);
    assert.ok(short.logs.includes('suggestion: a short reply without its thread, not judged'));

    const full = world({ status: 200, body: PROBLEM }, { ok: false, error: 'not_in_channel' });
    await post(full, reply(TEXT));
    await full.settle();
    const model = JSON.parse(calls(full, 'https://api.anthropic.com')[0]!.body);
    assert.doesNotMatch(model.messages[0].content, /<thread>/);
    assert.equal(calls(full, 'https://slack.com/api/chat.postEphemeral').length, 1);
  });

  it('a long thread keeps its root and the messages just before the reply, read page by page', async () => {
    const LONG_REPLY = '1700009999.000000';
    const all = Array.from({ length: 60 }, (_, i) => ({ user: `U0P${i}`, ts: `${1700000000 + i * 10}.000100`, text: i === 0 ? 'Proposal: move the nightly batch to 2:00' : `Message number ${i} of the discussion` }));
    const pages: URLSearchParams[] = [];
    const w = world({ status: 200, body: DECISION }, (form: URLSearchParams) => {
      pages.push(form);
      const from = Number(form.get('cursor') ?? 0);
      return { ok: true, messages: all.slice(from, from + 25), ...(from + 25 < all.length && { response_metadata: { next_cursor: String(from + 25) } }) };
    });
    await post(w, message({ text: 'Agreed, robimy tak.', ts: LONG_REPLY, thread_ts: all[0]!.ts }));
    await w.settle();
    const content: string = JSON.parse(calls(w, 'https://api.anthropic.com')[0]!.body).messages[0].content;
    const froms = [...content.matchAll(/<message from="(U0P\d+)">/g)].map((m) => m[1]);

    assert.equal(pages.length, 3);
    assert.deepEqual([pages[1]!.get('cursor'), pages[2]!.get('cursor')], ['25', '50']);
    assert.equal(froms.length, 20);
    assert.equal(froms[0], 'U0P0', 'the root first');
    assert.deepEqual(froms.slice(1), Array.from({ length: 19 }, (_, i) => `U0P${41 + i}`), 'then the newest, in order');
  });

  it('keeps the newest messages when long ones reach the size limit, and stops after a few pages', async () => {
    const LONG_REPLY = '1700009999.000000';
    const all = Array.from({ length: 30 }, (_, i) => ({ user: `U0P${i}`, ts: `${1700000000 + i * 10}.000100`, text: `${i}: ${'x'.repeat(700)}` }));
    const w = world({ status: 200, body: DECISION }, { ok: true, messages: all });
    await post(w, message({ text: 'Agreed, robimy tak.', ts: LONG_REPLY, thread_ts: all[0]!.ts }));
    await w.settle();
    const content: string = JSON.parse(calls(w, 'https://api.anthropic.com')[0]!.body).messages[0].content;
    const froms = [...content.matchAll(/<message from="(U0P\d+)">/g)].map((m) => m[1]);
    assert.equal(froms[0], 'U0P0');
    assert.equal(froms.at(-1), 'U0P29', 'the message just before the reply is kept');
    assert.ok(froms.length < 20 && content.length < 9500);

    let asked = 0;
    const endless = world({ status: 200, body: DECISION }, () => ({ ok: true, messages: [all[asked++ % 30]], response_metadata: { next_cursor: `c${asked}` } }));
    await post(endless, message({ text: 'Agreed, robimy tak.', ts: LONG_REPLY, thread_ts: all[0]!.ts }));
    await endless.settle();
    assert.equal(calls(endless, 'https://slack.com/api/conversations.replies').length, 5);
    assert.equal(calls(endless, 'https://api.anthropic.com').length, 1);
  });

  it('a message outside a thread (or the thread root) never reads the thread', async () => {
    const w = world();
    await post(w, message({ thread_ts: '1700000000.000100' }));
    await post(w, message({ ts: '1700000300.000500' }));
    await w.settle();
    assert.equal(calls(w, 'https://slack.com/api/conversations.replies').length, 0);
    assert.equal(calls(w, 'https://api.anthropic.com').length, 2);
  });
});

describe('the buttons', () => {
  const ref = { link: 'https://slack.com/app_redirect?team=T0TEAM&channel=C0WATCH&message_ts=1700000000.000100', candidate: { title: 'Checkout fails', who: 'Customers', cannot: 'Finish the order', impact: 'Lost orders' } };
  const click = (action_id: string, value: string) => new URLSearchParams({ payload: JSON.stringify({ type: 'block_actions', trigger_id: 't1', team: { id: 'T0TEAM' }, user: { id: 'U012AB3CD' }, response_url: 'https://hooks.slack.com/actions/T0TEAM/1/abc', actions: [{ action_id, value }] }) }).toString();

  it('"Report it" opens the report window prefilled, then removes the suggestion', async () => {
    const w = world();
    await handle(slackReq('/slack/interactions', click(SUGGEST_REPORT_ACTION, JSON.stringify(ref))), cfg, w.deps);
    const view = JSON.parse(calls(w, 'https://slack.com/api/views.open')[0]!.body).view;
    const initial = (id: string) => view.blocks.find((b: any) => b.block_id === id).element.initial_value;

    assert.equal(view.callback_id, REPORT_MODAL);
    assert.deepEqual(JSON.parse(view.private_metadata), { team: 'T0TEAM', link: ref.link });
    assert.equal(initial('title'), 'Checkout fails');
    assert.equal(initial('cannot'), 'Finish the order');
    assert.equal(calls(w, 'https://hooks.slack.com/')[0]!.body, JSON.stringify({ delete_original: true }));
  });

  it('"Not now" only removes the suggestion', async () => {
    const w = world();
    await handle(slackReq('/slack/interactions', click(SUGGEST_DISMISS_ACTION, '-')), cfg, w.deps);
    assert.equal(calls(w, 'https://slack.com/api/views.open').length, 0);
    assert.equal(calls(w, 'https://hooks.slack.com/').length, 1);
  });

  it('refuses button data this app did not write', () => {
    assert.equal(parseSuggestion('{"link":"http://x","candidate":{}}'), null);
    assert.equal(parseSuggestion('nope'), null);
    assert.deepEqual(parseSuggestion((suggestionBlocks(ref)[1] as any).elements[0].value), ref);
  });
});

describe('configuration', () => {
  const base = { SLACK_SIGNING_SECRET: 's', SLACK_BOT_TOKEN: 'x', DI_DEFINITION_URL: 'https://d.example.com', CI_CHANNELS_SIGNING_SECRET: 'c', PDI_URL: 'https://pdi.example.com', PDI_DI_CHANNELS_SIGNING_SECRET: 'p' };
  it('the key alone turns the model on; DI_CHANNELS_WATCH needs the key and reporting (AC4)', () => {
    assert.deepEqual(configFrom({ ...base, DI_CHANNELS_WATCH: 'C0A, C0B', ANTHROPIC_API_KEY: 'k' }).suggest, { watch: ['C0A', 'C0B'], classifier: { apiKey: 'k', model: 'claude-haiku-5-5' } });
    assert.equal(configFrom(base).suggest, undefined);
    assert.deepEqual(configFrom({ ...base, ANTHROPIC_API_KEY: 'k' }).suggest, { classifier: { apiKey: 'k', model: 'claude-haiku-5-5' } });
    assert.throws(() => configFrom({ ...base, DI_CHANNELS_WATCH: 'C0A' }), /needs ANTHROPIC_API_KEY/);
    assert.throws(() => configFrom({ ...base, DI_CHANNELS_WATCH: 'general', ANTHROPIC_API_KEY: 'k' }), /channel id/);
    const { PDI_URL: _u, PDI_DI_CHANNELS_SIGNING_SECRET: _s, ...noPdi } = base;
    assert.throws(() => configFrom({ ...noPdi, DI_CHANNELS_WATCH: 'C0A', ANTHROPIC_API_KEY: 'k' }), /PDI_URL/);
  });
});
