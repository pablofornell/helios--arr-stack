// Pure derivations from a snapshot: pipeline edges, overall health, kill-switch, disk level.

import type { Service, ServiceId, ServiceState, Snapshot, Vpn } from './types';

export type EdgeState = 'ok' | 'degraded' | 'broken' | 'unknown';
export type Level = 'ok' | 'degraded' | 'critical';

export interface Stage {
  id: string;
  label: string;
  verb: string;
  services: ServiceId[];
}

/** The request -> library pipeline, left to right. */
export const STAGES: Stage[] = [
  { id: 'request', label: 'Request', verb: 'A user asks for a title', services: ['seerr'] },
  { id: 'manage', label: 'Manage', verb: 'Routed by media type', services: ['radarr', 'sonarr'] },
  { id: 'search', label: 'Search', verb: 'Indexers queried', services: ['prowlarr'] },
  { id: 'download', label: 'Download', verb: 'Fetched inside the tunnel', services: ['gluetun', 'deluge'] },
  { id: 'library', label: 'Library', verb: 'Imported, ready to stream', services: ['jellyfin'] },
];

const RANK: Record<ServiceState, number> = { up: 0, unknown: 1, degraded: 2, down: 3 };

export function worstState(states: ServiceState[]): ServiceState {
  return states.reduce<ServiceState>((worst, s) => (RANK[s] > RANK[worst] ? s : worst), 'up');
}

/** A link between two stages is only as healthy as its weakest end. */
export function edgeState(from: ServiceState[], to: ServiceState[]): EdgeState {
  const w = worstState([...from, ...to]);
  if (w === 'down') return 'broken';
  if (w === 'degraded') return 'degraded';
  if (w === 'unknown') return 'unknown';
  return 'ok';
}

export function serviceMap(s: Snapshot): Map<ServiceId, Service> {
  return new Map(s.services.map((x) => [x.id, x]));
}

/** Effective state of a stage; the download stage is down when the tunnel is not running. */
export function stageStates(s: Snapshot, stage: Stage): ServiceState[] {
  const map = serviceMap(s);
  const states = stage.services.map((id) => map.get(id)?.state ?? 'unknown');
  if (stage.id === 'download' && s.vpn.state === 'stopped') states.push('down');
  return states;
}

export function pipelineEdges(s: Snapshot): EdgeState[] {
  const out: EdgeState[] = [];
  for (let i = 0; i < STAGES.length - 1; i += 1) {
    out.push(edgeState(stageStates(s, STAGES[i]), stageStates(s, STAGES[i + 1])));
  }
  return out;
}

/** True when bytes are actually moving, so edges may animate. */
export function isFlowing(s: Snapshot): boolean {
  return (s.downloads.downloadRate ?? 0) > 0 && s.vpn.state === 'running';
}

export interface KillSwitch {
  state: 'armed' | 'engaged' | 'unknown';
  label: string;
  detail: string;
}

export function killSwitch(vpn: Vpn, gluetun: ServiceState): KillSwitch {
  if (vpn.state === 'running' && gluetun !== 'down') {
    return { state: 'armed', label: 'Kill-switch armed', detail: 'Deluge can reach the internet only through the tunnel.' };
  }
  if (vpn.state === 'stopped') {
    return {
      state: 'engaged',
      label: 'Tunnel down — kill-switch engaged',
      detail: 'Gluetun is blocking all Deluge traffic. Downloads are halted until the tunnel is back; nothing leaks.',
    };
  }
  return {
    state: 'unknown',
    label: 'Tunnel state unknown',
    detail: 'The Gluetun control server did not answer. Deluge shares its network, so it is cut off too.',
  };
}

export interface Summary {
  level: Level;
  headline: string;
  problems: { id: string; text: string }[];
}

export function summarize(s: Snapshot): Summary {
  const problems: { id: string; text: string }[] = [];
  const down = s.services.filter((x) => x.state === 'down');
  const degraded = s.services.filter((x) => x.state === 'degraded' || x.state === 'unknown');
  const vpnBad = s.vpn.state !== 'running';
  if (vpnBad) problems.push({ id: 'vpn', text: s.vpn.state === 'stopped' ? 'VPN tunnel is down' : 'VPN state unknown' });
  for (const x of down) problems.push({ id: x.id, text: `${x.name} is down${x.error ? ` (${x.error})` : ''}` });
  for (const x of degraded) problems.push({ id: x.id, text: `${x.name} ${x.state}${x.error ? ` (${x.error})` : ''}` });

  if (vpnBad) return { level: 'critical', headline: s.vpn.state === 'stopped' ? 'VPN down — downloads halted' : 'VPN state unknown', problems };
  if (down.length) return { level: 'critical', headline: `${down.length} ${down.length === 1 ? 'service' : 'services'} down`, problems };
  if (degraded.length) {
    return { level: 'degraded', headline: `${degraded.length} ${degraded.length === 1 ? 'service' : 'services'} degraded`, problems };
  }
  return { level: 'ok', headline: 'All systems nominal', problems };
}

export function diskLevel(total: number | null, free: number | null): { used: number | null; level: Level } {
  if (!total || total <= 0 || free === null || free < 0) return { used: null, level: 'degraded' };
  const used = Math.min(1, Math.max(0, 1 - free / total));
  return { used, level: used >= 0.95 ? 'critical' : used >= 0.85 ? 'degraded' : 'ok' };
}

/** Next poll delay: the base interval while healthy, doubling per consecutive failure, capped at 60 s. */
export function backoffDelay(baseMs: number, failures: number, capMs = 60_000): number {
  if (failures <= 0) return baseMs;
  return Math.min(capMs, baseMs * 2 ** Math.min(failures, 10));
}
