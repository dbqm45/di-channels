import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

// The Dockerfile copies only package.json and src/, with no npm install: that holds while the service has no
// runtime dependencies (CLAUDE.md) and src/ imports only node: modules and its own files.
const dockerfile = readFileSync('Dockerfile', 'utf8');
const compose = readFileSync('compose.yaml', 'utf8');
const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string>; dependencies?: Record<string, string> };

describe('container image', () => {
  it('needs no npm install: no runtime dependencies, src/ imports only node: and its own files', () => {
    assert.equal(pkg.dependencies, undefined);
    assert.doesNotMatch(dockerfile, /npm (ci|install)/);
    for (const file of readdirSync('src')) {
      const text = readFileSync(`src/${file}`, 'utf8');
      for (const m of text.matchAll(/^import[^'"]*['"]([^'"]+)['"]/gm)) {
        const from = m[1] ?? '';
        assert.ok(from.startsWith('node:') || /^\.\/[\w-]+\.ts$/.test(from), `src/${file} imports ${from}`);
      }
    }
  });

  it('starts the same server as npm start, as an unprivileged user, with a health check', () => {
    assert.match(pkg.scripts.start ?? '', / src\/server\.ts$/);
    assert.match(dockerfile, /^COPY src \.\/src$/m);
    assert.match(dockerfile, /^CMD \["node", "src\/server\.ts"\]$/m);
    assert.match(dockerfile, /^USER node$/m);
    assert.match(dockerfile, /wget -qO- http:\/\/127\.0\.0\.1:3100\/health/);
  });

  it('keeps secrets out of the build context and publishes the port on the machine only', () => {
    const ignored = readFileSync('.dockerignore', 'utf8').split('\n');
    for (const pattern of ['**/.env', '**/.env.*', '**/node_modules', '.git']) assert.ok(ignored.includes(pattern), pattern);
    assert.match(compose, /"127\.0\.0\.1:\$\{DI_CHANNELS_PORT:-3100\}:3100"/);
    assert.match(compose, /env_file: \.env/);
  });

  it('keeps the delivery marks in a volume the unprivileged user can write', () => {
    assert.match(dockerfile, /^RUN mkdir \/data && chown node:node \/data$/m);
    assert.match(dockerfile, /^ENV DI_CHANNELS_STATE_DIR=\/data$/m);
    assert.ok(dockerfile.indexOf('chown node:node /data') < dockerfile.indexOf('USER node'));
    assert.match(compose, /- state:\/data/);
  });
});
