// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import { generateUuid } from '../utils/uuid';

const OTHER_SERVER = 'torrent_server_other';
const SERVER_BACKUP = 'torst_other_server_backup';

interface ServerBackup {
  id: string,
  previous: string,
  url: string
}

interface PlayerLaunch {
  backup: ServerBackup,
  item: LampaPlayerItem,
  started: boolean
}

let launch: PlayerLaunch | undefined;

// Lampa queues failed writes in IndexedDB and later removes the local key,
// even if another tab has since edited it. Commit both keys synchronously
// before asking Lampa to cache an already stored address.
function store(key: string, value: string): boolean {
  try {
    window.localStorage.setItem(key, value);
    return window.localStorage.getItem(key) === value;
  } catch {
    return false;
  }
}

function writeServer(url: string): boolean {
  if (!store(OTHER_SERVER, url)) return false;
  Lampa.Storage.set(OTHER_SERVER, url, true);
  return Lampa.Storage.value(OTHER_SERVER) === url;
}

function readBackup(): ServerBackup | undefined {
  try {
    const raw = window.localStorage.getItem(SERVER_BACKUP);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (typeof saved?.id === 'string' && typeof saved.previous === 'string' && typeof saved.url === 'string') return saved;
  } catch {
    // Leave unreadable data alone.
    return undefined;
  }
}

// Lampa has no cache invalidation API. A silent write of the current shared
// value refreshes this tab after another tab edits or restores the setting.
function refreshServerCache(): void {
  const current = Lampa.Storage.value(OTHER_SERVER);
  if (Lampa.Storage.get<string>(OTHER_SERVER, '') !== current) {
    writeServer(current);
  }
}

function restore(backup: ServerBackup): void {
  if (readBackup()?.id !== backup.id) {
    refreshServerCache();
    return;
  }
  if (Lampa.Storage.value(OTHER_SERVER) === backup.url) {
    // Keep the backup for startup recovery if the previous address no longer fits.
    if (!writeServer(backup.previous)) return;
  } else {
    refreshServerCache();
  }
  if (readBackup()?.id === backup.id) window.localStorage.removeItem(SERVER_BACKUP);
}

export function releasePlayerServer(): void {
  if (!launch) return;
  const { backup } = launch;
  launch = undefined;
  restore(backup);
}

export function usePlayerServer(item: LampaPlayerItem, url: string): void {
  if (!url || !item.torrent_hash || typeof item.url !== 'string' || !item.url.startsWith(url + '/') || !Lampa.Storage?.value) return;
  const current = Lampa.Storage.value(OTHER_SERVER);
  const saved = readBackup();
  // An overlapping launch inherits the user's address, even on the same instance.
  const previous = saved?.url === current ? saved.previous : current;
  if (previous === url && current === url && Lampa.Storage.get<string>(OTHER_SERVER, '') === url) return;
  const backup = { id: generateUuid(), previous, url };
  if (!store(SERVER_BACKUP, JSON.stringify(backup))) return;
  if (!writeServer(url)) {
    // A failed switch must not discard another tab's recovery record.
    if (readBackup()?.id === backup.id && Lampa.Storage.value(OTHER_SERVER) !== url) {
      if (saved) store(SERVER_BACKUP, JSON.stringify(saved));
      else window.localStorage.removeItem(SERVER_BACKUP);
    }
    return;
  }
  launch = { backup, item, started: false };
}

export function initPlayerServer(): void {
  // Recover the previous address if Lampa exited before player teardown.
  const interrupted = readBackup();
  if (interrupted) restore(interrupted);

  if (typeof window !== 'undefined') {
    window.addEventListener?.('storage', event => {
      if (!launch && event.key === SERVER_BACKUP && !event.newValue) refreshServerCache();
    });
  }

  const listener = Lampa.Player.listener;
  listener?.follow('destroy', releasePlayerServer);
  listener?.follow('external', (item: LampaPlayerItem) => {
    if (launch?.item === item) releasePlayerServer();
  });
  listener?.follow('start', (item: LampaPlayerItem) => {
    if (launch && launch.item === item) launch.started = true;
  });
  Lampa.Modal?.listener?.follow('close', ({ active }) => {
    const pending = launch;
    if (!pending || pending.started || !active?.title) return;
    if (active.title !== Lampa.Lang?.translate('inner_player_torrent_disclaimer_title')
      && active.title !== Lampa.Lang?.translate('inner_player_disclaimer_title')) return;

    // Confirm closes the warning and starts playback synchronously. Back and
    // Change player only close it, without sending a player teardown event.
    void Promise.resolve().then(() => {
      if (launch === pending && !pending.started) releasePlayerServer();
    });
  });
}
