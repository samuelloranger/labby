export type MonitorSiteResult = {
  title: string;
  checkUrl: string;
  url?: string;
  icon?: string;
  status: 'up' | 'down' | 'warn';
  latencyMs: number | null;
};

export type MonitorPayload = {
  sites: MonitorSiteResult[];
  summary: { up: number; warn: number; down: number };
};

export type DockerContainer = {
  id: string;
  name: string;
  image: string;
  state: 'running' | 'exited' | 'other';
  status: string;
  cpuPercent: number | null;
  exitCode?: number;
  icon?: string;
};

export type DockerPayload = {
  containers: DockerContainer[];
};

export type Torrent = {
  name: string;
  progress: number;
  dlSpeed: number;
  upSpeed: number;
  state: string;
  hash: string;
  eta?: number | null;
  ratio?: number | null;
};

export type DownloadsPayload = {
  torrents: Torrent[];
  aggregateDlSpeed: number;
  aggregateUpSpeed: number;
};

export type AdGuardPayload = {
  queries: number;
  blockedPercent: number;
  avgLatencyMs: number;
  rulesCount: number;
  protectionEnabled: boolean;
};

export type JellyfinSession = {
  id: string;
  title: string;
  subtitle: string;
  user: string;
  device: string;
  progress: number;
  posterUrl?: string;
  isTranscoding: boolean;
};

export type JellyfinPayload = {
  sessions: JellyfinSession[];
  playing: number;
  sessionError?: string;
  recent?: RecentMediaItem[];
  recentError?: string;
};

export type RecentMediaItem = {
  id: string;
  kind: 'movie' | 'tv';
  title: string;
  subtitle: string;
  addedAt: string;
  posterUrl?: string;
};

export type RecentMediaPayload = { items: RecentMediaItem[] };

export type EmbySession = {
  id: string;
  title: string;
  subtitle: string;
  user: string;
  device: string;
  progress: number;
  posterUrl?: string;
  isTranscoding: boolean;
};

export type EmbyPayload = {
  sessions: EmbySession[];
  playing: number;
};

export type PlexSession = {
  id: string;
  title: string;
  subtitle: string;
  user: string;
  device: string;
  progress: number;
  posterUrl?: string;
  isTranscoding: boolean;
};

export type PlexPayload = {
  sessions: PlexSession[];
  playing: number;
  sessionError?: string;
  recent?: RecentMediaItem[];
  recentError?: string;
};

export type BeszelSystem = {
  id: string;
  name: string;
  host?: string;
  status: 'up' | 'down' | 'paused' | 'pending' | 'unknown';
  cpuPercent: number;
  memoryPercent: number;
  diskPercent: number;
  uptimeSeconds: number | null;
  loadAvg?: [number, number, number];
};

export type BeszelDisk = {
  id: string;
  systemId: string;
  name: string;
  model: string;
  type: string;
  state: string;
  tempC: number | null;
  capacityBytes: number;
  usedPercent: number | null;
  hours: number | null;
  reallocatedSectors: number | null;
  pendingSectors: number | null;
  offlineUncorrectable: number | null;
  mediaErrors: number | null;
  wearPercent: number | null;
};

export type BeszelPayload = {
  systems: BeszelSystem[];
  disks: BeszelDisk[];
  summary: { up: number; down: number; paused: number; pending: number; unknown: number };
};

export type WeatherForecastDay = {
  date: string;
  label: string;
  tempMin: number;
  tempMax: number;
  icon: string;
};

export type WeatherLocationData = {
  city: string;
  country?: string;
  temp: number;
  feelsLike: number;
  tempMin: number;
  tempMax: number;
  humidity: number;
  windSpeed: number;
  windDeg: number;
  description: string;
  icon: string;
  sunrise: number;
  sunset: number;
  units: 'metric' | 'imperial';
  forecast: WeatherForecastDay[];
};

export type WeatherLocationResult = WeatherLocationData | { error: string };

export type WeatherPayload = {
  locations: Record<string, WeatherLocationResult>;
};

export type CalendarEvent = {
  title: string;
  start: number; // epoch ms
  end: number; // epoch ms
  allDay: boolean;
  location?: string;
  calendar: string;
};

export type CalendarPayload = {
  events: CalendarEvent[];
};

export type ArrItem = {
  id: string;
  title: string;
  date: string | null;
  status?: string;
  posterUrl?: string;
};

export type ArrPayload = {
  version: string | null;
  queue: number;
  missing: number | null;
  upcoming: ArrItem[];
};

export type RawkoonPayload = {
  upcoming: ArrItem[];
  rss: {
    status: 'ok' | 'error' | 'unknown';
    releasesFound: number | null;
    releasesGrabbed: number | null;
    nextRunAt: string | null;
  };
};

export type C411Path = {
  star: boolean;
  questsCompleted: number;
  questsTotal: number;
};

export type C411Class = {
  slug: string;
  effectiveSlug: string;
  foundation: string;
  treeBonusBp: number;
  progress: {
    questsCompleted: number;
    questsTotal: number;
    stars: number;
    grade: { tier: 'bronze' | 'argent' | 'or'; level: number } | null;
  };
  voies: Record<'seed' | 'upload' | 'specialization' | 'competitivity', C411Path>;
};

export type C411Volume = { actual: number; credit: number; total: number };

export type C411Payload = {
  username: string;
  avatarUrl: string | null;
  level: number;
  xpIntoLevel: number;
  xpToNextLevel: number;
  updatedAt: number;
  zen: number;
  uploaded: number;
  downloaded: number;
  ratio: number | null;
  downloadAllowed: boolean;
  freeleech: boolean;
  class: C411Class | null;
  team: { name: string; slug: string; tag: string; role: string } | null;
  transfer: { uploaded: C411Volume; downloaded: C411Volume };
  blockedReason: string | null;
  freeleechSources: Array<'personal' | 'campaign' | 'window'>;
};

export type SpeedtestResult = {
  id: number;
  ping: number;
  download: number;
  upload: number;
  createdAt: string;
};

export type SpeedtestPayload = {
  latest: SpeedtestResult | null;
  history: SpeedtestResult[];
};

export type SiteWatcherDomain = {
  domain: string;
  status: 'available' | 'unavailable' | 'paused' | 'no_recent_data' | 'unknown';
  successPercent: number | null;
  sampleCount: number | null;
};

export type SiteWatcherPayload = {
  days: number;
  timezone: string | null;
  successPercent: number | null;
  successful: number | null;
  failed: number | null;
  sampleCount: number | null;
  domains: SiteWatcherDomain[];
};

export type SeerrRequest = {
  id: string;
  title: string;
  mediaType: 'movie' | 'tv' | 'unknown';
  status: 'pending' | 'approved' | 'declined' | 'failed' | 'completed' | 'unknown';
  requestedBy: string | null;
  requestedAt: string | null;
  posterUrl: string | null;
  // Deep link into Seerr: <base>/movie/{tmdbId}?manage=1 (or /tv/...), which
  // opens that title's manage slide-over. Null when type/tmdbId do not allow
  // building one from the validated base.
  linkUrl: string | null;
};

export type SeerrPayload = {
  pending: number | null;
  total: number | null;
  requests: SeerrRequest[];
  // True only when the admin opted in (`allowApprove`) AND the API key's
  // account holds ADMIN (2) or MANAGE_REQUESTS (16). Fail-closed otherwise.
  canApprove: boolean;
};

export type SabnzbdSlot = {
  id: string;
  name: string;
  progress: number;
  sizeLeftMb: number;
  timeLeft: string;
  status: string;
};

export type SabnzbdPayload = {
  paused: boolean;
  speedBps: number;
  sizeLeftMb: number;
  timeLeft: string;
  slots: SabnzbdSlot[];
};

export type HomeAssistantEntity = {
  entityId: string;
  name: string;
  state: string;
  unit: string | null;
  domain: string;
  deviceClass?: string;
};

export type HomeAssistantPayload = {
  entities: HomeAssistantEntity[];
};

// Sanitized entity list for the Manage Services picker (GET /api/states).
// Not a ChannelPayload: it is a one-shot response, never pushed over SSE.
export type HomeAssistantEntityListPayload = {
  entities: HomeAssistantEntity[];
  count: number;
};

export type Channel = string;

export type IntegrationConfig = Record<string, unknown>;

export type ChannelPayload =
  | MonitorPayload
  | DockerPayload
  | DownloadsPayload
  | SabnzbdPayload
  | AdGuardPayload
  | JellyfinPayload
  | EmbyPayload
  | PlexPayload
  | BeszelPayload
  | ArrPayload
  | RawkoonPayload
  | C411Payload
  | WeatherPayload
  | CalendarPayload
  | SpeedtestPayload
  | SiteWatcherPayload
  | HomeAssistantPayload
  | SeerrPayload;
