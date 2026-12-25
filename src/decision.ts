import { NOT_YET } from './organizations.ts';
import { CONTRACT_VERSION } from './report.ts';
import type { DecisionDraft } from './suggest.ts';

/**
 * "Save a decision" (contract `decision.recorded`, from 0.16.0): a person confirms a decision stated in a Slack message
 * and DI Decision (pdi) records it in the register with Slack as its origin. Nothing is recorded without the person
 * pressing Save; when the text came from the model's suggestion, `drafted_by` says so and `draft_edited` tells
 * whether the person changed it.
 */
export const RECORD_DECISION_CALLBACK = 'di_record_decision';
export const DECISION_MODAL = 'di_decision_modal';
export const LIMITS = { statement: 500, why: 1000 } as const;

export interface DecisionState {
  team: string;
  channel: string;
  ts: string;
  link: string;
  /** What the model suggested (absent for a decision typed by hand): the base of `draft_edited`. */
  draft?: DecisionDraft;
}

export function decisionModal(state: DecisionState) {
  const field = (block: keyof DecisionDraft, label: string, max: number, hint: string) => ({
    type: 'input',
    block_id: block,
    label: { type: 'plain_text', text: label },
    element: { type: 'plain_text_input', action_id: 'value', multiline: true, max_length: max, ...(state.draft?.[block] && { initial_value: state.draft[block].slice(0, max) }), placeholder: { type: 'plain_text', text: hint } },
  });
  return {
    type: 'modal',
    callback_id: DECISION_MODAL,
    private_metadata: JSON.stringify(state),
    title: { type: 'plain_text', text: 'Save a decision' },
    submit: { type: 'plain_text', text: 'Save' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      field('statement', 'What was decided', LIMITS.statement, 'One sentence'),
      field('why', 'Why', LIMITS.why, 'The reason, in a few sentences'),
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'You are recorded as the person who decided. The link to the message goes with the decision.' }] },
    ],
  };
}

export function parseDecision(values: Record<string, Record<string, { value?: string | null }>>): { decision: DecisionDraft } | { errors: Record<string, string> } {
  const text = (b: string) => (values[b]?.value?.value ?? '').trim();
  const errors: Record<string, string> = {};
  for (const [b, label] of [['statement', 'what was decided'], ['why', 'the reason']] as const) {
    if (!text(b)) errors[b] = `Write ${label}`;
    else if (text(b).length > LIMITS[b]) errors[b] = `At most ${LIMITS[b]} characters`;
  }
  return Object.keys(errors).length ? { errors } : { decision: { statement: text('statement'), why: text('why') } };
}

/**
 * `decision.recorded` for pdi. The event id is the window's id (a repeat is one decision); the thread is the origin.
 * `organization` is the workspace's organization when it is not the default one (`eventOrganization`).
 */
export function decisionEvent(args: { windowId: string; occurredAt: Date; decision: DecisionDraft; state: DecisionState; decidedBy: string; decidedById?: string; organization?: string }) {
  const { state } = args;
  const ref = `${state.channel}/${state.ts}`;
  return {
    id: `slack-${state.team}-${args.windowId}`.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 128),
    type: 'decision.recorded',
    occurred_at: args.occurredAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    source: 'di-channels',
    contract_version: CONTRACT_VERSION,
    ...(args.organization && { organization: args.organization }),
    payload: {
      decision_type: 'slack.thread_decision',
      ref,
      origin: { app: 'di-channels', scope: `slack/${state.team}`, local_id: ref, url: state.link },
      url: state.link,
      statement: args.decision.statement,
      why: args.decision.why,
      decided_by: args.decidedBy.slice(0, 200),
      ...(args.decidedById && { decided_by_id: args.decidedById.slice(0, 200) }),
      drafted_by: state.draft ? 'ai' : 'human',
      ...(state.draft && { draft_edited: state.draft.statement !== args.decision.statement || state.draft.why !== args.decision.why }),
    },
  };
}

export type DecisionResult = { ok: true; duplicate: boolean; decision: string; url?: string } | { ok: false; reason: 'rejected' | 'unavailable' | 'not_set_up'; detail?: string };

export const decisionText = (r: DecisionResult): string =>
  r.ok
    ? `${r.duplicate ? 'Already saved' : 'Saved'} as ${r.decision} in DI Decision.`
    : r.reason === 'not_set_up'
      ? NOT_YET
      : r.reason === 'rejected'
      ? `DI Decision did not accept the decision${r.detail ? `: ${r.detail}` : ''}.`
      : 'DI Decision did not answer. Press Save again in a moment — sending the same window twice does not save it twice.';

/** Slack mrkdwn: `&`, `<` and `>` are control characters in message text. */
const escape = (t: string): string => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * The reply in the thread the decision came from (P8): who saved it, its number, what was decided and, when
 * DI Decision answered with one, the link to its page. The statement is what the person typed for this thread.
 */
export function threadReply(args: { decision: string; statement: string; user: string; url?: string }): string {
  const flat = args.statement.replace(/\s+/g, ' ').trim();
  const statement = flat.length > 300 ? `${flat.slice(0, 299)}…` : flat;
  const number = args.url ? `<${args.url}|${args.decision}>` : args.decision;
  return `${args.user ? `<@${args.user}> recorded this` : 'Recorded'} as ${number} in DI Decision: ${escape(statement)}`;
}
