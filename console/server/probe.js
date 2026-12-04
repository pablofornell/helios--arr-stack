// One HTTP call with a hard deadline. Never throws anything but ProbeError.

export class ProbeError extends Error {
  /** @param {string} message @param {'timeout'|'network'|'protocol'} kind */
  constructor(message, kind) {
    super(message);
    this.name = 'ProbeError';
    this.kind = kind;
  }
}

const CODES = {
  ECONNREFUSED: 'connection refused',
  ENOTFOUND: 'host not found',
  EAI_AGAIN: 'DNS lookup failed',
  ECONNRESET: 'connection reset',
  EHOSTUNREACH: 'host unreachable',
  ETIMEDOUT: 'connection timed out',
  UND_ERR_CONNECT_TIMEOUT: 'connection timed out',
  UND_ERR_SOCKET: 'socket error',
};

export function describeError(err) {
  const code = err?.cause?.code ?? err?.code;
  if (code && CODES[code]) return CODES[code];
  const msg = err?.cause?.message || err?.message || String(err);
  return msg === 'fetch failed' ? 'network error' : msg;
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string,string>, body?: string, timeoutMs: number }} opts
 * @returns {Promise<{ status: number, ok: boolean, json: any, headers: Headers, latencyMs: number }>}
 */
export async function request(fetchImpl, url, { method = 'GET', headers = {}, body, timeoutMs }) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ProbeError(`timeout after ${timeoutMs} ms`, 'timeout'));
    }, timeoutMs);
  });
  const started = performance.now();
  try {
    const res = await Promise.race([
      fetchImpl(url, {
        method,
        headers: { Accept: 'application/json', ...headers },
        body,
        signal: controller.signal,
        redirect: 'manual',
      }),
      deadline,
    ]);
    const text = await Promise.race([res.text(), deadline]);
    const latencyMs = Math.round(performance.now() - started);
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: res.status, ok: res.ok, json, headers: res.headers, latencyMs };
  } catch (err) {
    if (err instanceof ProbeError) throw err;
    throw new ProbeError(describeError(err), 'network');
  } finally {
    clearTimeout(timer);
  }
}

/** Maps an HTTP status to a service state. */
export function classifyStatus(status) {
  if (status >= 200 && status < 300) return { state: 'up', error: null };
  if (status === 401 || status === 403) return { state: 'degraded', error: `API key rejected (HTTP ${status})` };
  if (status >= 500) return { state: 'down', error: `HTTP ${status}` };
  return { state: 'degraded', error: `unexpected HTTP ${status}` };
}
