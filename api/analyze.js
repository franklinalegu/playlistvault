/**
 * POST /api/analyze — playlist/video metadata for the web build.
 *
 * Body: { url: string, quality?: 'best'|'2160p'|'1440p'|'1080p'|'720p'|'480p'|'360p'|'audio-only' }
 * Returns: { ok: true, data: PlaylistInfo } | { ok: false, error }
 *
 * Strategy:
 *  1. Validate + normalize to YouTube/Udemy only (same allow-list as desktop),
 *     including bare channel handles ("@NationCre8tive") which rebuild to
 *     `https://www.youtube.com/@NationCre8tive`.
 *  2. If yt-dlp is available on the host, run `--dump-single-json --flat-playlist`
 *     (20s cap for serverless) and map to PlaylistInfo. Channels sweep the
 *     caller-selected sections (uploads/shorts/streams/podcasts/courses/
 *     playlists, best-effort per tab) — self-host for whole-channel fetches;
 *     the hosted function will time out on very large channels.
 *  3. Otherwise, for single YouTube videos, fall back to oEmbed (no key needed)
 *     so the web app still works without a binary. Playlists need yt-dlp —
 *     return 503 with an actionable message.
 *
 * Deploy notes:
 *  - Vercel hobby has a ~10s function limit: keep SOCKET_TIMEOUT low.
 *  - Self-hosted Node with `yt-dlp` on PATH gets full playlist support.
 */
import { spawn } from 'node:child_process';

export const config = { maxDuration: 25 };

const YT_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'www.youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com',
]);

function isYouTubeHost(host) {
  const h = host.toLowerCase();
  if (YT_HOSTS.has(h)) return true;
  return h.endsWith('.youtube.com') || h === 'youtu.be';
}

// Channel sections — mirror of shared/channelSections.ts (keep in sync).
const CHANNEL_SECTIONS = ['uploads', 'shorts', 'streams', 'podcasts', 'courses', 'playlists'];
const SECTION_TAG = { uploads: 'uploads', shorts: 'shorts', streams: 'streams', podcasts: 'podcast', courses: 'course', playlists: 'playlist' };
const CHANNEL_TABS = new Set(['videos', 'shorts', 'streams', 'live', 'featured', 'community', 'channels', 'about', 'playlists', 'podcasts', 'courses', 'search']);
const RESERVED_BARE = new Set([...CHANNEL_TABS, 'watch', 'playlist', 'results', 'feed', 'you', 'youtube.com', 'youtu.be', 'google.com', 'gmail.com']);
const HANDLE_RE = /^([A-Za-z0-9][A-Za-z0-9._-]{1,28}[A-Za-z0-9])$/;

function matchHandle(candidate) {
  const m = HANDLE_RE.exec(candidate);
  if (!m || m[1].includes('..') || m[1].endsWith('.')) return null;
  return m[1];
}

/** "@Handle" / bare "Handle" / "youtube.com/@Handle[/tab]" → handle or null. */
function normalizeHandleCandidate(raw) {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const atMatch = /^@([^/]+)(?:\/([A-Za-z]+))?\/?$/.exec(trimmed);
  if (atMatch) {
    if (atMatch[2] && !CHANNEL_TABS.has(atMatch[2].toLowerCase())) return null;
    return matchHandle(atMatch[1]);
  }
  if (!trimmed.includes('/') && !trimmed.includes('@')) {
    if (RESERVED_BARE.has(trimmed.toLowerCase())) return null;
    return matchHandle(trimmed);
  }
  const pathMatch = /^(?:https?:\/\/)?(?:[A-Za-z0-9-]+\.)*youtube\.com\/@([^/?#]+)(?:\/([A-Za-z]+))?\/?(?:[?#].*)?$/.exec(trimmed);
  if (pathMatch) {
    if (pathMatch[2] && !CHANNEL_TABS.has(pathMatch[2].toLowerCase())) return null;
    return matchHandle(pathMatch[1]);
  }
  return null;
}

/** Unknown/empty selection means the entire channel (desktop parity). */
function resolveSections(requested) {
  if (!Array.isArray(requested) || !requested.length) return [...CHANNEL_SECTIONS];
  return CHANNEL_SECTIONS.filter((s) => requested.includes(s));
}

export function parseUrl(raw) {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return { valid: false, reason: 'Enter a URL to continue.' };
  let url;
  try {
    url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
  } catch {
    return { valid: false, reason: 'That does not look like a valid URL.' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { valid: false, reason: 'Only http(s) links are supported.' };
  }
  const host = url.hostname.toLowerCase();
  if (host === 'udemy.com' || host.endsWith('.udemy.com')) {
    const m = url.pathname.match(/^\/course\/([^/]+)/);
    if (!m) return { valid: false, platform: 'udemy', reason: 'That Udemy link is not a course or lecture URL.' };
    return { valid: true, platform: 'udemy', normalized: trimmed };
  }
  // Bare handle (no scheme): checked before the host allow-list because
  // "https://@handle" parses to a nonsense host. Rebuilt from the handle.
  if (!trimmed.includes('://')) {
    const handle = normalizeHandleCandidate(trimmed);
    if (handle) {
      return { valid: true, platform: 'youtube', kind: 'channel', normalized: `https://www.youtube.com/@${handle}` };
    }
  }
  if (!isYouTubeHost(host)) {
    return { valid: false, platform: 'youtube', reason: 'Only YouTube and Udemy links are supported right now.' };
  }
  const playlistId = url.searchParams.get('list');
  if (playlistId) {
    const videoId = url.searchParams.get('v') || (host.includes('youtu.be') ? url.pathname.slice(1).split(/[/?]/)[0] : null);
    return { valid: true, platform: 'youtube', kind: 'playlist', playlistId, videoId, normalized: trimmed };
  }
  if (/^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)/.test(url.pathname)) {
    if (url.pathname.startsWith('/@') && !normalizeHandleCandidate(url.pathname.slice(1).split('/')[0])) {
      return { valid: false, platform: 'youtube', reason: 'That @handle does not look like a valid YouTube handle.' };
    }
    return { valid: true, platform: 'youtube', kind: 'channel', normalized: `https://www.youtube.com${url.pathname}` };
  }
  const videoId = url.searchParams.get('v') || (host.includes('youtu.be') ? url.pathname.slice(1).split(/[/?]/)[0] : null);
  return { valid: true, platform: 'youtube', kind: 'video', playlistId, videoId, normalized: trimmed };
}

function estimateBytes(totalSeconds, quality) {
  const mbPerMin = {
    '360p': 7, '480p': 12, '720p': 25, '1080p': 50,
    '1440p': 90, '2160p': 180, best: 60, 'audio-only': 2,
  }[quality] ?? 50;
  return Math.round((totalSeconds / 60) * mbPerMin * 1_000_000);
}

function runYtDlpJson(url) {
  return new Promise((resolve, reject) => {
    const baseArgs = [
      '--dump-single-json', '--flat-playlist', '--ignore-config',
      '--no-warnings', '--no-colors', '--socket-timeout', '12', '--retries', '1',
    ];

    // YouTube now needs a JavaScript runtime for signature/n-sig solving. The
    // desktop app bundles Node; a self-hosted API can reuse the Node that runs
    // this function. Older yt-dlp builds reject the flags, so every binary is
    // also tried without them (ENOENT / "no such option" falls through).
    const runtimeArgs = [
      '--js-runtimes', `node:${process.execPath}`,
      '--remote-components', 'ejs:github',
    ];
    const attempts = [];
    for (const bin of ['yt-dlp', 'yt_dlp']) {
      attempts.push({ bin, args: [...baseArgs, ...runtimeArgs, url] });
      attempts.push({ bin, args: [...baseArgs, url] });
    }

    const tryNext = (i) => {
      if (i >= attempts.length) {
        return reject(Object.assign(new Error('YTDLP_MISSING'), { code: 'YTDLP_MISSING' }));
      }
      const { bin, args } = attempts[i];

      let settled = false;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };
      const advance = () => {
        if (settled) return;
        settled = true;
        tryNext(i + 1);
      };

      const child = spawn(bin, args, { shell: false, windowsHide: true, timeout: 20000 });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; if (out.length > 8_000_000) child.kill(); });
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', (e) => {
        // A spawn error is followed by 'close'; settle here so the two never
        // race (previously the close handler rejected with "yt-dlp exited" and
        // masked the yt_dlp/oEmbed fallback).
        if (e?.code === 'ENOENT') return advance();
        settle(reject, e);
      });
      child.on('close', (code) => {
        if (settled) return;
        if (code !== 0) {
          // Unknown flags mean an older yt-dlp — retry the same binary without
          // the JS-runtime args before giving up.
          if (/enoent/i.test(err) || /no such option.*(--js-runtimes|--remote-components)/i.test(err)) {
            return advance();
          }
          const last = err.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('ERROR:')).pop();
          return settle(reject, new Error(last?.replace(/^ERROR:\s*/, '') || `yt-dlp exited (${code}).`));
        }
        settle(resolve, out);
      });
    };
    tryNext(0);
  });
}

function pickThumb(entry) {
  if (entry.thumbnail) return entry.thumbnail;
  const list = entry.thumbnails ?? [];
  if (!list.length) return undefined;
  return [...list].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url;
}

function mapToPlaylist(data, parsed, quality, sourceUrl, section, playlistTitleOverride) {
  const rawEntries = Array.isArray(data.entries) ? data.entries.filter(Boolean) : [data];
  // Same video can appear twice in a flat dump — keep the first, drop repeats.
  const seenIds = new Set();
  const uniqueEntries = rawEntries.filter((entry, i) => {
    const id = entry.id ?? `unknown-${i}`;
    if (seenIds.has(id)) return false;
    seenIds.add(id);
    return true;
  });
  const duplicateCount = rawEntries.length - uniqueEntries.length;
  const videos = uniqueEntries.map((entry, i) => {
    const title = entry.title?.trim() || 'Untitled video';
    const unavailable = !entry.title || entry.title === '[Deleted video]' || entry.title === '[Private video]'
      || ['private', 'needs_auth', 'subscriber_only', 'premium_only'].includes((entry.availability ?? '').toLowerCase());
    const playlistTitle = playlistTitleOverride || entry.playlist_title?.trim?.() || entry.playlist?.trim?.() || undefined;
    return {
      id: entry.id ?? `unknown-${i}`,
      title,
      durationSeconds: Math.max(0, Math.round(entry.duration ?? 0)),
      thumbnail: pickThumb(entry),
      uploader: entry.uploader ?? entry.channel ?? data.uploader ?? data.channel,
      ...(playlistTitle ? { playlistTitle } : {}),
      ...(section ? { section } : {}),
      url: entry.webpage_url || (entry.url?.startsWith('http') ? entry.url : `https://www.youtube.com/watch?v=${entry.id ?? ''}`),
      index: i + 1,
      isAvailable: !unavailable,
      ...(unavailable ? { unavailableReason: 'Unavailable' } : {}),
    };
  });
  const total = videos.reduce((s, v) => s + v.durationSeconds, 0);
  return {
    id: data.id ?? parsed.playlistId ?? parsed.videoId ?? 'unknown',
    title: data.title?.trim() || 'Untitled playlist',
    creator: data.uploader ?? data.channel ?? 'Unknown creator',
    platform: parsed.platform ?? 'youtube',
    kind: parsed.kind === 'channel' ? 'channel' : Array.isArray(data.entries) ? 'playlist' : 'video',
    ...(duplicateCount ? { duplicateCount } : {}),
    channelUrl: data.channel_url ?? data.uploader_url,
    thumbnail: pickThumb(data) ?? videos.find((v) => v.thumbnail)?.thumbnail,
    description: data.description?.slice(0, 800),
    videoCount: videos.length,
    totalDurationSeconds: total,
    estimatedBytes: estimateBytes(total, quality),
    videos,
    sourceUrl,
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Whole-channel sweep for the web build: uploads come from the main fetch,
 * other selected tabs are best-effort extra fetches merged + de-duplicated
 * (desktop analyzer parity; playlist expansion capped lower for timeouts).
 */
async function buildChannelPlaylist(mainData, parsed, quality, requestedSections) {
  const wanted = new Set(resolveSections(requestedSections));
  const base = mapToPlaylist(mainData, parsed, quality, parsed.normalized, 'uploads');
  const lists = [];
  if (wanted.has('uploads')) lists.push(base.videos);

  const channelBase = parsed.normalized.replace(/\/(videos|shorts|streams|live|featured|community|channels|about|playlists|podcasts|courses)\/?$/i, '');
  const tabUrl = (tab) => `${channelBase}/${tab}`;
  const fetchTab = async (url) => JSON.parse((await runYtDlpJson(url)).trim());

  for (const [sectionId, shelfTitle] of [['shorts', 'Shorts'], ['streams', 'Live streams'], ['podcasts', undefined], ['courses', undefined]]) {
    if (!wanted.has(sectionId)) continue;
    try {
      const data = await fetchTab(tabUrl(sectionId));
      const mapped = mapToPlaylist(data, parsed, quality, parsed.normalized, SECTION_TAG[sectionId], shelfTitle);
      if (mapped.videos.length) lists.push(mapped.videos);
    } catch { /* shelf absent on this channel — skip silently */ }
  }

  if (wanted.has('playlists')) {
    try {
      const shelf = await fetchTab(tabUrl('playlists'));
      const refs = (Array.isArray(shelf.entries) ? shelf.entries.filter(Boolean) : [])
        .filter((e) => (e._type ?? '').toLowerCase().includes('playlist') || /[?&]list=|\/playlist\?|\/podcasts\//i.test(e.webpage_url ?? e.url ?? ''))
        .slice(0, 5);
      for (const ref of refs) {
        const refUrl = ref.webpage_url || (ref.url?.startsWith('http') ? ref.url : null);
        if (!refUrl) continue;
        try {
          const data = await fetchTab(refUrl);
          const mapped = mapToPlaylist(data, parsed, quality, parsed.normalized, 'playlist', ref.title?.trim() || data.title?.trim());
          if (mapped.videos.length) lists.push(mapped.videos);
        } catch { /* one bad playlist must not sink the archive */ }
      }
    } catch { /* no playlists shelf — skip */ }
  }

  const seen = new Set();
  const videos = [];
  for (const list of lists) {
    for (const video of list) {
      if (seen.has(video.id)) continue;
      seen.add(video.id);
      videos.push(video);
    }
  }
  videos.forEach((video, i) => { video.index = i + 1; });
  const duplicateCount = lists.reduce((sum, l) => sum + l.length, 0) - videos.length;
  const total = videos.reduce((s, v) => s + v.durationSeconds, 0);

  const tagToSection = { uploads: 'uploads', shorts: 'shorts', streams: 'streams', podcast: 'podcasts', course: 'courses', playlist: 'playlists' };
  const labels = { uploads: 'Full videos', shorts: 'Shorts', streams: 'Live streams', podcasts: 'Podcasts', courses: 'Courses', playlists: 'Playlists' };
  const sections = CHANNEL_SECTIONS.map((sectionId) => {
    const inSection = videos.filter((v) => (tagToSection[v.section ?? 'uploads'] ?? 'uploads') === sectionId);
    return inSection.length
      ? { section: sectionId, label: labels[sectionId], count: inSection.length, availableCount: inSection.filter((v) => v.isAvailable).length, totalDurationSeconds: inSection.reduce((s, v) => s + v.durationSeconds, 0) }
      : null;
  }).filter(Boolean);

  return {
    ...base,
    kind: 'channel',
    videos,
    videoCount: videos.length,
    sections,
    ...(duplicateCount ? { duplicateCount } : {}),
    totalDurationSeconds: total,
    estimatedBytes: estimateBytes(total, quality),
  };
}

async function oembedFallback(url) {
  const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`, {
    headers: { 'User-Agent': 'playlistvault-web' },
  });
  if (!res.ok) throw new Error('OEMBED_FAILED');
  const o = await res.json();
  const now = new Date().toISOString();
  const video = {
    id: `oembed-${Buffer.from(url).toString('base64url').slice(0, 12)}`,
    title: o.title ?? 'YouTube video',
    durationSeconds: 0,
    thumbnail: o.thumbnail_url,
    uploader: o.author_name,
    url,
    index: 1,
    isAvailable: true,
  };
  return {
    id: video.id,
    title: video.title,
    creator: o.author_name ?? 'YouTube',
    platform: 'youtube',
    thumbnail: o.thumbnail_url,
    videoCount: 1,
    totalDurationSeconds: 0,
    estimatedBytes: estimateBytes(0, '1080p'),
    videos: [video],
    sourceUrl: url,
    fetchedAt: now,
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, error: 'Use POST.' });
  }
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const { url, quality = '1080p', channelSections } = body ?? {};
  const parsed = parseUrl(url ?? '');
  if (!parsed.valid) return res.status(400).json({ ok: false, error: parsed.reason ?? 'Invalid URL.' });

  // Try yt-dlp first (full fidelity).
  try {
    const stdout = await runYtDlpJson(parsed.normalized);
    const data = JSON.parse(stdout.trim());
    const playlist = parsed.kind === 'channel'
      ? await buildChannelPlaylist(data, parsed, quality, channelSections)
      : mapToPlaylist(data, parsed, quality, parsed.normalized);
    return res.status(200).json({ ok: true, data: playlist });
  } catch (e) {
    if (e?.code !== 'YTDLP_MISSING') {
      // yt-dlp ran but the link failed — surface its message.
      const msg = e instanceof Error ? e.message : 'Could not read that link.';
      if (!/YTDLP_MISSING|OEMBED/.test(msg)) {
        return res.status(422).json({ ok: false, error: msg });
      }
    }
    // No binary on host — single-video fallback via oEmbed.
    if (parsed.platform === 'youtube' && parsed.kind === 'video') {
      try {
        const playlist = await oembedFallback(parsed.normalized);
        return res.status(200).json({ ok: true, data: playlist });
      } catch {
        /* fall through to 503 */
      }
    }
    return res.status(503).json({
      ok: false,
      error: 'Playlist analysis needs the yt-dlp engine, which is not installed on this web host. ' +
        'Install the desktop app for full playlists, or self-host the web API with yt-dlp on PATH.',
      code: 'YTDLP_MISSING',
    });
  }
}
