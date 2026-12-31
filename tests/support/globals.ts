// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

// Assigning undefined would leave a property visible to later suites.
export function captureGlobals(...keys: string[]): () => void {
  const saved = keys.map(key => ({ descriptor: Object.getOwnPropertyDescriptor(globalThis, key), key }));
  return () => {
    for (const { descriptor, key } of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
}
