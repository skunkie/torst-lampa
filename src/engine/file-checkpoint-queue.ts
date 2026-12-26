// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import { isNetworkError } from '../api/http-client';
import { FileCheckpoint, FileProgressSnapshot, TorstApi, TorstApiError, TorstRequestCanceledError } from '../api/torst';
import { FileProgress, ProgressUpdate, TorstInstance } from '../types/torst';
import { generateUuid } from '../utils/uuid';
import { TitleReport, TitleSaveQueue } from './title-save-queue';

const OTHER_RELEASE_RETRY_MS = 500;

export interface FileWatch {
  fileId: string,
  fileSnapshot?: FileProgressSnapshot,
  instance: TorstInstance,
  instanceUrl: string,
  isViewed: boolean,
  profileId: string,
  torrentHash: string
}

export interface FileSample extends TitleReport {
  progress: ProgressUpdate
}

interface PendingCheckpoint extends FileSample {
  checkpoint: FileCheckpoint,
  fileId: string,
  hasUnconfirmedAttempt: boolean,
  inFlight?: Promise<void>,
  isEstimate: boolean,
  next?: FileSample,
  registrationKey: string,
  torrentHash: string
}

export class FileCheckpointQueue {
  // Retain the checkpoint and latest queued report without credentials or playback callbacks.
  private readonly checkpoints = new Map<string, PendingCheckpoint>();
  private readonly fileSaveListeners = new Set<(instance: TorstInstance, profileId: string) => void>();

  constructor(private readonly titles: TitleSaveQueue, private readonly onTitleFailure: () => void) {}

  public get busy(): boolean {
    return this.checkpoints.size > 0;
  }

  public clear(): void {
    this.checkpoints.clear();
    this.fileSaveListeners.clear();
  }

  public has(instance: TorstInstance, profileId: string, hash: string, fileId: string): boolean {
    return this.checkpoints.has(this.checkpointKey(instance, profileId, hash, fileId));
  }

  public pending(instance: TorstInstance, profileId: string, hash: string, fileId: string): Promise<void> | undefined {
    return this.checkpoints.get(this.checkpointKey(instance, profileId, hash, fileId))?.inFlight;
  }

  public *queuedReports(): Iterable<TitleReport> {
    for (const entry of this.checkpoints.values()) yield entry.next ?? entry;
  }

  // A successful local promotion preserves file revisions across all profiles.
  // Discovering another persisted registration with this hash does not prove promotion.
  public promote(instance: TorstInstance, hash: string, torrentId: string, watches: Iterable<FileWatch>): void {
    const key = this.registrationKey(instance.id, instance.url, hash);
    const promote = (target: FileCheckpoint | FileProgressSnapshot) => {
      if (!target.temporary) return;
      target.temporary = false;
      target.torrentId = torrentId;
    };
    for (const entry of this.checkpoints.values()) {
      if (entry.registrationKey === key) promote(entry.checkpoint);
    }
    for (const binding of watches) {
      if (binding.fileSnapshot && this.registrationKey(binding.instance.id, binding.instanceUrl, binding.torrentHash) === key) {
        promote(binding.fileSnapshot);
      }
    }
  }

  private registrationKey(instanceId: string, url: string, hash: string): string {
    return JSON.stringify([instanceId, url, hash.toLowerCase()]);
  }

  public onFileSaved(listener: (instance: TorstInstance, profileId: string) => void): () => void {
    this.fileSaveListeners.add(listener);
    return () => this.fileSaveListeners.delete(listener);
  }

  private checkpointKey(instance: TorstInstance, profileId: string, torrentHash: string, fileId: string): string {
    return JSON.stringify([instance.id, instance.url, profileId, torrentHash, fileId]);
  }

  private async dispatchCheckpoint(
    instance: TorstInstance, profileId: string, torrentHash: string, fileId: string, entry: PendingCheckpoint, canWrite: () => boolean, recoverySignal?: AbortSignal
  ) {
    const key = this.checkpointKey(instance, profileId, torrentHash, fileId);
    const { checkpoint, progress } = entry;
    const send = () => TorstApi.saveFileProgress(instance, profileId, torrentHash, fileId, progress, { ...checkpoint, canWrite, signal: recoverySignal });
    try {
      const saved = await send().catch(error => {
        if (isNetworkError(error) || (error instanceof TorstApiError && (error.status >= 500 || error.status === 408))) {
          // Canceling a retry cannot establish whether the preceding PUT committed.
          entry.hasUnconfirmedAttempt = true;
          if (canWrite()) return send();
        }
        throw error;
      });
      if (recoverySignal?.aborted || this.checkpoints.get(key) !== entry) throw new TorstRequestCanceledError();
      // During recovery there is no live watch holding the successor. Publish it
      // before notifying listeners so a newer title can still supersede it.
      if (recoverySignal && entry.next) {
        const { progress, title } = entry.next;
        progress.viewed ||= !entry.isEstimate && saved.viewed;
        this.checkpoints.set(key, {
          ...entry,
          checkpoint: { ...checkpoint, checkpointId: generateUuid().replace(/-/g, ''), expectedRevision: saved.revision },
          hasUnconfirmedAttempt: false,
          isEstimate: false,
          next: undefined,
          progress,
          title,
        });
      } else this.checkpoints.delete(key);
      for (const listener of this.fileSaveListeners) listener(instance, profileId);
      return saved;
    } catch (error) {
      if (this.isStale(error) && this.checkpoints.get(key) === entry) this.checkpoints.delete(key);
      throw error;
    }
  }

  private async confirmCheckpoint(binding: FileWatch, previous: PendingCheckpoint, canWrite: () => boolean) {
    const { fileId, fileSnapshot, instance, profileId, torrentHash } = binding;
    if (!fileSnapshot) throw new TorstApiError('Missing file progress snapshot', 404);
    const confirmed = await this.dispatchCheckpoint(instance, profileId, torrentHash, fileId, previous, canWrite);
    binding.fileSnapshot = { ...fileSnapshot, progress: confirmed, revision: confirmed.revision };
    if (!previous.isEstimate) binding.isViewed ||= confirmed.viewed;
    return confirmed;
  }

  public async saveCheckpoint(binding: FileWatch, progress: ProgressUpdate, canWrite: () => boolean, isEstimate = false): Promise<FileProgress> {
    const { fileId, fileSnapshot, instance, profileId, torrentHash } = binding;
    if (!fileSnapshot) throw new TorstApiError('Missing file progress snapshot', 404);
    const key = this.checkpointKey(instance, profileId, torrentHash, fileId);
    const checkpoint: FileCheckpoint = {
      checkpointId: generateUuid().replace(/-/g, ''),
      expectedRevision: fileSnapshot.revision,
      temporary: fileSnapshot.temporary,
      torrentId: fileSnapshot.torrentId,
    };
    const entry: PendingCheckpoint = {
      checkpoint,
      fileId,
      hasUnconfirmedAttempt: false,
      isEstimate,
      progress,
      registrationKey: this.registrationKey(instance.id, binding.instanceUrl, torrentHash),
      torrentHash,
    };
    this.checkpoints.set(key, entry);
    try {
      return await this.confirmCheckpoint(binding, entry, canWrite);
    } catch (error) {
      if (error instanceof TorstRequestCanceledError && !entry.hasUnconfirmedAttempt && this.checkpoints.get(key) === entry) {
        this.checkpoints.delete(key);
      }
      throw error;
    }
  }

  public isStale(error: unknown): boolean {
    return error instanceof TorstApiError && error.status === 409
      && error.problemType === 'tag:skunkie.github.io,2026:torrplay/problems/stale-progress-save';
  }

  public async saveEstimate(binding: FileWatch, progress: ProgressUpdate, canApply: () => boolean): Promise<FileProgress | undefined> {
    const { fileId, instance, profileId, torrentHash } = binding;
    const previous = this.checkpoints.get(this.checkpointKey(instance, profileId, torrentHash, fileId));
    if (previous) {
      const confirmed = await this.confirmCheckpoint(binding, previous, canApply);
      if (!canApply()) return;
      if (previous.isEstimate && previous.progress.position_seconds === progress.position_seconds
        && previous.progress.duration_seconds === progress.duration_seconds && previous.progress.viewed === progress.viewed) {
        return confirmed;
      }
      progress.viewed ||= binding.isViewed || confirmed.viewed;
    }
    return this.saveCheckpoint(binding, progress, canApply, true);
  }

  // Share the same callback-free sample with the live watch until it submits the title.
  public async confirmBeforeSave(binding: FileWatch, queued: FileSample, canWrite: () => boolean): Promise<boolean> {
    const { fileId, instance, profileId, torrentHash } = binding;
    const key = this.checkpointKey(instance, profileId, torrentHash, fileId);
    const outstanding = this.checkpoints.get(key);
    if (!outstanding || !binding.fileSnapshot) return true;
    outstanding.next = queued;
    try {
      await this.confirmCheckpoint(binding, outstanding, canWrite);
      queued.progress.viewed ||= binding.isViewed;
    } catch (error) {
      if (!(error instanceof TorstApiError) || error.status !== 404 || !canWrite()) throw error;
      const removed = await TorstApi.checkpointRemoval(instance, profileId, { ...outstanding.checkpoint, canWrite });
      if (!removed || !canWrite()) throw error;
      this.checkpoints.delete(key);
      binding.fileSnapshot = undefined;
      if (removed === 'profile' || !queued.title) return false;
    }
    return true;
  }

  private async recoverCheckpoints(
    instance: TorstInstance, profileId: string, torrentHash: string, fileId: string, isCurrent: () => boolean, signal: AbortSignal,
    titleOnly: boolean
  ): Promise<boolean> {
    const key = this.checkpointKey(instance, profileId, torrentHash, fileId);
    const canWrite = () => !signal.aborted && isCurrent();
    let entry = this.checkpoints.get(key);
    while (entry && canWrite()) {
      if (entry.title) {
        try {
          await this.titles.save(instance, profileId, entry.title, torrentHash, fileId, entry.progress, canWrite);
        } catch {
          // As during live playback, a title failure must not prevent file progress.
          if (!canWrite()) return false;
          this.onTitleFailure();
        }
        // A dispatched title can commit after navigation. Retire it even if the
        // initiating watch no longer owns the remaining file recovery.
        entry.title = undefined;
        if (!canWrite()) return false;
        if (titleOnly) {
          // Keep the original file serialized without spending the new release's refresh budget.
          const successor = entry;
          successor.inFlight = this.dispatchCheckpoint(instance, profileId, torrentHash, fileId, successor, canWrite, signal)
            .then(() => undefined, () => undefined)
            .finally(() => { successor.inFlight = undefined; });
          return true;
        }
      }
      try {
        const predecessor = entry;
        const dispatch = (requestSignal: AbortSignal) => this.dispatchCheckpoint(instance, profileId, torrentHash, fileId,
          predecessor, () => canWrite() && !requestSignal.aborted, requestSignal);
        // An optional retry for another release must leave time for this file's snapshot.
        if (titleOnly) await TorstApi.withProgressRefreshDeadline(dispatch, OTHER_RELEASE_RETRY_MS);
        else await dispatch(signal);
        if (!entry.next) return true;
      } catch (error) {
        if (this.isStale(error)) return true;
        // Only the original file needs a removal check. A profile or torrent lookup
        // here could exhaust another release's remaining refresh time.
        if (titleOnly) return false;
        if (!(error instanceof TorstApiError) || error.status !== 404 || !canWrite()) return false;
        const removed = await TorstApi.checkpointRemoval(instance, profileId, { ...entry.checkpoint, canWrite, signal });
        if (!removed || !canWrite() || this.checkpoints.get(key) !== entry) return false;
        if (removed === 'torrent' && entry.next?.title) {
          await this.titles.save(instance, profileId, entry.next.title, undefined, fileId, entry.next.progress, canWrite);
        }
        if (this.checkpoints.get(key) === entry) this.checkpoints.delete(key);
        return true;
      }
      entry = this.checkpoints.get(key);
    }
    return !entry;
  }

  // A different release has its own file revision but shares the same title position.
  // Try to recover a queued title, but only require recovery of the selected file.
  // A file-only retry stays with its original registration, which may have expired.
  public async recover(
    instance: TorstInstance, profileId: string, torrentHash: string, fileId: string, titleScope: string | undefined,
    isCurrent: () => boolean, signal: AbortSignal, activeSaves: ReadonlySet<FileWatch>
  ): Promise<boolean> {
    const key = this.checkpointKey(instance, profileId, torrentHash, fileId);
    for (const [pendingKey, pending] of [...this.checkpoints]) {
      if (pendingKey !== key && (!titleScope || (pending.next ?? pending).title?.scope !== titleScope)) continue;
      if (pendingKey !== key && [...activeSaves].some(active =>
        this.checkpointKey(active.instance, active.profileId, active.torrentHash, active.fileId) === pendingKey)) continue;
      const recovered = await this.recoverCheckpoints(instance, profileId, pending.torrentHash, pending.fileId, isCurrent, signal, pendingKey !== key);
      if (!recovered && pendingKey === key) return false;
      if (signal.aborted || !isCurrent()) return false;
    }
    return true;
  }
}
