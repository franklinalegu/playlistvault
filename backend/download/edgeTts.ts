/**
 * Minimal Microsoft Edge Read-Aloud TTS client over WebSocket.
 *
 * Speaks to the same endpoint the Edge browser's read-aloud feature uses:
 * a `speech.config` handshake, then one SSML request per utterance, with
 * audio frames (`Path:audio`) streamed back until `turn.end`. Access is
 * gated by the `Sec-MS-GEC` token — a SHA-256 checksum (v2 adds a CS64
 * checksum of the digest over Edge's copyright line). The token algorithm
 * is implemented following the MIT-licensed `msedge-tts` project, which
 * based it on the rany2/edge-tts analysis; it is reproduced here so the
 * app carries a single small `ws` dependency instead of a wrapper package
 * whose install scripts would break CI (`npm ci` runs dependency
 * preinstall scripts, and that package's refuses npm).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const WSS_URL = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1';
const SEC_MS_GEC_VERSION = '2-143.0.3650.96';
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const AUDIO_DELIM = 'Path:audio\r\n';
const EDGE_COPYRIGHT = 'Copyright (C) Microsoft Corporation. All rights reserved.';

export function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** `en-US-GuyNeural` -> `en-US` (the SSML xml:lang). */
export function voiceLocale(voice: string): string {
  const match = /\b[a-z]{2,}-[A-Z]{2}\b/.exec(voice);
  return match ? match[0] : 'en-US';
}

function swapHalves(value: number): number {
  return ((value << 16) | (value >>> 16)) >>> 0;
}

const SWAP_FIRST = { word: 0xef0569fb, sum: 0x76f50f34, product: 0xc3efea97 };
const SWAP_SECOND = { word: 0xc31713db, sum: 0x1881ce3c, product: 0x35bd1ec9 };
const MIX_FIRST = [0xcf98b111, 0x87085b9f, 0x12ceb96d, 0x257e1d83];
const MIX_SECOND = [0xa27416f5, 0xd38396ff, 0x7c932b89, 0xbfa49f69];

function swapTerm(word: number, key: number, m: typeof SWAP_FIRST): number {
  const sum = Math.imul(word, key) + Math.imul(swapHalves(word), m.word);
  const product = Math.imul(swapHalves(sum), m.sum) >>> 0;
  return (Math.imul(swapHalves(product), m.product) + product) >>> 0;
}

function swapAndMultiply(value: number, multipliers: number[]): number {
  for (const multiplier of multipliers) value = Math.imul(swapHalves(value), multiplier) >>> 0;
  return value;
}

function cs64(message: Uint8Array, digest: Uint8Array): Uint8Array {
  const digestView = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const firstKey = (digestView.getUint32(0, true) | 1) >>> 0;
  const secondKey = (digestView.getUint32(4, true) | 1) >>> 0;
  const padded = new Uint8Array(Math.ceil(message.length / 8) * 8);
  padded.set(message);
  const words = new DataView(padded.buffer);
  let swapSum = 0;
  let lastSwap = 0;
  let mix = 0;
  let mixSum = 0;
  for (let offset = 0; offset < padded.length; offset += 8) {
    const firstWord = words.getUint32(offset, true);
    const secondWord = words.getUint32(offset + 4, true);
    const firstSwap = swapTerm(firstWord, firstKey, SWAP_FIRST);
    lastSwap = swapTerm(secondWord, secondKey, SWAP_SECOND);
    swapSum = (swapSum + firstSwap + lastSwap) >>> 0;
    mix = swapAndMultiply(Math.imul(mix + firstWord, firstKey), MIX_FIRST);
    mixSum = (mixSum + mix) >>> 0;
    mix = swapAndMultiply(Math.imul(mix + secondWord, secondKey), MIX_SECOND);
    mixSum = (mixSum + mix) >>> 0;
  }
  const checksum = new Uint8Array(8);
  const view = new DataView(checksum.buffer);
  view.setUint32(0, lastSwap ^ mix, true);
  view.setUint32(4, swapSum ^ mixSum, true);
  return checksum;
}

function toUpperHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

/** Sec-MS-GEC v2 token for a `<windowsTicks><trustedClientToken>` input. */
export async function hashSecMsGecV2(ticksAndToken: string): Promise<string> {
  const message = new TextEncoder().encode(EDGE_COPYRIGHT + ticksAndToken);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', message));
  return `${toUpperHex(cs64(message, digest))}-${toUpperHex(digest)}`;
}

interface PendingRequest {
  chunks: Buffer[];
  resolve: (audio: Buffer) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class EdgeTtsClient {
  private ws: WebSocket | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private connectPromise: Promise<void> | null = null;
  private clockOffsetMs = 0;

  private async generateSecMsGec(): Promise<string> {
    const ticks = Math.floor((Date.now() + this.clockOffsetMs) / 1000) + 11_644_473_600;
    const rounded = ticks - (ticks % 300);
    return hashSecMsGecV2(`${rounded * 10_000_000}${TRUSTED_CLIENT_TOKEN}`);
  }

  /** Open (once) and configure the shared socket. Retries once on a 403
   *  clock-skew rejection by adopting the server's Date header. */
  async connect(): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN) return;
    this.connectPromise ??= this.doConnect(false).finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async doConnect(retried: boolean): Promise<void> {
    const secMsGec = await this.generateSecMsGec();
    const url = `${WSS_URL}?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`
      + `&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`
      + `&ConnectionId=${randomUUID()}`;
    const ws = new WebSocket(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
        Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold'
      }
    });
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ws.terminate();
        reject(new Error('Edge TTS connection timed out.'));
      }, 15_000);
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };

      ws.once('unexpected-response', (req, res) => {
        const status = res.statusCode ?? 0;
        const serverDate = typeof res.headers.date === 'string' ? res.headers.date : undefined;
        req.destroy();
        res.destroy();
        const error = new Error(`Edge TTS handshake rejected (HTTP ${status}).`) as Error & { statusCode?: number; serverDate?: string };
        error.statusCode = status;
        error.serverDate = serverDate;
        fail(error);
      });
      ws.once('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
      ws.on('open', () => {
        const config = 'Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n'
          + JSON.stringify({
            context: {
              synthesis: {
                audio: {
                  metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
                  outputFormat: OUTPUT_FORMAT
                }
              }
            }
          });
        ws.send(config, (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        });
      });
    }).catch((error: unknown) => {
      const e = error as { statusCode?: number; serverDate?: string };
      const serverTime = e.serverDate ? Date.parse(e.serverDate) : NaN;
      if (!retried && e.statusCode === 403 && Number.isFinite(serverTime)) {
        this.clockOffsetMs = serverTime - Date.now();
        return this.doConnect(true);
      }
      throw error;
    });

    ws.on('message', (data: Buffer) => this.onMessage(data));
    ws.on('error', (err) => this.rejectAll(err instanceof Error ? err : new Error(String(err))));
    ws.on('close', () => {
      this.rejectAll(new Error('Edge TTS connection closed.'));
      if (this.ws === ws) this.ws = null;
    });
  }

  private onMessage(data: Buffer): void {
    const head = data.subarray(0, Math.min(data.length, 1024)).toString('latin1');
    const match = /X-RequestId:([0-9a-f]+)/i.exec(head);
    if (!match) return;
    const pending = this.pending.get(match[1]);
    if (!pending) return;
    if (head.includes('Path:turn.end')) {
      this.pending.delete(match[1]);
      clearTimeout(pending.timer);
      pending.resolve(Buffer.concat(pending.chunks));
      return;
    }
    const audioAt = data.indexOf(AUDIO_DELIM);
    if (audioAt !== -1) {
      pending.chunks.push(data.subarray(audioAt + AUDIO_DELIM.length));
    }
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  /** Synthesize one utterance. Concurrent calls share the socket and are
   *  demultiplexed by request id. */
  async synthesize(text: string, voice: string, timeoutMs = 30_000): Promise<Buffer> {
    await this.connect();
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error('Edge TTS WebSocket is not open.');

    const requestId = randomBytes(16).toString('hex');
    const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" `
      + `xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${voiceLocale(voice)}">`
      + `<voice name="${voice}"><prosody rate="+0%" pitch="+0Hz" volume="+0%">`
      + `${escapeXmlText(text)}</prosody></voice></speak>`;
    const message = `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n${ssml}`;

    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('Edge TTS synthesis timed out.'));
      }, timeoutMs);
      this.pending.set(requestId, { chunks: [], resolve, reject, timer });
      ws.send(message, (err) => {
        if (!err) return;
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  close(): void {
    this.rejectAll(new Error('Edge TTS client closed.'));
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.terminate(); } catch { /* already gone */ }
    }
  }
}
