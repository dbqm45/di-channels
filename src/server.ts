import { createServer } from 'node:http';
import { handle, type Response } from './app.ts';
import { configFrom } from './config.ts';
import { slackUsers, suitePeople } from './suite.ts';
import { trackSlack, type SlackHealth } from './connections.ts';

const MAX_BODY = 64 * 1024;

const cfg = configFrom(process.env);
const seen = new Set<string>();
const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
const slackHealth: SlackHealth = {};
const fetchTracked = trackSlack(fetch, slackHealth, () => new Date());
const suitePerson = cfg.suite && suitePeople(cfg.suite, { fetch: fetchTracked, now: () => new Date(), log, slackBotToken: cfg.slackBotToken });
const slackUserOf = cfg.suite && slackUsers(cfg.suite, { fetch: fetchTracked, now: () => new Date(), log, slackBotToken: cfg.slackBotToken });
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
      ...(suitePerson && { suitePerson }),
      ...(slackUserOf && { slackUserOf }),
    }).catch((e: unknown) => {
      log(`request failed: ${e instanceof Error ? e.message : 'unknown error'}`);
      return { status: 500 } as Response;
    });
    log(`${req.method} ${(req.url ?? '/').split('?')[0]} → ${out.status} (${Date.now() - started} ms)`);
    res.writeHead(out.status, out.body === undefined ? {} : { 'content-type': 'application/json' });
    res.end(out.body === undefined ? '' : JSON.stringify(out.body));
  });
});
const port = Number(process.env.PORT ?? 3100);
server.listen(port, () => {
  log(`di-channels on :${port}`);
  log(cfg.suite ? `suite person as author: on (di-identity ${cfg.suite.identityUrl})` : 'suite person as author: off (set SUITE_ISSUER, SUITE_CLIENT_SECRET and DI_IDENTITY_URL)');
  log(cfg.suiteConnections ? `connection state for the admin console: on (organization ${cfg.suiteConnections.organization})` : 'connection state for the admin console: off (set SUITE_CONNECTIONS_SECRET and SUITE_ORGANIZATION)');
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
