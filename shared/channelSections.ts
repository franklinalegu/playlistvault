/**
 * Channel-archive sections: pure helpers shared by the desktop backend, the
 * renderer and (mirrored in plain JS) the web API in `api/analyze.js`.
 *
 * Dependency-free by design — no Node imports, so this file is safe to pull
 * into the browser bundle. Keep the section list/order here in sync with the
 * allow-list duplicated in `api/analyze.js`.
 */
import type { ChannelSection, ChannelSectionSummary, PlaylistVideo } from './types';

export interface ChannelSectionMeta {
  /** Request/API id (`uploads`, `shorts`, …). */
  id: ChannelSection;
  /** YouTube channel tab this section sweeps (`/shorts`, `/courses`, …). */
  tab: string;
  /** Legacy per-video `section` tag stamped on swept videos. */
  tag: NonNullable<PlaylistVideo['section']>;
  label: string;
  description: string;
}

/** Canonical sweepAll order: full videos first, then the specialised shelves. */
export const CHANNEL_SECTION_META: readonly ChannelSectionMeta[] = [
  { id: 'uploads', tab: 'videos', tag: 'uploads', label: 'Full videos', description: 'Regular long-form uploads and full clips' },
  { id: 'shorts', tab: 'shorts', tag: 'shorts', label: 'Shorts', description: 'Short-form vertical videos' },
  { id: 'streams', tab: 'streams', tag: 'streams', label: 'Live streams', description: 'Live broadcasts and past streams' },
  { id: 'podcasts', tab: 'podcasts', tag: 'podcast', label: 'Podcasts', description: 'Podcast sessions from the Podcasts shelf' },
  { id: 'courses', tab: 'courses', tag: 'course', label: 'Courses', description: 'Course shelves published by the channel' },
  { id: 'playlists', tab: 'playlists', tag: 'playlist', label: 'Playlists', description: 'Videos in the channel’s own playlists' },
];

export const ALL_CHANNEL_SECTIONS: readonly ChannelSection[] = CHANNEL_SECTION_META.map((m) => m.id);

const SECTION_BY_TAG = new Map<ChannelSectionMeta['tag'], ChannelSectionMeta>(
  CHANNEL_SECTION_META.map((m) => [m.tag, m])
);

/**
 * Clean up a caller-supplied section list: drops unknown ids and duplicates
 * and returns canonical order. Undefined/empty means "the entire channel"
 * (back-compat for callers that predate section selection).
 */
export function resolveChannelSections(requested?: readonly string[] | null): ChannelSection[] {
  if (!requested?.length) return [...ALL_CHANNEL_SECTIONS];
  const wanted = new Set(requested);
  return CHANNEL_SECTION_META.filter((m) => wanted.has(m.id)).map((m) => m.id);
}

/** Map a video's legacy section tag back to its selectable section id. */
export function channelSectionOf(video: PlaylistVideo): ChannelSection {
  // Videos swept before section tags existed (or single-playlist items inside
  // a channel archive) have no tag — they are plain uploads by origin.
  return SECTION_BY_TAG.get(video.section ?? 'uploads')?.id ?? 'uploads';
}

// ---------------------------------------------------------------------------
// Output grouping: where a channel video lands on disk, relative to the
// channel folder. Layout (desktop + web parity):
//
//   resources/<Channel>/<group…>/<numbered title>.<real ext>
//
// with groups `Full videos`, `Shorts`, `Live streams`, `Podcasts/[show]`,
// `Courses/[course]`, `Playlists/[playlist]`. Segments are pre-sanitised
// here (pure, no Node) so every platform produces identical paths.
// ---------------------------------------------------------------------------

const RESERVED_SEGMENTS = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

/** Make one path segment safe for every filesystem we ship to. Never empty. */
export function sanitizeFolderSegment(input: string, fallback = 'Untitled'): string {
  // eslint-disable-next-line no-control-regex
  let segment = (input ?? '').replace(/[<>:"/\\|?*\u0000-\u001F]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '');
  if (segment.length > 80) segment = segment.slice(0, 80).trim().replace(/[. ]+$/g, '');
  if (!segment) segment = fallback;
  if (RESERVED_SEGMENTS.has(segment.split('.')[0].toUpperCase())) segment = `_${segment}`;
  return segment;
}

/**
 * Relative folder segments for one channel video (e.g. `['Courses', 'Rust 101']`).
 * Unknown/legacy videos fall back to their playlist title, then Full videos.
 */
export function channelGroupSegments(video: PlaylistVideo): string[] {
  const title = video.playlistTitle?.trim() ? sanitizeFolderSegment(video.playlistTitle) : null;
  switch (video.section) {
    case 'shorts':
      return ['Shorts'];
    case 'streams':
      return ['Live streams'];
    case 'podcast':
      return title && title !== 'Podcasts' ? ['Podcasts', title] : ['Podcasts'];
    case 'course':
      return title && title !== 'Courses' ? ['Courses', title] : ['Courses'];
    case 'playlist':
      return title ? ['Playlists', title] : ['Playlists'];
    case 'uploads':
      return ['Full videos'];
    default: {
      const uploader = video.uploader?.trim() ? sanitizeFolderSegment(video.uploader) : null;
      return title && title !== uploader ? [title] : ['Full videos'];
    }
  }
}

/** `channelGroupSegments` joined for URL-ish stores (web library paths use `/`). */
export function channelGroupFolder(video: PlaylistVideo): string {
  return channelGroupSegments(video).join('/');
}

/** Roll videos up per section (present sections only, canonical order). */
export function summarizeChannelSections(videos: readonly PlaylistVideo[]): ChannelSectionSummary[] {
  const byId = new Map<ChannelSection, ChannelSectionSummary>();
  for (const video of videos) {
    const id = channelSectionOf(video);
    const meta = CHANNEL_SECTION_META.find((m) => m.id === id)!;
    const row = byId.get(id) ?? {
      section: id,
      label: meta.label,
      count: 0,
      availableCount: 0,
      totalDurationSeconds: 0,
    };
    row.count += 1;
    if (video.isAvailable) row.availableCount += 1;
    row.totalDurationSeconds += video.durationSeconds;
    byId.set(id, row);
  }
  return CHANNEL_SECTION_META
    .filter((m) => byId.has(m.id))
    .map((m) => byId.get(m.id)!);
}

// ---------------------------------------------------------------------------
// Handle input: "@MrBeast", "MrBeast", "youtube.com/@MrBeast/videos", …
// ---------------------------------------------------------------------------

/** Channel tabs that may follow a handle (`@x/shorts`) or a channel base URL. */
const CHANNEL_TABS = new Set([
  'videos', 'shorts', 'streams', 'live', 'featured', 'community',
  'channels', 'about', 'playlists', 'podcasts', 'courses', 'search',
]);

/** Single words that are channel tabs, not bare handles ("shorts" alone). */
const RESERVED_BARE_WORDS = new Set([...CHANNEL_TABS, 'watch', 'playlist', 'results', 'feed', 'you']);

/** Bare hostnames that look like handles to the bare-token regex ("youtube.com"). */
const RESERVED_BARE_HOSTS = new Set(['youtube.com', 'youtu.be', 'google.com', 'gmail.com']);

/**
 * YouTube handle shape: 3–30 chars of letters, numbers and `.`/`_`/`-`,
 * starting and ending alphanumerically. Anchored whole-string matching is
 * the security boundary — anything with spaces or shell-ish characters
 * (`;`, `&`, `$`, backticks, slashes beyond one tab) never matches, and the
 * caller always rebuilds the URL from the captured handle.
 * Returns the handle WITHOUT the leading `@`, or null when not a handle.
 */
const HANDLE_RE = /^([A-Za-z0-9][A-Za-z0-9._-]{1,28}[A-Za-z0-9])$/;

function matchHandle(candidate: string): string | null {
  const m = HANDLE_RE.exec(candidate);
  if (!m) return null;
  if (/^\.|\.$/.test(m[1]) || m[1].includes('..')) return null;
  return m[1];
}

export function normalizeYouTubeHandle(raw: string): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  // "@Handle" / "@Handle/<tab>" / bare "Handle" (no @, no host, no slash).
  const atMatch = /^@([^/]+)(?:\/([A-Za-z]+))?\/?$/.exec(trimmed);
  if (atMatch) {
    if (atMatch[2] && !CHANNEL_TABS.has(atMatch[2].toLowerCase())) return null;
    return matchHandle(atMatch[1]);
  }
  if (!trimmed.includes('/') && !trimmed.includes('@')) {
    const lower = trimmed.toLowerCase();
    if (RESERVED_BARE_WORDS.has(lower) || RESERVED_BARE_HOSTS.has(lower)) return null;
    return matchHandle(trimmed);
  }

  // URL-ish forms: "[scheme://][host/]@Handle[/<tab>]".
  const pathMatch = /^(?:https?:\/\/)?(?:[A-Za-z0-9-]+\.)*youtube\.com\/@([^/?#]+)(?:\/([A-Za-z]+))?\/?(?:[?#].*)?$/.exec(trimmed);
  if (pathMatch) {
    if (pathMatch[2] && !CHANNEL_TABS.has(pathMatch[2].toLowerCase())) return null;
    return matchHandle(pathMatch[1]);
  }
  return null;
}

/** True when the input resolves to a whole channel (handle or channel URL). */
export function looksLikeYouTubeChannelInput(raw: string): boolean {
  if (normalizeYouTubeHandle(raw)) return true;
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return false;
  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    const host = url.hostname.toLowerCase();
    if (host !== 'youtube.com' && !host.endsWith('.youtube.com')) return false;
    return /^\/(@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)/.test(url.pathname);
  } catch {
    return false;
  }
}
