// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import {
  FileProgress,
  FileViewing,
  PreloadRequest,
  PreloadResponse,
  ProgressUpdate,
  TitleProgress,
  Torrent,
  TorrentAdd,
  TorrentFile,
  TorrentRecoverySource,
  TorrentRetention,
  TorrentsResponse,
  TorrentUpdate,
  TorstInstance,
  TorstProfile,
  TorstSettings,
  UpNextEntry,
} from '../types/torst';
import { normalizeLibraryLine } from '../utils/library-text';
import { AuthenticationError, AuthManager } from './auth';
import { isNetworkError, requestHttp } from './http-client';

export class TorstApiError extends Error {
  public invalidPointers: string[];
  public problemType?: string;
  public resource?: string;
  public status: number;

  constructor(message: string, status: number, resource?: string, problemType?: string, invalidPointers: string[] = []) {
    super(message);
    this.name = 'TorstApiError';
    this.invalidPointers = invalidPointers;
    this.problemType = problemType;
    this.resource = resource;
    this.status = status;
  }
}

export class TorstRequestCanceledError extends Error {
  constructor() {
    super('Torst request was canceled before sending');
    this.name = 'TorstRequestCanceledError';
  }
}

export interface FileProgressSnapshot {
  etag: string | null,
  progress?: FileProgress,
  torrentId: string
}

interface TitleEstimatePrecondition {
  file_updated_at: string | null,
  title_updated_at: string | null
}

export class PreloadStartUnconfirmedError extends Error {
  constructor() {
    super('Could not confirm whether Torst started the preload');
    this.name = 'PreloadStartUnconfirmedError';
  }
}

interface ResourcePage<T> {
  items: T[],
  links: { next?: string }
}

type LibraryMembers = Record<string, string | number | string[]>;

interface TorstTorrent {
  failure?: { detail: string } | null,
  file_count: number | null,
  id: string,
  info_hashes: Array<{ algorithm: string, value: string }>,
  name: string | null,
  observed_state: string,
  poster: object | null,
  retention: TorrentRetention,
  size_bytes: number | null,
  storage_mode: 'disk' | 'memory',
  title: string | null
}

interface TorstFile {
  episode?: { number: number, season: number } | null,
  id: string,
  media_type?: string,
  path: string[],
  size_bytes: number
}

interface TorstRecoveryFile extends TorstFile {
  links: { content: string }
}

interface TorstPreload {
  completed_bytes: number,
  id: string,
  state: 'downloading' | 'expired' | 'failed' | 'queued' | 'ready',
  target_bytes: number
}

interface TorstStatistics {
  download_rate_bytes_per_second: number,
  peer_count: number
}

interface OwnedPreload {
  hasEnded: boolean,
  id: string,
  instance: TorstInstance,
  path: string,
  request: PreloadRequest
}

export function normalizeInfoHash(candidate?: unknown): string | null {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (/^[0-9a-fA-F]{40}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (/^[a-zA-Z2-7]{32}$/.test(trimmed)) {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
    let bits = 0;
    let value = 0;
    let hex = '';

    for (let i = 0; i < trimmed.length; i++) {
      const idx = alphabet.indexOf(trimmed[i].toLowerCase());
      if (idx === -1) return null;
      value = (value << 5) | idx;
      bits += 5;
      while (bits >= 8) {
        bits -= 8;
        const byte = (value >>> bits) & 0xff;
        hex += byte.toString(16).padStart(2, '0');
      }
    }

    return hex.length === 40 ? hex : null;
  }
  return null;
}

export function extractHashFromMagnet(magnetUri: string): string | null {
  if (!/^magnet:\?/i.test(magnetUri)) return null;
  const parameters = new URLSearchParams(magnetUri.slice(magnetUri.indexOf('?') + 1));
  for (const [key, value] of parameters) {
    if (key.toLowerCase() !== 'xt' || !/^urn:btih:/i.test(value)) continue;
    const hash = normalizeInfoHash(value.slice('urn:btih:'.length));
    if (hash) return hash;
  }
  return null;
}

const DUPLICATE_TORRENT_PROBLEM_TYPE = 'tag:skunkie.github.io,2026:torrplay/problems/duplicate-torrent';

// Torst accepts metainfo uploads of up to 33 MiB.
const METAINFO_MAX_BYTES = 33 * 1024 * 1024;

const CONTENT_TOO_LARGE_PROBLEM_TYPE = 'tag:skunkie.github.io,2026:torrplay/problems/content-too-large';
const VALIDATION_FAILED_PROBLEM_TYPE = 'tag:skunkie.github.io,2026:torrplay/problems/validation-failed';

export class TorstApi {
  private static pages = new Map<string, { data: ResourcePage<unknown>, etag?: string }>();
  private static torrents = new Map<string, Torrent>();
  private static preloads = new Map<string, OwnedPreload>();
  private static preloadStarts = new Map<string, Promise<void>>();

  private static cacheKey(instance: TorstInstance, hash: string): string {
    return `${instance.id}\u0001${instance.url}\u0001${hash.toLowerCase()}`;
  }

  private static ensureInstanceUnchanged(instance: TorstInstance, original: TorstInstance): void {
    if (instance.url !== original.url || instance.password !== original.password || instance.authType !== original.authType) {
      throw new AuthenticationError('Instance authentication settings changed; retry the request');
    }
  }

  public static async checkHealth(instance: TorstInstance, timeoutMs = 4000): Promise<{ isOk: boolean, latencyMs: number }> {
    const startedAtMs = performance.now();
    const checkedUrl = instance.url;
    try {
      const response = await requestHttp(`${checkedUrl.replace(/\/+$/, '')}/readyz`, { timeoutMs });
      if (instance.url !== checkedUrl) return { isOk: false, latencyMs: Infinity };
      if (response.ok) {
        instance.checkedAtMs = Date.now();
        instance.checkedUrl = checkedUrl;
        instance.latencyMs = Math.round(performance.now() - startedAtMs);
        instance.status = 'online';
        return { isOk: true, latencyMs: instance.latencyMs };
      }
    } catch {}
    if (instance.url === checkedUrl) {
      instance.status = 'offline';
      instance.latencyMs = Infinity;
    }
    return { isOk: false, latencyMs: Infinity };
  }

  private static async request<T>(
    instance: TorstInstance,
    path: string,
    options: { body?: string | FormData | Blob, canSend?: () => boolean, headers?: Record<string, string>, method?: string, needsResponseHeaders?: boolean, responseType?: 'blob', shouldUseNativeBinaryResponse?: boolean, timeoutMs?: number } = {},
    shouldRetryAuthentication = true
  ): Promise<{ data: T, etag?: string }> {
    // Only instance-relative API links are followed, so credentials never leave this instance.
    if (!path.startsWith('/api/v1/') || !new URL(path, 'http://torst.invalid').pathname.startsWith('/api/v1/')) {
      throw new TorstApiError('Invalid Torst resource link', 0);
    }
    const original = { ...instance };
    const { canSend, ...transportOptions } = options;
    const headers = { ...await AuthManager.getAuthHeaders(instance), ...transportOptions.headers };
    this.ensureInstanceUnchanged(instance, original);
    if (canSend?.() === false) throw new TorstRequestCanceledError();
    const response = await requestHttp(`${instance.url.replace(/\/+$/, '')}${path}`, {
      ...transportOptions,
      headers,
    });
    this.ensureInstanceUnchanged(instance, original);
    if (response.status === 401 && instance.authType === 'bearer') {
      AuthManager.rejectAccessToken(instance, headers['Authorization']);
      if (shouldRetryAuthentication) return this.request<T>(instance, path, options, false);
    }
    if (response.status === 304) return { data: undefined as T };
    if (!response.ok) {
      let detail = `${response.status} ${response.statusText || ''}`.trim();
      let resource: string | undefined;
      let problemType: string | undefined;
      let invalidPointers: string[] = [];
      try {
        const problem = await response.json() as { detail?: string, errors?: Array<{ pointer?: string }>, title?: string, torrent?: string, type?: string };
        detail = problem.detail || problem.title || detail;
        resource = problem.torrent;
        problemType = problem.type;
        if (Array.isArray(problem.errors)) invalidPointers = problem.errors.map(error => error?.pointer ?? '');
      } catch {}
      throw new TorstApiError(`Torst API error (${path}): ${detail}`, response.status, resource, problemType, invalidPointers);
    }
    if (options.responseType === 'blob') return { data: await response.blob() as T, etag: response.headers?.get('ETag') || undefined };
    const text = await response.text();
    return { data: text ? await response.json() as T : undefined as T, etag: response.headers?.get('ETag') || undefined };
  }

  private static async collectPages<T>(instance: TorstInstance, path: string, shouldRevalidate = false): Promise<T[]> {
    const items: T[] = [];
    const seen = new Set<string>();
    let page: ResourcePage<T>;
    do {
      if (seen.has(path)) throw new TorstApiError('Torst repeated a pagination link', 0);
      seen.add(path);
      const key = `${instance.id}\u0001${instance.url}\u0001${path}`;
      const cached = shouldRevalidate ? this.pages.get(key) : undefined;
      const { data, etag } = await this.request<ResourcePage<T>>(instance, path, {
        headers: cached?.etag ? { 'If-None-Match': cached.etag } : undefined,
      });
      page = data || cached?.data as ResourcePage<T>;
      if (!page) throw new TorstApiError('Torst returned an empty page', 0);
      if (shouldRevalidate && data) {
        this.pages.delete(key);
        this.pages.set(key, { data, etag });
        if (this.pages.size > 32) this.pages.delete(this.pages.keys().next().value as string);
      }
      items.push(...page.items);
      path = page.links.next || '';
    } while (path);
    return items;
  }

  private static adaptFile(file: TorstFile): TorrentFile {
    const episode = file.episode;
    return {
      fileId: file.id,
      length: file.size_bytes,
      ...(typeof file.media_type === 'string' ? { mediaType: file.media_type } : {}),
      name: file.path[file.path.length - 1],
      path: file.path.join('/'),
      torstEpisode: episode && Number.isInteger(episode.season) && Number.isInteger(episode.number)
        ? { number: episode.number, season: episode.season }
        : null,
    };
  }

  private static rememberTorrent(instance: TorstInstance, resource: TorstTorrent): Torrent {
    const hash = resource.info_hashes.find(info => info.algorithm === 'sha1')?.value || resource.id;
    const previous = this.torrents.get(this.cacheKey(instance, hash));
    const torrent: Torrent = {
      file_count: resource.file_count || 0,
      files: previous?.id === resource.id && resource.file_count !== null ? previous.files : [],
      hash,
      id: resource.id,
      isPaused: resource.observed_state === 'paused',
      name: resource.name || resource.title || hash,
      poster: resource.poster
        ? `${instance.url.replace(/\/+$/, '')}/api/v1/torrents/${encodeURIComponent(resource.id)}/poster`
        : undefined,
      retention: resource.retention,
      storage: resource.storage_mode === 'disk' ? 'file' : 'memory',
      title: resource.title || undefined,
      total_size: resource.size_bytes || 0,
    };
    this.torrents.set(this.cacheKey(instance, hash), torrent);
    this.torrents.set(this.cacheKey(instance, resource.id), torrent);
    while (this.torrents.size > 512) this.torrents.delete(this.torrents.keys().next().value as string);
    return torrent;
  }

  public static async addTorrent(instance: TorstInstance, torrentRequest: TorrentAdd): Promise<Torrent> {
    const hash = normalizeInfoHash(torrentRequest.hash) || extractHashFromMagnet(torrentRequest.magnet || '');
    const magnet = torrentRequest.magnet?.trim() || (hash ? `magnet:?xt=urn:btih:${hash}` : '');
    if (!magnet) throw new TorstApiError('A magnet URI or info hash is required', 422);
    const retention = torrentRequest.retention || 'persisted';
    return this.createTorrent(instance, members => JSON.stringify({
      magnet_uri: magnet,
      retention,
      storage_mode: retention === 'temporary' || torrentRequest.storage !== 'file' ? 'memory' : 'disk',
      ...members,
    }), torrentRequest, extractHashFromMagnet(magnet) || undefined);
  }

  /**
   * The library members of a torrent, as Torst's wire names. `hasLibrary` false keeps only the title.
   */
  private static libraryMembers(options: TorrentAdd, hasLibrary: boolean): LibraryMembers {
    const members: LibraryMembers = {};
    const title = normalizeLibraryLine(options.title);
    if (title) members.title = title;
    const library = hasLibrary ? options.library : undefined;
    if (library?.kind) members.kind = library.kind;
    if (library?.year !== undefined) members.year = library.year;
    if (library?.imdbId) members.imdb_id = library.imdbId;
    if (library?.description) members.description = library.description;
    if (library?.genres?.length) members.genres = library.genres;
    return members;
  }

  private static missingLibraryMembers(current: Record<string, unknown>, offered: LibraryMembers): LibraryMembers {
    return Object.fromEntries(Object.entries(offered).filter(([name]) => {
      const value = current[name];
      return value == null || (Array.isArray(value) && value.length === 0);
    }));
  }

  private static isContentTooLarge(error: unknown): boolean {
    return error instanceof TorstApiError && error.status === 413 && error.problemType === CONTENT_TOO_LARGE_PROBLEM_TYPE;
  }

  private static isLibraryRejection(error: unknown, isJson: boolean): boolean {
    return (error instanceof TorstApiError && error.status === 422 && error.problemType === VALIDATION_FAILED_PROBLEM_TYPE) ||
      (isJson && this.isContentTooLarge(error));
  }

  private static async createTorrent(instance: TorstInstance, buildBody: (members: LibraryMembers) => string | FormData, options: TorrentAdd, infoHash?: string): Promise<Torrent> {
    let resource: TorstTorrent;
    let savedByAnotherClient = false;
    const create = async (body: string | FormData) => {
      return (await this.request<TorstTorrent>(instance, '/api/v1/torrents', {
        body,
        headers: typeof body === 'string' ? { 'Content-Type': 'application/json' } : undefined,
        method: 'POST',
      })).data;
    };
    let members = this.libraryMembers(options, true);
    let includeLibrary = Object.keys(members).some(name => name !== 'title');
    let membersBeforeSizeRetry: LibraryMembers | undefined;
    try {
      for (;;) {
        const body = buildBody(members);
        const isJson = typeof body === 'string';
        try {
          resource = await create(body);
          break;
        } catch (error) {
          const tooLarge = isJson && this.isContentTooLarge(error);
          if (includeLibrary && this.isLibraryRejection(error, isJson)) {
            if (tooLarge) membersBeforeSizeRetry ??= members;
            includeLibrary = false;
            members = this.libraryMembers(options, false);
          } else if (tooLarge && members.title) {
            membersBeforeSizeRetry ??= members;
            members = {};
          } else {
            throw error;
          }
        }
      }
      if (membersBeforeSizeRetry) {
        const omitted = Object.fromEntries(Object.entries(membersBeforeSizeRetry).filter(([name]) => !(name in members)));
        void this.fillMissingLibrary(instance, resource.id, omitted).catch(() => {});
      }
    } catch (error) {
      if (!(error instanceof TorstApiError) || error.status !== 409) throw error;
      if (error.problemType !== undefined && error.problemType !== DUPLICATE_TORRENT_PROBLEM_TYPE) throw error;
      let resourcePath = error.resource;
      if (!resourcePath) {
        if (!infoHash) throw error;
        // Android's HTTP bridge can report the status without the duplicate resource link.
        const { torrents } = await this.getTorrents(instance, { hashes: [infoHash], retention: 'any', shouldRevalidate: false });
        const duplicate = torrents.find(torrent => torrent.hash.toLowerCase() === infoHash);
        if (!duplicate?.id) throw error;
        resourcePath = `/api/v1/torrents/${encodeURIComponent(duplicate.id)}`;
      }
      resource = (await this.request<TorstTorrent>(instance, resourcePath)).data;
      if (options.retention !== 'temporary' && resource.retention === 'temporary') {
        savedByAnotherClient = !await this.promoteTemporary(instance, resource.id, options);
        resource = (await this.request<TorstTorrent>(instance, `/api/v1/torrents/${encodeURIComponent(resource.id)}`)).data;
      } else if (options.retention === 'temporary' && resource.retention === 'temporary') {
        void this.fillMissingLibrary(instance, resource.id, this.libraryMembers(options, true)).catch(() => {});
      }
    }
    const torrent = this.rememberTorrent(instance, resource);
    if (options.poster && !savedByAnotherClient && !resource.poster) {
      if (options.retention !== 'temporary') {
        await this.uploadPoster(instance, torrent, options.poster).catch(() => {});
      } else if (resource.retention === 'temporary') {
        void this.uploadPoster(instance, torrent, options.poster).catch(() => {});
      }
    }
    return torrent;
  }

  /** Applies an explicit save only while this resource remains temporary. */
  private static async promoteTemporary(instance: TorstInstance, id: string, options: TorrentAdd): Promise<boolean> {
    const path = `/api/v1/torrents/${encodeURIComponent(id)}/configuration`;
    const original = { ...instance };
    const promotion = { retention: 'persisted', storage_mode: options.storage === 'file' ? 'disk' : 'memory' };
    let includeLibrary = Boolean(options.library);
    let omitted: LibraryMembers | undefined;
    let mayRetryStale = true;
    for (;;) {
      this.ensureInstanceUnchanged(instance, original);
      const { data, etag } = await this.request<Record<string, unknown>>(instance, path, { needsResponseHeaders: true });
      if (data.retention !== 'temporary') return false;
      if (!etag) throw new TorstApiError('Torst did not expose the resource ETag', 0);
      const missing = this.missingLibraryMembers(data, this.libraryMembers(options, includeLibrary));
      try {
        await this.patchResource(instance, path, { ...promotion, ...missing }, etag);
        if (omitted) void this.fillMissingLibrary(instance, id, omitted).catch(() => {});
        return true;
      } catch (error) {
        if (includeLibrary && this.isLibraryRejection(error, true)) {
          if (this.isContentTooLarge(error)) {
            omitted = Object.fromEntries(Object.entries(missing).filter(([name]) => name !== 'title'));
          }
          includeLibrary = false;
        } else if (mayRetryStale && error instanceof TorstApiError && error.status === 412) {
          mayRetryStale = false;
        } else {
          throw error;
        }
      }
    }
  }

  private static async fillMissingLibrary(instance: TorstInstance, id: string, offered: LibraryMembers): Promise<void> {
    const original = { ...instance };
    const path = `/api/v1/torrents/${encodeURIComponent(id)}/configuration`;
    const pending = [offered];
    for (const members of pending) {
      if (Object.keys(members).length === 0) continue;
      for (const mayRetryStale of [true, false]) {
        this.ensureInstanceUnchanged(instance, original);
        // Read again for each patch so concurrent edits and promotion are respected.
        const { data, etag } = await this.request<Record<string, unknown>>(instance, path, { needsResponseHeaders: true });
        if (!etag) return;
        const missing = this.missingLibraryMembers(data, members);
        const entries = Object.entries(missing);
        if (entries.length === 0) break;
        try {
          await this.patchResource(instance, path, missing, etag);
          break;
        } catch (error) {
          if (mayRetryStale && error instanceof TorstApiError && error.status === 412) continue;
          if (this.isContentTooLarge(error)) {
            if (entries.length > 1) {
              const middle = Math.ceil(entries.length / 2);
              pending.push(Object.fromEntries(entries.slice(0, middle)), Object.fromEntries(entries.slice(middle)));
            }
          } else if (this.isLibraryRejection(error, true)) {
            if (entries.length > 1 && missing.title) pending.push({ title: missing.title });
          } else {
            throw error;
          }
          break;
        }
      }
    }
  }

  private static async uploadPoster(instance: TorstInstance, torrent: Torrent, url: string): Promise<void> {
    const original = { ...instance };
    const response = await requestHttp(url, { responseType: 'blob', shouldUseNativeBinaryResponse: true });
    if (!response.ok) return;
    const image = await response.blob();
    this.ensureInstanceUnchanged(instance, original);
    if (image.size > 1024 * 1024) return;
    await this.request(instance, `/api/v1/torrents/${encodeURIComponent(torrent.id as string)}/poster`, {
      body: image,
      headers: {
        'Content-Type': image.type,
        'If-None-Match': '*',
      },
      method: 'PUT',
    });
  }

  public static async getTorrents(instance: TorstInstance, options?: {
    fuzzy?: boolean,
    hashes?: string[],
    retention?: TorrentRetention | 'any',
    search?: string,
    shouldRevalidate?: boolean
  }): Promise<TorrentsResponse> {
    const query = new URLSearchParams({ page_size: '200' });
    const retention = options?.retention;
    if (retention) query.set('retention', retention);
    if (options?.fuzzy) query.set('fuzzy', 'true');
    if (options?.search) query.set('search', options.search);
    for (const hash of options?.hashes || []) query.append('info_hash', hash);
    const resources = await this.collectPages<TorstTorrent>(instance, `/api/v1/torrents?${query}`, options?.shouldRevalidate !== false);
    const torrents = resources.map(resource => this.rememberTorrent(instance, resource));
    const token = torrents.some(torrent => torrent.poster) ? await AuthManager.getPlaybackToken(instance) : '';
    return {
      torrents: torrents.map(torrent => ({
        ...torrent,
        files: torrent.files.map(file => ({ ...file })),
        poster: torrent.poster && token ? `${torrent.poster}?token=${encodeURIComponent(token)}` : torrent.poster,
      })),
    };
  }

  private static async findTorrent(instance: TorstInstance, hash: string): Promise<Torrent> {
    const cached = this.torrents.get(this.cacheKey(instance, hash));
    if (cached) return cached;
    if (hash.startsWith('trr_')) {
      return this.rememberTorrent(instance, (await this.request<TorstTorrent>(instance, `/api/v1/torrents/${encodeURIComponent(hash)}`)).data);
    }
    const { torrents } = await this.getTorrents(instance, { hashes: [hash], retention: 'any', shouldRevalidate: false });
    const torrent = torrents.find(item => item.hash.toLowerCase() === hash.toLowerCase());
    if (!torrent) throw new TorstApiError('Torrent is not in Torst.', 404);
    return torrent;
  }

  public static async getTorrent(instance: TorstInstance, hash: string): Promise<Torrent> {
    let known = await this.findTorrent(instance, hash);
    let path = `/api/v1/torrents/${encodeURIComponent(known.id as string)}`;
    let data: TorstTorrent;
    try {
      data = (await this.request<TorstTorrent>(instance, path)).data;
    } catch (error) {
      if (!(error instanceof TorstApiError) || error.status !== 404) throw error;
      this.torrents.delete(this.cacheKey(instance, known.hash));
      this.torrents.delete(this.cacheKey(instance, known.id as string));
      if (!normalizeInfoHash(hash)) throw error;
      known = await this.findTorrent(instance, hash);
      path = `/api/v1/torrents/${encodeURIComponent(known.id as string)}`;
      data = (await this.request<TorstTorrent>(instance, path)).data;
    }
    if (data.observed_state === 'failed') throw new TorstApiError(data.failure?.detail || 'Torrent failed', 422);
    const torrent = this.rememberTorrent(instance, data);
    if (data.file_count !== null) {
      const files = await this.collectPages<TorstFile>(instance, `${path}/files?page_size=200`);
      torrent.files = files.map(file => this.adaptFile(file));
    }
    const token = torrent.poster ? await AuthManager.getPlaybackToken(instance) : '';
    return {
      ...torrent,
      files: torrent.files.map(file => ({ ...file })),
      poster: torrent.poster && token ? `${torrent.poster}?token=${encodeURIComponent(token)}` : torrent.poster,
    };
  }

  public static async resolveTorrent(instance: TorstInstance, url: string, options: TorrentAdd = {}, isAborted?: () => boolean): Promise<Torrent> {
    const original = { ...instance };
    if (isAborted?.()) throw new Error('Playback canceled');
    const response = await requestHttp(url, { responseType: 'blob' });
    if (!response.ok) throw new TorstApiError('Could not download the torrent file', response.status);
    const file = await response.blob();
    this.ensureInstanceUnchanged(instance, original);
    if (isAborted?.()) throw new Error('Playback canceled');
    if (file.size > METAINFO_MAX_BYTES) throw new TorstApiError('Torrent file exceeds Torst\'s 33 MiB limit', 413);
    return this.uploadMetainfo(instance, file, options);
  }

  private static async uploadMetainfo(instance: TorstInstance, file: Blob, options: TorrentAdd): Promise<Torrent> {
    const retention = options.retention || 'persisted';
    return this.createTorrent(instance, members => {
      const form = new FormData();
      form.append('metainfo', file, 'download.torrent');
      form.append('retention', retention);
      form.append('storage_mode', retention === 'temporary' || options.storage !== 'file' ? 'memory' : 'disk');
      // A multipart form takes one part per list value.
      for (const [name, value] of Object.entries(members)) {
        for (const part of Array.isArray(value) ? value : [value]) form.append(name, String(part));
      }
      return form;
    }, options);
  }

  public static async captureTorrentRecovery(instance: TorstInstance, hash: string): Promise<TorrentRecoverySource> {
    const torrent = await this.findTorrent(instance, hash);
    const metainfo = (await this.request<Blob>(instance, `/api/v1/torrents/${encodeURIComponent(torrent.id as string)}/metainfo`, { responseType: 'blob' })).data;
    if (!metainfo.size || metainfo.size > METAINFO_MAX_BYTES) throw new TorstApiError('Invalid recovery metainfo size', 413);
    return { metainfo, torrent: { ...torrent, files: torrent.files.map(file => ({ ...file })) } };
  }

  public static async recoverTorrent(instance: TorstInstance, hash: string, source?: TorrentRecoverySource, isAborted: () => boolean = () => false): Promise<Torrent> {
    if (isAborted()) throw new Error('Playback recovery canceled');
    try {
      return await this.getTorrent(instance, hash);
    } catch (error) {
      if (!(error instanceof TorstApiError) || error.status !== 404 || !source) throw error;
    }
    if (isAborted()) throw new Error('Playback recovery canceled');
    const torrent = await this.uploadMetainfo(instance, source.metainfo, {
      retention: source.torrent.retention,
      storage: source.torrent.storage,
      title: source.torrent.retention === 'persisted' ? source.torrent.title : undefined,
    });
    if (isAborted()) throw new Error('Playback recovery canceled');
    if (torrent.hash !== source.torrent.hash) throw new TorstApiError('Recovery returned another torrent', 422);
    return this.getTorrent(instance, torrent.hash);
  }

  public static async getRecoveredStreamUrl(instance: TorstInstance, torrent: Torrent, fileId: string): Promise<string> {
    const file = (await this.request<TorstRecoveryFile>(instance, `/api/v1/torrents/${encodeURIComponent(torrent.id as string)}/files/${encodeURIComponent(fileId)}`)).data;
    const path = file.links.content;
    if (!path.startsWith('/api/v1/') || !new URL(path, 'http://torst.invalid').pathname.startsWith('/api/v1/')) {
      throw new TorstApiError('Invalid Torst content link', 0);
    }
    const url = new URL(`${instance.url.replace(/\/+$/, '')}${path}`);
    const token = await AuthManager.getPlaybackToken(instance, torrent.id);
    if (token) url.searchParams.set('token', token);
    return url.toString();
  }

  public static async deleteTorrent(instance: TorstInstance, hash: string): Promise<void> {
    const torrent = await this.findTorrent(instance, hash);
    await this.request(instance, `/api/v1/torrents/${encodeURIComponent(torrent.id as string)}`, { method: 'DELETE' });
    this.torrents.delete(this.cacheKey(instance, torrent.hash));
    this.torrents.delete(this.cacheKey(instance, torrent.id as string));
    this.preloads.delete(this.cacheKey(instance, torrent.hash));
  }

  private static async patchResource<T = unknown>(instance: TorstInstance, path: string, patch: object, expectedEtag?: string): Promise<T> {
    const etag = expectedEtag ?? (await this.request(instance, path, { needsResponseHeaders: true })).etag;
    if (!etag) throw new TorstApiError('Torst did not expose the resource ETag', 0);
    return (await this.request<T>(instance, path, {
      body: JSON.stringify(patch),
      headers: { 'Content-Type': 'application/merge-patch+json', 'If-Match': etag },
      method: 'PATCH',
    })).data;
  }

  public static async updateTorrent(instance: TorstInstance, hash: string, update: TorrentUpdate): Promise<Torrent> {
    const torrent = await this.findTorrent(instance, hash);
    await this.patchResource(instance, `/api/v1/torrents/${encodeURIComponent(torrent.id as string)}/configuration`, {
      storage_mode: update.storage === 'file' ? 'disk' : 'memory',
    });
    return this.getTorrent(instance, hash);
  }

  public static async getSettings(instance: TorstInstance): Promise<TorstSettings> {
    return (await this.request<TorstSettings>(instance, '/api/v1/settings')).data;
  }

  public static async getProfiles(instance: TorstInstance): Promise<TorstProfile[]> {
    return this.collectPages<TorstProfile>(instance, '/api/v1/profiles?page_size=200');
  }

  public static async createProfile(instance: TorstInstance, name: string): Promise<TorstProfile> {
    return (await this.request<TorstProfile>(instance, '/api/v1/profiles', {
      body: JSON.stringify({ name }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    })).data;
  }

  public static async renameProfile(instance: TorstInstance, profileId: string, name: string): Promise<TorstProfile> {
    const path = `/api/v1/profiles/${encodeURIComponent(profileId)}`;
    return this.patchResource<TorstProfile>(instance, path, { name });
  }

  public static async getProfileAvatar(instance: TorstInstance, profileId: string): Promise<Blob> {
    return (await this.request<Blob>(instance, `/api/v1/profiles/${encodeURIComponent(profileId)}/avatar`, { responseType: 'blob', shouldUseNativeBinaryResponse: true })).data;
  }

  public static async deleteProfile(instance: TorstInstance, profileId: string): Promise<void> {
    await this.request(instance, `/api/v1/profiles/${encodeURIComponent(profileId)}`, { method: 'DELETE' });
  }

  private static torrentProgressPath(profileId: string, torrentId: string): string {
    return `/api/v1/profiles/${encodeURIComponent(profileId)}/torrents/${encodeURIComponent(torrentId)}/progress`;
  }

  public static async getTorrentProgress(instance: TorstInstance, profileId: string, hash: string): Promise<FileProgress[]> {
    return this.withProgressTorrent(instance, hash, id =>
      this.collectPages<FileProgress>(instance, `${this.torrentProgressPath(profileId, id)}?page_size=200`));
  }

  public static async readFileProgress(instance: TorstInstance, profileId: string, hash: string, fileId: string): Promise<FileProgressSnapshot | undefined> {
    try {
      return await this.withProgressTorrent(instance, hash, async id => {
        const collection = this.torrentProgressPath(profileId, id);
        const path = `${collection}/${encodeURIComponent(fileId)}`;
        try {
          const { data, etag } = await this.request<Blob>(instance, path, { responseType: 'blob', shouldUseNativeBinaryResponse: true });
          if (!etag || !/^"[^"]+"$/.test(etag)) throw new TorstApiError('Torst did not expose a strong progress ETag', 0);
          return { etag, progress: JSON.parse(await data.text()) as FileProgress, torrentId: id };
        } catch (error) {
          if (!(error instanceof TorstApiError) || error.status !== 404) throw error;
          // The progress and torrent can both be missing. Check the collection
          // so create-only writes are reserved for a torrent that still exists.
          await this.request(instance, `${collection}?page_size=1`);
          return { etag: null, torrentId: id };
        }
      });
    } catch (error) {
      if (!(error instanceof TorstApiError) || error.status !== 404) throw error;
      return undefined;
    }
  }

  private static async findProgressTorrent(instance: TorstInstance, hash: string, stale?: Torrent): Promise<Torrent | undefined> {
    if (stale) {
      for (const id of [stale.hash, stale.id]) {
        if (!id) continue;
        const key = this.cacheKey(instance, id);
        if (this.torrents.get(key)?.id === stale.id) this.torrents.delete(key);
      }
    }
    try {
      return await this.findTorrent(instance, hash);
    } catch (error) {
      if (!(error instanceof TorstApiError) || error.status !== 404) throw error;
      return undefined;
    }
  }

  private static requireProgressInstance(instance: TorstInstance, original: TorstInstance): void {
    this.ensureInstanceUnchanged(instance, original);
    if (instance.profileId !== original.profileId) throw new AuthenticationError('The selected profile changed');
  }

  private static async withProgressTorrent<T>(instance: TorstInstance, hash: string, operation: (id: string) => Promise<T>): Promise<T> {
    const original = { ...instance };
    const run = (torrent: Torrent): Promise<T> => {
      this.requireProgressInstance(instance, original);
      return operation(torrent.id as string);
    };
    const torrent = await this.findTorrent(instance, hash);
    try {
      return await run(torrent);
    } catch (error) {
      if (!(error instanceof TorstApiError) || error.status !== 404) throw error;
      this.requireProgressInstance(instance, original);
      const replacement = await this.findProgressTorrent(instance, hash, torrent);
      if (!replacement || replacement.id === torrent.id) throw error;
      return run(replacement);
    }
  }

  public static async saveFileProgress(
    instance: TorstInstance, profileId: string, hash: string, fileId: string, progress: ProgressUpdate,
    condition?: Pick<FileProgressSnapshot, 'etag' | 'torrentId'> & { canWrite?: () => boolean }
  ): Promise<FileProgress> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (condition?.etag === null) headers['If-None-Match'] = '*';
    else if (condition) headers['If-Match'] = condition.etag;
    const save = async (id: string): Promise<FileProgress> =>
      (await this.request<FileProgress>(instance, `${this.torrentProgressPath(profileId, id)}/${encodeURIComponent(fileId)}`, {
        body: JSON.stringify(progress),
        canSend: condition?.canWrite,
        headers,
        method: 'PUT',
      }, !condition)).data;
    // An estimate's condition belongs to the ID that was read. A failed
    // authentication sends the estimate back through the freshness checks.
    return condition ? save(condition.torrentId) : this.withProgressTorrent(instance, hash, save);
  }

  public static async getTitleProgress(instance: TorstInstance, profileId: string, keyOrPrefix: string): Promise<TitleProgress[]> {
    const path = `/api/v1/profiles/${encodeURIComponent(profileId)}/title-progress`;
    if (!keyOrPrefix.endsWith('-')) {
      try {
        return [(await this.request<TitleProgress>(instance, `${path}/${encodeURIComponent(keyOrPrefix)}`)).data];
      } catch (error) {
        if (error instanceof TorstApiError && error.status === 404) return [];
        throw error;
      }
    }
    const query = new URLSearchParams({ page_size: '200', title_key_prefix: keyOrPrefix });
    return this.collectPages<TitleProgress>(instance, `${path}?${query}`);
  }

  public static async saveTitleProgress(
    instance: TorstInstance, profileId: string, titleKey: string, hash: string, fileId: string, progress: ProgressUpdate,
    options?: { titleOnly: boolean }
  ): Promise<TitleProgress>;
  public static async saveTitleProgress(
    instance: TorstInstance, profileId: string, titleKey: string, hash: string, fileId: string, progress: ProgressUpdate,
    options: { canWrite: () => boolean, ifUnchanged: TitleEstimatePrecondition }
  ): Promise<TitleProgress | undefined>;
  public static async saveTitleProgress(
    instance: TorstInstance, profileId: string, titleKey: string, hash: string, fileId: string, progress: ProgressUpdate,
    options?: { canWrite?: () => boolean, ifUnchanged?: TitleEstimatePrecondition, titleOnly?: boolean }
  ): Promise<TitleProgress | undefined> {
    const original = { ...instance };
    const path = `/api/v1/profiles/${encodeURIComponent(profileId)}/title-progress/${encodeURIComponent(titleKey)}`;
    const save = async (torrentId?: string): Promise<TitleProgress> => {
      this.requireProgressInstance(instance, original);
      return (await this.request<TitleProgress>(instance, path, {
        body: JSON.stringify({
          ...progress,
          ...(torrentId ? { file_id: fileId, torrent_id: torrentId } : {}),
          ...(options?.ifUnchanged ? { if_unchanged: { ...options.ifUnchanged, file_id: fileId, info_hash: hash } } : {}),
        }),
        canSend: options?.canWrite,
        headers: { 'Content-Type': 'application/json' },
        method: 'PUT',
      }, !options?.ifUnchanged)).data;
    };
    const saveLinked = async (torrentId: string): Promise<TitleProgress | undefined> => {
      try {
        return await save(torrentId);
      } catch (error) {
        if (!(error instanceof TorstApiError) || error.status !== 422) throw error;
        if (error.problemType === VALIDATION_FAILED_PROBLEM_TYPE && error.invalidPointers.length === 1
          && error.invalidPointers[0] === '/file_id') return undefined;
        if (error.problemType !== undefined) throw error;

        // The native bridge may omit Problem Details. Retry without a link
        // only if the original file really disappeared.
        this.requireProgressInstance(instance, original);
        try {
          await this.request(instance, `/api/v1/torrents/${encodeURIComponent(torrentId)}/files/${encodeURIComponent(fileId)}`);
        } catch (lookupError) {
          if (lookupError instanceof TorstApiError && lookupError.status === 404) return undefined;
        }
        throw error;
      }
    };
    if (options?.titleOnly) return save();
    const torrent = await this.findProgressTorrent(instance, hash);
    if (options?.canWrite?.() === false) return undefined;
    if (!torrent?.id) return save();
    const linked = await saveLinked(torrent.id);
    if (linked) return linked;

    this.requireProgressInstance(instance, original);
    const replacement = await this.findProgressTorrent(instance, hash, torrent).catch(error => {
      if (isNetworkError(error) || (error instanceof TorstApiError && error.status >= 500)) return undefined;
      throw error;
    });
    if (replacement?.id && replacement.id !== torrent.id) {
      const relinked = await saveLinked(replacement.id);
      if (relinked) return relinked;
    }
    return save();
  }

  public static async getUpNext(instance: TorstInstance, profileId: string): Promise<UpNextEntry[]> {
    const entries = await this.collectPages<{
      file: TorstFile,
      id: string,
      progress: FileProgress | null,
      reason: string,
      torrent: TorstTorrent
    }>(instance, `/api/v1/profiles/${encodeURIComponent(profileId)}/up-next?page_size=200`, true);
    const token = entries.some(entry => entry.torrent.poster) ? await AuthManager.getPlaybackToken(instance) : '';
    return entries.map(entry => {
      const torrent = this.rememberTorrent(instance, entry.torrent);
      return {
        file: this.adaptFile(entry.file),
        id: entry.id,
        progress: entry.progress ? { ...entry.progress } : null,
        reason: entry.reason,
        torrent: { ...torrent, files: torrent.files.map(file => ({ ...file })), poster: torrent.poster && token ? `${torrent.poster}?token=${encodeURIComponent(token)}` : torrent.poster },
      };
    });
  }

  public static async dismissUpNext(instance: TorstInstance, profileId: string, entryId: string): Promise<void> {
    await this.request(instance, `/api/v1/profiles/${encodeURIComponent(profileId)}/up-next/${encodeURIComponent(entryId)}`, { method: 'DELETE' });
  }

  public static async updateSettings(instance: TorstInstance, settings: TorstSettings): Promise<void> {
    await this.patchResource(instance, '/api/v1/settings', settings);
  }

  private static async fileResource(instance: TorstInstance, hash: string, identifier: { fileId?: string, index?: number, path?: string }): Promise<{ file: TorrentFile, path: string, torrentId: string }> {
    let torrent = await this.findTorrent(instance, hash);
    if (!torrent.files.length) torrent = await this.getTorrent(instance, hash);
    const file = identifier.fileId ? torrent.files.find(item => item.fileId === identifier.fileId)
      : identifier.index !== undefined ? torrent.files[identifier.index] : torrent.files.find(item => item.path === identifier.path);
    if (!file?.fileId) throw new TorstApiError('Torst file is not available', 404);
    return { file, path: `/api/v1/torrents/${encodeURIComponent(torrent.id as string)}/files/${encodeURIComponent(file.fileId)}`, torrentId: torrent.id as string };
  }

  public static async startPreload(instance: TorstInstance, hash: string, request: PreloadRequest): Promise<PreloadResponse> {
    return this.queuePreload(instance, hash, request);
  }

  private static async queuePreload(instance: TorstInstance, hash: string, request: PreloadRequest, expectedPreloadId?: string): Promise<PreloadResponse> {
    const original = { ...instance };
    const instanceKey = `${instance.id}\u0001${instance.url}`;
    const pending = this.preloadStarts.get(instanceKey) || Promise.resolve();
    const start = pending.then(() => {
      if (expectedPreloadId && this.preloads.get(this.cacheKey(instance, hash))?.id !== expectedPreloadId) {
        return { status: 'evicted' as const };
      }
      this.ensureInstanceUnchanged(instance, original);
      return this.createPreload(instance, hash, request);
    });
    const settled = start.then(() => {}, () => {});
    this.preloadStarts.set(instanceKey, settled);
    try {
      return await start;
    } finally {
      if (this.preloadStarts.get(instanceKey) === settled) this.preloadStarts.delete(instanceKey);
    }
  }

  private static async createPreload(instance: TorstInstance, hash: string, request: PreloadRequest): Promise<PreloadResponse> {
    for (const [key, preload] of this.preloads) {
      if (preload.instance.id === instance.id && preload.instance.url === instance.url && !preload.hasEnded) {
        void this.deletePreload(instance, key, preload).catch(() => {});
      }
    }
    const { file, path } = await this.fileResource(instance, hash, { index: request.file_index, path: request.file_path });
    const torrent = await this.findTorrent(instance, hash);
    if (torrent.isPaused) {
      await this.patchResource(instance, `/api/v1/torrents/${encodeURIComponent(torrent.id as string)}/configuration`, { desired_state: 'started' });
      torrent.isPaused = false;
    }
    const fraction = request.playbackFraction;
    const offsetBytes = fraction !== undefined && Number.isFinite(fraction) && fraction > 0 && fraction < 1 && file.length > 0
      ? Math.min(file.length - 1, Math.floor(file.length * fraction))
      : undefined;
    let data: TorstPreload;
    try {
      data = (await this.request<TorstPreload>(instance, `${path}/preloads`, {
        body: JSON.stringify({ expires_in_seconds: 300, offset_bytes: offsetBytes }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      })).data;
    } catch (error) {
      // Each POST creates a new preload, even if the preceding reply was lost.
      if (isNetworkError(error) || error instanceof SyntaxError) throw new PreloadStartUnconfirmedError();
      throw error;
    }
    if (!data || typeof data.id !== 'string' || !data.id) throw new PreloadStartUnconfirmedError();
    for (const [key, preload] of this.preloads) {
      if (preload.instance.id === instance.id && preload.instance.url === instance.url) this.preloads.delete(key);
    }
    this.preloads.set(this.cacheKey(instance, hash), {
      hasEnded: data.state === 'expired' || data.state === 'failed',
      id: data.id,
      instance: { ...instance },
      path: `${path}/preloads/${encodeURIComponent(data.id)}`,
      request: { ...request },
    });
    return this.preloadStatus(instance, hash, data);
  }

  private static async preloadStatus(instance: TorstInstance, hash: string, preload: TorstPreload): Promise<PreloadResponse> {
    const torrent = await this.findTorrent(instance, hash);
    const stats = preload.state === 'ready' ? undefined
      : await this.request<TorstStatistics>(instance, `/api/v1/torrents/${encodeURIComponent(torrent.id as string)}/statistics`, { timeoutMs: 1500 }).then(result => result.data).catch(() => undefined);
    return {
      active_peers: stats?.peer_count,
      completed_bytes: preload.completed_bytes,
      download_rate: stats?.download_rate_bytes_per_second,
      preloadId: preload.id,
      status: preload.state === 'expired' ? 'evicted' : preload.state === 'downloading' ? 'preloading' : preload.state,
      target_bytes: preload.target_bytes,
      total_peers: stats?.peer_count,
    };
  }

  public static async getPreload(instance: TorstInstance, hash: string, preloadId?: string): Promise<PreloadResponse> {
    const key = this.cacheKey(instance, hash);
    const preload = this.preloads.get(key);
    if (!preload) return { status: preloadId ? 'evicted' : 'idle' };
    if (preloadId && preload.id !== preloadId) return { status: 'evicted' };
    let data: TorstPreload;
    try {
      data = (await this.request<TorstPreload>(instance, preload.path)).data;
    } catch (error) {
      if (error instanceof TorstApiError && error.status === 404) preload.hasEnded = true;
      throw error;
    }
    if (this.preloads.get(key) !== preload) return { status: 'evicted' };
    const hasResponseEnded = data.state === 'expired' || data.state === 'failed';
    if (preload.hasEnded && !hasResponseEnded) return { status: 'evicted' };
    preload.hasEnded ||= hasResponseEnded;
    if (data.state === 'expired') return this.queuePreload(instance, hash, preload.request, preload.id);
    const preloadResponse = await this.preloadStatus(instance, hash, data);
    if (this.preloads.get(key) !== preload || (preload.hasEnded && !hasResponseEnded)) return { status: 'evicted' };
    return preloadResponse;
  }

  private static async deletePreload(instance: TorstInstance, key: string, preload: OwnedPreload): Promise<void> {
    try {
      await this.request(instance, preload.path, { method: 'DELETE' });
    } catch (error) {
      if (!(error instanceof TorstApiError) || error.status !== 404) throw error;
    }
    if (this.preloads.get(key) === preload) this.preloads.delete(key);
  }

  public static async cancelPreload(instance: TorstInstance, hash: string, preloadId?: string): Promise<void> {
    const key = this.cacheKey(instance, hash);
    const preload = this.preloads.get(key);
    if (!preload || (preloadId && preload.id !== preloadId)) return;
    if (preload.hasEnded) this.preloads.delete(key);
    else await this.deletePreload(instance, key, preload);
  }

  public static async getStreamUrl(instance: TorstInstance, hash: string, identifier: { fileId?: string, index?: number, path?: string }): Promise<string> {
    const { path, torrentId } = await this.fileResource(instance, hash, identifier);
    const token = await AuthManager.getPlaybackToken(instance, torrentId);
    return `${instance.url.replace(/\/+$/, '')}${path}/content${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  }

  public static async createFileViewing(instance: TorstInstance, hash: string, identifier: { fileId?: string, index?: number, path?: string }): Promise<FileViewing> {
    const { path } = await this.fileResource(instance, hash, identifier);
    return (await this.request<FileViewing>(instance, `${path}/viewings`, { method: 'POST' })).data;
  }

  public static async getFileViewing(instance: TorstInstance, viewing: FileViewing): Promise<FileViewing> {
    return (await this.request<FileViewing>(instance, viewing.links.self)).data;
  }

  public static async deleteFileViewing(instance: TorstInstance, viewing: FileViewing): Promise<void> {
    await this.request(instance, viewing.links.self, { method: 'DELETE' });
  }

  public static resetForTesting(): void {
    this.pages.clear();
    this.torrents.clear();
    this.preloads.clear();
    this.preloadStarts.clear();
  }
}
