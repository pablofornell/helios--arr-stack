// Reads the console's environment (see the `console` service in compose.yaml).
// Pure: takes an env object so tests can pass their own.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Quick-launch tiles, in display order. Only those with a port in PUBLIC_PORTS are shown. */
export const LINK_META = {
  jellyfin: { name: 'Jellyfin', description: 'Watch the library' },
  seerr: { name: 'Seerr', description: 'Request movies & shows' },
  radarr: { name: 'Radarr', description: 'Movie manager' },
  sonarr: { name: 'Sonarr', description: 'TV manager' },
  prowlarr: { name: 'Prowlarr', description: 'Indexer manager' },
  deluge: { name: 'Deluge', description: 'Download client' },
};

const int = (value, fallback) => {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const trimSlash = (url) => (url ? String(url).trim().replace(/\/+$/, '') : '');

/** "jellyfin=8096,seerr=5055" -> [{ id: 'jellyfin', port: 8096 }, ...]; invalid entries are skipped. */
export function parsePublicPorts(raw) {
  if (!raw) return [];
  const out = [];
  for (const part of String(raw).split(',')) {
    const [key, value] = part.split('=').map((s) => s?.trim());
    const port = Number.parseInt(value ?? '', 10);
    if (!key || !/^[a-z0-9_-]+$/i.test(key) || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    out.push({ id: key.toLowerCase(), port });
  }
  return out;
}

/** Builds the browser-facing links from PUBLIC_HOST and PUBLIC_PORTS. */
export function buildLinks(publicHost, publicPorts) {
  const host = String(publicHost || 'localhost').trim();
  const hasScheme = /^https?:\/\//i.test(host);
  const base = hasScheme ? trimSlash(host) : `http://${host}`;
  const byId = new Map(parsePublicPorts(publicPorts).map((p) => [p.id, p.port]));
  const order = [...Object.keys(LINK_META), ...[...byId.keys()].filter((k) => !(k in LINK_META))];
  return order
    .filter((id) => byId.has(id))
    .map((id) => {
      const meta = LINK_META[id] ?? { name: id[0].toUpperCase() + id.slice(1), description: '' };
      return { id, name: meta.name, description: meta.description, url: `${base}:${byId.get(id)}/` };
    });
}

export function loadConfig(env = process.env) {
  const mockRaw = String(env.MOCK ?? '').trim().toLowerCase();
  return {
    port: int(env.PORT, 8088),
    host: env.HOST || '0.0.0.0',
    mock: mockRaw !== '' && mockRaw !== '0' && mockRaw !== 'false',
    intervalMs: int(env.POLL_INTERVAL_MS, 10_000),
    timeoutMs: int(env.REQUEST_TIMEOUT_MS, 3_000),
    libraryTimeoutMs: int(env.LIBRARY_TIMEOUT_MS, 8_000),
    // Library lists can be large; refresh them every N polls only.
    libraryEvery: int(env.LIBRARY_EVERY, 6),
    diskPath: env.DISK_PATH || '/data',
    staticDir: env.STATIC_DIR || path.resolve(here, '../dist/web'),
    services: {
      radarr: { url: trimSlash(env.RADARR_URL), apiKey: env.RADARR_API_KEY || '' },
      sonarr: { url: trimSlash(env.SONARR_URL), apiKey: env.SONARR_API_KEY || '' },
      prowlarr: { url: trimSlash(env.PROWLARR_URL), apiKey: env.PROWLARR_API_KEY || '' },
      jellyfin: { url: trimSlash(env.JELLYFIN_URL) },
      seerr: { url: trimSlash(env.SEERR_URL), apiKey: env.SEERR_API_KEY || '' },
      deluge: { url: trimSlash(env.DELUGE_URL), password: env.DELUGE_PASSWORD || '' },
      gluetun: { url: trimSlash(env.GLUETUN_URL), apiKey: env.GLUETUN_CONTROL_API_KEY || '' },
    },
    links: buildLinks(env.PUBLIC_HOST, env.PUBLIC_PORTS),
  };
}
