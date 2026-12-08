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
  top: number
}

interface PanelLayout {
  hasOverflow: boolean,
  labels: LabelPosition[],
  locale: string,
  widthPx: number
}

it('aligns preload stats labels in two columns at 320 and 400 px in English and Russian', async t => {
  const chrome = process.env.CHROME_BIN || 'google-chrome';
  const cases = [
    { locale: 'en', widthPx: 320 },
    { locale: 'en', widthPx: 400 },
    { locale: 'ru', widthPx: 320 },
    { locale: 'ru', widthPx: 400 },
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
          title_buffer: isRussian ? 'Буфер' : 'Buffer',
          torrent_preload_sec: isRussian ? 'с' : 's',
        };
        globalThis.Lampa = {
          Lang: { translate: key => nativeLabels[key] ?? TRANSLATIONS[key]?.[locale] ?? key },
          Utils: {
            bytesToSize: (amount, speed) => speed
              ? amount / 1000 + (isRussian ? ' Кбит/с' : ' Kbps')
              : amount / 1048576 + (isRussian ? ' МБ' : ' MB'),
          },
        };
        mountPreloadStats()({
          completedBytes: 3 * 1048576,
          downloadRateBytesPerSecond: 40000,
          etaSeconds: 10,
          peerCount: 8,
          progressPercent: 37.5,
          targetBytes: 8 * 1048576,
        });
      `,
      resolveDir: process.cwd(),
    },
    target: ['chrome79'],
    write: false,
  });
  const frames = cases.map(({ locale, widthPx }) => {
    const page = `<!doctype html><html lang="${locale}"><meta charset="utf-8">
      <style>body { font: 16px Arial, sans-serif; }</style>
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
        const bounds = panel.getBoundingClientRect();
        const labels = Array.from(panel.querySelectorAll('div:not([hidden]) dt'), label => {
          const { left, top } = label.getBoundingClientRect();
          return { left, top };
        });
        return {
          hasOverflow: bounds.left < 0 || bounds.right > page.innerWidth || panel.scrollWidth > panel.clientWidth,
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
  for (const { hasOverflow, labels, locale, widthPx } of results) {
    const fixtureName = `${locale}/${widthPx}px`;
    assert.equal(hasOverflow, false, `${fixtureName}: the panel must fit the viewport`);
    assert.equal(labels.length, 4, `${fixtureName}: all four stats must be visible`);
    const [buffer, speed, peers, wait] = labels;
    assert.equal(buffer.left, peers.left, `${fixtureName}: left column labels must align`);
    assert.equal(speed.left, wait.left, `${fixtureName}: right column labels must align`);
    assert.equal(buffer.top, speed.top, `${fixtureName}: first row labels must align`);
    assert.equal(peers.top, wait.top, `${fixtureName}: second row labels must align`);
    assert.ok(speed.left > buffer.left && peers.top > buffer.top, `${fixtureName}: labels must form two rows and columns`);
  }
});
