import type {
  AudioFormat,
  BrowserCookieSource,
  DownloadOptions,
  ProxyConfig,
  VideoContainer,
  VideoQuality
} from '@shared/types';
import { resolveJavaScriptRuntime } from '../ffmpeg/binaries.js';

const HEIGHT_BY_QUALITY: Record<Exclude<VideoQuality, 'best' | 'audio-only'>, number> = {
  '2160p': 2160,
  '1440p': 1440,
  '1080p': 1080,
  '720p': 720,
  '480p': 480,
  '360p': 360
};

/**
 * Containers/formats yt-dlp can embed a cover thumbnail into.
 *
 * WebM and WAV are deliberately absent: yt-dlp errors out with
 * "Supported filetypes for thumbnail embedding are: mp3, mkv/mka, ogg/opus/
 * flac, m4a/mp4/m4v/mov" *after* the media has downloaded, so asking for a
 * thumbnail there makes every item fail and retry pointlessly.
 */
const THUMBNAIL_VIDEO_CONTAINERS = new Set<VideoContainer>(['mp4', 'mkv']);
const THUMBNAIL_AUDIO_FORMATS = new Set<AudioFormat>(['mp3', 'm4a', 'opus', 'flac']);

/**
 * Build a yt-dlp `-f` selector.
 *
 * We prefer separate video+audio streams (higher quality ceiling) but always
 * provide a progressive fallback so a download never hard-fails just because
 * the ideal combination is missing.
 */
export function buildFormatSelector(options: DownloadOptions): string {
  // English conversion: an `ba[language^=en]` branch is tried first so
  // YouTube's English track (original or auto-dubbed, e.g. `en-US`) wins
  // whenever the video offers one. Every branch still falls back to the
  // original-language streams, so a video with no English track downloads
  // exactly as before instead of failing.
  const english = options.convertToEnglish === true;

  if (options.audioOnly || options.quality === 'audio-only') {
    return english ? 'ba[language^=en]/bestaudio/best' : 'bestaudio/best';
  }

  if (options.quality === 'best') {
    return english ? 'bv*+ba[language^=en]/bv*+ba/b' : 'bv*+ba/b';
  }

  const height = HEIGHT_BY_QUALITY[options.quality as keyof typeof HEIGHT_BY_QUALITY] ?? 1080;

  // mp4 output benefits from avc1+m4a which never needs a re-encode.
  if (options.container === 'mp4') {
    const branches = [
      `bv*[height<=${height}][ext=mp4]+ba[ext=m4a]`,
      `bv*[height<=${height}]+ba`,
      `b[height<=${height}]`,
      'bv*+ba/b'
    ];
    if (english) {
      branches.unshift(
        `bv*[height<=${height}][ext=mp4]+ba[language^=en][ext=m4a]`,
        `bv*[height<=${height}]+ba[language^=en]`
      );
    }
    return branches.join('/');
  }

  const branches = [`bv*[height<=${height}]+ba`, `b[height<=${height}]`, 'bv*+ba/b'];
  if (english) branches.unshift(`bv*[height<=${height}]+ba[language^=en]`);
  return branches.join('/');
}

/** Full argv for downloading one video. Never interpolated into a shell. */
export function buildDownloadArgs(params: {
  url: string;
  outputTemplate: string;
  options: DownloadOptions;
  ffmpegPath: string;
  browserCookieSource?: BrowserCookieSource;
  cookiesFile?: string;
  proxy?: ProxyConfig;
  globalSpeedLimitKbps?: number;
  /** Resolve a single entry from a playlist/course by its 1-based position. */
  playlistItems?: number;
}): string[] {
  const {
    url,
    outputTemplate,
    options,
    ffmpegPath,
    browserCookieSource = 'none',
    cookiesFile,
    proxy,
    globalSpeedLimitKbps = 0,
    playlistItems
  } = params;

  const audioOnly = options.audioOnly || options.quality === 'audio-only';

  const args: string[] = [
    '--newline',
    '--progress',
    '--no-colors',
    '--no-warnings',
    '--ignore-config',
    '--no-mtime',
    '--retries', '5',
    '--fragment-retries', '10',
    '--socket-timeout', '30',
    '--concurrent-fragments', '4',
    '--ffmpeg-location', ffmpegPath,
    '--output', outputTemplate,
    '--format', buildFormatSelector(options)
  ];

  if (playlistItems === undefined) {
    args.push('--no-playlist');
  } else {
    // Resolving a course item through the full playlist keeps its chapter,
    // playlist index and course title — which the exact-title output template
    // below relies on. Empty the "NA" placeholder so a missing field collapses.
    args.push('--playlist-items', String(playlistItems), '--output-na-placeholder', '');
  }

  addYouTubeRuntimeArgs(args);
  if (options.convertToEnglish) {
    // Ask YouTube for its English localization so titles, descriptions and
    // chapters in the info JSON (and therefore the resource-links manifest)
    // come back in English where a localization exists. Discrete argv entry;
    // harmless for non-YouTube extractors, which ignore the namespace.
    args.push('--extractor-args', 'youtube:lang=en');
  }
  if (browserCookieSource !== 'none') args.push('--cookies-from-browser', browserCookieSource);
  if (cookiesFile) args.push('--cookies', cookiesFile);

  // Speed limiting: prefer per-job setting, fall back to global
  const effectiveSpeedLimit = options.speedLimitKbps || globalSpeedLimitKbps;
  if (effectiveSpeedLimit && effectiveSpeedLimit > 0) {
    args.push('--limit-rate', `${effectiveSpeedLimit}K`);
  } else if (options.rateLimitKbps && options.rateLimitKbps > 0) {
    args.push('--limit-rate', `${options.rateLimitKbps}K`);
  }

  // Proxy support — include auth if provided (was silently dropped)
  if (proxy?.enabled && proxy.host && proxy.port) {
    const auth = proxy.username
      ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password ?? '')}@`
      : '';
    const proxyUrl = `${proxy.type}://${auth}${proxy.host}:${proxy.port}`;
    args.push('--proxy', proxyUrl);
  }

  if (audioOnly) {
    args.push('--extract-audio', '--audio-format', options.audioFormat, '--audio-quality', '0');
  } else {
    args.push('--merge-output-format', options.container);
  }

  const thumbnailSupported = audioOnly
    ? THUMBNAIL_AUDIO_FORMATS.has(options.audioFormat)
    : THUMBNAIL_VIDEO_CONTAINERS.has(options.container);
  if (options.embedThumbnail && thumbnailSupported) {
    args.push('--embed-thumbnail');
  }

  if (options.writeSubtitles && !audioOnly) {
    // "auto" is a UI sentinel, not a language tag: hand yt-dlp `all` so the
    // video's own (including auto-generated) tracks are picked, rather than
    // asking for a literal subtitle language named "auto" and downloading none.
    const hasAuto = options.subtitleLanguages.includes('auto');
    const langs = options.subtitleLanguages.filter((lang) => lang && lang !== 'auto');
    const selector = langs.length ? langs.join(',') : hasAuto ? 'all' : 'en';
    args.push('--write-subs', '--write-auto-subs', '--sub-langs', selector, '--embed-subs');
  }

  // Metadata is cheap and makes the offline library far nicer to browse.
  args.push('--embed-metadata');

  // The info JSON carries the full description, chapters and channel URL,
  // which is what the resource manifest is built from. It is deleted again
  // once the manifest has absorbed it. AI re-dubbing also needs it (audio
  // language + caption tracks), even when no manifest is requested.
  if (options.writeResourceManifest || options.aiRedubToEnglish) {
    args.push('--write-info-json');
  }

  args.push(url);
  return args;
}

/** Argv for dumping playlist metadata as newline-delimited JSON. */
export function buildAnalyzeArgs(
  url: string,
  browserCookieSource: BrowserCookieSource = 'none',
  proxy?: ProxyConfig,
  cookiesFile?: string
): string[] {
  const args = [
    '--dump-single-json',
    '--flat-playlist',
    '--ignore-config',
    '--no-warnings',
    '--no-colors',
    '--socket-timeout', '30',
    '--retries', '3',
  ];
  addYouTubeRuntimeArgs(args);
  if (browserCookieSource !== 'none') args.push('--cookies-from-browser', browserCookieSource);
  if (cookiesFile) args.push('--cookies', cookiesFile);
  if (proxy?.enabled && proxy.host && proxy.port) {
    const auth = proxy.username
      ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password ?? '')}@`
      : '';
    const proxyUrl = `${proxy.type}://${auth}${proxy.host}:${proxy.port}`;
    args.push('--proxy', proxyUrl);
  }
  args.push(url);
  return args;
}

export function buildFormatProbeArgs(
  url: string,
  browserCookieSource: BrowserCookieSource = 'none',
  cookiesFile?: string,
  proxy?: ProxyConfig
): string[] {
  const args = [
    '--list-formats', '--no-playlist', '--ignore-config', '--no-warnings', '--no-colors',
    '--socket-timeout', '30', '--retries', '1'
  ];
  addYouTubeRuntimeArgs(args);
  if (browserCookieSource !== 'none') args.push('--cookies-from-browser', browserCookieSource);
  if (cookiesFile) args.push('--cookies', cookiesFile);
  if (proxy?.enabled && proxy.host && proxy.port) {
    const auth = proxy.username
      ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password ?? '')}@`
      : '';
    const proxyUrl = `${proxy.type}://${auth}${proxy.host}:${proxy.port}`;
    args.push('--proxy', proxyUrl);
  }
  args.push(url);
  return args;
}

function addYouTubeRuntimeArgs(args: string[]): void {
  args.push('--js-runtimes', `node:${resolveJavaScriptRuntime().node}`, '--remote-components', 'ejs:github');
}
