// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

// Exercise the native select and timeline callbacks when a Lampa checkout is supplied.
const lampaSource = process.env.TORST_TEST_LAMPA_SOURCE;

export function installEpisodeSwitch(lampa: any, playerEvent: (name: string, data: unknown) => void) {
  let playlist: LampaPlayerItem[] = [];
  let switchingPlaylist: LampaPlayerItem[] | undefined;
  let current: LampaPlayerItem | undefined;
  let external = false;
  let waitingForUrl = false;
  let loading = false;
  let videoParams = { track: 1 };
  const launches: LampaPlayerItem[] = [];
  const play = (item: LampaPlayerItem) => {
    let aborted = false;
    playerEvent('create', { abort: () => { aborted = true; }, data: item });
    if (aborted) return;
    // During a native switch Lampa restores the outgoing playlist after play().
    assert.ok((switchingPlaylist ?? playlist).includes(item), 'The played item must belong to the playlist');
    assert.equal(typeof item.url, 'string');
    launches.push(item);
    if (external) playerEvent('external', item);
    else current = item;
  };
  const Playlist = {
    get: () => playlist,
    listener: {
      follow: (_name: string, listener: (event: { item: LampaPlayerItem }) => void) => { select = listener; },
      send: (_name: string, event: { item: LampaPlayerItem }) => select(event),
    },
    set: (items: LampaPlayerItem[]) => {
      switchingPlaylist = undefined;
      playlist = items;
    },
  };
  const Video = {
    saveParams: () => videoParams,
    setParams: (params: typeof videoParams) => { videoParams = params; },
    video: () => undefined,
  };
  const Info = { loading: () => { loading = true; } };
  let destroyTimeline = (item?: LampaPlayerItem) => {
    const timeline = item?.timeline as { duration?: number, handler?: (percent: number, time: number, duration: number) => void, percent?: number, time?: number } | undefined;
    if (timeline) timeline.handler?.(timeline.percent ?? 0, timeline.time ?? 0, timeline.duration ?? 0);
  };
  const destroy = () => {
    destroyTimeline(current);
    current = undefined;
    loading = false;
    switchingPlaylist = playlist;
    playlist = [];
    waitingForUrl = false;
    videoParams = { track: 0 };
    playerEvent('destroy', {});
  };
  let select = ({ item }: { item: LampaPlayerItem }) => {
    const launch = () => {
      const params = Video.saveParams();
      const items = Playlist.get();
      destroy();
      play(item);
      Video.setParams(params);
      Playlist.set(items);
    };
    if (typeof item.url === 'string') launch();
    else if (typeof item.url === 'function' && !waitingForUrl) {
      Info.loading();
      waitingForUrl = true;
      item.url(launch);
    }
  };
  if (lampaSource) {
    const source = readFileSync(join(lampaSource, 'src/interaction/player.js'), 'utf8');
    const timelineSource = readFileSync(join(lampaSource, 'src/interaction/player/timeline.js'), 'utf8');
    const saveStart = timelineSource.indexOf('function saveTimeView()');
    const saveEnd = timelineSource.indexOf('function startSaveLoop()', saveStart);
    const destroyStart = timelineSource.indexOf('function destroy()');
    const destroyEnd = timelineSource.indexOf('export default', destroyStart);
    assert.ok(saveStart >= 0 && saveEnd > saveStart && destroyStart >= 0 && destroyEnd > destroyStart, 'could not locate the native Lampa timeline callbacks');
    destroyTimeline = runInNewContext(`(item) => {
      let work = item;
      ${timelineSource.slice(saveStart, saveEnd)}
      ${timelineSource.slice(destroyStart, destroyEnd)}
      destroy();
    }`, { clearInterval, clearTimeout, timer_ask: null, timer_save: null });
    const start = source.indexOf("Playlist.listener.follow('select'");
    const end = source.indexOf("TV.listener.follow('play'", start);
    assert.ok(start >= 0 && end > start, 'could not locate the native Lampa playlist select handler');
    runInNewContext(source.slice(start, end), {
      destroy,
      document: { pictureInPictureElement: null },
      Info,
      play,
      Playlist,
      Video,
      get wait_for_loading_url() { return waitingForUrl; },
      set wait_for_loading_url(waiting: boolean) { waitingForUrl = waiting; },
    });
  }
  lampa.PlayerPlaylist = Playlist;
  lampa.Player.playlist = Playlist.set;
  lampa.Player.play = play;
  return {
    current: () => current,
    isLoading: () => loading,
    launches,
    playlist: () => playlist,
    select: (item: LampaPlayerItem) => Playlist.listener.send('select', { item }),
    useExternalPlayer: () => { external = true; },
    videoParams: () => videoParams,
  };
}
