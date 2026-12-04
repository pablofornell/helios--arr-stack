// Shape of GET /api/status (built by server/snapshot.js and server/mock.js).

export type ServiceState = 'up' | 'degraded' | 'down' | 'unknown';
export type ServiceId = 'seerr' | 'radarr' | 'sonarr' | 'prowlarr' | 'gluetun' | 'deluge' | 'jellyfin';

export interface Service {
  id: ServiceId;
  name: string;
  role: string;
  state: ServiceState;
  latencyMs: number | null;
  version: string | null;
  error: string | null;
}

export interface Vpn {
  provider: string;
  state: 'running' | 'stopped' | 'unknown';
  publicIp: string | null;
  country: string | null;
  city: string | null;
  region: string | null;
  organization: string | null;
  error: string | null;
}

export interface TorrentCounts {
  total: number;
  downloading: number;
  seeding: number;
  paused: number;
  queued: number;
  error: number;
}

export interface Downloads {
  state: 'up' | 'unknown';
  downloadRate: number | null;
  uploadRate: number | null;
  counts: TorrentCounts | null;
  error: string | null;
}

export interface QueueItem {
  id: string;
  source: 'radarr' | 'sonarr';
  title: string;
  size: number | null;
  sizeLeft: number | null;
  progress: number | null;
  status: string;
  health: 'ok' | 'warning' | 'error';
  message: string | null;
  timeLeft: string | null;
  eta: string | null;
  client: string | null;
}

export interface QueueSource {
  state: 'up' | 'unknown';
  total: number | null;
  error: string | null;
}

export interface Countable {
  state: 'up' | 'unknown';
  total?: number;
  error: string | null;
  stale?: boolean;
}

export interface Snapshot {
  schema: number;
  demo: boolean;
  scenario?: string;
  generatedAt: string;
  durationMs: number;
  intervalMs: number;
  services: Service[];
  vpn: Vpn;
  downloads: Downloads;
  queue: { items: QueueItem[]; total: number; sources: { radarr: QueueSource; sonarr: QueueSource } };
  library: {
    movies: Countable & { onDisk?: number };
    series: Countable & { episodesOnDisk?: number };
    indexers: Countable & { enabled?: number };
    requests: { state: 'up'; pending: number; processing: number | null; error: null } | null;
  };
  disk: { state: 'up' | 'unknown'; path: string; total: number | null; free: number | null; error: string | null };
  links: { id: string; name: string; description: string; url: string }[];
}
