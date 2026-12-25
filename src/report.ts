import { createHmac } from 'node:crypto';
import { NOT_YET } from './organizations.ts';

/**
 * "Report a problem" (contract 0.31.0, event `problem.reported`): a person describes a problem in a Slack window and
 * DI Decision (pdi) records it as a PRB with status `new`. The shape of the event is the contract's, pinned in
 * `contract/` (never edited here); `test/report.test.ts` checks what this file sends against that schema.
 *
 * The person writes the description; nothing is guessed from the conversation. The link to the message is the source.
 */
/** The contract version the event is built for; `test/report.test.ts` keeps it equal to the pinned `contract/`. */
export const CONTRACT_VERSION = '0.44.2';
export const REPORT_PROBLEM_CALLBACK = 'di_report_problem';
export const REPORT_MODAL = 'di_report_modal';

export interface PdiLink {
  url: string;
  secret: string;
  fetch?: typeof fetch;
  clock?: () => Date;
  timeoutMs?: number;
}

export interface ReportState {
  team: string;
  link: string;
}

export interface Report {
  title: string;
  who: string;
  cannot: string;
  impact: string;
  workaround?: string;
}

/** Limits of the contract's `problem_reported` (title 200, who 300, the rest 2000). */
export const LIMITS = { title: 200, who: 300, cannot: 2000, impact: 2000, workaround: 2000 } as const;

export type ReportResult = { ok: true; duplicate: boolean; problem: string } | { ok: false; reason: 'rejected' | 'unavailable' | 'not_set_up'; detail?: string };

const pdiSignature = (secret: string, timestamp: string, body: string) => `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;

/** The window behind the message shortcut: what the problem is, who has it, what the person cannot do, the effect. */
export function reportModal(state: ReportState, initial: Partial<Report> = {}) {
  const field = (block: keyof Report, label: string, max: number, extra: Record<string, unknown> = {}, optional = false) => ({
    type: 'input',
    block_id: block,
    optional,
    label: { type: 'plain_text', text: label },
    element: { type: 'plain_text_input', action_id: 'value', max_length: max, ...(initial[block] && { initial_value: initial[block]!.slice(0, max) }), ...extra },
  });
  return {
    type: 'modal',
    callback_id: REPORT_MODAL,
    private_metadata: JSON.stringify(state),
    title: { type: 'plain_text', text: 'Report a problem' },
    submit: { type: 'plain_text', text: 'Report' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      field('title', 'Title', LIMITS.title, { placeholder: { type: 'plain_text', text: 'What is wrong, in one line' } }),
      field('who', 'Who has the problem', LIMITS.who, { placeholder: { type: 'plain_text', text: 'Customers with an expiring card' } }),
      field('cannot', 'What they cannot do', LIMITS.cannot, { multiline: true, placeholder: { type: 'plain_text', text: 'The action that fails — not the fix you would like' } }),
      field('impact', 'What it costs', LIMITS.impact, { multiline: true, placeholder: { type: 'plain_text', text: 'Lost orders, support load, risk…' } }),
      field('workaround', 'Workaround (if any)', LIMITS.workaround, { multiline: true }, true),
      { type: 'context', elements: [{ type: 'mrkdwn', text: `The link to this message goes with the report. You get the PRB number here and are told when it is triaged.` }] },
    ],
  };
}

/** The modal's values, or the block that is wrong (shown to the person in the modal). */
export function parseReport(values: Record<string, Record<string, { value?: string | null }>>): { report: Report } | { errors: Record<string, string> } {
  const text = (block: string) => (values[block]?.value?.value ?? '').trim();
  const errors: Record<string, string> = {};
  for (const [block, label] of [['title', 'a title'], ['who', 'who has the problem'], ['cannot', 'what they cannot do'], ['impact', 'what it costs']] as const) {
    if (!text(block)) errors[block] = `Write ${label}`;
    else if (text(block).length > LIMITS[block]) errors[block] = `At most ${LIMITS[block]} characters`;
  }
  if (text('workaround').length > LIMITS.workaround) errors.workaround = `At most ${LIMITS.workaround} characters`;
  if (Object.keys(errors).length) return { errors };
  return { report: { title: text('title'), who: text('who'), cannot: text('cannot'), impact: text('impact'), ...(text('workaround') && { workaround: text('workaround') }) } };
}

/**
 * The event for pdi. `id` is the Slack window's id, so sending the same window twice (a retry after a timeout) is
 * one report; `reporter` is the suite person (`sub`) when known, else `slack:<team>/<user>`. `organization` is the
 * workspace's organization when it is not the default one (`eventOrganization`), signed with the rest.
 */
export function reportEvent(args: { windowId: string; occurredAt: Date; report: Report; state: ReportState; user: string; suiteId?: string; organization?: string }) {
  return {
    id: `slack-${args.state.team}-${args.windowId}`.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 128),
    type: 'problem.reported',
    occurred_at: args.occurredAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    source: 'di-channels',
    contract_version: CONTRACT_VERSION,
    ...(args.organization && { organization: args.organization }),
    payload: {
      kind: 'problem',
      title: args.report.title,
      who: args.report.who,
      cannot: args.report.cannot,
      impact: args.report.impact,
      ...(args.report.workaround && { workaround: args.report.workaround }),
      reporter: (args.suiteId ?? `slack:${args.state.team}/${args.user}`).slice(0, 200),
      channel: 'slack',
      source_url: args.state.link,
    },
  };
}

/**
 * Sends a signed event to `POST <pdi>/events/di-channels`; pdi answers 202 (new) or 200 (recorded, or a repeat), and
 * 403 when it does not serve the event's organization (the same answer for any such organization, without aliases).
 */
export async function postEvent(link: PdiLink, event: { type: string }): Promise<{ status: number; json: { problem?: string; decision?: string; decision_url?: string; status?: string; error?: string } } | null> {
  const body = JSON.stringify(event);
  const ts = String(Math.floor((link.clock ?? (() => new Date()))().getTime() / 1000));
  try {
    const res = await (link.fetch ?? fetch)(`${link.url.replace(/\/+$/, '')}/events/di-channels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pdi-timestamp': ts, 'x-pdi-event': event.type, 'x-pdi-signature': pdiSignature(link.secret, ts, body) },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(link.timeoutMs ?? 10_000),
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as { problem?: string; decision?: string; decision_url?: string; status?: string; error?: string } };
  } catch {
    return null;
  }
}

/** Sends `decision.recorded` (same endpoint, same signature). */
export async function sendDecision(link: PdiLink, event: { type: string }): Promise<import('./decision.ts').DecisionResult> {
  const r = await postEvent(link, event);
  if (r && (r.status === 202 || r.status === 200) && r.json.decision) {
    const url = r.json.decision_url;
    // Shown as a link only, never fetched; anything but a plain web address is left out.
    const page = typeof url === 'string' && /^https?:\/\/[^\s<>|]+$/.test(url) && url.length <= 500 ? url : undefined;
    return { ok: true, duplicate: r.json.status === 'duplicate', decision: r.json.decision, ...(page && { url: page }) };
  }
  if (r?.status === 400) return { ok: false, reason: 'rejected', ...(r.json.error && { detail: r.json.error.slice(0, 200) }) };
  if (r?.status === 403) return { ok: false, reason: 'not_set_up' };
  return { ok: false, reason: 'unavailable' };
}

export async function sendReport(link: PdiLink, event: ReturnType<typeof reportEvent>): Promise<ReportResult> {
  const r = await postEvent(link, event);
  if (r && (r.status === 202 || r.status === 200) && r.json.problem) return { ok: true, duplicate: r.json.status === 'duplicate', problem: r.json.problem };
  if (r?.status === 400) return { ok: false, reason: 'rejected', ...(r.json.error && { detail: r.json.error.slice(0, 200) }) };
  if (r?.status === 403) return { ok: false, reason: 'not_set_up' };
  return { ok: false, reason: 'unavailable' };
}

/** One line for the person; never the content of the report. */
export function reportText(r: ReportResult): string {
  if (r.ok) return `${r.duplicate ? 'Already reported' : 'Reported'} as ${r.problem}. It waits for triage in DI Decision; you will be told what is decided.`;
  if (r.reason === 'not_set_up') return NOT_YET;
  if (r.reason === 'rejected') return `DI Decision did not accept the report${r.detail ? `: ${r.detail}` : ''}.`;
  return 'DI Decision did not answer. Press Report again in a moment — sending the same window twice does not report it twice.';
}

export const reportOutcome = (r: ReportResult) => (r.ok ? (r.duplicate ? 'already reported' : 'reported') : r.reason === 'rejected' ? 'rejected by DI Decision' : r.reason === 'not_set_up' ? 'not set up in DI Decision for the organization' : 'DI Decision did not answer');
