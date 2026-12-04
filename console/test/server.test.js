import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.js';
import { loadConfig } from '../server/config.js';
import { createMockSnapshot, MOCK_SCENARIOS } from '../server/mock.js';

let server;
let base;

beforeAll(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'helios-static-'));
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>t</title>');
  mkdirSync(path.join(dir, 'assets'));
  writeFileSync(path.join(dir, 'assets', 'app.js'), 'console.log(1)'.repeat(200));
  const config = { ...loadConfig({ MOCK: '1' }), staticDir: dir };
  server = createServer(config, { getSnapshot: async (p) => createMockSnapshot(Date.now(), p.get('scenario') ?? 'nominal', []) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());

describe('http server', () => {
  it('answers /healthz', async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, mode: 'mock' });
  });
  it('serves the snapshot uncached with a CSP', async () => {
    const res = await fetch(`${base}/api/status?scenario=vpn-down`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    const s = await res.json();
    expect(s.demo).toBe(true);
    expect(s.vpn.state).toBe('stopped');
  });
  it('serves hashed assets as immutable and gzips them', async () => {
    const res = await fetch(`${base}/assets/app.js`, { headers: { 'Accept-Encoding': 'gzip' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('immutable');
    expect(await res.text()).toContain('console.log(1)');
  });
  it('falls back to index.html for app routes and blocks path traversal', async () => {
    expect((await fetch(`${base}/some/route`)).status).toBe(200);
    expect((await fetch(`${base}/..%2f..%2fetc%2fpasswd`)).status).toBe(404);
    expect((await fetch(`${base}/api/nope`)).status).toBe(404);
  });
  it('rejects non-GET methods', async () => {
    expect((await fetch(`${base}/api/status`, { method: 'POST' })).status).toBe(405);
  });
});

describe('mock snapshot', () => {
  it('is labelled demo and has all seven services in every scenario', () => {
    for (const sc of MOCK_SCENARIOS) {
      const s = createMockSnapshot(1_700_000_000_000, sc, []);
      expect(s.demo).toBe(true);
      expect(s.services).toHaveLength(7);
    }
    expect(createMockSnapshot(0, 'empty', []).queue.items).toHaveLength(0);
  });
});
