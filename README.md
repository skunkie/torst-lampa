<!--
SPDX-FileCopyrightText: 2026 TorrPlay

SPDX-License-Identifier: MIT
-->

# Torst Lampa Plugin

[English](README.md) | [Русский](README.ru.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue?logo=typescript)](https://www.typescriptlang.org/)
[![Lampa](https://img.shields.io/badge/Lampa-Plugin-purple)](https://github.com/yumata/lampa)

A [Torst](https://github.com/torrplay/torst) plugin for the [Lampa](https://github.com/yumata/lampa) media client. Stream torrents across Android TV, Smart TV (Tizen, WebOS), and web browsers using Torst.

Torst is unreleased and in active development. The plugin targets its current API; update the instance and plugin together when that API changes.

---

## Key Features

- **Multi-Instance Pool with Latency Preference**:
  - Add and manage multiple Torst instances.
  - **Auto Mode**: Pings instances concurrently using `/readyz`, benchmarks round-trip latency, and routes requests to the fastest reachable instance.
  - **Automatic Failover**: If an active instance becomes unresponsive, traffic seamlessly shifts to the next best available instance.
- **Preload Buffering Before Playback**:
  - Initiates streaming preloading via `POST /api/v1/torrents/{torrent_id}/files/{file_id}/preloads`.
  - Torst's panel in Lampa's loading screen shows the buffered and target sizes, torrent download speed, and connected peers from each preload response. The panel shows an estimated wait when recent buffer progress supports one.
  - Automatically hands off to `Lampa.Player.play()` once the buffer threshold is reached.
- **Sidebar Torst Torrents (Library)**:
  - Adds a dedicated **Torst** entry to Lampa's sidebar menu, backed by its own self-contained `torst_torrents` browser component (native TorrServer's `mytorrents` view is left untouched, and is instead hidden in "Always Torst" mode).
  - Browse torrents stored in the Torst library with posters, metadata, and multi-file selection.
  - Displays a file-storage badge icon over card posters for torrents cached on disk, alongside file counts and sizes.
- **Profiles, Progress, and Up Next**:
  - Choose, create, rename, or delete Torst profiles from the **Torst icon in Lampa's top bar** or an instance's actions menu. The top-bar button asks which instance to use when several are configured. Stored profile avatars appear in the picker, with a default icon when unavailable.
  - **Local Lampa Progress** is the default; no Torst profile is selected initially. Choose a Torst profile to use server progress and **Up Next**. The plugin remembers the choice for each instance in this Lampa installation.
  - A selected profile uses Torst's saved positions and completion state. Exact positions reported by Lampa or an external player update the file and its movie or episode when both are available. If an external player reports no position, Lampa can use Torst's viewing estimate on return. In local mode the estimate updates the Lampa timeline. In profile mode Lampa applies the estimate after Torst accepts it. For an identified movie or episode, the estimate updates only title progress, even after torrent removal. Torst checks one ETag for the title and file together. If either progress record changes before the save, Lampa reloads the current progress. For other files, the plugin saves file progress conditionally while the torrent is available. If a temporary error interrupts the save, Lampa can retry on the next return while the viewing is available. Files without a usable estimate keep their existing progress.
  - For movies and episodes identified by TMDB or IMDb, progress also stays with the title after a torrent is deleted and can resume another release. The newer title or file record supplies the resume point. Torst's device profile is excluded from the picker because clients cannot save progress to it.
  - Existing Lampa resume points remain intact. Torst profiles use separate local progress caches; choosing **Local Lampa Progress** returns to the original local records. Local records are not automatically imported into Torst.
  - Open **Up Next** from the Torst library to resume a file or play the next episode in the server's order. Up Next uses file progress, so a title-only estimate does not create or advance an entry. Removing an entry from this view keeps its torrent and saved progress.
  - Returning from an external player restores focus to the originating list or file modal. The existing torrent-card viewed mark stays local to Lampa; Torst records completion per file.
  - During playback, the plugin keeps the torrent's metainfo in memory for recovery. After a server restart or a missing torrent, the internal player can reconnect using a fresh viewing URL. Temporary torrents are recreated as temporary. Recovery waits up to two minutes for Torst to become ready, then preloads the same opaque file ID. The internal player resumes from its last reported position. For an external player, the plugin uses the last reported position or the latest viewing estimate. With a Torst profile, external playback recovery checks the file’s saved progress. For an identified movie or episode, it also checks the title’s progress. If that progress changed, the plugin uses the updated position or clears it when the records were deleted. External apps receive a new URL after you return to Lampa and choose **Resume Playback**. The plugin discards recovery data when playback is replaced, the session ends, or Lampa reloads.
- **Torrent Search Providers (Jackett/Prowlarr)**:
  - Manage a pool of Jackett and Prowlarr search providers from **Settings → Torst → Manage Search Providers**, independent of the Torst instance pool.
  - Aggregates results from all enabled providers concurrently, deduplicates them, and ranks by seeder count.
  - While Torst is enabled, the **Show in Global Search** toggle under **Manage Search Providers** shows provider results in their own **Jackett / Prowlarr** tab of Lampa global search, with a count of torrents found and the full torrent list (date, tracker, seeders, size, quality, audio and subtitle tags) right in the tab. The separate **Torst Library in Global Search** setting adds a tab of torrents saved in the Torst library, also with a count of matches, shown with the same cards and file list as the Torst library. Global search opened from the Torst library starts on that tab.
  - Replaces Lampa's native torrent search while Torst and at least one provider are enabled. Otherwise, it uses Lampa's native parser if available, or reports an error if no native parser exists.
- **Catalog & Torrent Card Playback Choice**:
  - Adds a **Torst** action button directly inside movie/show catalog detail cards.
  - Adds **"Play via Torst"** and **"Save to Torst"** to the context menu (`long press`) of any torrent card.
  - Configurable playback choice: always use Torst, ask between Torst and TorrServer, or use Torst only from the context menu and button.
- **Storage and Library**:
  - Save torrents in the library with **RAM** (`memory`) or **Disk** (`disk`) storage. The plugin maps its Disk choice to Torst's `disk` storage mode.
  - Temporary playback creates torrents with `retention: temporary` in memory. Torst shows the title and artwork supplied by the plugin, discards them when the torrent expires, and keeps them with the same ID when it is saved to the library.
  - Magnet links create torrents directly; torrent file links are downloaded by the client and uploaded as multipart data.
- **Authentication**:
  - Use no authentication when Torst has no password, or select **Bearer** and enter the Torst password. There is no username or Basic authentication.
  - The plugin signs in through `POST /api/v1/access-tokens` with a one-day token lifetime and issues playback tokens through `POST /api/v1/playback-tokens` for content and poster URLs. Each content URL gets a token limited to its own torrent, so a URL handed to a player or kept in watch history cannot open the rest of the library.
- **Universal TV & Device Compatibility**: Distributed as a standalone JavaScript bundle for Android TV, Tizen, WebOS, and desktop browsers, with no external runtime dependencies.

---

## Installation in Lampa

1. Open **Lampa** on your device.
2. Navigate to **Settings** &rarr; **Extensions**.
3. Click **Add Plugin**.
4. Enter the direct URL to the compiled plugin:
   ```text
   https://your-domain.example.com/dist/torst.js
   ```
   *(Or host `dist/torst.min.js` locally or via a CDN / GitHub Pages)*.
5. Restart Lampa. A dedicated **Torst** entry will appear in **Settings** and the main sidebar menu.

---

## Configuration

In Lampa, open **Settings** &rarr; **Torst**:

| Setting | Description | Default |
|---|---|---|
| **Enable Torst** | Use Torst for torrent playback and search | `Enabled` |
| **Torst Library in Global Search** | Include saved torrents from the active instance in Lampa global search | `Disabled` |
| **Instance Selection** | `Auto (Lowest Latency)` or `Manual Selection` | `Auto (Lowest Latency)` |
| **Manage Instance Pool** | Add/edit instances, configure credentials, test latency, select active instance | Action menu |
| **Manage Search Providers** | Add/edit Jackett and Prowlarr search providers, test latency. While Torst and at least one provider are enabled, it also holds **Show in Global Search**, which shows provider results in their own Lampa global search tab and starts from Lampa's own torrent global search preference | Action menu |
| **Torrent Playback** | `Always Torst`, `Manual (Context Menu & Button)`, or `Ask Before Play (Torst / TorrServer)` | `Always Torst` |
| **Storage Type** | `RAM`, `Disk`, or `Ask Before Play`. Disk requires saving to the library; temporary playback uses RAM | `RAM` |
| **Save to Library** | `Always`, `Never` (temporary memory playback), or `Ask Before Play` | `Never` |
| **About Plugin** | Plugin version and build info | Info |

---

## Security & Credential Storage

- **Client-Side Credential Obfuscation at Rest**: Stored passwords are automatically masked with a reversible obfuscation cipher (`enc:v1:` prefix) before saving to `Lampa.Storage` (`localStorage` / WebView storage). This prevents credentials from being exposed as plaintext strings during casual storage inspection, screen sharing, shoulder-surfing, or naive storage dumps.
  > [!NOTE]
  > Because client-side JavaScript plugins running in browser or TV WebViews lack a secure hardware enclave or native OS keystore, this mechanism provides defense-in-depth obfuscation to raise the bar against casual inspection, rather than cryptographic security against an attacker with full access to the device or client source code.
- **Ephemeral In-Memory Tokens**: Access tokens and streaming playback tokens are strictly held in runtime memory and are **never** serialized to disk or persistent storage.
- **Shared Device Guidance**: On shared televisions or multi-user profiles where local storage is accessible to other installed plugins or scripts, protect the device and its profile: the stored Torst password grants control over the instance.

## Torst API and deployment

The client follows the contract in [Torst's OpenAPI document](https://github.com/torrplay/torst/blob/main/api/openapi.yaml). Torrents and files use opaque IDs; info hashes are lookup filters. Listings and file lists follow cursor pagination. Storage and settings changes read the resource ETag and send it in `If-Match` with a JSON merge patch. Streams use `/api/v1/torrents/{torrent_id}/files/{file_id}/content`.

Torst stores file progress in seconds for each profile. The plugin reads the active file's position and revision together from its progress `/snapshot`, even when no position exists yet. Each file save sends `expected_revision`, a fresh `checkpoint_id`, and `progress`. The next save uses the revision Torst confirms. If a reply is lost, the plugin retries the same checkpoint and keeps unconfirmed saves in memory until Lampa reloads. If Torst reports `stale-progress-save`, the plugin stops saving that file for the current playback and alerts the viewer. Title progress is saved separately.

Before a new watch, the plugin allows two seconds to confirm an outstanding checkpoint and save the latest queued player report. If confirmation times out, playback can continue with saving suspended for that watch. Android players can report other episodes directly, so the plugin also requests their snapshots before handoff, with a separate two-second limit for the playlist. Without a snapshot, the plugin skips file saves until a new launch or episode switch obtains one.

For external players that report nothing, the plugin reads Torst's per-file viewing resource after returning to Lampa; Torst supplies an estimate in seconds from the file's seek index and stream activity. The plugin does not calculate positions from downloaded bytes or a catalog runtime. Torst's download directory is configured on the instance; the plugin does not edit it.

Library reads use Lampa's native transport when available. The plugin revalidates listings when the transport exposes the instance's ETag. Browser requests need a reachable instance with the appropriate allowed host and a proxy or deployment that permits Lampa's origin. Expose the `ETag` response header to Lampa for changes to settings, storage, and profile names, and for title progress estimates. Allow `If-Match` for cross-origin updates and `If-None-Match` for listing revalidation. Title estimates use `If-Match` with one strong ETag covering both the title and the selected file. Torrent file downloads, poster downloads, and authenticated avatar requests also need to permit requests from the client. On Android, the plugin sends PATCH, PUT, and DELETE directly through Lampa's current native HTTP bridge with explicit methods.

---

## Host App Integration

Lampa skips the pre-roll ad when it recognizes a torrent by its hash and server address. During playback, Torst temporarily sets “Other torrent server” to the address of the instance serving the video, including after automatic failover. If Torst cannot save the previous setting, it leaves the address unchanged and Lampa may show an ad.

Torst restores the previous address when you cancel playback, close the built-in player, or launch an external player. It preserves any edits made during playback. If restoration fails or Lampa exits unexpectedly, Torst tries again the next time Lampa starts.

## Development & Build

### Prerequisites

- [Node.js](https://nodejs.org/) 24.x starting at 24.18.0, or 26.4.0 and later
- `npm`
- Google Chrome or Chromium for browser tests. The tests use `google-chrome` by default; set `CHROME_BIN` to another Chrome or Chromium executable if needed. Browser tests are skipped when no executable is available.

### Installation

```bash
npm install
```

### Quality Verification

CSS declarations follow RECESS ordering through `stylelint-config-recess-order`. Tests check stylesheets, embedded style blocks, and inline styles; custom properties keep their chosen order.

The landing page layout test runs headless Chrome to check navbar alignment, version visibility, and navigation in both languages and release channels at mobile and desktop widths. The HTTP browser test checks cross-origin blocking and verifies profile progress saves and successive preloads through an Android bridge with explicit HTTP method support.

The episode-switch regression tests use Lampa fixtures by default. To run them with the native playlist and timeline callbacks, set `TORST_TEST_LAMPA_SOURCE` to the root of a local Lampa source checkout.

```bash
TORST_TEST_LAMPA_SOURCE=/path/to/lampa npx tsx --test tests/external-progress.test.ts
```

Before committing, ensure all quality gates pass:

```bash
# Run unit tests with Node test runner
npm test

# Type check TypeScript definitions
npm run typecheck

# Check code, spelling, and unused files, exports, and dependencies
npm run lint

# Run only the Knip checks
npm run lint:knip

# Auto-fix linting issues
npm run lint:fix

# Compile and bundle standalone distribution files
npm run build
```

The build produces:
- `dist/torst.js`: Standalone unminified bundle with source maps.
- `dist/torst.min.js`: Production minified bundle.
- `dist/index.html`: Landing page for direct installation and documentation.

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for what a change needs before it can be merged. Taking part is governed by the [code of conduct](CODE_OF_CONDUCT.md).

---

## License

This project is licensed under the [MIT License](LICENSE).
