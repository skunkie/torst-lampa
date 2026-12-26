// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { it } from 'node:test';

import { NetworkError } from '../src/api/http-client';
import { TorstApi, TorstApiError, TorstRequestCanceledError } from '../src/api/torst';
import { FileCheckpointQueue, FileWatch } from '../src/engine/file-checkpoint-queue';
import { ResumeResolver } from '../src/engine/resume-resolver';
import { TitleSaveQueue } from '../src/engine/title-save-queue';
import { TorstInstance } from '../src/types/torst';

const instance: TorstInstance = { authType: 'none', id: 'one', name: 'One', url: 'http://torst.test' };
const progress = { duration_seconds: 400, position_seconds: 120, viewed: false };
const saved = {
  ...progress, completion_ratio: 0.3, file_id: 'fil_one', updated_at: '2026-10-25T10:00:00.000000002Z', viewed_at: null,
};

it('supersedes only earlier reports within the same instance, URL, profile, and title', () => {
  const titles: TitleSaveQueue = new TitleSaveQueue(() => [older, current, newer, ...unrelated]);
  const capture = () => titles.capture(instance, 'profile', 'movie')!;
  const older = { title: capture() };
  const unrelated = [
    { title: titles.capture({ ...instance, id: 'two' }, 'profile', 'movie') },
    { title: titles.capture({ ...instance, url: 'http://other.test' }, 'profile', 'movie') },
    { title: titles.capture(instance, 'other', 'movie') },
    { title: titles.capture(instance, 'profile', 'series') },
  ];
  const current = { title: capture() };
  const newer = { title: capture() };
  titles.supersede(current.title);
  assert.equal(older.title, undefined);
  assert.ok(current.title);
  assert.ok(newer.title);
  assert.ok(unrelated.every(report => report.title));
});

it('serializes only matching titles and rechecks ownership after a failed request', async t => {
  const titles = new TitleSaveQueue(() => []);
  const title = titles.capture(instance, 'profile', 'movie')!;
  let fail!: (error: Error) => void;
  const earlier = titles.estimate(title, () => new Promise<boolean>((_, reject) => { fail = reject; }));
  const write = t.mock.method(TorstApi, 'saveTitleProgress', async () => { throw new Error('unexpected write'); });
  let current = true;
  const later = titles.save(instance, 'profile', title, 'hash', 'fil_one', progress, () => current);
  current = false;
  assert.equal(await titles.estimate(titles.capture(instance, 'other', 'movie')!, async () => true), true);
  assert.ok(titles.pending(title.scope, true));
  fail(new Error('offline'));
  await assert.rejects(earlier, /offline/);
  await assert.rejects(later, TorstRequestCanceledError);
  assert.equal(write.mock.callCount(), 0);
  assert.equal(titles.busy, false);
});

for (const lostReply of [false, true]) {
  it(`retains a canceled checkpoint only after an ambiguous attempt (lost reply: ${lostReply})`, async t => {
    const files = new FileCheckpointQueue(new TitleSaveQueue(() => []), () => assert.fail('unexpected title failure'));
    const watch: FileWatch = {
      fileId: 'fil_one',
      fileSnapshot: { progress: null, revision: 'a'.repeat(32), temporary: false, torrentId: 'trr_one' },
      instance, instanceUrl: instance.url, isViewed: false, profileId: 'profile', torrentHash: 'first',
    };
    let current = true;
    let recovering = false;
    let attempts = 0;
    const write = t.mock.method(TorstApi, 'saveFileProgress', async (...args: Parameters<typeof TorstApi.saveFileProgress>) => {
      if (recovering) return { ...saved, ...args[4], revision: 'b'.repeat(32) };
      if (lostReply && ++attempts === 1) throw new NetworkError('Lost response');
      current = false;
      assert.equal(args[5].canWrite?.(), false);
      throw new TorstRequestCanceledError();
    });
    const completion = { ...progress, position_seconds: 396, viewed: true };
    await assert.rejects(files.saveCheckpoint(watch, completion, () => current), TorstRequestCanceledError);
    assert.equal(files.busy, lostReply);
    current = recovering = true;
    await files.recover(instance, watch.profileId, 'first', watch.fileId, undefined, () => current, new AbortController().signal, new Set());
    assert.equal(write.mock.callCount(), lostReply ? 3 : 1);
    for (const call of write.mock.calls) {
      assert.equal(call.arguments[5].checkpointId, write.mock.calls[0].arguments[5].checkpointId);
      assert.equal(call.arguments[5].expectedRevision, 'a'.repeat(32));
      assert.deepEqual(call.arguments[4], completion);
    }
    assert.equal(files.busy, false);
  });
}

for (const duringRecovery of [false, true]) {
  it(`keeps a file successor when another release supersedes its title (during recovery: ${duringRecovery})`, async t => {
    const titles: TitleSaveQueue = new TitleSaveQueue(() => files.queuedReports());
    const files = new FileCheckpointQueue(titles, () => assert.fail('unexpected title failure'));
    const watch: FileWatch = {
      fileId: 'fil_one',
      fileSnapshot: { progress: null, revision: 'a'.repeat(32), temporary: true, torrentId: 'trr_one' },
      instance, instanceUrl: instance.url, isViewed: false, profileId: 'profile', torrentHash: 'first',
    };
    const title = titles.capture(instance, watch.profileId, 'movie')!;
    let available = false;
    const write = t.mock.method(TorstApi, 'saveFileProgress', async (...args: Parameters<typeof TorstApi.saveFileProgress>) => {
      if (!available) throw new TorstApiError('Conflict', 409);
      return { ...saved, ...args[4], revision: 'b'.repeat(32) };
    });
    const titleWrite = t.mock.method(TorstApi, 'saveTitleProgress', async () => { throw new Error('unexpected write'); });
    const current = () => true;
    await assert.rejects(files.saveCheckpoint(watch, progress, current), TorstApiError);
    const completion = { ...progress, position_seconds: 396, viewed: true };
    await assert.rejects(files.confirmBeforeSave(watch, { progress: completion, title }, current), TorstApiError);
    const supersede = () => titles.supersede(titles.capture(instance, watch.profileId, 'movie')!);
    if (duringRecovery) {
      const unsubscribe = files.onFileSaved(() => {
        unsubscribe();
        supersede();
      });
    } else supersede();
    available = true;
    assert.ok(await files.recover(instance, watch.profileId, 'first', watch.fileId, title.scope, current, new AbortController().signal, new Set()));
    const calls = write.mock.calls.map(call => call.arguments);
    assert.equal(calls[2][5].checkpointId, calls[0][5].checkpointId);
    assert.notEqual(calls[3][5].checkpointId, calls[0][5].checkpointId);
    assert.equal(calls[3][5].expectedRevision, 'b'.repeat(32));
    assert.deepEqual(calls[3][4], completion);
    assert.equal(titleWrite.mock.callCount(), 0);
    assert.equal(files.busy, false);
  });
}

it('observes the estimate before reading the active snapshot and compares submillisecond timestamps', async t => {
  const resume = new ResumeResolver(() => assert.fail('unexpected title read failure'));
  const reads: string[] = [];
  t.mock.method(TorstApi, 'readTitleEstimateEtag', async () => { reads.push('etag'); return '"both"'; });
  t.mock.method(TorstApi, 'readFileProgress', async () => {
    reads.push('snapshot');
    return { progress: saved, revision: 'a'.repeat(32), temporary: false, torrentId: 'trr_one' };
  });
  t.mock.method(TorstApi, 'getTorrentProgress', async () => [{ ...saved, position_seconds: 1 }]);
  t.mock.method(TorstApi, 'getTitleProgress', async () => {
    reads.push('titles');
    return [{ ...saved, position_seconds: 90, title_key: 'movie', torrent_id: null, updated_at: '2026-10-25T10:00:00.000000001Z' }];
  });
  const state = await resume.readProgress(instance, 'profile', 'hash', {
    fileId: 'fil_one', includePlaylist: true, isCurrent: () => true, titleKey: 'movie', titleLookup: 'movie',
  });
  assert.deepEqual(reads, ['etag', 'snapshot', 'titles']);
  assert.equal(state?.estimateEtag, '"both"');
  assert.deepEqual(state.files, [saved]);
  assert.equal(resume.resolveProgress(state.files, state.titles!, 'fil_one', 'movie'), saved);
});
