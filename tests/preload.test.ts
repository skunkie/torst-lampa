// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock, TestContext } from 'node:test';

import { AuthenticationError } from '../src/api/auth';
import { PreloadStartUnconfirmedError, TorstApi, TorstApiError } from '../src/api/torst';
import { PreloadRequest, PreloadResponse, TorstInstance } from '../src/types/torst';
import { PreloadModal } from '../src/ui/preload-modal';
import { createTestLanguage, getTestTranslation } from './support/translations';

const DOWNLOAD_STATUS = {
  completed_bytes: 0,
  status: 'preloading' as const,
  target_bytes: 1024,
  torrent_statistics: { download_rate_bytes_per_second: 0, peer_count: 0 },
};
const READY_STATUS = {
  ...DOWNLOAD_STATUS,
  completed_bytes: DOWNLOAD_STATUS.target_bytes,
  status: 'ready' as const,
};

class TestElement {
  public children: TestElement[] = [];
  public hidden = false;
  public textContent = '';

  public appendChild(child: TestElement): void {
    this.children.push(child);
  }

  public visibleText(): string {
    return this.hidden ? '' : this.textContent + this.children.map(child => child.visibleText()).join('');
  }
}

function mockStatsPanel(t: TestContext): () => Record<string, string> {
  let panel: TestElement | undefined;
  const nativeStats = { replaceWith: (_style: TestElement, replacement: TestElement) => { panel = replacement; } };
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: () => new TestElement(),
      querySelector: (selector: string) => selector === '.media-loading--standalone .media-loading__status' ? nativeStats : null,
    },
  });
  return () => {
    assert.ok(panel);
    return Object.fromEntries(panel.children.filter(item => !item.hidden).map(item => item.children.map(child => child.visibleText())));
  };
}

describe('PreloadModal', () => {
  let respond: typeof fetch;
  const originalLampa = (globalThis as any).Lampa;

  const testInstance: TorstInstance = {
    authType: 'none',
    id: 'test-inst',
    name: 'Test Node',
    url: 'http://127.0.0.1:8080',
  };

  beforeEach(() => {
    const dispatch = async (method: string, body?: object): Promise<PreloadResponse> => {
      const response = await respond('http://localhost/api/v1/torrents/trr_test/files/fil_test/preloads/prl_test', {
        body: body ? JSON.stringify(body) : undefined,
        method,
      });
      if (!response.ok) throw new TorstApiError('Preload rejected', response.status);
      if (method === 'DELETE') return { status: 'idle' };
      const data = await response.json();
      return { ...DOWNLOAD_STATUS, preloadId: 'prl_test', ...data };
    };
    mock.method(TorstApi, 'startPreload', async (_instance: TorstInstance, _hash: string, request: PreloadRequest) => dispatch('POST', request));
    mock.method(TorstApi, 'getPreload', async () => dispatch('GET'));
    mock.method(TorstApi, 'cancelPreload', async () => { await dispatch('DELETE'); });
    (globalThis as any).Lampa = {
      Lang: createTestLanguage(),
      Loading: {
        setProgress: (_percent: number) => {},
        start: (_onCancel: () => void, _text?: string, _data?: any) => {},
        stop: () => {},
      },
      Utils: {
        bytesToSize: (bytes: number, speed?: boolean) => `${bytes} ${speed ? 'bps' : 'B'}`,
      },
    };
  });

  afterEach(() => {
    mock.restoreAll();
    if (originalLampa) {
      (globalThis as any).Lampa = originalLampa;
    } else {
      delete (globalThis as any).Lampa;
    }
  });

  describe('calculateProgress', () => {
    it('calculates progress from completed_bytes and target_bytes correctly', () => {
      const preloadResponse = {
        completed_bytes: 25000000,
        target_bytes: 50000000,
      };
      assert.equal(PreloadModal.calculateProgress(preloadResponse), 50);

      // Completed equals target -> 100%
      assert.equal(PreloadModal.calculateProgress({
        ...preloadResponse,
        completed_bytes: 50000000,
      }), 100);

      // Completed exceeds target -> capped at 100%
      assert.equal(PreloadModal.calculateProgress({
        ...preloadResponse,
        completed_bytes: 75000000,
      }), 100);
    });

    it('returns 0 for negative, NaN, or zero values', () => {
      assert.equal(PreloadModal.calculateProgress({ completed_bytes: -1, target_bytes: 100 }), 0);
      assert.equal(PreloadModal.calculateProgress({
        completed_bytes: 0,
        target_bytes: 0,
      }), 0);
      assert.equal(PreloadModal.calculateProgress({
        completed_bytes: NaN,
        target_bytes: 100,
      }), 0);
    });
  });

  describe('waitUntilReady', () => {
    it('does not start a preload for an already canceled recovery', async () => {
      const controller = new AbortController();
      controller.abort();
      assert.equal(await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 }, undefined, undefined, controller.signal), false);
      assert.equal((TorstApi.startPreload as any).mock.callCount(), 0);
    });

    it('aborts a recovery preload immediately and releases its owned resource after creation settles', async () => {
      const controller = new AbortController();
      let finish!: (value: PreloadResponse) => void;
      mock.method(TorstApi, 'startPreload', () => new Promise<PreloadResponse>(resolve => { finish = resolve; }));
      const cancel = mock.method(TorstApi, 'cancelPreload', async () => {});
      const stop = mock.method((globalThis as any).Lampa.Loading, 'stop', () => {});
      const waiting = PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 }, undefined, undefined, controller.signal);
      controller.abort();
      assert.equal(await waiting, false);
      assert.equal(stop.mock.callCount(), 1);
      assert.equal(cancel.mock.callCount(), 0);
      finish({ ...READY_STATUS, preloadId: 'recovery-preload' });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cancel.mock.callCount(), 1);
      assert.equal((TorstApi.startPreload as any).mock.callCount(), 1);
    });

    it('follows a renewed preload ID on later status reads', async () => {
      mock.timers.enable({ apis: ['setTimeout'] });
      mock.method(TorstApi, 'startPreload', async () => ({ ...DOWNLOAD_STATUS, preloadId: 'first' }));
      let calls = 0;
      const reads = mock.method(TorstApi, 'getPreload', async () => ++calls === 1
        ? { ...DOWNLOAD_STATUS, preloadId: 'renewed' }
        : { ...READY_STATUS, preloadId: 'renewed' });
      try {
        const ready = PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });
        await new Promise(resolve => setImmediate(resolve));
        mock.timers.tick(1000);
        await new Promise(resolve => setImmediate(resolve));
        mock.timers.tick(1000);
        assert.equal(await ready, true);
        assert.deepEqual(reads.mock.calls.map(call => call.arguments[2]), ['first', 'renewed']);
      } finally {
        mock.timers.reset();
      }
    });

    it('stops with a retry notice when preload creation cannot be confirmed', async () => {
      const messages: string[] = [];
      (globalThis as any).Lampa.Noty = { show: (message: string) => messages.push(message) };
      const starts = mock.method(TorstApi, 'startPreload', async () => { throw new PreloadStartUnconfirmedError(); });
      assert.equal(await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 }), false);
      assert.equal(starts.mock.callCount(), 1);
      assert.deepEqual(messages, [getTestTranslation('torst_noty_preload_start_unknown')]);
    });

    it('ignores a stale loading cancellation callback once preloading succeeds', async () => {
      let cancel = () => {};
      let stopCount = 0;
      const methods: string[] = [];
      (globalThis as any).Lampa.Loading.start = (onCancel: () => void) => { cancel = onCancel; };
      (globalThis as any).Lampa.Loading.stop = () => { stopCount++; };
      respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
        methods.push(init?.method || 'GET');
        return Response.json(READY_STATUS);
      };

      assert.equal(await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 }), true);
      cancel();
      await Promise.resolve();
      assert.equal(stopCount, 1);
      assert.deepEqual(methods, ['POST']);
    });

    it('resets the stall window when buffered bytes increase', async () => {
      const originalDateNow = Date.now;
      const originalSetTimeout = globalThis.setTimeout;
      let currentTimeMs = 0;
      let pollCount = 0;

      Date.now = () => currentTimeMs;
      globalThis.setTimeout = ((callback: (...args: any[]) => void, timeoutMs?: number) => {
        if (timeoutMs === 1000) {
          queueMicrotask(() => callback());
          return 1 as unknown as ReturnType<typeof setTimeout>;
        }
        return originalSetTimeout(callback, timeoutMs);
      }) as typeof setTimeout;

      respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          currentTimeMs = 31001;
          return new Response(JSON.stringify({
            completed_bytes: 10,
            status: 'preloading',
            target_bytes: 100,
          }), { status: 200 });
        }
        pollCount++;
        currentTimeMs += 31001;
        return new Response(JSON.stringify({
          completed_bytes: pollCount === 1 ? 50 : 100,
          status: pollCount === 1 ? 'preloading' : 'ready',
          target_bytes: 100,
        }), { status: 200 });
      };

      try {
        const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });
        assert.equal(result, true);
        assert.equal(pollCount, 2);
      } finally {
        Date.now = originalDateNow;
        globalThis.setTimeout = originalSetTimeout;
      }
    });

    it('extends the cold-start window when peers connect before any bytes arrive', async () => {
      const originalDateNow = Date.now;
      const originalSetTimeout = globalThis.setTimeout;
      let currentTimeMs = 0;
      let pollCount = 0;

      Date.now = () => currentTimeMs;
      globalThis.setTimeout = ((callback: (...args: any[]) => void, timeoutMs?: number) => {
        if (timeoutMs === 1000) {
          queueMicrotask(() => callback());
          return 1 as unknown as ReturnType<typeof setTimeout>;
        }
        return originalSetTimeout(callback, timeoutMs);
      }) as typeof setTimeout;

      respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return new Response(JSON.stringify({ status: 'queued' }), { status: 200 });
        }
        pollCount++;
        // The first peer arrives at 100 seconds and buys time past the 120-second window.
        currentTimeMs += 20000;
        if (pollCount < 8) {
          return new Response(JSON.stringify({
            completed_bytes: 0,
            status: 'queued',
            target_bytes: 1000,
            torrent_statistics: { download_rate_bytes_per_second: 0, peer_count: pollCount >= 5 ? 1 : 0 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          completed_bytes: 1000,
          status: 'ready',
          target_bytes: 1000,
        }), { status: 200 });
      };

      try {
        const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });
        assert.equal(result, true, 'A cold start must not be aborted before any bytes arrive');
        assert.equal(pollCount, 8);
      } finally {
        Date.now = originalDateNow;
        globalThis.setTimeout = originalSetTimeout;
      }
    });

    it('starts the cold-start budget once the preload request itself returns', async () => {
      const originalDateNow = Date.now;
      const originalSetTimeout = globalThis.setTimeout;

      let currentTimeMs = 0;
      Date.now = () => currentTimeMs;
      globalThis.setTimeout = ((callback: (...args: any[]) => void, timeoutMs?: number) => {
        if (timeoutMs === 1000) {
          queueMicrotask(() => callback());
          return 1 as unknown as ReturnType<typeof setTimeout>;
        }
        return originalSetTimeout(callback, timeoutMs);
      }) as typeof setTimeout;

      let pollCount = 0;

      respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          // The creation response can be delayed by the network.
          currentTimeMs += 90000;
          return new Response(JSON.stringify({ status: 'queued' }), { status: 200 });
        }
        if (init?.method === 'DELETE') {
          return new Response(null, { status: 204 });
        }

        pollCount += 1;
        currentTimeMs += 60000;
        // A first poll 60s after the request returned is still inside the opening window;
        // bytes only land on the second one.
        return new Response(JSON.stringify({
          completed_bytes: pollCount < 2 ? 0 : 1000,
          status: pollCount < 2 ? 'queued' : 'ready',
          target_bytes: 1000,
        }), { status: 200 });
      };

      try {
        const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });
        assert.equal(
          result,
          true,
          'The time spent waiting for preload creation must not consume the opening budget'
        );
      } finally {
        Date.now = originalDateNow;
        globalThis.setTimeout = originalSetTimeout;
      }
    });

    describe('canceling while the start request is in flight', () => {
      const runCancelDuringStart = async (settleStart: (respond: (response: Response) => void, fail: (error: Error) => void) => void) => {
        const requests: string[] = [];
        let respondToStart: (response: Response) => void = () => {};
        let failStart: (error: Error) => void = () => {};
        let cancelLoading: () => void = () => {};
        (globalThis as any).Lampa.Loading.start = (onCancel: () => void) => { cancelLoading = onCancel; };

        respond = (_input: RequestInfo | URL, init?: RequestInit) => {
          const method = init?.method || 'GET';
          requests.push(method);
          if (method === 'POST') {
            return new Promise<Response>((resolve, reject) => {
              respondToStart = resolve;
              failStart = reject;
            });
          }
          return Promise.resolve(new Response(null, { status: 204 }));
        };

        const waiting = PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });
        await new Promise(resolve => setImmediate(resolve));
        cancelLoading();

        assert.equal(await waiting, false, 'canceling must abandon playback right away');
        assert.deepEqual(requests, ['POST'], 'the cancel must wait for the in-flight start');

        settleStart(respondToStart, failStart);
        await new Promise(resolve => setImmediate(resolve));
        await new Promise(resolve => setImmediate(resolve));
        return requests;
      };

      it('sends the cancel once a start that succeeds settles', async () => {
        const requests = await runCancelDuringStart(respond => respond(new Response(
          JSON.stringify({ completed_bytes: 0, status: 'preloading', target_bytes: 100 }),
          { status: 200 }
        )));
        assert.deepEqual(requests, ['POST', 'DELETE']);
      });

      it('does not cancel an unrelated preload when the start fails without a resource ID', async () => {
        const cancel = mock.method(TorstApi, 'cancelPreload', async () => {});
        const requests = await runCancelDuringStart((_respond, fail) => fail(new TypeError('network error')));
        assert.deepEqual(requests, ['POST']);
        assert.equal(cancel.mock.callCount(), 0);
      });
    });

    describe('preloads the instance gives up on', () => {
      const originalSetTimeout = globalThis.setTimeout;
      let notyMessages: string[];
      let loadingStopCount: number;

      beforeEach(() => {
        notyMessages = [];
        loadingStopCount = 0;
        (globalThis as any).Lampa.Noty = { show: (message: string) => notyMessages.push(message) };
        (globalThis as any).Lampa.Loading.stop = () => { loadingStopCount++; };
        globalThis.setTimeout = ((callback: (...args: any[]) => void, timeoutMs?: number) => {
          if (timeoutMs === 1000) {
            queueMicrotask(() => callback());
            return 1 as unknown as ReturnType<typeof setTimeout>;
          }
          return originalSetTimeout(callback, timeoutMs);
        }) as typeof setTimeout;
      });

      afterEach(() => {
        globalThis.setTimeout = originalSetTimeout;
      });

      it('stops on a failed preload even past the readiness threshold, without canceling it', async () => {
        let pollCount = 0;
        let isCancelRequested = false;
        respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === 'POST') {
            return new Response(JSON.stringify({ completed_bytes: 10, status: 'preloading', target_bytes: 100 }), { status: 200 });
          }
          if (init?.method === 'DELETE') {
            isCancelRequested = true;
            return new Response(null, { status: 204 });
          }
          pollCount++;
          return new Response(JSON.stringify({ completed_bytes: 97, status: 'failed', target_bytes: 100 }), { status: 200 });
        };

        const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });

        assert.equal(result, false);
        assert.equal(pollCount, 1, 'polling must stop once the preload failed');
        assert.equal(isCancelRequested, false, 'a preload the instance already gave up on has nothing to cancel');
        assert.equal(loadingStopCount, 1);
        assert.deepEqual(notyMessages, [getTestTranslation('torst_noty_preload_failed')]);
      });

      it('stops on an evicted preload reported by the start request', async () => {
        let pollCount = 0;
        respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === 'POST') {
            return new Response(JSON.stringify({ completed_bytes: 40, status: 'evicted', target_bytes: 100 }), { status: 200 });
          }
          pollCount++;
          return Response.json(READY_STATUS);
        };

        const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });

        assert.equal(result, false);
        assert.equal(pollCount, 0);
        assert.deepEqual(notyMessages, [getTestTranslation('torst_noty_preload_evicted')]);
      });

      it('retries a failed start instead of reading a status that may belong to an earlier attempt', async () => {
        const requests: string[] = [];
        respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
          const method = init?.method || 'GET';
          requests.push(method);
          if (method === 'POST') {
            return requests.length === 1
              ? new Response(JSON.stringify({ error: 'service unavailable' }), { status: 504 })
              : new Response(JSON.stringify({ completed_bytes: 0, status: 'preloading', target_bytes: 100 }), { status: 200 });
          }
          return new Response(JSON.stringify({ completed_bytes: 100, status: 'ready', target_bytes: 100 }), { status: 200 });
        };

        const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });

        assert.equal(result, true);
        assert.deepEqual(requests, ['POST', 'POST', 'GET'], 'no status read may happen before a start succeeds');
      });

      for (const status of [400, 404, 409]) {
        it(`stops at once when the instance rejects the start with ${status}`, async () => {
          const requests: string[] = [];
          let loadingStopCount = 0;
          (globalThis as any).Lampa.Loading.stop = () => { loadingStopCount++; };
          respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
            requests.push(init?.method || 'GET');
            return new Response(JSON.stringify({ error: 'rejected' }), { status });
          };

          const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });

          await new Promise(resolve => setImmediate(resolve));
          assert.equal(result, false);
          assert.deepEqual(requests, ['POST'], 'a refused start leaves no preload to cancel');
          assert.equal(loadingStopCount, 1);
          assert.deepEqual(notyMessages, [getTestTranslation('torst_noty_preload_rejected')]);
        });
      }

      for (const status of [401, 403]) {
        it(`points at the credentials when the instance refuses the start with ${status}`, async () => {
          respond = async () => new Response(JSON.stringify({ error: 'denied' }), { status });

          const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });

          assert.equal(result, false);
          assert.deepEqual(notyMessages, [getTestTranslation('torst_noty_preload_unauthorized', { name: testInstance.name })]);
        });
      }

      it('points at the credentials when password sign-in is refused or has no credentials', async () => {
        mock.method(TorstApi, 'startPreload', async () => { throw new AuthenticationError('Sign-in refused', 401); });
        assert.equal(await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 }), false);
        mock.method(TorstApi, 'startPreload', async () => { throw new AuthenticationError('Password required'); });
        assert.equal(await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 }), false);
        assert.deepEqual(notyMessages, [
          getTestTranslation('torst_noty_preload_unauthorized', { name: testInstance.name }),
          getTestTranslation('torst_noty_preload_unauthorized', { name: testInstance.name }),
        ]);
      });

      it('retries a start whose sign-in meets a server error', async () => {
        let attempts = 0;
        mock.method(TorstApi, 'startPreload', async () => {
          if (++attempts === 1) throw new AuthenticationError('Unavailable', 503);
          return { ...READY_STATUS, preloadId: 'prl_test' };
        });
        assert.equal(await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 }), true);
        assert.equal(attempts, 2);
        assert.deepEqual(notyMessages, []);
      });

      it('retries a start the instance asks to repeat later', async () => {
        const requests: string[] = [];
        respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
          const method = init?.method || 'GET';
          requests.push(method);
          if (method === 'POST' && requests.length === 1) {
            return new Response(JSON.stringify({ error: 'busy' }), { status: 429 });
          }
          return new Response(JSON.stringify({ completed_bytes: 100, status: 'ready', target_bytes: 100 }), { status: 200 });
        };

        const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });

        assert.equal(result, true);
        assert.deepEqual(requests, ['POST', 'POST']);
        assert.deepEqual(notyMessages, []);
      });

      for (const [status, message] of [
        [404, getTestTranslation('torst_noty_preload_rejected')],
        [403, getTestTranslation('torst_noty_preload_unauthorized', { name: testInstance.name })],
      ] as const) {
        it(`stops polling at once and cancels when a status read is refused with ${status}`, async () => {
          let pollCount = 0;
          let cancelCount = 0;
          let loadingStopCount = 0;
          (globalThis as any).Lampa.Loading.stop = () => { loadingStopCount++; };
          respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
            if (init?.method === 'DELETE') {
              cancelCount++;
              return new Response(null, { status: 204 });
            }
            if (init?.method === 'POST') {
              return new Response(JSON.stringify({ completed_bytes: 0, status: 'preloading', target_bytes: 100 }), { status: 200 });
            }
            pollCount++;
            return new Response(JSON.stringify({ error: 'refused' }), { status });
          };

          const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });

          assert.equal(result, false);
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(pollCount, 1);
          assert.equal(cancelCount, 1);
          assert.equal(loadingStopCount, 1);
          assert.deepEqual(notyMessages, [message]);
        });
      }

      it('keeps polling through a status read that meets a server error', async () => {
        let pollCount = 0;
        respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === 'POST') {
            return new Response(JSON.stringify({ completed_bytes: 0, status: 'preloading', target_bytes: 100 }), { status: 200 });
          }
          pollCount++;
          return pollCount === 1
            ? new Response(JSON.stringify({ error: 'unavailable' }), { status: 503 })
            : new Response(JSON.stringify({ completed_bytes: 100, status: 'ready', target_bytes: 100 }), { status: 200 });
        };

        const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });

        assert.equal(result, true);
        assert.equal(pollCount, 2);
        assert.deepEqual(notyMessages, []);
      });

      it('keeps polling a queued preload until it is ready', async () => {
        let pollCount = 0;
        respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === 'POST') {
            return new Response(JSON.stringify({ completed_bytes: 0, status: 'queued', target_bytes: 100 }), { status: 200 });
          }
          pollCount++;
          return new Response(JSON.stringify({
            completed_bytes: pollCount < 2 ? 0 : 100,
            status: pollCount < 2 ? 'queued' : 'ready',
            target_bytes: 100,
          }), { status: 200 });
        };

        const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });

        assert.equal(result, true);
        assert.equal(pollCount, 2);
        assert.deepEqual(notyMessages, []);
      });
    });

    it('gives up on a cold start that never moves and on a transfer that goes quiet', async () => {
      const originalDateNow = Date.now;
      const originalSetTimeout = globalThis.setTimeout;

      Date.now = () => currentTimeMs;
      globalThis.setTimeout = ((callback: (...args: any[]) => void, timeoutMs?: number) => {
        if (timeoutMs === 1000) {
          queueMicrotask(() => callback());
          return 1 as unknown as ReturnType<typeof setTimeout>;
        }
        return originalSetTimeout(callback, timeoutMs);
      }) as typeof setTimeout;

      let currentTimeMs = 0;
      let cancelRequested = false;

      respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return new Response(JSON.stringify({ status: 'queued' }), { status: 200 });
        }
        if (init?.method === 'DELETE') {
          cancelRequested = true;
          return new Response(null, { status: 204 });
        }
        currentTimeMs += 130000;
        return new Response(JSON.stringify({
          completed_bytes: 0,
          status: 'queued',
          target_bytes: 1000,
        }), { status: 200 });
      };

      try {
        const coldResult = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });
        assert.equal(coldResult, false, 'A cold start that never moves must still be abandoned');
        assert.equal(cancelRequested, true, 'Abandoning the preload must cancel it on the instance');
      } finally {
        Date.now = originalDateNow;
        globalThis.setTimeout = originalSetTimeout;
      }

      Date.now = () => currentTimeMs;
      globalThis.setTimeout = ((callback: (...args: any[]) => void, timeoutMs?: number) => {
        if (timeoutMs === 1000) {
          queueMicrotask(() => callback());
          return 1 as unknown as ReturnType<typeof setTimeout>;
        }
        return originalSetTimeout(callback, timeoutMs);
      }) as typeof setTimeout;

      currentTimeMs = 0;
      cancelRequested = false;
      let pollCount = 0;

      respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return new Response(JSON.stringify({
            completed_bytes: 100,
            status: 'preloading',
            target_bytes: 1000,
          }), { status: 200 });
        }
        if (init?.method === 'DELETE') {
          cancelRequested = true;
          return new Response(null, { status: 204 });
        }
        pollCount++;
        // Bytes arrived once, then the transfer went quiet: the tighter window applies.
        currentTimeMs += 31000;
        return new Response(JSON.stringify({
          completed_bytes: 100,
          status: 'preloading',
          target_bytes: 1000,
        }), { status: 200 });
      };

      try {
        const stalledResult = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });
        assert.equal(stalledResult, false, 'A started transfer that goes quiet must be abandoned');
        assert.equal(pollCount, 1, 'The stall window must apply from the first quiet poll');
        assert.equal(cancelRequested, true);
      } finally {
        Date.now = originalDateNow;
        globalThis.setTimeout = originalSetTimeout;
      }
    });

    it('polls for readiness after a slow preload creation returns buffered data', async () => {
      const originalDateNow = Date.now;
      const originalSetTimeout = globalThis.setTimeout;
      let currentTimeMs = 0;
      let pollCount = 0;

      Date.now = () => currentTimeMs;
      globalThis.setTimeout = ((callback: (...args: any[]) => void, timeoutMs?: number) => {
        if (timeoutMs === 1000) {
          queueMicrotask(() => callback());
          return 1 as unknown as ReturnType<typeof setTimeout>;
        }
        return originalSetTimeout(callback, timeoutMs);
      }) as typeof setTimeout;

      respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          currentTimeMs = 31001;
          return new Response(JSON.stringify({
            completed_bytes: 100,
            status: 'preloading',
            target_bytes: 1000,
          }), { status: 200 });
        }
        pollCount++;
        return new Response(JSON.stringify({
          completed_bytes: 1000,
          status: 'ready',
          target_bytes: 1000,
        }), { status: 200 });
      };

      try {
        const result = await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 });
        assert.equal(result, true);
        assert.equal(pollCount, 1);
      } finally {
        Date.now = originalDateNow;
        globalThis.setTimeout = originalSetTimeout;
      }
    });

    it('shows only available Torst stats and estimates the wait across quiet polls', async t => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
      const readStats = mockStatsPanel(t);
      let isLoadingStarted = false;
      let isLoadingStopped = false;
      let pollCount = 0;
      const updates: number[] = [];

      (globalThis as any).Lampa.Loading = {
        setProgress: (percent: number) => { updates.push(percent); },
        start: (_onCancel: () => void, _text?: string, data?: any) => {
          isLoadingStarted = true;
          assert.equal(data.media.title, 'Sample Movie');
          assert.equal(data.media.background, 'https://images.test/backdrop.jpg');
          assert.deepEqual(data.media.card, { id: 33 });
        },
        stop: () => {
          isLoadingStopped = true;
        },
      };

      respond = async (_input: RequestInfo | URL, init?: RequestInit) => {

        if (init?.method === 'POST') {
          const body = JSON.parse(init.body as string);
          assert.equal(body.file_index, 0);
          assert.equal(body.file_path, 'movie.mkv');
          assert.equal(body.playbackFraction, 0.4);
          return new Response(JSON.stringify({
            completed_bytes: 5000000,
            status: 'preloading',
            target_bytes: 25000000,
            torrent_statistics: { download_rate_bytes_per_second: 1250000, peer_count: 3 },
          }), {
            headers: { 'Content-Type': 'application/json' },
            status: 200,
          });
        }

        const isReady = ++pollCount === 10;
        return new Response(JSON.stringify({
          completed_bytes: isReady ? 25000000 : pollCount < 4 ? 5000000 : 7500000,
          status: isReady ? 'ready' : 'preloading',
          target_bytes: 25000000,
          torrent_statistics: { download_rate_bytes_per_second: 1250000, peer_count: 4 },
        }), {
          headers: { 'Content-Type': 'application/json' },
          status: 200,
        });
      };

      const waiting = PreloadModal.waitUntilReady(
        testInstance,
        'hash123',
        { index: 0, path: 'movie.mkv' },
        { background: 'https://images.test/backdrop.jpg', card: { id: 33 }, title: 'Sample Movie' },
        0.4
      );

      assert.deepEqual(readStats(), { Buffer: '0%' });
      const snapshots: Array<Record<string, string>> = [];
      for (let poll = 0; poll < 10; poll++) {
        await new Promise(resolve => setImmediate(resolve));
        snapshots.push(readStats());
        t.mock.timers.tick(1000);
      }

      assert.equal(await waiting, true);
      assert.equal(isLoadingStarted, true);
      assert.equal(isLoadingStopped, true);
      const peersLabel = getTestTranslation('torst_preload_connected_peers');
      const waitLabel = getTestTranslation('torst_preload_estimated_wait');
      const initialStats = { Buffer: '20% 5000000 B / 25000000 B', 'Download speed': '10000000 bps', [peersLabel]: '3' };
      const bufferingStats = { ...initialStats, Buffer: '30% 7500000 B / 25000000 B', [peersLabel]: '4' };
      assert.deepEqual(snapshots[0], initialStats);
      assert.deepEqual(snapshots[5], { ...bufferingStats, [waitLabel]: '~33 s' });
      assert.deepEqual(snapshots[6], { ...bufferingStats, [waitLabel]: '~33 s' });
      assert.deepEqual(snapshots[9], bufferingStats);
      assert.equal(updates[0], 20);
      assert.equal(updates[9], 30);
    });

    it('passes slow download speeds to Lampa’s native formatter in bits per second', async t => {
      const readStats = mockStatsPanel(t);
      let cancel: () => void = () => {};
      const formatSize = mock.method(Lampa.Utils, 'bytesToSize', (amount: number, speed?: boolean) => speed ? '320 Kbps' : `${amount} B`);
      (globalThis as any).Lampa.Loading = {
        setProgress: () => queueMicrotask(cancel),
        start: (onCancel: () => void) => { cancel = onCancel; },
        stop: () => {},
      };
      respond = async (_input: RequestInfo | URL, init?: RequestInit) => init?.method === 'DELETE'
        ? new Response(null, { status: 204 })
        : Response.json({
          completed_bytes: 1024,
          status: 'preloading',
          target_bytes: 4096,
          torrent_statistics: { download_rate_bytes_per_second: 40000, peer_count: 1 },
        });

      assert.equal(await PreloadModal.waitUntilReady(testInstance, 'hash123', { index: 0 }), false);
      assert.deepEqual(formatSize.mock.calls.map(call => call.arguments), [[1024], [4096], [320000, true]]);
      assert.deepEqual(readStats(), {
        Buffer: '25% 1024 B / 4096 B',
        'Download speed': '320 Kbps',
        [getTestTranslation('torst_preload_connected_peers')]: '1',
      });
    });

    it('cancels preload and resolves false when user cancels loading', async () => {
      let cancelCallback: (() => void) | null = null;
      let isLoadingStopped = false;

      (globalThis as any).Lampa.Loading = {
        setProgress: () => {},
        start: (onCancel: () => void) => {
          cancelCallback = onCancel;
        },
        stop: () => {
          isLoadingStopped = true;
        },
      };

      let isCancelCalled = false;
      respond = async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'DELETE') {
          isCancelCalled = true;
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({
          completed_bytes: 1000,
          status: 'preloading',
          target_bytes: 50000,
        }), {
          headers: { 'Content-Type': 'application/json' },
          status: 200,
        });
      };

      const promise = PreloadModal.waitUntilReady(
        testInstance,
        'hash123',
        { index: 0 },
        { title: 'Test' }
      );

      // Simulate user cancel
      assert.ok(cancelCallback);
      (cancelCallback as () => void)();

      const result = await promise;
      assert.equal(result, false);
      assert.equal(isLoadingStopped, true);
      // The cancel follows the start request, which was still in flight.
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(isCancelCalled, true);
    });
  });
});
