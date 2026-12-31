// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { initPlayerPlaylist, rememberPlayerPlaylist, resetPlayerPlaylistForTesting } from '../src/engine/player-playlist';
import { captureGlobals } from './support/globals';

describe('player torrent server', () => {
  const restoreGlobals = captureGlobals('Lampa', 'window');
  const key = 'torrent_server_other';
  const backupKey = 'torst_other_server_backup';
  const original = 'https://custom.test';
  const first = 'http://first.test:8642';
  const second = 'https://second.test/torst';
  const item = { torrent_hash: 'abc', url: first + '/api/v1/torrents/a/files/b/content?token=secret' };
  const storage = new Map<string, string>();
  const tabStorage = () => {
    const cache = new Map<string, unknown>();
    return {
      get: (name: string, fallback: unknown) => {
        if (!cache.has(name)) cache.set(name, storage.get(name) ?? fallback);
        return cache.get(name);
      },
      set: (name: string, value: unknown) => {
        cache.set(name, value);
        storage.set(name, typeof value === 'string' ? value : JSON.stringify(value));
      },
      value: (name: string) => storage.get(name) ?? '',
    };
  };
  const closeModal = (title: string) => listeners.get('modal:close')!({ active: { title } });
  const android = 'inner_player_torrent_disclaimer_title';
  const apple = 'inner_player_disclaimer_title';
  const listeners = new Map<string, (event: unknown) => void>();
  const create = (data: LampaPlayerItem) => listeners.get('create')!({ data });
  const destroy = () => listeners.get('destroy')!({});

  beforeEach(() => {
    storage.clear();
    storage.set(key, original);
    listeners.clear();
    (globalThis as any).window = {
      addEventListener: (name: string, listener: any) => listeners.set(name, listener),
      localStorage: {
        getItem: (name: string) => storage.get(name) ?? null,
        removeItem: (name: string) => storage.delete(name),
        setItem: (name: string, value: string) => storage.set(name, value),
      },
    };
    (globalThis as any).Lampa = {
      Lang: { translate: (name: string) => name },
      Modal: { listener: { follow: (name: string, listener: any) => listeners.set('modal:' + name, listener) } },
      Player: { listener: { follow: (name: string, listener: any) => listeners.set(name, listener) } },
      Storage: tabStorage(),
    };
    initPlayerPlaylist();
  });

  afterEach(() => {
    resetPlayerPlaylistForTesting();
    restoreGlobals();
  });

  it('uses only the base URL across episode switches and restores an empty setting', () => {
    storage.delete(key);
    const next = { ...item, url: first + '/api/v1/torrents/a/files/c/content' };
    rememberPlayerPlaylist([item, next], first + '/');
    create(item);
    assert.equal(storage.get(key), first);
    assert.ok(!JSON.stringify([...storage]).includes('secret'));
    destroy();
    create(next);
    assert.equal(storage.get(key), first);
    destroy();
    assert.equal(storage.get(key), '');
  });

  for (const base of ['https://host.test:443/torst', 'http://host.test:80', 'https://host.test:9443/torst']) {
    it(`matches serialized viewing and recovery addresses for ${base} without saving the stream query`, () => {
      const viewing = new URL(base + '/api/v1/torrents/a/files/b/content?token=secret');
      const recovered = { ...item, url: viewing.href };
      viewing.searchParams.set('viewing_id', 'vwg_1');
      const withViewing = { ...item, url: viewing.toString() };
      const playlist = [withViewing, recovered];
      rememberPlayerPlaylist(playlist, base + '/');
      for (const entry of playlist) {
        create(entry);
        const server = Lampa.Storage.get<string>(key);
        assert.equal(server, entry.url.split('/api/v1/')[0]);
        assert.ok(!JSON.stringify([...storage]).includes('secret'));
        destroy();
        assert.equal(storage.get(key), original);
      }
    });
  }

  it('switches instances without losing the original setting or accepting a stale external event', () => {
    const other = { ...item, url: second + '/api/v1/torrents/a/files/b/content' };
    rememberPlayerPlaylist([item], first);
    create(item);
    rememberPlayerPlaylist([other], second);
    create(other);
    listeners.get('external')!(item);
    assert.equal(storage.get(key), second);
    listeners.get('external')!(other);
    assert.equal(storage.get(key), original);
  });

  it('releases the address before unrelated playback and respects manual changes', () => {
    rememberPlayerPlaylist([item], first);
    create(item);
    create({ ...item });
    assert.equal(storage.get(key), original);
    create(item);
    Lampa.Storage.set(key, second);
    destroy();
    assert.equal(storage.get(key), second);
  });

  for (const warning of [android, apple]) {
    it(`restores the address when Back or Change player closes ${warning} without starting playback`, async () => {
      rememberPlayerPlaylist([item], first);
      create(item);
      closeModal(warning);
      await Promise.resolve();
      assert.equal(storage.get(key), original);
      assert.equal(storage.has(backupKey), false);
    });

    it(`keeps the address through confirmation of ${warning} and subsequent playback`, async () => {
      rememberPlayerPlaylist([item], first);
      create(item);
      closeModal(warning);
      assert.equal(storage.get(key), first);
      listeners.get('start')!(item);
      await Promise.resolve();
      assert.equal(storage.get(key), first);
      destroy();
      assert.equal(storage.get(key), original);
    });
  }

  it('ignores unrelated modals and late cancellation from a superseded launch of the same item', async () => {
    rememberPlayerPlaylist([item], first);
    create(item);
    closeModal('File list');
    await Promise.resolve();
    assert.equal(storage.get(key), first);
    closeModal(android);
    create(item);
    await Promise.resolve();
    assert.equal(storage.get(key), first);
  });

  it('preserves another tab’s edit despite a stale cache at teardown and the next launch', () => {
    const other = tabStorage();
    rememberPlayerPlaylist([item], first);
    create(item);
    other.set(key, second);
    assert.equal(Lampa.Storage.get(key), first);
    destroy();
    assert.equal(storage.get(key), second);
    assert.equal(Lampa.Storage.get(key), second);
    assert.equal(storage.has(backupKey), false);
    other.set(key, original);
    create(item);
    assert.equal(storage.get(key), first);
    destroy();
    assert.equal(storage.get(key), original);
  });

  it('leaves another launch’s backup intact even when both tabs stream from the same address', () => {
    rememberPlayerPlaylist([item], first);
    create(item);
    const other = tabStorage();
    const saved = { id: 'other', previous: original, url: first };
    other.set(backupKey, saved);
    other.set(key, first);
    destroy();
    assert.equal(storage.get(key), first);
    assert.deepEqual(JSON.parse(storage.get(backupKey)!), saved);
    other.set(key, original);
    storage.delete(backupKey);
    listeners.get('storage')!({ key: backupKey, newValue: null });
    assert.equal(Lampa.Storage.get(key), original);
  });

  it('refreshes the local address if another tab already restored the setting during playback', () => {
    rememberPlayerPlaylist([item], first);
    create(item);
    const other = tabStorage();
    other.set(key, original);
    storage.delete(backupKey);
    listeners.get('storage')!({ key: backupKey, newValue: null });
    assert.equal(Lampa.Storage.get(key), first);
    destroy();
    assert.equal(Lampa.Storage.get(key), original);
  });

  it('skips the override if the backup cannot be read back', () => {
    window.localStorage.setItem = () => {};
    rememberPlayerPlaylist([item], first);
    create(item);
    assert.equal(storage.get(key), original);
    listeners.get('external')!(item);
    assert.equal(storage.get(key), original);
  });

  it('never queues a failed backup that could undo a later manual choice', async () => {
    const { set } = Lampa.Storage;
    const quota = new Error('QuotaExceededError');
    window.localStorage.setItem = () => { throw quota; };
    // Lampa can publish a rejected write from its reserve after playback.
    Lampa.Storage.set = (name, data, silent) => {
      if (name !== backupKey) return set(name, data, silent);
      void Promise.resolve().then(() => set(name, data, silent));
    };
    rememberPlayerPlaylist([item], first);
    create(item);
    assert.equal(storage.get(key), original);
    destroy();
    await Promise.resolve();
    Lampa.Storage.set(key, first);
    resetPlayerPlaylistForTesting();
    initPlayerPlaylist();
    assert.equal(storage.get(key), first);
    assert.equal(storage.has(backupKey), false);
  });

  for (const failure of ['quota', 'silent']) {
    it(`retains the original address across restart after a ${failure} restoration failure`, () => {
      const previous = 'https://previous.test/a/longer/address';
      storage.set(key, previous);
      rememberPlayerPlaylist([item], first);
      create(item);
      assert.equal(storage.get(key), first);
      const { setItem } = window.localStorage;
      window.localStorage.setItem = (name, value) => {
        if (name !== key) return setItem(name, value);
        if (failure === 'quota') throw new Error('QuotaExceededError');
      };
      destroy();
      window.localStorage.setItem = setItem;
      assert.equal(storage.get(key), first);
      assert.equal(JSON.parse(storage.get(backupKey)!).previous, previous);
      resetPlayerPlaylistForTesting();
      (globalThis as any).Lampa.Storage = tabStorage();
      initPlayerPlaylist();
      assert.equal(storage.get(key), previous);
      assert.equal(storage.has(backupKey), false);
    });
  }

  for (const phase of ['override', 'restore']) {
    it(`does not queue a failed ${phase} that could delete another tab’s edit`, async () => {
      const other = tabStorage();
      const { setItem } = window.localStorage;
      const { set } = Lampa.Storage;
      const rejected = phase === 'override' ? first : original;
      window.localStorage.setItem = (name, value) => {
        if (name === key && value === rejected) throw new Error('QuotaExceededError');
        setItem(name, value);
      };
      Lampa.Storage.set = (name, value, silent) => {
        if (name !== key || value !== rejected) return set(name, value, silent);
        // Lampa removes the local key when its reserve write completes.
        void Promise.resolve().then(() => storage.delete(key));
      };
      rememberPlayerPlaylist([item], first);
      create(item);
      assert.equal(storage.get(key), phase === 'override' ? original : first);
      destroy();
      other.set(key, second);
      await Promise.resolve();
      assert.equal(storage.get(key), second);
      resetPlayerPlaylistForTesting();
      (globalThis as any).Lampa.Storage = tabStorage();
      initPlayerPlaylist();
      assert.equal(storage.get(key), second);
      assert.equal(storage.has(backupKey), false);
    });
  }

  it('preserves the other tab’s recovery record if a switch to a longer address fails', () => {
    const saved = { id: 'other', previous: original, url: first };
    storage.set(backupKey, JSON.stringify(saved));
    storage.set(key, first);
    const { setItem } = window.localStorage;
    window.localStorage.setItem = (name, value) => {
      if (name === key) throw new Error('QuotaExceededError');
      setItem(name, value);
    };
    const next = { ...item, url: second + '/api/v1/torrents/a/files/b/content' };
    rememberPlayerPlaylist([next], second);
    create(next);
    destroy();
    assert.equal(storage.get(key), first);
    assert.deepEqual(JSON.parse(storage.get(backupKey)!), saved);
  });

  it('restores the previous setting on startup after interrupted playback', () => {
    storage.set(backupKey, JSON.stringify({ id: 'interrupted', previous: original, url: first }));
    storage.set(key, first);
    resetPlayerPlaylistForTesting();
    initPlayerPlaylist();
    assert.equal(storage.get(key), original);
    assert.equal(storage.has(backupKey), false);
  });
});
