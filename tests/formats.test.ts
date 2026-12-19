import { describe, expect, it } from 'vitest';
import { buildDownloadArgs, buildFormatSelector } from '../backend/download/formats';
import { DEFAULT_DOWNLOAD_OPTIONS } from '../shared/types';

const base = { ...DEFAULT_DOWNLOAD_OPTIONS };

describe('buildFormatSelector', () => {
  it('caps height for a specific quality', () => {
    expect(buildFormatSelector({ ...base, quality: '720p' })).toContain('height<=720');
  });

  it('uses audio selectors when audio-only', () => {
    expect(buildFormatSelector({ ...base, audioOnly: true })).toBe('bestaudio/best');
  });

  it('prefers English audio branches when converting to English', () => {
    expect(buildFormatSelector({ ...base, audioOnly: true, convertToEnglish: true })).toBe(
      'ba[language^=en]/bestaudio/best'
    );
    const sel = buildFormatSelector({ ...base, quality: '1080p', convertToEnglish: true });
    expect(sel.startsWith('bv*[height<=1080][ext=mp4]+ba[language^=en][ext=m4a]')).toBe(true);
    // Original-language branches remain as fallbacks.
    expect(sel).toContain('bv*+ba/b');
    expect(buildFormatSelector({ ...base, quality: 'best', convertToEnglish: true })).toBe(
      'bv*+ba[language^=en]/bv*+ba/b'
    );
  });

  it('always has a fallback branch', () => {
    expect(buildFormatSelector({ ...base, quality: '1080p' })).toContain('bv*+ba/b');
  });
});

describe('buildDownloadArgs', () => {
  const args = (o = {}) =>
    buildDownloadArgs({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      outputTemplate: 'C:\\out\\01 - Test.%(ext)s',
      options: { ...base, ...o },
      ffmpegPath: 'C:\\bin\\ffmpeg.exe'
    });

  it('passes every value as a discrete argv entry', () => {
    const a = args();
    expect(a).toContain('--output');
    expect(a[a.indexOf('--output') + 1]).toBe('C:\\out\\01 - Test.%(ext)s');
    // No argument should be a joined shell string.
    expect(a.some((x) => x.includes('&&') || x.includes('|'))).toBe(false);
  });

  it('never downloads the whole playlist for a single item', () => {
    expect(args()).toContain('--no-playlist');
  });

  it('adds extraction flags for audio-only jobs', () => {
    const a = args({ audioOnly: true, audioFormat: 'flac' });
    expect(a).toContain('--extract-audio');
    expect(a[a.indexOf('--audio-format') + 1]).toBe('flac');
    expect(a).not.toContain('--merge-output-format');
  });

  it('adds subtitle flags only when requested', () => {
    expect(args()).not.toContain('--write-subs');
    const a = args({ writeSubtitles: true, subtitleLanguages: ['en', 'fr'] });
    expect(a[a.indexOf('--sub-langs') + 1]).toBe('en,fr');
  });

  it('applies a rate limit when set', () => {
    const a = args({ rateLimitKbps: 500 });
    expect(a[a.indexOf('--limit-rate') + 1]).toBe('500K');
  });

  it('puts the URL last', () => {
    const a = args();
    expect(a[a.length - 1]).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  });

  it('requests the English localization when converting to English', () => {
    const a = args({ convertToEnglish: true });
    expect(a).toContain('--extractor-args');
    expect(a[a.indexOf('--extractor-args') + 1]).toBe('youtube:lang=en');
    expect(a[a.indexOf('--format') + 1]).toContain('[language^=en]');
    // Off by default: no localization request, plain selectors.
    expect(args()).not.toContain('--extractor-args');
    expect(args({ convertToEnglish: false })).not.toContain('--extractor-args');
  });

  it('adds YouTube JavaScript challenge solving arguments', () => {
    const a = args();
    expect(a).toContain('--js-runtimes');
    expect(a[a.indexOf('--js-runtimes') + 1]).toMatch(/^node:/);
    expect(a).toContain('--remote-components');
    expect(a[a.indexOf('--remote-components') + 1]).toBe('ejs:github');
  });

  it('embeds thumbnails only into containers yt-dlp supports', () => {
    expect(args({ container: 'mp4', embedThumbnail: true })).toContain('--embed-thumbnail');
    expect(args({ container: 'mkv', embedThumbnail: true })).toContain('--embed-thumbnail');
    // WebM and WAV reject thumbnail embedding after the media has downloaded.
    expect(args({ container: 'webm', embedThumbnail: true })).not.toContain('--embed-thumbnail');
    expect(args({ audioOnly: true, audioFormat: 'mp3', embedThumbnail: true })).toContain('--embed-thumbnail');
    expect(args({ audioOnly: true, audioFormat: 'flac', embedThumbnail: true })).toContain('--embed-thumbnail');
    expect(args({ audioOnly: true, audioFormat: 'wav', embedThumbnail: true })).not.toContain('--embed-thumbnail');
  });

  it('maps the "auto" subtitle sentinel to all available tracks', () => {
    const auto = args({ writeSubtitles: true, subtitleLanguages: ['auto'] });
    expect(auto[auto.indexOf('--sub-langs') + 1]).toBe('all');
    const mixed = args({ writeSubtitles: true, subtitleLanguages: ['auto', 'en'] });
    expect(mixed[mixed.indexOf('--sub-langs') + 1]).toBe('en');
  });
});
