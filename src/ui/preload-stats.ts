// SPDX-FileCopyrightText: 2026 TorrPlay
//
// SPDX-License-Identifier: MIT

import { translate } from '../lang/translations';

interface PreloadStats {
  completedBytes: number,
  downloadRateBytesPerSecond: number,
  etaSeconds: number | null,
  peerCount: number,
  progressPercent: number,
  targetBytes: number
}

function formatEta(etaSeconds: number): string {
  const seconds = Math.ceil(etaSeconds);
  if (seconds < 60) return `~${seconds} ${translate('torrent_preload_sec', 's')}`;
  return `~${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function mountPreloadStats(): ((stats: PreloadStats) => void) | undefined {
  if (typeof document === 'undefined') return;
  const nativeStats = document.querySelector('.media-loading--standalone .media-loading__status');
  if (!nativeStats) return;

  const panel = document.createElement('dl');
  panel.className = 'torst-preload-stats';
  const style = document.createElement('style');
  style.textContent = `
    .torst-preload-stats {
      position: fixed;
      right: 0;
      bottom: 4vh;
      bottom: max(4vh, calc(env(safe-area-inset-bottom, 0px) + 1em));
      left: 0;
      box-sizing: border-box;
      display: grid;
      grid-template-columns: minmax(0, 2.2fr) minmax(0, 1.4fr) repeat(2, minmax(0, 0.8fr));
      width: 42em;
      max-width: 92vw;
      padding: 0.5em 0.8em;
      margin: 0 auto;
      color: #fff;
      text-align: left;
      background: rgba(18, 18, 23, 0.94);
      border: 1px solid rgba(255, 255, 255, 0.2);
      border-radius: 0.8em;
    }
    .torst-preload-stats__item {
      margin: 0.35em 0.75em;
    }
    .torst-preload-stats dt {
      font-size: 0.8em;
      color: #d4d4d8;
    }
    .torst-preload-stats dd {
      margin: 0.15em 0 0;
      font-size: 1.05em;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .torst-preload-stats__buffer {
      display: grid;
      grid-template-columns: 2.25em minmax(0, 1fr);
      column-gap: 0.4em;
    }
    .torst-preload-stats__buffer-sizes:not([hidden]) {
      display: grid;
      grid-template-columns: minmax(0, 1fr) 0.55em minmax(0, 1fr);
      column-gap: 0.25em;
    }
    @media (max-width: 767px) {
      .torst-preload-stats {
        grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
        width: 25em;
      }
      .torst-preload-stats__item {
        margin-right: 0.4em;
        margin-left: 0.4em;
      }
      .torst-preload-stats__buffer {
        grid-template-columns: minmax(0, 1fr);
      }
      .torst-preload-stats__buffer-sizes:not([hidden]) {
        min-height: 2.4em;
        line-height: 1.2;
      }
    }
  `;

  const addStat = (label: string, initialContent?: HTMLElement) => {
    const item = document.createElement('div');
    const name = document.createElement('dt');
    const value = document.createElement('dd');
    item.className = 'torst-preload-stats__item';
    name.textContent = label;
    item.hidden = initialContent === undefined;
    if (initialContent) value.appendChild(initialContent);
    // Lampa's Element.append shim accepts one child.
    item.appendChild(name);
    item.appendChild(value);
    panel.appendChild(item);
    return (text?: string) => {
      value.textContent = text ?? '';
      item.hidden = text === undefined;
    };
  };

  const buffer = document.createElement('span');
  buffer.className = 'torst-preload-stats__buffer';
  const percentage = document.createElement('span');
  percentage.textContent = '0%';
  const sizes = document.createElement('span');
  sizes.className = 'torst-preload-stats__buffer-sizes';
  sizes.hidden = true;
  const downloadedSize = document.createElement('span');
  const targetSize = document.createElement('span');
  const separator = document.createElement('span');
  separator.textContent = ' / ';
  sizes.appendChild(downloadedSize);
  sizes.appendChild(separator);
  sizes.appendChild(targetSize);
  buffer.appendChild(percentage);
  buffer.appendChild(sizes);
  addStat(translate('title_buffer', 'Buffer'), buffer);
  const showSpeed = addStat(translate('playback_info_speed', 'Download speed'));
  const showPeers = addStat(translate('torst_preload_connected_peers', 'Connected peers'));
  const showEta = addStat(translate('torst_preload_estimated_wait', 'Estimated wait'));
  nativeStats.replaceWith(style, panel);

  return ({ completedBytes, downloadRateBytesPerSecond, etaSeconds, peerCount, progressPercent, targetBytes }) => {
    const { bytesToSize } = Lampa.Utils;
    percentage.textContent = Math.round(progressPercent) + '% ';
    downloadedSize.textContent = bytesToSize(completedBytes);
    targetSize.textContent = bytesToSize(targetBytes);
    sizes.hidden = false;
    showSpeed(downloadRateBytesPerSecond ? bytesToSize(downloadRateBytesPerSecond * 8, true) : `0 ${translate('speed_bit', 'bps')}`);
    showPeers(String(peerCount));
    showEta(etaSeconds === null ? undefined : formatEta(etaSeconds));
  };
}
