import { describe, expect, it } from 'vitest';
// The mock builds realistic snapshots of every state the UI must render.
import { createMockSnapshot } from '../server/mock.js';
import type { Snapshot } from '../web/src/types';
import { backoffDelay, diskLevel, edgeState, isFlowing, killSwitch, pipelineEdges, summarize, worstState } from '../web/src/derive';

const snap = (scenario: string) => createMockSnapshot(1_700_000_000_000, scenario, []) as Snapshot;

describe('derive', () => {
  it('ranks states', () => {
    expect(worstState(['up', 'unknown', 'degraded'])).toBe('degraded');
    expect(worstState([])).toBe('up');
    expect(edgeState(['up'], ['up', 'up'])).toBe('ok');
    expect(edgeState(['up'], ['down'])).toBe('broken');
    expect(edgeState(['degraded'], ['up'])).toBe('degraded');
    expect(edgeState(['unknown'], ['up'])).toBe('unknown');
  });
  it('summarizes a nominal stack', () => {
    const s = snap('nominal');
    expect(summarize(s)).toMatchObject({ level: 'ok', headline: 'All systems nominal' });
    expect(pipelineEdges(s)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(isFlowing(s)).toBe(true);
  });
  it('summarizes degraded and down services', () => {
    const s = snap('degraded');
    const sum = summarize(s);
    expect(sum.level).toBe('critical');
    expect(sum.headline).toBe('1 service down');
    expect(sum.problems.map((p) => p.id)).toEqual(['seerr', 'prowlarr']);
    expect(pipelineEdges(s)).toEqual(['broken', 'degraded', 'degraded', 'ok']);
  });
  it('raises the VPN alert first and breaks the download edges', () => {
    const s = snap('vpn-down');
    expect(summarize(s)).toMatchObject({ level: 'critical', headline: 'VPN down — downloads halted' });
    expect(pipelineEdges(s)).toEqual(['ok', 'ok', 'broken', 'broken']);
    expect(isFlowing(s)).toBe(false);
    expect(killSwitch(s.vpn, 'up').state).toBe('engaged');
  });
  it('reports the kill-switch armed only while the tunnel runs', () => {
    const s = snap('nominal');
    expect(killSwitch(s.vpn, 'up').state).toBe('armed');
    expect(killSwitch({ ...s.vpn, state: 'unknown' }, 'down').state).toBe('unknown');
  });
  it('grades disk usage', () => {
    expect(diskLevel(100, 50)).toEqual({ used: 0.5, level: 'ok' });
    expect(diskLevel(100, 10).level).toBe('degraded');
    expect(diskLevel(100, 2).level).toBe('critical');
    expect(diskLevel(null, null)).toEqual({ used: null, level: 'degraded' });
  });
  it('backs off exponentially up to a cap', () => {
    expect(backoffDelay(5000, 0)).toBe(5000);
    expect(backoffDelay(5000, 1)).toBe(10000);
    expect(backoffDelay(5000, 3)).toBe(40000);
    expect(backoffDelay(5000, 9)).toBe(60000);
  });
});
