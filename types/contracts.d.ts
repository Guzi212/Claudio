export type BrainMode = 'external';

export type ProviderName = 'kugou' | 'netease' | 'qq';
export type MusicProviderMode = 'multi' | ProviderName;

export type UiTheme = 'auto' | 'light' | 'dark' | 'pixel';

export type SettingKey =
  | 'adaptive_volume_enabled'
  | 'volume_safe_max'
  | 'like_target_listid'
  | 'like_target_name'
  | 'fish_api_key'
  | 'fish_voice_id'
  | 'weather_enabled'
  | 'openweather_api_key'
  | 'openweather_city'
  | 'ui_theme'
  | 'global_hotkey'
  | 'hotkey_media_key'
  | 'close_to_tray'
  | 'always_on_top_mini'
  | 'playback_quality'
  | 'music_provider';

export type ControlCommand = 'next' | 'prev' | 'pause' | 'play' | 'toggle' | 'volume' | 'jump';
export type QueueMode = 'replace' | 'append';
export type ExternalTarget = 'queue' | 'kugou_playlist' | 'both';
export type PlaylistWriteMode = 'append' | 'rewrite';

export interface DecodedTrackId {
  provider: ProviderName;
  rawId: string;
}

export interface ExternalTrackInput {
  title?: string;
  artist?: string;
  hint?: string;
  reason?: string;
  id?: string;
  hash?: string;
  kugouId?: string;
  provider?: MusicProviderMode;
  album?: string;
  cover?: string;
}

export interface ExternalQueueRequest {
  tracks: ExternalTrackInput[];
  provider?: MusicProviderMode;
  say?: string;
  reason?: string;
  source?: string;
  agentId?: string;
  agentName?: string;
  mode?: QueueMode;
  target?: ExternalTarget;
  targetClientId?: string;
  playlistName?: string;
  playlistMode?: PlaylistWriteMode;
}

export interface ContinuePoolSetRequest {
  name?: string;
  tracks?: ExternalTrackInput[];
  playlist?: {
    listid?: string | number;
    globalCollectionId?: string | number;
  };
  provider?: MusicProviderMode;
  shuffle?: boolean;
  loop?: boolean;
  batchSize?: number;
  source?: string;
}

export interface ContinuePoolView {
  name: string;
  size: number;
  cursor: number;
  remaining: number;
  loop: boolean;
  shuffle: boolean;
  batchSize: number;
  source: string;
  setAt: string;
  lastContinuedAt: string | null;
  continuedCount: number;
  active: boolean;
  tracks?: Array<{ title: string; artist: string }>;
}

export interface IntegrationStatus {
  ok: boolean;
  detail: string;
  loggedIn?: boolean;
  configured?: boolean;
  userid?: string | null;
  account?: string | null;
  credentialUpdatedAt?: number | null;
  credentialAgeMs?: number | null;
  credentialAgeHours?: number | null;
}

export interface HealthIntegrationsResponse {
  kugou: IntegrationStatus;
  netease: IntegrationStatus;
  qq: IntegrationStatus;
  weather: IntegrationStatus;
  tts: IntegrationStatus;
  ai: { ok: false; detail: 'removed' };
  lark: { ok: false; detail: 'removed' };
  calendar: { ok: false; detail: 'removed' };
  dj: { ok: false; detail: 'removed' };
}
