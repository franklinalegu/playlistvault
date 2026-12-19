import { FiClock, FiFolder, FiSliders } from 'react-icons/fi';
import type {
  AudioFormat,
  DownloadOptions,
  SubtitleLanguage,
  VideoContainer,
  VideoQuality
} from '@shared/types';
import { REDUB_VOICES } from '@shared/types';
import { isWebBuild } from '@/web/detect';
import { Select, Toggle } from './ui';

const QUALITIES: { value: VideoQuality; label: string }[] = [
  { value: 'best', label: 'Best available' },
  { value: '2160p', label: '2160p (4K)' },
  { value: '1440p', label: '1440p (2K)' },
  { value: '1080p', label: '1080p (Full HD)' },
  { value: '720p', label: '720p (HD)' },
  { value: '480p', label: '480p' },
  { value: '360p', label: '360p' }
];

const CONTAINERS: { value: VideoContainer; label: string }[] = [
  { value: 'mp4', label: 'MP4 — most compatible' },
  { value: 'mkv', label: 'MKV — best for subtitles' },
  { value: 'webm', label: 'WebM — smallest' }
];

const AUDIO_FORMATS: { value: AudioFormat; label: string }[] = [
  { value: 'mp3', label: 'MP3' },
  { value: 'm4a', label: 'M4A (AAC)' },
  { value: 'opus', label: 'Opus' },
  { value: 'flac', label: 'FLAC (lossless)' },
  { value: 'wav', label: 'WAV (uncompressed)' }
];

const SUBTITLE_LANGUAGES: { value: SubtitleLanguage; label: string }[] = [
  { value: 'auto', label: 'Auto-detect' },
  { value: 'en', label: 'English' },
  { value: 'es', label: 'Spanish' },
  { value: 'fr', label: 'French' },
  { value: 'de', label: 'German' },
  { value: 'it', label: 'Italian' },
  { value: 'pt', label: 'Portuguese' },
  { value: 'ru', label: 'Russian' },
  { value: 'ja', label: 'Japanese' },
  { value: 'ko', label: 'Korean' },
  { value: 'zh', label: 'Chinese' },
  { value: 'ar', label: 'Arabic' },
  { value: 'hi', label: 'Hindi' },
  { value: 'nl', label: 'Dutch' },
  { value: 'pl', label: 'Polish' },
  { value: 'sv', label: 'Swedish' },
  { value: 'tr', label: 'Turkish' },
  { value: 'vi', label: 'Vietnamese' },
  { value: 'th', label: 'Thai' },
  { value: 'uk', label: 'Ukrainian' },
  { value: 'id', label: 'Indonesian' }
];

export function OptionsPanel({
  options,
  onChange,
  destination,
  onChooseFolder,
  recentDestinations = [],
  onPickRecent
}: {
  options: DownloadOptions;
  onChange: (patch: Partial<DownloadOptions>) => void;
  destination: string;
  onChooseFolder: () => void;
  recentDestinations?: string[];
  onPickRecent?: (dir: string) => void;
}): JSX.Element {
  // yt-dlp can only embed cover art into MP4/MKV and MP3/M4A/Opus/FLAC.
  // Keep the copy honest instead of letting the job fail during post-processing.
  const thumbnailSupported = options.audioOnly
    ? options.audioFormat !== 'wav'
    : options.container !== 'webm';

  const handleSubtitleLangToggle = (lang: SubtitleLanguage): void => {
    const current = options.subtitleLanguages;
    let next: string[];
    if (lang === 'auto') {
      next = current.includes('auto') ? [] : ['auto'];
    } else {
      next = current.filter((l) => l !== 'auto');
      if (next.includes(lang)) {
        next = next.filter((l) => l !== lang);
      } else {
        next = [...next, lang];
      }
    }
    onChange({ subtitleLanguages: next.length ? next : ['en'] });
  };

  return (
    <section className="glass p-5">
      <h3 className="mb-4 flex items-center gap-2 text-sm font-semibold text-white">
        <FiSliders className="h-4 w-4 text-accent-300" />
        Download options
      </h3>

      <div className="grid grid-cols-2 gap-4">
        <Select
          label="Quality"
          value={options.quality}
          disabled={options.audioOnly}
          onChange={(quality) => onChange({ quality })}
          options={QUALITIES}
        />
        {options.audioOnly ? (
          <Select
            label="Audio format"
            value={options.audioFormat}
            onChange={(audioFormat) => onChange({ audioFormat })}
            options={AUDIO_FORMATS}
          />
        ) : (
          <Select
            label="Container"
            value={options.container}
            onChange={(container) => onChange({ container })}
            options={CONTAINERS}
          />
        )}
      </div>

      <div className="mt-4">
        <span className="mb-1.5 block text-xs font-medium uppercase tracking-wide text-slate-500">
          Save to
        </span>
        <div className="flex gap-2">
          <div
            className="input flex-1 truncate py-2.5 text-xs text-slate-400"
            title={destination}
          >
            {destination || 'Choose a folder…'}
          </div>
          <button onClick={onChooseFolder} className="btn-ghost shrink-0 px-3">
            <FiFolder className="h-4 w-4" />
            Browse
          </button>
        </div>

        {recentDestinations.filter((d) => d !== destination).length > 0 && onPickRecent && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <FiClock className="h-3 w-3 shrink-0 text-slate-600" />
            {recentDestinations
              .filter((d) => d !== destination)
              .slice(0, 3)
              .map((dir) => (
                <button
                  key={dir}
                  onClick={() => onPickRecent(dir)}
                  title={dir}
                  className="max-w-[220px] truncate rounded-lg border border-white/10 bg-white/5 px-2 py-1
                             text-[11px] text-slate-400 transition hover:border-accent/40 hover:text-slate-200"
                >
                  {dir.split(/[/\\]/).filter(Boolean).slice(-1)[0] || dir}
                </button>
              ))}
          </div>
        )}
      </div>

      <div className="mt-2 divide-y divide-white/[0.06]">
        <Toggle
          label="Audio only"
          description="Extract the soundtrack and skip video entirely."
          checked={options.audioOnly}
          onChange={(audioOnly) => onChange({ audioOnly })}
        />
        <Toggle
          label="Number files by playlist order"
          description="Prefixes names with 01, 02, 03… so they sort correctly."
          checked={options.numberFiles}
          onChange={(numberFiles) => onChange({ numberFiles })}
        />
        <Toggle
          label="Create a folder for the playlist"
          description="Keeps each playlist in its own tidy subfolder."
          checked={options.createPlaylistFolder}
          onChange={(createPlaylistFolder) => onChange({ createPlaylistFolder })}
        />
        <Toggle
          label="Skip files that already exist"
          description="Re-running a playlist only fetches what is missing."
          checked={options.skipDuplicates}
          onChange={(skipDuplicates) => onChange({ skipDuplicates })}
        />
        <Toggle
          label="Save resource links page"
          description="Writes a clickable HTML index of every source and description link, matched to each file."
          checked={options.writeResourceManifest}
          onChange={(writeResourceManifest) => onChange({ writeResourceManifest })}
        />
        <Toggle
          label="Convert to English audio"
          description="During download, prefers YouTube's English track (original or auto-dubbed) when one exists."
          checked={options.convertToEnglish === true}
          onChange={(convertToEnglish) => onChange({ convertToEnglish })}
        />
        <Toggle
          label="AI re-dub speech to English"
          description={
            isWebBuild()
              ? 'Desktop app only — web downloads use English tracks where available.'
              : 'When no English track exists, transcribes the speech captions, translates them, and voices an English track over the video.'
          }
          checked={options.aiRedubToEnglish === true}
          disabled={isWebBuild()}
          onChange={(aiRedubToEnglish) => onChange({ aiRedubToEnglish })}
        />
        <Toggle
          label="Embed thumbnail"
          description={
            thumbnailSupported
              ? 'Uses the video thumbnail as cover art.'
              : options.audioOnly
                ? 'Not supported for WAV — this will be skipped.'
                : 'Not supported for WebM — this will be skipped.'
          }
          checked={options.embedThumbnail}
          onChange={(embedThumbnail) => onChange({ embedThumbnail })}
        />
        <Toggle
          label="Download subtitles"
          description="Embeds available and auto-generated captions."
          checked={options.writeSubtitles}
          disabled={options.audioOnly}
          onChange={(writeSubtitles) => onChange({ writeSubtitles })}
        />
      </div>

      {options.convertToEnglish && (
        <div className="mt-3 rounded-xl border border-sky-500/30 bg-sky-500/10 px-3 py-2.5 text-[11px] leading-relaxed text-sky-100">
          <strong className="font-semibold">Converting to English:</strong> videos in this job will download with
          English audio where YouTube offers an English (incl. auto-dubbed) track. The resource-links page will be
          generated from English-localized metadata where available. Videos with no English track keep their
          original audio.
        </div>
      )}

      {options.aiRedubToEnglish && !isWebBuild() && (
        <div className="mt-3 space-y-3">
          <Select
            label="Re-dub voice"
            value={options.redubVoice ?? 'en-US-GuyNeural'}
            onChange={(redubVoice) => onChange({ redubVoice })}
            options={REDUB_VOICES}
          />
          <div className="rounded-xl border border-violet-500/30 bg-violet-500/10 px-3 py-2.5 text-[11px] leading-relaxed text-violet-100">
            <strong className="font-semibold">AI re-dubbing:</strong> after download, videos without an English
            track will be re-voiced in English from their speech captions (auto-translated, or machine-translated
            when only source-language captions exist). Needs an internet connection and adds processing time
            proportional to speech length. One narrator voice is used throughout; music and multi-speaker scenes
            are approximated. If anything fails, the original audio is kept untouched.
          </div>
        </div>
      )}

      {options.writeSubtitles && !options.audioOnly && (
        <div className="mt-4 border-t border-white/[0.06] pt-4">
          <span className="mb-2 block text-xs font-medium uppercase tracking-wide text-slate-500">
            Subtitle languages
          </span>
          <div className="flex flex-wrap gap-1.5">
            {SUBTITLE_LANGUAGES.map(({ value, label }) => (
              <button
                key={value}
                onClick={() => handleSubtitleLangToggle(value)}
                className={`rounded-lg border px-2.5 py-1 text-[11px] transition ${
                  options.subtitleLanguages.includes(value)
                    ? 'border-accent-400/40 bg-accent-500/20 text-accent-200'
                    : 'border-white/10 bg-white/5 text-slate-400 hover:border-white/20'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <p className="mt-1.5 text-[11px] text-slate-600">
            Select one or more languages. "Auto-detect" downloads all available subtitle tracks.
          </p>
        </div>
      )}

      <div className="mt-4 border-t border-white/[0.06] pt-4">
        <label className="block">
          <span className="mb-1.5 flex items-center justify-between text-xs font-medium uppercase tracking-wide text-slate-500">
            Parallel downloads
            <span className="tabular-nums text-slate-300">{options.concurrency}</span>
          </span>
          <input
            type="range"
            min={1}
            max={6}
            step={1}
            value={options.concurrency}
            onChange={(e) => onChange({ concurrency: Number(e.target.value) })}
            className="w-full accent-accent"
            aria-label="Parallel downloads"
          />
        </label>
        <p className="mt-1.5 text-[11px] text-slate-600">
          Higher values are faster but more likely to trigger rate limiting.
        </p>
      </div>

      <div className="mt-4 border-t border-white/[0.06] pt-4">
        <label className="block">
          <span className="mb-1.5 flex items-center justify-between text-xs font-medium uppercase tracking-wide text-slate-500">
            Speed limit (this job)
            <span className="tabular-nums text-slate-300">
              {(!options.speedLimitKbps || options.speedLimitKbps === 0)
                ? 'Unlimited'
                : options.speedLimitKbps >= 1000
                  ? `${(options.speedLimitKbps / 1000).toFixed(1)} MB/s`
                  : `${options.speedLimitKbps} KB/s`}
            </span>
          </span>
          <input
            type="range"
            min={0}
            max={50000}
            step={100}
            value={options.speedLimitKbps ?? 0}
            onChange={(e) => onChange({ speedLimitKbps: Number(e.target.value) })}
            className="w-full accent-accent"
            aria-label="Per-job speed limit"
          />
        </label>
        <p className="mt-1.5 text-[11px] text-slate-600">
          Override the global limit for this job. 0 = use global limit.
        </p>
      </div>
    </section>
  );
}
