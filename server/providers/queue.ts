export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiter?: () => void;
  private ended = false;
  private error?: Error;
  push(value: T) {
    if (!this.ended) {
      this.items.push(value);
      this.waiter?.();
    }
  }
  end(error?: Error) {
    this.ended = true;
    this.error = error;
    this.waiter?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.items.length) {
        yield this.items.shift()!;
        continue;
      }
      if (this.ended) {
        if (this.error) throw this.error;
        return;
      }
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
      this.waiter = undefined;
    }
  }
}
/** 先进先出的计数信号量，用于限制并发合成的句子数且保证按句顺序获得名额。 */
export class Semaphore {
  private waiters: (() => void)[] = [];
  constructor(private free: number) {}
  async acquire() {
    if (this.free > 0) {
      this.free--;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }
  release() {
    const next = this.waiters.shift();
    if (next) next();
    else this.free++;
  }
}

/**
 * 整轮朗读共用开播缓冲，按音频长度跨段累计。
 * 现场句界空洞已在 TTS 侧削平，这里只需给首音留一点余量：默认攒 600ms 就开播，
 * 首包之后最多等 1200ms，避免像旧版那样为稳定而白等 0.8 秒才出声。
 */
export async function* prebufferSpeech<T extends { pcm?: Buffer }>(
  source: AsyncIterable<T>,
  signal: AbortSignal,
  enabled: () => boolean,
  amounts: { audioMs?: number; timeoutMs?: number } = {},
): AsyncGenerator<T> {
  /** 攒够这么多音频就开播（字节数 = 毫秒 × 48，24kHz / int16 / 单声道）。 */
  const targetBytes = Math.max(0, Math.round((amounts.audioMs ?? 600) * 48));
  const waitMs = Math.max(0, Math.round(amounts.timeoutMs ?? 1200));
  const iterator = source[Symbol.asyncIterator]();
  const pending: T[] = [];
  let next = iterator.next();
  void next.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  let release!: () => void;
  const timeout = new Promise<'release'>((resolve) => {
    release = () => resolve('release');
  });
  let buffering: boolean | undefined;
  let bytes = 0;
  let removeAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error('播放已取消'));
    signal.addEventListener('abort', abort, { once: true });
    removeAbort = () => signal.removeEventListener('abort', abort);
  });
  try {
    signal.throwIfAborted();
    for (;;) {
      const result = await Promise.race([next, aborted, ...(timer ? [timeout] : [])]);
      signal.throwIfAborted();
      if (result === 'release') {
        clearTimeout(timer);
        timer = undefined;
        buffering = false;
        for (const item of pending) yield item;
        pending.length = 0;
        continue;
      }
      if (result.done) {
        for (const item of pending) yield item;
        return;
      }
      next = iterator.next();
      void next.catch(() => {});
      const item = result.value;
      buffering ??= enabled();
      if (!buffering) {
        yield item;
        continue;
      }
      pending.push(item);
      bytes += item.pcm?.length ?? 0;
      if (bytes && !timer && waitMs) timer = setTimeout(release, waitMs);
      if (bytes >= targetBytes) {
        clearTimeout(timer);
        timer = undefined;
        buffering = false;
        for (const buffered of pending) yield buffered;
        pending.length = 0;
      }
    }
  } finally {
    clearTimeout(timer);
    removeAbort();
    void iterator.return?.().catch(() => {});
  }
}
