import path from 'node:path';
import { JsonStore } from './jsonStore.js';
import type { FollowedChannel } from '@shared/types';
import {
  dismissFollowNewById,
  recordFollowCheck,
  removeFollow,
  upsertFollow,
  type FollowChannelInput,
} from '@shared/follows';

/**
 * Persisted followed channels (`follows.json` in userData). All diff/upsert
 * semantics live in shared/follows.ts so the web vault behaves identically;
 * this service is only the atomic-storage shell around them.
 */
export class FollowService {
  private readonly store: JsonStore<FollowedChannel[]>;

  constructor(userDataPath: string) {
    this.store = new JsonStore<FollowedChannel[]>(path.join(userDataPath, 'follows.json'), []);
  }

  list(): FollowedChannel[] {
    return [...this.store.read()];
  }

  async add(input: FollowChannelInput): Promise<FollowedChannel[]> {
    return this.store.update((current) => upsertFollow(current, input));
  }

  async remove(id: string): Promise<FollowedChannel[]> {
    return this.store.update((current) => removeFollow(current, id));
  }

  /** Fold fresh video IDs from a re-analysis into the record; returns the updated record. */
  async recordCheck(id: string, freshIds: string[]): Promise<FollowedChannel | null> {
    const next = await this.store.update((current) => recordFollowCheck(current, id, freshIds));
    return next.find((f) => f.id === id) ?? null;
  }

  async dismissNew(id: string): Promise<FollowedChannel[]> {
    return this.store.update((current) => dismissFollowNewById(current, id));
  }
}
