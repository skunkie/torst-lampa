// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import { FileProgressSnapshot, TitleEstimateProgress, TorstApi, TorstApiError } from '../api/torst';
import { FileProgress, TitleProgress, TorstInstance } from '../types/torst';

interface ResumeRequest {
  fileId?: string,
  includePlaylist?: boolean,
  isCurrent: () => boolean,
  signal?: AbortSignal,
  titleKey?: string,
  titleLookup?: string
}

export interface ResumeState {
  estimateEtag?: string,
  files?: FileProgress[],
  snapshot?: FileProgressSnapshot,
  titles?: TitleProgress[]
}

export class ResumeResolver {
  constructor(private readonly onTitleReadFailure: () => void) {}

  public async readFileProgressList(
    instance: TorstInstance, profileId: string, torrentHash: string, allowMissing: boolean, signal?: AbortSignal
  ): Promise<FileProgress[] | undefined> {
    try {
      return await TorstApi.getTorrentProgress(instance, profileId, torrentHash, signal);
    } catch (error) {
      if (!(error instanceof TorstApiError) || error.status !== 404 || !allowMissing) throw error;
      return undefined;
    }
  }

  public async readProgress(
    instance: TorstInstance, profileId: string, torrentHash: string, request: ResumeRequest
  ): Promise<ResumeState | undefined> {
    const { fileId, includePlaylist, isCurrent, signal, titleKey, titleLookup } = request;
    // Observe the combined estimate precondition before either resume read.
    const etag = fileId && titleKey
      ? await TorstApi.readTitleEstimateEtag(instance, profileId, titleKey, torrentHash, fileId, signal).catch(() => undefined)
      : undefined;
    if (!isCurrent()) return;
    const snapshot = fileId ? await TorstApi.readFileProgress(instance, profileId, torrentHash, fileId, signal) : undefined;
    if (!isCurrent()) return undefined;
    let files: FileProgress[] | undefined;
    if (!fileId) files = await this.readFileProgressList(instance, profileId, torrentHash, Boolean(titleLookup), signal);
    else if (snapshot) {
      // A listing can hydrate neighboring episodes, but only the snapshot can supply the active resume point.
      files = snapshot.progress ? [snapshot.progress] : [];
      if (includePlaylist) {
        const others = await TorstApi.getTorrentProgress(instance, profileId, torrentHash, signal).catch(() => []);
        files.push(...others.filter(file => file.file_id !== fileId));
      }
    } else if (!titleLookup) throw new TorstApiError('Missing file progress snapshot', 404);
    if (!isCurrent()) return undefined;
    let titles: TitleProgress[] | undefined;
    if (titleLookup) {
      try {
        titles = await TorstApi.getTitleProgress(instance, profileId, titleLookup, signal);
      } catch (error) {
        // When the torrent’s progress list is unavailable, only the title can supply the viewed mark.
        if (files === undefined) throw error;
        if (isCurrent()) this.onTitleReadFailure();
      }
    }
    return isCurrent() ? { estimateEtag: titles ? etag : undefined, files, snapshot, titles } : undefined;
  }

  public resolveProgress(progress: FileProgress[], titles: TitleProgress[], fileId: string, titleKey?: string): FileProgress | TitleProgress | undefined {
    const fileProgress = progress.find(saved => saved.file_id === fileId);
    const titleProgress = titles.find(saved => saved.title_key === titleKey);
    if (!titleProgress || !fileProgress) return titleProgress ?? fileProgress;
    const delta = Date.parse(titleProgress.updated_at) - Date.parse(fileProgress.updated_at);
    if (delta !== 0) return delta > 0 ? titleProgress : fileProgress;
    // Date.parse rounds away the precision Torst uses to order saves within a millisecond.
    const fraction = (at: string) => (at.match(/\.(\d+)/)?.[1] ?? '').padEnd(9, '0');
    return fraction(titleProgress.updated_at) >= fraction(fileProgress.updated_at) ? titleProgress : fileProgress;
  }

  public sameResume(previous: TitleEstimateProgress | undefined, saved: TitleEstimateProgress): boolean {
    return previous?.updated_at === saved.updated_at && previous.duration_seconds === saved.duration_seconds
      && previous.position_seconds === saved.position_seconds && previous.viewed === saved.viewed;
  }
}
