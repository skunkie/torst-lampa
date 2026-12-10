// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { NetworkError } from '../src/api/http-client';
import { TorstApi, TorstApiError } from '../src/api/torst';
import { PlaybackProgress } from '../src/engine/playback-progress';
import { InstanceManager } from '../src/instances/instance-manager';
import { FileProgress, ProgressUpdate, TitleProgress, TorstInstance } from '../src/types/torst';

const saved: FileProgress = { completion_ratio: 0.25, duration_seconds: 400, file_id: 'fil_one', position_seconds: 100, updated_at: '2026-10-25T10:00:00Z', viewed: false, viewed_at: null };
const playlist = [{ file_index: 0, path: 'Sintel.mkv', torstFileId: 'fil_one' }];

describe('server playback progress', () => {
  const originalLampa = (globalThis as any).Lampa;
  const readTitleEstimateEtag = TorstApi.readTitleEstimateEtag.bind(TorstApi);
  const saveFileProgress = TorstApi.saveFileProgress.bind(TorstApi);
  const saveTitleEstimate = TorstApi.saveTitleEstimate.bind(TorstApi);
  let instance: TorstInstance;
  let timelines: Map<number | string, any>;
  let listeners: Map<string, (data: any) => void>;
  let notices: string[];
  const saveExternalProgress = (hash: number | string, positionSeconds: number, durationSeconds: number, stillApplies?: () => boolean) =>
    PlaybackProgress.captureExternalSave(hash)(positionSeconds, durationSeconds, stillApplies);
  const report = (road: { duration?: number, time?: number }, hash: number | string = PlaybackProgress.timelineHash(instance, 'fil_one', 42)) => {
    PlaybackProgress.trackTimeline({
      handler: (_percent: number, time: number, duration: number) => { timelines.set(hash, { duration, hash, time }); },
      hash,
    }).handler(0, road.time as number, road.duration as number);
  };

  beforeEach(() => {
    instance = { authType: 'none', id: 'one', name: 'One', profileId: 'prf_one', url: 'http://torst.test' };
    timelines = new Map([[42, { duration: 300, hash: 42, percent: 50, time: 150 }]]);
    listeners = new Map();
    notices = [];
    (globalThis as any).Lampa = {
      Listener: {
        follow: (event: string, listener: (data: any) => void) => listeners.set(event, listener),
        remove: (event: string) => listeners.delete(event),
      },
      Noty: { show: (text: string) => notices.push(text) },
      Timeline: {
        update: (value: any) => {
          timelines.set(value.hash, { ...value });
          listeners.get('state:changed')?.({ data: { hash: value.hash, road: value }, reason: 'update', target: 'timeline' });
        },
        view: (hash: number | string) => {
          if (!timelines.has(hash)) timelines.set(hash, { duration: 0, hash, percent: 0, time: 0 });
          return timelines.get(hash);
        },
      },
      Torserver: { parse: () => ({ hash: 42 }) },
      Utils: { hash: (text: string) => `scoped:${text}` },
    };
    mock.method(InstanceManager, 'getInstances', () => [instance]);
    mock.method(TorstApi, 'getTorrentProgress', async () => [saved]);
    mock.method(TorstApi, 'readFileProgress', async (_instance: TorstInstance, profile: string, torrent: string, fileId: string) => {
      try {
        const progress = (await TorstApi.getTorrentProgress(_instance, profile, torrent)).find(file => file.file_id === fileId);
        return { etag: progress ? '"progress-before-save"' : null, progress, torrentId: 'trr_one' };
      } catch (error) {
        if (error instanceof TorstApiError && error.status === 404) return undefined;
        throw error;
      }
    });
    mock.method(TorstApi, 'getTitleProgress', async () => []);
    mock.method(TorstApi, 'readTitleEstimateEtag', async () => '"combined-before"');
    mock.method(TorstApi, 'saveTitleEstimate', async (_instance: TorstInstance, _profile: string, _title: string, _hash: string, _file: string, value: ProgressUpdate) => ({
      etag: '"combined-after"', progress: { ...saved, ...value },
    }));
    mock.method(TorstApi, 'saveTitleProgress', async (_instance: TorstInstance, _profile: string, titleKey: string, _hash: string, fileId: string, value: ProgressUpdate) => ({ ...saved, ...value, file_id: fileId, title_key: titleKey, torrent_id: 'trr_one' }));
    mock.method(TorstApi, 'saveFileProgress', async (_instance: TorstInstance, _profile: string, _hash: string, _file: string, value: ProgressUpdate) => ({ ...saved, ...value }));
  });
  afterEach(() => {
    PlaybackProgress.resetForTesting();
    mock.restoreAll();
    (globalThis as any).Lampa = originalLampa;
  });

  it('loads server seconds into a separate cache and preserves the existing local resume point', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    const key = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    assert.equal(timelines.get(key).time, 100);
    assert.equal(timelines.get(key).percent, 25);
    assert.equal(timelines.get(key).updated, Date.parse(saved.updated_at));
    assert.equal(timelines.get(42).time, 150);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0, 'hydrating progress must not upload it again');
    delete instance.profileId;
    assert.equal(PlaybackProgress.timelineHash(instance, 'fil_one', 42), 42);
  });

  it('reads initial resume progress after observing the combined ETag', async () => {
    let finish!: (etag: string) => void;
    let observe!: () => void;
    const observing = new Promise<void>(resolve => { observe = resolve; });
    mock.method(TorstApi, 'readTitleEstimateEtag', () => new Promise(resolve => { finish = resolve; observe(); }));
    let current = saved;
    const reads = mock.method(TorstApi, 'getTorrentProgress', async () => [current]);
    const preparing = PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    await observing;
    assert.equal(reads.mock.callCount(), 0);

    current = { ...saved, position_seconds: 250, updated_at: '2026-10-25T20:45:00Z', viewed: true };
    finish('"combined-after-exact"');
    await preparing;

    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    assert.equal(timelines.get(hash).time, 250);
    assert.equal(await saveExternalProgress(hash, 140, 400), true);
    const write = (TorstApi.saveTitleEstimate as any).mock.calls[0];
    assert.equal(write.arguments[5].viewed, true);
    assert.equal(write.arguments[6], '"combined-after-exact"');
  });

  it('continues initial playback without accepting an ETag that arrives after two seconds', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const torrentHash = 'a'.repeat(40);
    mock.method(TorstApi, 'readTitleEstimateEtag', readTitleEstimateEtag);
    let start!: () => void;
    let respond!: (response: Response) => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    let signal: AbortSignal | null | undefined;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_input, options) => {
      signal = options?.signal;
      return new Promise(resolve => { respond = resolve; start(); });
    };

    try {
      const preparing = PlaybackProgress.prepare(instance, torrentHash, playlist, { id: 123 });
      await started;
      t.mock.timers.tick(1999);
      assert.equal(signal?.aborted, false);
      assert.equal((TorstApi.getTorrentProgress as any).mock.callCount(), 0);
      t.mock.timers.tick(1);
      await preparing;
      assert.equal(signal?.aborted, true);
      const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
      assert.equal(timelines.get(hash).time, saved.position_seconds);

      respond(Response.json({ progress: null }, { headers: { ETag: '"late"' } }));
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(await saveExternalProgress(hash, 140, 400), true);
      assert.equal((TorstApi.saveTitleEstimate as any).mock.callCount(), 0);
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
      assert.deepEqual(notices, []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('resumes a catalog title from a different release and saves both file and title progress', async () => {
    const title: TitleProgress = { ...saved, completion_ratio: 0.45, file_id: 'fil_other', position_seconds: 180, title_key: 'tmdb-movie-123', torrent_id: 'trr_other', updated_at: '2026-10-26T10:00:00Z' };
    mock.method(TorstApi, 'getTitleProgress', async () => [title]);
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    const key = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    assert.equal(timelines.get(key).time, 180);
    assert.equal(timelines.get(key).updated, Date.parse(title.updated_at));
    assert.equal((TorstApi.saveTitleProgress as any).mock.callCount(), 0);
    report({ duration: 400, time: 200 });
    await PlaybackProgress.flush();
    assert.deepEqual((TorstApi.saveTitleProgress as any).mock.calls[0].arguments.slice(1), ['prf_one', 'tmdb-movie-123', 'torrent', 'fil_one', { duration_seconds: 400, position_seconds: 200, viewed: false }]);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 1);
  });

  it('waits for title progress to save before writing file progress', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    let finish!: (value: TitleProgress) => void;
    mock.method(TorstApi, 'saveTitleProgress', () => new Promise<TitleProgress>(resolve => { finish = resolve; }));
    report({ duration: 400, time: 200 });
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    finish({ ...saved, title_key: 'tmdb-movie-123', torrent_id: 'trr_one' });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 1);
  });

  it('keeps newer file progress after a conditional estimate conflicts', async () => {
    const newer = { ...saved, position_seconds: 300, updated_at: '2026-10-25T20:45:00Z' };
    mock.method(TorstApi, 'readFileProgress', async () => ({ etag: '"before"', progress: saved, torrentId: 'trr_one' }));
    const saveFile = mock.method(TorstApi, 'saveFileProgress', async (..._args: Parameters<typeof TorstApi.saveFileProgress>) => {
      mock.method(TorstApi, 'readFileProgress', async () => ({ etag: '"newer"', progress: newer, torrentId: 'trr_one' }));
      throw new TorstApiError('Precondition failed', 412);
    });
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);

    assert.equal(await saveExternalProgress(hash, 140, 400), true);
    assert.equal(saveFile.mock.calls[0].arguments[5]?.etag, '"before"');
    assert.equal(timelines.get(hash).time, 300);
    assert.equal(saveFile.mock.callCount(), 1);
    assert.equal((TorstApi.saveTitleProgress as any).mock.callCount(), 0);
  });

  it('saves only title progress for an estimate when its torrent is available', async () => {
    const files = mock.method(TorstApi, 'getTorrentProgress', async () => [saved]);
    const titles = mock.method(TorstApi, 'getTitleProgress', async () => []);
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    assert.equal(await saveExternalProgress(hash, 140, 400), true);
    assert.equal(timelines.get(hash).time, 140);
    assert.equal(files.mock.callCount(), 1);
    assert.equal(titles.mock.callCount(), 1);
    assert.equal((TorstApi.saveTitleEstimate as any).mock.calls[0].arguments[6], '"combined-before"');
    assert.equal((TorstApi.saveTitleEstimate as any).mock.callCount(), 1);
    assert.equal((TorstApi.saveTitleProgress as any).mock.callCount(), 0);
    assert.equal((TorstApi.readFileProgress as any).mock.callCount(), 0);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
  });

  for (const matches of [true, false]) {
    it(`checks the saved file before recovering a lost write response (matches: ${matches})`, async () => {
      let latest = saved;
      let etag = '"before"';
      mock.method(TorstApi, 'readFileProgress', async () => ({ etag, progress: latest, torrentId: 'trr_one' }));
      const fileWrites = mock.method(TorstApi, 'saveFileProgress', async () => {
        latest = {
          ...saved,
          duration_seconds: 400.022,
          position_seconds: matches ? 0 : 190,
          updated_at: '2026-10-25T20:45:00Z',
          viewed: matches,
        };
        etag = '"after"';
        throw new NetworkError('The response was lost');
      });
      await PlaybackProgress.prepare(instance, 'torrent', playlist, {});

      const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
      assert.equal(await saveExternalProgress(hash, 365.1234, 400.0222), false);
      assert.equal(await saveExternalProgress(hash, 365.1234, 400.0222), true);
      assert.equal(fileWrites.mock.callCount(), 1);
      assert.equal((TorstApi.saveTitleProgress as any).mock.callCount(), 0);
    });
  }

  for (const destination of ['file', 'title']) {
    it(`preserves an independent exact ${destination} save matching a failed estimate`, async () => {
      const titleKey = 'tmdb-movie-123';
      let file = saved;
      let title: TitleProgress | undefined;
      mock.method(TorstApi, 'readFileProgress', async () => ({
        etag: file === saved ? '"before"' : '"exact"', progress: file, torrentId: 'trr_one',
      }));
      mock.method(TorstApi, 'getTitleProgress', async () => title ? [title] : []);
      const failBeforeSaving = async () => { throw new NetworkError('Connection failed before the write'); };
      const fileWrites = mock.method(TorstApi, 'saveFileProgress', failBeforeSaving);
      const titleWrites = mock.method(TorstApi, 'saveTitleEstimate', async () => {
        if (title) throw new TorstApiError('Progress changed', 412);
        await failBeforeSaving();
      });
      await PlaybackProgress.prepare(instance, 'torrent', playlist, destination === 'title' ? { id: 123 } : {});

      const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
      assert.equal(await saveExternalProgress(hash, 140, 400), false);
      const exact = { ...saved, position_seconds: 140, updated_at: '2026-10-25T20:45:00Z' };
      if (destination === 'title') title = { ...exact, title_key: titleKey, torrent_id: 'trr_one' };
      else file = exact;

      assert.equal(await saveExternalProgress(hash, 210, 400), true);
      assert.equal(timelines.get(hash).time, 140);
      assert.equal(fileWrites.mock.callCount(), destination === 'file' ? 1 : 0);
      assert.equal(titleWrites.mock.callCount(), destination === 'title' ? 2 : 0);
    });
  }

  for (const destination of ['file', 'title']) {
    for (const superseded of [true, false]) {
      it(`${superseded ? 'skips' : 'sends'} the first ${destination} estimate after acquiring authorization`, async () => {
        instance.authType = 'bearer';
        instance.password = 'test';
        mock.method(TorstApi, 'saveFileProgress', saveFileProgress);
        mock.method(TorstApi, 'saveTitleEstimate', saveTitleEstimate);
        if (destination === 'title') {
          mock.method(TorstApi, 'getTorrentProgress', async () => { throw new TorstApiError('Torrent not found', 404); });
        }
        await PlaybackProgress.prepare(instance, 'torrent', playlist, destination === 'title' ? { id: 123 } : {});
        const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);

        let startTokenRequest!: () => void;
        let finishTokenRequest!: (response: Response) => void;
        const tokenRequestStarted = new Promise<void>(resolve => { startTokenRequest = resolve; });
        const tokenResponse = new Promise<Response>(resolve => { finishTokenRequest = resolve; });
        const writes: string[] = [];
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async (input, options) => {
          const path = new URL(String(input)).pathname;
          if (path === '/api/v1/access-tokens') {
            startTokenRequest();
            return tokenResponse;
          }
          if (path === '/api/v1/torrents') return Response.json({ items: [], links: {} });
          assert.equal(options?.method, destination === 'title' ? 'POST' : 'PUT');
          const headers = new Headers(options.headers);
          assert.equal(headers.get('Authorization'), 'Bearer renewed');
          writes.push(path);
          const value = { ...saved, position_seconds: 140 };
          return Response.json(destination === 'title'
            ? { progress: value } : value, { headers: { ETag: '"combined-after"' } });
        };

        try {
          let isCurrent = true;
          const estimate = saveExternalProgress(hash, 140, 400, () => isCurrent);
          await tokenRequestStarted;
          isCurrent = !superseded;
          finishTokenRequest(Response.json({ expires_at: null, secret: 'renewed' }));

          assert.deepEqual(writes, []);
          const finished = await estimate;
          assert.deepEqual(writes, superseded ? [] : [destination === 'title'
            ? '/api/v1/profiles/prf_one/title-progress/tmdb-movie-123/estimates/torrent/fil_one'
            : '/api/v1/profiles/prf_one/torrents/trr_one/progress/fil_one']);
          assert.equal(finished, !superseded);
          assert.deepEqual(notices, []);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });
    }
  }

  it('refreshes a newer exact file save when Torst rejects a title estimate', async () => {
    const torrentHash = 'a'.repeat(40);
    const title: TitleProgress = {
      ...saved, position_seconds: 110, title_key: 'tmdb-movie-123',
      torrent_id: null, updated_at: '2026-10-25T10:00:00.000000001Z',
    };
    let file = saved;
    mock.method(TorstApi, 'getTitleProgress', async () => [title]);
    mock.method(TorstApi, 'getTorrentProgress', async () => [file]);
    mock.method(TorstApi, 'saveTitleEstimate', saveTitleEstimate);
    TorstApi.resetForTesting();
    const originalFetch = globalThis.fetch;
    const writes: unknown[] = [];
    globalThis.fetch = async (input, options) => {
      assert.equal(new URL(String(input)).pathname, `/api/v1/profiles/prf_one/title-progress/tmdb-movie-123/estimates/${torrentHash}/fil_one`);
      assert.equal(options?.method, 'POST');
      assert.equal(new Headers(options.headers).get('If-Match'), '"combined-before"');
      writes.push(JSON.parse(String(options?.body)));
      file = { ...saved, position_seconds: 250, updated_at: '2026-10-25T10:00:00.000000002Z' };
      return Response.json({
        detail: 'The estimate ETag is no longer current.',
        type: 'tag:skunkie.github.io,2026:torrplay/problems/precondition-failed',
      }, { headers: { 'Content-Type': 'application/problem+json' }, status: 412 });
    };
    try {
      await PlaybackProgress.prepare(instance, torrentHash, playlist, { id: 123 });
      const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
      assert.equal(timelines.get(hash).time, 110);
      assert.equal(await saveExternalProgress(hash, 140, 400), true);
      assert.deepEqual(writes, [{ duration_seconds: 400, position_seconds: 140, viewed: false }]);
      assert.equal(timelines.get(hash).time, 250);
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
      assert.deepEqual(notices, []);
    } finally {
      globalThis.fetch = originalFetch;
      TorstApi.resetForTesting();
    }
  });

  it('saves title progress after the torrent disappears during playback', async () => {
    const title: TitleProgress = { ...saved, file_id: null, title_key: 'tmdb-movie-123', torrent_id: null, viewed: true };
    const linked = { ...title, file_id: 'fil_one', torrent_id: 'trr_one' };
    mock.method(TorstApi, 'getTitleProgress', async () => [linked]);
    const write = mock.method(TorstApi, 'saveTitleEstimate', async (_instance: TorstInstance, _profile: string, _key: string, _hash: string, _file: string, update: ProgressUpdate) => ({ etag: '"combined-after"', progress: { ...title, ...update } }));
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    mock.method(TorstApi, 'getTorrentProgress', async () => { throw new TorstApiError('Torrent not found', 404); });
    mock.method(TorstApi, 'getTitleProgress', async () => [title]);
    saveExternalProgress(PlaybackProgress.timelineHash(instance, 'fil_one', 42), 140, 400);
    await PlaybackProgress.flush();
    assert.deepEqual(write.mock.calls.map(call => call.arguments[5]), [{ duration_seconds: 400, position_seconds: 140, viewed: true }]);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    assert.equal(timelines.get(PlaybackProgress.timelineHash(instance, 'fil_one', 42)).time, 140);
    assert.deepEqual(notices, []);
  });

  it('keeps a newer unviewed file over an older viewed title when saving an estimate', async () => {
    const title: TitleProgress = {
      ...saved, title_key: 'tmdb-movie-123', torrent_id: 'trr_one', updated_at: '2026-10-24T10:00:00Z', viewed: true,
    };
    mock.method(TorstApi, 'getTitleProgress', async () => [title]);
    const write = mock.method(TorstApi, 'saveTitleEstimate', async (
      _instance: TorstInstance, _profile: string, _key: string, _torrent: string, _file: string, update: ProgressUpdate,
    ) => ({ etag: '"combined-after"', progress: { ...title, ...update, completion_ratio: update.position_seconds / update.duration_seconds } }));
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    assert.equal(timelines.get(hash).percent, 25);

    assert.equal(await saveExternalProgress(hash, 140, 400), true);
    assert.equal(write.mock.calls[0].arguments[5].viewed, false);
    assert.equal(timelines.get(hash).percent, 35);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
  });

  it('keeps a newer unviewed title when its older viewed file is removed', async () => {
    const oldFile = { ...saved, viewed: true };
    const title: TitleProgress = {
      ...saved, title_key: 'tmdb-movie-123', torrent_id: 'trr_one', updated_at: '2026-10-25T20:45:00Z',
    };
    const files = mock.method(TorstApi, 'getTorrentProgress', async () => [oldFile]);
    mock.method(TorstApi, 'getTitleProgress', async () => [title]);
    const write = mock.method(TorstApi, 'saveTitleEstimate', async (
      _instance: TorstInstance, _profile: string, _key: string, _torrent: string, _file: string, update: ProgressUpdate,
    ) => ({ etag: '"combined-after"', progress: { ...title, ...update } }));
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);

    assert.equal(await saveExternalProgress(hash, 140, 400), true);
    assert.equal(timelines.get(hash).time, 140);
    assert.equal(write.mock.calls[0].arguments[5].viewed, false);
    assert.equal(files.mock.callCount(), 1);
  });

  it('uses title progress when the initial file lookup reports a missing torrent', async () => {
    mock.method(TorstApi, 'getTorrentProgress', async () => { throw new TorstApiError('Torrent not found', 404); });
    const title: TitleProgress = { ...saved, file_id: null, position_seconds: 140, title_key: 'tmdb-movie-123', torrent_id: null };
    mock.method(TorstApi, 'getTitleProgress', async () => [title]);
    mock.method(TorstApi, 'saveTitleProgress', async () => title);
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    assert.equal(timelines.get(PlaybackProgress.timelineHash(instance, 'fil_one', 42)).time, 140);
    report({ duration: 400, time: 180 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveTitleProgress as any).mock.calls[0].arguments[5].position_seconds, 180);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    assert.deepEqual(notices, []);
  });

  it('keeps a successful title save when the torrent vanishes before the file save', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    mock.method(TorstApi, 'saveFileProgress', async () => { throw new TorstApiError('Torrent not found', 404); });
    report({ duration: 400, time: 200 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveTitleProgress as any).mock.callCount(), 1);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 1);
    assert.deepEqual(notices, []);
  });

  it('keeps a recovered ETag when an old save succeeds after recovery', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    const saveBeforeRecovery = PlaybackProgress.captureExternalSave(hash);
    let finish!: (response: Awaited<ReturnType<typeof TorstApi.saveTitleEstimate>>) => void;
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const writes = mock.method(TorstApi, 'saveTitleEstimate', async (...args: Parameters<typeof TorstApi.saveTitleEstimate>) => {
      if (args[6] === '"combined-before"') return new Promise(resolve => { finish = resolve; start(); });
      return { etag: '"recovered-after-save"', progress: { ...saved, ...args[5] } };
    });

    const delayed = saveBeforeRecovery(140, 400);
    await started;
    const queued = saveBeforeRecovery(160, 400);
    mock.method(TorstApi, 'readTitleEstimateEtag', async () => '"recovered"');
    await PlaybackProgress.prepareTitleEstimate(timelines.get(hash), () => true, true);

    finish({ etag: '"old-after-save"', progress: { ...saved, position_seconds: 140 } });
    assert.equal(await delayed, false);
    assert.equal(await queued, false);
    assert.equal(timelines.get(hash).time, saved.position_seconds);
    assert.equal(writes.mock.callCount(), 1, 'an estimate queued before recovery must not use the recovered ETag');

    assert.equal(await saveExternalProgress(hash, 180, 400), true);
    assert.deepEqual(writes.mock.calls.map(call => call.arguments[6]), ['"combined-before"', '"recovered"']);
  });

  it('keeps a recovered ETag when an old 412 refresh finishes during recovery', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    let finish!: (files: FileProgress[]) => void;
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    mock.method(TorstApi, 'getTorrentProgress', () => new Promise(resolve => { finish = resolve; start(); }));
    const writes = mock.method(TorstApi, 'saveTitleEstimate', async (...args: Parameters<typeof TorstApi.saveTitleEstimate>) => {
      if (args[6] === '"combined-before"') throw new TorstApiError('The estimate ETag is no longer current', 412);
      return { etag: '"recovered-after-save"', progress: { ...saved, ...args[5] } };
    });

    const delayed = saveExternalProgress(hash, 140, 400);
    await started;
    const recovered = { ...saved, position_seconds: 250, updated_at: '2026-10-25T20:45:00Z', viewed: true };
    mock.method(TorstApi, 'getTorrentProgress', async () => [recovered]);
    mock.method(TorstApi, 'readTitleEstimateEtag', async () => '"recovered"');
    assert.equal(await PlaybackProgress.prepareTitleEstimate(timelines.get(hash), () => true, true), true);

    finish([saved]);
    assert.equal(await delayed, false);
    assert.equal(timelines.get(hash).time, 250);
    assert.equal(timelines.get(hash).percent, 100);

    assert.equal(await saveExternalProgress(hash, 280, 400), true);
    assert.equal(writes.mock.callCount(), 2);
    assert.equal(writes.mock.calls[1].arguments[5].viewed, true);
    assert.equal(writes.mock.calls[1].arguments[6], '"recovered"');
  });

  it('shows a newer exact file position during confirmation of a lost estimate response', async () => {
    let file = saved;
    let title!: TitleProgress;
    mock.method(TorstApi, 'getTorrentProgress', async () => [file]);
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    const write = mock.method(TorstApi, 'saveTitleEstimate', async (
      _instance: TorstInstance, _profile: string, titleKey: string, _torrent: string, fileId: string, update: ProgressUpdate,
    ) => {
      if (title) throw new TorstApiError('Progress changed', 412);
      title = { ...saved, ...update, file_id: fileId, title_key: titleKey, torrent_id: 'trr_one', updated_at: '2026-10-25T20:45:00Z' };
      throw new NetworkError('Lost response');
    });
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    assert.equal(await saveExternalProgress(hash, 140, 400), false);

    let finish!: (titles: TitleProgress[]) => void;
    let started!: () => void;
    const titleReadStarted = new Promise<void>(resolve => { started = resolve; });
    mock.method(TorstApi, 'getTitleProgress', () => new Promise<TitleProgress[]>(resolve => { finish = resolve; started(); }));
    const result = saveExternalProgress(hash, 140, 400);
    await titleReadStarted;
    file = { ...saved, position_seconds: 250, updated_at: '2026-10-25T20:46:00Z' };
    finish([title]);
    assert.equal(await result, true);
    assert.equal(write.mock.callCount(), 2);
    assert.equal(timelines.get(hash).time, 250);
  });

  for (const source of ['title', 'file']) {
    it(`keeps ${source} progress updated during external playback`, async () => {
      const save = TorstApi.saveTitleProgress;
      await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
      const newer = { ...saved, completion_ratio: 0.75, position_seconds: 300, updated_at: '2026-10-25T20:45:00Z' };
      if (source === 'title') {
        mock.method(TorstApi, 'getTitleProgress', async () => [{
          ...newer, file_id: 'fil_other', title_key: 'tmdb-movie-123', torrent_id: 'trr_other',
        }]);
      } else {
        mock.method(TorstApi, 'getTorrentProgress', async () => [newer]);
      }
      const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
      const estimate = mock.method(TorstApi, 'saveTitleEstimate', async () => { throw new TorstApiError('Progress changed', 412); });
      assert.equal(await saveExternalProgress(hash, 140, 400), true);
      await PlaybackProgress.flush();
      assert.equal(timelines.get(hash).time, 300);
      assert.equal(estimate.mock.callCount(), 1);
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
      mock.method(TorstApi, 'saveTitleProgress', save);
      report({ duration: 400, time: 180 });
      await PlaybackProgress.flush();
      assert.equal((TorstApi.saveTitleProgress as any).mock.callCount(), 1);
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 1);
    });
  }

  for (const source of ['title', 'file']) {
    it(`does not recreate ${source} progress cleared during external playback`, async () => {
      const title: TitleProgress = { ...saved, title_key: 'tmdb-movie-123', torrent_id: 'trr_one' };
      mock.method(TorstApi, 'getTitleProgress', async () => [title]);
      await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
      if (source === 'title') {
        mock.method(TorstApi, 'getTitleProgress', async () => []);
      } else {
        mock.method(TorstApi, 'getTorrentProgress', async () => []);
      }

      const estimate = mock.method(TorstApi, 'saveTitleEstimate', async () => { throw new TorstApiError('Progress changed', 412); });
      assert.equal(await saveExternalProgress(PlaybackProgress.timelineHash(instance, 'fil_one', 42), 140, 400), true);
      await PlaybackProgress.flush();
      assert.equal(estimate.mock.callCount(), 1);
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    });
  }

  for (const viewed of [false, true]) {
    it(`keeps the viewed state reconciled after a conflict across external recovery (${viewed})`, async () => {
      let file = { ...saved, viewed: !viewed };
      mock.method(TorstApi, 'getTorrentProgress', async () => [file]);
      await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
      const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
      file = { ...saved, updated_at: '2026-10-25T20:45:00Z', viewed };
      mock.method(TorstApi, 'saveTitleEstimate', async () => { throw new TorstApiError('Progress changed', 412); });
      assert.equal(await saveExternalProgress(hash, 140, 400), true);
      assert.equal(timelines.get(hash).percent, viewed ? 100 : 25);

      mock.method(TorstApi, 'readTitleEstimateEtag', async () => '"after-restart"');
      const save = mock.method(TorstApi, 'saveTitleEstimate', async (...args: Parameters<typeof TorstApi.saveTitleEstimate>) => ({
        etag: '"after-save"', progress: { ...file, ...args[5] },
      }));
      assert.equal(await PlaybackProgress.prepareTitleEstimate(timelines.get(hash), () => true, true), false);
      assert.equal(await saveExternalProgress(hash, 180, 400), true);
      assert.equal(save.mock.calls[0].arguments[5].viewed, viewed);
      assert.equal(save.mock.calls[0].arguments[6], '"after-restart"');
    });
  }

  it('discards the completion mark from an estimate after a failed title write', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    const write = TorstApi.saveTitleEstimate;
    mock.method(TorstApi, 'saveTitleEstimate', async () => { throw new TorstApiError('Unavailable', 503); });
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    saveExternalProgress(hash, 390, 400);
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);

    mock.method(TorstApi, 'saveTitleEstimate', write);
    saveExternalProgress(hash, 140, 400);
    await PlaybackProgress.flush();
    const expected = { duration_seconds: 400, position_seconds: 140, viewed: false };
    assert.deepEqual((TorstApi.saveTitleEstimate as any).mock.calls[0].arguments[5], expected);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
  });

  it('skips a title estimate when the combined resource is unavailable', async () => {
    const estimates = mock.method(TorstApi, 'readTitleEstimateEtag', async () => { throw new TorstApiError('Not found', 404); });
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    assert.equal(await saveExternalProgress(hash, 140, 400), true);
    assert.equal(estimates.mock.callCount(), 1);
    assert.equal((TorstApi.saveTitleEstimate as any).mock.callCount(), 0);
    assert.equal((TorstApi.saveTitleProgress as any).mock.callCount(), 0);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    assert.equal(timelines.get(hash).time, saved.position_seconds);
  });

  it('keeps an unseen resume point after an estimate fails the freshness check', async () => {
    mock.method(TorstApi, 'getTorrentProgress', async () => { throw new TorstApiError('Unavailable', 503); });
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    mock.method(TorstApi, 'getTorrentProgress', async () => [saved]);
    mock.method(TorstApi, 'readFileProgress', async (_instance: TorstInstance, profile: string, torrent: string, fileId: string) => {
      try {
        const progress = (await TorstApi.getTorrentProgress(_instance, profile, torrent)).find(file => file.file_id === fileId);
        return { etag: progress ? '"progress-before-save"' : null, progress, torrentId: 'trr_one' };
      } catch (error) {
        if (error instanceof TorstApiError && error.status === 404) return undefined;
        throw error;
      }
    });
    mock.method(TorstApi, 'getTitleProgress', async () => { throw new TorstApiError('Unavailable', 503); });

    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    saveExternalProgress(hash, 140, 400);
    await PlaybackProgress.flush();
    report({ duration: 400, time: 60 });
    await PlaybackProgress.flush();

    assert.equal((TorstApi.saveTitleProgress as any).mock.callCount(), 0);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
  });

  it('accepts a later external estimate after its own earlier progress save', async () => {
    let latest = saved;
    mock.method(TorstApi, 'getTorrentProgress', async () => [latest]);
    const writes = mock.method(TorstApi, 'saveFileProgress', async (_instance: TorstInstance, _profile: string, _hash: string, _file: string, update: ProgressUpdate) => {
      latest = { ...latest, ...update, updated_at: '2026-10-25T20:45:00Z' };
      return latest;
    });
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    saveExternalProgress(hash, 140, 400);
    await PlaybackProgress.flush();
    saveExternalProgress(hash, 200, 400);
    await PlaybackProgress.flush();
    assert.deepEqual(writes.mock.calls.map(call => call.arguments[4].position_seconds), [140, 200]);
  });

  it('chooses the newest exact title or file record without matching a neighboring title', async () => {
    mock.method(TorstApi, 'getTitleProgress', async () => [
      { ...saved, completion_ratio: 0.5, position_seconds: 200, title_key: 'tmdb-movie-123', torrent_id: null, updated_at: '2026-10-24T10:00:00Z' },
      { ...saved, completion_ratio: 0.75, position_seconds: 300, title_key: 'tmdb-movie-1234', torrent_id: null, updated_at: '2026-10-26T10:00:00Z' },
    ]);
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    assert.equal(timelines.get(PlaybackProgress.timelineHash(instance, 'fil_one', 42)).time, 100);
    mock.method(TorstApi, 'getTorrentProgress', async () => []);
    await PlaybackProgress.hydrate(instance, { files: [{ fileId: 'fil_one', length: 1, name: 'Sintel.mkv', path: 'Sintel.mkv' }], hash: 'torrent' }, { id: 123 });
    assert.equal(timelines.get(PlaybackProgress.timelineHash(instance, 'fil_one', 42)).time, 200);
  });

  it('saves player-reported file progress when title progress reads or writes fail', async () => {
    mock.method(TorstApi, 'getTitleProgress', async () => { throw new Error('offline'); });
    mock.method(TorstApi, 'saveTitleProgress', async () => { throw new Error('offline'); });
    await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    assert.equal(timelines.get(PlaybackProgress.timelineHash(instance, 'fil_one', 42)).time, 100);
    report({ duration: 400, time: 200 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 1);
    assert.equal(notices.length, 2);
  });

  it('saves progress after a failed load once the viewed mark is known, keeping it set', async () => {
    let isOffline = true;
    mock.method(TorstApi, 'getTorrentProgress', async () => {
      if (isOffline) throw new Error('offline');
      return [{ ...saved, viewed: true }];
    });
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    report({ duration: 400, time: 120 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0, 'a write must wait until the viewed mark is known');
    isOffline = false;
    report({ duration: 400, time: 150 });
    await PlaybackProgress.flush();
    assert.deepEqual((TorstApi.saveFileProgress as any).mock.calls.map((call: any) => call.arguments[4]), [
      { duration_seconds: 400, position_seconds: 150, viewed: true },
    ]);
  });

  it('keeps a resume point the viewer never saw until playback passes it', async () => {
    let isOffline = true;
    mock.method(TorstApi, 'getTorrentProgress', async () => {
      if (isOffline) throw new Error('offline');
      return [saved];
    });
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    isOffline = false;
    report({ duration: 400, time: 50 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0, 'an earlier position must not replace the unseen resume point');
    report({ duration: 400, time: 120 });
    await PlaybackProgress.flush();
    report({ duration: 400, time: 60 });
    await PlaybackProgress.flush();
    assert.deepEqual((TorstApi.saveFileProgress as any).mock.calls.map((call: any) => call.arguments[4].position_seconds), [120, 60]);
  });

  it('applies the loaded viewed mark to a report received while the deferred load is in flight', async () => {
    let loadCount = 0;
    let finishLoad: (progress: FileProgress[]) => void = () => {};
    mock.method(TorstApi, 'getTorrentProgress', () => {
      loadCount++;
      if (loadCount === 1) return Promise.reject(new Error('offline'));
      return new Promise<FileProgress[]>(resolve => { finishLoad = resolve; });
    });
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    report({ duration: 400, time: 120 });
    report({ duration: 400, time: 130 });
    finishLoad([{ ...saved, viewed: true }]);
    await PlaybackProgress.flush();
    assert.equal(loadCount, 2);
    assert.deepEqual((TorstApi.saveFileProgress as any).mock.calls.map((call: any) => call.arguments[4]), [
      { duration_seconds: 400, position_seconds: 130, viewed: true },
    ]);
  });

  it('saves only reported positions and marks completion at ninety percent', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    report({ duration: 400, time: 360 });
    await PlaybackProgress.flush();
    const call = (TorstApi.saveFileProgress as any).mock.calls[0];
    assert.deepEqual(call.arguments.slice(1), ['prf_one', 'torrent', 'fil_one', { duration_seconds: 400, position_seconds: 360, viewed: true }]);
    report({ duration: 400, time: 20 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.calls[1].arguments[4].viewed, true);
  });

  it('isolates profiles and clears a missing server resume point only in that profile cache', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    const firstKey = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    instance.profileId = 'prf_two';
    mock.method(TorstApi, 'getTorrentProgress', async () => []);
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    const secondKey = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    assert.notEqual(firstKey, secondKey);
    assert.equal(timelines.get(firstKey).time, 100);
    assert.equal(timelines.get(secondKey).time, 0);
    assert.equal(timelines.get(42).time, 150);
    report({ duration: 400, time: 50 }, firstKey);
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
  });

  it('ignores invalid reports, unrelated timelines, and an instance that changed profile', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    for (const road of [{ duration: 0, time: 1 }, { duration: NaN, time: 1 }, { duration: 1000001, time: 1 }, { duration: 100, time: -1 }, { duration: 100, time: Infinity }]) report(road);
    report({ duration: 100, time: 10 }, 'unrelated');
    instance.profileId = 'prf_other';
    report({ duration: 100, time: 10 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
  });

  it('serializes writes and coalesces reports received while a write is in flight', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    let finish: (value: FileProgress) => void = () => {};
    let count = 0;
    const write = mock.method(TorstApi, 'saveFileProgress', async (_instance: TorstInstance, _profile: string, _hash: string, _file: string, value: ProgressUpdate) => {
      if (++count === 1) return new Promise<FileProgress>(resolve => { finish = resolve; });
      return { ...saved, ...value };
    });
    report({ duration: 400, time: 110 });
    report({ duration: 400, time: 120 });
    report({ duration: 400, time: 130 });
    assert.equal(count, 1);
    finish(saved);
    await PlaybackProgress.flush();
    assert.equal(count, 2);
    assert.equal(write.mock.calls[1].arguments[4].position_seconds, 130);
  });

  it('does not apply an old response after the selected profile changes', async () => {
    let finish: (value: FileProgress[]) => void = () => {};
    mock.method(TorstApi, 'getTorrentProgress', () => new Promise<FileProgress[]>(resolve => { finish = resolve; }));
    const preparing = PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    await new Promise(resolve => setImmediate(resolve));
    const oldKey = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    instance.profileId = 'prf_two';
    finish([saved]);
    await preparing;
    assert.equal(timelines.get(oldKey).time, 0);
    assert.equal(timelines.get(42).time, 150);
  });

  for (const change of ['url', 'profile', 'playback']) {
    it(`suppresses a stale title-progress error after ${change} changes`, async () => {
      let fail!: (error: Error) => void;
      let reads = 0;
      mock.method(TorstApi, 'getTitleProgress', async () => ++reads === 1 ? new Promise<TitleProgress[]>((_resolve, reject) => { fail = reject; }) : []);
      const preparing = PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
      await new Promise(resolve => setImmediate(resolve));
      if (change === 'url') instance.url = 'http://other.test';
      if (change === 'profile') instance.profileId = 'prf_other';
      if (change === 'playback') await PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
      fail(new Error('offline'));
      await preparing;
      assert.deepEqual(notices, []);
    });
  }

  it('does not start a title lookup after the file lookup becomes stale', async () => {
    let finish!: (value: FileProgress[]) => void;
    mock.method(TorstApi, 'getTorrentProgress', () => new Promise<FileProgress[]>(resolve => { finish = resolve; }));
    const preparing = PlaybackProgress.prepare(instance, 'torrent', playlist, { id: 123 });
    await new Promise(resolve => setImmediate(resolve));
    instance.profileId = 'prf_other';
    finish([saved]);
    await preparing;
    assert.equal((TorstApi.getTitleProgress as any).mock.callCount(), 0);
  });

  it('hydrates card progress without replacing the playback write bindings', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    await PlaybackProgress.hydrate(instance, { files: [{ fileId: 'fil_one', length: 1, name: 'Sintel.mkv', path: 'Sintel.mkv' }], hash: 'torrent' });
    report({ duration: 400, time: 110 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 1);
  });

  it('preserves a completion report while an earlier write is still in flight', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    let finish!: (value: FileProgress) => void;
    let count = 0;
    const write = mock.method(TorstApi, 'saveFileProgress', async (_instance: TorstInstance, _profile: string, _hash: string, _file: string, value: ProgressUpdate) => {
      if (++count === 1) return new Promise<FileProgress>(resolve => { finish = resolve; });
      return { ...saved, ...value };
    });
    report({ duration: 400, time: 110 });
    report({ duration: 400, time: 360 });
    report({ duration: 400, time: 20 });
    finish(saved);
    await PlaybackProgress.flush();
    assert.equal(write.mock.calls[1].arguments[4].viewed, true);
  });

  it('waits for pending writes before hydrating and ignores reads older than a new report', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    let finishWrite!: (value: FileProgress) => void;
    mock.method(TorstApi, 'saveFileProgress', () => new Promise<FileProgress>(resolve => { finishWrite = resolve; }));
    report({ duration: 400, time: 110 });
    let finishRead!: (value: FileProgress[]) => void;
    const read = mock.method(TorstApi, 'getTorrentProgress', () => new Promise<FileProgress[]>(resolve => { finishRead = resolve; }));
    const hydrating = PlaybackProgress.hydrate(instance, { files: [{ fileId: 'fil_one', length: 1, name: 'Sintel.mkv', path: 'Sintel.mkv' }], hash: 'torrent' });
    assert.equal(read.mock.callCount(), 0);
    finishWrite({ ...saved, position_seconds: 110 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(read.mock.callCount(), 1);
    const key = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    report({ duration: 400, time: 200 }, key);
    finishRead([saved]);
    await hydrating;
    assert.equal(timelines.get(key).time, 200);
    finishWrite(saved);
    await PlaybackProgress.flush();
  });

  it('keeps playback usable on progress errors and reports a write failure once', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    mock.method(TorstApi, 'saveFileProgress', async () => { throw new Error('offline'); });
    report({ duration: 400, time: 110 });
    await PlaybackProgress.flush();
    report({ duration: 400, time: 120 });
    await PlaybackProgress.flush();
    assert.equal(notices.length, 1);
    mock.method(TorstApi, 'getTorrentProgress', async () => { throw new Error('offline'); });
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    report({ duration: 400, time: 130 });
    await PlaybackProgress.flush();
    assert.equal(notices.length, 2);
    assert.equal(timelines.get(42).time, 150);
  });

  it('preserves a report received just after a card refresh starts', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    let finish!: (value: FileProgress) => void;
    mock.method(TorstApi, 'saveFileProgress', () => new Promise<FileProgress>(resolve => { finish = resolve; }));
    const hydrating = PlaybackProgress.hydrate(instance, { files: [{ fileId: 'fil_one', length: 1, name: 'Sintel.mkv', path: 'Sintel.mkv' }], hash: 'torrent' });
    report({ duration: 400, time: 200 });
    await hydrating;
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    assert.equal(timelines.get(hash).time, 200);
    finish(saved);
    await PlaybackProgress.flush();
  });

  it('ignores background timeline updates and invalidates callbacks from a replaced playback', async () => {
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 42);
    (globalThis as any).Lampa.Timeline.update({ duration: 400, hash, percent: 50, time: 200 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    const oldTimeline = PlaybackProgress.trackTimeline({ handler: (_percent: number, _time: number, _duration: number) => {}, hash });
    await PlaybackProgress.prepare(instance, 'torrent', playlist, {});
    oldTimeline.handler(50, 200, 400);
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    report({ duration: 400, time: 200 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 1);
  });
});
