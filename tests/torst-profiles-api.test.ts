// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { TorstApi, TorstApiError } from '../src/api/torst';
import { ExternalProgress } from '../src/engine/external-progress';
import { TorstInstance } from '../src/types/torst';
import { createTorstTorrent } from './support/torst';

const instance: TorstInstance = { authType: 'none', id: 'one', name: 'One', url: 'http://torst.test' };
const hash = 'a'.repeat(40);
const torrent = createTorstTorrent({ files: [], hash, id: 'trr_one', name: 'Sintel', retention: 'persisted' });
const progress = { completion_ratio: 0.25, duration_seconds: 400, file_id: 'fil_one', position_seconds: 100, updated_at: '2026-10-25T10:00:00Z', viewed: false, viewed_at: null };
const checkpoint = { checkpointId: 'a'.repeat(32), expectedRevision: 'b'.repeat(32), temporary: false, torrentId: 'trr_one' };
const committed = { ...progress, revision: 'c'.repeat(32) };
const json = (value: unknown, status = 200, headers = {}) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json', ...headers }, status });

describe('Torst profiles and progress API', () => {
  const originalFetch = globalThis.fetch;
  const originalLampa = (globalThis as any).Lampa;
  beforeEach(() => {
    TorstApi.resetForTesting();
    (globalThis as any).Lampa = {};
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    (globalThis as any).Lampa = originalLampa;
  });

  it('follows profile cursors and creates a profile with a JSON name', async () => {
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (options?.method === 'POST') {
        assert.deepEqual(JSON.parse(String(options.body)), { name: 'Sam' });
        return json({ id: 'prf_sam', kind: 'person', name: 'Sam' }, 201);
      }
      return url.searchParams.has('cursor')
        ? json({ items: [{ id: 'prf_sam', kind: 'person', name: 'Sam' }], links: {} })
        : json({ items: [{ id: 'prf_alex', kind: 'person', name: 'Alex' }], links: { next: '/api/v1/profiles?cursor=next' } });
    };
    assert.deepEqual((await TorstApi.getProfiles(instance)).map(profile => profile.id), ['prf_alex', 'prf_sam']);
    assert.equal((await TorstApi.createProfile(instance, 'Sam')).id, 'prf_sam');
  });

  it('renames against the profile ETag and uses the normalized PATCH response', async () => {
    const methods: string[] = [];
    globalThis.fetch = async (input, options) => {
      assert.equal(new URL(String(input)).pathname, '/api/v1/profiles/prf_one');
      methods.push(options?.method || 'GET');
      if (options?.method === 'PATCH') {
        assert.equal((options.headers as Record<string, string>)['If-Match'], '"profile-v1"');
        assert.equal((options.headers as Record<string, string>)['Content-Type'], 'application/merge-patch+json');
        assert.deepEqual(JSON.parse(String(options.body)), { name: 'Sam' });
        return json({ id: 'prf_one', kind: 'person', name: 'Normalized Name' });
      }
      assert.equal(methods.length, 1, 'a successful rename must not require another read');
      return json({ id: 'prf_one', kind: 'person', name: 'Alex' }, 200, { ETag: '"profile-v1"' });
    };
    assert.equal((await TorstApi.renameProfile(instance, 'prf_one', 'Sam')).name, 'Normalized Name');
    assert.deepEqual(methods, ['GET', 'PATCH']);
  });

  it('uses the ETag from a 201 create for the next guarded update', async () => {
    const titleKey = 'tmdb-movie-123';
    const titlePath = `/api/v1/profiles/prf_one/title-progress/${titleKey}`;
    const resource = `${titlePath}/estimates/${hash}/fil_one`;
    const update = { duration_seconds: 400, position_seconds: 140, viewed: false };
    const headers = {
      'Cache-Control': 'no-store',
      'Content-Location': resource,
    };
    const observed = '"estimate-000000000000000000000001"';
    const created = '"estimate-000000000000000000000002"';
    const updated = '"estimate-000000000000000000000003"';
    const saved = { ...update, completion_ratio: 0.35, updated_at: progress.updated_at };
    const methods: string[] = [];
    let writes = 0;
    globalThis.fetch = async (input, options) => {
      assert.equal(new URL(String(input)).pathname, resource);
      methods.push(options?.method || 'GET');
      if (options?.method !== 'POST') return json({ progress: null }, 200, { ...headers, ETag: observed });

      if (++writes === 1) {
        assert.equal(new Headers(options.headers).get('If-Match'), observed);
        assert.deepEqual(JSON.parse(String(options.body)), update);
        return json({ progress: saved }, 201, { ...headers, ETag: created, Location: titlePath });
      }
      assert.equal(new Headers(options.headers).get('If-Match'), created);
      assert.deepEqual(JSON.parse(String(options.body)), { ...update, position_seconds: 160 });
      return json({ progress: { ...saved, completion_ratio: 0.4, position_seconds: 160 } }, 200, { ...headers, ETag: updated });
    };
    const before = await TorstApi.readTitleEstimateEtag(instance, 'prf_one', titleKey, hash, 'fil_one');
    assert.equal(before, observed);
    const firstSave = await TorstApi.saveTitleEstimate(instance, 'prf_one', titleKey, hash, 'fil_one', update, before, () => true);
    assert.deepEqual(firstSave, { etag: created, progress: saved });
    const nextSave = await TorstApi.saveTitleEstimate(instance, 'prf_one', titleKey, hash, 'fil_one',
      { ...update, position_seconds: 160 }, firstSave.etag, () => true);
    assert.equal(nextSave.etag, updated);
    assert.equal(nextSave.progress.position_seconds, 160);
    assert.deepEqual(methods, ['GET', 'POST', 'POST']);
  });

  it('requires saved progress in a successful title estimate response', async () => {
    globalThis.fetch = async () => json({ progress: null }, 201, { ETag: '"after"' });
    await assert.rejects(TorstApi.saveTitleEstimate(instance, 'prf_one', 'tmdb-movie-123', hash, 'fil_one',
      { duration_seconds: 400, position_seconds: 140, viewed: false }, '"before"', () => true), /estimated title progress/);
  });

  it('uses the native Android bridge for combined ETags and conditional JSON writes', async () => {
    let writes = 0;
    (globalThis as any).Lampa = {
      Platform: { is: (name: string) => name === 'android' },
      Reguest: class {
        public timeout() {}
        public native(_url: string, resolve: (value: object) => void, _reject: unknown, body: string | false,
          options: { dataType: string, headers: Record<string, string>, returnHeaders: boolean, type: string }
        ) {
          assert.equal(options.dataType, 'base64');
          assert.equal(options.returnHeaders, true);
          const isWrite = options.type === 'POST';
          if (isWrite) {
            writes++;
            assert.equal(options.headers['If-Match'], '"before"');
            assert.equal(JSON.parse(String(body)).position_seconds, 140);
          }
          resolve({
            body: Buffer.from(JSON.stringify({ progress: isWrite ? progress : null })).toString('base64'),
            encoding: 'base64',
            headers: { 'content-type': 'application/json', etag: isWrite ? '"after"' : '"before"' },
          });
        }
      },
    };
    globalThis.fetch = async () => assert.fail('Android must use the native bridge');
    const title = 'tmdb-movie-123';
    const before = await TorstApi.readTitleEstimateEtag(instance, 'prf_one', title, hash, 'fil_one');
    const after = await TorstApi.saveTitleEstimate(instance, 'prf_one', title, hash, 'fil_one',
      { duration_seconds: 400, position_seconds: 140, viewed: false }, before, () => true);
    assert.equal(after.etag, '"after"');
    assert.equal(writes, 1);
  });

  it('includes token refresh in the 2-second title estimate read deadline', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const bearer: TorstInstance = {
      accessToken: 'previous', accessTokenExpiresAtMs: Date.now() + 60000, authType: 'bearer',
      id: 'bearer', name: 'Bearer', password: 'test', profileId: 'prf_one', url: instance.url,
    };
    let beginRead!: () => void;
    let beginRefresh!: () => void;
    let finishRead!: (response: Response) => void;
    let finishRefresh!: (response: Response) => void;
    const reading = new Promise<void>(resolve => { beginRead = resolve; });
    const refreshing = new Promise<void>(resolve => { beginRefresh = resolve; });
    let reads = 0;
    globalThis.fetch = async input => {
      if (new URL(String(input)).pathname === '/api/v1/access-tokens') {
        return new Promise(resolve => { finishRefresh = resolve; beginRefresh(); });
      }
      reads++;
      return new Promise(resolve => { finishRead = resolve; beginRead(); });
    };
    const pending = TorstApi.readTitleEstimateEtag(bearer, 'prf_one', 'tmdb-movie-123', hash, 'fil_one');
    const rejected = assert.rejects(pending, /Progress refresh request timed out/);
    await reading;
    t.mock.timers.tick(1500);
    finishRead(new Response(null, { status: 401 }));
    await refreshing;

    t.mock.timers.tick(500);
    await rejected;
    finishRefresh(json({ expires_at: null, secret: 'renewed' }));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(bearer.accessToken, 'renewed', 'other reads can still use the shared token refresh');
    assert.equal(reads, 1, 'the expired observation must not replay after token refresh');
  });

  for (const etag of [undefined, 'W/"weak"']) {
    it(`requires a strong combined ETag (${etag})`, async () => {
      globalThis.fetch = async () => json({ progress: null }, 200, etag ? { ETag: etag } : {});
      await assert.rejects(TorstApi.readTitleEstimateEtag(instance, 'prf_one', 'tmdb-movie-123', hash, 'fil_one'), /strong estimate ETag/);
    });
  }

  for (const destination of ['file', 'title']) {
    it(`handles a rejected ${destination} save according to its retry rules`, async () => {
      const bearer: TorstInstance = {
        accessToken: 'previous', accessTokenExpiresAtMs: Date.now() + 60000, authType: 'bearer',
        id: 'bearer', name: 'Bearer', password: 'test', profileId: 'prf_one', url: instance.url,
      };
      const update = { duration_seconds: 400, position_seconds: 140, viewed: false };
      const titleKey = 'tmdb-movie-123';
      const writes: Array<string | null> = [];
      let refreshes = 0;
      globalThis.fetch = async (input, options) => {
        const path = new URL(String(input)).pathname;
        if (path === '/api/v1/access-tokens') {
          refreshes++;
          return json({ expires_at: null, secret: 'renewed' });
        }
        if (path === '/api/v1/profiles' || path === '/api/v1/torrents') return json({ items: [], links: {} });
        assert.equal(options?.method, destination === 'title' ? 'POST' : 'PUT');
        assert.equal(path, destination === 'title'
          ? `/api/v1/profiles/prf_one/title-progress/${titleKey}/estimates/${hash}/fil_one`
          : '/api/v1/profiles/prf_one/torrents/trr_one/progress/fil_one');
        const authorization = new Headers(options.headers).get('Authorization');
        writes.push(authorization);
        return authorization === 'Bearer previous' ? new Response(null, { status: 401 }) : json(committed);
      };

      const write = destination === 'title'
        ? TorstApi.saveTitleEstimate(bearer, 'prf_one', titleKey, hash, 'fil_one', update, '"before"', () => true)
        : TorstApi.saveFileProgress(bearer, 'prf_one', hash, 'fil_one', update, checkpoint);
      if (destination === 'file') {
        assert.deepEqual(await write, committed);
        assert.deepEqual(writes, ['Bearer previous', 'Bearer renewed']);
        assert.equal(refreshes, 1);
        return;
      }
      await assert.rejects(write, (error: unknown) => error instanceof TorstApiError && error.status === 401);
      assert.deepEqual(writes, ['Bearer previous']);
      assert.equal(refreshes, 0);

      // An ordinary read can acquire a fresh token without replaying the estimate.
      assert.deepEqual(await TorstApi.getProfiles(bearer), []);
      assert.equal(refreshes, 1);
      assert.deepEqual(writes, ['Bearer previous']);
    });
  }

  it('preserves a device-profile deletion rejection', async () => {
    globalThis.fetch = async (_input, options) => {
      assert.equal(options?.method, 'DELETE');
      return json({ detail: 'The device profile cannot be deleted' }, 409);
    };
    await assert.rejects(TorstApi.deleteProfile(instance, 'prf_device'), (error: unknown) => error instanceof TorstApiError && error.status === 409);
  });

  it('reads and saves seconds-based file progress through opaque resource IDs', async () => {
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/torrents') {
        assert.equal(url.searchParams.get('info_hash'), hash);
        return json({ items: [torrent], links: {} });
      }
      if (options?.method === 'PUT') {
        assert.equal(url.pathname, '/api/v1/profiles/prf_one/torrents/trr_one/progress/fil_one');
        assert.equal((options.headers as Record<string, string>)['If-Match'], undefined);
        assert.deepEqual(JSON.parse(String(options.body)), {
          checkpoint_id: checkpoint.checkpointId,
          expected_revision: checkpoint.expectedRevision,
          progress: { duration_seconds: 400, position_seconds: 100, viewed: false },
        });
        return json(committed);
      }
      assert.equal(url.pathname, '/api/v1/profiles/prf_one/torrents/trr_one/progress');
      return json({ items: [progress], links: {} });
    };
    assert.deepEqual(await TorstApi.getTorrentProgress(instance, 'prf_one', hash), [progress]);
    assert.deepEqual(await TorstApi.saveFileProgress(instance, 'prf_one', hash, 'fil_one', { duration_seconds: 400, position_seconds: 100, viewed: false }, checkpoint), committed);
  });

  for (const hasProgress of [true, false]) {
    it(`writes file progress conditionally when progress is ${hasProgress ? 'present' : 'absent'}`, async () => {
      let writes = 0;
      globalThis.fetch = async (input, options) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/v1/torrents') return json({ items: [torrent], links: {} });
        const path = '/api/v1/profiles/prf_one/torrents/trr_one/progress/fil_one';
        if (options?.method !== 'PUT') {
          assert.equal(url.pathname, path + '/snapshot');
          return json({ progress: hasProgress ? progress : null, revision: checkpoint.expectedRevision, temporary: false });
        }
        assert.equal(url.pathname, path);
        writes++;
        const headers = new Headers(options.headers);
        assert.equal(headers.get('If-Match'), null);
        assert.equal(headers.get('If-None-Match'), null);
        return json({ type: 'tag:skunkie.github.io,2026:torrplay/problems/stale-progress-save' }, 409);
      };
      const snapshot = await TorstApi.readFileProgress(instance, 'prf_one', hash, 'fil_one');
      assert.equal(snapshot?.progress?.position_seconds, hasProgress ? 100 : undefined);
      assert.ok(snapshot);
      await assert.rejects(
        TorstApi.saveFileProgress(instance, 'prf_one', hash, 'fil_one', { duration_seconds: 400, position_seconds: 140, viewed: false }, { ...checkpoint, expectedRevision: snapshot.revision }),
        (error: unknown) => error instanceof TorstApiError && error.status === 409 && Boolean(error.problemType?.endsWith('/stale-progress-save'))
      );
      assert.equal(writes, 1);
    });
  }

  it('does not re-resolve the torrent after a conditional file write returns 404', async () => {
    const update = { duration_seconds: 400, position_seconds: 140, viewed: false };
    let lookups = 0;
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/torrents') {
        lookups++;
        return json({ items: [torrent], links: {} });
      }
      if (url.pathname.endsWith('/snapshot')) return json({ progress, revision: checkpoint.expectedRevision, temporary: false });
      if (url.pathname.endsWith('/fil_one') && options?.method === 'PUT') {
        return new Response(null, { status: 404 });
      }
      assert.fail(`Unexpected request to ${url.pathname}`);
    };
    const snapshot = await TorstApi.readFileProgress(instance, 'prf_one', hash, 'fil_one');
    assert.ok(snapshot);
    await assert.rejects(
      TorstApi.saveFileProgress(instance, 'prf_one', hash, 'fil_one', update, { ...checkpoint, torrentId: snapshot.torrentId }),
      (error: unknown) => error instanceof TorstApiError && error.status === 404
    );
    assert.equal(lookups, 1);
  });

  it('requires a confirmed profile or persisted registration removal to retire a checkpoint', async () => {
    const paths: string[] = [];
    globalThis.fetch = async input => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      return path.endsWith('prf_one') ? json({ id: 'prf_one' }) : json({ type: 'tag:skunkie.github.io,2026:torrplay/problems/not-found' }, 404);
    };
    assert.equal(await TorstApi.checkpointRemoval(instance, 'prf_one', { ...checkpoint, temporary: true }), undefined);
    assert.equal(await TorstApi.checkpointRemoval(instance, 'prf_one', checkpoint), 'torrent');
    assert.deepEqual(paths, ['/api/v1/profiles/prf_one', '/api/v1/profiles/prf_one', '/api/v1/torrents/trr_one']);
    globalThis.fetch = async () => json({}, 404);
    assert.equal(await TorstApi.checkpointRemoval(instance, 'prf_one', checkpoint), undefined);
    globalThis.fetch = async () => json({ type: 'tag:skunkie.github.io,2026:torrplay/problems/not-found' }, 404);
    assert.equal(await TorstApi.checkpointRemoval(instance, 'prf_one', checkpoint), 'profile');
  });

  it('saves an unlinked title without looking up another registration after deletion', async () => {
    const update = { duration_seconds: 400, position_seconds: 396, viewed: true };
    globalThis.fetch = async (input, options) => {
      assert.equal(new URL(String(input)).pathname, '/api/v1/profiles/prf_one/title-progress/tmdb-movie-123');
      assert.equal(options?.method, 'PUT');
      assert.deepEqual(JSON.parse(String(options.body)), update);
      return json({ ...progress, file_id: null, title_key: 'tmdb-movie-123', torrent_id: null });
    };
    const title = await TorstApi.saveTitleProgress(instance, 'prf_one', 'tmdb-movie-123', undefined, 'fil_one', update);
    assert.equal(title.torrent_id, null);
  });

  it('rejects a snapshot or successful save without a revision', async () => {
    globalThis.fetch = async input => new URL(String(input)).pathname === '/api/v1/torrents'
      ? json({ items: [torrent], links: {} }) : json(progress);
    await assert.rejects(TorstApi.readFileProgress(instance, 'prf_one', hash, 'fil_one'), /Invalid progress snapshot/);
    await assert.rejects(TorstApi.saveFileProgress(instance, 'prf_one', hash, 'fil_one', progress, checkpoint), /Invalid checkpoint response/);
  });

  it('does not treat progress on a removed torrent as safe to create', async () => {
    let lookups = 0;
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/torrents') return json({ items: ++lookups === 1 ? [torrent] : [], links: {} });
      return json({ detail: 'Torrent not found' }, 404);
    };
    assert.equal(await TorstApi.readFileProgress(instance, 'prf_one', hash, 'fil_one'), undefined);
  });

  it('follows title progress cursors and saves the associated opaque file and torrent IDs', async () => {
    const title = { ...progress, title_key: 'tmdb-tv-123-s1e1', torrent_id: 'trr_one' };
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/torrents') return json({ items: [torrent], links: {} });
      if (options?.method === 'PUT') {
        assert.equal(url.pathname, '/api/v1/profiles/prf_one/title-progress/tmdb-tv-123-s1e1');
        assert.equal((options.headers as Record<string, string>)['Content-Type'], 'application/json');
        assert.deepEqual(JSON.parse(String(options.body)), { duration_seconds: 400, file_id: 'fil_one', position_seconds: 100, torrent_id: 'trr_one', viewed: false });
        return json(title, 201);
      }
      assert.equal(url.pathname, '/api/v1/profiles/prf_one/title-progress');
      if (url.searchParams.has('cursor')) return json({ items: [title], links: {} });
      assert.equal(url.searchParams.get('title_key_prefix'), 'tmdb-tv-123-');
      return json({ items: [], links: { next: '/api/v1/profiles/prf_one/title-progress?cursor=next' } });
    };
    assert.deepEqual(await TorstApi.getTitleProgress(instance, 'prf_one', 'tmdb-tv-123-'), [title]);
    assert.deepEqual(await TorstApi.saveTitleProgress(instance, 'prf_one', 'tmdb-tv-123-s1e1', hash, 'fil_one', { duration_seconds: 400, position_seconds: 100, viewed: false }), title);
  });

  it('saves title progress without a link when torrent lookup finds nothing', async () => {
    const update = { duration_seconds: 400, position_seconds: 100, viewed: false };
    const title = { ...progress, file_id: null, title_key: 'tmdb-movie-123', torrent_id: null };
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/torrents') return json({ items: [], links: {} });
      assert.equal(url.pathname, '/api/v1/profiles/prf_one/title-progress/tmdb-movie-123');
      assert.equal(options?.method, 'PUT');
      assert.deepEqual(JSON.parse(String(options.body)), update);
      return json(title, 201);
    };
    assert.deepEqual(await TorstApi.saveTitleProgress(instance, 'prf_one', title.title_key, hash, 'fil_one', update), title);
  });

  it('retries an invalid file link as a title-only save, preserving unrelated validation errors', async () => {
    const update = { duration_seconds: 400, position_seconds: 100, viewed: false };
    const title = { ...progress, file_id: null, title_key: 'tmdb-movie-123', torrent_id: null };
    const bodies: unknown[] = [];
    let rejectedPointer = '/file_id';
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/torrents') return json({ items: [torrent], links: {} });
      assert.equal(url.pathname, '/api/v1/profiles/prf_one/title-progress/tmdb-movie-123');
      assert.equal(options?.method, 'PUT');
      const body = JSON.parse(String(options.body));
      bodies.push(body);
      if (body.file_id) return json({
        errors: [{ pointer: rejectedPointer }],
        type: 'tag:skunkie.github.io,2026:torrplay/problems/validation-failed',
      }, 422);
      return json(title, 201);
    };
    assert.deepEqual(await TorstApi.saveTitleProgress(instance, 'prf_one', title.title_key, hash, 'fil_one', update), title);
    assert.deepEqual(bodies, [{ ...update, file_id: 'fil_one', torrent_id: 'trr_one' }, update]);
    rejectedPointer = '/position_seconds';
    await assert.rejects(TorstApi.saveTitleProgress(instance, 'prf_one', title.title_key, hash, 'fil_one', update), (error: unknown) => error instanceof TorstApiError && error.status === 422);
    assert.equal(bodies.length, 3);
  });

  it('checks whether the file disappeared before retrying a status-only title error', async () => {
    const update = { duration_seconds: 400, position_seconds: 140, viewed: false };
    const title = { ...progress, ...update, file_id: null, title_key: 'tmdb-movie-123', torrent_id: null };
    let hasTorrent = true;
    let unlinkedWrites = 0;
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/torrents') return json({ items: hasTorrent ? [torrent] : [], links: {} });
      if (url.pathname === '/api/v1/torrents/trr_one/files/fil_one') {
        return new Response(null, { status: hasTorrent ? 200 : 404 });
      }
      assert.equal(url.pathname, '/api/v1/profiles/prf_one/title-progress/tmdb-movie-123');
      const body = JSON.parse(String(options?.body));
      if (body.file_id) return new Response(null, { status: 422 });
      unlinkedWrites++;
      assert.deepEqual(body, update);
      return json(title);
    };

    await assert.rejects(
      TorstApi.saveTitleProgress(instance, 'prf_one', title.title_key, hash, 'fil_one', update),
      (error: unknown) => error instanceof TorstApiError && error.status === 422
    );
    assert.equal(unlinkedWrites, 0);
    hasTorrent = false;
    assert.deepEqual(await TorstApi.saveTitleProgress(instance, 'prf_one', title.title_key, hash, 'fil_one', update), title);
    assert.equal(unlinkedWrites, 1);
  });

  it('can save title-only progress if a stale link cannot be refreshed', async () => {
    const update = { duration_seconds: 400, position_seconds: 100, viewed: false };
    const title = { ...progress, file_id: null, title_key: 'tmdb-movie-123', torrent_id: null };
    let lookups = 0;
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/torrents') {
        return ++lookups === 1 ? json({ items: [torrent], links: {} }) : json({ detail: 'Unavailable' }, 503);
      }
      assert.equal(url.pathname, '/api/v1/profiles/prf_one/title-progress/tmdb-movie-123');
      const body = JSON.parse(String(options?.body));
      if (body.file_id) return json({
        errors: [{ pointer: '/file_id' }],
        type: 'tag:skunkie.github.io,2026:torrplay/problems/validation-failed',
      }, 422);
      assert.deepEqual(body, update);
      return json(title);
    };
    assert.deepEqual(await TorstApi.saveTitleProgress(instance, 'prf_one', title.title_key, hash, 'fil_one', update), title);
    assert.equal(lookups, 2);
  });

  it('refreshes the torrent ID for title saves and file reads and writes after the same info hash is re-added', async () => {
    const update = { duration_seconds: 400, position_seconds: 100, viewed: false };
    const title = { ...progress, title_key: 'tmdb-movie-123', torrent_id: 'trr_three' };
    const requests: string[] = [];
    let liveId = 'trr_one';
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/torrents') {
        assert.equal(url.searchParams.get('info_hash'), hash);
        return json({ items: [{ ...torrent, id: liveId }], links: {} });
      }
      if (options?.method !== 'PUT') {
        const id = url.pathname.split('/')[6];
        requests.push(`read:${id}`);
        return id === liveId ? json({ items: [progress], links: {} }) : json({ detail: 'Torrent not found' }, 404);
      }
      if (url.pathname.endsWith('/title-progress/tmdb-movie-123')) {
        const { torrent_id: id } = JSON.parse(String(options.body));
        requests.push(`title:${id}`);
        return id === liveId ? json({ ...title, torrent_id: id }) : json({
          errors: [{ pointer: '/file_id' }],
          type: 'tag:skunkie.github.io,2026:torrplay/problems/validation-failed',
        }, 422);
      }
      const id = url.pathname.split('/')[6];
      requests.push(`file:${id}`);
      return id === liveId ? json(committed) : json({ detail: 'Torrent not found' }, 404);
    };
    await TorstApi.getTorrentProgress(instance, 'prf_one', hash);
    liveId = 'trr_two';
    assert.deepEqual(await TorstApi.getTorrentProgress(instance, 'prf_one', hash), [progress]);
    liveId = 'trr_three';
    assert.deepEqual(await TorstApi.saveTitleProgress(instance, 'prf_one', title.title_key, hash, 'fil_one', update), title);
    liveId = 'trr_four';
    assert.deepEqual(await TorstApi.saveFileProgress(instance, 'prf_one', hash, 'fil_one', update, { ...checkpoint, temporary: true }), committed);
    assert.deepEqual(requests, ['read:trr_one', 'read:trr_one', 'read:trr_two', 'title:trr_two', 'title:trr_three', 'file:trr_three', 'file:trr_four']);
  });

  it('reads one movie title directly without collecting neighboring title keys', async () => {
    const title = { ...progress, title_key: 'tmdb-movie-123', torrent_id: 'trr_one' };
    globalThis.fetch = async input => {
      assert.equal(new URL(String(input)).pathname, '/api/v1/profiles/prf_one/title-progress/tmdb-movie-123');
      return json(title);
    };
    assert.deepEqual(await TorstApi.getTitleProgress(instance, 'prf_one', title.title_key), [title]);
    globalThis.fetch = async () => json({ detail: 'No progress for this title' }, 404);
    assert.deepEqual(await TorstApi.getTitleProgress(instance, 'prf_one', title.title_key), []);
    globalThis.fetch = async () => json({ detail: 'Unavailable' }, 503);
    await assert.rejects(TorstApi.getTitleProgress(instance, 'prf_one', title.title_key), (error: unknown) => error instanceof TorstApiError && error.status === 503);
  });

  it('aborts a direct title progress request when the refresh expires', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let beginFetch!: (signal: AbortSignal) => void;
    const fetching = new Promise<AbortSignal>(resolve => { beginFetch = resolve; });
    globalThis.fetch = async (_input, options) => {
      assert.ok(options?.signal);
      const signal = options.signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        beginFetch(signal);
      });
    };
    const pending = TorstApi.withProgressRefreshDeadline(signal => TorstApi.getTitleProgress(instance, 'prf_one', 'tmdb-movie-123', signal));
    const rejected = assert.rejects(pending, /Progress refresh request timed out/);
    const transportSignal = await fetching;
    t.mock.timers.tick(2000);
    await rejected;
    assert.equal(transportSignal.aborted, true);
  });

  it('creates, reads, and deletes a viewing of an opaque file without a request body', async () => {
    const filePath = '/api/v1/torrents/trr_one/files/fil_one';
    const viewing = { duration_seconds: null, id: 'vwg_one', links: { self: `${filePath}/viewings/vwg_one` }, position_seconds: null, streaming: false };
    const methods: string[] = [];
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/torrents') return json({ items: [torrent], links: {} });
      if (url.pathname === '/api/v1/torrents/trr_one') return json({ ...torrent, file_count: 1 });
      if (url.pathname === '/api/v1/torrents/trr_one/files') return json({ items: [{ id: 'fil_one', path: ['Sintel.mkv'], size_bytes: 100 }], links: {} });
      methods.push(options?.method || 'GET');
      assert.equal(options?.body, undefined);
      if (options?.method === 'POST') {
        assert.equal(url.pathname, `${filePath}/viewings`);
        return json(viewing, 201);
      }
      assert.equal(url.pathname, viewing.links.self);
      return options?.method === 'DELETE' ? new Response(null, { status: 204 }) : json({ ...viewing, duration_seconds: 400, position_seconds: 140 });
    };
    const created = await TorstApi.createFileViewing(instance, hash, { index: 0 });
    assert.deepEqual(created, viewing);
    assert.equal((await TorstApi.getFileViewing(instance, created)).position_seconds, 140);
    await TorstApi.deleteFileViewing(instance, created);
    assert.deepEqual(methods, ['POST', 'GET', 'DELETE']);
  });

  for (const abandoned of ['initial authentication', '401 retry', 'superseded switch']) {
    it(`does not dispatch an abandoned viewing POST after ${abandoned}`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      (globalThis as any).Lampa.Player = { listener: {} };
      const bearer: TorstInstance = {
        ...instance, accessToken: 'previous', accessTokenExpiresAtMs: Infinity, authType: 'bearer', password: 'test',
      };
      const filePath = '/api/v1/torrents/trr_one/files/fil_one';
      const url = `${bearer.url}${filePath}/content`;
      const viewing = { id: 'vwg_unused', links: { self: `${filePath}/viewings/vwg_unused` } };
      let beginRefresh!: () => void;
      let finishRefresh!: (response: Response) => void;
      const refreshing = new Promise<void>(resolve => { beginRefresh = resolve; });
      const methods: string[] = [];
      globalThis.fetch = async (input, options) => {
        const path = new URL(String(input)).pathname;
        if (path === '/api/v1/torrents') return json({ items: [torrent], links: {} });
        if (path === '/api/v1/torrents/trr_one') return json({ ...torrent, file_count: 1 });
        if (path === '/api/v1/torrents/trr_one/files') return json({ items: [{ id: 'fil_one', path: ['Sintel.mkv'], size_bytes: 100 }], links: {} });
        if (path === '/api/v1/access-tokens') return new Promise(resolve => { finishRefresh = resolve; beginRefresh(); });
        methods.push(`${options?.method} ${path}`);
        if (abandoned === '401 retry' && methods.length === 1) return new Response(null, { status: 401 });
        return options?.method === 'POST' ? json(viewing, 201) : new Response(null, { status: 204 });
      };
      await TorstApi.getTorrent(bearer, hash);
      if (abandoned !== '401 retry') bearer.accessTokenExpiresAtMs = 0;
      let isCurrent = true;
      const result = ExternalProgress.getStream(bearer, hash, { fileId: 'fil_one' }, {
        canCreateViewing: () => isCurrent, recoveredUrl: url, viewingTimeoutMs: 2000,
      });
      await refreshing;
      if (abandoned === 'superseded switch') isCurrent = false;
      else {
        t.mock.timers.tick(2000);
        assert.deepEqual(await result, { url });
      }
      finishRefresh(json({ expires_at: null, secret: 'renewed' }));
      assert.deepEqual(await result, { url });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(bearer.accessToken, 'renewed');
      assert.deepEqual(methods, abandoned === '401 retry' ? [`POST ${filePath}/viewings`] : []);
    });
  }

  it('deletes a late viewing on the original server after the instance settings change', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    (globalThis as any).Lampa.Player = { listener: {} };
    const originalUrl = 'http://original.torst.test';
    const configured: TorstInstance = {
      ...instance, accessToken: 'expired-token', accessTokenExpiresAtMs: Infinity, authType: 'bearer', password: 'original', url: originalUrl,
    };
    const filePath = '/api/v1/torrents/trr_one/files/fil_one';
    const viewingPath = `${filePath}/viewings/vwg_late`;
    const contentUrl = `${originalUrl}${filePath}/content`;
    let beginPost!: () => void;
    let finishPost!: (response: Response) => void;
    const posting = new Promise<void>(resolve => { beginPost = resolve; });
    const writes: Array<{ authorization: string | null, method?: string, url: string }> = [];
    let signIns = 0;
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/torrents') return json({ items: [torrent], links: {} });
      if (url.pathname === '/api/v1/torrents/trr_one') return json({ ...torrent, file_count: 1 });
      if (url.pathname === '/api/v1/torrents/trr_one/files') return json({ items: [{ id: 'fil_one', path: ['Sintel.mkv'], size_bytes: 100 }], links: {} });
      if (url.pathname === '/api/v1/access-tokens') {
        assert.equal(url.origin, originalUrl);
        return ++signIns === 1 ? json({ expires_at: null, secret: 'original-token' }) : json({ detail: 'Access token limit' }, 409);
      }
      writes.push({ authorization: new Headers(options?.headers).get('Authorization'), method: options?.method, url: url.href });
      return options?.method === 'POST'
        ? new Promise(resolve => { finishPost = resolve; beginPost(); })
        : new Response(null, { status: 204 });
    };
    await TorstApi.getTorrent(configured, hash);
    configured.accessTokenExpiresAtMs = 0;
    const result = ExternalProgress.getStream(configured, hash, { fileId: 'fil_one' }, { recoveredUrl: contentUrl, viewingTimeoutMs: 2000 });
    await posting;
    t.mock.timers.tick(2000);
    assert.deepEqual(await result, { url: contentUrl });
    Object.assign(configured, { accessToken: 'replacement-token', password: 'replacement', url: 'http://replacement.torst.test' });
    finishPost(json({ id: 'vwg_late', links: { self: viewingPath } }, 201));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(writes, [
      { authorization: 'Bearer original-token', method: 'POST', url: `${originalUrl}${filePath}/viewings` },
      { authorization: 'Bearer original-token', method: 'DELETE', url: `${originalUrl}${viewingPath}` },
    ]);
    assert.equal(signIns, 1);
  });

  it('maps Up Next files and isolates cached progress from callers', async () => {
    globalThis.fetch = async (_input, options) => {
      if ((options?.headers as Record<string, string>)['If-None-Match']) return new Response(null, { status: 304 });
      return json({ items: [{ file: { id: 'fil_one', path: ['Season 1', 'Show.S01E01.mkv'], size_bytes: 1024 }, id: 'upn_one', progress, reason: 'resume', torrent }], links: {} }, 200, { ETag: '"up-next"' });
    };
    const first = await TorstApi.getUpNext(instance, 'prf_one');
    assert.equal(first[0].file.path, 'Season 1/Show.S01E01.mkv');
    assert.equal(first[0].file.fileId, 'fil_one');
    first[0].progress!.position_seconds = 333;
    first[0].torrent.name = 'Changed';
    const second = await TorstApi.getUpNext(instance, 'prf_one');
    assert.equal(second[0].progress?.position_seconds, 100);
    assert.equal(second[0].torrent.name, 'Sintel');
    globalThis.fetch = async (input, options) => {
      assert.equal(new URL(String(input)).pathname, '/api/v1/profiles/prf_one/up-next/upn_one');
      assert.equal(options?.method, 'DELETE');
      return new Response(null, { status: 204 });
    };
    await TorstApi.dismissUpNext(instance, 'prf_one', 'upn_one');
  });

  it('loads avatar bytes with an authorization header rather than a token URL', async () => {
    const authenticated = { ...instance, accessToken: 'access-secret', accessTokenExpiresAtMs: Infinity, authType: 'bearer' as const };
    globalThis.fetch = async (input, options) => {
      assert.equal(String(input), 'http://torst.test/api/v1/profiles/prf_one/avatar');
      assert.equal((options?.headers as Record<string, string>).Authorization, 'Bearer access-secret');
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } });
    };
    const blob = await TorstApi.getProfileAvatar(authenticated, 'prf_one');
    assert.equal(blob.type, 'image/png');
    assert.equal(blob.size, 3);
  });
});
