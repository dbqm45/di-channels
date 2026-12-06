import { DATA_RULE, asPromptData } from './prompt-data.ts';

/**
 * Automatic suggestions: in the channels a person listed (`DI_CHANNELS_WATCH`), a message that looks like a problem is
 * checked by a model, and only the author of that message gets a private "Report it?" with the fields prefilled.
 * Nothing is recorded by this module: the person opens the same "Report a problem" window, edits it and presses Report.
 *
 * What leaves the app: the text of one message, to the model API, for watched channels only. It is never logged.
 */
export interface ClassifierLink {
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface Candidate {
  title: string;
  who: string;
  cannot: string;
  impact: string;
}

export const SUGGEST_REPORT_ACTION = 'di_suggest_report';
export const SUGGEST_DECISION_ACTION = 'di_suggest_decision';
export const SUGGEST_DISMISS_ACTION = 'di_suggest_dismiss';

/** A decision the message states: what was decided and why, in the message's words. */
export interface DecisionDraft {
  statement: string;
  why: string;
}

/** A cheap gate before the model: a long enough message with words that name a failure or a block. */
const SIGNAL = /\b(can'?t|cannot|unable|broken|fails?|failing|failed|blocked|blocker|crash(es|ed)?|not working|doesn'?t work|error|bug|nie mog\w*|nie dzia\w*|nie da si\w*|błąd|blad|blokuj\w*|zablokowan\w*|pada|wywala\w*|zepsut\w*)\b/i;
const DECISION_SIGNAL = /\b(we('ve| have)? (decided|agreed)|decision:?|decided|agreed|let'?s (go|stick) with|going with|we('ll| will) go with|ustali\w*|zdecydowa\w*|decyduj\w*|decyzja|postanowi\w*|idziemy w|przyjmujemy|wybieramy)\b/i;
export const MIN_LENGTH = 25;
export const MAX_LENGTH = 2000;

export const looksLikeProblem = (text: string): boolean => text.trim().length >= MIN_LENGTH && SIGNAL.test(text);
export const looksLikeDecision = (text: string): boolean => text.trim().length >= MIN_LENGTH && DECISION_SIGNAL.test(text);
/** Either gate: the model then says which kind it is, or neither. */
export const looksLikeCandidate = (text: string): boolean => looksLikeProblem(text) || looksLikeDecision(text);

const SYSTEM = `You read one chat message. Decide whether it reports a problem, states a decision, or neither.
Answer with one JSON object and nothing else.
Neither (a question, a joke, a status, a discussion, a proposal still open): {"kind": "none"}
A problem (someone cannot do something, or something fails, with some effect): {"kind": "problem", "title": "...", "who": "...", "cannot": "...", "impact": "..."}
- title: what is wrong, one line, at most 120 characters.
- who: who has the problem, as the message says; if it does not say, "Unknown".
- cannot: the action that fails, not a proposed fix.
- impact: the effect, as the message says; if it does not say, "Not stated".
A decision (the message says that something was decided or agreed, not that it is being considered): {"kind": "decision", "statement": "...", "why": "..."}
- statement: what was decided, one sentence.
- why: the reason the message gives; if it gives none, "Not stated".
Use the message's own words and language. Never add facts the message does not contain. ${DATA_RULE}`;

const clip = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export type Classified = ({ kind: 'problem' } & Candidate) | ({ kind: 'decision' } & DecisionDraft);

/** The model's reading of one message, or null for "neither", a failure, or an answer that cannot be used. */
export async function classify(link: ClassifierLink, text: string): Promise<Classified | null> {
  let res: Response;
  try {
    res = await (link.fetch ?? fetch)('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': link.apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: link.model, max_tokens: 500, system: SYSTEM, messages: [{ role: 'user', content: `<message>\n${asPromptData(text.slice(0, MAX_LENGTH))}\n</message>` }] }),
      redirect: 'manual',
      signal: AbortSignal.timeout(link.timeoutMs ?? 10_000),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const answer = (await res.json().catch(() => undefined)) as { content?: { type?: string; text?: string }[] } | undefined;
  const raw = answer?.content?.find((c) => c.type === 'text')?.text ?? '';
  const json = /\{[\s\S]*\}/.exec(raw)?.[0];
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(json ?? '');
  } catch {
    return null;
  }
  if (parsed.kind === 'problem') {
    const c = { title: clip(parsed.title, 120), who: clip(parsed.who, 300), cannot: clip(parsed.cannot, 500), impact: clip(parsed.impact, 500) };
    return c.title && c.cannot ? { kind: 'problem', ...c, who: c.who || 'Unknown', impact: c.impact || 'Not stated' } : null;
  }
  if (parsed.kind === 'decision') {
    const d = { statement: clip(parsed.statement, 500), why: clip(parsed.why, 1000) };
    return d.statement ? { kind: 'decision', ...d, why: d.why || 'Not stated' } : null;
  }
  return null;
}

export interface SuggestionRef {
  link: string;
  candidate?: Candidate;
  decision?: DecisionDraft;
  /** Where the message is: the decision's thread (set with `decision`). */
  at?: { channel: string; ts: string };
}

/** The private message: what the model understood, and one button per thing it found (the data rides in the button). */
export function suggestionBlocks(ref: SuggestionRef, summary?: string) {
  const plain = (t: string) => t.replace(/[*_~`<>&]/g, '');
  const lines: string[] = [];
  if (summary) lines.push(`*Summary:* ${plain(summary)}`);
  if (ref.decision) lines.push(`${summary ? 'Decision' : 'This looks like a decision'}: *${plain(ref.decision.statement.slice(0, 200))}*`);
  if (ref.candidate) lines.push(`${summary ? 'Problem' : 'This looks like a problem'}: *${plain(ref.candidate.title)}*`);
  if (!summary) lines.push(ref.decision ? 'Save it to DI Decision? You can edit everything first.' : 'Report it to DI Decision? You can edit everything first.');
  const buttons: unknown[] = [];
  if (ref.decision) buttons.push({ type: 'button', style: 'primary', action_id: SUGGEST_DECISION_ACTION, text: { type: 'plain_text', text: 'Save decision' }, value: JSON.stringify({ link: ref.link, decision: ref.decision, at: ref.at }) });
  if (ref.candidate) buttons.push({ type: 'button', ...(ref.decision ? {} : { style: 'primary' }), action_id: SUGGEST_REPORT_ACTION, text: { type: 'plain_text', text: 'Report it' }, value: JSON.stringify({ link: ref.link, candidate: ref.candidate }) });
  buttons.push({ type: 'button', action_id: SUGGEST_DISMISS_ACTION, text: { type: 'plain_text', text: summary ? 'Close' : 'Not now' }, value: '-' });
  return [
    { type: 'section', text: { type: 'mrkdwn', text: lines.join('\n') } },
    { type: 'actions', elements: buttons },
  ];
}

/** The button's data, or null when it is not what this app wrote. */
export function parseSuggestion(value: string | undefined): SuggestionRef | null {
  try {
    const v = JSON.parse(value ?? '') as SuggestionRef;
    if (typeof v.link !== 'string' || !v.link.startsWith('https://')) return null;
    const c = v.candidate;
    const d = v.decision;
    if (c && [c.title, c.who, c.cannot, c.impact].every((x) => typeof x === 'string')) {
      return { link: v.link, candidate: { title: clip(c.title, 200), who: clip(c.who, 300), cannot: clip(c.cannot, 2000), impact: clip(c.impact, 2000) } };
    }
    if (d && typeof d.statement === 'string' && typeof d.why === 'string') return v.at && typeof v.at.channel === 'string' && typeof v.at.ts === 'string' ? { link: v.link, decision: { statement: clip(d.statement, 500), why: clip(d.why, 1000) }, at: { channel: v.at.channel.slice(0, 40), ts: v.at.ts.slice(0, 40) } } : null;
    return null;
  } catch {
    return null;
  }
}

/** Which channels are watched, from `DI_CHANNELS_WATCH` (`C0123ABCD,C0456EFGH`). */
export function watchFrom(raw: string | undefined): string[] {
  const ids = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const id of ids) if (!/^[CG][A-Z0-9]{2,20}$/.test(id)) throw new Error(`DI_CHANNELS_WATCH: "${id}" is not a channel id`);
  return ids;
}
