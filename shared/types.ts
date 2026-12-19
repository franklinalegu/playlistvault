/**
 * Shared domain types used by the Electron main process, the Node backend
 * services and the React renderer. Keep this file dependency-free so it can be
 * imported from any of the three contexts.
 */

export type ThemeMode = 'dark' | 'light' | 'system';

/** Download source platform. Extensible — add a platform here and in the URL parser. */
export type SourcePlatform = 'youtube' | 'udemy';

/**
 * A selectable slice of a YouTube channel archive. Ids match the channel tab
 * names (`/<tab>`) so a section maps 1:1 onto one yt-dlp sweep; the per-video
 * `section` tag on PlaylistVideo (below) keeps the legacy singular values.
 */
export type ChannelSection = 'uploads' | 'shorts' | 'streams' | 'podcasts' | 'courses' | 'playlists';

/** Present-section rollup for a channel archive, shown as selectable chips in the UI. */
export interface ChannelSectionSummary {
  section: ChannelSection;
  label: string;
  count: number;
  availableCount: number;
  totalDurationSeconds: number;
}

export type VideoQuality =
  | 'best'
  | '2160p'
  | '1440p'
  | '1080p'
  | '720p'
  | '480p'
  | '360p'
  | 'audio-only';

export type VideoContainer = 'mp4' | 'mkv' | 'webm';
export type AudioFormat = 'mp3' | 'm4a' | 'opus' | 'flac' | 'wav';
export type BrowserCookieSource = 'none' | 'chrome' | 'edge' | 'firefox';

export type DownloadStatus =
  | 'queued'
  | 'analyzing'
  | 'downloading'
  | 'converting'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'canceled';

export interface PlaylistVideo {
  id: string;
  title: string;
  durationSeconds: number;
  thumbnail?: string;
  uploader?: string;
  /** Owning playlist name when known (channel uploads enumerate many playlists). */
  playlistTitle?: string;
  /** Which channel shelf this video came from (uploads, shorts, streams, course, podcast, playlist). */
  section?: 'uploads' | 'shorts' | 'streams' | 'course' | 'podcast' | 'playlist';
  url: string;
  /** 1-based position within the playlist as reported by the source. */
  index: number;
  isAvailable: boolean;
  unavailableReason?: string;
  /**
   * For multi-part courses (e.g. Udemy): resolves this item by its playlist
   * position from `url` so yt-dlp extracts it with full course context
   * (chapter, playlist index) instead of as a detached single video.
   */
  playlistItems?: number;
}

export interface PlaylistInfo {
  id: string;
  title: string;
  creator: string;
  /** Which platform this playlist was resolved from. */
  platform: SourcePlatform;
  /** How the source URL was classified: playlist, single video, or channel archive. */
  kind?: 'playlist' | 'video' | 'channel';
  channelUrl?: string;
  thumbnail?: string;
  description?: string;
  videoCount: number;
  /** Repeats removed when merging channel shelves (same video in uploads + course, …). */
  duplicateCount?: number;
  /** Per-section video counts/durations for channel archives (drives section chips). */
  sections?: ChannelSectionSummary[];
  totalDurationSeconds: number;
  /** Rough byte estimate for the currently selected quality. */
  estimatedBytes: number;
  videos: PlaylistVideo[];
  sourceUrl: string;
  fetchedAt: string;
}

export type SubtitleLanguage =
  | 'en' | 'es' | 'fr' | 'de' | 'it' | 'pt' | 'ru' | 'ja' | 'ko' | 'zh'
  | 'ar' | 'hi' | 'nl' | 'pl' | 'sv' | 'tr' | 'vi' | 'th' | 'uk' | 'id'
  | 'auto';

export type PostDownloadAction = 'none' | 'shutdown' | 'sleep' | 'hibernate';

export type OutputTemplate = 'default' | 'simple' | 'detailed' | 'custom';

export interface OutputTemplateConfig {
  preset: OutputTemplate;
  customPattern?: string;
}

export interface ProxyConfig {
  enabled: boolean;
  type: 'http' | 'https' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface DownloadOptions {
  quality: VideoQuality;
  container: VideoContainer;
  audioFormat: AudioFormat;
  audioOnly: boolean;
  embedThumbnail: boolean;
  writeSubtitles: boolean;
  subtitleLanguages: string[];
  numberFiles: boolean;
  skipDuplicates: boolean;
  /** Write a clickable HTML manifest of every source link for the playlist. */
  writeResourceManifest: boolean;
  /**
   * Convert to English during download: prefer YouTube's English audio track
   * (original or auto-dubbed) when one exists, and fetch localized English
   * metadata so the resource-links manifest is generated in English where
   * YouTube provides it. Videos without an English track keep their audio.
   */
  convertToEnglish?: boolean;
  /**
   * AI re-dub (desktop only): when the downloaded file has no English audio
   * track, synthesize an English voice track from the video's speech
   * captions (auto-translated where available, otherwise machine-translated)
   * and mux it over the original video. Implies `convertToEnglish` track
   * preference. Failure leaves the original audio untouched.
   */
  aiRedubToEnglish?: boolean;
  /** Neural voice used for AI re-dubbing (see REDUB_VOICES). */
  redubVoice?: string;
  createPlaylistFolder: boolean;
  concurrency: number;
  rateLimitKbps?: number;
  /** Custom output template for filenames. */
  outputTemplate?: OutputTemplateConfig;
  /** Global speed limit in KB/s (0 = unlimited). */
  speedLimitKbps?: number;
  /** Post-download action. */
  postDownloadAction?: PostDownloadAction;
}

export interface DownloadItem {
  id: string;
  videoId: string;
  title: string;
  index: number;
  status: DownloadStatus;
  progress: number;
  speedBytesPerSecond: number;
  etaSeconds: number;
  downloadedBytes: number;
  totalBytes: number;
  outputPath?: string;
  error?: string;
  attempts: number;
  startedAt?: string;
  completedAt?: string;
  /** Web build: source page URL so the browser can save via /api/video. */
  sourceUrl?: string;
  /** True once the saved file's audio track was detected as English. */
  convertedToEnglish?: boolean;
  /** True when the saved file's speech was AI re-dubbed into English. */
  redubbedToEnglish?: boolean;
  /** Non-fatal processing note (e.g. why a requested conversion was skipped). */
  note?: string;
  /** Library subfolder (e.g. playlist name) so web/PWA mirrors desktop layout. */
  subfolder?: string;
  /**
   * Internal: set once a post-processor reports the definitive output path,
   * so later per-stream destination lines cannot overwrite it.
   */
  finalPathKnown?: boolean;
}

export interface DownloadJob {
  id: string;
  playlistId: string;
  playlistTitle: string;
  playlistThumbnail?: string;
  sourceUrl: string;
  destination: string;
  options: DownloadOptions;
  status: DownloadStatus;
  items: DownloadItem[];
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  /** Absolute path of the generated resource-links page, once written. */
  manifestPath?: string;
  /** Position in the queue; lower runs first. */
  order: number;
}

export interface JobProgressSnapshot {
  jobId: string;
  status: DownloadStatus;
  completed: number;
  failed: number;
  total: number;
  overallProgress: number;
  speedBytesPerSecond: number;
  etaSeconds: number;
  items: DownloadItem[];
}

export interface HistoryEntry {
  id: string;
  playlistTitle: string;
  creator: string;
  thumbnail?: string;
  sourceUrl: string;
  destination: string;
  videosCompleted: number;
  videosFailed: number;
  videosSkipped: number;
  totalBytes: number;
  quality: VideoQuality;
  container: VideoContainer;
  audioOnly: boolean;
  startedAt: string;
  finishedAt: string;
  durationSeconds: number;
  favorite: boolean;
  manifestPath?: string;
}

export type BgPreset = 'neo-mesh' | 'minimal' | 'aurora' | 'midnight' | 'clean-light';

export type SystemProfile = {
  platform: NodeJS.Platform;
  arch: string;
  osRelease: string;
  osVersion: string;
  cpuCount: number;
  cpuModel: string;
  totalMemGB: number;
  freeMemGB: number;
  diskFreeGB: number | null;
  electron: string;
  chrome: string;
  node: string;
};

export type CompatibilityStatus = 'pass' | 'warn' | 'fail';
export interface CompatibilityCheck {
  id: string;
  label: string;
  status: CompatibilityStatus;
  message: string;
  recommendation?: string;
  action?: 'downgrade' | 'upgrade' | 'adjust_settings' | 'install_dependency' | 'free_space';
  versionSuggestion?: string;
  link?: string;
}
export interface CompatibilityReport {
  profile: SystemProfile;
  currentVersion: string;
  checks: CompatibilityCheck[];
  overall: 'optimal' | 'compatible' | 'needs_attention' | 'incompatible';
  suggestedVersion: string | null;
  suggestedUrl: string | null;
  autoAppliedFixes: string[];
}

// Local media library
export interface LocalVideo {
  id: string;
  title: string;
  filePath: string;
  fileUrl: string; // vault-media://...
  sizeBytes: number;
  modifiedAt: string;
  durationSeconds?: number;
  playlistTitle?: string;
  sourceUrl?: string;
  thumbnail?: string;
  container: string;
}

export interface AppSettings {
  theme: ThemeMode;
  accentColor: string;
  background: BgPreset;
  defaultDestination: string;
  defaultOptions: DownloadOptions;
  maxConcurrentJobs: number;
  notificationsEnabled: boolean;
  notifyOnEachVideo: boolean;
  clipboardMonitoring: boolean;
  autoCheckUpdates: boolean;
  /** Automatically download the latest yt-dlp in the background (default: true). */
  autoUpdateYtDlp: boolean;
  minimizeToTray: boolean;
  confirmBeforeQuit: boolean;
  keepHistoryDays: number;
  /** Most-recently used download folders, newest first. */
  recentDestinations: string[];
  /** Most-recently analyzed channel URLs (@handles normalized), newest first. */
  recentChannels: string[];
  ytDlpPath?: string;
  ffmpegPath?: string;
  legalAcknowledged: boolean;
  browserCookieSource: BrowserCookieSource;
  /**
   * Absolute path to a Netscape-format cookies.txt file, used for platforms
   * that need a signed-in session (e.g. Udemy courses). Browser cookie
   * extraction does not always cover these sites.
   */
  cookiesFile?: string;
  /** Proxy configuration for downloads. */
  proxy: ProxyConfig;
  /** Global download speed limit in KB/s (0 = unlimited). */
  globalSpeedLimitKbps: number;
  /** Post-download action for all jobs. */
  postDownloadAction: PostDownloadAction;
  /** Keyboard shortcuts enabled. */
  keyboardShortcutsEnabled: boolean;
  /** Show download speed in notification. */
  showSpeedInNotification: boolean;
  /** True once the guided first-run wizard has been completed. */
  firstRunComplete: boolean;
}

export type DependencyName = 'yt-dlp' | 'ffmpeg';

export interface DependencyProgress {
  name: DependencyName;
  stage: 'downloading' | 'extracting' | 'done' | 'error';
  percent: number;
  message: string;
}

export interface BinaryStatus {
  name: 'yt-dlp' | 'ffmpeg';
  found: boolean;
  path?: string;
  version?: string;
  error?: string;
}

/** Whether the installed yt-dlp is behind the newest release. */
export interface YtDlpUpdateStatus {
  current: string | null;
  latest: string | null;
  outdated: boolean;
}

export interface AppInfo {
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  userDataPath: string;
  /** Absolute path of the current log file, if logging started successfully. */
  logPath?: string;
  binaries: BinaryStatus[];
}

export interface UpdateState {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error' | 'up-to-date';
  version?: string;
  percent?: number;
  message?: string;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string; code?: string };

export interface AnalyzeRequest {
  url: string;
  quality: VideoQuality;
  browserCookieSource?: BrowserCookieSource;
  /**
   * Channel only: which sections to sweep (uploads, shorts, …). Omit or
   * empty means the entire channel. Ignored for playlists/videos/Udemy.
   */
  channelSections?: ChannelSection[];
}

/**
 * A followed YouTube channel. `knownIds` is every video ID seen so far
 * (newest first, capped in shared/follows.ts); `newIds` are IDs discovered
 * at the last check that have not been archived or dismissed yet.
 */
export interface FollowedChannel {
  /** Normalized channel URL — the unique key (handles rebuild to this form). */
  id: string;
  title: string;
  sourceUrl: string;
  /** Bare @handle when the source URL carries one (e.g. "NationCre8tive"). */
  handle?: string;
  /** Sections swept on each check (the ones picked when following). */
  sections: ChannelSection[];
  knownIds: string[];
  newIds: string[];
  lastCheckedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StartJobRequest {
  playlist: PlaylistInfo;
  selectedVideoIds: string[];
  destination: string;
  options: DownloadOptions;
}

/** Channel names for main <-> renderer IPC. */
export const IPC = {
  playlistAnalyze: 'playlist:analyze',
  playlistCancelAnalyze: 'playlist:cancel-analyze',

  queueStart: 'queue:start',
  queueList: 'queue:list',
  queuePauseJob: 'queue:pause-job',
  queueResumeJob: 'queue:resume-job',
  queueCancelJob: 'queue:cancel-job',
  queueRetryJob: 'queue:retry-job',
  queueRetryItem: 'queue:retry-item',
  queueReorder: 'queue:reorder',
  queueClearFinished: 'queue:clear-finished',
  queueProgress: 'queue:progress',
  queueJobDone: 'queue:job-done',

  historyList: 'history:list',
  historyRemove: 'history:remove',
  historyClear: 'history:clear',
  historyToggleFavorite: 'history:toggle-favorite',
  historyExportCsv: 'history:export-csv',
  historyExportJson: 'history:export-json',
  historySearch: 'history:search',

  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  settingsReset: 'settings:reset',

  dialogChooseFolder: 'dialog:choose-folder',
  dialogChooseFile: 'dialog:choose-file',
  shellOpenPath: 'shell:open-path',
  shellShowItem: 'shell:show-item',
  shellOpenExternal: 'shell:open-external',

  appInfo: 'app:info',
  appCheckBinaries: 'app:check-binaries',
  appInstallDependency: 'app:install-dependency',
  appOpenLog: 'app:open-log',
  appDependencyProgress: 'app:dependency-progress',
  ytdlpCheckUpdate: 'ytdlp:check-update',
  authTest: 'auth:test',
  updateCheck: 'update:check',
  updateInstall: 'update:install',
  updateState: 'update:state',

  clipboardUrlDetected: 'clipboard:url-detected',
  protocolUrlDetected: 'protocol:url-detected',

  batchImportUrls: 'batch:import-urls',
  batchParseFile: 'batch:parse-file',

  followList: 'follow:list',
  followAdd: 'follow:add',
  followRemove: 'follow:remove',
  followRecordCheck: 'follow:record-check',
  followDismissNew: 'follow:dismiss-new',

  shutdownSchedule: 'shutdown:schedule',
  shutdownCancel: 'shutdown:cancel',

  systemProfile: 'system:profile',
  systemCompatibility: 'system:compatibility',

  mediaList: 'media:list',
  mediaGetUrl: 'media:get-url',
  mediaReveal: 'media:reveal'
} as const;

/** Voices offered for AI re-dubbing (Microsoft Edge neural voices). */
export const REDUB_VOICES: { value: string; label: string }[] = [
  { value: 'en-US-GuyNeural', label: 'Guy — US male' },
  { value: 'en-US-JennyNeural', label: 'Jenny — US female' },
  { value: 'en-US-AriaNeural', label: 'Aria — US female (conversational)' },
  { value: 'en-US-DavisNeural', label: 'Davis — US male (conversational)' },
  { value: 'en-GB-SoniaNeural', label: 'Sonia — UK female' },
  { value: 'en-GB-RyanNeural', label: 'Ryan — UK male' }
];

export const DEFAULT_DOWNLOAD_OPTIONS: DownloadOptions = {
  quality: '1080p',
  container: 'mp4',
  audioFormat: 'mp3',
  audioOnly: false,
  embedThumbnail: true,
  writeSubtitles: false,
  subtitleLanguages: ['en'],
  numberFiles: true,
  skipDuplicates: true,
  writeResourceManifest: true,
  convertToEnglish: false,
  aiRedubToEnglish: false,
  redubVoice: 'en-US-GuyNeural',
  createPlaylistFolder: true,
  concurrency: 2,
  outputTemplate: { preset: 'default' },
  speedLimitKbps: 0,
  postDownloadAction: 'none'
};
