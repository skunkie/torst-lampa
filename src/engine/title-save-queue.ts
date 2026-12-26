// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import { TorstApi, TorstRequestCanceledError } from '../api/torst';
import { ProgressUpdate, TorstInstance } from '../types/torst';

// Shared by the live report and its retained file successor. Superseding the
// title must leave the file sample and its checkpoint identity untouched.
export interface QueuedTitle {
  readonly key: string,
  readonly scope: string,
  readonly sequence: number
}

export interface TitleReport {
  title?: QueuedTitle
}

export class TitleSaveQueue {
  private sequence = 0;
  private readonly saves = new Map<string, { done: Promise<void>, isEstimate: boolean }>();

  constructor(private readonly queuedReports: () => Iterable<TitleReport>) {}

  public get busy(): boolean {
    return this.saves.size > 0;
  }

  public scope(instance: TorstInstance, profileId: string, key?: string): string | undefined {
    return key ? JSON.stringify([instance.id, instance.url, profileId, key]) : undefined;
  }

  // Assign order once, when the player reports a position. File retries and
  // handoffs keep that sequence even when their requests finish out of order.
  public capture(instance: TorstInstance, profileId: string, key?: string): QueuedTitle | undefined {
    const scope = this.scope(instance, profileId, key);
    return key && scope ? { key, scope, sequence: ++this.sequence } : undefined;
  }

  public supersede(title: QueuedTitle): void {
    for (const report of this.queuedReports()) {
      if (report.title?.scope === title.scope && report.title.sequence < title.sequence) report.title = undefined;
    }
  }

  public pending(scope: string | undefined, exactOnly: boolean): Promise<void> | undefined {
    if (!scope) return;
    const save = this.saves.get(scope);
    return exactOnly && save?.isEstimate ? undefined : save?.done;
  }

  public save(
    instance: TorstInstance, profileId: string, title: QueuedTitle, torrentHash: string | undefined,
    fileId: string, progress: ProgressUpdate, canWrite: () => boolean
  ) {
    this.supersede(title);
    return this.serialize(title, () => {
      if (!canWrite()) throw new TorstRequestCanceledError();
      return TorstApi.saveTitleProgress(instance, profileId, title.key, torrentHash, fileId, progress, canWrite);
    });
  }

  public estimate(title: QueuedTitle, send: () => Promise<boolean>): Promise<boolean> {
    return this.serialize(title, send, true);
  }

  public clear(): void {
    this.saves.clear();
  }

  // Only an actual title request must finish before another release reads the title.
  // A report queued behind a file checkpoint can still be superseded.
  private async serialize<T>(
    { scope }: QueuedTitle, send: () => Promise<T>, isEstimate = false
  ): Promise<T> {
    const earlier = this.saves.get(scope);
    const request = earlier ? earlier.done.then(send) : send();
    const save = { done: request.then(() => undefined, () => undefined), isEstimate };
    this.saves.set(scope, save);
    try {
      return await request;
    } finally {
      if (this.saves.get(scope) === save) this.saves.delete(scope);
    }
  }
}
