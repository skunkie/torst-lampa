// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

export function installPlayerStorage(browser: EventTarget, previous: string): Map<string, string> {
  const storage = new Map([['torrent_server_other', previous]]);
  Object.assign(browser, {
    localStorage: {
      getItem: (name: string) => storage.get(name) ?? null,
      removeItem: (name: string) => storage.delete(name),
      setItem: (name: string, value: string) => storage.set(name, value),
    },
  });
  Object.assign(Lampa, {
    Storage: {
      field: () => 'continue',
      get: (name: string, fallback: unknown) => storage.get(name) ?? fallback,
      set: (name: string, value: string) => storage.set(name, value),
      value: (name: string) => storage.get(name) ?? '',
    },
  });
  return storage;
}
