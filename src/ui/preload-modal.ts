// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import { AuthenticationError } from '../api/auth';
import { PreloadStartUnconfirmedError, TorstApi, TorstApiError } from '../api/torst';
import { translate } from '../lang/translations';
import { PreloadResponse, TorstInstance } from '../types/torst';
import { mountPreloadStats } from './preload-stats';

// Peer discovery can take longer than a transfer stall, so the opening wait gets
// a wider budget until the first bytes arrive.
const COLD_START_TIMEOUT_MS = 120000;
const STALL_TIMEOUT_MS = 30000;
const ETA_WINDOW_MS = 5000;
const MAX_ETA_SECONDS = 600;
const READY_PROGRESS_PERCENT = 95;

// A client error answers the same way on every retry, except for the statuses that ask the
// client to come back later.
function isClientRejection(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function isAuthenticationFailure(error: unknown): boolean {
  if (error instanceof AuthenticationError) {
    return error.status === undefined || isClientRejection(error.status);
  }
  return error instanceof TorstApiError && (error.status === 401 || error.status === 403);
}

function shouldStopRetrying(error: unknown): boolean {
  return error instanceof PreloadStartUnconfirmedError || isAuthenticationFailure(error)
    || (error instanceof TorstApiError && isClientRejection(error.status));
}

export class PreloadModal {
  public static calculateProgress(
    { completed_bytes: completedBytes, target_bytes: targetBytes }: { completed_bytes: number, target_bytes: number }
  ): number {
    let progress = 0;
    if (targetBytes > 0) {
      progress = (completedBytes * 100) / targetBytes;
    }

    if (isNaN(progress) || progress < 0) {
      return 0;
    }
    return Math.min(100, progress);
  }

  public static async waitUntilReady(
    instance: TorstInstance,
    torrentHash: string,
    fileIdentifier: { index?: number, path?: string },
    mediaMetadata?: LampaMovie,
    playbackFraction?: number,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (signal?.aborted) return false;
    const loadingMedia = mediaMetadata
      ? {
        background: mediaMetadata.background || mediaMetadata.img || '',
        card: mediaMetadata.card || mediaMetadata.movie,
        first_title: mediaMetadata.first_title || mediaMetadata.name || mediaMetadata.title,
        img: mediaMetadata.img || mediaMetadata.poster_path,
        movie: mediaMetadata.movie || mediaMetadata.card,
        title: mediaMetadata.title || mediaMetadata.first_title || 'Torst',
      }
      : {
        title: 'Torst',
      };

    return new Promise<boolean>(resolve => {
      let isStopped = false;
      let lastCompletedBytes = 0;
      let lastProgress = 0;
      let lastProgressAtMs = Date.now();
      let lastPeerCount = 0;
      let hasTransferStarted = false;
      let pollingTimeout: ReturnType<typeof setTimeout> | null = null;
      let pendingStart: Promise<unknown> | null = null;
      let preloadId: string | undefined;
      const etaSamples: Array<{ atMs: number, completedBytes: number }> = [];

      const cleanup = () => {
        signal?.removeEventListener('abort', handleCancel);
        if (pollingTimeout) {
          clearTimeout(pollingTimeout);
          pollingTimeout = null;
        }
        if (typeof Lampa !== 'undefined' && Lampa.Loading) {
          Lampa.Loading.stop();
        }
      };

      const cancelPreload = () => {
        if (preloadId) TorstApi.cancelPreload(instance, torrentHash, preloadId).catch(() => {});
      };

      const handleCancel = () => {
        if (isStopped) return;
        isStopped = true;
        cleanup();
        // A successful start supplies the resource ID needed for cancellation, even if the
        // user stopped waiting while the request was in flight.
        if (pendingStart) {
          pendingStart.then(cancelPreload, () => {});
        } else {
          cancelPreload();
        }
        resolve(false);
      };

      signal?.addEventListener('abort', handleCancel, { once: true });

      let renderStats: ReturnType<typeof mountPreloadStats>;
      if (typeof Lampa !== 'undefined' && Lampa.Loading) {
        Lampa.Loading.start(handleCancel, '', {
          media: loadingMedia,
        });
        renderStats = mountPreloadStats();
      }

      // Returns true once the preload has settled, either ready or given up by the instance.
      const processPreloadResponse = (preloadResponse: PreloadResponse): boolean => {
        if (preloadResponse.preloadId && preloadResponse.preloadId !== preloadId) {
          preloadId = preloadResponse.preloadId;
          etaSamples.length = 0;
        }
        if (preloadResponse.status === 'idle') return false;
        // Terminal states take precedence over the readiness threshold.
        if (preloadResponse.status === 'failed' || preloadResponse.status === 'evicted') {
          isStopped = true;
          cleanup();
          if (typeof Lampa !== 'undefined' && Lampa.Noty) {
            Lampa.Noty.show(preloadResponse.status === 'failed'
              ? translate(
                'torst_noty_preload_failed',
                'Preload failed: not enough memory or the torrent stopped receiving data'
              )
              : translate('torst_noty_preload_evicted', 'Preload was stopped to free memory'));
          }
          resolve(false);
          return true;
        }

        const progress = PreloadModal.calculateProgress(preloadResponse);

        if (preloadResponse.status === 'ready' || progress >= READY_PROGRESS_PERCENT) {
          isStopped = true;
          cleanup();
          resolve(true);
          return true;
        }

        const nowMs = Date.now();
        const { completed_bytes: completedBytes, target_bytes: targetBytes, torrent_statistics: statistics } = preloadResponse;
        if (completedBytes > lastCompletedBytes || progress > lastProgress) {
          lastCompletedBytes = completedBytes;
          lastProgress = progress;
          lastProgressAtMs = nowMs;
          hasTransferStarted = true;
        }

        const activePeers = statistics.peer_count;

        // Peers still arriving is the only sign of life a torrent has before its first bytes,
        // so it counts as forward movement during the opening wait.
        if (!hasTransferStarted && activePeers > lastPeerCount) {
          lastProgressAtMs = nowMs;
        }
        lastPeerCount = Math.max(lastPeerCount, activePeers);

        // The torrent rate can include other transfers. Use this preload's own byte movement.
        const latestSample = etaSamples[etaSamples.length - 1];
        if (latestSample && (completedBytes < latestSample.completedBytes || nowMs < latestSample.atMs)) {
          etaSamples.length = 0;
        }
        // Keep the sample at or just before the window boundary to include quiet polls.
        while (etaSamples.length > 1 && etaSamples[1].atMs <= nowMs - ETA_WINDOW_MS) {
          etaSamples.shift();
        }
        let etaSeconds = null;
        const baseline = etaSamples[0];
        if (baseline && nowMs - baseline.atMs >= ETA_WINDOW_MS && completedBytes > baseline.completedBytes) {
          const remainingBytes = targetBytes * READY_PROGRESS_PERCENT / 100 - completedBytes;
          const elapsedSeconds = (nowMs - baseline.atMs) / 1000;
          const seconds = remainingBytes * elapsedSeconds / (completedBytes - baseline.completedBytes);
          if (seconds > 0 && seconds <= MAX_ETA_SECONDS) etaSeconds = seconds;
        }
        etaSamples.push({ atMs: nowMs, completedBytes });

        if (typeof Lampa !== 'undefined' && Lampa.Loading) {
          Lampa.Loading.setProgress(progress);
          renderStats?.({
            completedBytes,
            downloadRateBytesPerSecond: statistics.download_rate_bytes_per_second,
            etaSeconds,
            peerCount: activePeers,
            progressPercent: progress,
            targetBytes,
          });
        }

        return false;
      };

      // A status rejection can leave a known preload behind; an unconfirmed start has no
      // resource ID to cancel.
      const stopOnFinalError = (error: unknown, { shouldCancelPreload }: { shouldCancelPreload: boolean }): boolean => {
        if (!shouldStopRetrying(error)) return false;
        isStopped = true;
        cleanup();
        if (shouldCancelPreload) cancelPreload();
        if (typeof Lampa !== 'undefined' && Lampa.Noty) {
          Lampa.Noty.show(isAuthenticationFailure(error)
            ? translate(
              'torst_noty_preload_unauthorized',
              `Torst rejected the credentials for ${instance.name}. Check them in Settings.`,
              { name: instance.name }
            )
            : error instanceof PreloadStartUnconfirmedError
              ? translate('torst_noty_preload_start_unknown', 'Could not confirm preload start. Try again.')
              : translate('torst_noty_preload_rejected', 'Torst refused to preload this file'));
        }
        resolve(false);
        return true;
      };

      const next = (action: () => void) => {
        if (isStopped) return;

        const idleTimeoutMs = hasTransferStarted ? STALL_TIMEOUT_MS : COLD_START_TIMEOUT_MS;
        if (Date.now() - lastProgressAtMs > idleTimeoutMs) {
          if (typeof Lampa !== 'undefined' && Lampa.Noty) {
            Lampa.Noty.show(translate('torst_noty_preload_timeout', 'Preload stopped: no data is arriving'));
          }
          handleCancel();
          return;
        }

        pollingTimeout = setTimeout(action, 1000);
      };

      const update = async () => {
        if (isStopped) return;

        try {
          const preloadResponse = await TorstApi.getPreload(instance, torrentHash, preloadId);
          if (isStopped) return;

          const isSettled = processPreloadResponse(preloadResponse);
          if (!isSettled) {
            next(update);
          }
        } catch (error) {
          if (isStopped || stopOnFinalError(error, { shouldCancelPreload: true })) return;
          next(update);
        }
      };

      const start = () => {
        const startRequest = TorstApi.startPreload(instance, torrentHash, {
          file_index: fileIdentifier.index,
          file_path: fileIdentifier.path,
          playbackFraction,
        });
        pendingStart = startRequest;
        startRequest.then(initialPreloadResponse => {
          pendingStart = null;
          preloadId = initialPreloadResponse.preloadId;
          if (isStopped) return;
          lastProgressAtMs = Date.now();
          const isSettled = processPreloadResponse(initialPreloadResponse);
          if (isSettled) return;
          next(update);
        }).catch(error => {
          pendingStart = null;
          if (isStopped || stopOnFinalError(error, { shouldCancelPreload: false })) return;
          next(start);
        });
      };

      start();
    });
  }
}
