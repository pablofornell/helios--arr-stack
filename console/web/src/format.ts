// Pure display helpers. Every one returns an em dash for a missing value, never a made-up number.

export const DASH = '—';

const isNum = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];

/** 1536 -> "1.5 KiB". Binary units, so they match df -h. */
export function formatBytes(bytes: number | null | undefined, digits = 1): string {
  if (!isNum(bytes) || bytes < 0) return DASH;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i += 1;
  }
  const d = v >= 100 ? 0 : digits;
  return `${v.toFixed(d)} ${UNITS[i]}`;
}

export function formatRate(bytesPerSecond: number | null | undefined): string {
  if (!isNum(bytesPerSecond) || bytesPerSecond < 0) return DASH;
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** 0.4567 -> "46%"; values just under 100% never round up to "100%". */
export function formatPercent(fraction: number | null | undefined): string {
  if (!isNum(fraction)) return DASH;
  const clamped = Math.min(1, Math.max(0, fraction));
  const pct = Math.round(clamped * 100);
  return `${pct === 100 && clamped < 1 ? 99 : pct}%`;
}

export function formatLatency(ms: number | null | undefined): string {
  if (!isNum(ms) || ms < 0) return DASH;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function formatCount(n: number | null | undefined): string {
  return isNum(n) ? Math.round(n).toLocaleString('en-US') : DASH;
}

/** Age of a timestamp relative to now: "just now", "12s ago", "4m ago", "3h ago", "2d ago". */
export function formatAgo(thenMs: number | null | undefined, nowMs: number): string {
  if (!isNum(thenMs)) return DASH;
  const s = Math.max(0, Math.floor((nowMs - thenMs) / 1000));
  if (s < 3) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** .NET TimeSpan ("1.02:03:04" or "00:12:34") -> seconds, or null. */
export function parseTimeSpan(span: string | null | undefined): number | null {
  if (!span) return null;
  const m = /^(?:(\d+)\.)?(\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?$/.exec(span.trim());
  if (!m) return null;
  const [, d, h, min, s] = m;
  return Number(d ?? 0) * 86400 + Number(h) * 3600 + Number(min) * 60 + Number(s);
}

/** Seconds -> compact duration with the two largest units: "1d 2h", "2h 05m", "12m 34s", "45s". */
export function formatDuration(seconds: number | null | undefined): string {
  if (!isNum(seconds) || seconds < 0) return DASH;
  const s = Math.round(seconds);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const p = (n: number) => String(n).padStart(2, '0');
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${p(m)}m`;
  if (m > 0) return `${m}m ${p(sec)}s`;
  return `${sec}s`;
}

export function formatTimeLeft(span: string | null | undefined): string {
  return formatDuration(parseTimeSpan(span));
}

/** "downloading" -> "Downloading"; "importPending" -> "Import pending". */
export function humanize(status: string | null | undefined): string {
  if (!status) return DASH;
  const spaced = status.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** "Metropolis.1927.Restored.1080p.BluRay" -> "Metropolis 1927 Restored 1080p BluRay". */
export function prettyRelease(title: string): string {
  // Keep the dot in audio channel tags like "AAC2.0" / "DDP5.1" (digit.digit, single digit after).
  const spaced = title.replace(/[._]/g, (m, i: number, s: string) =>
    m === '.' && /\d/.test(s[i - 1] ?? '') && /^\d(?!\d)/.test(s.slice(i + 1)) ? '.' : ' ',
  );
  return spaced.replace(/\s+/g, ' ').trim();
}

/** Location line for the VPN card: "Amsterdam, Netherlands". */
export function formatLocation(city: string | null, country: string | null): string {
  const parts = [city, country].filter((x): x is string => !!x);
  return parts.length ? parts.join(', ') : DASH;
}
