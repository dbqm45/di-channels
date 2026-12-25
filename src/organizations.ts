import type { Config, Deps } from './app.ts';
import { ORG } from './connections.ts';

/**
 * Which suite organizations this installation serves, which Slack workspace each one uses, and which organization a
 * request belongs to (docs/plan-wielodostepnosc.md). Every place that needs an organization or a bot token asks here,
 * never a request body.
 *
 * - The default organization (SUITE_ORGANIZATION) has the workspace of SLACK_BOT_TOKEN: the one of SLACK_TEAM_ID, or,
 *   without it and while no workspace is connected, any workspace (as before organizations). Once one is connected,
 *   the environment's workspace needs SLACK_TEAM_ID: a request from a workspace the app does not know is ignored.
 * - Every other organization has the workspace connected to it (installations.ts, `installations.json`). A connected
 *   workspace wins over the environment's, also for the default organization.
 * - A message from DI Decision belongs to the organization its signed body names (`organization`, decision 4), else to
 *   the default organization.
 * - What a workspace sends to DI Decision and DI Definition names its organization in the signed body when it is not
 *   the default one (`eventOrganization`, step 9); the default organization's events stay as they were.
 */
export interface Workspace {
  /** Slack's `team_id`; undefined for the environment's workspace without SLACK_TEAM_ID. */
  team?: string;
  /** undefined only for the environment's workspace without SUITE_ORGANIZATION (an installation of no organization). */
  organization?: string;
  token: string;
  source: 'env' | 'console';
}

const fromEnv = (cfg: Config, team?: string): Workspace => ({ ...((team ?? cfg.slackTeam) && { team: team ?? cfg.slackTeam }), ...(cfg.organization && { organization: cfg.organization }), token: cfg.slackBotToken, source: 'env' });

/** The organizations served: the default one and every one with a connected workspace. */
export function servedOrganizations(cfg: Config, deps: Pick<Deps, 'installations'>): string[] {
  return [...new Set([...(cfg.organization ? [cfg.organization] : []), ...(deps.installations?.organizations() ?? [])])];
}

/** Whether the admin console may read and change this organization's data here. */
export const serves = (cfg: Config, deps: Pick<Deps, 'installations'>, organization: string): boolean => servedOrganizations(cfg, deps).includes(organization);

/**
 * The workspace of a request Slack signed, by its `team_id`; undefined when the app has no installation there (the
 * request is then ignored). A connected workspace whose token does not open counts as none, never as the default's.
 */
export function workspaceOfTeam(cfg: Config, deps: Pick<Deps, 'installations'>, team: string | undefined): Workspace | undefined {
  if (team && deps.installations?.has(team)) {
    const i = deps.installations.find(team);
    return i && { team: i.team, organization: i.organization, token: i.token, source: 'console' };
  }
  const known = cfg.slackTeam ? team === cfg.slackTeam : !deps.installations?.organizations().length;
  return known ? fromEnv(cfg, team || undefined) : undefined;
}

/** The workspace an organization's direct messages go through; undefined when it has none. */
export function workspaceOfOrganization(cfg: Config, deps: Pick<Deps, 'installations'>, organization: string | undefined): Workspace | undefined {
  const i = organization ? deps.installations?.ofOrganization(organization) : undefined;
  if (i) return { team: i.team, organization: i.organization, token: i.token, source: 'console' };
  if (organization && deps.installations?.organizations().includes(organization)) return undefined;
  return organization === cfg.organization ? fromEnv(cfg) : undefined;
}

/**
 * The organization of a message from DI Decision: the `organization` of its body, which PDI_CHANNELS_SIGNING_SECRET
 * signs (decision 4 of docs/plan-wielodostepnosc.md), else the default organization (a DI Decision without
 * PDI_SUITE_ORGANIZATION, or one from before step 5).
 */
export function organizationOfPdi(cfg: Config, body: unknown): { organization: string | undefined } | { problem: string } {
  const named = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>).organization : undefined;
  if (named === undefined) return { organization: cfg.organization };
  return typeof named === 'string' && ORG.test(named) ? { organization: named } : { problem: 'organization: one suite organization alias' };
}

/** What a person is told when DI Decision or DI Definition does not serve the workspace's organization. */
export const NOT_YET = 'This is not set up for your organization yet.';

/**
 * The `organization` a workspace's events and questions carry (step 9, contract 0.44.0 `event.organization`): the
 * workspace's organization when it is not the default one, else none, so the default organization's events are
 * exactly what they were before organizations and a receiver that serves one organization keeps taking them.
 */
export const eventOrganization = (cfg: Pick<Config, 'organization'>, place: Pick<Workspace, 'organization'>): string | undefined =>
  place.organization !== undefined && place.organization !== cfg.organization ? place.organization : undefined;
