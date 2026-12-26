// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import type { TorstApi } from '../../src/api/torst';
import type { FileProgress, TitleProgress, Torrent } from '../../src/types/torst';

export function createFileProgressSave(saved: FileProgress): typeof TorstApi.saveFileProgress {
  const revisions = new Map<string, string>();
  return async (_instance, _profile, _hash, fileId, progress, checkpoint) => {
    let revision = revisions.get(checkpoint.checkpointId);
    if (!revision) {
      revision = (revisions.size + 1).toString(16).padStart(32, '0');
      revisions.set(checkpoint.checkpointId, revision);
    }
    return { ...saved, ...progress, completion_ratio: progress.position_seconds / progress.duration_seconds, file_id: fileId, revision };
  };
}

export function createSavedTitleProgress(saved: FileProgress, ...args: Parameters<typeof TorstApi.saveTitleProgress>): TitleProgress {
  const [, , titleKey, hash, fileId, progress] = args;
  return {
    ...saved,
    ...progress,
    completion_ratio: progress.position_seconds / progress.duration_seconds,
    file_id: hash ? fileId : null,
    title_key: titleKey,
    torrent_id: hash ? 'trr_one' : null,
  };
}

export function createTorstTorrent(torrent: Omit<Partial<Torrent>, 'storage'> & { storage?: string }) {
  return {
    created_at: '2026-10-24T12:00:00Z',
    file_count: torrent.files?.length || 0,
    id: torrent.id || `trr_${torrent.hash}`,
    info_hashes: [{ algorithm: 'sha1', value: torrent.hash }],
    name: torrent.name,
    observed_state: 'downloading',
    poster: torrent.poster ? {} : null,
    retention: torrent.retention || 'persisted',
    size_bytes: torrent.total_size || 0,
    storage_mode: torrent.storage === 'file' ? 'disk' : 'memory',
    title: torrent.title || null,
  };
}
