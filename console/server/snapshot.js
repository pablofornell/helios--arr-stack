// Polls every service and builds the status snapshot served at /api/status.
// Each source is independent: a failure becomes state "down"/"unknown" plus an
// error string in its own part of the snapshot, never an exception.

import { request, classifyStatus, describeError } from './probe.js';

export const SCHEMA_VERSION = 1;

/** Pipeline order of the seven nodes. */
export const SERVICE_META = [
  { id: 'seerr', name: 'Seerr', role: 'Requests' },
  { id: 'radarr', name: 'Radarr', role: 'Movies' },
  { id: 'sonarr', name: 'Sonarr', role: 'TV' },
  { id: 'prowlarr', name: 'Prowlarr', role: 'Indexers' },
  { id: 'gluetun', name: 'Gluetun', role: 'VPN tunnel' },
  { id: 'deluge', name: 'Deluge', role: 'Downloads' },
  { id: 'jellyfin', name: 'Jellyfin', role: 'Library' },
];

const unconfigured = (what) => ({ state: 'unknown', latencyMs: null, version: null, error: `${what} not set` });
const down = (err) => ({ state: 'down', latencyMs: null, version: null, error: describeError(err) });
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/** Normalises one Radarr/Sonarr queue record. */
export function mapQueueRecord(kind, r) {
  const size = num(r.size);
  const left = num(r.sizeleft);
  const progress = size && size > 0 && left !== null ? Math.min(1, Math.max(0, 1 - left / size)) : null;
  const tracked = str(r.trackedDownloadStatus);
  const message = str(r.errorMessage) ?? str(r.statusMessages?.[0]?.messages?.[0]) ?? str(r.statusMessages?.[0]?.title);
  return {
    id: `${kind}-${r.id ?? r.downloadId ?? Math.random().toString(36).slice(2)}`,
    source: kind,
    title: str(r.title) ?? str(r.movie?.title) ?? str(r.series?.title) ?? 'Unknown release',
    size,
    sizeLeft: left,
    progress,
    status: str(r.status)?.toLowerCase() ?? 'unknown',
    health: tracked === 'warning' || tracked === 'error' ? tracked : 'ok',
    message,
    timeLeft: str(r.timeleft),
    eta: str(r.estimatedCompletionTime),
    client: str(r.downloadClient),
  };
}

export function createCollector({ config, fetchImpl = globalThis.fetch, statfs, now = () => Date.now() }) {
  const { services: svc, timeoutMs, libraryTimeoutMs } = config;
  let cycle = 0;
  const libraryCache = { radarr: null, sonarr: null };
  let latest = null;

  const call = (url, opts = {}) => request(fetchImpl, url, { timeoutMs, ...opts });

  /** Status endpoint -> service entry. */
  async function serviceStatus(url, headers, versionOf) {
    try {
      const res = await call(url, { headers });
      const { state, error } = classifyStatus(res.status);
      return { state, latencyMs: res.latencyMs, version: state === 'up' ? versionOf(res.json) : null, error };
    } catch (err) {
      return down(err);
    }
  }

  async function arr(kind) {
    const c = svc[kind];
    const result = {
      service: null,
      queue: { state: 'unknown', total: null, items: [], error: null },
      library: libraryCache[kind] ?? { state: 'unknown', error: null },
    };
    if (!c.url) {
      result.service = unconfigured(`${kind.toUpperCase()}_URL`);
      return result;
    }
    if (!c.apiKey) {
      result.service = unconfigured(`${kind.toUpperCase()}_API_KEY`);
      return result;
    }
    const headers = { 'X-Api-Key': c.apiKey };
    result.service = await serviceStatus(`${c.url}/api/v3/system/status`, headers, (j) => str(j?.version));
    if (result.service.state !== 'up') {
      result.queue.error = result.service.error;
      return result;
    }

    const wantLibrary = !libraryCache[kind] || libraryCache[kind].state !== 'up' || cycle % config.libraryEvery === 0;
    const [queue, library] = await Promise.allSettled([
      call(`${c.url}/api/v3/queue?pageSize=20&sortKey=progress&sortDirection=ascending`, { headers }),
      wantLibrary
        ? call(`${c.url}/api/v3/${kind === 'radarr' ? 'movie' : 'series'}`, { headers, timeoutMs: libraryTimeoutMs })
        : Promise.resolve(null),
    ]);

    if (queue.status === 'fulfilled' && queue.value.ok && Array.isArray(queue.value.json?.records)) {
      const records = queue.value.json.records;
      result.queue = {
        state: 'up',
        total: num(queue.value.json.totalRecords) ?? records.length,
        items: records.map((r) => mapQueueRecord(kind, r)),
        error: null,
      };
    } else {
      result.queue.error = queue.status === 'rejected' ? describeError(queue.reason) : `queue: HTTP ${queue.value.status}`;
    }

    if (library.status === 'fulfilled' && library.value) {
      const res = library.value;
      if (res.ok && Array.isArray(res.json)) {
        const list = res.json;
        libraryCache[kind] =
          kind === 'radarr'
            ? { state: 'up', total: list.length, onDisk: list.filter((m) => m?.hasFile).length, error: null }
            : {
                state: 'up',
                total: list.length,
                episodesOnDisk: list.reduce((n, s) => n + (num(s?.statistics?.episodeFileCount) ?? 0), 0),
                error: null,
              };
      } else {
        libraryCache[kind] = { state: 'unknown', error: `library: HTTP ${res.status}` };
      }
    } else if (library.status === 'rejected') {
      // Keep the last good count but say it is stale.
      const prev = libraryCache[kind];
      libraryCache[kind] = prev?.state === 'up' ? { ...prev, stale: true } : { state: 'unknown', error: describeError(library.reason) };
    }
    result.library = libraryCache[kind] ?? result.library;
    return result;
  }

  async function prowlarr() {
    const c = svc.prowlarr;
    if (!c.url) return { service: unconfigured('PROWLARR_URL'), indexers: { state: 'unknown', error: 'not configured' } };
    if (!c.apiKey) return { service: unconfigured('PROWLARR_API_KEY'), indexers: { state: 'unknown', error: 'not configured' } };
    const headers = { 'X-Api-Key': c.apiKey };
    const service = await serviceStatus(`${c.url}/api/v1/system/status`, headers, (j) => str(j?.version));
    let indexers = { state: 'unknown', error: service.error };
    if (service.state === 'up') {
      try {
        const res = await call(`${c.url}/api/v1/indexer`, { headers });
        indexers =
          res.ok && Array.isArray(res.json)
            ? { state: 'up', total: res.json.length, enabled: res.json.filter((i) => i?.enable !== false).length, error: null }
            : { state: 'unknown', error: `indexers: HTTP ${res.status}` };
      } catch (err) {
        indexers = { state: 'unknown', error: describeError(err) };
      }
    }
    return { service, indexers };
  }

  async function jellyfin() {
    const c = svc.jellyfin;
    if (!c.url) return { service: unconfigured('JELLYFIN_URL') };
    return { service: await serviceStatus(`${c.url}/System/Info/Public`, {}, (j) => str(j?.Version)) };
  }

  async function seerr() {
    const c = svc.seerr;
    if (!c.url) return { service: unconfigured('SEERR_URL'), requests: null };
    const service = await serviceStatus(`${c.url}/api/v1/status`, {}, (j) => str(j?.version));
    let requests = null; // omitted unless readable
    if (service.state === 'up') {
      try {
        const res = await call(`${c.url}/api/v1/request/count`, { headers: c.apiKey ? { 'X-Api-Key': c.apiKey } : {} });
        if (res.ok && num(res.json?.pending) !== null) {
          requests = { state: 'up', pending: res.json.pending, processing: num(res.json.processing), error: null };
        }
      } catch {
        requests = null;
      }
    }
    return { service, requests };
  }

  async function gluetun() {
    const c = svc.gluetun;
    const vpn = { state: 'unknown', publicIp: null, country: null, city: null, region: null, organization: null, error: null };
    if (!c.url) return { service: unconfigured('GLUETUN_URL'), vpn: { ...vpn, error: 'GLUETUN_URL not set' } };
    const headers = c.apiKey ? { 'X-API-Key': c.apiKey } : {};
    let service;
    try {
      let res = await call(`${c.url}/v1/vpn/status`, { headers });
      if (res.status === 404) res = await call(`${c.url}/v1/openvpn/status`, { headers });
      const cls = classifyStatus(res.status);
      service = { state: cls.state, latencyMs: res.latencyMs, version: null, error: cls.error };
      if (res.ok) {
        const status = str(res.json?.status)?.toLowerCase();
        vpn.state = status === 'running' ? 'running' : status ? 'stopped' : 'unknown';
        if (!status) vpn.error = 'unexpected VPN status response';
      } else {
        vpn.error = cls.error;
      }
    } catch (err) {
      return { service: down(err), vpn: { ...vpn, error: describeError(err) } };
    }
    if (service.state === 'up') {
      try {
        const res = await call(`${c.url}/v1/publicip/ip`, { headers });
        if (res.ok && res.json) {
          vpn.publicIp = str(res.json.public_ip);
          vpn.country = str(res.json.country);
          vpn.city = str(res.json.city);
          vpn.region = str(res.json.region);
          vpn.organization = str(res.json.organization);
        }
      } catch {
        /* public IP is optional detail */
      }
    }
    return { service, vpn };
  }

  async function deluge() {
    const c = svc.deluge;
    const downloads = { state: 'unknown', downloadRate: null, uploadRate: null, counts: null, error: null };
    if (!c.url) return { service: unconfigured('DELUGE_URL'), downloads: { ...downloads, error: 'DELUGE_URL not set' } };
    let id = 0;
    let cookie = '';
    let latencyMs = null;
    const rpc = async (method, params = []) => {
      const res = await call(`${c.url}/json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: JSON.stringify({ method, params, id: ++id }),
      });
      latencyMs ??= res.latencyMs;
      const setCookie = res.headers?.get?.('set-cookie');
      if (setCookie) cookie = setCookie.split(';')[0];
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { httpStatus: res.status });
      if (res.json?.error) throw new Error(res.json.error.message || 'RPC error');
      return res.json?.result;
    };
    try {
      const ok = await rpc('auth.login', [c.password]);
      if (ok !== true) {
        return {
          service: { state: 'degraded', latencyMs, version: null, error: 'Web UI login rejected (DELUGE_PASSWORD)' },
          downloads: { ...downloads, error: 'login rejected' },
        };
      }
      if (!(await rpc('web.connected'))) {
        const hosts = (await rpc('web.get_hosts')) ?? [];
        if (hosts[0]?.[0]) await rpc('web.connect', [hosts[0][0]]);
      }
      const ui = await rpc('web.update_ui', [['state'], {}]);
      if (!ui?.connected) {
        return {
          service: { state: 'degraded', latencyMs, version: null, error: 'Web UI up, daemon not connected' },
          downloads: { ...downloads, error: 'daemon not connected' },
        };
      }
      let version = null;
      try {
        version = str(await rpc('daemon.get_version'));
      } catch {
        version = null;
      }
      const states = Object.fromEntries((ui.filters?.state ?? []).map(([k, v]) => [String(k).toLowerCase(), v]));
      const torrents = Object.values(ui.torrents ?? {});
      const count = (name) => states[name] ?? torrents.filter((t) => String(t?.state).toLowerCase() === name).length;
      return {
        service: { state: 'up', latencyMs, version, error: null },
        downloads: {
          state: 'up',
          downloadRate: num(ui.stats?.download_rate),
          uploadRate: num(ui.stats?.upload_rate),
          counts: {
            total: states.all ?? torrents.length,
            downloading: count('downloading'),
            seeding: count('seeding'),
            paused: count('paused'),
            queued: count('queued'),
            error: count('error'),
          },
          error: null,
        },
      };
    } catch (err) {
      const isHttp = err?.httpStatus;
      const service = isHttp ? { ...classifyStatus(err.httpStatus), latencyMs, version: null } : down(err);
      return { service, downloads: { ...downloads, error: describeError(err) } };
    }
  }

  async function disk() {
    try {
      const s = await statfs(config.diskPath);
      const total = Number(s.blocks) * Number(s.bsize);
      const free = Number(s.bavail) * Number(s.bsize);
      if (!Number.isFinite(total) || total <= 0) throw new Error('filesystem reports no size');
      return { state: 'up', path: config.diskPath, total, free, error: null };
    } catch (err) {
      return { state: 'unknown', path: config.diskPath, total: null, free: null, error: describeError(err) };
    }
  }

  /** Runs one source; an unexpected bug becomes an "unknown" result. */
  const safe = async (fn, fallback) => {
    try {
      return await fn();
    } catch (err) {
      return fallback(describeError(err));
    }
  };
  const svcFallback = (error) => ({ service: { state: 'unknown', latencyMs: null, version: null, error } });

  async function collect() {
    const started = now();
    const [radarrR, sonarrR, prowlarrR, jellyfinR, seerrR, gluetunR, delugeR, diskR] = await Promise.all([
      safe(() => arr('radarr'), svcFallback),
      safe(() => arr('sonarr'), svcFallback),
      safe(prowlarr, svcFallback),
      safe(jellyfin, svcFallback),
      safe(seerr, svcFallback),
      safe(gluetun, svcFallback),
      safe(deluge, svcFallback),
      safe(disk, (error) => ({ state: 'unknown', path: config.diskPath, total: null, free: null, error })),
    ]);
    cycle += 1;
    const byId = {
      seerr: seerrR,
      radarr: radarrR,
      sonarr: sonarrR,
      prowlarr: prowlarrR,
      gluetun: gluetunR,
      deluge: delugeR,
      jellyfin: jellyfinR,
    };
    const items = [...(radarrR.queue?.items ?? []), ...(sonarrR.queue?.items ?? [])];
    latest = {
      schema: SCHEMA_VERSION,
      demo: false,
      generatedAt: new Date(started).toISOString(),
      durationMs: Math.max(0, now() - started),
      intervalMs: config.intervalMs,
      services: SERVICE_META.map((m) => ({ ...m, ...byId[m.id].service })),
      vpn: {
        provider: 'NordVPN',
        ...(gluetunR.vpn ?? { state: 'unknown', error: gluetunR.service?.error }),
      },
      downloads: delugeR.downloads ?? { state: 'unknown', error: delugeR.service?.error },
      queue: {
        items,
        total: (radarrR.queue?.total ?? 0) + (sonarrR.queue?.total ?? 0),
        sources: {
          radarr: { state: radarrR.queue?.state ?? 'unknown', total: radarrR.queue?.total ?? null, error: radarrR.queue?.error ?? null },
          sonarr: { state: sonarrR.queue?.state ?? 'unknown', total: sonarrR.queue?.total ?? null, error: sonarrR.queue?.error ?? null },
        },
      },
      library: {
        movies: radarrR.library ?? { state: 'unknown', error: null },
        series: sonarrR.library ?? { state: 'unknown', error: null },
        indexers: prowlarrR.indexers ?? { state: 'unknown', error: null },
        requests: seerrR.requests ?? null,
      },
      disk: diskR,
      links: config.links,
    };
    return latest;
  }

  return { collect, latest: () => latest };
}
