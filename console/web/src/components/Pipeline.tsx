import { Fragment } from 'preact';
import type { Service, ServiceId, Snapshot } from '../types';
import { STAGES, isFlowing, killSwitch, pipelineEdges, serviceMap, type EdgeState } from '../derive';
import { DASH, formatCount, formatLatency, formatRate } from '../format';
import { Icon, Skeleton, StatusPill, STATE_LABEL } from './ui';

const EDGE_LABEL: Record<EdgeState, string> = {
  ok: 'link healthy',
  degraded: 'link degraded',
  broken: 'link broken',
  unknown: 'link state unknown',
};

function metricFor(id: ServiceId, s: Snapshot): { value: string; unit: string; title?: string } | null {
  const lib = s.library;
  switch (id) {
    case 'seerr':
      return lib.requests
        ? { value: formatCount(lib.requests.pending), unit: 'pending requests' }
        : { value: DASH, unit: 'requests', title: 'Pending count needs Seerr API access (SEERR_API_KEY)' };
    case 'radarr':
      return { value: lib.movies.state === 'up' ? formatCount(lib.movies.total) : DASH, unit: 'movies' };
    case 'sonarr':
      return { value: lib.series.state === 'up' ? formatCount(lib.series.total) : DASH, unit: 'series' };
    case 'prowlarr':
      return lib.indexers.state === 'up'
        ? { value: `${formatCount(lib.indexers.enabled)}/${formatCount(lib.indexers.total)}`, unit: 'indexers enabled' }
        : { value: DASH, unit: 'indexers' };
    case 'deluge':
      return s.downloads.state === 'up'
        ? { value: formatRate(s.downloads.downloadRate), unit: 'down', title: `Upload ${formatRate(s.downloads.uploadRate)}` }
        : { value: DASH, unit: 'throughput' };
    case 'jellyfin':
      return null;
    default:
      return null;
  }
}

function shortVersion(v: string | null): string | null {
  if (!v) return null;
  const parts = v.split('.');
  return parts.length > 3 ? parts.slice(0, 3).join('.') : v;
}

function Node({ svc, snapshot, inTunnel }: { svc: Service; snapshot: Snapshot; inTunnel?: boolean }) {
  const metric = metricFor(svc.id, snapshot);
  const version = shortVersion(svc.version);
  const label = `${svc.name}, ${svc.role}: ${STATE_LABEL[svc.state]}${svc.error ? `, ${svc.error}` : ''}`;
  return (
    <article class={`node node-${svc.state}${inTunnel ? ' node-tunnel' : ''}`} aria-label={label}>
      <div class="node-head">
        <span class="node-icon">
          <Icon name={svc.id} size={18} />
        </span>
        <div class="node-name">
          <h3>{svc.name}</h3>
          <p>{svc.role}</p>
        </div>
        <StatusPill state={svc.state} compact />
      </div>
      {metric ? (
        <p class="node-metric" title={metric.title}>
          <strong>{metric.value}</strong> <span>{metric.unit}</span>
        </p>
      ) : (
        <p class="node-metric">
          <strong>{svc.state === 'up' ? 'Streaming' : DASH}</strong> <span>{svc.state === 'up' ? 'ready' : ''}</span>
        </p>
      )}
      <p class="node-meta">
        <span title={svc.version ?? 'version unknown'}>{version ? `v${version}` : 'v' + DASH}</span>
        <span title="Response time of the last health probe">{formatLatency(svc.latencyMs)}</span>
      </p>
      {svc.error ? <p class="node-error">{svc.error}</p> : null}
    </article>
  );
}

function Tunnel({ snapshot, gluetun, deluge }: { snapshot: Snapshot; gluetun: Service; deluge: Service }) {
  const ks = killSwitch(snapshot.vpn, gluetun.state);
  const vpnState = snapshot.vpn.state === 'running' ? 'up' : snapshot.vpn.state === 'stopped' ? 'down' : 'unknown';
  const where = snapshot.vpn.country ?? snapshot.vpn.city ?? '';
  const fullWhere = [snapshot.vpn.city, snapshot.vpn.country].filter(Boolean).join(', ');
  return (
    <div class={`tunnel tunnel-${ks.state}`} aria-label={`Gluetun VPN tunnel: ${ks.label}`} role="group">
      <div class="tunnel-head">
        <span class="node-icon">
          <Icon name="gluetun" size={18} />
        </span>
        <div class="node-name">
          <h3>Gluetun</h3>
          <p title={fullWhere || undefined}>
            {snapshot.vpn.provider} · {where || (vpnState === 'up' ? 'location unknown' : 'no tunnel')}
          </p>
        </div>
        <StatusPill state={gluetun.state === 'up' ? vpnState : gluetun.state} label={snapshot.vpn.state === 'running' ? 'Tunnel up' : snapshot.vpn.state === 'stopped' ? 'Tunnel down' : undefined} compact />
      </div>
      <Node svc={deluge} snapshot={snapshot} inTunnel />
      <p class="tunnel-foot">
        <Icon name={ks.state === 'armed' ? 'check' : 'alert'} size={13} />
        {ks.label}
      </p>
    </div>
  );
}

function Edge({ state, flowing, from, to }: { state: EdgeState; flowing: boolean; from: string; to: string }) {
  return (
    <div class={`edge edge-${state}${flowing && state === 'ok' ? ' edge-flowing' : ''}`} title={`${from} → ${to}: ${EDGE_LABEL[state]}`}>
      <span class="edge-line" aria-hidden="true" />
      {state === 'broken' ? (
        <span class="edge-mark" aria-hidden="true">
          <Icon name="x" size={10} />
        </span>
      ) : null}
      <span class="sr-only">
        {from} to {to}: {EDGE_LABEL[state]}
      </span>
    </div>
  );
}

export function Pipeline({ snapshot }: { snapshot: Snapshot }) {
  const map = serviceMap(snapshot);
  const edges = pipelineEdges(snapshot);
  const flowing = isFlowing(snapshot);
  return (
    <ol class="pipeline" aria-label="Request to library pipeline">
      {STAGES.map((stage, i) => (
        <Fragment key={stage.id}>
          <li class={`stage stage-${stage.id}`}>
            <p class="stage-label">
              <span class="stage-num">{String(i + 1).padStart(2, '0')}</span>
              {stage.label}
            </p>
            <p class="stage-verb">{stage.verb}</p>
            <div class="stage-nodes">
              {stage.id === 'download' ? (
                <Tunnel snapshot={snapshot} gluetun={map.get('gluetun')!} deluge={map.get('deluge')!} />
              ) : (
                stage.services.map((id) => {
                  const svc = map.get(id);
                  return svc ? <Node key={id} svc={svc} snapshot={snapshot} /> : null;
                })
              )}
            </div>
          </li>
          {i < edges.length ? (
            <li class="edge-slot">
              <Edge state={edges[i]} flowing={flowing} from={stage.label} to={STAGES[i + 1].label} />
            </li>
          ) : null}
        </Fragment>
      ))}
    </ol>
  );
}

export function PipelineSkeleton() {
  return (
    <div class="pipeline" aria-hidden="true">
      {STAGES.map((stage, i) => (
        <Fragment key={stage.id}>
          <div class="stage">
            <p class="stage-label">
              <span class="stage-num">{String(i + 1).padStart(2, '0')}</span>
              {stage.label}
            </p>
            <p class="stage-verb">{stage.verb}</p>
            <div class="stage-nodes">
              {(stage.id === 'manage' ? [0, 1] : [0]).map((k) => (
                <div class="node node-skeleton" key={k}>
                  <div class="node-head">
                    <Skeleton w={32} h={32} r={8} />
                    <div class="node-name">
                      <Skeleton w="60%" h={14} />
                      <Skeleton w="40%" h={11} />
                    </div>
                  </div>
                  <Skeleton w="70%" h={18} />
                  <Skeleton w="50%" h={11} />
                </div>
              ))}
            </div>
          </div>
          {i < STAGES.length - 1 ? (
            <div class="edge-slot">
              <div class="edge edge-unknown">
                <span class="edge-line" />
              </div>
            </div>
          ) : null}
        </Fragment>
      ))}
    </div>
  );
}
