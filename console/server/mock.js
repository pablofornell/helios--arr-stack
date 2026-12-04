// MOCK=1: a realistic fake snapshot for design work and screenshots.
// Every snapshot has demo: true so the UI labels it "demo data".
// Scenarios (GET /api/status?scenario=...): nominal (default), degraded, vpn-down, empty.

import { SCHEMA_VERSION, SERVICE_META } from './snapshot.js';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

const BASE_SERVICES = {
  seerr: { state: 'up', latencyMs: 18, version: '2.7.3', error: null },
  radarr: { state: 'up', latencyMs: 24, version: '5.26.2.10099', error: null },
  sonarr: { state: 'up', latencyMs: 27, version: '4.0.15.2941', error: null },
  prowlarr: { state: 'up', latencyMs: 31, version: '1.37.0.5076', error: null },
  gluetun: { state: 'up', latencyMs: 6, version: null, error: null },
  deluge: { state: 'up', latencyMs: 42, version: '2.1.1', error: null },
  jellyfin: { state: 'up', latencyMs: 12, version: '10.10.7', error: null },
};

// Public-domain titles, so the demo never looks like a real library.
const QUEUE = [
  { source: 'radarr', title: 'Metropolis.1927.Restored.1080p.BluRay.x264', size: 9.4 * GiB, base: 0.62, speed: 0.0009, status: 'downloading' },
  { source: 'sonarr', title: 'The.Cisco.Kid.S01E04.720p.WEB-DL', size: 1.1 * GiB, base: 0.88, speed: 0.002, status: 'downloading' },
  { source: 'radarr', title: 'Nosferatu.1922.1080p.BluRay.FLAC.x264', size: 6.2 * GiB, base: 0.31, speed: 0.0006, status: 'downloading' },
  { source: 'sonarr', title: 'Bonanza.S01E07.1080p.WEB-DL.AAC2.0', size: 2.3 * GiB, base: 0.08, speed: 0.0004, status: 'downloading' },
  { source: 'radarr', title: 'His.Girl.Friday.1940.1080p.BluRay', size: 7.8 * GiB, base: 0, speed: 0, status: 'queued' },
];

const pad = (n) => String(n).padStart(2, '0');
const timespan = (seconds) => {
  const s = Math.max(0, Math.round(seconds));
  const d = Math.floor(s / 86400);
  const hms = `${pad(Math.floor((s % 86400) / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
  return d > 0 ? `${d}.${hms}` : hms;
};

export const MOCK_SCENARIOS = ['nominal', 'degraded', 'vpn-down', 'empty'];

export function createMockSnapshot(nowMs, scenario = 'nominal', links = []) {
  const t = (nowMs / 1000) % 3600; // progress drifts slowly so the demo feels live
  const services = Object.fromEntries(Object.entries(BASE_SERVICES).map(([k, v]) => [k, { ...v }]));
  let vpn = {
    provider: 'NordVPN',
    state: 'running',
    publicIp: '203.0.113.47',
    country: 'Netherlands',
    city: 'Amsterdam',
    region: 'North Holland',
    organization: 'NordVPN P2P',
    error: null,
  };
  let downloadRate = 18.4 * MiB + Math.round(Math.sin(t / 7) * 2.1 * MiB);
  let uploadRate = 1.2 * MiB + Math.round(Math.cos(t / 5) * 0.3 * MiB);
  let queueItems = QUEUE.map((q, i) => {
    const progress = q.speed ? Math.min(0.995, q.base + ((t * q.speed) % (1 - q.base))) : 0;
    const left = q.size * (1 - progress);
    const health = i === 3 && scenario === 'degraded' ? 'warning' : 'ok';
    return {
      id: `${q.source}-${i + 1}`,
      source: q.source,
      title: q.title,
      size: Math.round(q.size),
      sizeLeft: Math.round(left),
      progress,
      status: q.status,
      health,
      message: health === 'warning' ? 'No connectable peers; stalled for 14 min' : null,
      timeLeft: q.speed ? timespan(left / (downloadRate / 3)) : null,
      eta: null,
      client: 'Deluge',
    };
  });

  if (scenario === 'degraded') {
    services.prowlarr = { state: 'degraded', latencyMs: 1840, version: null, error: 'API key rejected (HTTP 401)' };
    services.seerr = { state: 'down', latencyMs: null, version: null, error: 'connection refused' };
  }
  if (scenario === 'vpn-down') {
    vpn = { ...vpn, state: 'stopped', publicIp: null, country: null, city: null, region: null, organization: null };
    services.deluge = { ...services.deluge, latencyMs: 55 };
    downloadRate = 0;
    uploadRate = 0;
    queueItems = queueItems.map((q) => ({ ...q, status: q.status === 'downloading' ? 'paused' : q.status, timeLeft: null, health: 'warning', message: 'Stalled: tunnel down' }));
  }
  if (scenario === 'empty') {
    queueItems = [];
    downloadRate = 0;
    uploadRate = 0.2 * MiB;
  }

  const counts = {
    total: 63,
    downloading: queueItems.filter((q) => q.status === 'downloading').length,
    seeding: 54,
    paused: queueItems.filter((q) => q.status === 'paused').length,
    queued: queueItems.filter((q) => q.status === 'queued').length,
    error: 0,
  };

  return {
    schema: SCHEMA_VERSION,
    demo: true,
    scenario,
    generatedAt: new Date(nowMs - 2_000).toISOString(),
    durationMs: 214,
    intervalMs: 10_000,
    services: SERVICE_META.map((m) => ({ ...m, ...services[m.id] })),
    vpn,
    downloads: { state: 'up', downloadRate, uploadRate, counts, error: null },
    queue: {
      items: queueItems,
      total: queueItems.length,
      sources: {
        radarr: { state: 'up', total: queueItems.filter((q) => q.source === 'radarr').length, error: null },
        sonarr: { state: 'up', total: queueItems.filter((q) => q.source === 'sonarr').length, error: null },
      },
    },
    library: {
      movies: { state: 'up', total: 1284, onDisk: 1197, error: null },
      series: { state: 'up', total: 162, episodesOnDisk: 8431, error: null },
      indexers:
        scenario === 'degraded'
          ? { state: 'unknown', error: 'API key rejected (HTTP 401)' }
          : { state: 'up', total: 9, enabled: 8, error: null },
      requests: scenario === 'degraded' ? null : { state: 'up', pending: 4, processing: 2, error: null },
    },
    disk: { state: 'up', path: '/data', total: 16 * 1024 * GiB, free: 4.37 * 1024 * GiB, error: null },
    links,
  };
}
