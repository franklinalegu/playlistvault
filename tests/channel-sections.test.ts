import { describe, expect, it, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALL_CHANNEL_SECTIONS,
  channelGroupSegments,
  looksLikeYouTubeChannelInput,
  normalizeYouTubeHandle,
  resolveChannelSections,
  summarizeChannelSections,
} from '../shared/channelSections';
import { parseYouTubeUrl } from '../backend/util/sanitize';
import { parseSourceUrl } from '../backend/util/platform';
import { DownloadManager } from '../backend/download/downloadManager';
import { DEFAULT_DOWNLOAD_OPTIONS, type DownloadJob, type DownloadItem, type PlaylistInfo, type PlaylistVideo } from '../shared/types';
import { extensionFromResponse, safeFileStem } from '../src/web/store';
// Plain-JS serverless endpoint (no declarations shipped).
// @ts-expect-error -- api/analyze.js is untyped JS mirroring shared/channelSections
import { parseUrl as parseWebUrl } from '../api/analyze.js';

function video(id: string, over: Partial<PlaylistVideo> = {}): PlaylistVideo {
  return {
    id,
    title: `Title ${id}`,
    durationSeconds: 60,
    url: `https://www.youtube.com/watch?v=${id}`,
    index: 1,
    isAvailable: true,
    ...over,
  };
}

describe('normalizeYouTubeHandle', () => {
  it('accepts the examples users actually paste', () => {
    expect(normalizeYouTubeHandle('@NationCre8tive')).toBe('NationCre8tive');
    expect(normalizeYouTubeHandle('NationCre8tive')).toBe('NationCre8tive');
    expect(normalizeYouTubeHandle('@NationCre8tive/shorts')).toBe('NationCre8tive');
    expect(normalizeYouTubeHandle('@NationCre8tive/videos')).toBe('NationCre8tive');
    expect(normalizeYouTubeHandle('youtube.com/@NationCre8tive')).toBe('NationCre8tive');
    expect(normalizeYouTubeHandle('www.youtube.com/@Mr.Beast')).toBe('Mr.Beast');
    expect(normalizeYouTubeHandle('https://www.youtube.com/@SomeChannel')).toBe('SomeChannel');
    expect(normalizeYouTubeHandle('  @PaddedHandle  ')).toBe('PaddedHandle');
  });

  it('rejects anything that is not a clean handle', () => {
    expect(normalizeYouTubeHandle('')).toBeNull();
    expect(normalizeYouTubeHandle('@ab')).toBeNull(); // handles are 3+ chars
    expect(normalizeYouTubeHandle('@bad handle')).toBeNull();
    expect(normalizeYouTubeHandle('@evil;rm -rf /')).toBeNull();
    expect(normalizeYouTubeHandle('@@double')).toBeNull();
    expect(normalizeYouTubeHandle('@handle!')).toBeNull();
    expect(normalizeYouTubeHandle('@handle/unknowntab')).toBeNull();
    expect(normalizeYouTubeHandle('shorts')).toBeNull(); // a tab, not a handle
    expect(normalizeYouTubeHandle('youtube.com')).toBeNull(); // a host, not a handle
    expect(normalizeYouTubeHandle('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBeNull();
  });
});

describe('handle routing (desktop parser)', () => {
  it('routes bare handles to a rebuilt channel URL', () => {
    for (const input of ['@NationCre8tive', 'NationCre8tive', 'youtube.com/@NationCre8tive']) {
      const r = parseSourceUrl(input);
      expect(r.valid, input).toBe(true);
      expect(r.kind).toBe('channel');
      expect(r.normalized).toBe('https://www.youtube.com/@NationCre8tive');
    }
    expect(parseYouTubeUrl('@NationCre8tive/shorts').normalized).toBe('https://www.youtube.com/@NationCre8tive');
  });

  it('keeps tab suffixes on scheme-ful channel URLs', () => {
    const r = parseSourceUrl('https://www.youtube.com/@SomeChannel/shorts');
    expect(r.kind).toBe('channel');
    expect(r.normalized).toBe('https://www.youtube.com/@SomeChannel/shorts');
  });

  it('rejects junk handles instead of forwarding them to yt-dlp', () => {
    expect(parseSourceUrl('@bad handle!').valid).toBe(false);
    expect(parseYouTubeUrl('https://www.youtube.com/@bad%20handle').valid).toBe(false);
  });

  it('detects channel input for the UI section picker', () => {
    expect(looksLikeYouTubeChannelInput('@NationCre8tive')).toBe(true);
    expect(looksLikeYouTubeChannelInput('https://www.youtube.com/channel/UCabc123')).toBe(true);
    expect(looksLikeYouTubeChannelInput('https://www.youtube.com/playlist?list=PLx')).toBe(false);
    expect(looksLikeYouTubeChannelInput('https://www.udemy.com/course/react/')).toBe(false);
    expect(looksLikeYouTubeChannelInput('')).toBe(false);
  });
});

describe('web analyze endpoint parsing (api/analyze.js parity)', () => {
  it('accepts bare handles and rebuilds the channel URL', () => {
    expect(parseWebUrl('@NationCre8tive')).toMatchObject({
      valid: true,
      kind: 'channel',
      normalized: 'https://www.youtube.com/@NationCre8tive',
    });
    expect(parseWebUrl('NationCre8tive').kind).toBe('channel');
    expect(parseWebUrl('https://www.youtube.com/@NationCre8tive/shorts').kind).toBe('channel');
    expect(parseWebUrl('https://www.youtube.com/playlist?list=PLx').kind).toBe('playlist');
    expect(parseWebUrl('@bad handle!').valid).toBe(false);
  });
});

describe('resolveChannelSections', () => {
  it('defaults to the entire channel', () => {
    expect(resolveChannelSections()).toEqual([...ALL_CHANNEL_SECTIONS]);
    expect(resolveChannelSections([])).toEqual([...ALL_CHANNEL_SECTIONS]);
    expect(resolveChannelSections(null)).toEqual([...ALL_CHANNEL_SECTIONS]);
  });

  it('keeps the canonical order, drops duplicates and unknowns', () => {
    expect(resolveChannelSections(['playlists', 'shorts', 'uploads', 'shorts', 'bogus'])).toEqual([
      'uploads',
      'shorts',
      'playlists',
    ]);
    expect(resolveChannelSections(['courses'])).toEqual(['courses']);
  });
});

describe('summarizeChannelSections', () => {
  it('rolls up counts, availability and duration per present section', () => {
    const summaries = summarizeChannelSections([
      video('a', { section: 'uploads', durationSeconds: 60 }),
      video('legacy', { durationSeconds: 45 }), // no tag → uploads
      video('b', { section: 'shorts', durationSeconds: 30 }),
      video('c', { section: 'podcast', durationSeconds: 90, playlistTitle: 'Show' }),
      video('d', { section: 'course', durationSeconds: 120, isAvailable: false }),
    ]);
    expect(summaries.map((s) => [s.section, s.label, s.count, s.availableCount, s.totalDurationSeconds])).toEqual([
      ['uploads', 'Full videos', 2, 2, 105],
      ['shorts', 'Shorts', 1, 1, 30],
      ['podcasts', 'Podcasts', 1, 1, 90],
      ['courses', 'Courses', 1, 0, 120],
    ]);
  });
});

describe('channelGroupSegments (resources/ output grouping)', () => {
  it('groups each section into its own folder', () => {
    expect(channelGroupSegments(video('a', { section: 'uploads' }))).toEqual(['Full videos']);
    expect(channelGroupSegments(video('a', { section: 'shorts' }))).toEqual(['Shorts']);
    expect(channelGroupSegments(video('a', { section: 'streams' }))).toEqual(['Live streams']);
    expect(channelGroupSegments(video('a', { section: 'course', playlistTitle: 'Rust 101' }))).toEqual(['Courses', 'Rust 101']);
    expect(channelGroupSegments(video('a', { section: 'course' }))).toEqual(['Courses']);
    expect(channelGroupSegments(video('a', { section: 'podcast', playlistTitle: 'Deep Talk' }))).toEqual(['Podcasts', 'Deep Talk']);
    expect(channelGroupSegments(video('a', { section: 'playlist', playlistTitle: 'My Series' }))).toEqual(['Playlists', 'My Series']);
    expect(channelGroupSegments(video('a', { section: 'playlist' }))).toEqual(['Playlists']);
  });

  it('never emits traversal or reserved segments', () => {
    const segments = channelGroupSegments(video('a', { section: 'course', playlistTitle: '../Evil//CON' }));
    for (const segment of segments) {
      expect(segment).not.toBe('..');
      expect(segment).not.toContain('/');
      expect(segment).not.toContain('\\');
    }
    expect(channelGroupSegments(video('a', { section: 'playlist', playlistTitle: 'CON' }))).toEqual(['Playlists', '_CON']);
  });
});

describe('web filename extension matching', () => {
  it('prefers the server-reported extension over the .mp4 guess', () => {
    expect(extensionFromResponse('attachment; filename="playlistvault.webm"', 'video/webm')).toBe('webm');
    expect(extensionFromResponse('attachment; filename*=UTF-8\'\'playlistvault.mkv', null)).toBe('mkv');
    expect(extensionFromResponse(null, 'audio/mpeg')).toBe('mp3');
    expect(extensionFromResponse(null, 'video/mp4')).toBe('mp4');
    expect(extensionFromResponse(null, null)).toBeNull();
    expect(safeFileStem('My Video: Part 1')).toBe('My Video Part 1');
  });
});

describe('DownloadManager resources/ layout', () => {
  let dir: string;
  const managers: DownloadManager[] = [];

  afterEach(async () => {
    for (const m of managers) m.shutdown();
    managers.length = 0;
    if (!dir) return;
    // On Windows CI the just-shut-down managers can still flush queue
    // state asynchronously and AV/indexer locks delay deletion, racing
    // rmdir into ENOTEMPTY. Retry briefly, then leave the temp dir to
    // the OS — cleanup trouble must never fail the suite.
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  });

  function channelPlaylist(): PlaylistInfo {
    return {
      id: 'UCnation',
      title: 'NationCre8tive',
      creator: 'NationCre8tive',
      platform: 'youtube',
      kind: 'channel',
      videoCount: 3,
      totalDurationSeconds: 600,
      estimatedBytes: 0,
      sourceUrl: 'https://www.youtube.com/@NationCre8tive',
      fetchedAt: new Date().toISOString(),
      videos: [
        video('full1', { title: 'Full Clip One', section: 'uploads', index: 1 }),
        video('short1', { title: 'Quick Tip', section: 'shorts', playlistTitle: 'Shorts', index: 2 }),
        video('course1', { title: 'Lesson 1', section: 'course', playlistTitle: 'Design Basics', index: 3 }),
      ],
    };
  }

  function templateOf(manager: DownloadManager, job: DownloadJob, item: DownloadItem, v: PlaylistVideo): string {
    const fn = (manager as unknown as {
      buildOutputTemplate: (j: DownloadJob, i: DownloadItem, v?: PlaylistVideo) => string;
    }).buildOutputTemplate;
    return fn.call(manager, job, item, v).split(path.sep).join('/');
  }

  it('saves channel jobs under resources/<Channel>/<Section> with real extensions', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-channel-layout-'));
    const manager = new DownloadManager(path.join(dir, 'queue.json'));
    managers.push(manager);
    const playlist = channelPlaylist();
    const job = manager.enqueue({
      playlist,
      selectedVideoIds: playlist.videos.map((v) => v.id),
      destination: dir,
      options: { ...DEFAULT_DOWNLOAD_OPTIONS },
    });

    const normDest = job.destination.split(path.sep).join('/');
    expect(normDest).toBe(`${dir.split(path.sep).join('/')}/resources/NationCre8tive`);
    expect(templateOf(manager, job, job.items[0], playlist.videos[0]))
      .toContain('/Full videos/01 - Full Clip One.%(ext)s');
    expect(templateOf(manager, job, job.items[1], playlist.videos[1]))
      .toContain('/Shorts/02 - Quick Tip.%(ext)s');
    expect(templateOf(manager, job, job.items[2], playlist.videos[2]))
      .toContain('/Courses/Design Basics/03 - Lesson 1.%(ext)s');
  });

  it('finds existing media by exact stem+extension, ignoring sidecars', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-channel-existing-'));
    const manager = new DownloadManager(path.join(dir, 'queue.json'));
    managers.push(manager);
    const playlist = channelPlaylist();
    const job = manager.enqueue({
      playlist,
      selectedVideoIds: ['full1'],
      destination: dir,
      options: { ...DEFAULT_DOWNLOAD_OPTIONS },
    });
    const findExisting = (manager as unknown as {
      findExisting: (j: DownloadJob, i: DownloadItem) => Promise<string | undefined>;
    }).findExisting.bind(manager);

    const groupDir = path.join(job.destination, 'Full videos');
    fs.mkdirSync(groupDir, { recursive: true });
    fs.writeFileSync(path.join(groupDir, '01 - Full Clip One.links.html'), '<html/>');
    expect(await findExisting(job, job.items[0])).toBeUndefined();

    const media = path.join(groupDir, '01 - Full Clip One.mp4');
    fs.writeFileSync(media, 'bytes');
    expect(await findExisting(job, job.items[0])).toBe(media);
  });

  it('keeps the previous flat layout for plain playlists', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-plain-layout-'));
    const manager = new DownloadManager(path.join(dir, 'queue.json'));
    managers.push(manager);
    const playlist: PlaylistInfo = {
      ...channelPlaylist(),
      id: 'PLxyz',
      title: 'Plain List',
      kind: 'playlist',
      sourceUrl: 'https://www.youtube.com/playlist?list=PLxyz',
      videos: [video('one', { title: 'One', index: 1 })],
    };
    const job = manager.enqueue({
      playlist,
      selectedVideoIds: ['one'],
      destination: dir,
      options: { ...DEFAULT_DOWNLOAD_OPTIONS },
    });
    expect(job.destination.split(path.sep).join('/')).toBe(`${dir.split(path.sep).join('/')}/Plain List`);
    expect(templateOf(manager, job, job.items[0], playlist.videos[0]))
      .toBe(`${job.destination.split(path.sep).join('/')}/01 - One.%(ext)s`);
  });
});
