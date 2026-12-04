import { describe, expect, it } from 'vitest';
import { loadConfig } from '../server/config.js';
import { createCollector, mapQueueRecord } from '../server/snapshot.js';
import { ENV, fakeFetch, fakeStatfs, hang, healthyRoutes, json, refused } from './helpers.js';

const collect = (routes, envOverride = {}, statfs = fakeStatfs) => {
  const config = loadConfig({ ...ENV, ...envOverride });
  const fetchImpl = fakeFetch(routes);
  const collector = createCollector({ config, fetchImpl, statfs });
  return { snapshot: collector.collect(), fetchImpl, collector };
};
const svc = (s, id) => s.services.find((x) => x.id === id);

describe('snapshot builder: all services up', () => {
  it('reports every service up with version and latency', async () => {
    const s = await collect(healthyRoutes()).snapshot;
    expect(s.demo).toBe(false);
    expect(s.services.map((x) => x.id)).toEqual(['seerr', 'radarr', 'sonarr', 'prowlarr', 'gluetun', 'deluge', 'jellyfin']);
    for (const x of s.services) {
      expect(x.state, x.id).toBe('up');
      expect(typeof x.latencyMs).toBe('number');
    }
    expect(svc(s, 'radarr').version).toBe('5.26.2.10099');
    expect(svc(s, 'jellyfin').version).toBe('10.10.7');
    expect(svc(s, 'deluge').version).toBe('2.1.1');
  });

  it('builds VPN, downloads, queue, library, disk and links', async () => {
    const s = await collect(healthyRoutes()).snapshot;
    expect(s.vpn).toMatchObject({ state: 'running', publicIp: '203.0.113.9', country: 'Netherlands', city: 'Amsterdam' });
    expect(s.downloads).toMatchObject({ state: 'up', downloadRate: 2048, uploadRate: 512 });
    expect(s.downloads.counts).toMatchObject({ total: 4, downloading: 1, seeding: 2, paused: 1 });
    expect(s.queue.items).toHaveLength(1);
    expect(s.queue.items[0]).toMatchObject({ source: 'radarr', progress: 0.75, timeLeft: '00:12:34', status: 'downloading', health: 'ok' });
    expect(s.library.movies).toMatchObject({ state: 'up', total: 3, onDisk: 2 });
    expect(s.library.series).toMatchObject({ state: 'up', total: 2, episodesOnDisk: 15 });
    expect(s.library.indexers).toMatchObject({ state: 'up', total: 3, enabled: 2 });
    expect(s.library.requests).toBeNull(); // Seerr needs auth: omitted, not invented
    expect(s.disk).toMatchObject({ state: 'up', total: 4096 * 1000, free: 4096 * 250 });
    expect(s.links.map((l) => l.url)).toContain('http://helios.lan:8096/');
  });

  it('sends API keys only to the services, and the Deluge session cookie after login', async () => {
    const { snapshot, fetchImpl } = collect(healthyRoutes());
    const s = await snapshot;
    const radarr = fetchImpl.calls.find((c) => c.key.startsWith('GET http://radarr/api/v3/system/status'));
    expect(radarr.init.headers['X-Api-Key']).toBe('rk');
    const glu = fetchImpl.calls.find((c) => c.key.startsWith('GET http://gluetun/v1/vpn/status'));
    expect(glu.init.headers['X-API-Key']).toBe('gk');
    const ui = fetchImpl.calls.find((c) => c.key.endsWith('web.update_ui'));
    expect(ui.init.headers.Cookie).toBe('_session_id=abc');
    expect(JSON.stringify(s)).not.toMatch(/"rk"|"sk"|"pk"|"gk"|"dp"/);
  });
});

describe('snapshot builder: failures stay local', () => {
  it('marks a refused service down with an error, others unaffected', async () => {
    const routes = { ...healthyRoutes(), 'GET http://radarr/api/v3/system/status': refused };
    const s = await collect(routes).snapshot;
    expect(svc(s, 'radarr')).toMatchObject({ state: 'down', error: 'connection refused', version: null });
    expect(s.queue.sources.radarr).toMatchObject({ state: 'unknown', error: 'connection refused' });
    expect(s.library.movies.state).toBe('unknown');
    expect(svc(s, 'sonarr').state).toBe('up');
    expect(s.queue.items).toHaveLength(0);
  });

  it('turns a hanging service into a timeout instead of blocking the snapshot', async () => {
    const routes = { ...healthyRoutes(), 'GET http://jellyfin/System/Info/Public': hang };
    const started = Date.now();
    const s = await collect(routes).snapshot;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(svc(s, 'jellyfin')).toMatchObject({ state: 'down', error: 'timeout after 200 ms' });
    expect(svc(s, 'seerr').state).toBe('up');
  });

  it('times out even when fetch ignores the abort signal', async () => {
    const routes = { ...healthyRoutes(), 'GET http://seerr/api/v1/status': () => new Promise(() => {}) };
    const s = await collect(routes).snapshot;
    expect(svc(s, 'seerr')).toMatchObject({ state: 'down', error: 'timeout after 200 ms' });
  });

  it('reports a rejected API key as degraded', async () => {
    const routes = { ...healthyRoutes(), 'GET http://prowlarr/api/v1/system/status': () => json({}, 401) };
    const s = await collect(routes).snapshot;
    expect(svc(s, 'prowlarr')).toMatchObject({ state: 'degraded', error: 'API key rejected (HTTP 401)' });
    expect(s.library.indexers.state).toBe('unknown');
  });

  it('reports a stopped tunnel and falls back to /v1/openvpn/status on old Gluetun', async () => {
    const routes = {
      ...healthyRoutes(),
      'GET http://gluetun/v1/vpn/status': () => new Response('', { status: 404 }),
      'GET http://gluetun/v1/openvpn/status': () => json({ status: 'stopped' }),
      'GET http://gluetun/v1/publicip/ip': () => json({ public_ip: '' }),
    };
    const s = await collect(routes).snapshot;
    expect(svc(s, 'gluetun').state).toBe('up');
    expect(s.vpn).toMatchObject({ state: 'stopped', publicIp: null });
  });

  it('gives VPN state unknown when Gluetun is unreachable', async () => {
    const routes = { ...healthyRoutes(), 'GET http://gluetun/v1/vpn/status': refused };
    const s = await collect(routes).snapshot;
    expect(svc(s, 'gluetun').state).toBe('down');
    expect(s.vpn.state).toBe('unknown');
  });

  it('handles a Deluge login rejection as degraded', async () => {
    const routes = { ...healthyRoutes(), 'POST http://deluge/json auth.login': () => json({ result: false, error: null, id: 1 }) };
    const s = await collect(routes).snapshot;
    expect(svc(s, 'deluge').state).toBe('degraded');
    expect(s.downloads).toMatchObject({ state: 'unknown', downloadRate: null });
  });

  it('connects the Deluge Web UI to the first daemon host when needed', async () => {
    const routes = {
      ...healthyRoutes(),
      'POST http://deluge/json web.connected': () => json({ result: false, error: null, id: 2 }),
      'POST http://deluge/json web.get_hosts': () => json({ result: [['host1', '127.0.0.1', 58846, 'Online']], error: null, id: 3 }),
      'POST http://deluge/json web.connect': () => json({ result: [], error: null, id: 4 }),
    };
    const { snapshot, fetchImpl } = collect(routes);
    const s = await snapshot;
    expect(fetchImpl.calls.some((c) => c.key.endsWith('web.connect'))).toBe(true);
    expect(svc(s, 'deluge').state).toBe('up');
  });

  it('survives every source failing at once', async () => {
    const s = await collect({}, {}, async () => {
      throw Object.assign(new Error('nope'), { code: 'ENOENT' });
    }).snapshot;
    expect(s.services).toHaveLength(7);
    expect(s.disk).toMatchObject({ state: 'unknown', total: null });
    expect(s.vpn.state).toBe('unknown');
  });

  it('marks services unknown when their URL or API key is not configured', async () => {
    const s = await collect(healthyRoutes(), { RADARR_API_KEY: '', SEERR_URL: '' }).snapshot;
    expect(svc(s, 'radarr')).toMatchObject({ state: 'unknown', error: 'RADARR_API_KEY not set' });
    expect(svc(s, 'seerr')).toMatchObject({ state: 'unknown', error: 'SEERR_URL not set' });
  });

  it('reads the pending request count when Seerr allows it', async () => {
    const routes = { ...healthyRoutes(), 'GET http://seerr/api/v1/request/count': () => json({ pending: 3, processing: 1 }) };
    const s = await collect(routes).snapshot;
    expect(s.library.requests).toMatchObject({ pending: 3, processing: 1 });
  });

  it('keeps the last good library count when a refresh fails', async () => {
    const routes = healthyRoutes();
    const config = loadConfig({ ...ENV, LIBRARY_EVERY: '1' });
    const fetchImpl = fakeFetch(routes);
    const collector = createCollector({ config, fetchImpl, statfs: fakeStatfs });
    await collector.collect();
    routes['GET http://radarr/api/v3/movie'] = refused;
    const s = await collector.collect();
    expect(s.library.movies).toMatchObject({ state: 'up', total: 3, stale: true });
  });
});

describe('mapQueueRecord', () => {
  it('computes progress from size and sizeleft and flags warnings', () => {
    const q = mapQueueRecord('sonarr', { id: 1, title: 'X', size: 200, sizeleft: 50, status: 'Downloading', trackedDownloadStatus: 'warning', statusMessages: [{ title: 't', messages: ['stalled'] }] });
    expect(q).toMatchObject({ id: 'sonarr-1', progress: 0.75, status: 'downloading', health: 'warning', message: 'stalled' });
  });
  it('gives null progress when the size is unknown', () => {
    expect(mapQueueRecord('radarr', { id: 2, title: 'Y', size: 0, sizeleft: 0 }).progress).toBeNull();
  });
});
