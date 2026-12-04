import { useEffect, useRef, useState } from 'preact/hooks';
import type { Snapshot } from './types';
import { backoffDelay, isFlowing, summarize } from './derive';
import { formatAgo, formatDuration, formatRate } from './format';
import { Pipeline, PipelineSkeleton } from './components/Pipeline';
import { CardSkeleton, DiskCard, LaunchCard, LibraryCard, QueueCard, TransferCard, VpnCard } from './components/Cards';
import { Icon, SunMark } from './components/ui';

const BASE_POLL_MS = 5_000;

interface PollState {
  snapshot: Snapshot | null;
  error: string | null;
  failures: number;
  nextAt: number | null;
}

/** Polls /api/status; backs off on errors; pauses while the tab is hidden. */
function useStatus(): PollState {
  const [state, setState] = useState<PollState>({ snapshot: null, error: null, failures: 0, nextAt: null });
  const failures = useRef(0);
  useEffect(() => {
    let timer: number | undefined;
    let alive = true;
    let inflight: AbortController | null = null;
    const scenario = new URLSearchParams(location.search).get('scenario');
    const url = `/api/status${scenario ? `?scenario=${encodeURIComponent(scenario)}` : ''}`;

    const schedule = (ms: number) => {
      clearTimeout(timer);
      if (!alive || document.hidden) return;
      timer = window.setTimeout(tick, ms);
      setState((s) => ({ ...s, nextAt: Date.now() + ms }));
    };

    async function tick() {
      inflight?.abort();
      inflight = new AbortController();
      const t = window.setTimeout(() => inflight?.abort(), 8_000);
      try {
        const res = await fetch(url, { signal: inflight.signal, headers: { Accept: 'application/json' } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const snapshot = (await res.json()) as Snapshot;
        if (!alive) return;
        failures.current = 0;
        setState({ snapshot, error: null, failures: 0, nextAt: null });
        schedule(Math.max(2_000, Math.min(BASE_POLL_MS, (snapshot.intervalMs || 10_000) / 2)));
      } catch (err) {
        if (!alive) return;
        failures.current += 1;
        const msg = err instanceof DOMException && err.name === 'AbortError' ? 'request timed out' : String((err as Error)?.message ?? err);
        setState((s) => ({ ...s, error: msg, failures: failures.current }));
        schedule(backoffDelay(BASE_POLL_MS, failures.current));
      } finally {
        clearTimeout(t);
      }
    }

    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer);
      else tick();
    };
    document.addEventListener('visibilitychange', onVisibility);
    tick();
    return () => {
      alive = false;
      clearTimeout(timer);
      inflight?.abort();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  return state;
}

function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

type Theme = 'dark' | 'light';
function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'));
  const toggle = () => {
    const next: Theme = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem('helios-theme', next);
    } catch {
      /* private mode */
    }
    setTheme(next);
  };
  return [theme, toggle];
}

function Header({ poll, now }: { poll: PollState; now: number }) {
  const [theme, toggleTheme] = useTheme();
  const s = poll.snapshot;
  const summary = s ? summarize(s) : null;
  const generated = s ? Date.parse(s.generatedAt) : null;
  const stale = generated !== null && s ? now - generated > Math.max(30_000, s.intervalMs * 3) : false;
  return (
    <header class="topbar">
      <div class="brand">
        <SunMark size={30} />
        <div class="brand-text">
          <span class="brand-name">HELIOS</span>
          <span class="brand-sub">Console</span>
        </div>
      </div>
      <div class="topbar-status">
        {summary ? (
          <span class={`overall overall-${summary.level}`} role="status">
            <span class="overall-dot" aria-hidden="true" />
            {summary.headline}
          </span>
        ) : (
          <span class="overall overall-loading" role="status">
            <span class="overall-dot" aria-hidden="true" />
            Connecting…
          </span>
        )}
        {s?.demo ? (
          <span class="demo-badge" title="MOCK=1: everything on this page is generated demo data">
            Demo data
          </span>
        ) : null}
      </div>
      <div class="topbar-actions">
        <span class={`updated${stale || poll.error ? ' updated-stale' : ''}`} title={s ? new Date(s.generatedAt).toLocaleString() : undefined}>
          <span class={`live-dot${poll.error ? ' live-dot-off' : !s ? ' live-dot-wait' : ''}`} aria-hidden="true" />
          {generated !== null ? <>Updated {formatAgo(generated, now)}</> : 'Waiting for first update'}
        </span>
        <button
          type="button"
          class="icon-btn"
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
        >
          <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={18} />
        </button>
      </div>
    </header>
  );
}

function Banners({ poll, now }: { poll: PollState; now: number }) {
  const s = poll.snapshot;
  const summary = s ? summarize(s) : null;
  const out = [];
  if (poll.error) {
    const retry = poll.nextAt ? Math.max(0, Math.ceil((poll.nextAt - now) / 1000)) : null;
    out.push(
      <div class="banner banner-warn" role="alert" key="api">
        <Icon name="alert" size={18} />
        <div>
          <strong>Console API unreachable</strong>
          <p>
            {poll.error}
            {retry !== null ? ` · retrying in ${formatDuration(retry)}` : ''}
            {s ? ` · showing data from ${formatAgo(Date.parse(s.generatedAt), now)}` : ''}
          </p>
        </div>
      </div>,
    );
  }
  if (s && summary && summary.level !== 'ok') {
    const vpnDown = s.vpn.state !== 'running';
    out.push(
      <div class={`banner ${summary.level === 'critical' ? 'banner-critical' : 'banner-degraded'}`} role={summary.level === 'critical' ? 'alert' : 'status'} key="health">
        <Icon name="alert" size={18} />
        <div>
          <strong>{summary.headline}</strong>
          {vpnDown ? (
            <p>
              {s.vpn.state === 'stopped'
                ? 'The NordVPN tunnel is not running. Gluetun’s kill-switch is blocking Deluge, so nothing leaks, but no downloads progress until it reconnects.'
                : 'Gluetun’s control server is not answering, so the tunnel state cannot be confirmed.'}
            </p>
          ) : null}
          <ul>
            {summary.problems
              .filter((p) => p.id !== 'vpn')
              .map((p) => (
                <li key={p.id}>{p.text}</li>
              ))}
          </ul>
        </div>
      </div>,
    );
  }
  return out.length ? <div class="banners">{out}</div> : null;
}

function Dashboard({ s }: { s: Snapshot }) {
  const flowing = isFlowing(s);
  return (
    <>
      <section class="card hero" aria-labelledby="pipeline-title">
        <header class="card-head">
          <h2 id="pipeline-title" class="card-title">
            <Icon name="pipeline" size={16} />
            Pipeline
          </h2>
          <div class="card-aside">
            <span class={`flow-note${flowing ? ' flow-note-on' : ''}`}>
              {flowing ? `${formatRate(s.downloads.downloadRate)} flowing through the tunnel` : 'No data moving'}
            </span>
          </div>
        </header>
        <Pipeline snapshot={s} />
      </section>
      <div class="grid">
        <div class="col-vpn">
          <VpnCard s={s} />
        </div>
        <div class="col-transfer">
          <TransferCard s={s} />
        </div>
        <div class="col-disk">
          <DiskCard s={s} />
        </div>
        <div class="col-queue">
          <QueueCard s={s} />
        </div>
        <div class="col-library">
          <LibraryCard s={s} />
        </div>
        <div class="col-launch">
          <LaunchCard s={s} />
        </div>
      </div>
    </>
  );
}

function DashboardSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading status">
      <section class="card hero">
        <header class="card-head">
          <h2 class="card-title">
            <Icon name="pipeline" size={16} />
            Pipeline
          </h2>
        </header>
        <PipelineSkeleton />
      </section>
      <div class="grid">
        <div class="col-vpn">
          <CardSkeleton title="VPN tunnel" icon="gluetun" rows={4} />
        </div>
        <div class="col-transfer">
          <CardSkeleton title="Transfer" icon="transfer" />
        </div>
        <div class="col-disk">
          <CardSkeleton title="Storage" icon="disk" />
        </div>
        <div class="col-queue">
          <CardSkeleton title="Active downloads" icon="queue" rows={6} />
        </div>
        <div class="col-library">
          <CardSkeleton title="Library" icon="library" rows={4} />
        </div>
        <div class="col-launch">
          <CardSkeleton title="Open" icon="launch" rows={1} />
        </div>
      </div>
    </div>
  );
}

export function App() {
  const poll = useStatus();
  const now = useNow();
  const s = poll.snapshot;
  return (
    <>
      <a class="skip" href="#main">
        Skip to dashboard
      </a>
      <Header poll={poll} now={now} />
      <main id="main" class={`main${poll.error && s ? ' main-stale' : ''}`} tabIndex={-1}>
        <Banners poll={poll} now={now} />
        {s ? <Dashboard s={s} /> : poll.error && poll.failures > 2 ? (
          <div class="fatal">
            <SunMark size={40} />
            <h2>Cannot reach the console server</h2>
            <p>{poll.error}. Retrying with backoff; check that the helios-console container is running.</p>
          </div>
        ) : (
          <DashboardSkeleton />
        )}
      </main>
      <footer class="footer">
        <span>Helios Console</span>
        {s ? (
          <>
            <span>Polled every {formatDuration(s.intervalMs / 1000)} · last poll took {s.durationMs} ms</span>
            {s.demo ? <span class="demo-note">Demo data — not your stack</span> : null}
          </>
        ) : null}
      </footer>
    </>
  );
}
