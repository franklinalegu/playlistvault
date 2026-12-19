import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FiCheck, FiDownload, FiRefreshCw, FiRss, FiTrash2 } from 'react-icons/fi';
import type { FollowedChannel } from '@shared/types';
import { CHANNEL_SECTION_META } from '@shared/channelSections';
import { useQueue } from '@/contexts/QueueContext';
import { useSettings } from '@/contexts/SettingsContext';
import { useToast } from '@/contexts/ToastContext';
import { EmptyState, PageShell } from '@/components/ui';

const SECTION_LABEL = new Map(CHANNEL_SECTION_META.map((m) => [m.id, m.label]));

export function Following(): JSX.Element {
  const { settings } = useSettings();
  const { success, error: toastError, toast } = useToast();
  const { refresh } = useQueue();
  const navigate = useNavigate();

  const [follows, setFollows] = useState<FollowedChannel[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [checkingAll, setCheckingAll] = useState(false);

  useEffect(() => {
    let cancelled = false;
    window.vault.follows
      .list()
      .then((res) => {
        if (cancelled) return;
        if (res.ok) setFollows(res.data);
        else toastError('Could not load followed channels', res.error);
      })
      .catch((e) => {
        if (!cancelled) toastError('Could not load followed channels', e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const withBusy = useCallback(async <T,>(id: string, fn: () => Promise<T>): Promise<T> => {
    setBusyIds((prev) => new Set(prev).add(id));
    try {
      return await fn();
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  }, []);

  /** Re-analyze one channel and fold fresh IDs into its record. Null on failure (toast shown). */
  const checkRecord = useCallback(
    async (record: FollowedChannel): Promise<FollowedChannel | null> => {
      const res = await window.vault.playlist.analyze({
        url: record.sourceUrl,
        quality: settings.defaultOptions.quality,
        channelSections: record.sections,
      });
      if (!res.ok) {
        toastError(`Could not check ${record.title}`, res.error);
        return null;
      }
      const checked = await window.vault.follows.recordCheck(
        record.id,
        res.data.videos.map((v) => v.id)
      );
      if (!checked.ok || !checked.data) {
        toastError(`Could not update ${record.title}`, checked.ok ? 'Follow record missing.' : checked.error);
        return null;
      }
      setFollows((prev) => prev.map((f) => (f.id === record.id ? (checked.data as FollowedChannel) : f)));
      return checked.data;
    },
    [settings.defaultOptions.quality, toastError]
  );

  const checkOne = (record: FollowedChannel): void => {
    void withBusy(record.id, async () => {
      const before = record.newIds.length;
      const updated = await checkRecord(record);
      if (!updated) return;
      const freshCount = updated.newIds.length - before;
      if (updated.newIds.length === 0) {
        toast({ kind: 'info', title: 'No new videos', description: `${record.title} is up to date.` });
      } else if (freshCount > 0) {
        success(`${freshCount} new video${freshCount === 1 ? '' : 's'}`, `from ${record.title}.`);
      }
    });
  };

  const checkAll = (): void => {
    void (async () => {
      setCheckingAll(true);
      let found = 0;
      for (const record of follows) {
        const updated = await withBusy(record.id, () => checkRecord(record));
        if (updated) found += updated.newIds.length;
      }
      setCheckingAll(false);
      if (found > 0) success(`${found} new video${found === 1 ? '' : 's'} across your channels`);
      else toast({ kind: 'info', title: 'All up to date', description: 'No new videos on any followed channel.' });
    })();
  };

  /** Fetch the channel again and queue ONLY the videos marked new. */
  const archiveNew = (record: FollowedChannel): void => {
    void withBusy(record.id, async () => {
      if (!settings.defaultDestination) {
        toastError('Choose a destination folder first', 'Set one on the Home page or in Settings.');
        return;
      }
      const res = await window.vault.playlist.analyze({
        url: record.sourceUrl,
        quality: settings.defaultOptions.quality,
        channelSections: record.sections,
      });
      if (!res.ok) {
        toastError(`Could not read ${record.title}`, res.error);
        return;
      }
      const checked = await window.vault.follows.recordCheck(
        record.id,
        res.data.videos.map((v) => v.id)
      );
      if (!checked.ok || !checked.data) {
        toastError(`Could not update ${record.title}`, checked.ok ? 'Follow record missing.' : checked.error);
        return;
      }
      const updated = checked.data as FollowedChannel;
      setFollows((prev) => prev.map((f) => (f.id === record.id ? updated : f)));

      const newSet = new Set(updated.newIds);
      const selectedIds = res.data.videos.filter((v) => newSet.has(v.id) && v.isAvailable).map((v) => v.id);
      if (!selectedIds.length) {
        toast({ kind: 'info', title: 'Nothing new to archive', description: `${record.title} has no new videos.` });
        return;
      }
      const queued = await window.vault.queue.start({
        playlist: res.data,
        selectedVideoIds: selectedIds,
        destination: settings.defaultDestination,
        options: settings.defaultOptions,
      });
      if (!queued.ok) {
        toastError('Could not start download', queued.error);
        return;
      }
      const dismissed = await window.vault.follows.dismissNew(record.id);
      if (dismissed.ok) setFollows(dismissed.data);
      await refresh();
      success('Added to queue', `${selectedIds.length} new video${selectedIds.length === 1 ? '' : 's'} from ${record.title}.`);
      navigate('/downloads');
    });
  };

  const dismissNew = (record: FollowedChannel): void => {
    void window.vault.follows.dismissNew(record.id).then((res) => {
      if (res.ok) setFollows(res.data);
      else toastError('Could not dismiss', res.error);
    });
  };

  const remove = (record: FollowedChannel): void => {
    void window.vault.follows.remove(record.id).then((res) => {
      if (res.ok) {
        setFollows(res.data);
        success('Unfollowed', `${record.title} removed from Following.`);
      } else {
        toastError('Could not unfollow', res.error);
      }
    });
  };

  const totalNew = follows.reduce((sum, f) => sum + f.newIds.length, 0);

  return (
    <PageShell
      title="Following"
      subtitle="Channels you follow, checked for new uploads in the sections you picked. Archive only what's new — repeats are never re-queued."
      actions={
        follows.length > 0 ? (
          <button type="button" className="btn-primary px-4" disabled={checkingAll} onClick={checkAll}>
            <FiRefreshCw className={`h-4 w-4 ${checkingAll ? 'animate-spin' : ''}`} />
            {checkingAll ? 'Checking…' : 'Check all'}
          </button>
        ) : undefined
      }
    >
      {loading ? (
        <div className="glass space-y-2 p-5" aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} className="skeleton h-16 w-full" />
          ))}
        </div>
      ) : follows.length === 0 ? (
        <EmptyState
          icon={<FiRss />}
          title="Not following any channels yet"
          description="Analyze a channel by its @handle on Home (for example @NationCre8tive), pick your sections, then press Follow channel. New uploads will show up here."
          action={
            <button type="button" className="btn-primary px-4" onClick={() => navigate('/')}>
              Analyze a channel
            </button>
          }
        />
      ) : (
        <div className="space-y-3">
          {totalNew > 0 && (
            <p className="text-sm text-amber-200/90" role="status">
              {totalNew} new video{totalNew === 1 ? '' : 's'} across {follows.filter((f) => f.newIds.length > 0).length}{' '}
              channel{totalNew === 1 ? '' : 's'}.
            </p>
          )}
          {follows.map((record) => {
            const busy = busyIds.has(record.id);
            return (
              <article key={record.id} className="glass p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-white">
                      <span className="truncate">{record.title}</span>
                      {record.handle && (
                        <span className="rounded-full bg-white/[0.07] px-2 py-0.5 text-[11px] font-medium text-slate-300">
                          @{record.handle}
                        </span>
                      )}
                      {record.newIds.length > 0 && (
                        <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[11px] font-bold text-amber-300">
                          {record.newIds.length} new
                        </span>
                      )}
                    </h2>
                    <p className="mt-1 truncate text-xs text-slate-500" title={record.sourceUrl}>
                      {record.sourceUrl}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {record.sections.map((section) => (
                        <span
                          key={section}
                          className="rounded-full border border-white/10 bg-white/[0.05] px-2 py-0.5 text-[10px] font-medium text-slate-300"
                        >
                          {SECTION_LABEL.get(section) ?? section}
                        </span>
                      ))}
                    </div>
                    <p className="mt-2 text-[11px] text-slate-500">
                      {record.knownIds.length.toLocaleString()} videos tracked ·{' '}
                      {record.lastCheckedAt
                        ? `last checked ${new Date(record.lastCheckedAt).toLocaleString()}`
                        : 'never checked'}
                    </p>
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn-ghost px-3 py-1.5 text-xs"
                    disabled={busy || checkingAll}
                    onClick={() => checkOne(record)}
                    aria-label={`Check ${record.title} for new videos`}
                  >
                    <FiRefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                    Check now
                  </button>
                  <button
                    type="button"
                    className="btn-primary px-3 py-1.5 text-xs"
                    disabled={busy || checkingAll || record.newIds.length === 0}
                    onClick={() => archiveNew(record)}
                    aria-label={`Archive new videos from ${record.title}`}
                    title={record.newIds.length === 0 ? 'Check for new videos first' : 'Queue only the new videos'}
                  >
                    <FiDownload className="h-3.5 w-3.5" />
                    Archive new{record.newIds.length > 0 ? ` (${record.newIds.length})` : ''}
                  </button>
                  {record.newIds.length > 0 && (
                    <button
                      type="button"
                      className="btn-ghost px-3 py-1.5 text-xs"
                      disabled={busy}
                      onClick={() => dismissNew(record)}
                      aria-label={`Dismiss new videos from ${record.title}`}
                    >
                      <FiCheck className="h-3.5 w-3.5" />
                      Dismiss new
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-ghost ml-auto px-3 py-1.5 text-xs text-rose-300 hover:text-rose-200"
                    disabled={busy}
                    onClick={() => remove(record)}
                    aria-label={`Unfollow ${record.title}`}
                  >
                    <FiTrash2 className="h-3.5 w-3.5" />
                    Unfollow
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </PageShell>
  );
}
