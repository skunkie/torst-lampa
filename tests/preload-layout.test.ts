// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { build } from 'esbuild';

interface LabelPosition {
  left: number,
  top: number,
  valueTop: number
}

interface BufferSlot {
  left: number,
  width: number
}

interface StatsSnapshot {
  bufferSlots: BufferSlot[],
  hasOverflow: boolean,
  height: number,
  size: string,
  sizeLines: number,
  speed: string,
  speedLines: number,
  top: number,
  width: number
}

interface PanelLayout {
  initialWidth: number,
  labels: LabelPosition[],
  locale: string,
  snapshots: StatsSnapshot[],
  widthPx: number
}

it('keeps preload stats and buffer values in place as data changes', async t => {
  const chrome = process.env.CHROME_BIN || 'google-chrome';
  const cases = [
    { locale: 'en', widthPx: 320 },
    { locale: 'en', widthPx: 400 },
    { locale: 'en', widthPx: 768 },
    { locale: 'en', widthPx: 1920 },
    { locale: 'ru', widthPx: 320 },
    { locale: 'ru', widthPx: 400 },
    { locale: 'ru', widthPx: 768 },
    { locale: 'ru', widthPx: 1920 },
  ];
  const bundle = await build({
    bundle: true,
    format: 'iife',
    stdin: {
      contents: `
        import { TRANSLATIONS } from './src/lang/translations';
        import { mountPreloadStats } from './src/ui/preload-stats';

        const locale = document.documentElement.lang;
        const isRussian = locale === 'ru';
        const nativeLabels = {
          playback_info_speed: isRussian ? 'Скорость загрузки' : 'Download speed',
          speed_bit: isRussian ? 'бит/c' : 'bps',
          title_buffer: isRussian ? 'Буфер' : 'Buffer',
          torrent_preload_sec: isRussian ? 'с' : 's',
        };
        globalThis.Lampa = {
          Lang: { translate: key => nativeLabels[key] ?? TRANSLATIONS[key]?.[locale] ?? key },
          Utils: {
            bytesToSize(amount, speed) {
              if (amount === 0) return isRussian ? '0 Байт' : '0 Byte';
              const base = speed ? 1000 : 1024;
              const units = speed
                ? [nativeLabels.speed_bit, isRussian ? 'Кбит/c' : 'Kbps', isRussian ? 'Мбит/c' : 'Mbps']
                : isRussian ? ['Байт', 'КБ', 'МБ'] : ['Byte', 'KB', 'MB'];
              const index = Math.floor(Math.log(amount) / Math.log(base));
              return Number((amount / base ** index).toFixed(2)) + ' ' + units[index];
            },
          },
        };
        const render = mountPreloadStats();
        const panel = document.querySelector('.torst-preload-stats');
        function measure() {
          const [percentage, sizes] = panel.querySelector('.torst-preload-stats__buffer').children;
          const [, speed] = panel.querySelectorAll('dd');
          const bufferSlots = [percentage, sizes].map(element => {
            const { left, width } = element.getBoundingClientRect();
            return { left, width };
          });
          const { height, left, right, top, width } = panel.getBoundingClientRect();
          const countLines = element => {
            const range = document.createRange();
            range.selectNodeContents(element);
            return range.getClientRects().length;
          };
          const hasOverflow = left < 0 || right > innerWidth || panel.scrollWidth > panel.clientWidth
            || [sizes, speed].some(element => element.scrollWidth > element.clientWidth);
          return {
            bufferSlots,
            hasOverflow,
            height,
            size: sizes.textContent,
            sizeLines: countLines(sizes),
            speed: speed.textContent,
            speedLines: countLines(speed),
            top,
            width,
          };
        }
        const initialWidth = panel.getBoundingClientRect().width;
        const targetBytes = 32 * 1048576;
        const samples = [
          { completedBytes: 1008 * 1024, downloadRateBytesPerSecond: 40000, etaSeconds: 10, peerCount: 8 },
          { completedBytes: 1048560, downloadRateBytesPerSecond: 125000, etaSeconds: 124, peerCount: 123 },
          { completedBytes: 1048576, downloadRateBytesPerSecond: 125000, etaSeconds: 124, peerCount: 123 },
          { completedBytes: 1048576, downloadRateBytesPerSecond: 11758750, etaSeconds: 124, peerCount: 123 },
          { completedBytes: 1048576, downloadRateBytesPerSecond: 124998750, etaSeconds: 124, peerCount: 123 },
          { completedBytes: 3.25 * 1048576, downloadRateBytesPerSecond: 125000, etaSeconds: 124, peerCount: 123 },
          { completedBytes: 30 * 1048576, downloadRateBytesPerSecond: 0, etaSeconds: null, peerCount: 0 },
        ];
        const renderSample = stats => {
          render({ ...stats, progressPercent: 100 * stats.completedBytes / targetBytes, targetBytes });
        };
        const snapshots = samples.map(stats => {
          renderSample(stats);
          return measure();
        });
        renderSample(samples[0]);
        panel.dataset.measurements = JSON.stringify({ initialWidth, snapshots });
      `,
      resolveDir: process.cwd(),
    },
    target: ['chrome79'],
    write: false,
  });
  const frames = cases.map(({ locale, widthPx }) => {
    const page = `<!doctype html><html lang="${locale}"><meta charset="utf-8">
      <style>body { font: 16px/1 'Segoe UI', Arial, sans-serif; }</style>
      <div class="media-loading--standalone"><div class="media-loading__status"></div></div>
      <script>${bundle.outputFiles[0].text}</script></html>`;
    const escapedPage = page.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    return `<iframe style="width:${widthPx}px;height:650px;border:0" srcdoc="${escapedPage}"></iframe>`;
  }).join('');
  const fixture = `<!doctype html><meta charset="utf-8"><pre id="results"></pre>${frames}<script>
    window.addEventListener('load', () => {
      const results = Array.from(document.querySelectorAll('iframe'), frame => {
        const page = frame.contentWindow;
        const panel = page.document.querySelector('.torst-preload-stats');
        const labels = Array.from(panel.querySelectorAll('div:not([hidden]) dt'), label => {
          const { left, top } = label.getBoundingClientRect();
          const valueTop = label.nextElementSibling.getBoundingClientRect().top;
          return { left, top, valueTop };
        });
        return {
          ...JSON.parse(panel.dataset.measurements),
          labels,
          locale: page.document.documentElement.lang,
          widthPx: page.innerWidth,
        };
      });
      document.getElementById('results').textContent = JSON.stringify(results);
    });
  </script>`;

  const directory = mkdtempSync(join(tmpdir(), 'torst-preload-layout-'));
  let rendered: string;
  try {
    const fixturePath = join(directory, 'preload-layout.html');
    writeFileSync(fixturePath, fixture);
    rendered = execFileSync(chrome, [
      '--headless', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run',
      `--user-data-dir=${join(directory, 'profile')}`, '--dump-dom', pathToFileURL(fixturePath).href,
    ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 30_000 });
  } catch (error) {
    const { code, path } = error as NodeJS.ErrnoException;
    if (!process.env.CHROME_BIN && code === 'ENOENT' && path === chrome) {
      t.skip('google-chrome was not found; set CHROME_BIN to a Chrome or Chromium executable');
      return;
    }
    throw error;
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }

  const json = rendered.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
  assert.ok(json, 'Chrome must return preload label positions');
  const results = JSON.parse(json) as PanelLayout[];
  assert.deepEqual(results.map(({ locale, widthPx }) => ({ locale, widthPx })), cases);
  for (const { initialWidth, labels, locale, snapshots, widthPx } of results) {
    const fixtureName = `${locale}/${widthPx}px`;
    const [initial, longest, nextUnit, fast, fastest, , stalled] = snapshots;
    assert.ok(initialWidth > 0, `${fixtureName}: the panel must be visible before stats arrive`);
    assert.ok(initial.bufferSlots.every(slot => slot.width > 0), `${fixtureName}: buffer slots must be visible`);
    assert.deepEqual([longest.size, nextUnit.size, nextUnit.speed, fast.speed, fastest.speed, stalled.speed],
      locale === 'ru'
        ? ['1023.98 КБ / 32 МБ', '1 МБ / 32 МБ', '1 Мбит/c', '94.07 Мбит/c', '999.99 Мбит/c', '0 бит/c']
        : ['1023.98 KB / 32 MB', '1 MB / 32 MB', '1 Mbps', '94.07 Mbps', '999.99 Mbps', '0 bps']);
    for (const snapshot of snapshots) {
      const value = `${fixtureName} with ${snapshot.size} at ${snapshot.speed}`;
      assert.equal(snapshot.width, initialWidth, `${value}: the panel must keep its startup width`);
      assert.deepEqual(snapshot.bufferSlots, initial.bufferSlots, `${value}: buffer slots must stay in place`);
      assert.equal(snapshot.hasOverflow, false, `${value}: buffer sizes and speed must fit their slots`);
      if (widthPx >= 768) {
        assert.equal(snapshot.sizeLines, 1, `${value}: buffer sizes must fit on one line`);
        assert.equal(snapshot.speedLines, 1, `${value}: download speed must fit on one line`);
      }
    }
    // A stall hides the wait estimate. Compare height while the same stats are visible.
    for (const snapshot of snapshots.slice(1, -1)) {
      const value = `${fixtureName} with ${snapshot.size} at ${snapshot.speed}`;
      assert.equal(snapshot.height, initial.height, `${value}: the panel height must stay fixed`);
      assert.equal(snapshot.top, initial.top, `${value}: the panel must stay in place`);
    }
    assert.equal(labels.length, 4, `${fixtureName}: all four stats must be visible`);
    const [buffer, speed, peers, wait] = labels;
    if (widthPx >= 768) {
      assert.ok(labels.every(label => label.top === buffer.top), `${fixtureName}: wide layout labels must stay in one row`);
      assert.ok(labels.every(label => label.valueTop === buffer.valueTop), `${fixtureName}: wide layout values must align`);
      continue;
    }
    assert.equal(buffer.left, peers.left, `${fixtureName}: left column labels must align`);
    assert.equal(speed.left, wait.left, `${fixtureName}: right column labels must align`);
    assert.equal(buffer.top, speed.top, `${fixtureName}: first row labels must align`);
    assert.equal(peers.top, wait.top, `${fixtureName}: second row labels must align`);
    assert.equal(buffer.valueTop, speed.valueTop, `${fixtureName}: first row values must align`);
    assert.equal(peers.valueTop, wait.valueTop, `${fixtureName}: second row values must align`);
    assert.ok(speed.left > buffer.left && peers.top > buffer.top, `${fixtureName}: labels must form two rows and columns`);
  }
});
