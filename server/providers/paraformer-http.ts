import '../net.js';
import type { ASRProvider, ASRStream, Transcript } from './types.js';

let activePreviews = 0;

/** 将当前端侧 VAD 分段的 16kHz PCM 送入现场 Paraformer HTTP /transcribe。 */
export class ParaformerHTTP implements ASRProvider {
  constructor(
    private url: string,
    private livePreview = false,
  ) {}

  private async transcribe(pcm: Buffer, signal: AbortSignal) {
    const form = new FormData();
    form.set('file', new Blob([wav(pcm)], { type: 'audio/wav' }), 'speech.wav');
    const response = await fetch(this.url, { method: 'POST', body: form, signal });
    if (!response.ok) throw new Error(`Paraformer HTTP 识别失败（HTTP ${response.status}）。`);
    const result = await response.json();
    if (typeof result.text !== 'string')
      throw new Error('Paraformer HTTP 返回格式异常，缺少 text。');
    return result.text.trim();
  }

  async open(
    onResult: (value: Transcript) => void,
    onError: (error: Error) => void,
    signal: AbortSignal,
  ): Promise<ASRStream> {
    signal.throwIfAborted();
    const abort = new AbortController();
    let chunks: Buffer[] = [];
    let size = 0,
      requests = 0,
      closed = false;
    let queue = Promise.resolve();
    let preview: AbortController | undefined;
    let previewSize = 0;
    const close = () => {
      closed = true;
      chunks = [];
      size = 0;
      abort.abort();
      signal.removeEventListener('abort', close);
    };
    signal.addEventListener('abort', close, { once: true });
    const stream: ASRStream = {
      batch: true,
      get pending() {
        return requests > 0;
      },
      write(pcm) {
        if (closed || !pcm.length) return;
        size += pcm.length;
        if (size > 16000 * 2 * 30) {
          close();
          onError(new Error('单段语音超过 30 秒，请分段提问。'));
          return;
        }
        chunks.push(Buffer.from(pcm));
      },
      finish: (utteranceId) => {
        if (closed || !size) return;
        preview?.abort();
        previewSize = 0;
        const pcm = Buffer.concat(chunks, size);
        chunks = [];
        size = 0;
        requests++;
        queue = queue
          .then(async () => {
            if (closed) return;
            const text = await this.transcribe(
              pcm,
              AbortSignal.any([abort.signal, AbortSignal.timeout(30000)]),
            );
            if (!closed && text)
              onResult({
                text,
                final: true,
                ...(utteranceId ? { utteranceId } : {}),
              });
          })
          .catch((error: unknown) => {
            if (!closed) {
              close();
              onError(error instanceof Error ? error : new Error('Paraformer HTTP 识别失败。'));
            }
          })
          .finally(() => {
            requests--;
          });
      },
      close,
    };
    if (this.livePreview) {
      stream.preview = (onText) => {
        // 每累积约 0.8 秒音频才尝试一次，长句降低请求频率。
        const intervalBytes = Math.max(25600, Math.floor(size / 6));
        if (closed || requests || preview || activePreviews >= 3 || size - previewSize < intervalBytes) return;
        const controller = new AbortController();
        preview = controller;
        activePreviews++;
        previewSize = size;
        const signal = AbortSignal.any([abort.signal, controller.signal, AbortSignal.timeout(3000)]);
        void this.transcribe(Buffer.concat(chunks, size), signal)
          .then((text) => {
            if (!signal.aborted && text) onText(text);
          })
          .catch(() => {
            // 预览失败时保留当前字幕，句末照常识别。
          })
          .finally(() => {
            activePreviews--;
            if (preview === controller) preview = undefined;
          });
      };
    }
    return stream;
  }
}

function wav(pcm: Buffer) {
  const size = pcm.length & ~1;
  const out = Buffer.alloc(44 + size);
  out.write('RIFF', 0);
  out.writeUInt32LE(36 + size, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(16000, 24);
  out.writeUInt32LE(32000, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(size, 40);
  pcm.copy(out, 44, 0, size);
  return out;
}
