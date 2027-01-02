import { existsSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileInstallations, tokenKeyFrom } from './installations.ts';
import { settingsPath } from './settings.ts';
import { revokeOutcome } from './slack-oauth.ts';

/**
 * The suite operator's removal of an organization from DI Channels (step 7 of dbqm45/pdi
 * docs/plan-usuwanie-organizacji.md, after DI Identity's `org freeze`):
 *
 *   node src/delete-organization.ts <alias> --dry-run
 *   node src/delete-organization.ts <alias> --confirm <alias>
 *
 * It disconnects the organization's Slack workspace as the console's DELETE does (`auth.revoke`, then the entry leaves
 * `installations.json`) and deletes `settings/<alias>.json` with its history. The running server reads both files
 * again for every request, so it stops serving the organization without a restart. The default organization
 * (SUITE_ORGANIZATION, whose workspace comes from SLACK_BOT_TOKEN) is refused. The delivery marks hold no organization
 * (hashes of message ids) and expire after 14 days on their own. It prints counts only, never a token, a workspace or
 * a person. When Slack cannot be reached nothing is removed and the command exits 1, so running it again retries.
 */
const ALIAS = /^[a-z0-9][a-z0-9-]{0,62}$/;
const USAGE = 'usage: delete-organization <alias> --dry-run | --confirm <alias>';

export interface Io {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface Outcome {
  organization: string;
  dryRun: boolean;
  slackWorkspaces: number;
  /** Whether Slack revoked the bot token; null when nothing was (or would be) revoked. */
  tokenRevoked: boolean | null;
  settingsFiles: number;
}

/** Runs the command; the exit code: 0 done, 1 Slack did not answer (nothing removed), 2 refused before any change. */
export async function run(args: string[], io: Io): Promise<number> {
  const [alias, mode, confirm, ...rest] = args;
  const dryRun = mode === '--dry-run' && confirm === undefined;
  if (!alias || rest.length || !(dryRun || (mode === '--confirm' && confirm !== undefined))) {
    io.err(`✗ ${USAGE}`);
    return 2;
  }
  if (!ALIAS.test(alias)) {
    io.err('✗ the alias is a suite organization alias: small letters, digits and hyphens');
    return 2;
  }
  if (!dryRun && confirm !== alias) {
    io.err('✗ --confirm must repeat the alias');
    return 2;
  }
  const home = io.env.SUITE_ORGANIZATION?.trim();
  if (!home) {
    io.err('✗ SUITE_ORGANIZATION is not set: without it DI Channels serves no organizations');
    return 2;
  }
  if (alias === home) {
    io.err('✗ the default organization (SUITE_ORGANIZATION) is never deleted');
    return 2;
  }
  const dir = io.env.DI_CHANNELS_STATE_DIR?.trim();
  const outcome: Outcome = { organization: alias, dryRun, slackWorkspaces: 0, tokenRevoked: null, settingsFiles: 0 };
  if (dir) {
    let key: Buffer | undefined;
    try {
      key = io.env.DI_CHANNELS_TOKEN_KEY?.trim() ? tokenKeyFrom(io.env.DI_CHANNELS_TOKEN_KEY.trim()) : undefined;
    } catch (e) {
      io.err(`✗ ${e instanceof Error ? e.message : 'DI_CHANNELS_TOKEN_KEY cannot be read'}`);
      return 2;
    }
    const notes: string[] = [];
    const store = fileInstallations(dir, key, (msg) => notes.push(msg));
    const held = store.infoOf(alias);
    if (held) {
      outcome.slackWorkspaces = 1;
      const opened = store.ofOrganization(alias);
      if (!dryRun) {
        if (opened) {
          const revoked = await revokeOutcome(io.fetch, opened.token);
          if (revoked === 'no-answer') {
            io.err('✗ Slack did not answer: nothing was removed; run the command again');
            return 1;
          }
          outcome.tokenRevoked = revoked === 'revoked';
        } else {
          outcome.tokenRevoked = false;
        }
        store.remove(held.team);
        if (!outcome.tokenRevoked) io.err(`! Slack did not revoke the bot token${opened ? '' : ' (it cannot be opened here)'}: the organization removes the DI Channels app from its workspace`);
      }
    }
    const settings = settingsPath(dir, alias);
    if (existsSync(settings)) {
      outcome.settingsFiles = 1;
      if (!dryRun) unlinkSync(settings);
    }
  }
  io.out(JSON.stringify(outcome));
  if (!dryRun) io.err(`✓ nothing of ${alias} was left in DI Channels`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2), { env: process.env, fetch, out: (l) => console.log(l), err: (l) => console.error(l) });
}
