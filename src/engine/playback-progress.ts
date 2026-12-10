// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import { FileProgressSnapshot, TitleEstimateProgress, TorstApi, TorstApiError, TorstRequestCanceledError } from '../api/torst';
import { InstanceManager } from '../instances/instance-manager';
import { translate } from '../lang/translations';
import { FileProgress, ProgressUpdate, TitleProgress, Torrent, TorstInstance } from '../types/torst';
import { resolveFileInfo, selectVideoFiles } from './file-parser';
import { resolveTitleProgressKey, resolveTitleProgressLookup } from './title-progress';

interface TitleEstimateObservation {
  etag?: string
}

type SaveExternalProgress = (positionSeconds: number, durationSeconds: number, stillApplies?: () => boolean) => Promise<boolean>;

interface PendingProgress {
  isEstimate: boolean,
  progress: ProgressUpdate,
  settle?: (finished: boolean) => void,
  stillApplies?: () => boolean,
  titleEstimate?: TitleEstimateObservation
}

interface ProgressBinding {
  fileBaseline?: string,
  fileId: string,
  hasEstimatedCompletion: boolean,
  instance: TorstInstance,
  instanceUrl: string,
  isSavingExact?: boolean,
  isServerStateKnown: boolean,
  isViewed: boolean,
  movie: LampaMovie,
  pending?: PendingProgress,
  profileId: string,
  revision: number,
  savedProgress?: TitleEstimateProgress,
  saving?: Promise<void>,
  timelineHash: number | string,
  titleEstimate?: TitleEstimateObservation,
  titleKey?: string,
  torrentHash: string,
  unseenResumeSeconds?: number
}

interface PlaybackTimeline {
  handler?: (percent: number, time: number, duration: number) => void,
  hash: number | string
}

export class PlaybackProgress {
  private static bindings = new Map<string, ProgressBinding>();
  private static hasReportedFailure = false;
  private static generation = 0;
  private static isApplyingServerTimeline = false;

  public static timelineHash(instance: TorstInstance | undefined, fileId: string | undefined, localHash: number | string): number | string {
    if (!instance?.profileId) return localHash;
    return Lampa.Utils.hash(JSON.stringify(['torst', instance.id, instance.url, instance.profileId, fileId || String(localHash)]));
  }

  private static applyTimeline(hash: number | string, saved?: TitleEstimateProgress, playerTimeline?: PlaybackTimeline): void {
    const timeline = Lampa.Timeline?.view(hash);
    if (!timeline && !playerTimeline) return;
    const position = {
      duration: saved?.duration_seconds || 0,
      hash,
      percent: saved?.viewed ? 100 : (saved?.completion_ratio || 0) * 100,
      time: saved?.position_seconds || 0,
      updated: saved ? Date.parse(saved.updated_at) || 0 : 0,
    };
    if (playerTimeline) Object.assign(playerTimeline, position);
    if (!timeline) return;
    Object.assign(timeline, position);
    this.isApplyingServerTimeline = true;
    try {
      Lampa.Timeline.update?.({ ...timeline, received: true });
    } finally {
      this.isApplyingServerTimeline = false;
    }
  }

  private static async readFileProgressList(
    instance: TorstInstance, profileId: string, torrentHash: string, allowMissing: boolean, signal?: AbortSignal
  ): Promise<FileProgress[] | undefined> {
    try {
      return await TorstApi.getTorrentProgress(instance, profileId, torrentHash, signal);
    } catch (error) {
      if (!(error instanceof TorstApiError) || error.status !== 404 || !allowMissing) throw error;
      return undefined;
    }
  }

  private static async readProgress(
    instance: TorstInstance, profileId: string, torrentHash: string, titleLookup: string | undefined, isCurrent: () => boolean, signal?: AbortSignal
  ): Promise<{ files?: FileProgress[], titles?: TitleProgress[] } | undefined> {
    const files = await this.readFileProgressList(instance, profileId, torrentHash, Boolean(titleLookup), signal);
    if (!isCurrent()) return undefined;
    let titles: TitleProgress[] | undefined;
    if (titleLookup) {
      try {
        titles = await TorstApi.getTitleProgress(instance, profileId, titleLookup, signal);
      } catch (error) {
        // When the torrent’s progress list is unavailable, only the title can supply the viewed mark.
        if (files === undefined) throw error;
        if (isCurrent()) Lampa.Noty?.show(translate('torst_progress_load_error', 'Could not load progress from Torst'));
      }
    }
    return isCurrent() ? { files, titles } : undefined;
  }

  private static resolveProgress(progress: FileProgress[], titles: TitleProgress[], fileId: string, titleKey?: string): FileProgress | TitleProgress | undefined {
    const fileProgress = progress.find(saved => saved.file_id === fileId);
    const titleProgress = titles.find(saved => saved.title_key === titleKey);
    if (!titleProgress || !fileProgress) return titleProgress ?? fileProgress;
    const delta = Date.parse(titleProgress.updated_at) - Date.parse(fileProgress.updated_at);
    if (delta !== 0) return delta > 0 ? titleProgress : fileProgress;
    // Date.parse rounds away the precision Torst uses to order saves within a millisecond.
    const fraction = (at: string) => (at.match(/\.(\d+)/)?.[1] ?? '').padEnd(9, '0');
    return fraction(titleProgress.updated_at) >= fraction(fileProgress.updated_at) ? titleProgress : fileProgress;
  }

  private static sameResume(previous: TitleEstimateProgress | undefined, saved: TitleEstimateProgress): boolean {
    return previous?.updated_at === saved.updated_at && previous.duration_seconds === saved.duration_seconds
      && previous.position_seconds === saved.position_seconds && previous.viewed === saved.viewed;
  }

  public static async hydrate(instance: TorstInstance, torrent: Pick<Torrent, 'files' | 'hash'>, movie: LampaMovie = torrent as unknown as LampaMovie): Promise<void> {
    const profileId = instance.profileId;
    if (!profileId) return;
    const instanceUrl = instance.url;
    const generation = this.generation;
    const isCurrent = () => generation === this.generation && instance.profileId === profileId && instance.url === instanceUrl;
    const revisions = new Map([...this.bindings].map(([hash, binding]) => [hash, binding.revision]));
    await this.flush();
    if (!isCurrent()) return;
    const progress = await this.readProgress(instance, profileId, torrent.hash, resolveTitleProgressLookup(movie), isCurrent);
    if (!progress || !isCurrent()) return;
    const files = selectVideoFiles(torrent.files);
    for (const file of files) {
      if (!file.fileId) continue;
      const fileInfo = resolveFileInfo(file, movie, torrent.hash, files);
      const hash = this.timelineHash(instance, file.fileId, fileInfo.hash);
      if (this.bindings.get(String(hash))?.revision !== revisions.get(String(hash))) continue;
      const titleKey = resolveTitleProgressKey(movie, fileInfo);
      if (progress.files || titleKey) this.applyTimeline(hash, this.resolveProgress(progress.files ?? [], progress.titles ?? [], file.fileId, titleKey));
    }
  }

  public static trackTimeline<T extends PlaybackTimeline>(timeline: T): T {
    const hash = String(timeline.hash);
    const binding = this.bindings.get(hash);
    const handler = timeline.handler;
    if (!binding || !handler) return timeline;
    return {
      ...timeline,
      handler: (percent: number, time: number, duration: number) => {
        handler(percent, time, duration);
        if (this.bindings.get(hash) === binding) this.recordProgress(binding, time, duration);
      },
    };
  }

  private static recordProgress(binding: ProgressBinding, timeSeconds: number, durationSeconds: number, isEstimate = false, stillApplies?: () => boolean, settle?: PendingProgress['settle']): void {
    if (!this.isCurrent(binding)) { settle?.(false); return; }
    const duration = Number(durationSeconds);
    const position = Number(timeSeconds);
    if (!Number.isFinite(duration) || duration <= 0 || duration > 1000000 || !Number.isFinite(position) || position < 0) {
      settle?.(true);
      return;
    }
    binding.revision++;
    if (!isEstimate) {
      binding.hasEstimatedCompletion = false;
      binding.isViewed ||= position / duration >= 0.9;
    }
    binding.pending?.settle?.(false);
    binding.pending = {
      isEstimate,
      progress: {
        duration_seconds: duration,
        position_seconds: Math.min(position, duration),
        viewed: binding.isViewed || binding.hasEstimatedCompletion || position / duration >= 0.9,
      },
      settle,
      stillApplies,
      titleEstimate: isEstimate ? binding.titleEstimate : undefined,
    };
    if (!binding.saving) this.startSaving(binding);
  }

  private static startSaving(binding: ProgressBinding): void {
    binding.saving = this.save(binding).finally(() => {
      binding.saving = undefined;
      if (binding.pending && binding.isServerStateKnown && this.isCurrent(binding)) this.startSaving(binding);
      else if (binding.pending?.settle) {
        binding.pending.settle(false);
        binding.pending = undefined;
      }
    });
  }

  private static isCurrent(binding: ProgressBinding): boolean {
    return InstanceManager.getInstances().some(instance => instance.id === binding.instance.id
      && instance.url === binding.instanceUrl && instance.profileId === binding.profileId);
  }

  // A write replaces the server's viewed mark, so it must not be sent before that mark is known.
  private static async loadServerState(binding: ProgressBinding): Promise<boolean> {
    const progress = await this.readProgress(binding.instance, binding.profileId, binding.torrentHash, binding.titleKey ? resolveTitleProgressLookup(binding.movie) : undefined, () => this.isCurrent(binding));
    if (!progress || !this.isCurrent(binding)) return false;
    for (const candidate of this.bindings.values()) {
      if (candidate.isServerStateKnown || candidate.instance !== binding.instance || candidate.profileId !== binding.profileId
        || candidate.torrentHash !== binding.torrentHash || (!progress.files && !candidate.titleKey)) continue;
      const saved = this.resolveProgress(progress.files ?? [], progress.titles ?? [], candidate.fileId, candidate.titleKey);
      candidate.isViewed ||= saved?.viewed || false;
      candidate.savedProgress = saved;
      // Playback started without this resume point, so the viewer never had the chance to use it.
      if (saved && !saved.viewed && saved.position_seconds > 0) candidate.unseenResumeSeconds = saved.position_seconds;
      candidate.isServerStateKnown = true;
    }
    return binding.isServerStateKnown;
  }

  private static reportSaveFailure(): void {
    if (this.hasReportedFailure) return;
    this.hasReportedFailure = true;
    Lampa.Noty?.show(translate('torst_progress_save_error', 'Could not save progress to Torst'));
  }

  private static async save(binding: ProgressBinding): Promise<void> {
    while (binding.pending && this.isCurrent(binding)) {
      if (!binding.isServerStateKnown) {
        const isKnown = await this.loadServerState(binding).catch(() => false);
        if (!isKnown) {
          // Player reports stay queued. Viewing estimates can retry from the retained viewing.
          if (this.isCurrent(binding)) this.reportSaveFailure();
          return;
        }
        if (binding.pending) {
          binding.pending.progress.viewed ||= binding.isViewed || binding.hasEstimatedCompletion;
        }
        continue;
      }
      const pending = binding.pending;
      binding.pending = undefined;
      let finished = false;
      binding.isSavingExact = !pending.isEstimate;
      try {
        finished = await this.saveSample(binding, pending);
      } finally {
        binding.isSavingExact = false;
        pending.settle?.(finished);
      }
    }
  }

  private static acceptEstimate(binding: ProgressBinding, progress: ProgressUpdate, saved: TitleEstimateProgress, canApply: () => boolean): void {
    binding.savedProgress = saved;
    binding.unseenResumeSeconds = undefined;
    if (canApply()) {
      binding.hasEstimatedCompletion ||= progress.position_seconds / progress.duration_seconds >= 0.9;
      this.applyTimeline(binding.timelineHash, saved);
    }
  }

  private static async saveFileEstimate(binding: ProgressBinding, progress: ProgressUpdate, canApply: () => boolean): Promise<boolean> {
    const request = [binding.instance, binding.profileId, binding.torrentHash, binding.fileId] as const;
    let snapshot: FileProgressSnapshot | undefined;
    try {
      snapshot = await TorstApi.readFileProgress(...request);
    } catch {
      if (canApply()) this.reportSaveFailure();
      return false;
    }
    if (!canApply()) return false;
    if (!snapshot) return true;

    const file = snapshot.progress;
    // A changed record might be an exact report even when it matches a failed estimate.
    if (file?.updated_at !== binding.fileBaseline) {
      this.applyTimeline(binding.timelineHash, file);
      binding.hasEstimatedCompletion = false;
      return true;
    }

    progress.viewed ||= binding.hasEstimatedCompletion || Boolean(file?.viewed);
    try {
      const saved = await TorstApi.saveFileProgress(...request, progress, { ...snapshot, canWrite: canApply });
      binding.fileBaseline = saved.updated_at;
      this.acceptEstimate(binding, progress, saved, canApply);
      return true;
    } catch (error) {
      if (error instanceof TorstRequestCanceledError) return false;
      if (error instanceof TorstApiError && error.status === 404) return true;
      if (error instanceof TorstApiError && error.status === 412) {
        if (!canApply()) return false;
        try {
          const latest = await TorstApi.readFileProgress(...request);
          if (!canApply()) return false;
          if (latest) this.applyTimeline(binding.timelineHash, latest.progress);
          binding.hasEstimatedCompletion = false;
          return true;
        } catch {
          if (canApply()) this.reportSaveFailure();
          return false;
        }
      }
      if (canApply()) this.reportSaveFailure();
      return false;
    }
  }

  private static async saveTitleEstimate(
    binding: ProgressBinding, titleKey: string, observation: TitleEstimateObservation | undefined,
    progress: ProgressUpdate, canApply: () => boolean
  ): Promise<boolean> {
    const { fileId, instance, profileId, torrentHash } = binding;
    const ownsObservation = () => binding.titleEstimate === observation;
    if (!ownsObservation()) return false;
    const etag = observation?.etag;
    if (!etag) return true;
    const canWrite = () => ownsObservation() && canApply();
    try {
      const saved = await TorstApi.saveTitleEstimate(instance, profileId, titleKey, torrentHash, fileId, progress, etag, canWrite);
      if (!ownsObservation()) return false;
      observation.etag = saved.etag;
      this.acceptEstimate(binding, progress, saved.progress, canWrite);
      return true;
    } catch (error) {
      if (error instanceof TorstApiError && error.status === 412 && canWrite()) {
        try {
          const titles = await TorstApi.getTitleProgress(instance, profileId, titleKey);
          if (!canWrite()) return false;
          const files = await this.readFileProgressList(instance, profileId, torrentHash, true);
          if (!canWrite()) return false;
          observation.etag = undefined;
          binding.savedProgress = this.resolveProgress(files ?? [], titles, fileId, titleKey);
          binding.isViewed = binding.savedProgress?.viewed ?? false;
          this.applyTimeline(binding.timelineHash, binding.savedProgress);
          binding.hasEstimatedCompletion = false;
          return true;
        } catch {}
      }
      if (!(error instanceof TorstRequestCanceledError) && canWrite()) this.reportSaveFailure();
      return false;
    }
  }

  private static async saveSample(binding: ProgressBinding, pending: PendingProgress): Promise<boolean> {
    const { isEstimate, progress, stillApplies } = pending;
    if (binding.unseenResumeSeconds !== undefined
      && !progress.viewed && progress.position_seconds < binding.unseenResumeSeconds) return true;
    if (!this.isCurrent(binding)) return false;

    const { fileId, instance, profileId, titleKey, torrentHash } = binding;
    if (isEstimate) {
      const revision = binding.revision;
      const canApply = () => this.isCurrent(binding) && binding.revision === revision && (stillApplies?.() ?? true);
      if (!canApply()) return false;
      return titleKey
        ? this.saveTitleEstimate(binding, titleKey, pending.titleEstimate, progress, canApply)
        : this.saveFileEstimate(binding, progress, canApply);
    }

    let title: TitleProgress | undefined;
    if (titleKey) {
      try {
        title = await TorstApi.saveTitleProgress(instance, profileId, titleKey, torrentHash, fileId, progress);
        binding.unseenResumeSeconds = undefined;
        binding.isViewed ||= title.viewed;
        binding.savedProgress = title;
      } catch {
        if (this.isCurrent(binding)) this.reportSaveFailure();
      }
    }

    if (this.isCurrent(binding) && title?.torrent_id !== null) {
      try {
        const saved = await TorstApi.saveFileProgress(instance, profileId, torrentHash, fileId, progress);
        binding.fileBaseline = saved.updated_at;
        binding.unseenResumeSeconds = undefined;
        binding.isViewed ||= saved.viewed;
        binding.savedProgress = saved;
      } catch (error) {
        if (this.isCurrent(binding) && !(title && error instanceof TorstApiError && error.status === 404)) this.reportSaveFailure();
      }
    }
    return true;
  }

  public static async prepare(
    instance: TorstInstance, torrentHash: string, playlist: LampaPlaylistItem[], movie: LampaMovie,
    initialFileId = playlist[0]?.torstFileId
  ): Promise<void> {
    const generation = ++this.generation;
    await this.flush();
    if (generation !== this.generation) return;
    this.bindings.clear();
    this.hasReportedFailure = false;
    const profileId = instance.profileId;
    if (!profileId) return;
    const instanceUrl = instance.url;
    const isCurrent = () => generation === this.generation && instance.profileId === profileId && instance.url === instanceUrl;
    for (const item of playlist) {
      if (item.torstFileId) this.applyTimeline(this.timelineHash(instance, item.torstFileId, resolveFileInfo(item, movie, torrentHash, playlist).hash));
    }
    const initialItem = playlist.find(item => item.torstFileId === initialFileId);
    const initialTitle = initialItem && resolveTitleProgressKey(movie, resolveFileInfo(initialItem, movie, torrentHash, playlist));
    // Observe the revisions before reading the resume state. A later progress
    // write may invalidate the tag, but it must never be hidden behind a newer tag.
    const estimateEtag = initialFileId && initialTitle
      ? await TorstApi.readTitleEstimateEtag(instance, profileId, initialTitle, torrentHash, initialFileId).catch(() => undefined)
      : undefined;
    if (!isCurrent()) return;
    let progress: Awaited<ReturnType<typeof this.readProgress>>;
    try {
      progress = await this.readProgress(instance, profileId, torrentHash, resolveTitleProgressLookup(movie), isCurrent);
    } catch {
      if (isCurrent()) {
        // The same outage would otherwise be reported again by the first deferred write.
        this.hasReportedFailure = true;
        Lampa.Noty?.show(translate('torst_progress_load_error', 'Could not load progress from Torst'));
      }
    }
    if (!isCurrent()) return;
    for (const item of playlist) {
      if (!item.torstFileId) continue;
      const fileInfo = resolveFileInfo(item, movie, torrentHash, playlist);
      const timelineHash = this.timelineHash(instance, item.torstFileId, fileInfo.hash);
      const titleKey = resolveTitleProgressKey(movie, fileInfo);
      const known = progress && (progress.files || titleKey);
      const saved = progress && known ? this.resolveProgress(progress.files ?? [], progress.titles ?? [], item.torstFileId, titleKey) : undefined;
      if (known) this.applyTimeline(timelineHash, saved);
      this.bindings.set(String(timelineHash), {
        fileBaseline: progress?.files?.find(entry => entry.file_id === item.torstFileId)?.updated_at,
        fileId: item.torstFileId,
        hasEstimatedCompletion: false,
        instance,
        instanceUrl,
        isServerStateKnown: Boolean(known),
        isViewed: saved?.viewed || false,
        movie,
        profileId,
        revision: 0,
        savedProgress: saved,
        timelineHash,
        titleEstimate: estimateEtag && progress?.titles && item.torstFileId === initialFileId ? { etag: estimateEtag } : undefined,
        titleKey,
        torrentHash,
      });
    }
  }

  public static async prepareTitleEstimate(playerTimeline: unknown, isPlaybackCurrent: () => boolean, isRecovery = false): Promise<boolean> {
    const timeline = playerTimeline as PlaybackTimeline | undefined;
    if (typeof timeline?.hash !== 'number' && typeof timeline?.hash !== 'string') return false;
    const hash = String(timeline.hash);
    const binding = this.bindings.get(hash);
    if (!binding?.titleKey || !isPlaybackCurrent() || !this.isCurrent(binding)) return false;
    const observation: TitleEstimateObservation = {};
    binding.titleEstimate = observation;
    const revision = binding.revision;
    const isCurrent = () => isPlaybackCurrent() && this.bindings.get(hash) === binding
      && binding.titleEstimate === observation && binding.revision === revision && this.isCurrent(binding);
    const { fileId, instance, profileId, titleKey, torrentHash } = binding;
    const refreshed = await TorstApi.withProgressRefreshDeadline(async signal => {
      const canRead = () => !signal.aborted && isCurrent();
      const exactSaves = [...this.bindings.values()].filter(candidate => candidate.instance === instance
        && candidate.profileId === profileId && candidate.titleKey === titleKey
        && (candidate.isSavingExact || candidate.pending?.isEstimate === false));
      if (exactSaves.length) await Promise.all(exactSaves.map(candidate => candidate.saving));
      if (!canRead()) return;
      const etag = await TorstApi.readTitleEstimateEtag(instance, profileId, titleKey, torrentHash, fileId, signal);
      if (!canRead()) return;
      const progress = await this.readProgress(instance, profileId, torrentHash, titleKey, canRead, signal);
      if (progress?.titles && canRead()) return { etag, files: progress.files ?? [], titles: progress.titles };
    }).catch(() => undefined);
    if (!refreshed || !isCurrent()) return false;

    const saved = this.resolveProgress(refreshed.files, refreshed.titles, fileId, titleKey);
    const hasChanged = saved ? !this.sameResume(binding.savedProgress, saved) : binding.savedProgress !== undefined;
    // Keep an observed recovery position when the server's resume point is the
    // same as before the interrupted playback.
    const shouldApply = !isRecovery || hasChanged;
    binding.isServerStateKnown = true;
    if (!isRecovery || hasChanged) {
      binding.isViewed = saved?.viewed ?? false;
      binding.hasEstimatedCompletion = false;
    }
    binding.savedProgress = saved;
    observation.etag = refreshed.etag;
    if (shouldApply) {
      binding.unseenResumeSeconds = undefined;
      this.applyTimeline(timeline.hash, saved, timeline);
    }
    return shouldApply;
  }

  public static async flush(): Promise<void> {
    let pending = [...this.bindings.values()].map(binding => binding.saving).filter((saving): saving is Promise<void> => saving !== undefined);
    while (pending.length) {
      await Promise.all(pending);
      pending = [...this.bindings.values()].map(binding => binding.saving).filter((saving): saving is Promise<void> => saving !== undefined);
    }
  }

  public static isApplyingServerProgress(): boolean {
    return this.isApplyingServerTimeline;
  }

  public static savePlayerProgress(timelineHash: number | string, positionSeconds: number, durationSeconds: number): void {
    const binding = this.bindings.get(String(timelineHash));
    if (binding) this.recordProgress(binding, positionSeconds, durationSeconds);
  }

  public static captureExternalSave(hash: number | string): SaveExternalProgress {
    const key = String(hash);
    const binding = this.bindings.get(key);
    const observation = binding?.titleEstimate;
    const hadEtagAtLaunch = Boolean(observation?.etag);
    return (positionSeconds, durationSeconds, stillApplies) => {
      if (!binding) return Promise.resolve(true);
      if (this.bindings.get(key) !== binding || binding.titleEstimate !== observation) return Promise.resolve(false);
      if (binding.titleKey && (!hadEtagAtLaunch || !observation?.etag)) return Promise.resolve(true);
      return new Promise(resolve => this.recordProgress(binding, positionSeconds, durationSeconds, true, stillApplies, resolve));
    };
  }

  public static resetForTesting(): void {
    this.generation++;
    this.bindings.clear();
    this.hasReportedFailure = false;
  }
}
