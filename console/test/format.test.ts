import { describe, expect, it } from 'vitest';
import {
  DASH,
  formatAgo,
  formatBytes,
  formatCount,
  formatDuration,
  formatLatency,
  formatLocation,
  formatPercent,
  formatRate,
  formatTimeLeft,
  humanize,
  parseTimeSpan,
  prettyRelease,
} from '../web/src/format';

describe('format helpers', () => {
  it('formats bytes in binary units', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KiB');
    expect(formatBytes(9.4 * 1024 ** 3)).toBe('9.4 GiB');
    expect(formatBytes(16 * 1024 ** 4, 2)).toBe('16.00 TiB');
    expect(formatBytes(150 * 1024 ** 2)).toBe('150 MiB');
    expect(formatBytes(null)).toBe(DASH);
    expect(formatBytes(-1)).toBe(DASH);
  });
  it('formats rates', () => {
    expect(formatRate(18.4 * 1024 ** 2)).toBe('18.4 MiB/s');
    expect(formatRate(0)).toBe('0 B/s');
    expect(formatRate(undefined)).toBe(DASH);
  });
  it('never rounds an unfinished download to 100%', () => {
    expect(formatPercent(0.4567)).toBe('46%');
    expect(formatPercent(0.996)).toBe('99%');
    expect(formatPercent(1)).toBe('100%');
    expect(formatPercent(1.4)).toBe('100%');
    expect(formatPercent(null)).toBe(DASH);
  });
  it('formats latency and counts', () => {
    expect(formatLatency(24.4)).toBe('24 ms');
    expect(formatLatency(1840)).toBe('1.8 s');
    expect(formatLatency(null)).toBe(DASH);
    expect(formatCount(8431)).toBe('8,431');
    expect(formatCount(NaN)).toBe(DASH);
  });
  it('formats relative age', () => {
    const now = 1_000_000_000;
    expect(formatAgo(now - 1000, now)).toBe('just now');
    expect(formatAgo(now - 12_000, now)).toBe('12s ago');
    expect(formatAgo(now - 4 * 60_000, now)).toBe('4m ago');
    expect(formatAgo(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(formatAgo(now - 72 * 3_600_000, now)).toBe('3d ago');
    expect(formatAgo(now + 5000, now)).toBe('just now');
    expect(formatAgo(null, now)).toBe(DASH);
  });
  it('parses .NET time spans from Radarr/Sonarr', () => {
    expect(parseTimeSpan('00:12:34')).toBe(754);
    expect(parseTimeSpan('1.02:03:04')).toBe(93784);
    expect(parseTimeSpan('00:00:05.1230000')).toBe(5);
    expect(parseTimeSpan('soon')).toBeNull();
    expect(parseTimeSpan(null)).toBeNull();
  });
  it('formats durations with two units', () => {
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(754)).toBe('12m 34s');
    expect(formatDuration(2 * 3600 + 5 * 60)).toBe('2h 05m');
    expect(formatDuration(93784)).toBe('1d 2h');
    expect(formatTimeLeft('00:12:34')).toBe('12m 34s');
    expect(formatTimeLeft('garbage')).toBe(DASH);
  });
  it('humanizes statuses, release names and locations', () => {
    expect(humanize('downloading')).toBe('Downloading');
    expect(humanize('importPending')).toBe('Import pending');
    expect(humanize(null)).toBe(DASH);
    expect(prettyRelease('Metropolis.1927.Restored.1080p')).toBe('Metropolis 1927 Restored 1080p');
    expect(prettyRelease('Bonanza.S01E07.1080p.WEB-DL.AAC2.0')).toBe('Bonanza S01E07 1080p WEB-DL AAC2.0');
    expect(prettyRelease('Show_Name.DDP5.1.x264')).toBe('Show Name DDP5.1 x264');
    expect(formatLocation('Amsterdam', 'Netherlands')).toBe('Amsterdam, Netherlands');
    expect(formatLocation(null, 'Netherlands')).toBe('Netherlands');
    expect(formatLocation(null, null)).toBe(DASH);
  });
});
