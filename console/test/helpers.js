// Fake fetch for the collector tests: a routing table of URL -> handler.
export const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

export const refused = () => {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
};

/** A request that never answers until aborted (honours the signal like real fetch). */
export const hang = (_url, init) =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });

/**
 * routes: { 'GET http://radarr/api/v3/system/status': handler, 'POST http://deluge/json auth.login': handler }
 * Deluge RPC routes are keyed by method name.
 */
export function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    let key = `${method} ${url}`;
    if (method === 'POST' && init.body) {
      try {
        key += ` ${JSON.parse(init.body).method}`;
      } catch {
        /* not json */
      }
    }
    calls.push({ key, init });
    const route = routes[key] ?? Object.entries(routes).find(([k]) => k.endsWith('*') && key.startsWith(k.slice(0, -1)))?.[1];
    if (!route) return new Response('not found', { status: 404 });
    return route(url, init);
  };
  impl.calls = calls;
  return impl;
}

export const ENV = {
  RADARR_URL: 'http://radarr',
  RADARR_API_KEY: 'rk',
  SONARR_URL: 'http://sonarr',
  SONARR_API_KEY: 'sk',
  PROWLARR_URL: 'http://prowlarr',
  PROWLARR_API_KEY: 'pk',
  JELLYFIN_URL: 'http://jellyfin',
  SEERR_URL: 'http://seerr',
  DELUGE_URL: 'http://deluge',
  DELUGE_PASSWORD: 'dp',
  GLUETUN_URL: 'http://gluetun',
  GLUETUN_CONTROL_API_KEY: 'gk',
  PUBLIC_HOST: 'helios.lan',
  PUBLIC_PORTS: 'jellyfin=8096,seerr=5055,radarr=7878,sonarr=8989,prowlarr=9696,deluge=8112',
  REQUEST_TIMEOUT_MS: '200',
  LIBRARY_TIMEOUT_MS: '200',
};

/** Every service healthy. */
export function healthyRoutes() {
  return {
    'GET http://radarr/api/v3/system/status': () => json({ version: '5.26.2.10099' }),
    'GET http://radarr/api/v3/queue*': () =>
      json({
        totalRecords: 1,
        records: [
          { id: 7, title: 'Metropolis.1927.1080p', size: 1000, sizeleft: 250, status: 'downloading', timeleft: '00:12:34', trackedDownloadStatus: 'ok', downloadClient: 'Deluge' },
        ],
      }),
    'GET http://radarr/api/v3/movie': () => json([{ hasFile: true }, { hasFile: false }, { hasFile: true }]),
    'GET http://sonarr/api/v3/system/status': () => json({ version: '4.0.15' }),
    'GET http://sonarr/api/v3/queue*': () => json({ totalRecords: 0, records: [] }),
    'GET http://sonarr/api/v3/series': () => json([{ statistics: { episodeFileCount: 10 } }, { statistics: { episodeFileCount: 5 } }]),
    'GET http://prowlarr/api/v1/system/status': () => json({ version: '1.37.0' }),
    'GET http://prowlarr/api/v1/indexer': () => json([{ enable: true }, { enable: false }, { enable: true }]),
    'GET http://jellyfin/System/Info/Public': () => json({ Version: '10.10.7', ServerName: 'helios' }),
    'GET http://seerr/api/v1/status': () => json({ version: '2.7.3' }),
    'GET http://seerr/api/v1/request/count': () => json({ message: 'Unauthorized' }, 403),
    'GET http://gluetun/v1/vpn/status': () => json({ status: 'running' }),
    'GET http://gluetun/v1/publicip/ip': () =>
      json({ public_ip: '203.0.113.9', country: 'Netherlands', city: 'Amsterdam', region: 'North Holland', organization: 'NordVPN' }),
    'POST http://deluge/json auth.login': () => json({ result: true, error: null, id: 1 }, 200, { 'Set-Cookie': '_session_id=abc; Path=/json' }),
    'POST http://deluge/json web.connected': () => json({ result: true, error: null, id: 2 }),
    'POST http://deluge/json web.update_ui': () =>
      json({
        result: {
          connected: true,
          stats: { download_rate: 2048, upload_rate: 512 },
          filters: { state: [['All', 4], ['Downloading', 1], ['Seeding', 2], ['Paused', 1], ['Queued', 0], ['Error', 0]] },
          torrents: {},
        },
        error: null,
        id: 3,
      }),
    'POST http://deluge/json daemon.get_version': () => json({ result: '2.1.1', error: null, id: 4 }),
  };
}

export const fakeStatfs = async () => ({ bsize: 4096, blocks: 1000, bavail: 250, bfree: 300 });
