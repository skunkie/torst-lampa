// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { TorstApi, TorstApiError } from '../src/api/torst';
import { ExternalProgress } from '../src/engine/external-progress';
import { PlaybackFocus } from '../src/engine/playback-focus';
import { PlaybackProgress } from '../src/engine/playback-progress';
import { PlaybackRecovery } from '../src/engine/playback-recovery';
import { playTorrentFile } from '../src/engine/playback-session';
import { resetPlayerPlaylistForTesting } from '../src/engine/player-playlist';
import { InstanceManager } from '../src/instances/instance-manager';
import { FileProgress, FileViewing, ProgressUpdate, TitleProgress, TorstInstance } from '../src/types/torst';
import { PreloadModal } from '../src/ui/preload-modal';
import { captureGlobals } from './support/globals';
import { installEpisodeSwitch } from './support/lampa-episode-switch';
import { installPlayerStorage } from './support/player-storage';
import { createFileProgressSave, createSavedTitleProgress } from './support/torst';

const viewing: FileViewing = { duration_seconds: 400, id: 'vwg_one', links: { self: '/api/v1/torrents/trr_one/files/fil_one/viewings/vwg_one' }, position_seconds: 140, streaming: false };
const saved: FileProgress = { completion_ratio: 0.25, duration_seconds: 400, file_id: 'fil_one', position_seconds: 100, updated_at: '2026-10-30T10:00:00Z', viewed: false, viewed_at: null };
const settle = () => new Promise(resolve => setImmediate(resolve));

describe('external player progress', () => {
  const restoreGlobals = captureGlobals('document', 'Lampa', 'window');
  let browser: EventTarget;
  let page: EventTarget & { visibilityState: string };
  let instance: TorstInstance;
  let activity: object;
  let timelines: Map<number | string, any>;
  let listeners: Map<string, (event: any) => void>;
  let item: LampaPlayerItem;

  // Test overrides are restored in afterEach, before Node removes these fixture mocks.
  beforeEach(context => {
    assert.ok('mock' in context);
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1000 });
    browser = new EventTarget();
    page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    instance = { authType: 'none', id: 'one', name: 'One', url: 'http://torst.test' };
    activity = {};
    timelines = new Map();
    listeners = new Map();
    (globalThis as any).window = browser;
    (globalThis as any).document = page;
    const view = (hash: number | string) => ({
      ...timelines.get(hash), handler: (percent: number, time: number, duration: number) => timelines.set(hash, { duration, hash, percent, time }), hash,
    });
    (globalThis as any).Lampa = {
      Activity: { active: () => activity },
      Noty: { show: () => {} },
      Player: {
        listener: {
          follow: (name: string, callback: (event: any) => void) => {
            const previous = listeners.get(name);
            listeners.set(name, event => { previous?.(event); callback(event); });
          },
          remove: (name: string) => listeners.delete(name),
        },
      },
      Timeline: {
        listener: {
          follow: (name: string, callback: (event: any) => void) => listeners.set(`timeline:${name}`, callback),
          remove: (name: string) => listeners.delete(`timeline:${name}`),
        },
        update: (value: any) => {
          timelines.set(value.hash, { ...value });
          listeners.get('timeline:update')?.({ data: { hash: value.hash, road: value } });
        },
        view,
      },
      Torserver: { parse: () => ({ hash: 'local' }) },
      Utils: { hash: (value: string) => value },
    };
    item = { path: 'Sintel.mkv', timeline: view('local'), torstFileId: 'fil_one' };
    context.mock.method(InstanceManager, 'getInstances', () => [instance]);
    context.mock.method(TorstApi, 'captureTorrentRecovery', async () => { throw new Error('Not captured in this fixture'); });
    context.mock.method(TorstApi, 'getStreamUrl', async () => 'http://torst.test/api/v1/torrents/trr_one/files/fil_one/content?token=playback');
    context.mock.method(TorstApi, 'createFileViewing', async () => viewing);
    context.mock.method(TorstApi, 'getFileViewing', async () => viewing);
    context.mock.method(TorstApi, 'deleteFileViewing', async () => {});
    context.mock.method(TorstApi, 'getTorrentProgress', async () => [saved]);
    context.mock.method(TorstApi, 'readFileProgress', async (_instance: TorstInstance, profile: string, torrent: string, fileId: string) => {
      try {
        const progress = (await TorstApi.getTorrentProgress(_instance, profile, torrent)).find(file => file.file_id === fileId);
        return { progress: progress ?? null, revision: 'a'.repeat(32), temporary: false, torrentId: 'trr_one' };
      } catch (error) {
        if (error instanceof TorstApiError && error.status === 404) return undefined;
        throw error;
      }
    });
    context.mock.method(TorstApi, 'getTitleProgress', async () => []);
    context.mock.method(TorstApi, 'readTitleEstimateEtag', async () => '"combined-before"');
    context.mock.method(TorstApi, 'saveTitleEstimate', async (_instance: TorstInstance, _profile: string, _title: string, _hash: string, _file: string, progress: ProgressUpdate) => ({
      etag: '"combined-after"', progress: { ...saved, ...progress },
    }));
    context.mock.method(TorstApi, 'saveFileProgress', createFileProgressSave(saved));
    context.mock.method(TorstApi, 'saveTitleProgress', async (...args: Parameters<typeof TorstApi.saveTitleProgress>) => createSavedTitleProgress(saved, ...args));
  });

  afterEach(() => {
    PlaybackRecovery.resetForTesting();
    ExternalProgress.resetForTesting();
    PlaybackFocus.resetForTesting();
    resetPlayerPlaylistForTesting();
    PlaybackProgress.resetForTesting();
    mock.reset();
    restoreGlobals();
  });

  const arm = () => {
    ExternalProgress.bind(item, viewing);
    ExternalProgress.arm(instance, [item]);
    listeners.get('external')!(item);
  };
  const returnToLampa = async () => {
    browser.dispatchEvent(new Event('blur'));
    browser.dispatchEvent(new Event('focus'));
    mock.timers.tick(2000);
    await settle();
  };

  const nativePlaylist = () => {
    const lampa = (globalThis as any).Lampa;
    installPlayerStorage(browser, 'http://custom.test');
    lampa.Controller = { toggle: () => {} };
    lampa.Player.callback = () => {};
    mock.method(PreloadModal, 'waitUntilReady', async () => true);
    return installEpisodeSwitch(lampa, (name, event) => listeners.get(name)?.(event));
  };

  it('keeps the serving address through a native episode switch and restores it on exit', async () => {
    const player = nativePlaylist();
    const next = { file_index: 1, path: 'Spring.mkv', torstFileId: 'fil_two' };
    const key = 'torrent_server_other';
    const original = Lampa.Storage.value(key);
    assert.equal(await playTorrentFile(instance, 'torrent', 0, item, [item, next]), true);
    assert.equal(Lampa.Storage.value(key), instance.url);
    const second = player.playlist()[1];
    player.select(second);
    await settle();
    assert.equal(player.current(), second);
    assert.equal(Lampa.Storage.value(key), instance.url);
    listeners.get('destroy')!({});
    assert.equal(Lampa.Storage.value(key), original);
  });

  it('checks that the episode-switch harness rejects missing and copied initial playlist entries', () => {
    const player = nativePlaylist();
    const first = { url: 'http://torst.test/first' };
    const second = { url: 'http://torst.test/second' };
    assert.throws(() => Lampa.Player.play(first), /playlist/);
    Lampa.Player.playlist([first, second]);
    assert.throws(() => Lampa.Player.play({ ...first }), /playlist/);
    Lampa.Player.play(first);
    player.select(second);
    assert.deepEqual(player.launches, [first, second]);
    assert.deepEqual(player.playlist(), [first, second]);
  });

  const useProfile = async () => {
    instance.profileId = 'prf_one';
    await PlaybackProgress.prepare(instance, 'torrent', [item], { id: 123 });
    const hash = PlaybackProgress.timelineHash(instance, 'fil_one', 'local');
    item.timeline = PlaybackProgress.trackTimeline((globalThis as any).Lampa.Timeline.view(hash));
    return hash;
  };

  it('checkpoints a built-in episode near the end before teardown, once per launch', async () => {
    let currentTime = 100;
    (Lampa as any).PlayerVideo = {
      listener: {
        follow: (name: string, callback: (event: any) => void) => listeners.set(name, callback),
        remove: (name: string) => listeners.delete(name),
      },
      video: () => ({ currentTime, duration: 400 }),
    };
    await useProfile();
    const savedFile = mock.fn();
    PlaybackProgress.onFileSaved(savedFile);
    ExternalProgress.arm(instance, [item]);
    listeners.get('start')!(item);
    const update = () => listeners.get('timeupdate')!({ current: 392, duration: 400 });
    update();
    currentTime = 392;
    (item.timeline as any).waiting_for_user = true;
    update();
    (item.timeline as any).waiting_for_user = false;
    assert.equal((TorstApi.saveTitleProgress as any).mock.callCount(), 0);
    update();
    currentTime = 396;
    update();
    listeners.get('destroy')!({});
    update();
    await PlaybackProgress.flush();
    const writes = (TorstApi.saveFileProgress as any).mock.calls;
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].arguments[4], { duration_seconds: 400, position_seconds: 392, viewed: true });
    assert.equal(savedFile.mock.callCount(), 1);
    assert.deepEqual(savedFile.mock.calls[0].arguments, [instance, 'prf_one']);
  });

  it('keeps completion when a player reports 99 percent with a reset position', async () => {
    await useProfile();
    arm();
    (item.timeline as any).handler(99, 0, 400);
    await PlaybackProgress.flush();
    const progress = (TorstApi.saveFileProgress as any).mock.calls[0].arguments[4];
    assert.equal(progress.viewed, true);
  });

  it('adds an isolated viewing ID while keeping the stream playback token', async () => {
    const stream = await ExternalProgress.getStream(instance, 'torrent', { fileId: 'fil_one', index: 0, path: item.path });
    const url = new URL(stream.url);
    assert.equal(url.searchParams.get('token'), 'playback');
    assert.equal(url.searchParams.get('viewing_id'), 'vwg_one');
    assert.equal(stream.viewing, viewing);
    assert.deepEqual((TorstApi.createFileViewing as any).mock.calls[0].arguments.slice(1, 3), ['torrent', { fileId: 'fil_one', index: 0, path: item.path }]);
  });

  it('keeps playback available without repeating a failed viewing creation', async () => {
    mock.method(TorstApi, 'createFileViewing', async () => { throw new Error('reply lost'); });
    const stream = await ExternalProgress.getStream(instance, 'torrent', { fileId: 'fil_one', index: 0 });
    assert.equal(new URL(stream.url).searchParams.has('viewing_id'), false);
    assert.equal((TorstApi.createFileViewing as any).mock.callCount(), 1);
  });

  for (const malformed of [null, {}, { id: '' }, { id: 'vwg_one', links: { self: 'https://other.test/viewing' } }]) {
    it(`keeps the plain stream when the viewing response is malformed (${JSON.stringify(malformed)})`, async () => {
      mock.method(TorstApi, 'createFileViewing', async () => malformed as FileViewing);
      const stream = await ExternalProgress.getStream(instance, 'torrent', { fileId: 'fil_one', index: 0 });
      assert.equal(new URL(stream.url).searchParams.has('viewing_id'), false);
      assert.equal(stream.viewing, undefined);
      assert.equal((TorstApi.createFileViewing as any).mock.callCount(), 1);
    });
  }

  it('releases a viewing created after its instance URL changes', async () => {
    mock.method(TorstApi, 'createFileViewing', async () => { instance.url = 'http://other.test'; return viewing; });
    await assert.rejects(ExternalProgress.getStream(instance, 'torrent', { fileId: 'fil_one', index: 0 }), /settings changed/);
    assert.equal((TorstApi.deleteFileViewing as any).mock.calls[0].arguments[0].url, 'http://torst.test');
  });

  it('saves a return estimate only to the native timeline in local mode', async () => {
    arm();
    await returnToLampa();
    assert.equal(timelines.get('local').time, 140);
    assert.equal(timelines.get('local').percent, 35);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    assert.equal((TorstApi.saveTitleEstimate as any).mock.callCount(), 0);
    assert.equal((TorstApi.deleteFileViewing as any).mock.callCount(), 1);
    await returnToLampa();
    assert.equal((TorstApi.getFileViewing as any).mock.callCount(), 1);
  });

  it('saves only title progress for a catalog estimate in profile mode while preserving native local records', async () => {
    timelines.set('local', { time: 50 });
    const hash = await useProfile();
    arm();
    await returnToLampa();
    assert.equal(timelines.get(hash).time, 140);
    assert.equal(timelines.get('local').time, 50);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    assert.deepEqual((TorstApi.saveTitleEstimate as any).mock.calls[0].arguments.slice(1, 6), ['prf_one', 'tmdb-movie-123', 'torrent', 'fil_one', { duration_seconds: 400, position_seconds: 140, viewed: false }]);
  });

  it('keeps an ended viewing for retry when the title estimate write fails', async () => {
    const hash = await useProfile();
    const failedWrite = mock.method(TorstApi, 'saveTitleEstimate', async () => { throw new TorstApiError('Unavailable', 503); });
    arm();
    await returnToLampa();
    assert.equal(failedWrite.mock.callCount(), 1);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    assert.equal(timelines.get(hash).time, saved.position_seconds);
    assert.equal((TorstApi.deleteFileViewing as any).mock.callCount(), 0);
    failedWrite.mock.restore();
    browser.dispatchEvent(new Event('focus'));
    mock.timers.tick(2000);
    await settle();
    assert.equal(timelines.get(hash).time, 140);
    assert.equal((TorstApi.deleteFileViewing as any).mock.callCount(), 1);
  });

  it('retries the final estimate when Lampa was hidden during conflict refresh', async () => {
    const hash = await useProfile();
    const write = mock.method(TorstApi, 'saveTitleEstimate', async () => { throw new TorstApiError('Progress changed', 412); });
    let finish!: (records: Awaited<ReturnType<typeof TorstApi.getTitleProgress>>) => void;
    const pendingRead = mock.method(TorstApi, 'getTitleProgress', () => new Promise(resolve => { finish = resolve; }));
    arm();
    await returnToLampa();
    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    finish([]);
    await settle();
    assert.equal(write.mock.callCount(), 1);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    assert.equal((TorstApi.deleteFileViewing as any).mock.callCount(), 0);

    pendingRead.mock.restore();
    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    mock.timers.tick(2000);
    await settle();
    assert.equal(write.mock.callCount(), 2);
    assert.equal(timelines.get(hash).time, saved.position_seconds);
    assert.equal((TorstApi.deleteFileViewing as any).mock.callCount(), 1);
  });

  it('saves direct Android timeline reports to the profile and preserves them over viewing estimates', async () => {
    const timelineHash = await useProfile();
    arm();
    (globalThis as any).Lampa.Timeline.update({ duration: 400, hash: timelineHash, percent: 50, time: 200 });
    mock.timers.tick(2000);
    await settle();
    assert.equal(timelines.get(timelineHash).time, 200);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 1);
    assert.equal((TorstApi.saveFileProgress as any).mock.calls[0].arguments[4].position_seconds, 200);
    assert.equal((TorstApi.saveTitleProgress as any).mock.calls[0].arguments[5].position_seconds, 200);
  });

  it('saves a late Android report after the viewing fallback has completed', async () => {
    const timelineHash = await useProfile();
    arm();
    await returnToLampa();
    assert.equal(ExternalProgress.isTracked(item), false);
    (globalThis as any).Lampa.Timeline.update({ duration: 400, hash: timelineHash, percent: 50, time: 200 });
    await PlaybackProgress.flush();
    const calls = (TorstApi.saveFileProgress as any).mock.calls;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].arguments[4].position_seconds, 200);
  });

  for (const viewingState of ['missing', 'expired']) {
    it(`saves a late Android report when its viewing is ${viewingState}`, async () => {
      const timelineHash = await useProfile();
      arm();
      if (viewingState === 'missing') ExternalProgress.bind(item);
      else mock.method(TorstApi, 'getFileViewing', async () => { throw new TorstApiError('Viewing expired', 404); });
      await returnToLampa();
      (globalThis as any).Lampa.Timeline.update({ duration: 400, hash: timelineHash, percent: 50, time: 200 });
      await PlaybackProgress.flush();
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 1);
      assert.equal((TorstApi.saveFileProgress as any).mock.calls[0].arguments[4].position_seconds, 200);
    });
  }

  for (const change of ['navigation', 'profile', 'url', 'credentials', 'removed']) {
    it(`discards a late Android report after ${change} changes`, async () => {
      const timelineHash = await useProfile();
      arm();
      await returnToLampa();
      if (change === 'navigation') activity = {};
      if (change === 'profile') instance.profileId = 'prf_other';
      if (change === 'url') instance.url = 'http://other.test';
      if (change === 'credentials') instance.password = 'different';
      if (change === 'removed') mock.method(InstanceManager, 'getInstances', () => []);
      (globalThis as any).Lampa.Timeline.update({ duration: 400, hash: timelineHash, percent: 50, time: 200 });
      await PlaybackProgress.flush();
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
      assert.equal((TorstApi.saveTitleEstimate as any).mock.callCount(), 1);
      assert.equal((TorstApi.saveTitleProgress as any).mock.callCount(), 0);
    });
  }

  it('saves Android reports for another episode in the handed-over playlist', async () => {
    instance.profileId = 'prf_one';
    (Lampa as any).Platform = { is: (platform: string) => platform === 'android' };
    const nextPlaylistItem = { path: 'Spring.mkv', torstFileId: 'fil_two' };
    await PlaybackProgress.prepare(instance, 'torrent', [item, nextPlaylistItem], { id: 123 });
    const timelineHash = PlaybackProgress.timelineHash(instance, 'fil_two', 'second');
    const nextPlayerItem = { ...nextPlaylistItem, timeline: (globalThis as any).Lampa.Timeline.view(timelineHash) };
    ExternalProgress.bind(item, viewing);
    ExternalProgress.arm(instance, [item, nextPlayerItem]);
    listeners.get('external')!(item);
    (globalThis as any).Lampa.Timeline.update({ duration: 400, hash: timelineHash, percent: 50, time: 200 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.calls[0].arguments[3], 'fil_two');
    assert.equal((TorstApi.saveFileProgress as any).mock.calls[0].arguments[4].position_seconds, 200);
  });

  for (const hasMeasuredReturn of [false, true]) {
    it(`ignores direct reports after built-in playback replaces an external launch (return measured: ${hasMeasuredReturn})`, async () => {
      const timelineHash = await useProfile();
      arm();
      if (hasMeasuredReturn) await returnToLampa();
      const previousSaveCount = (TorstApi.saveFileProgress as any).mock.callCount();
      listeners.get('create')!({ data: item });
      (globalThis as any).Lampa.Timeline.update({ duration: 400, hash: timelineHash, percent: 50, time: 200 });
      await PlaybackProgress.flush();
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), previousSaveCount);
    });
  }

  it('discards late native reports after tracking is canceled', async () => {
    const timelineHash = await useProfile();
    arm();
    await returnToLampa();
    ExternalProgress.cancel();
    (globalThis as any).Lampa.Timeline.update({ duration: 400, hash: timelineHash, percent: 50, time: 200 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    assert.equal((TorstApi.saveTitleEstimate as any).mock.callCount(), 1);
  });

  it('does not treat server timeline hydration as an Android position report', async () => {
    const timelineHash = await useProfile();
    arm();
    await PlaybackProgress.hydrate(instance, { files: [{ fileId: 'fil_one', length: 100, name: 'Sintel.mkv', path: 'Sintel.mkv' }], hash: 'torrent' }, { id: 123 });
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    await returnToLampa();
    assert.equal(timelines.get(timelineHash).time, 140);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    assert.equal((TorstApi.saveTitleEstimate as any).mock.callCount(), 1);
  });

  it('preserves completed Android reports whose resume time was reset to zero', async () => {
    const timelineHash = await useProfile();
    arm();
    (globalThis as any).Lampa.Timeline.update({ duration: 400, hash: timelineHash, percent: 100, time: 0 });
    await PlaybackProgress.flush();
    const progress = (TorstApi.saveFileProgress as any).mock.calls[0].arguments[4];
    assert.equal(progress.position_seconds, 400);
    assert.equal(progress.viewed, true);
  });

  it('ignores unrelated, invalid, and stale direct timeline updates', async () => {
    const timelineHash = await useProfile();
    arm();
    const updateTimeline = (globalThis as any).Lampa.Timeline.update;
    updateTimeline({ duration: 400, hash: 'other', time: 200 });
    updateTimeline({ duration: 0, hash: timelineHash, time: 200 });
    activity = {};
    updateTimeline({ duration: 400, hash: timelineHash, time: 200 });
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
  });

  it('ignores incomplete native timeline events', async () => {
    await useProfile();
    arm();
    const handleTimelineUpdate = listeners.get('timeline:update')!;
    for (const event of [{}, { data: {} }, { data: { hash: (item.timeline as any).hash } }, { data: { road: {} } }]) {
      assert.doesNotThrow(() => handleTimelineUpdate(event));
    }
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
  });

  it('drops exact positions when tracking is canceled', () => {
    arm();
    (item.timeline as any).handler(50, 200, 400);
    assert.deepEqual(ExternalProgress.getReportedPosition(item), { durationSeconds: 400, positionSeconds: 200 });
    ExternalProgress.cancel();
    assert.equal(ExternalProgress.getReportedPosition(item), undefined);
  });

  it('does not reuse exact positions or stale handlers when the same playlist is rearmed', () => {
    arm();
    const handlePreviousTimeline = (item.timeline as any).handler;
    handlePreviousTimeline(50, 200, 400);
    ExternalProgress.arm(instance, [item]);
    assert.equal(ExternalProgress.getReportedPosition(item), undefined);
    handlePreviousTimeline(75, 300, 400);
    assert.equal(ExternalProgress.getReportedPosition(item), undefined);
    (item.timeline as any).handler(25, 100, 400);
    assert.deepEqual(ExternalProgress.getReportedPosition(item), { durationSeconds: 400, positionSeconds: 100 });
  });

  it('does not expose exact positions after leaving the playback activity', () => {
    arm();
    (item.timeline as any).handler(50, 200, 400);
    activity = {};
    assert.equal(ExternalProgress.getReportedPosition(item), undefined);
  });

  for (const change of ['navigation', 'cancellation', 'playback', 'credentials']) {
    it(`ignores a stale item handler (${change})`, async () => {
      await useProfile();
      arm();
      const handlePreviousTimeline = (item.timeline as any).handler;
      if (change === 'navigation') activity = {};
      if (change === 'cancellation') ExternalProgress.cancel();
      if (change === 'playback') ExternalProgress.arm(instance, [item]);
      if (change === 'credentials') instance.password = 'different';
      handlePreviousTimeline(50, 200, 400);
      await PlaybackProgress.flush();
      assert.equal(timelines.get((item.timeline as any).hash).time, 100);
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
      assert.equal((TorstApi.saveTitleProgress as any).mock.callCount(), 0);
    });
  }

  it('keeps the last exact position available while accepting late native reports', async () => {
    arm();
    (globalThis as any).Lampa.Timeline.update({ duration: 400, hash: 'local', percent: 50, time: 200 });
    mock.timers.tick(2000);
    await settle();
    assert.equal(ExternalProgress.isTracked(item), false);
    assert.deepEqual(ExternalProgress.getReportedPosition(item), { durationSeconds: 400, positionSeconds: 200 });
    (globalThis as any).Lampa.Timeline.update({ duration: 400, hash: 'local', percent: 75, time: 300 });
    assert.deepEqual(ExternalProgress.getReportedPosition(item), { durationSeconds: 400, positionSeconds: 300 });
  });

  it('waits for an exact report during the return grace period and preserves it', async () => {
    await useProfile();
    arm();
    browser.dispatchEvent(new Event('blur'));
    browser.dispatchEvent(new Event('focus'));
    (item.timeline as any).handler(50, 200, 400);
    mock.timers.tick(2000);
    await settle();
    assert.equal(timelines.get((item.timeline as any).hash).time, 200);
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 1);
    assert.equal((TorstApi.saveFileProgress as any).mock.calls[0].arguments[4].position_seconds, 200);
  });

  it('does not suppress the fallback for an invalid player report', async () => {
    arm();
    (item.timeline as any).handler(0, 100, 1000001);
    await returnToLampa();
    assert.equal(timelines.get('local').time, 140);
  });

  it('recognizes numeric position strings as an exact report', async () => {
    await useProfile();
    arm();
    (item.timeline as any).handler(50, '200', '400');
    await returnToLampa();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 1);
    assert.equal((TorstApi.saveFileProgress as any).mock.calls[0].arguments[4].position_seconds, 200);
  });

  it('starts fallback tracking anew when an item launches externally again', async () => {
    arm();
    (item.timeline as any).handler(50, 200, 400);
    listeners.get('external')!(item);
    await returnToLampa();
    assert.equal(timelines.get('local').time, 140);
  });

  it('discards the previous return measurement while a new playback is preloading', async () => {
    arm();
    let finishRead!: (value: FileViewing) => void;
    mock.method(TorstApi, 'getFileViewing', () => new Promise<FileViewing>(resolve => { finishRead = resolve; }));
    await returnToLampa();
    let finishPreload!: (value: boolean) => void;
    mock.method(PreloadModal, 'waitUntilReady', () => new Promise<boolean>(resolve => { finishPreload = resolve; }));
    (globalThis as any).Lampa.Storage = { field: () => 'continue' };
    const starting = playTorrentFile(instance, 'torrent', 0, item, [item]);
    await settle();
    finishRead(viewing);
    await settle();
    assert.equal(timelines.size, 0);
    finishPreload(false);
    assert.equal(await starting, false);
  });

  it('preserves an exact report delivered while the viewing read is pending', async () => {
    arm();
    let finish!: (value: FileViewing) => void;
    mock.method(TorstApi, 'getFileViewing', () => new Promise<FileViewing>(resolve => { finish = resolve; }));
    await returnToLampa();
    (item.timeline as any).handler(50, 200, 400);
    finish(viewing);
    await settle();
    assert.equal(timelines.get('local').time, 200);
  });

  for (const values of [
    { duration_seconds: null, position_seconds: null },
    { duration_seconds: 400, position_seconds: 5 },
    { duration_seconds: 400, position_seconds: -1 },
    { duration_seconds: 0, position_seconds: 100 },
    { duration_seconds: 400, position_seconds: 500 },
    { duration_seconds: NaN, position_seconds: 100 },
  ]) {
    it(`leaves progress unchanged for an unusable viewing (${JSON.stringify(values)})`, async () => {
      mock.method(TorstApi, 'getFileViewing', async () => ({ ...viewing, ...values }));
      arm();
      await returnToLampa();
      assert.equal(timelines.has('local'), false);
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    });
  }

  it('marks completion at ninety percent in both modes', async () => {
    mock.method(TorstApi, 'getFileViewing', async () => ({ ...viewing, position_seconds: 360 }));
    arm();
    await returnToLampa();
    assert.equal(timelines.get('local').percent, 100);
    assert.equal(timelines.get('local').time, 0);
    await useProfile();
    arm();
    await returnToLampa();
    assert.equal((TorstApi.saveTitleEstimate as any).mock.calls[0].arguments[5].viewed, true);
  });

  it('lets a late exact report correct an estimated completion mark', async () => {
    await useProfile();
    mock.method(TorstApi, 'getFileViewing', async () => ({ ...viewing, position_seconds: 360 }));
    arm();
    await returnToLampa();
    assert.equal((TorstApi.saveTitleEstimate as any).mock.calls[0].arguments[5].viewed, true);
    (item.timeline as any).handler(50, 200, 400);
    await PlaybackProgress.flush();
    const corrected = (TorstApi.saveFileProgress as any).mock.calls[0].arguments[4];
    assert.equal(corrected.position_seconds, 200);
    assert.equal(corrected.viewed, false);
  });

  it('preserves an estimated completion mark across later fallback saves', async () => {
    let savedTitle: TitleProgress | undefined;
    mock.method(TorstApi, 'getTitleProgress', async () => savedTitle ? [savedTitle] : []);
    mock.method(TorstApi, 'saveTitleEstimate', async (_instance: TorstInstance, _profile: string, titleKey: string, _hash: string, fileId: string, progress: ProgressUpdate) => {
      savedTitle = { ...saved, ...progress, file_id: fileId, title_key: titleKey, torrent_id: 'trr_one' };
      return { etag: '"combined-after"', progress: savedTitle };
    });
    await useProfile();
    let position = 360;
    mock.method(TorstApi, 'getFileViewing', async () => ({ ...viewing, position_seconds: position, streaming: true }));
    arm();
    await returnToLampa();
    position = 200;
    await returnToLampa();
    assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    const calls = (TorstApi.saveTitleEstimate as any).mock.calls;
    assert.equal(calls.length, 2);
    assert.equal(calls[0].arguments[5].viewed, true);
    assert.equal(calls[1].arguments[5].viewed, true);
    assert.equal(calls[1].arguments[5].position_seconds, 200);
    assert.equal(calls[1].arguments[6], '"combined-after"');
    (item.timeline as any).handler(50, 200, 400);
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.calls[0].arguments[4].viewed, false);
    assert.equal((TorstApi.saveTitleProgress as any).mock.calls[0].arguments[5].viewed, false);
  });

  it('keeps an existing server viewed mark when an exact report replaces an estimate', async () => {
    mock.method(TorstApi, 'getTorrentProgress', async () => [{ ...saved, viewed: true }]);
    await useProfile();
    arm();
    await returnToLampa();
    (item.timeline as any).handler(50, 200, 400);
    await PlaybackProgress.flush();
    assert.equal((TorstApi.saveFileProgress as any).mock.calls[0].arguments[4].viewed, true);
  });

  it('measures later returns while the same external stream is still open', async () => {
    const read = mock.method(TorstApi, 'getFileViewing', async () => ({ ...viewing, streaming: true }));
    arm();
    await returnToLampa();
    assert.equal((TorstApi.deleteFileViewing as any).mock.callCount(), 0);
    await returnToLampa();
    assert.equal(read.mock.callCount(), 2);
  });

  for (const change of ['profile', 'url', 'navigation', 'playback', 'removed']) {
    it(`discards a delayed estimate after ${change} changes`, async () => {
      let instances = [instance];
      mock.method(InstanceManager, 'getInstances', () => instances);
      arm();
      let finish!: (value: FileViewing) => void;
      mock.method(TorstApi, 'getFileViewing', () => new Promise<FileViewing>(resolve => { finish = resolve; }));
      await returnToLampa();
      if (change === 'profile') instance.profileId = 'prf_other';
      if (change === 'url') instance.url = 'http://other.test';
      if (change === 'navigation') activity = {};
      if (change === 'playback') listeners.get('create')!({ data: {} });
      if (change === 'removed') instances = [];
      finish(viewing);
      await settle();
      assert.equal(timelines.has('local'), false);
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
    });
  }

  it('handles visibility returns, duplicate events, and the native exit callback once', async () => {
    arm();
    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    page.visibilityState = 'visible';
    page.dispatchEvent(new Event('visibilitychange'));
    browser.dispatchEvent(new Event('focus'));
    ExternalProgress.handleExit();
    mock.timers.tick(2000);
    await settle();
    assert.equal((TorstApi.getFileViewing as any).mock.callCount(), 1);
  });

  it('does not treat built-in playback as an external return and releases its viewing on exit', async () => {
    ExternalProgress.bind(item, viewing);
    ExternalProgress.arm(instance, [item]);
    await returnToLampa();
    assert.equal((TorstApi.getFileViewing as any).mock.callCount(), 0);
    ExternalProgress.handleExit();
    assert.equal((TorstApi.deleteFileViewing as any).mock.callCount(), 1);
  });

  it('detects a suspended runtime returning without visibility events', async () => {
    arm();
    mock.timers.setTime(11000);
    mock.timers.tick(1000);
    mock.timers.tick(2000);
    await settle();
    assert.equal(timelines.get('local').time, 140);
  });

  it('reads a valid viewing after the external player has been open for more than twelve hours', async () => {
    arm();
    mock.timers.setTime(13 * 60 * 60 * 1000);
    mock.timers.tick(1000);
    mock.timers.tick(2000);
    await settle();
    assert.equal(timelines.get('local').time, 140);
    assert.equal((TorstApi.getFileViewing as any).mock.callCount(), 1);
  });

  for (const hasProfile of [false, true]) {
    it(`connects the player hand-off, focus restoration, and return saving (${hasProfile ? 'Torst profile' : 'local'})`, async () => {
      if (hasProfile) instance.profileId = 'prf_one';
      const lampa = (globalThis as any).Lampa;
      lampa.Storage = { field: () => 'continue' };
      let restored = 0;
      lampa.Controller = { toggle: () => { restored++; } };
      let played!: LampaPlayerItem;
      let playlist: LampaPlayerItem[] = [];
      lampa.Player.playlist = (items: LampaPlayerItem[]) => { playlist = items; };
      lampa.Player.callback = () => {};
      lampa.Player.play = (current: LampaPlayerItem) => {
        played = current;
        listeners.get('create')!({ data: current });
        listeners.get('external')!(current);
      };
      mock.method(PreloadModal, 'waitUntilReady', async () => true);
      assert.equal(await playTorrentFile(instance, 'torrent', 0, item, [item], { id: 123 }), true);
      assert.equal(played, playlist[0]);
      assert.equal(new URL(played.url as string).searchParams.get('viewing_id'), 'vwg_one');
      await returnToLampa();
      assert.equal(restored, 1);
      assert.equal(timelines.get((played.timeline as any).hash).time, 140);
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), 0);
      assert.equal((TorstApi.saveTitleEstimate as any).mock.callCount(), hasProfile ? 1 : 0);
    });
  }

  for (const returnSignal of ['suspension', 'timeline', 'handler']) {
    it(`restores Android file selection and allows replay after a ${returnSignal} return without browser events`, async () => {
      instance.profileId = 'prf_one';
      const lampa = (globalThis as any).Lampa;
      lampa.Storage = { field: () => 'continue' };
      let focusedController = '';
      lampa.Controller = { toggle: (name: string) => { focusedController = name; } };
      let launchCount = 0;
      let playedItem!: LampaPlayerItem;
      lampa.Player.playlist = () => {};
      lampa.Player.callback = () => {};
      lampa.Player.play = (current: LampaPlayerItem) => {
        launchCount++;
        playedItem = current;
        listeners.get('create')!({ data: current });
        listeners.get('external')!(current);
      };
      mock.method(PreloadModal, 'waitUntilReady', async () => true);
      const startPlayback = () => playTorrentFile(instance, 'torrent', 0, item, [item], { id: 123 }, 'modal');
      assert.equal(await startPlayback(), true);
      if (returnSignal === 'suspension') {
        mock.timers.setTime(11000);
        mock.timers.tick(1000);
      } else if (returnSignal === 'timeline') {
        lampa.Timeline.update({ duration: 400, hash: (playedItem.timeline as any).hash, percent: 50, time: 200 });
      } else {
        (playedItem.timeline as any).handler(50, 200, 400);
      }
      mock.timers.tick(2000);
      await settle();
      assert.equal(focusedController, 'modal');
      assert.equal((TorstApi.saveFileProgress as any).mock.callCount(), returnSignal === 'suspension' ? 0 : 1);
      assert.equal((TorstApi.saveTitleEstimate as any).mock.callCount(), returnSignal === 'suspension' ? 1 : 0);
      assert.equal((TorstApi.saveTitleProgress as any).mock.callCount(), returnSignal === 'suspension' ? 0 : 1);
      assert.equal(await startPlayback(), true);
      assert.equal(launchCount, 2);
    });
  }

  for (const change of ['navigation', 'playback', 'profile', 'removed', 'none']) {
    for (const outcome of ['resolved', 'rejected']) {
      it(`handles a ${outcome} lazy episode request (${change})`, async () => {
        const lampa = (globalThis as any).Lampa;
        lampa.Storage = { field: () => 'continue' };
        lampa.Controller = { toggle: () => {} };
        let handed: LampaPlayerItem[] = [];
        lampa.Player.playlist = (items: LampaPlayerItem[]) => { handed = items; };
        lampa.Player.callback = () => {};
        let closed = 0;
        lampa.Player.close = () => { closed++; };
        lampa.Player.play = () => {};
        mock.method(PreloadModal, 'waitUntilReady', async () => true);
        const next = { file_index: 1, path: 'Spring.mkv', torstFileId: 'fil_two' };
        await playTorrentFile(instance, 'torrent', 0, item, [item, next]);
        let finish!: (value: FileViewing) => void;
        let fail!: (error: Error) => void;
        if (outcome === 'resolved') {
          mock.method(TorstApi, 'createFileViewing', () => new Promise<FileViewing>(resolve => { finish = resolve; }));
        } else {
          mock.method(TorstApi, 'getStreamUrl', () => new Promise<string>((_resolve, reject) => { fail = reject; }));
        }
        let launches = 0;
        (handed[1].url as (callback: () => void) => void)(() => { launches++; });
        await settle();
        if (change === 'navigation') activity = {};
        if (change === 'playback') listeners.get('create')!({ data: {} });
        if (change === 'profile') instance.profileId = 'prf_other';
        if (change === 'removed') mock.method(InstanceManager, 'getInstances', () => []);
        const secondViewing = { ...viewing, id: 'vwg_two' };
        if (outcome === 'resolved') finish(secondViewing);
        else fail(new Error('viewing unavailable'));
        await settle();
        assert.equal(launches, change === 'none' && outcome === 'resolved' ? 1 : 0);
        assert.equal(closed, change === 'none' && outcome === 'rejected' ? 1 : 0);
        if (change === 'none' && outcome === 'resolved') assert.equal(new URL(handed[1].url as string).searchParams.get('viewing_id'), 'vwg_two');
        else if (outcome === 'resolved') assert.ok((TorstApi.deleteFileViewing as any).mock.calls.some((call: any) => call.arguments[1] === secondViewing));
      });
    }
  }

  it('observes the incoming ETag after Lampa saves the outgoing file of the same title', async () => {
    instance.profileId = 'prf_one';
    const player = nativePlaylist();
    const next = { file_index: 1, path: 'Spring.mkv', torstFileId: 'fil_two' };
    let etag = '"before-exact"';
    let exact: TitleProgress | undefined;
    const read = mock.method(TorstApi, 'readTitleEstimateEtag', async () => etag);
    mock.method(TorstApi, 'getTitleProgress', async () => exact ? [exact] : []);
    let finishExact!: () => void;
    mock.method(TorstApi, 'saveTitleProgress', async (...args: Parameters<typeof TorstApi.saveTitleProgress>) => {
      await new Promise<void>(resolve => { finishExact = resolve; });
      exact = { ...createSavedTitleProgress(saved, ...args), updated_at: '2026-10-30T10:01:00Z' };
      assert.equal(exact.file_id, 'fil_one');
      assert.equal(exact.position_seconds, 200);
      etag = '"after-exact"';
      return exact;
    });
    mock.method(TorstApi, 'getFileViewing', async () => ({ ...viewing, position_seconds: 300 }));
    const write = mock.method(TorstApi, 'saveTitleEstimate', async (...args: Parameters<typeof TorstApi.saveTitleEstimate>) => {
      if (args[6] !== etag) throw new TorstApiError('Stale ETag', 412);
      return { etag: '"after-estimate"', progress: { ...saved, ...args[5] } };
    });
    await playTorrentFile(instance, 'torrent', 0, item, [item, next], { id: 123 });
    const [outgoing, incoming] = player.playlist();
    Object.assign(outgoing.timeline as object, { duration: 400, percent: 50, time: 200 });
    player.useExternalPlayer();
    player.select(incoming);
    await settle();
    assert.equal(player.launches.length, 1);
    assert.equal(read.mock.callCount(), 1, 'the new observation must wait for the outgoing save');
    assert.ok(finishExact, 'Lampa queued the exact save during teardown');
    finishExact();
    await settle();

    assert.equal(player.launches[1], incoming);
    assert.equal(player.videoParams().track, 1);
    assert.equal(read.mock.callCount(), 2);
    assert.equal((incoming.timeline as any).time, 200);
    await returnToLampa();
    assert.equal(write.mock.callCount(), 1);
    assert.equal(write.mock.calls[0].arguments[4], 'fil_two');
    assert.equal(write.mock.calls[0].arguments[5].position_seconds, 300);
    assert.equal(write.mock.calls[0].arguments[6], '"after-exact"');
  });

  for (const replayInitial of [true, false]) {
    it(`refreshes the viewing and ETag when replaying the ${replayInitial ? 'initial' : 'previously loaded'} episode`, async () => {
      instance.profileId = 'prf_one';
      const player = nativePlaylist();
      let viewingCount = 0;
      mock.method(TorstApi, 'createFileViewing', async () => ({ ...viewing, id: `vwg_${++viewingCount}` }));
      let etag = '"before-replay"';
      mock.method(TorstApi, 'readTitleEstimateEtag', async () => etag);
      const next = { file_index: 1, path: 'Spring.mkv', torstFileId: 'fil_two' };
      await playTorrentFile(instance, 'torrent', 0, item, [item, next], { id: 123 });
      const handed = player.playlist();
      if (!replayInitial) {
        player.select(handed[1]);
        await settle();
      }
      const target = handed[replayInitial ? 0 : 1];
      const oldViewing = ExternalProgress.getViewing(target);
      player.select(handed[replayInitial ? 1 : 0]);
      await settle();
      etag = '"before-external-replay"';
      player.useExternalPlayer();
      const launchCount = player.launches.length;
      assert.equal(typeof target.url, 'string');
      player.select(target);
      assert.equal(player.launches.length, launchCount);
      await settle();
      assert.equal(player.launches.length, launchCount + 1);
      assert.equal(player.launches[launchCount], target);
      assert.notEqual(ExternalProgress.getViewing(target)?.id, oldViewing?.id);
      await returnToLampa();
      const writes = (TorstApi.saveTitleEstimate as any).mock.calls;
      assert.equal(writes.length, 1);
      assert.equal(writes[0].arguments[6], etag);
    });
  }

  it('keeps the player visible while a replay viewing stalls and starts without it at the deadline', async () => {
    instance.profileId = 'prf_one';
    const player = nativePlaylist();
    const next = { file_index: 1, path: 'Spring.mkv', torstFileId: 'fil_two' };
    await playTorrentFile(instance, 'torrent', 0, item, [item, next], { id: 123 });
    const [initial, second] = player.playlist();
    player.select(second);
    await settle();
    assert.equal(player.current(), second);
    let finishViewing!: (value: FileViewing) => void;
    mock.method(TorstApi, 'createFileViewing', () => new Promise<FileViewing>(resolve => { finishViewing = resolve; }));
    player.select(initial);
    await settle();
    assert.equal(player.isLoading(), true);
    mock.timers.tick(1999);
    await settle();
    assert.equal(player.current(), second);
    assert.equal(player.launches.length, 2);
    mock.timers.tick(1);
    await settle();
    assert.equal(player.current(), initial);
    assert.equal(player.launches.length, 3);
    assert.equal(new URL(initial.url as string).searchParams.has('viewing_id'), false);
    const late = { ...viewing, id: 'vwg_late' };
    finishViewing(late);
    await settle();
    assert.equal(ExternalProgress.getViewing(initial), undefined);
    assert.ok((TorstApi.deleteFileViewing as any).mock.calls.some((call: any) => call.arguments[1] === late));
    assert.equal(player.launches.length, 3);
  });

  it('launches at the refresh deadline when the title progress read stalls', async () => {
    instance.profileId = 'prf_one';
    const player = nativePlaylist();
    const next = { file_index: 1, path: 'Spring.mkv', torstFileId: 'fil_two' };
    const nextProgress = { ...saved, file_id: 'fil_two' };
    mock.method(TorstApi, 'getTorrentProgress', async () => [saved, nextProgress]);
    await playTorrentFile(instance, 'torrent', 0, item, [item, next], { id: 123 });
    let finishEtag!: (etag: string) => void;
    let finishTitles!: (titles: TitleProgress[]) => void;
    const readEtag = mock.method(TorstApi, 'readTitleEstimateEtag', () => new Promise<string>(resolve => { finishEtag = resolve; }));
    const readTitles = mock.method(TorstApi, 'getTitleProgress', () => new Promise<TitleProgress[]>(resolve => { finishTitles = resolve; }));
    const entry = player.playlist()[1];
    player.useExternalPlayer();
    player.select(entry);
    await settle();
    mock.timers.tick(1500);
    finishEtag('"fresh"');
    await settle();
    const signal = (readTitles.mock.calls[0].arguments as Parameters<typeof TorstApi.getTitleProgress>)[3];
    assert.ok(signal);
    assert.equal(signal, (readEtag.mock.calls[0].arguments as Parameters<typeof TorstApi.readTitleEstimateEtag>)[5]);
    mock.timers.tick(499);
    await settle();
    assert.equal(player.launches.length, 1);
    mock.timers.tick(1);
    await settle();
    assert.equal(player.launches[1], entry);
    assert.equal(signal.aborted, true);
    finishTitles([{ ...nextProgress, position_seconds: 330, title_key: 'tmdb-movie-123', torrent_id: 'trr_one' }]);
    await settle();
    assert.equal((entry.timeline as any).time, 100);
    await returnToLampa();
    assert.equal((TorstApi.saveTitleEstimate as any).mock.callCount(), 0);
  });

  it('keeps episode viewing IDs and resume points separate', async () => {
    const second: LampaPlayerItem = { path: 'Spring.mkv', timeline: (globalThis as any).Lampa.Timeline.view('second'), torstFileId: 'fil_two' };
    const secondViewing = { ...viewing, id: 'vwg_two', links: { self: '/api/v1/torrents/trr_one/files/fil_two/viewings/vwg_two' } };
    ExternalProgress.bind(item, viewing);
    ExternalProgress.bind(second, secondViewing);
    ExternalProgress.arm(instance, [item, second]);
    listeners.get('external')!(second);
    await returnToLampa();
    assert.equal((TorstApi.getFileViewing as any).mock.calls[0].arguments[1].id, 'vwg_two');
    assert.equal(timelines.has('local'), false);
    assert.equal(timelines.get('second').time, 140);
  });

  it('ignores an earlier episode read after another episode launches', async () => {
    const second: LampaPlayerItem = { path: 'Spring.mkv', timeline: (globalThis as any).Lampa.Timeline.view('second'), torstFileId: 'fil_two' };
    ExternalProgress.bind(item, viewing);
    ExternalProgress.bind(second, { ...viewing, id: 'vwg_two' });
    ExternalProgress.arm(instance, [item, second]);
    listeners.get('external')!(item);
    let finish!: (value: FileViewing) => void;
    mock.method(TorstApi, 'getFileViewing', () => new Promise<FileViewing>(resolve => { finish = resolve; }));
    await returnToLampa();
    listeners.get('external')!(second);
    finish(viewing);
    await settle();
    assert.equal(timelines.size, 0);
  });

  it('does not delete a viewing that an abandoned external player may still stream', async () => {
    arm();
    mock.method(TorstApi, 'getFileViewing', async () => ({ ...viewing, streaming: true }));
    await returnToLampa();
    listeners.get('create')!({ data: {} });
    assert.equal((TorstApi.deleteFileViewing as any).mock.callCount(), 0);
  });

  it('discards a read completed after the page leaves for the player again', async () => {
    arm();
    let finish!: (value: FileViewing) => void;
    mock.method(TorstApi, 'getFileViewing', () => new Promise<FileViewing>(resolve => { finish = resolve; }));
    await returnToLampa();
    page.visibilityState = 'hidden';
    finish(viewing);
    await settle();
    assert.equal(timelines.size, 0);
  });

  it('does not release the next built-in stream when an earlier external read completes', async () => {
    const next: LampaPlayerItem = { path: 'Spring.mkv', timeline: (globalThis as any).Lampa.Timeline.view('second'), torstFileId: 'fil_two' };
    const nextViewing = { ...viewing, id: 'vwg_two' };
    ExternalProgress.bind(item, viewing);
    ExternalProgress.bind(next, nextViewing);
    ExternalProgress.arm(instance, [item, next]);
    listeners.get('external')!(item);
    let finish!: (value: FileViewing) => void;
    mock.method(TorstApi, 'getFileViewing', () => new Promise<FileViewing>(resolve => { finish = resolve; }));
    await returnToLampa();
    listeners.get('create')!({ data: next });
    finish(viewing);
    await settle();
    assert.equal(timelines.size, 0);
    assert.equal((TorstApi.deleteFileViewing as any).mock.callCount(), 0);
    ExternalProgress.handleExit();
    assert.deepEqual((TorstApi.deleteFileViewing as any).mock.calls.map((call: any) => call.arguments[1].id), ['vwg_two']);
  });

  it('can measure a new external launch while an old launch read is still pending', async () => {
    const next: LampaPlayerItem = { path: 'Spring.mkv', timeline: (globalThis as any).Lampa.Timeline.view('second'), torstFileId: 'fil_two' };
    ExternalProgress.bind(item, viewing);
    ExternalProgress.bind(next, { ...viewing, id: 'vwg_two' });
    ExternalProgress.arm(instance, [item, next]);
    listeners.get('external')!(item);
    let finish!: (value: FileViewing) => void;
    let reads = 0;
    mock.method(TorstApi, 'getFileViewing', async () => ++reads === 1 ? new Promise<FileViewing>(resolve => { finish = resolve; }) : viewing);
    await returnToLampa();
    listeners.get('create')!({ data: next });
    listeners.get('external')!(next);
    await returnToLampa();
    assert.equal(reads, 2);
    assert.equal(timelines.get('second').time, 140);
    finish(viewing);
    await settle();
    assert.equal(timelines.has('local'), false);
  });

  it('keeps a delayed estimate from an earlier launch from using the recovered ETag', async () => {
    await useProfile();
    arm();
    let finish!: (value: FileViewing) => void;
    const pendingRead = mock.method(TorstApi, 'getFileViewing', () => new Promise<FileViewing>(resolve => { finish = resolve; }));
    await returnToLampa();

    mock.method(TorstApi, 'readTitleEstimateEtag', async () => '"recovered"');
    await PlaybackProgress.refreshResume(item.timeline, () => true, true);
    finish(viewing);
    await settle();
    assert.equal((TorstApi.saveTitleEstimate as any).mock.callCount(), 0);

    listeners.get('external')!(item);
    pendingRead.mock.restore();
    await returnToLampa();
    const writes = (TorstApi.saveTitleEstimate as any).mock.calls;
    assert.equal(writes.length, 1);
    assert.equal(writes[0].arguments[6], '"recovered"');
  });

  it('keeps a relaunched viewing while an earlier progress save finishes', async () => {
    await useProfile();
    arm();
    let finish!: (value: Awaited<ReturnType<typeof TorstApi.saveTitleEstimate>>) => void;
    mock.method(TorstApi, 'saveTitleEstimate', () => new Promise<Awaited<ReturnType<typeof TorstApi.saveTitleEstimate>>>(resolve => { finish = resolve; }));
    await returnToLampa();
    listeners.get('external')!(item);
    finish({ etag: '"combined-after"', progress: saved });
    await settle();
    assert.equal((TorstApi.deleteFileViewing as any).mock.callCount(), 0);
    assert.equal(ExternalProgress.isTracked(item), true);
  });

  it('stops tracking a viewing that the instance no longer has', async () => {
    mock.method(TorstApi, 'getFileViewing', async () => { throw new TorstApiError('Viewing expired', 404); });
    arm();
    await returnToLampa();
    await returnToLampa();
    assert.equal((TorstApi.getFileViewing as any).mock.callCount(), 1);
    assert.equal(ExternalProgress.isTracked(item), false);
  });

  it('leaves progress unchanged when the server cannot read the viewing', async () => {
    mock.method(TorstApi, 'getFileViewing', async () => { throw new Error('viewing expired'); });
    arm();
    await returnToLampa();
    assert.equal(timelines.has('local'), false);
  });
});
