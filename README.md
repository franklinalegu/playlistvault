# PlaylistVault

Built by **Franklin Alegu (FA)**.

A local-first offline media library for YouTube and Udemy — archive whole channels, playlists, courses and single videos with clickable resource indexes, channel-following and a built-in offline player. Built with Electron, React, TypeScript, Vite and Tailwind CSS, powered by `yt-dlp` and FFmpeg, and available as a desktop app, web/PWA, Android app and browser extension.

> **Responsible use.** PlaylistVault is intended for archiving content you own, content published under a licence that permits redistribution, or content you have explicit permission to save. Downloading copyrighted material without authorisation may breach YouTube's Terms of Service and the copyright law where you live. You are responsible for how you use this software.

---

## Features

| Area | What you get |
| --- | --- |
| **Analysis** | Paste a playlist, video or `youtu.be` link — or just a channel **@handle** (e.g. `@NationCre8tive`). Flat extraction reads even 1000+ item playlists in about a second, with title, creator, thumbnail, per-video duration and a size estimate. |
| **Selection** | Per-video checkboxes, live filter, select all / clear. Private, deleted and members-only videos are detected and locked out with a reason. |
| **Formats** | Quality from 360p to 4K or "best", MP4 / MKV / WebM containers, and audio-only extraction to MP3, M4A, Opus, FLAC or WAV. |
| **English dubbing** *(v6.5; AI re-dub v6.6)* | Opt-in **Convert to English audio** (per job, or as a Settings default): during download yt-dlp prefers YouTube's English track — original *or* auto-dubbed — whenever the video offers one, the queue prompts **"Converting to English…"** while it runs, and the resource-links page is generated from English-localized metadata with an *English audio* badge on converted files. Videos with no English track keep their original audio — unless **AI re-dub** (desktop) is also on: then the speech captions are translated and re-voiced in English (Edge neural voice, your pick) and muxed over the video, badged *AI English dub* in the manifest. Anything that fails leaves the original audio untouched. |
| **Queue** | Multiple playlists, drag-to-reorder, per-job pause / resume / cancel / retry, and per-video retry. Bounded parallelism at both the job and video level. |
| **Progress** | Live percentage, transfer speed and ETA per video and per job, throttled so huge playlists don't flood the UI. |
| **Organisation** | Zero-padded numbering that sorts correctly in Explorer, sanitised filenames, optional per-playlist folders, and duplicate skipping so re-running a playlist only fetches what's missing. Filenames always carry the file's real extension (`%(ext)s` on desktop; the server-reported container on web), and each video's `<video>.links.html` sidecar shares its exact stem. |
| **Channel archives** *(v6.2, handles + selectable sections)* | Type just the **@handle** — `@NationCre8tive`, `NationCre8tive` or `youtube.com/@NationCre8tive` all work. Pick which sections to fetch (*Full videos, Shorts, Live streams, Podcasts, Courses, Playlists* — unticked sections are never fetched), or use a one-click preset ("Shorts only", "Podcasts · audio"…), then fine-tune the exact files per section, per playlist/course, or per video. Recently analyzed channels are one click away under the input. Everything saves grouped under `resources/<Channel>/<Section>/…` (`resources/NationCre8tive/Courses/<Course>/01 - Title.mp4`), repeats across sections are detected and downloaded once, and the panel tells you how many were skipped. The identical flow runs in the web/PWA build against a self-hosted API. |
| **Following** *(v6.5)* | Follow any channel from its analysis page — the videos you see become the baseline. The **Following** page (with a sidebar new-videos badge) re-checks your channels in your picked sections, flags only what's genuinely new, and **Archive new** queues just those files into the same `resources/` layout. Dismiss or unfollow anytime. Follows persist locally on desktop (`follows.json`) and in browser storage on web. |
| **Resource links** *(v2, per-video v6.2)* | Each playlist gets `_Resource Links.html` — an offline, clickable index of every video's source URL, channel, thumbnail, chapters and description links, tiled row-by-row against the exact file saved to disk. Searchable, with a copy-all-URLs button. A JSON companion is written for scripting. Every video also gets its own `<video>.links.html` sidecar page beside the file. |
| **About command center** *(v6.3)* | The About page shows live update status, inline release notes for new versions, engine health (yt-dlp/FFmpeg with fix actions), and one-click diagnostics copy for bug reports. |
| **Downloads everywhere** *(v6.2)* | The same app runs on desktop (yt-dlp) and in the browser/PWA (in-browser engine with full parity: @handles, section selection, `resources/<Channel>/<Section>/` grouping into the picked library folder, and extension-matched filenames). Use the web build with no install, or install the desktop app for whole-channel archives and self-hosted speed. Android (native DownloadManager saves) and the browser extension (direct files in-browser, watch pages hand off to desktop) round out the family. |
| **Destination control** *(v2)* | Pick any folder per download, with your six most recent folders offered as one-click shortcuts. |
| **History** | Searchable record with favourites, one-click "open folder", and CSV export. Optional automatic pruning. The Player library groups saved videos by playlist for in-app browsing. |
| **Settings** | Theme (dark / light / follow Windows), six accent colours, default folder and format, concurrency, notifications, clipboard monitoring, update preferences. |
| **Nice-to-haves** | Native Windows notifications, clipboard monitoring, drag-and-drop a link onto the window, `Ctrl+Enter` to start, embedded thumbnails/metadata, subtitle download. |

---

## Requirements

- **Node.js 18+** and npm
- **Windows 10/11** or **macOS 12+** to run the packaged desktop app
- **Android 10+ (API 29) through Android 15 (API 35)** for the sideload APK — no Play Store needed
- `yt-dlp` and `ffmpeg` — fetched automatically, see below

## Getting started

```bash
npm install          # install dependencies
npm run fetch:binaries   # download yt-dlp + FFmpeg into resources/bin
npm run dev          # launch the app with hot reload
```

`fetch:binaries` pulls platform- and architecture-matched yt-dlp, Node.js, and FFmpeg binaries into `resources/bin/`, which are bundled into the installer. Pass `--force` to re-download. Use `--arch x64` or `--arch arm64` when cross-packaging. If it fails (corporate proxy, etc.) you can point Settings → Dependencies at an existing install.

The app searches for binaries in this order: an explicit path from Settings → the bundled `resources/bin` → `~/.playlistvault/bin` → your system `PATH`.

## Building the desktop apps

```bash
npm run dist            # NSIS installer + portable .exe  -> release/1.0.0/
npm run dist:portable   # portable .exe only
npm run dist:mac        # macOS DMG + ZIP for the current Mac architecture
npm run pack            # unpacked directory (fast, for smoke testing)
```

## Building the Android APK (sideload, Android 10+)

No Play Store needed — the APK is built by GitHub Actions and attached to each GitHub Release. Users install by enabling **Install unknown apps**.

```bash
npm run build           # must build web assets first -> dist/
npx cap sync android    # copy dist → android/app/src/main/assets/public
# Local build requires Android SDK + JDK 17:
cd android && ./gradlew assembleDebug   # -> android/app/build/outputs/apk/debug/app-debug.apk
# Release APK is built automatically on `git push --follow-tags` (see .github/workflows/android.yml)
```

Configure Android SDK range in `android/variables.gradle` (`minSdkVersion 29` = Android 10, `targetSdkVersion 34`). The workflow builds `assembleDebug` on every `main` push and `assembleRelease` on `v*` tags; the APK is uploaded as an artifact and attached to the Release for sideloading. On device: **Settings → Security → Install unknown apps → Allow** for your browser/file manager → tap the APK.

The Windows installer lets the user choose the install directory, creates desktop and Start Menu shortcuts, registers an uninstall entry, and supports automatic updates via `electron-updater`. Installed apps check after startup, when connectivity returns, and periodically while running; updates download in the background and install on restart. macOS releases are distributed as DMG and ZIP files and require Apple signing/notarization for reliable automatic updates and a warning-free first launch.

## Web version

The same app runs **directly in the browser — no install needed** — and is installable as a **PWA** (Chromium install prompt, or Safari Share → Add to Home Screen on iOS). Queue, library, settings and history persist in browser storage. The web build is fully functional like the desktop app: paste a playlist, a video, or a bare **@handle** (e.g. `@NationCre8tive`), choose channel sections (*Full videos, Shorts, Live streams, Podcasts, Courses, Playlists*), select the exact files, and queue the download — saves into a picked library folder land under `resources/<Channel>/<Section>/` with extension-matched filenames, exactly as on desktop. For very large channels, self-host the API (below) or install the desktop app from the About page / `/download` — it is the same product with a local yt-dlp engine.

```bash
npm run dev:web     # pure browser dev server -> http://localhost:5183/
npm run build:web   # web build -> dist/ (also used by Vercel)
```

When the bundle runs over `http(s)` instead of Electron, it installs a REST + localStorage backed `window.vault` (`src/web/vaultWeb.ts`), so every page works unmodified: analysis via `POST /api/analyze`, per-file saves via `GET /api/video`, and an offline app shell via `public/sw.js`.

### Deploying to Vercel

Import the repo — `vercel.json` already sets build `npm run build:web`, output `dist`, PWA headers and the `/download` rewrites. No env vars required.

### API

| Endpoint | Purpose |
| --- | --- |
| `POST /api/analyze` `{ url, quality, channelSections? }` | Playlist/video/channel metadata. `url` may be a bare `@handle`; `channelSections` (`uploads\|shorts\|streams\|podcasts\|courses\|playlists`) restricts whole-channel sweeps. Uses server-side `yt-dlp` when available; single YouTube videos fall back to oEmbed; playlists without `yt-dlp` return `503` with `code: 'YTDLP_MISSING'`. |
| `GET /api/video?url=&quality=&audioOnly=&englishDub=` | Streams one video to the browser for saving (File System Access API or anchor download), reporting the real container in `Content-Disposition`/`Content-Type` so the saved extension matches the bytes. `englishDub=1` prefers YouTube's English (incl. auto-dubbed) audio track and English-localized metadata, mirroring the desktop **Convert to English audio** option. |
| `/download`, `/download/windows/portable`, `/download/mac[/intel\|/apple-silicon][/zip]`, `/download/android` | Newest native installers, resolved from the latest GitHub Release (see `api/download.js`). |

On the **web app**, the About page lists **every desktop build for download on request**, with the matching installer highlighted for the visitor's OS (the installed desktop app hides this section — it already lives on your machine). `/download` alone auto-detects the platform from the user agent.

### Full playlists on the web (self-hosting)

Vercel serverless functions have short timeouts and no `yt-dlp` binary, so hosted analysis is limited (singles work, large playlists may not). For full playlist power, self-host the API on any Node box with `yt-dlp` on `PATH` and point the web build at it — the endpoints stream results the same way, with longer timeouts and real binaries.

```bash
VITE_API_BASE=https://your-api-host npm run build:web   # web/PWA + Android APK use this API host
```

The Android APK (Capacitor) has no local `/api/*` server, so set `VITE_API_BASE` at build time to reach your hosted backend; on-device saves go through Android's DownloadManager into `Downloads/PlaylistVault/`. (The grouped `resources/<Channel>/<Section>/…` layout applies to desktop downloads and web library-folder saves.) The browser extension downloads direct media files in-browser and hands watch pages to the desktop app via `playlistvault://`.

## Scripts

| Script | Purpose |
| --- | --- |
| `npm run dev` | Vite dev server + Electron with HMR |
| `npm run dev:web` | Vite dev server in pure browser (web/PWA) mode — no Electron |
| `npm run build` | Typecheck, then build renderer, main and preload |
| `npm run build:web` | Typecheck, then build the web app to `dist/` (Vercel uses this) |
| `npm run typecheck` | `tsc --noEmit` across both app and Node configs |
| `npm test` | Run the Vitest suite (210 tests, incl. 2 opt-in live e2e) |
| `npm run test:watch` | Vitest in watch mode |
| `npm run lint` | ESLint over `.ts` / `.tsx` |
| `npm run fetch:binaries` | Download yt-dlp + FFmpeg (add `--no-ffmpeg` for yt-dlp only) |
| `npm run dist` | Package the Windows installer and portable build |

---

## Architecture

```
PlaylistVault/
├── electron/
│   ├── main/            # App lifecycle, window, IPC, updater, clipboard watcher
│   └── preload/         # contextBridge — the only renderer↔main surface
├── api/                 # Hosted web endpoints (Vercel serverless)
│   ├── analyze.js       # POST playlist/video metadata (yt-dlp + oEmbed fallback)
│   ├── video.js         # GET single-video stream for browser saves
│   └── download.js      # /download — newest native installers per platform
├── public/              # Web/PWA shell (copied to dist/)
│   ├── manifest.webmanifest  # Installable PWA metadata
│   ├── sw.js            # Offline app-shell cache (API never cached)
│   └── icons/           # PWA + favicon assets
├── src/
│   ├── web/             # Browser vault (REST + localStorage window.vault)
│   └── pwa/             # Install prompt hook + button, SW registration
├── backend/             # Pure Node services (no Electron imports where avoidable)
│   ├── download/        # Queue manager, yt-dlp spawn wrapper, format + progress parsing
│   ├── manifest/        # Description-link extraction and the HTML/JSON resource index
│   ├── playlist/        # Metadata analyzer
│   ├── ffmpeg/          # Binary discovery and version probing
│   ├── storage/         # Atomic JSON store, history service
│   ├── settings/        # Settings service with validation
│   └── util/            # Filename sanitising, path guards, URL validation
├── shared/              # Types, IPC channel names, formatters, channel-section and follow logic used by all layers
├── src/                 # React renderer
│   ├── pages/           # Home, Downloads, History, Settings, About
│   ├── components/      # Sidebar, TitleBar, JobCard, PlaylistPanel, OptionsPanel, ui primitives
│   ├── contexts/        # Settings, Queue, Toast providers
│   ├── hooks/           # useAnalyzer
│   └── styles/          # Tailwind layers + glassmorphism components
├── tests/               # Vitest unit tests
└── resources/           # Icons and bundled binaries
```

**Process model.** The renderer never touches Node. It calls a frozen `window.vault` API exposed through `contextBridge`; every IPC handler is wrapped so it returns a typed `{ ok: true, data } | { ok: false, error }` result instead of throwing across the boundary. Downloads run as child processes in the main process, and progress is streamed back over IPC and throttled to ~4 updates/second per job.

**Data.** Settings and history live in `%APPDATA%/PlaylistVault/` as JSON, written atomically (temp file + rename) so a crash mid-write can't corrupt them.

### Security

The threat model here is that video titles, playlist names and URLs are all attacker-controlled strings that end up near a process spawn and the file system.

- **No shell, ever.** `yt-dlp` is spawned with `shell: false` and an explicit `argv` array, so nothing in a title or path can be interpreted as a command.
- **URL allow-listing.** Only `http(s)` URLs on known YouTube hosts are accepted; IDs are regex-validated and the URL is rebuilt from scratch before use.
- **Filename sanitising.** Illegal characters and control codes are stripped, whitespace collapsed, trailing dots/spaces removed, reserved device names (`CON`, `NUL`, `COM1`…) escaped, and length capped.
- **Path containment.** `resolveWithin` rejects any path that escapes the destination folder, and protected system roots (`C:\Windows`, `/etc`, …) are refused as destinations.
- **Renderer hardening.** `contextIsolation: true`, `nodeIntegration: false`, a strict CSP, external links forced out to the default browser, and in-app navigation blocked.

### Testing

208 unit tests cover the security-critical and parsing-critical code — filename sanitising, path traversal, destination guards, URL/handle parsing, yt-dlp argv construction, English-dub format selection, AI re-dub caption parsing/translation/timeline planning, progress-line parsing, formatters, description-link extraction, manifest HTML escaping (including `javascript:`/`data:` URL rejection) and English-audio conversion markers, channel shelf merging with repeat removal, @handle channel sections and their `resources/<Channel>/<Section>/` output layout, per-video manifest pages, web API helpers (including extension-matched web filenames and the `englishDub` flag), and settings migration from v1. Two opt-in end-to-end tests exercise the live AI re-dub pipeline (Edge TTS synthesis + FFmpeg assembly/mux, with and without machine translation) and run only with `PV_REDOWN_E2E=1`, since they need network access and a local FFmpeg (`FFMPEG_PATH` overridable).

```bash
npm test
```

Beyond the unit suite, the pipeline was verified end-to-end against live YouTube content: playlist analysis (19 videos in ~0.9s), a full download with merge to MP4, duplicate skipping, cancel mid-flight, and pause/resume continuing from 27% to completion.

---

## Troubleshooting

**"yt-dlp was not found"** — Run `npm run fetch:binaries`, or set an explicit path in Settings → Dependencies. The Settings page shows the detected version of each binary.

**Downloads fail with "Sign in to confirm you're not a bot"** — YouTube is throttling the connection. Lower the parallel-downloads slider, wait a few minutes, and update yt-dlp (`npm run fetch:binaries -- --force`); it changes frequently to keep up with YouTube.

**Merging fails** — Check FFmpeg in Settings → Dependencies. MP4 output with the `avc1 + m4a` selector avoids re-encoding; if a source only offers VP9/AV1, try the MKV container.

**Nothing happens on a `/watch?v=…&list=…` link** — That's treated as a playlist by design. Strip the `list=` parameter to download the single video.

---

## Releasing

Tagged pushes build and publish the Windows and macOS installers automatically via GitHub Actions:

```bash
npm version patch && git push --follow-tags
```

See [RELEASING.md](RELEASING.md) for the full process, test builds, and code-signing setup.

## Licence

MIT © 2026 Franklin Alegu (FA). Application source only. `yt-dlp` (Unlicense) and FFmpeg (LGPL/GPL) are separate projects with their own licences and are downloaded at build time rather than vendored.
