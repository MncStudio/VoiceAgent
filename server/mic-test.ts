import { randomUUID } from 'node:crypto';
import type { ASRProvider, ASRStream } from './providers/types.js';
import type { MicTestResult } from '../shared/mic-test.js';

/** 仅显式手动测试时保留音频；内存有上限、超时自动清理，不落盘。 */
export class MicrophoneTest {
  private current?: {
    id: string;
    startedAt: number;
    chunks: Buffer[];
    size: number;
    recognizing: boolean;
    abort: AbortController;
    timer: ReturnType<typeof setTimeout>;
  };
  constructor(private asr: ASRProvider) {}
  get active() {
    return !!this.current;
  }
  start() {
    if (this.current) throw new Error('已有录音对比正在进行');
    const id = randomUUID(),
      startedAt = Date.now();
    this.current = {
      id,
      startedAt,
      chunks: [],
      size: 0,
      recognizing: false,
      abort: new AbortController(),
      timer: setTimeout(() => this.cancel(), 20000),
    };
    return { id, startedAt };
  }
  ingest(pcm: Buffer) {
    const r = this.current;
    if (!r || r.recognizing) return;
    if (r.size + pcm.length > 16000 * 2 * 15) {
      this.cancel();
      return;
    }
    r.chunks.push(Buffer.from(pcm));
    r.size += pcm.length;
  }
  cancel() {
    if (this.current) {
      clearTimeout(this.current.timer);
      this.current.abort.abort();
    }
    this.current = undefined;
  }
  async finish(input: {
    id: string;
    raw: string;
    processed: string;
    startedAt: number;
    endedAt: number;
  }): Promise<MicTestResult> {
    const r = this.current;
    if (!r || r.id !== input.id || r.recognizing) throw new Error('录音测试已结束或编号不匹配');
    r.recognizing = true;
    clearTimeout(r.timer);
    r.timer = setTimeout(() => this.cancel(), 35000);
    const endedAt = Date.now(),
      server = Buffer.concat(r.chunks, r.size);
    r.chunks = [];
    r.size = 0;
    try {
      const samples = {
        raw: Buffer.from(input.raw, 'base64'),
        processed: Buffer.from(input.processed, 'base64'),
        server,
      };
      const streams = await Promise.all(
        (['raw', 'processed', 'server'] as const).map(async (kind) => {
          const pcm = samples[kind];
          if (pcm.length % 2 || pcm.length < 320 || pcm.length > 480000)
            throw new Error('录音长度无效');
          const result = await this.transcribe(pcm, r.abort.signal);
          return { kind, pcm: pcm.toString('base64'), durationMs: pcm.length / 32, ...result };
        }),
      );
      r.abort.signal.throwIfAborted();
      return {
        id: r.id,
        startedAt: r.startedAt,
        endedAt,
        browserStartedAt: input.startedAt,
        browserEndedAt: input.endedAt,
        sampleRate: 16000,
        streams,
      };
    } finally {
      if (this.current === r) this.cancel();
    }
  }
  private async transcribe(
    pcm: Buffer,
    signal: AbortSignal,
  ): Promise<{ text: string; error?: string }> {
    let stream: ASRStream | undefined;
    let text = '';
    let settled = false;
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let failure: string | undefined;
    const stop = () => {
      failure = '录音对比已取消或超时';
      finish();
    };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    try {
      const opening = this.asr.open(
        (r) => {
          text = r.text;
          if (r.final) finish();
        },
        (e) => {
          failure = e.message;
          finish();
        },
        signal,
      );
      opening
        .then((s) => {
          if (signal.aborted || settled) s.close();
        })
        .catch(() => {});
      stream = await Promise.race([opening, done.then(() => undefined)]);
      if (stream && !signal.aborted) {
        stream.write(pcm);
        stream.finish();
        if (stream.batch) {
          while (stream.pending && !signal.aborted && !failure)
            await new Promise((r) => setTimeout(r, 25));
        } else await done;
      }
      if (signal.aborted) failure = '录音对比已取消或超时';
      return { text, ...(failure ? { error: failure } : {}) };
    } catch (e) {
      return { text, error: e instanceof Error ? e.message : '识别失败' };
    } finally {
      settled = true;
      stream?.close();
      signal.removeEventListener('abort', stop);
    }
  }
}
