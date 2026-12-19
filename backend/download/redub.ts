/**
 * AI re-dubbing pipeline (desktop only).
 *
 * When a downloaded file's audio is not English, this module:
 *   1. takes the video's speech captions from its info JSON (YouTube's
 *      auto-translated English captions when available, otherwise the
 *      source-language captions — creator or auto-generated),
 *   2. machine-translates source-language cues to English when needed,
 *   3. synthesizes an English voice track timed cue-by-cue (Edge TTS),
 *      speeding speech slightly (atempo ≤ 1.25×) instead of clipping it
 *      when a synthesized line overruns its caption window,
 *   4. muxes the new track over the original video, replacing the file.
 *
 * Every failure path is non-fatal by contract: the original download is
 * left untouched and the caller reports `failed` with a human reason.
 * No shell is ever spawned — ffmpeg/ffprobe/yt-dlp get discrete argv.
 */
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { REDUB_VOICES } from '@shared/types';
import { detectEnglishAudio } from '../manifest/linkExtractor.js';
import { EdgeTtsClient } from './edgeTts.js';
import { runYtDlpCollect } from './ytdlp.js';

export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
}

export interface DubSegment {
  start: number;
  /** End of the last cue merged into this segment (speech end). */
  end: number;
  text: string;
}

export interface CaptionFormat {
  ext?: string;
  url?: string;
}

export interface CaptionInfo {
  language?: string;
  format_note?: string;
  webpage_url?: string;
  original_url?: string;
  subtitles?: Record<string, CaptionFormat[]>;
  automatic_captions?: Record<string, CaptionFormat[]>;
}

export interface CaptionChoice {
  url: string;
  ext: string;
  lang: string;
  /** True when YouTube already auto-translated this track to English. */
  translated: boolean;
}

export type RedubOutcome =
  | { status: 'redubbed'; cueCount: number; segmentCount: number }
  | { status: 'skipped-english' }
  | { status: 'failed'; reason: string };

const CAPTION_EXT_PREFERENCE = ['srt', 'vtt', 'json3'];

function parseTimestamp(raw: string): number | null {
  const m = /^(?:(\d+):)?([0-5]?\d):([0-5]?\d)[.,](\d{1,3})$/.exec(raw.trim());
  if (!m) return null;
  const hours = Number(m[1] ?? 0);
  const mins = Number(m[2]);
  const secs = Number(m[3]);
  const millis = Number(m[4].padEnd(3, '0'));
  return hours * 3600 + mins * 60 + secs + millis / 1000;
}

function stampRange(line: string): { start: number; end: number } | null {
  const parts = line.split('-->');
  if (parts.length !== 2) return null;
  const start = parseTimestamp(parts[0]);
  const end = parseTimestamp(parts[1].trim().split(/\s+/)[0]);
  if (start === null || end === null || end <= start) return null;
  return { start, end };
}

/** Parse an SRT subtitle file into cues. */
export function parseSrt(content: string): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  for (const block of content.replace(/\r\n/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    if (!lines.length) continue;
    const rangeAt = lines.findIndex((l) => l.includes('-->'));
    if (rangeAt === -1) continue;
    const range = stampRange(lines[rangeAt]);
    if (!range) continue;
    const text = lines.slice(rangeAt + 1).join('\n').trim();
    if (text) cues.push({ ...range, text });
  }
  return cues;
}

/** Parse a WebVTT subtitle file into cues (NOTE/STYLE blocks skipped). */
export function parseVtt(content: string): SubtitleCue[] {
  const body = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const cues: SubtitleCue[] = [];
  for (const block of body.split(/\n{2,}/)) {
    const lines = block.split('\n');
    if (!lines.some((l) => l.includes('-->'))) continue;
    if (/^(NOTE|STYLE|REGION)\b/.test(lines[0])) continue;
    const rangeAt = lines.findIndex((l) => l.includes('-->'));
    const range = stampRange(lines[rangeAt]);
    if (!range) continue;
    const text = lines.slice(rangeAt + 1).join('\n').trim();
    if (text) cues.push({ ...range, text });
  }
  return cues;
}

/** Parse YouTube's json3 caption format into cues. */
export function parseJson3(content: string): SubtitleCue[] {
  let parsed: { events?: { tStartMs?: number; dDurationMs?: number; segs?: { utf8?: string }[] }[] };
  try {
    parsed = JSON.parse(content) as typeof parsed;
  } catch {
    return [];
  }
  const cues: SubtitleCue[] = [];
  for (const event of parsed.events ?? []) {
    const startMs = Number(event.tStartMs ?? 0);
    const durMs = Number(event.dDurationMs ?? 0);
    const text = (event.segs ?? []).map((s) => s.utf8 ?? '').join('').trim();
    if (!text || durMs <= 0) continue;
    cues.push({ start: startMs / 1000, end: (startMs + durMs) / 1000, text });
  }
  return cues;
}

/**
 * Normalize raw cues for speech synthesis: strip markup, collapse
 * whitespace, and undo YouTube's rolling-caption duplication (each auto
 * cue repeats the previous line(s) and appends the new one).
 */
export function cleanCues(cues: SubtitleCue[]): SubtitleCue[] {
  const out: SubtitleCue[] = [];
  let prevRaw = '';
  for (const cue of cues) {
    const full = cue.text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!full) continue;
    if (full === prevRaw) continue;
    let text = full;
    if (prevRaw && text.startsWith(prevRaw)) {
      text = text.slice(prevRaw.length).trim();
      if (!text) {
        prevRaw = full;
        continue;
      }
    }
    out.push({ start: cue.start, end: cue.end, text });
    prevRaw = full;
  }
  return out;
}

/**
 * Merge neighbouring cues into speakable segments: cues separated by a
 * short gap join the running segment while it stays in annotation range
 * (≤ ~110 chars, ≤ 8s of speech), so TTS prosody flows across caption
 * line breaks instead of restarting every second.
 */
export function planSegments(cues: SubtitleCue[]): DubSegment[] {
  const segments: DubSegment[] = [];
  for (const cue of cues) {
    const text = cue.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const last = segments[segments.length - 1];
    if (
      last
      && cue.start - last.end <= 0.5
      && last.text.length + 1 + text.length <= 110
      && cue.end - last.start <= 8
    ) {
      last.end = cue.end;
      last.text = `${last.text} ${text}`;
    } else {
      segments.push({ start: cue.start, end: cue.end, text });
    }
  }
  return segments;
}

function baseLanguage(tag?: string): string | null {
  if (!tag) return null;
  const base = tag.trim().toLowerCase().split(/[-_]/)[0];
  return base || null;
}

function pickFormat(formats: CaptionFormat[] | undefined): CaptionFormat | null {
  if (!formats?.length) return null;
  for (const ext of CAPTION_EXT_PREFERENCE) {
    const hit = formats.find((f) => f.ext === ext && f.url);
    if (hit) return hit;
  }
  return null;
}

/**
 * Choose the best caption track from a yt-dlp info object:
 * auto-translated English first, then creator English, then the source
 * language (creator, then auto-generated) for machine translation.
 */
export function chooseCaptionTrack(info: CaptionInfo, sourceBase?: string | null): CaptionChoice | null {
  const auto = info.automatic_captions ?? {};
  const manual = info.subtitles ?? {};
  const englishKey = (group: Record<string, CaptionFormat[]>): string | null =>
    Object.keys(group).find((k) => k === 'en' || k.toLowerCase().startsWith('en-')) ?? null;
  const sourceKey = (group: Record<string, CaptionFormat[]>): string | null =>
    sourceBase
      ? (Object.keys(group).find((k) => k.toLowerCase() === sourceBase || k.toLowerCase().startsWith(`${sourceBase}-`)) ?? null)
      : null;

  const attempts: { group: Record<string, CaptionFormat[]>; key: string | null; translated: boolean }[] = [
    { group: auto, key: englishKey(auto), translated: true },
    { group: manual, key: englishKey(manual), translated: false },
    { group: manual, key: sourceKey(manual), translated: false },
    { group: auto, key: sourceKey(auto), translated: false }
  ];
  for (const attempt of attempts) {
    if (!attempt.key) continue;
    const format = pickFormat(attempt.group[attempt.key]);
    if (format?.url && format.ext) {
      return { url: format.url, ext: format.ext.toLowerCase(), lang: attempt.key, translated: attempt.translated };
    }
  }
  return null;
}

async function translateText(text: string, sourceLang: string, fetchFn: typeof fetch): Promise<string> {
  const qs = new URLSearchParams({ client: 'gtx', sl: sourceLang || 'auto', tl: 'en', dt: 't', q: text });
  const res = await fetchFn(`https://translate.googleapis.com/translate_a/single?${qs.toString()}`);
  if (!res.ok) throw new Error(`Translation failed (HTTP ${res.status}).`);
  const json = (await res.json()) as [unknown[]] | null;
  const parts = Array.isArray(json?.[0]) ? (json[0] as [string][]).map((seg) => seg[0] ?? '') : [];
  const translated = parts.join('').trim();
  if (!translated) throw new Error('Translation returned no text.');
  return translated;
}

/**
 * Translate cue texts to English in batches (one request per 40 lines,
 * newline-aligned). Any batch misalignment falls back to per-cue
 * translation; a cue that still fails keeps its original text rather
 * than failing the whole re-dub.
 */
export async function translateCues(
  texts: string[],
  sourceLang: string | null,
  fetchFn: typeof fetch = fetch
): Promise<string[]> {
  const lang = sourceLang || 'auto';
  const out: string[] = [];
  const BATCH = 40;
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    try {
      const joined = await translateText(batch.join('\n'), lang, fetchFn);
      const lines = joined.split('\n').map((l) => l.trim());
      if (lines.length === batch.length && lines.every(Boolean)) {
        out.push(...lines);
        continue;
      }
      throw new Error('Batch translation misaligned; falling back to per-cue.');
    } catch {
      for (const text of batch) {
        try {
          out.push(await translateText(text, lang, fetchFn));
        } catch {
          out.push(text);
        }
      }
    }
  }
  return out;
}

/** ffmpeg audio codec for re-encoding the dubbed track per container. */
export function audioCodecForExtension(ext: string): string {
  switch (ext.toLowerCase().replace(/^\./, '')) {
    case 'mp3': return 'libmp3lame';
    case 'webm':
    case 'opus':
    case 'ogg': return 'libopus';
    case 'flac': return 'flac';
    case 'wav': return 'pcm_s16le';
    default: return 'aac';
  }
}

export interface DubWindow {
  /** Seconds of timeline this segment occupies (speech + trailing pad). */
  trimTo: number;
  /** Leading silence in ms (first segment only). */
  delayMs: number;
  /** >1 when synthesized speech must be sped up to fit its window. */
  atempo: number;
}

/**
 * Build the ffmpeg filter graph that lays synthesized segments onto the
 * video timeline: each segment is speed-adjusted if needed, silence-padded
 * to its window, delayed (first segment), then concatenated gaplessly.
 */
export function buildDubFilterGraph(windows: DubWindow[]): string {
  const outLabel = (i: number): string => (windows.length === 1 ? '[outa]' : `[a${i}]`);
  const chains = windows.map((w, i) => {
    const tempo = w.atempo > 1 ? `atempo=${w.atempo.toFixed(3)},` : '';
    const delay = w.delayMs > 0 ? `adelay=${Math.round(w.delayMs)},` : '';
    return `[${i}:a]aresample=24000,${tempo}apad,atrim=0:${w.trimTo.toFixed(3)},asetpts=PTS-STARTPTS,${delay}aformat=sample_fmts=fltp:channel_layouts=mono${outLabel(i)}`;
  });
  if (windows.length === 1) return chains[0];
  const labels = windows.map((_, i) => `[a${i}]`).join('');
  return [...chains, `${labels}concat=n=${windows.length}:v=0:a=1[outa]`].join(';\n');
}

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runProcess(bin: string, args: string[], signal?: AbortSignal): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { shell: false, windowsHide: true, signal });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr = `${stderr}${d.toString()}`.slice(-8000); });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * Media duration in seconds via a sibling ffprobe when present, else by
 * parsing ffmpeg's `-i` banner. Returns 0 when undeterminable.
 */
export async function probeDurationSeconds(ffmpegPath: string, file: string): Promise<number> {
  const dir = path.dirname(ffmpegPath);
  const ffprobe = [path.join(dir, 'ffprobe.exe'), path.join(dir, 'ffprobe')]
    .find((p) => p !== ffmpegPath);
  if (ffprobe) {
    try {
      const res = await runProcess(ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
      const parsed = parseFloat(res.stdout.trim());
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } catch { /* fall through to the ffmpeg banner */ }
  }
  try {
    const res = await runProcess(ffmpegPath, ['-i', file]);
    const m = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(res.stderr);
    if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  } catch { /* undeterminable */ }
  return 0;
}

/**
 * Assemble per-segment MP3s into one full-length dub WAV by rendering the
 * timeline graph in chunks of ≤80 segments (direct `-filter_complex`
 * argv — no script-file option, which FFmpeg 9 removed) and joining the
 * chunk WAVs with the concat demuxer.
 */
async function assembleDubTrack(
  segFiles: string[],
  windows: DubWindow[],
  ffmpegPath: string,
  workDir: string,
  outPath: string,
  signal?: AbortSignal
): Promise<void> {
  const CHUNK = 80;
  const chunkFiles: string[] = [];
  for (let start = 0; start < segFiles.length; start += CHUNK) {
    const files = segFiles.slice(start, start + CHUNK);
    const graph = buildDubFilterGraph(windows.slice(start, start + CHUNK));
    const chunkPath = path.join(workDir, `chunk-${String(chunkFiles.length).padStart(3, '0')}.wav`);
    const args = ['-y'];
    for (const file of files) args.push('-i', file);
    args.push('-filter_complex', graph, '-map', '[outa]', '-ar', '24000', '-ac', '1', chunkPath);
    const res = await runProcess(ffmpegPath, args, signal);
    if (res.code !== 0) {
      throw new Error(`Dub assembly failed: ${res.stderr.trim().split('\n').pop() ?? 'ffmpeg error'}`);
    }
    chunkFiles.push(chunkPath);
  }
  if (chunkFiles.length === 1) {
    await fsp.rename(chunkFiles[0], outPath);
    return;
  }
  const listPath = path.join(workDir, 'chunks.txt');
  const listBody = chunkFiles
    .map((f) => `file '${f.replace(/'/g, `'\\''`)}'`)
    .join('\n');
  await fsp.writeFile(listPath, listBody, 'utf8');
  const res = await runProcess(
    ffmpegPath,
    ['-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c:a', 'pcm_s16le', '-ar', '24000', '-ac', '1', outPath],
    signal
  );
  if (res.code !== 0) {
    throw new Error(`Dub assembly failed: ${res.stderr.trim().split('\n').pop() ?? 'ffmpeg error'}`);
  }
}

async function fetchCuesFromInfo(
  info: CaptionInfo,
  fetchFn: typeof fetch
): Promise<{ cues: SubtitleCue[]; translated: boolean } | null> {
  const choice = chooseCaptionTrack(info, baseLanguage(info.language));
  if (!choice) return null;
  try {
    const res = await fetchFn(choice.url);
    if (!res.ok) return null;
    const content = await res.text();
    const raw = choice.ext === 'vtt'
      ? parseVtt(content)
      : choice.ext === 'json3'
        ? parseJson3(content)
        : parseSrt(content);
    const cues = cleanCues(raw);
    return cues.length ? { cues, translated: choice.translated } : null;
  } catch {
    return null;
  }
}

async function fetchCuesViaYtDlp(
  url: string,
  sourceBase: string | null,
  workDir: string,
  signal?: AbortSignal
): Promise<{ cues: SubtitleCue[]; translated: boolean } | null> {
  const langs = sourceBase && sourceBase !== 'en' ? `en,${sourceBase}` : 'en';
  const args = [
    '--skip-download', '--no-playlist', '--ignore-config', '--no-warnings', '--no-colors',
    '--write-auto-subs', '--write-subs', '--sub-langs', langs, '--convert-subs', 'srt',
    '--output', path.join(workDir, 'subs.%(ext)s'), '--', url
  ];
  try {
    await runYtDlpCollect(args, { signal }).promise;
  } catch {
    return null;
  }
  let names: string[] = [];
  try {
    names = await fsp.readdir(workDir);
  } catch {
    return null;
  }
  const srtNames = names.filter((n) => n.toLowerCase().endsWith('.srt'));
  if (!srtNames.length) return null;
  const english = srtNames.find((n) => /\.en(-|\.|$)/i.test(n)) ?? srtNames[0];
  try {
    const content = await fsp.readFile(path.join(workDir, english), 'utf8');
    const cues = cleanCues(parseSrt(content));
    return cues.length ? { cues, translated: /\.en(-|\.|$)/i.test(english) } : null;
  } catch {
    return null;
  }
}

export interface RedubParams {
  mediaPath: string;
  infoJsonPath: string | null;
  ffmpegPath: string;
  ytDlpPath?: string;
  voice?: string;
  /** Polled between synthesis batches (job pause/cancel). */
  isCancelled?: () => boolean;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
}

const SYNTH_CONCURRENCY = 4;

/**
 * Re-dub one downloaded file into English. See the module header for the
 * pipeline; the original file is only replaced after the dubbed mux
 * succeeds, so any failure leaves a valid download behind.
 */
export async function redubDownloadedFile(params: RedubParams): Promise<RedubOutcome> {
  const { mediaPath, ffmpegPath, signal, isCancelled } = params;
  const fetchFn = params.fetchFn ?? fetch;
  const cancelled = (): boolean => signal?.aborted === true || isCancelled?.() === true;

  let info: CaptionInfo;
  try {
    if (!params.infoJsonPath) throw new Error('no metadata');
    info = JSON.parse(await fsp.readFile(params.infoJsonPath, 'utf8')) as CaptionInfo;
  } catch {
    return { status: 'failed', reason: 'download metadata was unavailable, so the audio language could not be checked.' };
  }

  if (detectEnglishAudio(info.language, info.format_note)) {
    return { status: 'skipped-english' };
  }
  const sourceBase = baseLanguage(info.language);
  const voice = REDUB_VOICES.some((v) => v.value === params.voice)
    ? (params.voice as string)
    : 'en-US-GuyNeural';

  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'playlistvault-redub-'));
  try {
    let found = await fetchCuesFromInfo(info, fetchFn);
    if (!found && params.ytDlpPath) {
      const url = info.webpage_url || info.original_url;
      if (url) found = await fetchCuesViaYtDlp(url, sourceBase, workDir, signal);
    }
    if (!found) {
      return { status: 'failed', reason: 'no speech captions are available for this video, so it cannot be re-dubbed.' };
    }
    if (cancelled()) return { status: 'failed', reason: 're-dub cancelled.' };

    let texts = found.cues.map((c) => c.text);
    if (!found.translated) {
      texts = await translateCues(texts, sourceBase, fetchFn);
    }
    const segments = planSegments(found.cues.map((c, i) => ({ ...c, text: texts[i] ?? c.text })));
    if (!segments.length) {
      return { status: 'failed', reason: 'captions contained no speech to re-voice.' };
    }

    // --- Synthesize every segment (bounded concurrency, shared socket) ---
    const segFiles = segments.map((_, i) => path.join(workDir, `seg-${String(i).padStart(5, '0')}.mp3`));
    const client = new EdgeTtsClient();
    try {
      let next = 0;
      const workers = Array.from({ length: SYNTH_CONCURRENCY }, async () => {
        for (;;) {
          if (cancelled()) throw new Error('AI re-dub cancelled.');
          const i = next++;
          if (i >= segments.length) return;
          const audio = await client.synthesize(segments[i].text, voice);
          if (!audio.length) throw new Error('Voice synthesis returned no audio.');
          await fsp.writeFile(segFiles[i], audio);
        }
      });
      await Promise.all(workers);
    } finally {
      client.close();
    }

    // --- Probe durations, plan timeline windows, assemble the dub track ---
    const segDurations: number[] = [];
    for (const file of segFiles) segDurations.push(await probeDurationSeconds(ffmpegPath, file));
    const mediaDuration = await probeDurationSeconds(ffmpegPath, mediaPath);

    const windows: DubWindow[] = segments.map((seg, i) => {
      const nextStart = i + 1 < segments.length
        ? segments[i + 1].start
        : (mediaDuration > seg.start ? mediaDuration : seg.start + Math.max(seg.end - seg.start, segDurations[i] + 0.3));
      const windowSec = Math.max(0.2, nextStart - seg.start);
      const ttsDur = segDurations[i] || 0;
      const atempo = ttsDur > windowSec ? Math.min(1.25, ttsDur / windowSec) : 1;
      return { trimTo: windowSec, delayMs: i === 0 ? seg.start * 1000 : 0, atempo };
    });

    // --- Assemble the dub track in chunks (≤80 segments per ffmpeg call,
    // graph passed as an argv string: `-filter_complex_script` was removed
    // in FFmpeg 9, and a direct graph stays far under the Windows
    // command-line length limit at this chunk size) ---
    const dubPath = path.join(workDir, 'dub.wav');
    await assembleDubTrack(segFiles, windows, ffmpegPath, workDir, dubPath, signal);

    // --- Mux over the original video and atomically replace the file ---
    const ext = path.extname(mediaPath).slice(1).toLowerCase();
    const codec = audioCodecForExtension(ext);
    const stem = mediaPath.slice(0, mediaPath.length - ext.length - 1);
    const tmpOut = `${stem}.redub-tmp.${ext}`;
    const muxArgs = [
      '-y', '-i', mediaPath, '-i', dubPath,
      '-map', '0:v:0?', '-map', '1:a:0',
      '-c:v', 'copy', '-c:a', codec,
      ...(codec === 'aac' ? ['-b:a', '160k'] : codec === 'libmp3lame' ? ['-b:a', '192k'] : codec === 'libopus' ? ['-b:a', '128k'] : []),
      tmpOut
    ];
    const muxed = await runProcess(ffmpegPath, muxArgs, signal);
    if (muxed.code !== 0) {
      await fsp.rm(tmpOut, { force: true }).catch(() => undefined);
      throw new Error(`Mux failed: ${muxed.stderr.trim().split('\n').pop() ?? 'ffmpeg error'}`);
    }

    const backup = `${mediaPath}.pvbak`;
    await fsp.rename(mediaPath, backup);
    try {
      await fsp.rename(tmpOut, mediaPath);
    } catch (err) {
      await fsp.rename(backup, mediaPath).catch(() => undefined);
      throw err;
    }
    await fsp.rm(backup, { force: true }).catch(() => undefined);

    return { status: 'redubbed', cueCount: found.cues.length, segmentCount: segments.length };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { status: 'failed', reason: message };
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
