import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  DownloadItem,
  BrowserCookieSource,
  DownloadJob,
  DownloadOptions,
  JobProgressSnapshot,
  HistoryEntry,
  PlaylistInfo,
  PlaylistVideo,
  ProxyConfig
} from '@shared/types';
import { buildDownloadArgs } from './formats.js';
import { redubDownloadedFile } from './redub.js';
import { runYtDlp, humanizeYtDlpError } from './ytdlp.js';
import { parseProgressLine } from './progress.js';
import { channelGroupSegments } from '@shared/channelSections';
import { padIndex, sanitizeFilename, isSafeDestination } from '../util/sanitize.js';
import { parseSourceUrl } from '../util/platform.js';
import { findInfoJson, readVideoLinks, cleanupInfoJson, type VideoLinks } from '../manifest/linkExtractor.js';
import { writeManifest, writePerVideoManifest } from '../manifest/manifestWriter.js';
import { JsonStore } from '../storage/jsonStore.js';
import { log } from '../util/logger.js';
import { resolveBinaries, checkBinaries } from '../ffmpeg/binaries.js';

const MAX_ATTEMPTS = 3;
const PROGRESS_THROTTLE_MS = 250;
/** How often the queue is flushed to disk while jobs change. */
const PERSIST_THROTTLE_MS = 1500;

/** A job on disk: the job itself plus the per-video URLs needed to resume. */
interface PersistedJob extends DownloadJob {
  videos: PlaylistVideo[];
}

interface ActiveProcess {
  kill: (signal?: NodeJS.Signals) => void;
}

export interface DownloadManagerEvents {
  progress: (snapshot: JobProgressSnapshot) => void;
  jobDone: (job: DownloadJob, history: HistoryEntry) => void;
  itemDone: (job: DownloadJob, item: DownloadItem) => void;
}

/**
 * Owns the download queue. One job = one playlist; each job runs its items
 * with a bounded concurrency. Jobs themselves run sequentially by default so
 * we don't saturate the connection (configurable via maxConcurrentJobs).
 */
export class DownloadManager extends EventEmitter {
  private jobs = new Map<string, DownloadJob>();
  private active = new Map<string, ActiveProcess>();
  private pausedJobs = new Set<string>();
  private cancelledJobs = new Set<string>();
  private runningJobs = new Set<string>();
  private lastEmit = new Map<string, number>();
  private maxConcurrentJobs = 1;
  private orderCounter = 0;
  private browserCookieSource: BrowserCookieSource = 'none';
  private cookiesFile?: string;
  private proxy: ProxyConfig | undefined;
  private globalSpeedLimitKbps = 0;
  private readonly store?: JsonStore<PersistedJob[]>;
  private lastPersist = 0;

  /** `queuePath` enables persisting the queue so restarts can resume it. */
  constructor(queuePath?: string) {
    super();
    if (queuePath) this.store = new JsonStore<PersistedJob[]>(queuePath, []);
  }

  setMaxConcurrentJobs(n: number): void {
    this.maxConcurrentJobs = Math.min(4, Math.max(1, n));
    void this.pump();
  }

  setBrowserCookieSource(source: BrowserCookieSource): void {
    this.browserCookieSource = source;
  }

  setCookiesFile(cookiesFile?: string): void {
    this.cookiesFile = cookiesFile?.trim() || undefined;
  }

  setProxy(proxy: ProxyConfig | undefined): void {
    this.proxy = proxy;
  }

  setGlobalSpeedLimit(kbps: number): void {
    this.globalSpeedLimitKbps = Math.max(0, kbps);
  }

  list(): DownloadJob[] {
    return [...this.jobs.values()].sort((a, b) => a.order - b.order);
  }

  get(jobId: string): DownloadJob | undefined {
    return this.jobs.get(jobId);
  }

  /**
   * Restore the queue saved by a previous session. Runs synchronously at
   * startup so the very first `list()` call already includes it.
   *
   * Anything mid-flight is parked: jobs come back paused and items queued,
   * so nothing resumes and hammers the network without the user asking.
   * yt-dlp continues `.part` files, so a resumed item picks up where it died.
   */
  load(): void {
    if (!this.store) return;
    const persisted = this.store.read();
    let maxOrder = this.orderCounter;

    for (const raw of persisted) {
      if (!raw || typeof raw !== 'object' || !raw.id || !Array.isArray(raw.items) || !Array.isArray(raw.videos)) {
        continue;
      }
      const job = this.fromPersisted(raw);
      this.jobs.set(job.id, job);
      this.urlIndex.set(job.id, new Map(raw.videos.map((v) => [v.id, v])));
      maxOrder = Math.max(maxOrder, job.order);
    }

    this.orderCounter = maxOrder + 1;
    if (persisted.length > 0) {
      log.info('queue', `restored ${persisted.length} job(s) from the previous session`);
    }
  }

  /** Rebuild a live job from disk, mapping mid-flight statuses to resumable ones. */
  private fromPersisted(raw: PersistedJob): DownloadJob {
    const wasActive =
      raw.status === 'downloading' || raw.status === 'queued' || raw.status === 'paused' || raw.status === 'converting';
    const items = raw.items.map((item) => {
      const resumable = item.status === 'downloading' || item.status === 'converting';
      return {
        ...item,
        status: resumable ? 'queued' : item.status,
        progress: resumable ? 0 : item.progress,
        speedBytesPerSecond: 0,
        etaSeconds: 0,
        // A mid-download item has no final output yet; the .part resumes it.
        finalPathKnown: false
      };
    });
    return { ...raw, status: wasActive ? 'paused' : raw.status, items };
  }

  /** Serialise one job (with its video URLs) for storage. */
  private toPersisted(job: DownloadJob): PersistedJob {
    return { ...job, videos: [...(this.urlIndex.get(job.id)?.values() ?? [])] };
  }

  /** Persist the queue, throttled so a long playlist doesn't spam the disk. */
  private persist(): void {
    if (!this.store) return;
    const now = Date.now();
    if (now - this.lastPersist < PERSIST_THROTTLE_MS) return;
    this.lastPersist = now;
    void this.writeQueue();
  }

  /** Write the queue immediately (used at shutdown so nothing is lost). */
  flush(): void {
    if (this.store) void this.writeQueue();
  }

  private writeQueue(): Promise<void> {
    if (!this.store) return Promise.resolve();
    return this.store.write([...this.jobs.values()].map((job) => this.toPersisted(job)));
  }

  /** Queue a playlist. Returns immediately; work happens in the background. */
  enqueue(params: {
    playlist: PlaylistInfo;
    selectedVideoIds: string[];
    destination: string;
    options: DownloadOptions;
  }): DownloadJob {
    const { playlist, selectedVideoIds, destination, options } = params;

    if (!isSafeDestination(destination)) {
      throw new Error('That destination folder is not allowed. Choose a different folder.');
    }

    const selected = new Set(selectedVideoIds);
    // Belt-and-braces: the same video id can arrive twice (channel shelf
    // overlap). Download it once — first occurrence wins.
    const seen = new Set<string>();
    const videos = playlist.videos.filter((v) => {
      if (!selected.has(v.id) || !v.isAvailable || seen.has(v.id)) return false;
      seen.add(v.id);
      return true;
    });
    if (!videos.length) {
      throw new Error('No downloadable videos were selected.');
    }

    const now = new Date().toISOString();
    const job: DownloadJob = {
      id: randomUUID(),
      playlistId: playlist.id,
      playlistTitle: playlist.title,
      playlistThumbnail: playlist.thumbnail,
      sourceUrl: playlist.sourceUrl,
      destination: this.resolveJobFolder(
        destination,
        playlist.title,
        options,
        playlist.kind === 'channel' || parseSourceUrl(playlist.sourceUrl).kind === 'channel'
      ),
      options,
      status: 'queued',
      order: this.orderCounter++,
      createdAt: now,
      updatedAt: now,
      items: videos.map<DownloadItem>((video, i) => ({
        id: randomUUID(),
        videoId: video.id,
        title: video.title,
        index: options.numberFiles ? i + 1 : video.index,
        status: 'queued',
        progress: 0,
        speedBytesPerSecond: 0,
        etaSeconds: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        attempts: 0
      }))
    };

    // Keep the source video URLs alongside the items for the runner.
    this.urlIndex.set(job.id, new Map(videos.map((v) => [v.id, v])));
    this.jobs.set(job.id, job);
    this.emitProgress(job, true);
    void this.pump();
    return job;
  }

  private urlIndex = new Map<string, Map<string, PlaylistVideo>>();

  pauseJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'completed') return;
    this.pausedJobs.add(jobId);
    job.status = 'paused';
    // Killing mid-download is safe: yt-dlp keeps .part files and resumes.
    for (const item of job.items) {
      if (item.status === 'downloading' || item.status === 'converting') {
        this.active.get(item.id)?.kill();
        item.status = 'paused';
      }
    }
    this.touch(job);
    this.emitProgress(job, true);
  }

  resumeJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    this.pausedJobs.delete(jobId);
    this.cancelledJobs.delete(jobId);
    for (const item of job.items) {
      if (item.status === 'paused') item.status = 'queued';
    }
    job.status = 'queued';
    this.touch(job);
    this.emitProgress(job, true);
    void this.pump();
  }

  cancelJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    this.cancelledJobs.add(jobId);
    this.pausedJobs.delete(jobId);
    for (const item of job.items) {
      if (item.status === 'downloading' || item.status === 'converting') {
        this.active.get(item.id)?.kill();
      }
      if (item.status !== 'completed') item.status = 'canceled';
    }
    job.status = 'canceled';
    this.touch(job);
    this.emitProgress(job, true);
  }

  retryJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    this.cancelledJobs.delete(jobId);
    this.pausedJobs.delete(jobId);
    for (const item of job.items) {
      if (item.status === 'failed' || item.status === 'canceled') {
        item.status = 'queued';
        item.attempts = 0;
        item.error = undefined;
        item.progress = 0;
      }
    }
    job.status = 'queued';
    job.completedAt = undefined;
    this.touch(job);
    this.emitProgress(job, true);
    void this.pump();
  }

  retryItem(jobId: string, itemId: string): void {
    const job = this.jobs.get(jobId);
    const item = job?.items.find((i) => i.id === itemId);
    if (!job || !item) return;
    item.status = 'queued';
    item.attempts = 0;
    item.error = undefined;
    item.progress = 0;
    if (job.status === 'completed' || job.status === 'failed') job.status = 'queued';
    this.cancelledJobs.delete(jobId);
    this.touch(job);
    this.emitProgress(job, true);
    void this.pump();
  }

  reorder(jobIds: string[]): void {
    jobIds.forEach((id, i) => {
      const job = this.jobs.get(id);
      if (job) job.order = i;
    });
    this.orderCounter = Math.max(this.orderCounter, jobIds.length);
    this.persist();
    void this.pump();
  }

  clearFinished(): void {
    for (const [id, job] of this.jobs) {
      if (job.status === 'completed' || job.status === 'canceled' || job.status === 'failed') {
        this.jobs.delete(id);
        this.urlIndex.delete(id);
      }
    }
    this.persist();
  }

  /** Start any jobs that are eligible to run. */
  private async pump(): Promise<void> {
    if (this.runningJobs.size >= this.maxConcurrentJobs) return;
    const next = this.list().find(
      (job) =>
        !this.runningJobs.has(job.id) &&
        !this.pausedJobs.has(job.id) &&
        !this.cancelledJobs.has(job.id) &&
        job.items.some((i) => i.status === 'queued')
    );
    if (!next) return;

    this.runningJobs.add(next.id);
    void this.runJob(next)
      .catch(() => undefined)
      .finally(() => {
        this.runningJobs.delete(next.id);
        void this.pump();
      });

    // Another job may still fit under the concurrency cap.
    if (this.runningJobs.size < this.maxConcurrentJobs) void this.pump();
  }

  private async runJob(job: DownloadJob): Promise<void> {
    const startedAt = job.items.find((i) => i.startedAt)?.startedAt ?? new Date().toISOString();
    job.status = 'downloading';
    this.touch(job);

    // Pre-flight: verify yt-dlp and FFmpeg are actually usable before burning 54 attempts.
    // This turns the confusing "0/54 failed" wall into a single actionable message.
    try {
      const bins = await checkBinaries();
      const yt = bins.find(b => b.name === 'yt-dlp');
      const ff = bins.find(b => b.name === 'ffmpeg');
      if (!yt?.found) {
        const msg = yt?.error ?? 'yt-dlp is not installed. Open Settings → Dependencies to install it, then retry.';
        log.error('download', `preflight yt-dlp missing: ${msg}`);
        for (const item of job.items) { item.status = 'failed'; item.error = msg; }
        job.status = 'failed';
        job.completedAt = new Date().toISOString();
        this.touch(job); this.emitProgress(job, true); this.emit('jobDone', job, this.toHistoryEntry(job, startedAt));
        return;
      }
      if (!ff?.found) {
        // FFmpeg is only required for merging; still warn early so user can fix before 54 failures
        log.warn('download', `preflight ffmpeg missing: ${ff?.error ?? 'ffmpeg not found'}`);
        // Don't fail outright — audio-only downloads may still work, but flag items
        // We let the run continue; individual items will humanize to FFmpeg error if needed.
      }
    } catch (e) {
      log.warn('download', `preflight check failed: ${e instanceof Error ? e.message : String(e)}`);
    }

    // Create the destination up front. If the drive is missing, read-only or
    // permission-denied this is where we find out — and the user must be told,
    // otherwise the job would sit at "downloading" forever.
    try {
      await fsp.mkdir(job.destination, { recursive: true });
      await this.assertWritable(job.destination);
    } catch (error) {
      const message = describeDestinationError(error, job.destination);
      log.error('download', `destination unusable: ${job.destination} -> ${message}`);
      job.status = 'failed';
      job.completedAt = new Date().toISOString();
      for (const item of job.items) {
        if (item.status === 'queued') {
          item.status = 'failed';
          item.error = message;
        }
      }
      this.touch(job);
      this.emitProgress(job, true);
      this.emit('jobDone', job, this.toHistoryEntry(job, startedAt));
      return;
    }

    const concurrency = Math.min(Math.max(1, job.options.concurrency), 6);
    const queue = job.items.filter((i) => i.status === 'queued');
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < queue.length) {
        if (this.pausedJobs.has(job.id) || this.cancelledJobs.has(job.id)) return;
        const item = queue[cursor++];
        if (!item || item.status !== 'queued') continue;
        await this.runItem(job, item);
        // If the first item failed with a systemic error (missing/outdated yt-dlp, FFmpeg, antivirus),
        // fail the rest immediately with the same actionable message instead of spawning 53 more doomed yt-dlps.
        if ((item.status as string) === 'failed' && item.error && isSystemicFailure(item.error)) {
          const remaining = queue.slice(cursor).filter((i: DownloadItem) => (i.status as string) === 'queued');
          if (remaining.length > 0) {
            log.warn('download', `systemic failure detected ("${item.error}") — failing ${remaining.length} remaining items without retry`);
            for (const r of remaining) {
              r.status = 'failed';
              r.error = item.error;
              r.progress = 0;
              this.emit('itemDone', job, r);
            }
            // Consume the queue so workers exit
            cursor = queue.length;
            return;
          }
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, worker));

    if (this.cancelledJobs.has(job.id)) {
      job.status = 'canceled';
    } else if (this.pausedJobs.has(job.id)) {
      job.status = 'paused';
    } else {
      const failed = job.items.filter((i) => i.status === 'failed').length;
      const pending = job.items.some((i) => i.status === 'queued' || i.status === 'paused');
      if (pending) {
        job.status = 'queued';
      } else {
        job.status = failed > 0 ? 'failed' : 'completed';
        job.completedAt = new Date().toISOString();
      }
    }

    // Build the resource-links page before announcing completion, so the
    // history entry and the finished notification can both point at it.
    if (job.options.writeResourceManifest &&
        (job.status === 'completed' || job.status === 'failed')) {
      await this.writeResourceManifest(job).catch((error) => {
        log.error('manifest', error);
      });
    }

    this.touch(job);
    this.emitProgress(job, true);

    if (job.status === 'completed' || job.status === 'failed') {
      this.emit('jobDone', job, this.toHistoryEntry(job, startedAt));
    }
  }

  /**
   * Collect every downloaded video's source links into one HTML page.
   *
   * Rows are tiled against the real files: each entry carries the exact
   * basename written to disk, so the manifest sits beside the media and links
   * straight to it.
   */
  private async writeResourceManifest(job: DownloadJob): Promise<void> {
    const index = this.urlIndex.get(job.id);
    const infoPaths: (string | null)[] = [];
    const videos: VideoLinks[] = [];

    const included = job.items.filter(
      (i) => i.status === 'completed' || i.status === 'skipped'
    );
    if (!included.length) return;

    for (const item of included) {
      // Skipped items were never fetched this run, so their info JSON may be
      // absent; findInfoJson still locates one left by an earlier download.
      const infoPath = item.outputPath ? await findInfoJson(item.outputPath) : null;
      infoPaths.push(infoPath);
      const links = await readVideoLinks({
        infoJsonPath: infoPath,
        fallbackId: item.videoId,
        fallbackTitle: item.title,
        fileName: item.outputPath ? path.basename(item.outputPath) : undefined,
        fallbackUrl: index?.get(item.videoId)?.url
      });
      // Record the conversion result on the item itself so the queue UI can
      // show exactly which files ended up with English audio.
      if (links.englishAudio) item.convertedToEnglish = true;
      if (item.redubbedToEnglish) {
        links.redubbed = true;
        links.note = links.note
          ? `${links.note} Audio re-dubbed to English (AI).`
          : 'Audio re-dubbed to English (AI).';
      }
      videos.push(links);
    }

    const meta = {
      playlistTitle: job.playlistTitle,
      creator: videos.find((v) => v.channelName)?.channelName ?? 'Unknown creator',
      sourceUrl: job.sourceUrl,
      destination: job.destination,
      generatedAt: new Date().toISOString(),
      quality: job.options.quality,
      container: job.options.audioOnly ? job.options.audioFormat : job.options.container,
      audioOnly: job.options.audioOnly,
      convertToEnglish: job.options.convertToEnglish === true,
      aiRedub: job.options.aiRedubToEnglish === true
    };
    const { htmlPath } = await writeManifest(job.destination, meta, videos);

    job.manifestPath = htmlPath;

    // Per-video pages sit beside each file so a single video can be shared
    // with its source/chapter/description links intact.
    const byItem = new Map(included.map((item, i) => [item.id, videos[i] as VideoLinks]));
    await Promise.all(
      included.map(async (item) => {
        const links = byItem.get(item.id);
        if (!links || !item.outputPath) return;
        try {
          await writePerVideoManifest(path.dirname(item.outputPath), links, {
            playlistTitle: job.playlistTitle,
            sourceUrl: job.sourceUrl,
            generatedAt: meta.generatedAt
          });
        } catch {
          /* per-video page is a bonus; the job manifest already succeeded */
        }
      })
    );

    // The sidecars have served their purpose; leave the folder tidy.
    await cleanupInfoJson(infoPaths);
  }

  /** Prove we can actually create a file here, not just that the path exists. */
  private async assertWritable(dir: string): Promise<void> {
    const probe = path.join(dir, `.playlistvault-write-test-${process.pid}`);
    await fsp.writeFile(probe, '');
    await fsp.rm(probe, { force: true });
  }

  private async runItem(job: DownloadJob, item: DownloadItem): Promise<void> {
    const video = this.urlIndex.get(job.id)?.get(item.videoId);
    if (!video) {
      item.status = 'failed';
      item.error = 'Video reference was lost. Re-analyze the playlist.';
      return;
    }

    // Duplicate skipping: if a matching file already exists we don't re-fetch.
    if (job.options.skipDuplicates) {
      const existing = await this.findExisting(job, item);
      if (existing) {
        item.status = 'skipped';
        item.progress = 100;
        item.outputPath = existing;
        this.emitProgress(job);
        this.emit('itemDone', job, item);
        return;
      }
    }

    while (item.attempts < MAX_ATTEMPTS) {
      if (this.pausedJobs.has(job.id) || this.cancelledJobs.has(job.id)) {
        item.status = this.cancelledJobs.has(job.id) ? 'canceled' : 'paused';
        return;
      }

      item.attempts += 1;
      item.status = 'downloading';
      item.error = undefined;
      item.finalPathKnown = false;
      item.startedAt = item.startedAt ?? new Date().toISOString();
      this.emitProgress(job);

      const outputTemplate = this.buildOutputTemplate(job, item, video);
      const args = buildDownloadArgs({
        url: video.url,
        outputTemplate,
        // AI re-dubbing implies the English-track preference: try a real
        // English track first, and only synthesize speech when none exists.
        options: {
          ...job.options,
          convertToEnglish: job.options.convertToEnglish === true || job.options.aiRedubToEnglish === true
        },
        ffmpegPath: resolveBinaries().ffmpeg,
        browserCookieSource: this.browserCookieSource,
        cookiesFile: this.cookiesFile,
        proxy: this.proxy,
        globalSpeedLimitKbps: this.globalSpeedLimitKbps,
        playlistItems: video.playlistItems
      });

      const handle = runYtDlp(args, {
        onStdoutLine: (line) => this.applyProgress(job, item, line)
      });
      this.active.set(item.id, handle);

      let result: { code: number | null; stderr: string };
      try {
        result = await handle.done;
      } catch (error) {
        result = {
          code: -1,
          stderr: error instanceof Error ? error.message : String(error)
        };
      } finally {
        this.active.delete(item.id);
      }

      if (this.cancelledJobs.has(job.id)) {
        item.status = 'canceled';
        return;
      }
      if (this.pausedJobs.has(job.id)) {
        item.status = 'paused';
        return;
      }

      if (result.code === 0) {
        item.status = 'completed';
        item.progress = 100;
        item.speedBytesPerSecond = 0;
        item.etaSeconds = 0;
        item.completedAt = new Date().toISOString();

        // Intermediate fragments are deleted after merging, so confirm the
        // recorded path survived; if not, locate the real output on disk.
        if (!item.outputPath || !(await exists(item.outputPath))) {
          item.outputPath = (await this.findExisting(job, item)) ?? item.outputPath;
        }
        if (item.outputPath) {
          item.totalBytes = (await fileSize(item.outputPath)) || item.totalBytes;
          item.downloadedBytes = item.totalBytes;
        }

        // AI re-dub: the file is safely on disk, so any failure here is
        // non-fatal — the original audio is kept and the reason is noted.
        if (job.options.aiRedubToEnglish && item.outputPath && (await exists(item.outputPath))) {
          await this.runAiRedub(job, item);
          if (this.cancelledJobs.has(job.id)) {
            item.status = 'canceled';
            return;
          }
        }

        this.emitProgress(job, true);
        this.emit('itemDone', job, item);
        return;
      }

      const message = humanizeYtDlpError(result.stderr, result.code);
      item.error = message;
      log.warn('download', `"${item.title}" attempt ${item.attempts} failed: ${message}`);

      // Some failures will never succeed on retry — stop burning attempts.
      if (isPermanentFailure(message) || item.attempts >= MAX_ATTEMPTS) {
        item.status = 'failed';
        this.emitProgress(job, true);
        this.emit('itemDone', job, item);
        return;
      }

      // Exponential backoff before the next attempt.
      await delay(1500 * item.attempts);
    }
  }

  /**
   * Run the AI re-dub pipeline over a just-downloaded file whose audio is
   * not English. Shows the item as `converting` while speech is being
   * synthesized; every outcome is recorded on the item (flags for the UI
   * and manifest, a human note when re-dubbing was skipped/failed).
   */
  private async runAiRedub(job: DownloadJob, item: DownloadItem): Promise<void> {
    const mediaPath = item.outputPath;
    if (!mediaPath) return;
    item.status = 'converting';
    item.speedBytesPerSecond = 0;
    item.etaSeconds = 0;
    this.emitProgress(job, true);

    const infoPath = await findInfoJson(mediaPath);
    try {
      const binaries = resolveBinaries();
      const outcome = await redubDownloadedFile({
        mediaPath,
        infoJsonPath: infoPath,
        ffmpegPath: binaries.ffmpeg,
        ytDlpPath: binaries.ytDlp,
        voice: job.options.redubVoice,
        isCancelled: () => this.cancelledJobs.has(job.id) || this.pausedJobs.has(job.id)
      });
      if (outcome.status === 'redubbed') {
        item.redubbedToEnglish = true;
        item.convertedToEnglish = true;
        item.note = `Speech re-dubbed to English (${outcome.segmentCount} segments from ${outcome.cueCount} captions).`;
      } else if (outcome.status === 'skipped-english') {
        item.convertedToEnglish = true;
      } else {
        item.note = `AI re-dub skipped: ${outcome.reason}`;
      }
    } catch (error) {
      item.note = `AI re-dub failed (${error instanceof Error ? error.message : String(error)}); original audio kept.`;
    } finally {
      // No manifest will consume the sidecar, so do not leave it behind.
      if (!job.options.writeResourceManifest) {
        await cleanupInfoJson([infoPath]).catch(() => undefined);
      }
    }
    item.status = 'completed';
    this.emitProgress(job, true);
  }

  private applyProgress(job: DownloadJob, item: DownloadItem, line: string): void {
    const sample = parseProgressLine(line);
    if (!sample) return;

    // A post-processor's path is authoritative; a plain [download]
    // destination may be an intermediate stream (e.g. video.f258.m4a).
    if (sample.finalPath) {
      item.outputPath = sample.finalPath;
      item.finalPathKnown = true;
    } else if (sample.destination && !item.finalPathKnown) {
      item.outputPath = sample.destination;
    }
    if (sample.postProcessing) {
      item.status = 'converting';
      item.speedBytesPerSecond = 0;
      this.emitProgress(job);
      return;
    }
    if (sample.percent !== undefined) item.progress = sample.percent;
    if (sample.totalBytes) item.totalBytes = sample.totalBytes;
    if (sample.downloadedBytes) item.downloadedBytes = sample.downloadedBytes;
    if (sample.speedBytesPerSecond !== undefined) {
      item.speedBytesPerSecond = sample.speedBytesPerSecond;
    }
    if (sample.etaSeconds !== undefined) item.etaSeconds = sample.etaSeconds;

    this.emitProgress(job);
  }

  /** Build a yt-dlp -o template, preserving exact titles for course platforms. */
  private buildOutputTemplate(job: DownloadJob, item: DownloadItem, video?: PlaylistVideo): string {
    if (parseSourceUrl(job.sourceUrl).platform === 'udemy') {
      // Course lectures: keep the exact lecture title and group by course
      // chapter. Fields resolve from the full course extraction at download
      // time (see playlistItems in buildDownloadArgs).
      if (video?.playlistItems !== undefined) {
        return path.join(
          job.destination,
          '%(chapter_number)02d - %(chapter)s/%(playlist_index)03d - %(title)s.%(ext)s'
        );
      }
      return path.join(job.destination, '%(title)s.%(ext)s');
    }

    const safeTitle = sanitizeFilename(item.title);
    const prefix = job.options.numberFiles
      ? `${padIndex(item.index, job.items.length)} - `
      : '';
    // Channel archives are grouped by section (Full videos/Shorts/Courses/…)
    // under resources/<Channel>/ so a 500-video channel stays browsable in
    // Explorer and in-app. Non-channel jobs keep the flat per-playlist layout.
    // %(ext)s is a yt-dlp placeholder: the saved file always carries the
    // video's real container/audio extension, and sidecar pages reuse the
    // same stem (see writePerVideoManifest).
    const segments = this.channelSubfolder(job, video);
    if (segments) {
      return path.join(
        job.destination,
        ...segments.map((s) => sanitizeFilename(s, 80)),
        `${prefix}${safeTitle}.%(ext)s`
      );
    }
    return path.join(job.destination, `${prefix}${safeTitle}.%(ext)s`);
  }

  /**
   * Relative folder segments grouping one channel item by section:
   * `Full videos`, `Shorts`, `Live streams`, `Podcasts/<show>`,
   * `Courses/<course>`, `Playlists/<playlist>`. Null for non-channel jobs.
   */
  private channelSubfolder(job: DownloadJob, video?: PlaylistVideo): string[] | null {
    if (parseSourceUrl(job.sourceUrl).kind !== 'channel') return null;
    return video ? channelGroupSegments(video) : ['Full videos'];
  }

  private resolveJobFolder(
    destination: string,
    playlistTitle: string,
    options: DownloadOptions,
    isChannel = false
  ): string {
    const root = path.resolve(destination);
    if (isChannel) {
      // Every channel download lives under one predictable root:
      // <destination>/resources/<Channel>/… (or just resources/ when the
      // user turned playlist folders off).
      const resources = path.join(root, 'resources');
      return options.createPlaylistFolder
        ? path.join(resources, sanitizeFilename(playlistTitle, 80))
        : resources;
    }
    if (!options.createPlaylistFolder) return root;
    return path.join(root, sanitizeFilename(playlistTitle, 80));
  }

  /** Look for an already-downloaded file matching this item's base name. */
  private async findExisting(job: DownloadJob, item: DownloadItem): Promise<string | undefined> {
    const safeTitle = sanitizeFilename(item.title);
    const prefix = job.options.numberFiles
      ? `${padIndex(item.index, job.items.length)} - `
      : '';
    const base = `${prefix}${safeTitle}`;
    // Require `<base>.<ext>` with a single extension segment so sidecars
    // sharing the stem (`<base>.links.html`, `<base>.info.json`, subtitle
    // tracks, `.part` fragments) are never mistaken for the media file.
    const isMatch = (f: string): boolean => {
      if (!f.startsWith(`${base}.`)) return false;
      const ext = f.slice(base.length + 1);
      return ext.length > 0 && !ext.includes('.');
    };
    // Channel archives nest as Section/[Course|Playlist]/file — walk a few
    // levels so duplicate-skipping keeps working there (and for flat jobs
    // the extra walk simply finds nothing).
    const search = async (dir: string, depth: number): Promise<string | undefined> => {
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return undefined;
      }
      for (const entry of entries) {
        if (entry.isFile() && isMatch(entry.name)) return path.join(dir, entry.name);
      }
      if (depth < 4) {
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          const found = await search(path.join(dir, entry.name), depth + 1);
          if (found) return found;
        }
      }
      return undefined;
    };
    return search(job.destination, 0);
  }

  private toHistoryEntry(job: DownloadJob, startedAt: string): HistoryEntry {
    const finishedAt = job.completedAt ?? new Date().toISOString();
    return {
      id: job.id,
      playlistTitle: job.playlistTitle,
      creator: '',
      thumbnail: job.playlistThumbnail,
      sourceUrl: job.sourceUrl,
      destination: job.destination,
      videosCompleted: job.items.filter((i) => i.status === 'completed').length,
      videosFailed: job.items.filter((i) => i.status === 'failed').length,
      videosSkipped: job.items.filter((i) => i.status === 'skipped').length,
      totalBytes: job.items.reduce((sum, i) => sum + (i.totalBytes || 0), 0),
      quality: job.options.quality,
      container: job.options.container,
      audioOnly: job.options.audioOnly,
      manifestPath: job.manifestPath,
      startedAt,
      finishedAt,
      durationSeconds: Math.max(
        0,
        Math.round((new Date(finishedAt).getTime() - new Date(startedAt).getTime()) / 1000)
      ),
      favorite: false
    };
  }

  snapshot(job: DownloadJob): JobProgressSnapshot {
    const total = job.items.length;
    const completed = job.items.filter(
      (i) => i.status === 'completed' || i.status === 'skipped'
    ).length;
    const failed = job.items.filter((i) => i.status === 'failed').length;
    const overallProgress =
      total === 0 ? 0 : job.items.reduce((sum, i) => sum + i.progress, 0) / total;
    const speed = job.items
      .filter((i) => i.status === 'downloading')
      .reduce((sum, i) => sum + i.speedBytesPerSecond, 0);
    const remainingBytes = job.items
      .filter((i) => i.status !== 'completed' && i.status !== 'skipped')
      .reduce((sum, i) => sum + Math.max(0, i.totalBytes - i.downloadedBytes), 0);

    return {
      jobId: job.id,
      status: job.status,
      completed,
      failed,
      total,
      overallProgress,
      speedBytesPerSecond: speed,
      etaSeconds: speed > 0 ? Math.round(remainingBytes / speed) : 0,
      items: job.items
    };
  }

  /** Throttled so a 500-video playlist doesn't flood the IPC channel. */
  private emitProgress(job: DownloadJob, force = false): void {
    const now = Date.now();
    const last = this.lastEmit.get(job.id) ?? 0;
    if (!force && now - last < PROGRESS_THROTTLE_MS) return;
    this.lastEmit.set(job.id, now);
    this.emit('progress', this.snapshot(job));
    // Force emits happen exactly when job structure changes; keep the disk copy fresh.
    if (force) this.persist();
  }

  private touch(job: DownloadJob): void {
    job.updatedAt = new Date().toISOString();
  }

  /** Stop everything (called on app quit). */
  shutdown(): void {
    for (const proc of this.active.values()) proc.kill();
    this.active.clear();
    this.flush();
  }
}

/**
 * Turn a filesystem error into something the user can act on. The common real
 * cases are an unplugged/unmapped drive letter and a folder they lack rights to.
 */
function describeDestinationError(error: unknown, destination: string): string {
  const code = (error as NodeJS.ErrnoException)?.code ?? '';
  const drive = /^[a-zA-Z]:/.exec(destination)?.[0];
  const where = drive ? `Drive ${drive.toUpperCase()}` : 'The destination';

  switch (code) {
    case 'ENOENT':
    case 'ENXIO':
    case 'ENODEV':
      return `${where} was not found. If it is a USB or network drive, reconnect it and retry.`;
    case 'EACCES':
    case 'EPERM':
      return `Permission denied writing to "${destination}". Choose a folder inside your user profile, or run as administrator.`;
    case 'EROFS':
      return `${where} is read-only. Pick a different location.`;
    case 'ENOSPC':
      return `${where} is out of free space.`;
    case 'ENAMETOOLONG':
      return 'That folder path is too long for Windows. Pick a shorter path.';
    case 'EBUSY':
      return `${where} is busy or locked by another program.`;
    case 'ENOTDIR':
      return `The destination path contains a file where a folder is required. Pick a different folder.`;
    default:
      return `Could not write to "${destination}"${code ? ` (${code})` : ''}. Pick a different folder.`;
  }
}

function isPermanentFailure(message: string): boolean {
  // NOTE: the transient lock message ("currently in use or locked") is
  // deliberately NOT here — an AV scan / background update clears in seconds
  // and deserves a retry with backoff. Crash/corrupt messages are permanent:
  // retrying the same broken binary never helps until it is reinstalled.
  return /private|members-only|unavailable|removed|age-restricted|not allowed|out of free space|Permission denied|was not found|read-only|too long for Windows|sign in to confirm|not a bot|confirm you.*are not a bot|could not copy.*cookie|http error 403|403: forbidden|forbidden.*denied|unsupported url|no longer supports|outdated version|requires a newer version|signature solving|n challenge solving|only images are available|po token|visitor data|yt-dlp is out of date|browser sign-in required|failed to start|exited unexpectedly|crashed on launch|could not be launched/i.test(
    message
  );
}

function isSystemicFailure(message: string): boolean {
  // Systemic = will fail for every video in the job (missing binary, outdated engine, FFmpeg broken)
  // Per-video failures like private/unavailable are NOT systemic and should be retried per-item.
  // The transient lock is systemic (every spawn will hit the same lock) so the
  // rest fail fast with the same message — but it stays retryable per-item.
  return /yt-dlp was not found|yt-dlp failed to start|yt-dlp exited unexpectedly|yt-dlp is currently in use|currently in use or locked|FFmpeg failed while merging|yt-dlp is out of date|signature solving|n challenge solving|po token|visitor data|outdated version|requires a newer version|crashed on launch|could not be launched/i.test(
    message
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function fileSize(p: string): Promise<number> {
  try {
    const stat = await fsp.stat(p);
    return stat.size;
  } catch {
    return 0;
  }
}
