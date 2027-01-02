import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { handle, SETTINGS_PATH, type Config, type Deps, type Request } from '../src/app.ts';
import { diSignature } from '../src/definition.ts';
import { run, type Io } from '../src/delete-organization.ts';
import { fileInstallations, INSTALLATIONS_FILE } from '../src/installations.ts';
import { organizationSettings, settingsPath } from '../src/settings.ts';

// Step 7 of dbqm45/pdi docs/plan-usuwanie-organizacji.md: the operator deletes an organization from DI Channels: its
// Slack workspace is disconnected (auth.revoke) and its settings file deleted; the running server stops serving it.

const KEY = Buffer.alloc(32, 7);
const KEY_B64 = KEY.toString('base64');
const NOW = new Date('2027-01-02T12:00:00Z');
const TS = String(NOW.getTime() / 1000);
const ADMIN = 'console-admin-secret-0123456789abcdef';
const OLA = { name: 'Ola Nowak', id: '4f1c2a7e-0b1d-4c8e-9a51-2d3e4f5a6b7c' };

const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

type Revoke = 'ok' | 'refused' | 'down';
function world(revoke: Revoke = 'ok') {
  const dir = mkdtempSync(join(tmpdir(), 'di-channels-delete-'));
  dirs.push(dir);
  const store = fileInstallations(dir, KEY, () => {});
  store.put({ team: 'T0GLOBEX', organization: 'globex', token: 'xoxb-globex-secret', connected_at: '2026-12-01T00:00:00Z', connected_by: OLA });
  store.put({ team: 'T0INITECH', organization: 'initech', token: 'xoxb-initech-secret', connected_at: '2026-12-01T00:00:00Z' });
  mkdirSync(join(dir, 'settings'));
  for (const org of ['acme', 'globex', 'initech']) writeFileSync(settingsPath(dir, org), `${JSON.stringify({ settings: {}, history: [{ at: '2026-12-01T00:00:00Z', by: OLA, changed: ['quiet_hours'] }] })}\n`);
  const calls: { url: string; auth?: string }[] = [];
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
    calls.push({ url: String(url), ...(auth && { auth }) });
    if (revoke === 'down') throw new TypeError('fetch failed');
    return Response.json(revoke === 'ok' ? { ok: true, revoked: true } : { ok: false, error: 'invalid_auth' });
  }) as typeof fetch;
  const out: string[] = [];
  const err: string[] = [];
  const env: Record<string, string | undefined> = { SUITE_ORGANIZATION: 'acme', DI_CHANNELS_STATE_DIR: dir, DI_CHANNELS_TOKEN_KEY: KEY_B64 };
  const io: Io = { env, fetch: fakeFetch, out: (l) => void out.push(l), err: (l) => void err.push(l) };
  return { dir, store, calls, out, err, env, io };
}

const last = (lines: string[]) => JSON.parse(lines.at(-1) ?? 'null') as Record<string, unknown>;

describe('deleting an organization from DI Channels', () => {
  it('DO-01: --dry-run counts and changes nothing; --confirm revokes, removes and deletes; a rerun finds nothing', async () => {
    const w = world();
    const before = readFileSync(join(w.dir, INSTALLATIONS_FILE), 'utf8');
    assert.equal(await run(['globex', '--dry-run'], w.io), 0);
    assert.deepEqual(last(w.out), { organization: 'globex', dryRun: true, slackWorkspaces: 1, tokenRevoked: null, settingsFiles: 1 });
    assert.equal(readFileSync(join(w.dir, INSTALLATIONS_FILE), 'utf8'), before);
    assert.ok(existsSync(settingsPath(w.dir, 'globex')));
    assert.deepEqual(w.calls, [], 'a dry run asks Slack nothing');

    assert.equal(await run(['globex', '--confirm', 'globex'], w.io), 0);
    assert.deepEqual(last(w.out), { organization: 'globex', dryRun: false, slackWorkspaces: 1, tokenRevoked: true, settingsFiles: 1 });
    assert.deepEqual(w.calls, [{ url: 'https://slack.com/api/auth.revoke', auth: 'Bearer xoxb-globex-secret' }]);
    assert.deepEqual(w.store.organizations(), ['initech'], 'the other organization keeps its workspace');
    assert.ok(!existsSync(settingsPath(w.dir, 'globex')));
    assert.ok(existsSync(settingsPath(w.dir, 'initech')) && existsSync(settingsPath(w.dir, 'acme')));
    assert.match(w.err.join('\n'), /✓ nothing of globex was left in DI Channels/);

    assert.equal(await run(['globex', '--confirm', 'globex'], w.io), 0);
    assert.deepEqual(last(w.out), { organization: 'globex', dryRun: false, slackWorkspaces: 0, tokenRevoked: null, settingsFiles: 0 });
    assert.equal(w.calls.length, 1);
    assert.ok(!w.out.join('\n').includes('xoxb') && !w.err.join('\n').includes('xoxb') && !w.out.join('\n').includes('T0GLOBEX'), 'counts only');
  });

  it('DO-02: refusals change nothing and ask Slack nothing', async () => {
    const cases: [string[], RegExp, Record<string, string | undefined>?][] = [
      [[], /usage/],
      [['globex'], /usage/],
      [['globex', '--confirm'], /usage/],
      [['globex', '--dry-run', '--confirm', 'globex'], /usage/],
      [['globex', '--confirm', 'initech'], /must repeat the alias/],
      [['Globex', '--confirm', 'Globex'], /suite organization alias/],
      [['../acme', '--dry-run'], /suite organization alias/],
      [['acme', '--confirm', 'acme'], /default organization/],
      [['globex', '--confirm', 'globex'], /SUITE_ORGANIZATION is not set/, { SUITE_ORGANIZATION: '' }],
      [['globex', '--confirm', 'globex'], /DI_CHANNELS_TOKEN_KEY/, { DI_CHANNELS_TOKEN_KEY: 'short' }],
    ];
    for (const [args, says, env] of cases) {
      const w = world();
      Object.assign(w.env, env);
      assert.equal(await run(args, w.io), 2, args.join(' '));
      assert.match(w.err.join('\n'), says);
      assert.deepEqual(w.out, []);
      assert.deepEqual(w.calls, []);
      assert.deepEqual(w.store.organizations().sort(), ['globex', 'initech']);
      assert.ok(existsSync(settingsPath(w.dir, 'globex')) && existsSync(settingsPath(w.dir, 'acme')));
    }
  });

  it('DO-03: when Slack does not answer nothing is removed and a rerun retries', async () => {
    const w = world('down');
    assert.equal(await run(['globex', '--confirm', 'globex'], w.io), 1);
    assert.match(w.err.join('\n'), /Slack did not answer: nothing was removed/);
    assert.deepEqual(w.out, []);
    assert.deepEqual(w.store.organizations().sort(), ['globex', 'initech']);
    assert.ok(existsSync(settingsPath(w.dir, 'globex')));
  });

  it('DO-04: a token Slack refuses or that cannot be opened is still removed, with a step for the organization', async () => {
    const refused = world('refused');
    assert.equal(await run(['globex', '--confirm', 'globex'], refused.io), 0);
    assert.equal(last(refused.out).tokenRevoked, false);
    assert.match(refused.err.join('\n'), /removes the DI Channels app from its workspace/);
    assert.deepEqual(refused.store.organizations(), ['initech']);

    const noKey = world();
    delete noKey.env.DI_CHANNELS_TOKEN_KEY;
    assert.equal(await run(['globex', '--confirm', 'globex'], noKey.io), 0);
    assert.equal(last(noKey.out).tokenRevoked, false);
    assert.deepEqual(noKey.calls, [], 'a token that cannot be opened is not sent');
    assert.match(noKey.err.join('\n'), /cannot be opened here/);
    assert.deepEqual(noKey.store.organizations(), ['initech']);
  });

  it('DO-05: without DI_CHANNELS_STATE_DIR there is nothing to delete', async () => {
    const w = world();
    delete w.env.DI_CHANNELS_STATE_DIR;
    assert.equal(await run(['globex', '--confirm', 'globex'], w.io), 0);
    assert.deepEqual(last(w.out), { organization: 'globex', dryRun: false, slackWorkspaces: 0, tokenRevoked: null, settingsFiles: 0 });
  });

  it('DO-06: the running server stops serving the organization without a restart', async () => {
    const w = world();
    const cfg: Config = {
      organization: 'acme', slackSigningSecret: 'slack-signing', slackBotToken: 'xoxb-acme-env', slackTeam: 'T0ACME',
      definition: { url: 'https://definition.example.com', secret: 'di' }, workspaces: {}, suiteAdmin: { secret: ADMIN, organization: 'acme' }, tokenKey: KEY,
    };
    const deps: Deps = { fetch: w.io.fetch, now: () => NOW, defer: () => {}, log: () => {}, seen: new Set<string>(), installations: w.store, settings: organizationSettings(w.dir, () => {}) };
    const ask = (org: string): Request => ({ method: 'GET', path: SETTINGS_PATH, query: `organization=${org}`, headers: { 'x-di-timestamp': TS, 'x-di-signature': diSignature(ADMIN, TS, `GET.${SETTINGS_PATH}?organization=${org}.`) }, body: '' });
    assert.equal((await handle(ask('globex'), cfg, deps)).status, 200);
    assert.equal(await run(['globex', '--confirm', 'globex'], w.io), 0);
    assert.equal((await handle(ask('globex'), cfg, deps)).status, 404, 'no longer served');
    assert.equal((await handle(ask('initech'), cfg, deps)).status, 200);
    assert.equal((await handle(ask('acme'), cfg, deps)).status, 200);
  });
});
