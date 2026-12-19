import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_KNOWN_IDS,
  applyFollowCheck,
  createFollowRecord,
  dismissFollowNewById,
  recordFollowCheck,
  removeFollow,
  upsertFollow,
} from '../shared/follows';
import { FollowService } from '../backend/storage/followService';

const NOW = '2026-12-18T09:00:00.000Z';
const LATER = '2026-12-19T09:00:00.000Z';

describe('createFollowRecord', () => {
  it('baselines every current video as known, nothing new', () => {
    const rec = createFollowRecord(
      {
        title: 'NationCre8tive',
        sourceUrl: 'https://www.youtube.com/@NationCre8tive',
        sections: ['uploads', 'shorts'],
        videoIds: ['a', 'b', 'a', 'c'],
      },
      NOW
    );
    expect(rec.id).toBe('https://www.youtube.com/@NationCre8tive');
    expect(rec.handle).toBe('NationCre8tive');
    expect(rec.sections).toEqual(['uploads', 'shorts']);
    expect(rec.knownIds).toEqual(['a', 'b', 'c']);
    expect(rec.newIds).toEqual([]);
    expect(rec.createdAt).toBe(NOW);
  });

  it('defaults to the entire channel when no sections were picked', () => {
    const rec = createFollowRecord(
      { title: 'X', sourceUrl: 'https://www.youtube.com/@SomeChannel', videoIds: [] },
      NOW
    );
    expect(rec.sections).toHaveLength(6);
  });

  it('caps remembered IDs', () => {
    const ids = Array.from({ length: MAX_KNOWN_IDS + 50 }, (_, i) => `v${i}`);
    const rec = createFollowRecord(
      { title: 'Big', sourceUrl: 'https://www.youtube.com/@BigChannel', videoIds: ids },
      NOW
    );
    expect(rec.knownIds).toHaveLength(MAX_KNOWN_IDS);
    expect(rec.knownIds[0]).toBe('v0');
  });
});

describe('applyFollowCheck', () => {
  const base = createFollowRecord(
    {
      title: 'NationCre8tive',
      sourceUrl: 'https://www.youtube.com/@NationCre8tive',
      sections: ['uploads'],
      videoIds: ['a', 'b'],
    },
    NOW
  );

  it('flags only IDs never seen before as new', () => {
    const next = applyFollowCheck(base, ['c', 'a', 'b'], LATER);
    expect(next.newIds).toEqual(['c']);
    expect(next.knownIds).toEqual(['c', 'a', 'b']);
    expect(next.lastCheckedAt).toBe(LATER);
  });

  it('keeps still-present pending new videos and drops vanished ones', () => {
    const pending = { ...base, newIds: ['still', 'gone'] };
    const next = applyFollowCheck(pending, ['fresh', 'still', 'a'], LATER);
    expect(next.newIds).toEqual(['fresh', 'still']);
  });

  it('reports nothing new when the shelf is unchanged', () => {
    const next = applyFollowCheck(base, ['a', 'b'], LATER);
    expect(next.newIds).toEqual([]);
    expect(next.knownIds).toEqual(['a', 'b']);
  });
});

describe('list operations', () => {
  it('upsert adds once, then refreshes title/sections without losing state', () => {
    let list = upsertFollow([], { title: 'One', sourceUrl: 'https://www.youtube.com/@One', videoIds: ['a'] }, NOW);
    list = recordFollowCheck(list, 'https://www.youtube.com/@One', ['b', 'a'], LATER);
    expect(list[0].newIds).toEqual(['b']);

    list = upsertFollow(
      list,
      { title: 'One Renamed', sourceUrl: 'https://www.youtube.com/@One', sections: ['shorts'], videoIds: ['zzz'] },
      LATER
    );
    expect(list).toHaveLength(1);
    expect(list[0].title).toBe('One Renamed');
    expect(list[0].sections).toEqual(['shorts']);
    expect(list[0].knownIds).toEqual(['b', 'a']); // baseline untouched
    expect(list[0].newIds).toEqual(['b']);
  });

  it('dismiss clears new but keeps known; remove drops the record', () => {
    let list = upsertFollow([], { title: 'One', sourceUrl: 'https://www.youtube.com/@One', videoIds: ['a'] }, NOW);
    list = recordFollowCheck(list, 'https://www.youtube.com/@One', ['b'], LATER);
    list = dismissFollowNewById(list, 'https://www.youtube.com/@One', LATER);
    expect(list[0].newIds).toEqual([]);
    expect(list[0].knownIds).toEqual(['b', 'a']);

    list = removeFollow(list, 'https://www.youtube.com/@One');
    expect(list).toEqual([]);
  });
});

describe('FollowService persistence', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-follows-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  it('round-trips follows through follows.json', async () => {
    const svc = new FollowService(dir);
    await svc.add({
      title: 'NationCre8tive',
      sourceUrl: 'https://www.youtube.com/@NationCre8tive',
      sections: ['uploads', 'shorts'],
      videoIds: ['a', 'b'],
    });
    const updated = await svc.recordCheck('https://www.youtube.com/@NationCre8tive', ['c', 'a', 'b']);
    expect(updated?.newIds).toEqual(['c']);

    const reopened = new FollowService(dir);
    const list = reopened.list();
    expect(list).toHaveLength(1);
    expect(list[0].handle).toBe('NationCre8tive');
    expect(list[0].newIds).toEqual(['c']);
    expect(list[0].knownIds).toEqual(['c', 'a', 'b']);
  });
});
