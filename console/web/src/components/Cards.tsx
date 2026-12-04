import type { QueueItem, Snapshot } from '../types';
import { diskLevel, killSwitch, serviceMap } from '../derive';
import {
  DASH,
  formatBytes,
  formatCount,
  formatLocation,
  formatPercent,
  formatRate,
  formatTimeLeft,
  humanize,
  prettyRelease,
} from '../format';
import { Card, Icon, Skeleton, StatusPill, Unavailable } from './ui';

/* ------------------------------------------------------------------ VPN */

export function VpnCard({ s }: { s: Snapshot }) {
  const gluetun = serviceMap(s).get('gluetun');
  const ks = killSwitch(s.vpn, gluetun?.state ?? 'unknown');
  const running = s.vpn.state === 'running';
  return (
    <Card
      id="vpn"
      title="VPN tunnel"
      icon="gluetun"
      class={`vpn vpn-${ks.state}`}
      aside={<StatusPill state={running ? 'up' : s.vpn.state === 'stopped' ? 'down' : 'unknown'} label={running ? 'Connected' : s.vpn.state === 'stopped' ? 'Disconnected' : 'Unknown'} />}
    >
      <div class="vpn-ip">
        <span class="label">Public IP</span>
        <span class="mono vpn-ip-value">{s.vpn.publicIp ?? DASH}</span>
      </div>
      <dl class="kv">
        <div>
          <dt>Exit location</dt>
          <dd>{formatLocation(s.vpn.city, s.vpn.country)}</dd>
        </div>
        <div>
          <dt>Provider</dt>
          <dd>
            {s.vpn.provider} <span class="muted">· P2P servers</span>
          </dd>
        </div>
        {s.vpn.organization ? (
          <div>
            <dt>Network</dt>
            <dd>{s.vpn.organization}</dd>
          </div>
        ) : null}
      </dl>
      <div class={`killswitch killswitch-${ks.state}`} role={ks.state === 'armed' ? undefined : 'alert'}>
        <Icon name={ks.state === 'armed' ? 'gluetun' : 'alert'} size={18} />
        <div>
          <strong>{ks.label}</strong>
          <p>{ks.detail}</p>
        </div>
      </div>
      {s.vpn.error && !running ? <p class="fine muted">Gluetun: {s.vpn.error}</p> : null}
    </Card>
  );
}

/* ------------------------------------------------------------- Transfer */

export function TransferCard({ s }: { s: Snapshot }) {
  const d = s.downloads;
  const c = d.counts;
  return (
    <Card id="transfer" title="Transfer" icon="transfer" aside={<span class="muted small">Deluge</span>}>
      {d.state !== 'up' ? (
        <Unavailable what="Deluge statistics" error={d.error} />
      ) : (
        <>
          <div class="rates">
            <div class="rate">
              <span class="label">
                <Icon name="deluge" size={14} /> Download
              </span>
              <span class="rate-value">{formatRate(d.downloadRate)}</span>
            </div>
            <div class="rate">
              <span class="label">
                <Icon name="transfer" size={14} /> Upload
              </span>
              <span class="rate-value rate-up">{formatRate(d.uploadRate)}</span>
            </div>
          </div>
          {c ? (
            <ul class="chips" aria-label="Torrents by state">
              <li>
                <strong>{formatCount(c.downloading)}</strong> downloading
              </li>
              <li>
                <strong>{formatCount(c.seeding)}</strong> seeding
              </li>
              <li>
                <strong>{formatCount(c.queued)}</strong> queued
              </li>
              <li>
                <strong>{formatCount(c.paused)}</strong> paused
              </li>
              {c.error > 0 ? (
                <li class="chip-bad">
                  <strong>{formatCount(c.error)}</strong> errored
                </li>
              ) : null}
            </ul>
          ) : null}
          <p class="fine muted">{c ? `${formatCount(c.total)} torrents in Deluge` : 'Torrent counts unavailable'}</p>
        </>
      )}
    </Card>
  );
}

/* ----------------------------------------------------------------- Disk */

const R = 52;
const ARC = 0.75; // 270-degree gauge
const CIRC = 2 * Math.PI * R;

export function DiskCard({ s }: { s: Snapshot }) {
  const { total, free } = s.disk;
  const { used, level } = diskLevel(total, free);
  const usedBytes = total !== null && free !== null ? total - free : null;
  return (
    <Card id="disk" title="Storage" icon="disk" aside={<span class="mono small muted">{s.disk.path}</span>}>
      {s.disk.state !== 'up' || used === null ? (
        <Unavailable what="Disk usage" error={s.disk.error} />
      ) : (
        <div class="disk">
          <svg
            class={`gauge gauge-${level}`}
            viewBox="0 0 128 128"
            role="img"
            aria-label={`${formatPercent(used)} used: ${formatBytes(free)} free of ${formatBytes(total)}`}
          >
            <circle class="gauge-track" cx="64" cy="64" r={R} stroke-dasharray={`${CIRC * ARC} ${CIRC}`} transform="rotate(135 64 64)" />
            <circle
              class="gauge-fill"
              cx="64"
              cy="64"
              r={R}
              stroke-dasharray={`${CIRC * ARC * used} ${CIRC}`}
              transform="rotate(135 64 64)"
            />
            <text x="64" y="64" class="gauge-value" text-anchor="middle" dominant-baseline="middle">
              {formatPercent(used)}
            </text>
            <text x="64" y="86" class="gauge-label" text-anchor="middle">
              used
            </text>
          </svg>
          <dl class="kv kv-tight">
            <div>
              <dt>Free</dt>
              <dd class="big" title={`${formatCount(free)} bytes`}>
                {formatBytes(free, 2)}
              </dd>
            </div>
            <div>
              <dt>Used</dt>
              <dd title={`${formatCount(usedBytes)} bytes`}>{formatBytes(usedBytes, 2)}</dd>
            </div>
            <div>
              <dt>Capacity</dt>
              <dd title={`${formatCount(total)} bytes`}>{formatBytes(total, 2)}</dd>
            </div>
          </dl>
        </div>
      )}
    </Card>
  );
}

/* -------------------------------------------------------------- Library */

export function LibraryCard({ s }: { s: Snapshot }) {
  const { movies, series, indexers, requests } = s.library;
  const stat = (label: string, value: string, sub: string | null, ok: boolean, error?: string | null) => (
    <div class="stat">
      <dt>{label}</dt>
      <dd>
        <span class="stat-value" title={ok ? undefined : error ?? 'unavailable'}>
          {ok ? value : DASH}
        </span>
        <span class="stat-sub">{ok ? sub : error ? 'unavailable' : 'unknown'}</span>
      </dd>
    </div>
  );
  return (
    <Card id="library" title="Library" icon="library">
      <dl class="stats">
        {stat('Movies', formatCount(movies.total), `${formatCount(movies.onDisk)} on disk`, movies.state === 'up', movies.error)}
        {stat('Series', formatCount(series.total), `${formatCount(series.episodesOnDisk)} episodes`, series.state === 'up', series.error)}
        {stat(
          'Indexers',
          formatCount(indexers.enabled),
          `of ${formatCount(indexers.total)} enabled`,
          indexers.state === 'up',
          indexers.error,
        )}
        {requests
          ? stat('Requests', formatCount(requests.pending), requests.processing !== null ? `pending · ${formatCount(requests.processing)} processing` : 'pending', true)
          : null}
      </dl>
      {movies.stale || series.stale ? <p class="fine muted">Some counts are from an earlier poll.</p> : null}
    </Card>
  );
}

/* ---------------------------------------------------------------- Queue */

function QueueRow({ item }: { item: QueueItem }) {
  const pct = item.progress ?? 0;
  const done = item.size !== null && item.sizeLeft !== null ? item.size - item.sizeLeft : null;
  const title = prettyRelease(item.title);
  const active = item.status === 'downloading';
  return (
    <li class={`qrow qrow-${item.health}${active ? '' : ' qrow-idle'}`}>
      <div class="qrow-top">
        <span class={`tag tag-${item.source}`}>{item.source === 'radarr' ? 'Movie' : 'TV'}</span>
        <span class="qrow-title" title={item.title}>
          {title}
        </span>
        <span class="qrow-pct">{item.progress === null ? DASH : formatPercent(item.progress)}</span>
      </div>
      <div
        class="bar"
        role="progressbar"
        aria-label={title}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={item.progress === null ? undefined : Math.round(pct * 100)}
        aria-valuetext={item.progress === null ? 'progress unknown' : `${formatPercent(pct)}, ${humanize(item.status)}`}
      >
        <span class="bar-fill" style={{ transform: `scaleX(${pct})` }} />
      </div>
      <div class="qrow-meta">
        <span class={`qstatus qstatus-${item.health}`}>
          {item.health !== 'ok' ? <Icon name="alert" size={12} /> : null}
          {humanize(item.status)}
        </span>
        <span title={item.size !== null ? `${formatCount(done)} of ${formatCount(item.size)} bytes` : undefined}>
          {formatBytes(done)} / {formatBytes(item.size)}
        </span>
        <span>{item.timeLeft ? `${formatTimeLeft(item.timeLeft)} left` : active ? 'ETA unknown' : DASH}</span>
      </div>
      {item.message ? <p class="qrow-msg">{item.message}</p> : null}
    </li>
  );
}

export function QueueCard({ s }: { s: Snapshot }) {
  const { items, sources } = s.queue;
  const failed = (['radarr', 'sonarr'] as const).filter((k) => sources[k].state !== 'up');
  const shown = [...items].sort((a, b) => {
    const rank = (q: QueueItem) => (q.status === 'downloading' ? 0 : q.health !== 'ok' ? 1 : 2);
    return rank(a) - rank(b) || (b.progress ?? 0) - (a.progress ?? 0);
  });
  const total = s.queue.total;
  return (
    <Card
      id="queue"
      title="Active downloads"
      icon="queue"
      class="queue"
      aside={<span class="count-badge">{failed.length === 2 ? DASH : `${formatCount(total)} in queue`}</span>}
    >
      {failed.map((k) => (
        <Unavailable key={k} what={`${k === 'radarr' ? 'Radarr' : 'Sonarr'} queue`} error={sources[k].error} />
      ))}
      {shown.length ? (
        <ul class="qlist">
          {shown.map((q) => (
            <QueueRow key={q.id} item={q} />
          ))}
        </ul>
      ) : failed.length < 2 ? (
        <div class="empty">
          <Icon name="sun" size={28} />
          <p>
            <strong>Queue is clear</strong>
            <span>Nothing is downloading. New requests from Seerr show up here.</span>
          </p>
        </div>
      ) : null}
      {total > items.length ? <p class="fine muted">Showing {items.length} of {formatCount(total)}.</p> : null}
    </Card>
  );
}

/* ---------------------------------------------------------------- Launch */

export function LaunchCard({ s }: { s: Snapshot }) {
  const map = serviceMap(s);
  if (!s.links.length) {
    return (
      <Card id="launch" title="Open" icon="launch">
        <Unavailable what="Quick links" error="PUBLIC_PORTS is empty" />
      </Card>
    );
  }
  return (
    <Card id="launch" title="Open" icon="launch" class="launch">
      <ul class="tiles">
        {s.links.map((l) => {
          const svc = map.get(l.id as never);
          let host = l.url;
          let port = '';
          try {
            const u = new URL(l.url);
            host = u.hostname;
            port = u.port ? `:${u.port}` : '';
          } catch {
            /* keep raw */
          }
          return (
            <li key={l.id}>
              <a class="tile" href={l.url} target="_blank" rel="noopener noreferrer">
                <span class="node-icon">
                  <Icon name={l.id} size={18} />
                </span>
                <span class="tile-text">
                  <span class="tile-name">
                    {l.name}
                    {svc ? <span class={`dot dot-${svc.state}`} title={svc.state} aria-label={`(${svc.state})`} /> : null}
                  </span>
                  <span class="tile-desc">{l.description}</span>
                  <span class="tile-url mono">
                    <span class="tile-host">{host}</span>
                    {port}
                  </span>
                </span>
                <Icon name="launch" size={14} class="tile-arrow" />
                <span class="sr-only">(opens in a new tab)</span>
              </a>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/* ------------------------------------------------------------ Skeletons */

export function CardSkeleton({ title, icon, rows = 3, cls }: { title: string; icon: string; rows?: number; cls?: string }) {
  return (
    <Card id={`sk-${icon}`} title={title} icon={icon} class={cls}>
      <div class="sk-stack" aria-hidden="true">
        <Skeleton w="55%" h={26} />
        {Array.from({ length: rows }, (_, i) => (
          <Skeleton key={i} w={`${90 - i * 12}%`} h={12} />
        ))}
      </div>
    </Card>
  );
}
