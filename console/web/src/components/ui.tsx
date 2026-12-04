import type { ComponentChildren, JSX } from 'preact';
import type { ServiceState } from '../types';

const PATHS: Record<string, JSX.Element> = {
  seerr: (
    <>
      <path d="M4 13.5V18a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4.5" />
      <path d="M4 13.5 6.5 5h11l2.5 8.5h-4.5l-1.5 2.5h-4l-1.5-2.5z" />
    </>
  ),
  radarr: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <path d="M7.5 5v14M16.5 5v14M3.5 9.5h4M3.5 14.5h4M16.5 9.5h4M16.5 14.5h4" />
    </>
  ),
  sonarr: (
    <>
      <rect x="3" y="6.5" width="18" height="12" rx="2" />
      <path d="m8.5 3 3.5 3.5L15.5 3M8 21.5h8" />
    </>
  ),
  prowlarr: (
    <>
      <circle cx="10.5" cy="10.5" r="6" />
      <path d="m15 15 5.5 5.5" />
    </>
  ),
  gluetun: (
    <>
      <path d="M12 3 4.5 6v5.5c0 4.6 3.1 8 7.5 9.5 4.4-1.5 7.5-4.9 7.5-9.5V6z" />
      <rect x="9" y="10.5" width="6" height="5" rx="1" />
      <path d="M10.2 10.5V9a1.8 1.8 0 0 1 3.6 0v1.5" />
    </>
  ),
  deluge: (
    <>
      <path d="M12 3.5v11M7.5 10l4.5 4.5 4.5-4.5" />
      <path d="M4.5 16.5v2a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2" />
    </>
  ),
  jellyfin: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m10 8.5 5.5 3.5-5.5 3.5z" />
    </>
  ),
  disk: (
    <>
      <ellipse cx="12" cy="6" rx="7.5" ry="2.75" />
      <path d="M4.5 6v12c0 1.5 3.4 2.75 7.5 2.75s7.5-1.25 7.5-2.75V6M4.5 12c0 1.5 3.4 2.75 7.5 2.75s7.5-1.25 7.5-2.75" />
    </>
  ),
  library: (
    <>
      <path d="M4.5 4.5h4v15h-4zM10 4.5h4v15h-4z" />
      <path d="m15.6 5.3 3.8-1 3.3 14.4-3.8 1z" />
    </>
  ),
  queue: (
    <>
      <path d="M4 6.5h16M4 12h10M4 17.5h7" />
      <path d="M18 13v7M15.5 17.5 18 20l2.5-2.5" />
    </>
  ),
  launch: (
    <>
      <path d="M13.5 4.5H19.5V10.5M19.5 4.5l-8 8" />
      <path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />
    </>
  ),
  transfer: (
    <>
      <path d="M7.5 4v15M3.5 15l4 4 4-4M16.5 20V5M12.5 9l4-4 4 4" />
    </>
  ),
  pipeline: (
    <>
      <circle cx="5" cy="12" r="2" />
      <circle cx="19" cy="6" r="2" />
      <circle cx="19" cy="18" r="2" />
      <path d="M7 12h4m0 0 6-6m-6 6 6 6" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" />
    </>
  ),
  moon: <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />,
  alert: (
    <>
      <path d="M12 3.5 2.5 20h19z" />
      <path d="M12 10v4.5M12 17.2v.3" />
    </>
  ),
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  x: <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />,
  question: (
    <>
      <path d="M9.2 9.2a2.9 2.9 0 1 1 4.1 2.6c-.8.4-1.3 1.1-1.3 2v.6" />
      <path d="M12 17.3v.3" />
    </>
  ),
  bang: <path d="M12 6.5v7M12 17.2v.3" />,
};

export function Icon({ name, size = 20, class: cls }: { name: string; size?: number; class?: string }) {
  return (
    <svg
      class={cls ? `icon ${cls}` : 'icon'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[name] ?? PATHS.question}
    </svg>
  );
}

/** HELIOS mark: a restrained sun, core plus eight rays. */
export function SunMark({ size = 28 }: { size?: number }) {
  const rays = Array.from({ length: 8 }, (_, i) => {
    const a = (i * Math.PI) / 4;
    const r1 = 9.2;
    const r2 = i % 2 === 0 ? 13 : 11.6;
    return (
      <line
        key={i}
        x1={16 + Math.cos(a) * r1}
        y1={16 + Math.sin(a) * r1}
        x2={16 + Math.cos(a) * r2}
        y2={16 + Math.sin(a) * r2}
      />
    );
  });
  return (
    <svg class="sunmark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <circle cx="16" cy="16" r="6" class="sunmark-core" />
      <g class="sunmark-rays">{rays}</g>
    </svg>
  );
}

export const STATE_LABEL: Record<ServiceState, string> = {
  up: 'Online',
  degraded: 'Degraded',
  down: 'Offline',
  unknown: 'Unknown',
};

const STATE_GLYPH: Record<ServiceState, string> = { up: 'check', degraded: 'bang', down: 'x', unknown: 'question' };

/** Status shown with colour AND a glyph AND text, never colour alone. */
export function StatusPill({ state, label, compact }: { state: ServiceState; label?: string; compact?: boolean }) {
  return (
    <span class={`pill pill-${state}${compact ? ' pill-compact' : ''}`}>
      <span class="pill-glyph">
        <Icon name={STATE_GLYPH[state]} size={12} />
      </span>
      <span class="pill-text">{label ?? STATE_LABEL[state]}</span>
    </span>
  );
}

export function Card({
  id,
  title,
  icon,
  aside,
  class: cls,
  children,
}: {
  id: string;
  title: string;
  icon: string;
  aside?: ComponentChildren;
  class?: string;
  children: ComponentChildren;
}) {
  return (
    <section class={cls ? `card ${cls}` : 'card'} aria-labelledby={`${id}-title`}>
      <header class="card-head">
        <h2 id={`${id}-title`} class="card-title">
          <Icon name={icon} size={16} />
          {title}
        </h2>
        {aside ? <div class="card-aside">{aside}</div> : null}
      </header>
      {children}
    </section>
  );
}

export function Skeleton({ w, h = 14, r }: { w?: string | number; h?: number; r?: number }) {
  return <span class="skeleton" style={{ width: w ?? '100%', height: `${h}px`, borderRadius: r ? `${r}px` : undefined }} />;
}

/** Inline note for a source that failed: honest "unknown" with the reason. */
export function Unavailable({ what, error }: { what: string; error?: string | null }) {
  return (
    <p class="unavailable">
      <Icon name="question" size={14} />
      <span>
        {what} unavailable{error ? <span class="muted"> — {error}</span> : null}
      </span>
    </p>
  );
}
