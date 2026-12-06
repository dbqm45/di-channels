import { DATA_RULE, asPromptData } from './prompt-data.ts';
import type { ClassifierLink, Candidate, DecisionDraft } from './suggest.ts';

/**
 * "Summarize thread": a person asks for it from a message shortcut; the app reads that thread (the bot must be in the
 * channel), the model writes a short summary and says whether the thread holds a decision or a problem, and the person
 * gets a private answer with the matching buttons. Nothing is recorded by this module, and the thread text is never logged.
 */
export const SUMMARIZE_CALLBACK = 'di_summarize_thread';
export const MAX_MESSAGES = 40;
export const MAX_MESSAGE_CHARS = 600;
export const MAX_THREAD_CHARS = 9000;

export interface ThreadMessage {
  user?: string;
  text?: string;
  ts?: string;
  bot_id?: string;
  subtype?: string;
}

/** The thread as data for the model: people-only messages, oldest first, each clipped, the whole clipped. */
export function threadText(messages: ThreadMessage[]): string {
  const lines: string[] = [];
  let size = 0;
  for (const m of messages) {
    if (m.bot_id || m.subtype || !m.text?.trim()) continue;
    const line = `<message from="${(m.user ?? 'unknown').replace(/[^A-Za-z0-9]/g, '')}">${asPromptData(m.text.trim().slice(0, MAX_MESSAGE_CHARS))}</message>`;
    if (size + line.length > MAX_THREAD_CHARS || lines.length >= MAX_MESSAGES) break;
    lines.push(line);
    size += line.length;
  }
  return lines.join('\n');
}

export interface Summary {
  summary: string;
  decision?: DecisionDraft;
  problem?: Candidate;
}

const SYSTEM = `You read a chat thread, each message in <message from="user"> tags, oldest first.
Answer with one JSON object and nothing else:
{"summary": "...", "decision": null or {"statement": "...", "why": "..."}, "problem": null or {"title": "...", "who": "...", "cannot": "...", "impact": "..."}}
- summary: what the thread is about and where it ended up, 2-4 sentences, at most 600 characters.
- decision: only if the thread clearly says that something was decided or agreed (not that it is being considered). statement: one sentence. why: the reason given, or "Not stated".
- problem: only if someone cannot do something or something fails, with an effect. title: one line, at most 120 characters. who: as stated, else "Unknown". cannot: the action that fails, not a fix. impact: as stated, else "Not stated".
Use the messages' own words and language. Never add facts they do not contain. ${DATA_RULE}`;

const clip = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** The model's reading of a thread, or null when it fails or answers in a shape that cannot be used. */
export async function summarize(link: ClassifierLink, thread: string): Promise<Summary | null> {
  let res: Response;
  try {
    res = await (link.fetch ?? fetch)('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': link.apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: link.model, max_tokens: 900, system: SYSTEM, messages: [{ role: 'user', content: `<thread>\n${thread}\n</thread>` }] }),
      redirect: 'manual',
      signal: AbortSignal.timeout(link.timeoutMs ?? 20_000),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const answer = (await res.json().catch(() => undefined)) as { content?: { type?: string; text?: string }[] } | undefined;
  const json = /\{[\s\S]*\}/.exec(answer?.content?.find((c) => c.type === 'text')?.text ?? '')?.[0];
  let p: Record<string, any>;
  try {
    p = JSON.parse(json ?? '');
  } catch {
    return null;
  }
  const summary = clip(p.summary, 600);
  if (!summary) return null;
  const out: Summary = { summary };
  const d = p.decision;
  if (d && clip(d.statement, 500)) out.decision = { statement: clip(d.statement, 500), why: clip(d.why, 1000) || 'Not stated' };
  const c = p.problem;
  if (c && clip(c.title, 120) && clip(c.cannot, 500)) out.problem = { title: clip(c.title, 120), who: clip(c.who, 300) || 'Unknown', cannot: clip(c.cannot, 500), impact: clip(c.impact, 500) || 'Not stated' };
  return out;
}
