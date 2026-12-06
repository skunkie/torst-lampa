// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { TorstApi, TorstApiError } from '../src/api/torst';
import { TorstInstance } from '../src/types/torst';
import { createTorstTorrent } from './support/torst';

const instance: TorstInstance = { authType: 'none', id: 'one', name: 'One', url: 'http://torst.test' };
const hash = 'a'.repeat(40);
const torrent = createTorstTorrent({ files: [], hash, id: 'trr_one', name: 'Sintel', retention: 'persisted' });
const progress = { completion_ratio: 0.25, duration_seconds: 400, file_id: 'fil_one', position_seconds: 100, updated_at: '2026-10-25T10:00:00Z', viewed: false, viewed_at: null };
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

  for (const destination of ['file', 'title']) {
    it(`returns a rejected ${destination} estimate without replaying it with a refreshed token`, async () => {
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
        assert.equal(options?.method, 'PUT');
        assert.equal(path, destination === 'title'
          ? `/api/v1/profiles/prf_one/title-progress/${titleKey}`
          : '/api/v1/profiles/prf_one/torrents/trr_one/progress/fil_one');
        const authorization = new Headers(options.headers).get('Authorization');
        writes.push(authorization);
        return authorization === 'Bearer previous' ? new Response(null, { status: 401 }) : json(progress);
      };

      const write = destination === 'title'
        ? TorstApi.saveTitleProgress(bearer, 'prf_one', titleKey, hash, 'fil_one', update, {
          canWrite: () => true,
          ifUnchanged: { file_updated_at: null, title_updated_at: null },
        })
        : TorstApi.saveFileProgress(bearer, 'prf_one', hash, 'fil_one', update, { etag: '"before"', torrentId: 'trr_one' });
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
        assert.deepEqual(JSON.parse(String(options.body)), { duration_seconds: 400, position_seconds: 100, viewed: false });
        return json(progress);
      }
      assert.equal(url.pathname, '/api/v1/profiles/prf_one/torrents/trr_one/progress');
      return json({ items: [progress], links: {} });
    };
    assert.deepEqual(await TorstApi.getTorrentProgress(instance, 'prf_one', hash), [progress]);
    assert.deepEqual(await TorstApi.saveFileProgress(instance, 'prf_one', hash, 'fil_one', { duration_seconds: 400, position_seconds: 100, viewed: false }), progress);
  });

  for (const hasProgress of [true, false]) {
    it(`writes file progress conditionally when progress is ${hasProgress ? 'present' : 'absent'}`, async () => {
      let writes = 0;
      globalThis.fetch = async (input, options) => {
        const url = new URL(String(input));
        if (url.pathname === '/api/v1/torrents') return json({ items: [torrent], links: {} });
        if (url.pathname.endsWith('/progress')) return json({ items: [], links: {} });
        assert.equal(url.pathname, '/api/v1/profiles/prf_one/torrents/trr_one/progress/fil_one');
        if (options?.method !== 'PUT') return hasProgress
          ? json(progress, 200, { ETag: '"progress-v1"' })
          : json({ detail: 'No progress' }, 404);
        writes++;
        const headers = new Headers(options.headers);
        assert.equal(headers.get('If-Match'), hasProgress ? '"progress-v1"' : null);
        assert.equal(headers.get('If-None-Match'), hasProgress ? null : '*');
        return json({ detail: 'Progress changed' }, 412);
      };
      const snapshot = await TorstApi.readFileProgress(instance, 'prf_one', hash, 'fil_one');
      assert.equal(snapshot?.progress?.position_seconds, hasProgress ? 100 : undefined);
      assert.ok(snapshot);
      await assert.rejects(
        TorstApi.saveFileProgress(instance, 'prf_one', hash, 'fil_one', { duration_seconds: 400, position_seconds: 140, viewed: false }, snapshot),
        (error: unknown) => error instanceof TorstApiError && error.status === 412
      );
      assert.equal(writes, 1);
    });
  }

  it('saves a title without a cached torrent ID after a conditional file write returns 404', async () => {
    const update = { duration_seconds: 400, position_seconds: 140, viewed: false };
    const title = { ...progress, ...update, file_id: null, title_key: 'tmdb-movie-123', torrent_id: null };
    let lookups = 0;
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/torrents') {
        lookups++;
        return json({ items: [torrent], links: {} });
      }
      if (url.pathname.endsWith('/fil_one')) {
        if (options?.method !== 'PUT') return json(progress, 200, { ETag: '"progress-v1"' });
        return new Response(null, { status: 404 });
      }
      assert.equal(url.pathname, '/api/v1/profiles/prf_one/title-progress/tmdb-movie-123');
      assert.deepEqual(JSON.parse(String(options?.body)), update);
      return json(title);
    };
    const snapshot = await TorstApi.readFileProgress(instance, 'prf_one', hash, 'fil_one');
    assert.ok(snapshot);
    await assert.rejects(
      TorstApi.saveFileProgress(instance, 'prf_one', hash, 'fil_one', update, snapshot),
      (error: unknown) => error instanceof TorstApiError && error.status === 404
    );
    assert.deepEqual(await TorstApi.saveTitleProgress(instance, 'prf_one', title.title_key, hash, 'fil_one', update, { titleOnly: true }), title);
    assert.equal(lookups, 1);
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
      return id === liveId ? json(progress) : json({ detail: 'Torrent not found' }, 404);
    };
    await TorstApi.getTorrentProgress(instance, 'prf_one', hash);
    liveId = 'trr_two';
    assert.deepEqual(await TorstApi.getTorrentProgress(instance, 'prf_one', hash), [progress]);
    liveId = 'trr_three';
    assert.deepEqual(await TorstApi.saveTitleProgress(instance, 'prf_one', title.title_key, hash, 'fil_one', update), title);
    liveId = 'trr_four';
    assert.deepEqual(await TorstApi.saveFileProgress(instance, 'prf_one', hash, 'fil_one', update), progress);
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
