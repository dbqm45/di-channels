import { answerText, reasonOfStatus, type GatewayProtocol, type GatewayReason } from './gateway.ts';

/**
 * One question to a model, whoever answers it: the provider API with ANTHROPIC_API_KEY (as before AN14) or the
 * organization's gateway (suite-model.ts). The text sent is the prompt the caller built; the answer is the model's
 * text, or null on any failure. Neither is ever logged.
 */
export interface Prompt {
  system: string;
  user: string;
  maxTokens: number;
  /** For the provider API; a gateway call has its own limit (GATEWAY_LIMITS.answer). */
  timeoutMs: number;
}
export type Ask = (prompt: Prompt) => Promise<string | null>;

/** The installation's own model: the Anthropic API with ANTHROPIC_API_KEY (`DI_CHANNELS_CLASSIFIER_MODEL`). */
export interface ClassifierLink {
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export const ANTHROPIC_API = 'https://api.anthropic.com';

/** Asks the provider API with the installation's key. */
export function providerAsk(link: ClassifierLink): Ask {
  return async (p) => {
    try {
      const res = await (link.fetch ?? fetch)(`${ANTHROPIC_API}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': link.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: link.model, max_tokens: p.maxTokens, system: p.system, messages: [{ role: 'user', content: p.user }] }),
        redirect: 'manual',
        signal: AbortSignal.timeout(link.timeoutMs ?? p.timeoutMs),
      });
      if (!res.ok) return null;
      const got = answerText('anthropic', await res.json());
      return 'text' in got ? got.text : null;
    } catch {
      return null;
    }
  };
}

export interface GatewayLink {
  /** The gateway's address without `/v1`, as the suite has it. */
  baseUrl: string;
  protocol: GatewayProtocol;
  model: string;
  /** The headers that authenticate one call (the model client's suite token, or the app's key for the gateway). */
  headers: () => Promise<Record<string, string>>;
  /** The safe fetch (gateway-fetch.ts) with its limits. */
  fetch: typeof fetch;
  /** Why a call failed, as a fixed reason (never the gateway's text). */
  failed: (reason: GatewayReason) => void;
  /** The reason of an error thrown before an answer. */
  reasonOf: (e: unknown) => GatewayReason;
}

/**
 * Asks the organization's gateway in its protocol: Anthropic's `POST /v1/messages` (system apart), or OpenAI's
 * `POST /v1/chat/completions` (system as the first message).
 */
export function gatewayAsk(link: GatewayLink): Ask {
  return async (p) => {
    const anthropic = link.protocol === 'anthropic';
    const body = anthropic
      ? { model: link.model, max_tokens: p.maxTokens, system: p.system, messages: [{ role: 'user', content: p.user }] }
      : {
          model: link.model,
          max_tokens: p.maxTokens,
          messages: [
            { role: 'system', content: p.system },
            { role: 'user', content: p.user },
          ],
        };
    try {
      const res = await link.fetch(`${link.baseUrl}${anthropic ? '/v1/messages' : '/v1/chat/completions'}`, {
        method: 'POST',
        headers: { ...(await link.headers()), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        link.failed(reasonOfStatus(res.status, false));
        return null;
      }
      let value: unknown;
      try {
        value = await res.json();
      } catch {
        link.failed('invalid_answer');
        return null;
      }
      const got = answerText(link.protocol, value);
      if ('reason' in got) {
        link.failed(got.reason);
        return null;
      }
      return got.text;
    } catch (e) {
      link.failed(link.reasonOf(e));
      return null;
    }
  };
}
