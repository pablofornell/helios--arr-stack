// Helios Console server: serves the SPA, GET /api/status and GET /healthz.
// Zero runtime dependencies (node:http + global fetch).

import http from 'node:http';
import { readFile, statfs } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { loadConfig } from './config.js';
import { createCollector } from './snapshot.js';
import { createMockSnapshot, MOCK_SCENARIOS } from './mock.js';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json', '.webmanifest', '.txt']);

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

export function createServer(config, { getSnapshot }) {
  const root = path.resolve(config.staticDir);
  const fileCache = new Map(); // path -> { body, gz, type, immutable }

  async function loadStatic(urlPath) {
    let rel = decodeURIComponent(urlPath.split('?')[0]);
    if (rel.endsWith('/')) rel += 'index.html';
    const full = path.resolve(root, '.' + rel);
    if (!full.startsWith(root + path.sep)) return null;
    if (fileCache.has(full)) return fileCache.get(full);
    try {
      const body = await readFile(full);
      const ext = path.extname(full);
      const entry = {
        body,
        gz: COMPRESSIBLE.has(ext) && body.length > 1024 ? zlib.gzipSync(body) : null,
        type: TYPES[ext] ?? 'application/octet-stream',
        immutable: rel.startsWith('/assets/'),
      };
      fileCache.set(full, entry);
      return entry;
    } catch {
      return null;
    }
  }

  function send(req, res, status, body, headers = {}) {
    res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  const json = (req, res, status, data) =>
    send(req, res, status, JSON.stringify(data), {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });

  return http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return send(req, res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
      }
      const url = new URL(req.url ?? '/', 'http://console.local');
      if (url.pathname === '/healthz') {
        return json(req, res, 200, { ok: true, mode: config.mock ? 'mock' : 'live' });
      }
      if (url.pathname === '/api/status') {
        const snapshot = await getSnapshot(url.searchParams);
        return snapshot ? json(req, res, 200, snapshot) : json(req, res, 503, { error: 'first poll in progress' });
      }
      if (url.pathname.startsWith('/api/')) return json(req, res, 404, { error: 'not found' });

      let file = await loadStatic(url.pathname);
      if (!file && !path.extname(url.pathname)) file = await loadStatic('/index.html'); // SPA fallback
      if (!file) return send(req, res, 404, 'Not Found', { 'Content-Type': 'text/plain; charset=utf-8' });
      const useGz = file.gz && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
      return send(req, res, 200, useGz ? file.gz : file.body, {
        'Content-Type': file.type,
        'Cache-Control': file.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        Vary: 'Accept-Encoding',
        ...(useGz ? { 'Content-Encoding': 'gzip' } : {}),
      });
    } catch (err) {
      console.error('[console] request failed:', err);
      if (!res.headersSent) json(req, res, 500, { error: 'internal error' });
      else res.end();
    }
  });
}

function startPolling(config) {
  const collector = createCollector({ config, fetchImpl: globalThis.fetch, statfs });
  let first = null;
  let stopped = false;
  let timer;
  const loop = async () => {
    try {
      await collector.collect();
    } catch (err) {
      console.error('[console] poll failed:', err);
    }
    if (!stopped) timer = setTimeout(loop, config.intervalMs);
  };
  first = loop();
  return {
    // Wait for the first poll (bounded by the per-request timeouts) so the UI never sees an empty answer.
    async getSnapshot() {
      if (!collector.latest()) await first;
      return collector.latest();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

async function main() {
  const config = loadConfig();
  let source;
  if (config.mock) {
    console.log('[console] MOCK mode: serving demo data');
    source = {
      getSnapshot: async (params) => {
        const s = params?.get('scenario');
        return createMockSnapshot(Date.now(), MOCK_SCENARIOS.includes(s) ? s : 'nominal', config.links);
      },
      stop() {},
    };
  } else {
    source = startPolling(config);
  }
  const server = createServer(config, source);
  server.listen(config.port, config.host, () => {
    console.log(`[console] listening on http://${config.host}:${config.port} (poll ${config.intervalMs} ms)`);
  });
  const shutdown = () => {
    source.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
