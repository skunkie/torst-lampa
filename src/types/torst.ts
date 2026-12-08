// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

export type TorrentRetention = 'persisted' | 'temporary';

export type TorrentStorage = 'memory' | 'file';

type AuthType = 'none' | 'bearer';

export interface TorstInstance {
  accessToken?: string,
  accessTokenExpiresAtMs?: number,
  authType: AuthType,
  checkedAtMs?: number,
  checkedUrl?: string,
  enableDownloader?: boolean,
  id: string,
  latencyMs?: number,
  name: string,
  password?: string,
  playbackToken?: string,
  playbackTokenExpiresAtMs?: number,
  profileId?: string,
  profileName?: string,
  status?: 'online' | 'offline' | 'checking' | 'unknown',
  url: string
}

export interface TorstSettings {
  [key: string]: unknown,
  background_downloads_enabled?: boolean
}

export interface TorrentFile {
  fileId?: string,
  length: number,
  mediaType?: string,
  name: string,
  path: string,
  torstEpisode?: TorstEpisode | null
}

export interface TorstEpisode {
  number: number,
  season: number
}

export interface LibraryDetails {
  description?: string,
  genres?: string[],
  imdbId?: string,
  kind?: 'movie' | 'series',
  year?: number
}

export interface Torrent {
  file_count?: number,
  files: TorrentFile[],
  hash: string,
  id?: string,
  isPaused?: boolean,
  name: string,
  poster?: string,
  retention: TorrentRetention,
  storage: TorrentStorage,
  title?: string,
  total_size: number
}

export interface TorrentsResponse {
  torrents: Torrent[]
}

export interface TorrentAdd {
  hash?: string,
  library?: LibraryDetails,
  magnet?: string,
  poster?: string,
  retention?: TorrentRetention,
  storage?: TorrentStorage,
  title?: string
}

export interface TorrentUpdate {
  storage: TorrentStorage
}

export interface TorrentRecoverySource {
  metainfo: Blob,
  torrent: Torrent
}

export interface PreloadRequest {
  file_index?: number,
  file_path?: string,
  playbackFraction?: number
}

export interface PreloadStatistics {
  download_rate_bytes_per_second: number,
  peer_count: number
}

export type PreloadResponse = {
  completed_bytes: number,
  preloadId: string,
  status: 'evicted' | 'failed' | 'preloading' | 'queued' | 'ready',
  target_bytes: number,
  torrent_statistics: PreloadStatistics
} | {
  preloadId?: never,
  status: 'evicted'
} | {
  preloadId?: never,
  status: 'idle'
};

export interface AccessTokenResponse {
  expires_at: string | null,
  secret: string
}

export interface PlaybackTokenResponse {
  expires_at: string,
  token: string
}

export interface ParsedFileInfo {
  episode: number | null,
  hash: number | string,
  season: number | null,
  serial: boolean
}

export interface PlayOptions {
  saveToLibrary: boolean,
  storage: TorrentStorage
}

export interface TorstProfile {
  avatar?: { updated_at: string } | null,
  id: string,
  kind: string,
  name: string
}

export interface ProgressUpdate {
  duration_seconds: number,
  position_seconds: number,
  viewed: boolean
}

export interface FileProgress extends ProgressUpdate {
  completion_ratio: number,
  file_id: string,
  updated_at: string,
  viewed_at: string | null
}

export interface FileViewing {
  duration_seconds: number | null,
  id: string,
  links: { self: string },
  position_seconds: number | null,
  streaming: boolean
}

export interface UpNextEntry {
  file: TorrentFile,
  id: string,
  progress: FileProgress | null,
  reason: string,
  torrent: Torrent
}

export interface TitleProgress extends ProgressUpdate {
  completion_ratio: number,
  file_id: string | null,
  title_key: string,
  torrent_id: string | null,
  updated_at: string,
  viewed_at: string | null
}
