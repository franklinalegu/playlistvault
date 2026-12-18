import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { FiAlertCircle, FiAtSign, FiCheckSquare, FiCopy, FiDownload, FiExternalLink, FiLink, FiSearch, FiSettings, FiSquare, FiUpload, FiX } from 'react-icons/fi';
import type { ChannelSection, DownloadOptions, PlaylistInfo } from '@shared/types';
import {
  ALL_CHANNEL_SECTIONS,
  CHANNEL_SECTION_META,
  looksLikeYouTubeChannelInput,
  normalizeYouTubeHandle,
  resolveChannelSections,
} from '@shared/channelSections';
import { estimateBytes } from '@shared/format';
import { useSettings } from '@/contexts/SettingsContext';
import { useToast } from '@/contexts/ToastContext';
import { useQueue } from '@/contexts/QueueContext';
import { useAnalyzer } from '@/hooks/useAnalyzer';
import { PlaylistPanel } from '@/components/PlaylistPanel';
import { OptionsPanel } from '@/components/OptionsPanel';
import { BatchImportModal } from '@/components/BatchImportModal';
import { EmptyState, PageShell, ProgressBar } from '@/components/ui';
import { InstallButton } from '@/pwa/InstallButton';
import { GetDesktopApp } from '@/components/GetDesktopApp';
import { isStandalonePwa, isWebBuild } from '@/web/detect';

export function Home(): JSX.Element {
  const { settings, update } = useSettings();
  const { success, error: toastError, toast } = useToast();
  const { refresh } = useQueue();
  const navigate = useNavigate();
  const { playlist, loading, error, analyze, cancel, clear } = useAnalyzer();

  const [url, setUrl] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [options, setOptions] = useState<DownloadOptions>(settings.defaultOptions);
  const [destination, setDestination] = useState(settings.defaultDestination);
  const [starting, setStarting] = useState(false);
  const [batchImportOpen, setBatchImportOpen] = useState(false);
  /** Channel sections to sweep when the input is a handle/channel URL. */
  const [channelSections, setChannelSections] = useState<ChannelSection[]>([...ALL_CHANNEL_SECTIONS]);

  const channelHandle = normalizeYouTubeHandle(url);
  const isChannelInput = looksLikeYouTubeChannelInput(url);

  /** Toggle a pre-fetch channel section; at least one section must stay on. */
  const toggleChannelSection = useCallback((section: ChannelSection) => {
    setChannelSections((prev) =>
      prev.includes(section)
        ? prev.length > 1
          ? prev.filter((s) => s !== section)
          : prev
        : resolveChannelSections([...prev, section])
    );
  }, []);

  /**
   * True once the user has picked a folder for *this* download, which stops
   * the saved default from overwriting their one-off choice.
   */
  const destinationOverridden = useRef(false);

  useEffect(() => {
    setOptions(settings.defaultOptions);
  }, [settings.defaultOptions]);

  // Follow the preferred folder from Settings. Previously this used
  // `d || default`, so once any value was set (including the initial one) a
  // newly chosen drive in Settings was silently ignored on this page.
  useEffect(() => {
    if (destinationOverridden.current) return;
    if (settings.defaultDestination) setDestination(settings.defaultDestination);
  }, [settings.defaultDestination]);

  const runAnalysis = useCallback(
    async (target: string) => {
      const trimmed = target.trim();
      if (!trimmed) return;
      // Handles/channel URLs sweep only the picked sections (default: all);
      // playlists, videos and Udemy links ignore the section list entirely.
      const sections = looksLikeYouTubeChannelInput(trimmed)
        ? resolveChannelSections(channelSections)
        : undefined;
      const result = await analyze(trimmed, options.quality, sections);
      if (result) {
        setSelected(new Set(result.videos.filter((v) => v.isAvailable).map((v) => v.id)));
      }
    },
    [analyze, options.quality, channelSections]
  );

  // Clipboard monitoring: offer to load a copied playlist link.
  useEffect(() => {
    if (!settings.clipboardMonitoring) return;
    return window.vault.system.onClipboardUrl((detected) => {
      if (detected === url) return;
      toast({
        kind: 'info',
        title: 'Playlist link copied',
        description: 'Load it in PlaylistVault?',
        action: {
          label: 'Analyze it',
          onClick: () => {
            setUrl(detected);
            void runAnalysis(detected);
          }
        }
      });
    });
  }, [settings.clipboardMonitoring, toast, url, runAnalysis]);

  useEffect(() => {
    return window.vault.system.onProtocolUrl((detected) => {
      setUrl(detected);
      void runAnalysis(detected);
    });
  }, [runAnalysis]);

  // Drag and drop a link straight onto the window.
  useEffect(() => {
    const onDrop = (e: DragEvent): void => {
      e.preventDefault();
      const text = e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain');
      if (text) {
        setUrl(text.trim());
        void runAnalysis(text.trim());
      }
    };
    const onDragOver = (e: DragEvent): void => e.preventDefault();
    window.addEventListener('drop', onDrop);
    window.addEventListener('dragover', onDragOver);
    return () => {
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('dragover', onDragOver);
    };
  }, [runAnalysis]);

  // Ctrl+V anywhere pastes and analyzes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && playlist) {
        void startDownload();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const estimated = useMemo(() => {
    if (!playlist) return 0;
    const seconds = playlist.videos
      .filter((v) => selected.has(v.id))
      .reduce((sum, v) => sum + v.durationSeconds, 0);
    return estimateBytes(seconds, options.audioOnly ? 'audio-only' : options.quality);
  }, [playlist, selected, options.quality, options.audioOnly]);

  /** Remember a folder so it appears as a one-click shortcut next time. */
  const rememberDestination = useCallback(
    (dir: string) => {
      const next = [dir, ...settings.recentDestinations.filter((d) => d !== dir)].slice(0, 6);
      void update({ defaultDestination: dir, recentDestinations: next });
    },
    [settings.recentDestinations, update]
  );

  const chooseFolder = useCallback(async () => {
    const res = await window.vault.system.chooseFolder(destination);
    if (res.ok && res.data) {
      destinationOverridden.current = true;
      setDestination(res.data);
      rememberDestination(res.data);
    } else if (!res.ok) {
      toastError('Could not open folder picker', res.error);
    }
  }, [destination, rememberDestination, toastError]);

  const handleBatchImport = useCallback(async (urls: string[]) => {
    // Analyze the first URL; the rest can be queued manually
    if (urls.length > 0) {
      setUrl(urls[0]);
      await runAnalysis(urls[0]);
    }
  }, [runAnalysis]);

  const startDownload = useCallback(async () => {
    if (!playlist || selected.size === 0 || starting) return;
    if (!destination) {
      toastError('Choose a destination folder first');
      return;
    }

    setStarting(true);
    const res = await window.vault.queue.start({
      playlist,
      selectedVideoIds: [...selected],
      destination,
      options
    });
    setStarting(false);

    if (!res.ok) {
      toastError('Could not start download', res.error);
      return;
    }

    rememberDestination(destination);
    destinationOverridden.current = false;
    await refresh();
    success('Added to queue', `${selected.size} video${selected.size > 1 ? 's' : ''} queued.`);
    clear();
    setUrl('');
    setSelected(new Set());
    navigate('/downloads');
  }, [
    playlist, selected, destination, options, starting,
    refresh, success, toastError, clear, navigate, rememberDestination
  ]);

  return (
    <PageShell
      title="Download a playlist"
      subtitle="v6 · Paste a YouTube or Udemy playlist, course, video — or just a channel @handle to archive the whole channel, section by section."
    >
      {/* v6 Hero — prominent, unmistakably new */}
      <div className="mb-6 rounded-[22px] border border-white/[0.08] bg-gradient-to-br from-violet-500/[0.09] via-accent-500/[0.07] to-cyan-400/[0.08] p-[1px] shadow-v6-glow">
        <div className="rounded-[21px] bg-gradient-to-br from-vault-800/80 to-vault-900/60 p-5 backdrop-blur-xl">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-gradient-to-r from-accent-500 to-cyan-400 px-2.5 py-1 text-[11px] font-black tracking-widest text-white shadow">V6 · NEO</span>
              <span className="text-xs font-semibold text-slate-300">Faster analyze · Auto yt-dlp · Cleaner queue</span>
            </div>
            <span className="hidden sm:inline-flex items-center gap-1.5 text-xs font-medium text-slate-500">Drop a link anywhere on the window</span>
          </div>
          {isWebBuild() && !isStandalonePwa() && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-black/20 p-3">
              <p className="text-xs text-slate-300">
                Running on the web — no install needed. Save to this device from the Queue, or install it as an app.
              </p>
              <div className="flex items-center gap-2">
                <InstallButton compact />
                <a href="/download" className="text-xs font-medium text-accent-300 hover:text-accent-200">
                  Desktop apps →
                </a>
              </div>
            </div>
          )}
        </div>
      </div>

      {isWebBuild() && <GetDesktopApp />}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void runAnalysis(url);
        }}
        className="group relative mb-6 flex items-center gap-2 rounded-[18px] border border-white/[0.10] bg-white/[0.06] p-2 shadow-glass backdrop-blur-2xl transition-all duration-300 focus-within:border-violet-400/50 focus-within:shadow-v6-glow focus-within:bg-white/[0.08]"
      >
        <span className="pointer-events-none absolute inset-0 rounded-[18px] bg-gradient-to-r from-violet-500/10 via-accent-500/10 to-cyan-400/10 opacity-0 transition-opacity group-focus-within:opacity-100" />
        <span className="relative ml-2 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-accent-500 to-cyan-400 shadow-glow">
          <FiLink className="h-4 w-4 text-white" />
        </span>
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="@handle, a YouTube playlist or video link, or a Udemy course…"
          aria-label="Playlist URL"
          autoFocus
          spellCheck={false}
          className="relative min-w-0 flex-1 bg-transparent px-2 py-2.5 text-[14px] font-medium text-slate-100 placeholder:text-slate-500 focus:outline-none"
        />
        {url && (
          <button
            type="button"
            onClick={() => {
              setUrl('');
              clear();
            }}
            aria-label="Clear URL"
            className="rounded-lg p-2 text-slate-500 transition hover:bg-white/10 hover:text-slate-200"
          >
            <FiX className="h-4 w-4" />
          </button>
        )}
        {loading ? (
          <button type="button" onClick={cancel} className="btn-ghost shrink-0">
            Cancel
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={() => setBatchImportOpen(true)}
              className="btn-ghost shrink-0"
              title="Batch import URLs"
            >
              <FiUpload className="h-4 w-4" />
            </button>
            <button type="submit" disabled={!url.trim()} className="btn-primary relative shrink-0 px-5">
              <FiSearch className="h-4 w-4" />
              Analyze in v6
            </button>
          </>
        )}
      </form>

      {isChannelInput && !playlist && (
        <div className="glass mb-6 -mt-3 p-4" role="group" aria-label="Channel sections to fetch">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-300">
              <FiAtSign className="h-3.5 w-3.5 text-accent-300" />
              Channel sections
              {channelHandle && (
                <span className="normal-case tracking-normal text-slate-500">
                  · youtube.com/@{channelHandle}
                </span>
              )}
            </p>
            {channelSections.length < ALL_CHANNEL_SECTIONS.length ? (
              <button
                type="button"
                onClick={() => setChannelSections([...ALL_CHANNEL_SECTIONS])}
                className="text-[11px] font-medium text-accent-300 transition hover:text-accent-200"
              >
                Entire channel
              </button>
            ) : (
              <span className="text-[11px] text-slate-500">fetching the entire channel</span>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {CHANNEL_SECTION_META.map((meta) => {
              const active = channelSections.includes(meta.id);
              return (
                <button
                  key={meta.id}
                  type="button"
                  aria-pressed={active}
                  aria-label={`${active ? 'Exclude' : 'Include'} ${meta.label}`}
                  title={meta.description}
                  onClick={() => toggleChannelSection(meta.id)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                    active
                      ? 'border-accent-400/50 bg-accent-500/20 text-accent-200'
                      : 'border-white/10 bg-white/[0.04] text-slate-400 hover:border-white/25 hover:text-slate-200'
                  }`}
                >
                  {active ? <FiCheckSquare className="h-3.5 w-3.5" /> : <FiSquare className="h-3.5 w-3.5" />}
                  {meta.label}
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-[11px] text-slate-500">
            Only the ticked sections are fetched — then pick the exact files below. Downloads save
            under <span className="text-slate-300">resources/&lt;Channel&gt;/&lt;Section&gt;/</span> with
            each file’s real extension.
          </p>
        </div>
      )}

      <BatchImportModal
        isOpen={batchImportOpen}
        onClose={() => setBatchImportOpen(false)}
        onImport={handleBatchImport}
      />

      <AnimatePresence mode="wait">
        {loading && (
          <motion.div
            key="loading"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="glass p-5"
          >
            <p className="mb-3 text-sm text-slate-400">Reading playlist…</p>
            <ProgressBar value={0} indeterminate />
            <div className="mt-5 space-y-2">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="skeleton h-9 w-full" />
              ))}
            </div>
          </motion.div>
        )}

        {!loading && error && (
          <motion.div
            key="error"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            className="glass flex flex-col gap-3 border-rose-500/25 bg-rose-500/[0.07] p-5"
          >
            <div className="flex items-start gap-3">
              <FiAlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold text-rose-200">Could not read that link</p>
                <p className="mt-1 break-words text-xs leading-relaxed text-rose-200/70">{error}</p>
                {(() => {
                  const looksLikeWatchWithList = /youtube\.com\/watch\?[^ ]*v=.*[&?]list=|youtu\.be\/[^?]+\?[^ ]*list=/i.test(url);
                  if (!looksLikeWatchWithList) return null;
                  return (
                    <p className="mt-2 text-xs text-amber-200/80">
                      This looks like a single video inside a playlist. By design that URL is treated as a playlist. Remove <code className="rounded bg-white/10 px-1">&amp;list=</code> to download just this video.
                    </p>
                  );
                })()}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {(() => {
                const isWatchWithList = /youtube\.com\/watch\?[^ ]*v=.*[&?]list=|youtu\.be\/[^?]+\?[^ ]*list=/i.test(url);
                const stripList = (u: string): string => {
                  try {
                    const parsed = new URL(u);
                    parsed.searchParams.delete('list');
                    parsed.searchParams.delete('index');
                    return parsed.toString();
                  } catch { return u.replace(/[&?]list=[^&]+/i, '').replace(/[&?]index=[^&]+/i, ''); }
                };
                return (
                  <>
                    {isWatchWithList && (
                      <button
                        type="button"
                        onClick={() => {
                          const single = stripList(url);
                          setUrl(single);
                          void runAnalysis(single);
                        }}
                        className="btn-ghost border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs text-amber-200 hover:bg-amber-500/20"
                      >
                        Try as single video
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={async () => {
                        try { await navigator.clipboard.writeText(error); success('Copied', 'Error copied to clipboard'); } catch { toastError('Copy failed', error); }
                      }}
                      className="btn-ghost px-3 py-1 text-xs"
                    >
                      <FiCopy className="h-3 w-3" /> Copy error
                    </button>
                    <button
                      type="button"
                      onClick={() => void window.vault.system.openLog().then(r => { if (!r.ok) toastError('Could not open log', r.error); })}
                      className="btn-ghost px-3 py-1 text-xs"
                    >
                      <FiExternalLink className="h-3 w-3" /> Open log
                    </button>
                    <button
                      type="button"
                      onClick={() => navigate('/settings')}
                      className="btn-ghost px-3 py-1 text-xs"
                    >
                      <FiSettings className="h-3 w-3" /> Open Settings
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await window.vault.system.installDependency('yt-dlp');
                        if (res.ok) success('yt-dlp updated', 'Retry analyzing the link');
                        else toastError('Update failed', res.error);
                      }}
                      className="btn-ghost px-3 py-1 text-xs"
                    >
                      Update yt-dlp
                    </button>
                    {isWebBuild() && (
                      <a href="/download" className="btn-primary px-3 py-1 text-xs">
                        <FiDownload className="h-3 w-3" /> Get the desktop app
                      </a>
                    )}
                  </>
                );
              })()}
            </div>
          </motion.div>
        )}

        {!loading && !error && !playlist && (
          <motion.div key="empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
            <EmptyState
              icon={<FiDownload />}
              title="Nothing loaded yet"
              description="Paste a link above, drop one onto the window, or copy a playlist URL with clipboard monitoring enabled."
            />
          </motion.div>
        )}

        {!loading && playlist && (
          <motion.div key="loaded" className="space-y-5">
            <PlaylistPanel
              playlist={playlist as PlaylistInfo}
              selected={selected}
              estimatedBytes={estimated}
              onToggle={(id) =>
                setSelected((prev) => {
                  const next = new Set(prev);
                  if (next.has(id)) next.delete(id);
                  else next.add(id);
                  return next;
                })
              }
              onSelectAll={() =>
                setSelected(new Set(playlist.videos.filter((v) => v.isAvailable).map((v) => v.id)))
              }
              onSelectNone={() => setSelected(new Set())}
              onSelectMany={(ids, select) =>
                setSelected((prev) => {
                  const next = new Set(prev);
                  for (const id of ids) {
                    if (select) next.add(id);
                    else next.delete(id);
                  }
                  return next;
                })
              }
            />

            <OptionsPanel
              options={options}
              onChange={(patch) => setOptions((prev) => ({ ...prev, ...patch }))}
              destination={destination}
              onChooseFolder={() => void chooseFolder()}
              recentDestinations={settings.recentDestinations}
              onPickRecent={(dir) => {
                destinationOverridden.current = true;
                setDestination(dir);
                rememberDestination(dir);
              }}
            />

            <div className="sticky bottom-0 -mx-4 border-t border-white/[0.07] bg-vault-950/80 px-4 py-4 backdrop-blur-xl sm:-mx-8 sm:px-8">
              <div className="flex items-center justify-between gap-4">
                <p className="text-xs text-slate-500">
                  {selected.size} of {playlist.videoCount} selected · Ctrl+Enter to start
                </p>
                <button
                  onClick={() => void startDownload()}
                  disabled={selected.size === 0 || starting}
                  className="btn-primary px-6"
                >
                  <FiDownload className="h-4 w-4" />
                  {starting ? 'Starting…' : 'Start download'}
                </button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </PageShell>
  );
}
