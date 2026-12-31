// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import { initPlayerServer, releasePlayerServer, usePlayerServer } from './player-server';

let playlistServer = '';
let torstPlaylist: LampaPlayerItem[] = [];
let isInitialized = false;
let launchRevision = 0;
let switchingItem: LampaPlayerItem | undefined;
let restoreSelectDispatch: (() => void) | undefined;
let switchLoaders = new Map<LampaPlayerItem, PlaylistLoader>();
let refreshProgress: ((item: LampaPlayerItem, isCurrent: () => boolean) => Promise<boolean>) | undefined;

type PlaylistLoader = (launch?: () => void) => void;

export function rememberPlayerPlaylist(
  playlist: LampaPlayerItem[], instanceUrl: string, loaders = new Map<LampaPlayerItem, PlaylistLoader>(), refresh?: typeof refreshProgress
): void {
  // Match the URL serialization used for every stream, including explicit default ports.
  playlistServer = new URL(instanceUrl).href.replace(/\/+$/, '');
  torstPlaylist = playlist;
  switchLoaders = loaders;
  refreshProgress = refresh;
  launchRevision++;
}

export function createPlaylistLoader(item: LampaPlayerItem, load: (isCurrent: () => boolean) => Promise<boolean>): PlaylistLoader {
  return launch => {
    const revision = ++launchRevision;
    const isCurrent = () => launchRevision === revision;
    void load(isCurrent).then(ready => {
      if (!ready || !isCurrent() || !launch) return;
      switchingItem = item;
      try {
        launch();
      } finally {
        switchingItem = undefined;
      }
    });
  };
}

export function initPlayerPlaylist(): void {
  if (isInitialized || typeof Lampa === 'undefined' || !Lampa.Player?.listener) return;
  isInitialized = true;
  initPlayerServer();

  const selection = Lampa.PlayerPlaylist?.listener;
  if (selection) {
    const send = selection.send;
    // Let Lampa run its normal lazy selection path for resolved Torst URLs too.
    // The native select listener checks the URL synchronously inside send().
    const sendWithLoader: typeof send = function (this: typeof selection, name, event) {
      const item = event?.item as LampaPlayerItem | undefined;
      const loader = name === 'select' && item && switchLoaders.get(item);
      if (!loader || !item || typeof item.url !== 'string') return send.call(this, name, event);
      const url = item.url;
      item.url = loader;
      try {
        return send.call(this, name, event);
      } finally {
        if (item.url === loader) item.url = url;
      }
    };
    selection.send = sendWithLoader;
    restoreSelectDispatch = () => { if (selection.send === sendWithLoader) selection.send = send; };
  }

  Lampa.Player.listener.follow('create', (event: { abort?: () => void, data?: unknown }) => {
    const revision = ++launchRevision;
    const item = event?.data as LampaPlayerItem | undefined;
    releasePlayerServer();
    if (!item || !torstPlaylist.includes(item)) return;

    // Lampa has now torn down the outgoing player and queued its final report.
    if (event.abort && item === switchingItem && switchLoaders.has(item) && refreshProgress) {
      event.abort();
      const isCurrent = () => launchRevision === revision;
      void refreshProgress(item, isCurrent).then(ready => {
        if (ready && isCurrent()) Lampa.Player.play(item);
      });
      return;
    }

    usePlayerServer(item, playlistServer);
  });
}

export function resetPlayerPlaylistForTesting(): void {
  playlistServer = '';
  releasePlayerServer();
  torstPlaylist = [];
  isInitialized = false;
  launchRevision++;
  switchingItem = undefined;
  restoreSelectDispatch?.();
  restoreSelectDispatch = undefined;
  switchLoaders.clear();
  refreshProgress = undefined;
}
