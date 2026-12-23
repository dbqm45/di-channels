import type { Config } from './app.ts';

/**
 * Which suite organizations this installation serves, and which organization a request belongs to (step 1 of
 * docs/plan-wielodostepnosc.md). Settings and the organization's model are kept per organization; every place that
 * needs an organization asks here, never a request body.
 *
 * For now there is one: the default organization (SUITE_ORGANIZATION). Every Slack workspace the app answers and
 * every message from DI Decision belongs to it. Step 2 gives each Slack workspace its own organization, step 5 the
 * messages from DI Decision.
 */
export function servedOrganizations(cfg: Config): string[] {
  return cfg.organization ? [cfg.organization] : [];
}

/** Whether the admin console may read and change this organization's data here. */
export const serves = (cfg: Config, organization: string): boolean => servedOrganizations(cfg).includes(organization);

/**
 * The organization of a Slack workspace (`team_id` of a request Slack signed); undefined without SUITE_ORGANIZATION
 * (then the settings are the installation's own, `settings.json`).
 */
export function organizationOfTeam(cfg: Config, _team: string | undefined): string | undefined {
  return cfg.organization;
}

/** The organization of a message from DI Decision (signed with PDI_CHANNELS_SIGNING_SECRET). */
export function organizationOfPdi(cfg: Config): string | undefined {
  return cfg.organization;
}
