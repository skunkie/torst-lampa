// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import { FileProgressSnapshot, TitleEstimateProgress, TorstApi, TorstApiError, TorstRequestCanceledError } from '../api/torst';
import { InstanceManager } from '../instances/instance-manager';
import { translate } from '../lang/translations';
import { ProgressUpdate, TitleProgress, Torrent, TorstInstance } from '../types/torst';
import { FileCheckpointQueue, FileSample, FileWatch } from './file-checkpoint-queue';
import { resolveFileInfo, selectVideoFiles } from './file-parser';
import { ResumeResolver, ResumeState } from './resume-resolver';
import { resolveTitleProgressKey, resolveTitleProgressLookup } from './title-progress';
import { QueuedTitle, TitleReport, TitleSaveQueue } from './title-save-queue';

interface TitleEstimateObservation {
  etag?: string
}

type SaveExternalProgress = (positionSeconds: number, durationSeconds: number, stillApplies?: () => boolean) => Promise<boolean>;

interface PendingProgress extends TitleReport {
  isEstimate: boolean,
  progress: ProgressUpdate,
  settle?: (finished: boolean) => void,
  stillApplies?: () => boolean,
  titleEstimate?: TitleEstimateObservation
}

interface ProgressBinding extends FileWatch {
  confirming?: FileSample,
  hasEstimatedCompletion: boolean,
  isSavingExact?: boolean,
  isSuspended?: boolean,
  pending?: PendingProgress,
  revision: number,
  savedProgress?: TitleEstimateProgress,
  saving?: Promise<void>,
  timelineHash: number | string,
  titleEstimate?: TitleEstimateObservation,
  titleKey?: string
}

interface PlaybackTimeline {
  handler?: (percent: number, time: number, duration: number) => void,
  hash: number | string
}

export class PlaybackProgress {
  private static readonly titles = new TitleSaveQueue(() => this.queuedReports());
  private static readonly files = new FileCheckpointQueue(this.titles, () => this.reportSaveFailure());
  private static readonly resume = new ResumeResolver(() => {
    Lampa.Noty?.show(translate('torst_progress_load_error', 'Could not load progress from Torst'));
  });
  private static activeSaves = new Set<ProgressBinding>();
  private static bindings = new Map<string, ProgressBinding>();
  private static hasReportedFailure = false;
  private static generation = 0;
  private static isApplyingServerTimeline = false;

  static {
    TorstApi.onTorrentPromoted((instance, hash, torrentId) => {
      this.files.promote(instance, hash, torrentId, [...this.bindings.values(), ...this.activeSaves]);
    });
  }

  public static onFileSaved(listener: (instance: TorstInstance, profileId: string) => void): () => void {
    return this.files.onFileSaved(listener);
  }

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

  public static async hydrate(instance: TorstInstance, torrent: Pick<Torrent, 'files' | 'hash'>, movie: LampaMovie = torrent as unknown as LampaMovie): Promise<void> {
    const profileId = instance.profileId;
    if (!profileId) return;
    const instanceUrl = instance.url;
    const generation = this.generation;
    const isCurrent = () => generation === this.generation && instance.profileId === profileId && instance.url === instanceUrl;
    const revisions = new Map([...this.bindings].map(([hash, binding]) => [hash, binding.revision]));
    await this.flush();
    if (!isCurrent()) return;
    const progress = await this.resume.readProgress(instance, profileId, torrent.hash, { isCurrent, titleLookup: resolveTitleProgressLookup(movie) });
    if (!progress || !isCurrent()) return;
    const files = selectVideoFiles(torrent.files);
    for (const file of files) {
      if (!file.fileId) continue;
      const fileInfo = resolveFileInfo(file, movie, torrent.hash, files);
      const hash = this.timelineHash(instance, file.fileId, fileInfo.hash);
      if (this.bindings.get(String(hash))?.revision !== revisions.get(String(hash))) continue;
      const titleKey = resolveTitleProgressKey(movie, fileInfo);
      if (progress.files || titleKey) this.applyTimeline(hash, this.resume.resolveProgress(progress.files ?? [], progress.titles ?? [], file.fileId, titleKey));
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
        // Some players reset the time to zero while reporting the final percentage.
        const position = percent >= 90 && time === 0 ? duration : time;
        if (this.bindings.get(hash) === binding) this.recordProgress(binding, position, duration);
      },
    };
  }

  private static recordProgress(binding: ProgressBinding, timeSeconds: number, durationSeconds: number, isEstimate = false, stillApplies?: () => boolean, settle?: PendingProgress['settle']): void {
    if (binding.isSuspended) { settle?.(true); return; }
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
      title: this.titles.capture(binding.instance, binding.profileId, binding.titleKey),
      titleEstimate: isEstimate ? binding.titleEstimate : undefined,
    };
    if (!binding.saving) this.startSaving(binding);
  }

  private static startSaving(binding: ProgressBinding): void {
    this.activeSaves.add(binding);
    binding.saving = this.save(binding).finally(() => {
      this.activeSaves.delete(binding);
      binding.saving = undefined;
      if (binding.pending && this.isCurrent(binding)) this.startSaving(binding);
      else {
        binding.pending?.settle?.(false);
        binding.pending = undefined;
      }
    });
  }

  private static isCurrent(binding: ProgressBinding): boolean {
    return InstanceManager.getInstances().some(instance => instance.id === binding.instance.id
      && instance.url === binding.instanceUrl && instance.profileId === binding.profileId);
  }

  private static reportSaveFailure(): void {
    if (this.hasReportedFailure) return;
    this.hasReportedFailure = true;
    Lampa.Noty?.show(translate('torst_progress_save_error', 'Could not save progress to Torst'));
  }

  private static async save(binding: ProgressBinding): Promise<void> {
    while (binding.pending && this.isCurrent(binding)) {
      const pending = binding.pending;
      pending.progress.viewed ||= binding.isViewed;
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
    if (canApply()) {
      binding.hasEstimatedCompletion ||= progress.position_seconds / progress.duration_seconds >= 0.9;
      this.applyTimeline(binding.timelineHash, saved);
    }
  }

  // Live reports and retained successors participate in the same title order.
  private static *queuedReports(): Iterable<TitleReport> {
    yield* this.files.queuedReports();
    for (const binding of this.activeSaves) {
      if (binding.confirming) yield binding.confirming;
      if (binding.pending) yield binding.pending;
    }
  }

  private static suspendIfStale(binding: ProgressBinding, error: unknown): boolean {
    if (!this.files.isStale(error)) return false;
    binding.isSuspended = true;
    binding.pending?.settle?.(true);
    binding.pending = undefined;
    if (this.isCurrent(binding)) Lampa.Noty?.show(translate('torst_progress_stale', 'Progress changed elsewhere. Saving stopped for this playback.'));
    return true;
  }

  private static async saveFileEstimate(binding: ProgressBinding, progress: ProgressUpdate, canApply: () => boolean): Promise<boolean> {
    try {
      const saved = await this.files.saveEstimate(binding, progress, canApply);
      if (!saved) return false;
      this.acceptEstimate(binding, progress, saved, canApply);
      return true;
    } catch (error) {
      if (this.suspendIfStale(binding, error)) {
        const latest = await TorstApi.readFileProgress(binding.instance, binding.profileId, binding.torrentHash, binding.fileId).catch(() => undefined);
        if (canApply() && latest) this.applyTimeline(binding.timelineHash, latest.progress ?? undefined);
        return true;
      }
      if (!(error instanceof TorstRequestCanceledError) && canApply()) this.reportSaveFailure();
      return false;
    }
  }

  private static async saveTitleEstimate(
    binding: ProgressBinding, title: QueuedTitle, observation: TitleEstimateObservation | undefined,
    progress: ProgressUpdate, canApply: () => boolean
  ): Promise<boolean> {
    const { fileId, instance, profileId, torrentHash } = binding;
    const titleKey = title.key;
    const ownsObservation = () => binding.titleEstimate === observation;
    if (!ownsObservation()) return false;
    const etag = observation?.etag;
    if (!etag) return true;
    const canWrite = () => ownsObservation() && canApply();
    try {
      const saved = await TorstApi.saveTitleEstimate(instance, profileId, titleKey, torrentHash, fileId, progress, etag, canWrite);
      if (!ownsObservation()) return false;
      this.titles.supersede(title);
      observation.etag = saved.etag;
      this.acceptEstimate(binding, progress, saved.progress, canWrite);
      return true;
    } catch (error) {
      if (error instanceof TorstApiError && error.status === 412 && canWrite()) {
        try {
          const titles = await TorstApi.getTitleProgress(instance, profileId, titleKey);
          if (!canWrite()) return false;
          const files = await this.resume.readFileProgressList(instance, profileId, torrentHash, true);
          if (!canWrite()) return false;
          observation.etag = undefined;
          binding.savedProgress = this.resume.resolveProgress(files ?? [], titles, fileId, titleKey);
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
    const { isEstimate, stillApplies } = pending;
    if (!this.isCurrent(binding)) return false;

    const { fileId, instance, profileId, torrentHash } = binding;
    if (isEstimate) {
      const { progress, title } = pending;
      const revision = binding.revision;
      const canApply = () => this.isCurrent(binding) && binding.revision === revision && (stillApplies?.() ?? true);
      if (!canApply() || (binding.titleKey && !title)) return false;
      return title
        ? this.titles.estimate(title, async () =>
          canApply() && this.saveTitleEstimate(binding, title, pending.titleEstimate, progress, canApply))
        : this.saveFileEstimate(binding, progress, canApply);
    }

    const canWrite = () => this.isCurrent(binding);
    let sample: FileSample = pending;
    if (binding.fileSnapshot && this.files.has(instance, profileId, torrentHash, fileId)) {
      // The checkpoint leaves the queue before the awaiting watch resumes. Keep
      // its successor visible to newer reports throughout that handoff.
      sample = { progress: { ...pending.progress }, title: pending.title };
      binding.confirming = sample;
      try {
        const confirmed = await this.files.confirmBeforeSave(binding, sample, canWrite);
        if (!canWrite()) return false;
        if (!confirmed) {
          binding.isSuspended = true;
          this.reportSaveFailure();
          return false;
        }
      } catch (error) {
        if (!this.suspendIfStale(binding, error) && canWrite()) this.reportSaveFailure();
        return false;
      } finally {
        binding.confirming = undefined;
      }
    }

    const { progress } = sample;
    let title: TitleProgress | undefined;
    if (sample.title) {
      try {
        title = await this.titles.save(instance, profileId, sample.title, binding.fileSnapshot ? torrentHash : undefined, fileId, progress, canWrite);
        binding.isViewed ||= title.viewed;
        binding.savedProgress = title;
      } catch {
        if (this.isCurrent(binding)) this.reportSaveFailure();
      }
    }

    if (this.isCurrent(binding) && binding.fileSnapshot && title?.torrent_id !== null) {
      try {
        const saved = await this.files.saveCheckpoint(binding, progress, canWrite);
        binding.savedProgress = saved;
      } catch (error) {
        if (this.suspendIfStale(binding, error)) return true;
        if (this.isCurrent(binding) && !(title && error instanceof TorstApiError && error.status === 404)) this.reportSaveFailure();
      }
    }
    return true;
  }

  private static async prepareWatch(
    instance: TorstInstance, profileId: string, torrentHash: string, fileId: string, titleKey: string | undefined,
    isCurrent: () => boolean, signal: AbortSignal
  ): Promise<boolean> {
    await this.waitForSaves(instance, profileId, torrentHash, fileId, titleKey, signal);
    if (signal.aborted || !isCurrent()) return false;
    return this.files.recover(instance, profileId, torrentHash, fileId, this.titles.scope(instance, profileId, titleKey),
      isCurrent, signal, this.activeSaves);
  }

  // Android may report any handed-over episode without a Lampa switch event. Only
  // snapshots obtained before handoff can distinguish untouched from cleared files.
  private static async readPlaylistSnapshots(
    instance: TorstInstance, profileId: string, torrentHash: string, playlist: LampaPlaylistItem[], movie: LampaMovie, initialFileId: string | undefined, isCurrent: () => boolean
  ): Promise<Map<string, FileProgressSnapshot>> {
    const snapshots = new Map<string, FileProgressSnapshot>();
    const others = playlist.filter(item => item.torstFileId && item.torstFileId !== initialFileId);
    if (!others.length || !Lampa.Platform?.is('android')) return snapshots;
    await TorstApi.withProgressRefreshDeadline(async signal => {
      const read = async () => {
        while (others.length && !signal.aborted && isCurrent()) {
          const item = others.shift()!;
          const fileId = item.torstFileId!;
          const titleKey = resolveTitleProgressKey(movie, resolveFileInfo(item, movie, torrentHash, playlist));
          await this.waitForSaves(instance, profileId, torrentHash, fileId, titleKey, signal);
          if (signal.aborted || !isCurrent()) return;
          if (this.files.has(instance, profileId, torrentHash, fileId)) continue;
          const snapshot = await TorstApi.readFileProgress(instance, profileId, torrentHash, fileId, signal).catch(() => undefined);
          if (snapshot && !signal.aborted) snapshots.set(fileId, snapshot);
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, others.length) }, read));
    }).catch(() => undefined);
    return snapshots;
  }

  public static async prepare(
    instance: TorstInstance, torrentHash: string, playlist: LampaPlaylistItem[], movie: LampaMovie,
    initialFileId = playlist[0]?.torstFileId
  ): Promise<void> {
    const generation = ++this.generation;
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
    let isSuspended = false;
    if (initialFileId && (this.files.busy || this.activeSaves.size || this.titles.busy)) {
      const recovered = await TorstApi.withProgressRefreshDeadline(signal =>
        this.prepareWatch(instance, profileId, torrentHash, initialFileId, initialTitle, isCurrent, signal)).catch(() => false);
      if (!isCurrent()) return;
      isSuspended = !recovered;
      if (isSuspended) this.reportSaveFailure();
    }
    let progress: ResumeState | undefined;
    try {
      progress = await this.resume.readProgress(instance, profileId, torrentHash, {
        fileId: initialFileId,
        includePlaylist: playlist.length > 1,
        isCurrent,
        titleKey: initialTitle,
        titleLookup: resolveTitleProgressLookup(movie),
      });
    } catch {
      if (isCurrent() && !this.hasReportedFailure) {
        this.hasReportedFailure = true;
        Lampa.Noty?.show(translate('torst_progress_load_error', 'Could not load progress from Torst'));
      }
    }
    if (!isCurrent()) return;
    const snapshots = await this.readPlaylistSnapshots(instance, profileId, torrentHash, playlist, movie, initialFileId, isCurrent);
    if (!isCurrent()) return;
    for (const item of playlist) {
      if (!item.torstFileId) continue;
      const fileInfo = resolveFileInfo(item, movie, torrentHash, playlist);
      const timelineHash = this.timelineHash(instance, item.torstFileId, fileInfo.hash);
      const titleKey = resolveTitleProgressKey(movie, fileInfo);
      const isInitial = item.torstFileId === initialFileId;
      const snapshot = isInitial ? progress?.snapshot : snapshots.get(item.torstFileId);
      const files = snapshot ? (snapshot.progress ? [snapshot.progress] : []) : progress?.files;
      const known = Boolean(files || (titleKey && progress?.titles));
      const saved = this.resume.resolveProgress(files ?? [], progress?.titles ?? [], item.torstFileId, titleKey);
      if (known) this.applyTimeline(timelineHash, saved);
      this.bindings.set(String(timelineHash), {
        fileId: item.torstFileId,
        fileSnapshot: snapshot,
        hasEstimatedCompletion: false,
        instance,
        instanceUrl,
        isSuspended: isInitial ? isSuspended || !known : !snapshot,
        isViewed: saved?.viewed || false,
        profileId,
        revision: 0,
        savedProgress: saved,
        timelineHash,
        titleEstimate: isInitial && progress?.estimateEtag ? { etag: progress.estimateEtag } : undefined,
        titleKey,
        torrentHash,
      });
    }
  }

  public static async refreshResume(playerTimeline: unknown, isPlaybackCurrent: () => boolean, isRecovery = false): Promise<boolean> {
    const timeline = playerTimeline as PlaybackTimeline | undefined;
    if (typeof timeline?.hash !== 'number' && typeof timeline?.hash !== 'string') return false;
    const hash = String(timeline.hash);
    const binding = this.bindings.get(hash);
    if (!binding || !isPlaybackCurrent() || !this.isCurrent(binding)) return false;
    const observation: TitleEstimateObservation = {};
    binding.titleEstimate = observation;
    const revision = binding.revision;
    const isCurrent = () => isPlaybackCurrent() && this.bindings.get(hash) === binding
      && binding.titleEstimate === observation && binding.revision === revision && this.isCurrent(binding);
    const { fileId, instance, profileId, titleKey, torrentHash } = binding;
    const refreshed = await TorstApi.withProgressRefreshDeadline(async signal => {
      const canRead = () => !signal.aborted && isCurrent();
      if (isRecovery) await this.waitForSaves(instance, profileId, torrentHash, fileId, titleKey, signal, true);
      else if (!await this.prepareWatch(instance, profileId, torrentHash, fileId, titleKey, canRead, signal)) return;
      if (!canRead()) return;
      return this.resume.readProgress(instance, profileId, torrentHash, {
        fileId, isCurrent: canRead, signal, titleKey, titleLookup: titleKey,
      });
    }).catch(() => undefined);
    if (!isCurrent()) return false;
    if (!refreshed) {
      if (!isRecovery) {
        binding.isSuspended = true;
        this.reportSaveFailure();
      }
      return false;
    }

    const saved = this.resume.resolveProgress(refreshed.files ?? [], refreshed.titles ?? [], fileId, titleKey);
    // An empty file can have been saved and cleared since the last snapshot.
    const hasChanged = binding.fileSnapshot?.revision !== refreshed.snapshot?.revision
      || (saved ? !this.resume.sameResume(binding.savedProgress, saved) : binding.savedProgress !== undefined);
    // Keep an observed recovery position when the server's resume point is the
    // same as before the interrupted playback.
    const shouldApply = !isRecovery || hasChanged;
    if (!isRecovery) binding.isSuspended = !refreshed.snapshot && !titleKey;
    if (!isRecovery || hasChanged) {
      binding.isViewed = saved?.viewed ?? false;
      binding.hasEstimatedCompletion = false;
    }
    binding.savedProgress = saved;
    binding.fileSnapshot = refreshed.snapshot;
    observation.etag = refreshed.estimateEtag;
    if (shouldApply) {
      this.applyTimeline(timeline.hash, saved, timeline);
    }
    return shouldApply;
  }

  private static async waitForSaves(
    instance: TorstInstance, profileId: string, torrentHash: string, fileId: string, titleKey: string | undefined, signal: AbortSignal, exactOnly = false
  ): Promise<void> {
    while (!signal.aborted) {
      const waits: Promise<void>[] = [];
      const title = this.titles.pending(this.titles.scope(instance, profileId, titleKey), exactOnly);
      if (title) waits.push(title);
      const retry = this.files.pending(instance, profileId, torrentHash, fileId);
      if (retry) waits.push(retry);
      for (const candidate of this.activeSaves) {
        if (candidate.instance.id !== instance.id || candidate.instanceUrl !== instance.url || candidate.profileId !== profileId) continue;
        if (exactOnly && !candidate.isSavingExact && candidate.pending?.isEstimate !== false) continue;
        if (candidate.torrentHash === torrentHash && candidate.fileId === fileId) {
          if (candidate.saving) waits.push(candidate.saving);
        }
      }
      if (!waits.length) return;
      await Promise.all(waits);
    }
  }

  public static async flush(): Promise<void> {
    while (this.activeSaves.size) await Promise.all([...this.activeSaves].map(binding => binding.saving));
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
    this.activeSaves.clear();
    this.titles.clear();
    this.files.clear();
    this.bindings.clear();
    this.hasReportedFailure = false;
  }
}
