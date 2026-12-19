/**
 * GET /api/video?url=…&quality=1080p&audioOnly=0 — stream one video to the browser.
 *
 * The web/PWA queue uses this for per-file "Save" so people can use
 * PlaylistVault without installing anything: the hosted service runs yt-dlp
 * and the browser saves the bytes (anchor download or File System Access API).
 *
 * Query:
 *   url       required, YouTube/Udemy http(s) only
 *   quality   360p|480p|720p|1080p|1440p|2160p|best (default 1080p)
 *   audioOnly 1|0 (default 0) — extracts MP3 when 1
 *   englishDub 1|0 (default 0) — prefer YouTube's English (incl. auto-dubbed)
 *             audio track and English-localized metadata when available
 *
 * Notes:
 *  - yt-dlp downloads to a temp file and only then streams it. Piping
 *    `--output -` looked simpler but silently produced the wrong container:
 *    merged A/V was written to the pipe as MPEG-TS (labelled .mp4) and
 *    `--extract-audio` skipped transcoding entirely (labelled .mp3), so the
 *    saved file did not match its extension or Content-Type.
 *  - Serverless timeouts apply (Vercel hobby ~10s, pro up to 60s+): long 4K
 *    videos may exceed the limit — self-host Node for large libraries.
 *  - Never spawns a shell; URL allow-listed and passed as discrete argv.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const config = { maxDuration: 60 };

const YT_SUFFIX = '.youtube.com';

/** yt-dlp's final file extension → the MIME type we send to the browser. */
const EXT_MIME = {
  mp4: 'video/mp4',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  wav: 'audio/wav',
};

function validSource(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase();
    if (h === 'udemy.com' || h.endsWith('.udemy.com')) return true;
    if (h === 'youtu.be' || h === 'youtube-nocookie.com' || h === 'www.youtube-nocookie.com') return true;
    if (h === 'youtube.com' || h.endsWith(YT_SUFFIX)) return true;
    return false;
  } catch {
    return false;
  }
}

function formatSelector(quality, audioOnly, englishDub = false) {
  if (audioOnly) return englishDub ? 'ba[language^=en]/bestaudio/best' : 'bestaudio/best';
  if (quality === 'best') return englishDub ? 'bv*+ba[language^=en]/bv*+ba/b' : 'bv*+ba/b';
  const height = { '2160p': 2160, '1440p': 1440, '1080p': 1080, '720p': 720, '480p': 480, '360p': 360 }[quality] ?? 1080;
  // Prefer H.264/AAC streams: the browser saves the result as .mp4.
  // With englishDub, English-audio branches go first (desktop parity); the
  // original-language branches remain as fallbacks for videos with no
  // English track.
  const branches = [
    `bv*[height<=${height}][ext=mp4]+ba[ext=m4a]`,
    `bv*[height<=${height}]+ba`,
    `b[height<=${height}]`,
    'bv*+ba/b',
  ];
  if (englishDub) {
    branches.unshift(
      `bv*[height<=${height}][ext=mp4]+ba[language^=en][ext=m4a]`,
      `bv*[height<=${height}]+ba[language^=en]`,
    );
  }
  return branches.join('/');
}

/** MIME + extension we promise the client for this request. */
function targetFile(audioOnly) {
  return audioOnly
    ? { ext: 'mp3', mime: 'audio/mpeg' }
    : { ext: 'mp4', mime: 'video/mp4' };
}

/** Run yt-dlp to completion, returning its exit code and stderr tail. */
function runYtDlp(args, onChild) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('yt-dlp', args, { shell: false, windowsHide: true });
    } catch (error) {
      resolve({ error });
      return;
    }
    onChild?.(child);

    let stderr = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    child.stderr.on('data', (d) => { stderr = `${stderr}${d}`.slice(-4000); });
    child.on('error', (error) => finish({ error, stderr }));
    child.on('close', (code) => finish({ code, stderr }));
  });
}

async function removeTempDir(dir) {
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

/** Largest finished media file in the temp dir (sidecars excluded). */
async function findOutput(dir) {
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch {
    return null;
  }
  let best = null;
  for (const name of names) {
    const ext = path.extname(name).slice(1).toLowerCase();
    if (!EXT_MIME[ext]) continue;
    try {
      const stat = await fsp.stat(path.join(dir, name));
      if (!stat.isFile() || stat.size === 0) continue;
      if (!best || stat.size > best.size) best = { name, size: stat.size, ext };
    } catch {
      /* skip files that vanish mid-scan */
    }
  }
  return best;
}

export default async function handler(req, res) {
  const url = req.query?.url;
  const quality = req.query?.quality ?? '1080p';
  const audioOnly = req.query?.audioOnly === '1' || req.query?.audioOnly === 'true';
  const englishDub = req.query?.englishDub === '1' || req.query?.englishDub === 'true';

  if (!url || typeof url !== 'string' || !validSource(url)) {
    return res.status(400).json({ ok: false, error: 'Only YouTube and Udemy links are supported.' });
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'playlistvault-'));
  const outputTemplate = path.join(tmpDir, 'media.%(ext)s');
  const baseArgs = [
    '--no-playlist', '--ignore-config', '--no-warnings', '--no-colors',
    '--socket-timeout', '20', '--retries', '3',
    '--format', formatSelector(quality, audioOnly, englishDub),
    '--output', outputTemplate,
  ];
  if (englishDub) baseArgs.push('--extractor-args', 'youtube:lang=en');
  if (audioOnly) baseArgs.push('--extract-audio', '--audio-format', 'mp3', '--audio-quality', '0');
  else baseArgs.push('--merge-output-format', 'mp4');
  baseArgs.push(url);

  // YouTube's JS challenge runtime. The desktop app bundles Node; reuse the
  // Node running this function. Older yt-dlp builds reject both flags, so fall
  // back to the plain invocation below.
  const runtimeArgs = ['--js-runtimes', `node:${process.execPath}`, '--remote-components', 'ejs:github'];

  let child = null;
  let cancelled = false;
  // Only treat the response closing before it finished as a client abort —
  // `req` also emits 'close' when the request body is complete.
  res.on('close', () => {
    if (res.writableEnded) return;
    cancelled = true;
    if (child && !child.killed) {
      try { child.kill('SIGTERM'); } catch { /* already exited */ }
    }
  });

  let result = await runYtDlp([...baseArgs.slice(0, -1), ...runtimeArgs, url], (c) => { child = c; });
  if (cancelled) {
    await removeTempDir(tmpDir);
    return;
  }
  if (result.error?.code === 'ENOENT') {
    await removeTempDir(tmpDir);
    return res.status(503).json({ ok: false, error: 'Download engine unavailable on this host. Install the desktop app instead.' });
  }
  if (result.code !== 0 && /no such option.*(--js-runtimes|--remote-components)/i.test(result.stderr ?? '')) {
    result = await runYtDlp(baseArgs, (c) => { child = c; });
  }
  if (cancelled) {
    await removeTempDir(tmpDir);
    return;
  }
  if (result.error?.code === 'ENOENT') {
    await removeTempDir(tmpDir);
    return res.status(503).json({ ok: false, error: 'Download engine unavailable on this host. Install the desktop app instead.' });
  }
  if (result.code !== 0) {
    await removeTempDir(tmpDir);
    const detail = (result.stderr ?? '')
      .split('\n').map((line) => line.trim()).filter((line) => line.startsWith('ERROR:')).pop();
    return res.status(502).json({
      ok: false,
      error: detail?.replace(/^ERROR:\s*/, '') ||
        'Could not download that video (engine error). Try a lower quality or the desktop app.',
    });
  }

  const output = await findOutput(tmpDir);
  if (!output) {
    await removeTempDir(tmpDir);
    return res.status(502).json({ ok: false, error: 'The engine finished without producing a file. Try again or use the desktop app.' });
  }

  // Prefer the real container we produced over the requested one: a
  // progressive source can legitimately resolve to WebM/MKV even when MP4 was
  // requested, and the browser must not receive mismatched bytes.
  const target = targetFile(audioOnly);
  const ext = EXT_MIME[output.ext] ? output.ext : target.ext;
  const mime = EXT_MIME[ext] ?? target.mime;
  const filePath = path.join(tmpDir, output.name);
  const size = output.size;

  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Length', String(size));
  res.setHeader('Content-Disposition', `attachment; filename="playlistvault.${ext}"`);
  res.setHeader('Cache-Control', 'no-store');

  const stream = fs.createReadStream(filePath);
  const cleanup = () => { void removeTempDir(tmpDir); };
  stream.on('error', () => {
    if (!res.headersSent) {
      res.status(500).json({ ok: false, error: 'Could not read the downloaded file.' });
    } else {
      try { res.end(); } catch { /* noop */ }
    }
    cleanup();
  });
  res.on('finish', cleanup);
  res.on('close', () => {
    stream.destroy();
    cleanup();
  });
  stream.pipe(res);
}
