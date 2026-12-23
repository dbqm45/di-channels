import { createServer } from 'node:http';
import { handle, type Response } from './app.ts';
import { configFrom } from './config.ts';
import { slackUsers, suitePeople } from './suite.ts';
import { trackSlack, type SlackHealths } from './connections.ts';
import { fileInstallations } from './installations.ts';
import { fileMarks, memoryMarks, stateDir, type Marks } from './marks.ts';
import { moveSettings, noOrganizationSettings, organizationSettings } from './settings.ts';
import { SuiteModels } from './suite-model.ts';

const MAX_BODY = 64 * 1024;

const cfg = configFrom(process.env);
const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
const dir = process.env.DI_CHANNELS_STATE_DIR?.trim() ? stateDir(process.env.DI_CHANNELS_STATE_DIR) : undefined;
const shared = dir ? fileMarks(dir, { now: () => new Date(), log }) : undefined;
const seen: Marks = shared ?? memoryMarks();
const settings = dir ? organizationSettings(dir, log) : noOrganizationSettings();
const installations = dir ? fileInstallations(dir, cfg.tokenKey, log) : undefined;
if (dir && cfg.organization) {
  const moved = moveSettings(dir, cfg.organization);
  if (moved === 'moved') log(`settings: settings.json is now the settings of the organization ${cfg.organization}`);
  if (moved === 'kept') log(`settings: settings.json is no longer read: the organization ${cfg.organization} already has its own settings`);
}
const SWEEP_MS = 6 * 3_600_000;
const sweep = () => {
  try {
    const removed = shared?.sweep() ?? 0;
    if (removed) log(`marks: removed ${removed} older than the kept days`);
  } catch (e) {
    log(`marks: sweep failed: ${e instanceof Error ? e.message : 'unknown error'}`);
  }
};
if (shared) {
  sweep();
  setInterval(sweep, SWEEP_MS).unref();
}
const slackHealth: SlackHealths = new Map();
const fetchTracked = trackSlack(fetch, slackHealth, () => new Date());
const suitePerson = cfg.suite && suitePeople(cfg.suite, { fetch: fetchTracked, now: () => new Date(), log });
const slackUserOf = cfg.suite && slackUsers(cfg.suite, { fetch: fetchTracked, now: () => new Date(), log });
const suiteModels = cfg.suite && cfg.model ? new SuiteModels(cfg.suite, cfg.model, { fetch, now: () => new Date(), log }) : undefined;
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (c: Buffer) => {
    size += c.length;
    if (size > MAX_BODY) req.destroy();
    else chunks.push(c);
  });
  req.on('end', async () => {
    const started = Date.now();
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
    const [path = '/', query] = (req.url ?? '/').split(/\?(.*)/s);
    const out = await handle({ method: req.method ?? 'GET', path, ...(query && { query }), headers, body: Buffer.concat(chunks).toString('utf8') }, cfg, {
      fetch: fetchTracked,
      slackHealth,
      now: () => new Date(),
      defer: (work) => void work.catch((e: unknown) => log(`after-reply work failed: ${e instanceof Error ? e.message : 'unknown error'}`)),
      log,
      seen,
      settings,
      ...(installations && { installations }),
      ...(suitePerson && { suitePerson }),
      ...(slackUserOf && { slackUserOf }),
      ...(suiteModels && { suiteModels }),
    }).catch((e: unknown) => {
      log(`request failed: ${e instanceof Error ? e.message : 'unknown error'}`);
      return { status: 500 } as Response;
    });
    log(`${req.method} ${(req.url ?? '/').split('?')[0]} → ${out.status} (${Date.now() - started} ms)`);
    // A page (the Slack install's result) comes as text with its own content type; anything else is JSON.
    const page = typeof out.body === 'string' && !!out.headers?.['content-type'];
    res.writeHead(out.status, { ...out.headers, ...(out.body !== undefined && !page && { 'content-type': 'application/json' }) });
    res.end(out.body === undefined ? '' : page ? (out.body as string) : JSON.stringify(out.body));
  });
});
const port = Number(process.env.PORT ?? 3100);
server.listen(port, () => {
  log(`di-channels on :${port}`);
  log(dir ? `delivery marks: in ${dir} (shared by replicas, kept over restarts)` : 'delivery marks: in memory (one replica; set DI_CHANNELS_STATE_DIR to keep them)');
  const connected = installations?.organizations() ?? [];
  log(`Slack workspaces: the environment's (${cfg.slackTeam ?? (connected.length ? 'off: set SLACK_TEAM_ID' : 'any')})${dir ? `, ${connected.length} connected to organizations${cfg.tokenKey ? '' : ' (DI_CHANNELS_TOKEN_KEY is not set: none usable, none can be added)'}` : ''}`);
  log(cfg.suite ? `suite person as author: on (di-identity ${cfg.suite.identityUrl})` : 'suite person as author: off (set SUITE_ISSUER, SUITE_CLIENT_SECRET and DI_IDENTITY_URL)');
  log(cfg.suiteAdmin ? `settings for the admin console: on (organization ${cfg.suiteAdmin.organization}${dir ? '' : ', read only without DI_CHANNELS_STATE_DIR'})` : 'settings for the admin console: off (set SUITE_ADMIN_SECRET and SUITE_ORGANIZATION)');
  log(cfg.suiteConnections ? `connection state for the admin console: on (organization ${cfg.suiteConnections.organization})` : 'connection state for the admin console: off (set SUITE_CONNECTIONS_SECRET and SUITE_ORGANIZATION)');
  log(
    cfg.model
      ? `the organization's model: read from di-identity (organization ${cfg.model.organization}; gateway credential: ${[cfg.model.modelClientSecret && cfg.model.modelClientId, cfg.model.gatewayKey && 'DI_CHANNELS_AI_GATEWAY_KEY'].filter(Boolean).join(', ') || 'none'}; console routes ${cfg.model.secret ? 'on' : 'off'})`
      : `the organization's model: off (set the suite link and SUITE_ORGANIZATION); suggestions and summaries: ${cfg.suggest?.classifier ? 'ANTHROPIC_API_KEY' : 'off'}`,
  );
  if (cfg.waiting) log(cfg.suite ? 'asked of you and personal digests: on' : 'asked of you and personal digests: off (needs the suite link); the approver digest is on');
});

// In a container Node is process 1, which gets no default signal handling: without this, `docker stop` waits its
// 10 seconds and kills the process. Finish the requests in flight, then exit; 5 seconds at most.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    log(`${signal}: stopping`);
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
