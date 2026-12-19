/**
 * Followed-channel bookkeeping: pure list operations shared verbatim by the
 * desktop FollowService (JsonStore) and the web vault (localStorage), so
 * "what counts as new" cannot drift between platforms.
 *
 * Semantics:
 * - Following a channel baselines every current video as *known* (no false
 *   "everything is new" flood).
 * - A check diffs fresh IDs against known: newcomers become `newIds`.
 * - Archiving/dismissing clears `newIds`; known IDs are always retained
 *   (capped, newest first) so deleted-then-reuploaded reposts still dedupe.
 */
import type { ChannelSection, FollowedChannel } from './types';
import { normalizeYouTubeHandle, resolveChannelSections } from './channelSections';

export const MAX_KNOWN_IDS = 10_000;
export const MAX_NEW_IDS = 5_000;

export interface FollowChannelInput {
  title: string;
  sourceUrl: string;
  sections?: readonly ChannelSection[] | null;
  videoIds: readonly string[];
}

function uniqueCap(ids: readonly string[], cap: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= cap) break;
  }
  return out;
}

/** Create the record for a newly followed channel (all current videos known). */
export function createFollowRecord(input: FollowChannelInput, now: string = new Date().toISOString()): FollowedChannel {
  const handle = normalizeYouTubeHandle(input.sourceUrl) ?? undefined;
  return {
    id: input.sourceUrl,
    title: input.title?.trim() || handle || 'YouTube channel',
    sourceUrl: input.sourceUrl,
    ...(handle ? { handle } : {}),
    sections: resolveChannelSections(input.sections),
    knownIds: uniqueCap(input.videoIds, MAX_KNOWN_IDS),
    newIds: [],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Add a follow, or refresh title/sections if already following (known/new
 * state is preserved — re-following must not reset the baseline).
 */
export function upsertFollow(list: readonly FollowedChannel[], input: FollowChannelInput, now: string = new Date().toISOString()): FollowedChannel[] {
  const idx = list.findIndex((f) => f.id === input.sourceUrl);
  if (idx === -1) return [createFollowRecord(input, now), ...list];
  const next = list.map((f, i) =>
    i === idx
      ? {
          ...f,
          title: input.title?.trim() || f.title,
          sections: resolveChannelSections(input.sections),
          updatedAt: now,
        }
      : f
  );
  return next;
}

export function removeFollow(list: readonly FollowedChannel[], id: string): FollowedChannel[] {
  return list.filter((f) => f.id !== id);
}

/**
 * Fold a fresh analysis into a follow record: previously unseen IDs become
 * `newIds` (still-present pending ones stay pending), everything fresh is
 * remembered as known.
 */
export function applyFollowCheck(record: FollowedChannel, freshIds: readonly string[], now: string = new Date().toISOString()): FollowedChannel {
  const fresh = uniqueCap(freshIds, MAX_KNOWN_IDS);
  const freshSet = new Set(fresh);
  const knownSet = new Set(record.knownIds);
  const discovered = fresh.filter((id) => !knownSet.has(id));
  const stillPending = record.newIds.filter((id) => freshSet.has(id));
  return {
    ...record,
    knownIds: uniqueCap([...fresh, ...record.knownIds], MAX_KNOWN_IDS),
    newIds: uniqueCap([...discovered, ...stillPending], MAX_NEW_IDS),
    lastCheckedAt: now,
    updatedAt: now,
  };
}

export function recordFollowCheck(list: readonly FollowedChannel[], id: string, freshIds: readonly string[], now: string = new Date().toISOString()): FollowedChannel[] {
  return list.map((f) => (f.id === id ? applyFollowCheck(f, freshIds, now) : f));
}

/** Clear the pending-new list (videos stay known, so they won't resurface). */
export function dismissFollowNew(record: FollowedChannel, now: string = new Date().toISOString()): FollowedChannel {
  return { ...record, newIds: [], updatedAt: now };
}

export function dismissFollowNewById(list: readonly FollowedChannel[], id: string, now: string = new Date().toISOString()): FollowedChannel[] {
  return list.map((f) => (f.id === id ? dismissFollowNew(f, now) : f));
}
