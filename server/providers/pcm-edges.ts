/**
 * 现场 TTS 每段输出自带 200–380ms 的首尾静音（qwen-tts / CosyVoice 模型固有），
 * 逐段拼接后句界就成了 400–700ms 的数字空洞，麒麟现场听成“卡顿”。
 * 这里在流式转发的路上把每段首尾的静音削到固定的短留白：
 * 不二次合成、不改变音色，有声才发，因此不增加首包延迟；
 * 只保留 30ms 起音留白和 60ms 收尾留白，再补 5ms 淡入淡出避免硬切爆音。
 */
export interface PcmEdgeTrimOptions {
  /** 采样率，默认 24000（本项目 TTS 约定 24kHz / int16 LE / 单声道）。 */
  sampleRate?: number;
  /** 段首保留的自然起音留白（ms）。 */
  leadMs?: number;
  /** 段尾保留的自然收尾留白（ms）。 */
  tailMs?: number;
  /** 判为有声的 RMS 阈值（dBFS）。 */
  thresholdDb?: number;
  /** 淡入淡出时长（ms）。 */
  fadeMs?: number;
}

/** 判定有声用的分析窗。 */
const WINDOW_MS = 5;
/** 句内长停顿时最多累积的静音，超过就先放出，避免异常段把内存撑大。 */
const MAX_PAUSE_MS = 1500;
/** 整段都没声时原样放回的兜底上限，防止服务端拿到零字节而报错。 */
const FALLBACK_MS = 3000;

const even = (n: number) => Math.max(0, Math.round(n / 2) * 2);

/** 单声道 int16 小端 PCM 的均方根，单位与采样值一致。 */
function rms(pcm: Buffer, start: number, length: number) {
  let sum = 0;
  for (let i = start; i < start + length; i += 2) {
    const sample = pcm.readInt16LE(i);
    sum += sample * sample;
  }
  return Math.sqrt(sum / Math.max(1, length / 2));
}

/** 前 length 字节线性淡入，返回新缓冲（不修改入参）。 */
function fadeIn(pcm: Buffer, length: number) {
  const end = Math.min(even(length), pcm.length);
  if (!end) return pcm;
  const out = Buffer.from(pcm);
  for (let i = 0; i < end; i += 2) {
    const gain = (i + 2) / end;
    out.writeInt16LE(Math.round(pcm.readInt16LE(i) * gain), i);
  }
  return out;
}

/** 后 length 字节线性淡出，返回新缓冲（不修改入参）。 */
function fadeOut(pcm: Buffer, length: number) {
  const size = Math.min(even(length), pcm.length);
  if (!size) return pcm;
  const out = Buffer.from(pcm);
  const start = pcm.length - size;
  for (let i = start; i < pcm.length; i += 2) {
    const gain = Math.max(0, (pcm.length - i - 2) / size);
    out.writeInt16LE(Math.round(pcm.readInt16LE(i) * gain), i);
  }
  return out;
}

/**
 * 流式削掉一段 PCM 的首尾静音。用法：push 收到的每块数据，拿返回值去发送；结束时调用 end。
 * 段内（句子中间）的停顿原样保留，只处理首尾——那才是句界出现空洞的地方。
 */
export class PcmEdgeTrimmer {
  private readonly windowBytes: number;
  private readonly leadBytes: number;
  private readonly tailBytes: number;
  private readonly fadeBytes: number;
  private readonly maxPauseBytes: number;
  private readonly fallbackLimit: number;
  private readonly threshold: number;
  /** 不足一个分析窗的尾巴。 */
  private rest = Buffer.alloc(0);
  /** 还没起音时保留的起音留白。 */
  private lead = Buffer.alloc(0);
  /** 起音后累积的静音，等到后面有声（句内停顿）或整段结束（段尾）再决定去留。 */
  private pause = Buffer.alloc(0);
  /** 整段都没声时的兜底音频。 */
  private fallback: Buffer[] = [];
  private fallbackBytes = 0;
  private started = false;

  constructor(opts: PcmEdgeTrimOptions = {}) {
    const rate = Math.max(8000, Math.round(opts.sampleRate ?? 24000));
    const bytesPerMs = (rate * 2) / 1000;
    this.windowBytes = Math.max(2, even(bytesPerMs * WINDOW_MS));
    this.leadBytes = even(bytesPerMs * (opts.leadMs ?? 30));
    this.tailBytes = even(bytesPerMs * (opts.tailMs ?? 60));
    this.fadeBytes = even(bytesPerMs * (opts.fadeMs ?? 5));
    this.maxPauseBytes = even(bytesPerMs * MAX_PAUSE_MS);
    this.fallbackLimit = even(bytesPerMs * FALLBACK_MS);
    this.threshold = 32768 * Math.pow(10, (opts.thresholdDb ?? -42) / 20);
  }

  push(chunk: Buffer): Buffer[] {
    if (!chunk.length) return [];
    const out: Buffer[] = [];
    let buffer = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    // 只吃完整的分析窗，剩下的留到下一块（避免把块边界当成静音边界）。
    const usable = buffer.length - (buffer.length % this.windowBytes);
    for (let offset = 0; offset < usable; offset += this.windowBytes) {
      this.window(buffer.subarray(offset, offset + this.windowBytes), out);
    }
    this.rest = Buffer.from(buffer.subarray(usable));
    return out.filter((item) => item.length);
  }

  end(): Buffer[] {
    const out: Buffer[] = [];
    if (this.rest.length) this.window(this.rest, out);
    this.rest = Buffer.alloc(0);
    if (!this.started) {
      // 整段都没有过有声样本：原样放回，宁可多留静音也不让服务端以为合成失败。
      const kept = Buffer.concat(this.fallback);
      if (kept.length) out.push(kept);
    } else if (this.pause.length) {
      // 段尾只留收尾留白，其余静音丢掉；最后再淡出，避免硬切。
      out.push(fadeOut(this.pause.subarray(0, Math.min(this.pause.length, this.tailBytes)), this.fadeBytes));
    }
    this.pause = Buffer.alloc(0);
    this.fallback = [];
    return out.filter((item) => item.length);
  }

  private window(window: Buffer, out: Buffer[]) {
    const voiced = rms(window, 0, window.length) >= this.threshold;
    if (!this.started) {
      if (!voiced) {
        this.keepFallback(window);
        this.lead = Buffer.concat([this.lead, window]);
        if (this.lead.length > this.leadBytes) this.lead = this.lead.subarray(this.lead.length - this.leadBytes);
        return;
      }
      this.started = true;
      // 起音：只带上紧邻的短留白，然后淡入。
      const head = Buffer.concat([this.lead, window]);
      this.lead = Buffer.alloc(0);
      out.push(fadeIn(head, this.fadeBytes));
      return;
    }
    if (voiced) {
      if (this.pause.length) {
        out.push(this.pause);
        this.pause = Buffer.alloc(0);
      }
      out.push(window);
      return;
    }
    if (!this.pause.length) this.pause = Buffer.from(window);
    else this.pause = Buffer.concat([this.pause, window]);
    // 句内长停顿超过上限时先把多余的部分放出去，保住内存和正常的停顿长度。
    if (this.pause.length > this.maxPauseBytes) {
      out.push(this.pause.subarray(0, this.pause.length - this.maxPauseBytes));
      this.pause = Buffer.from(this.pause.subarray(this.pause.length - this.maxPauseBytes));
    }
  }

  private keepFallback(window: Buffer) {
    if (this.fallbackLimit <= 0) return;
    this.fallback.push(Buffer.from(window));
    this.fallbackBytes += window.length;
    while (this.fallbackBytes > this.fallbackLimit && this.fallback.length > 1) {
      this.fallbackBytes -= this.fallback.shift()!.length;
    }
  }
}

/** 一次性削掉整块 PCM 的首尾静音；削完没声就原样返回。 */
export function trimPcmEdges(pcm: Buffer, opts: PcmEdgeTrimOptions = {}) {
  if (!pcm.length) return pcm;
  const trimmer = new PcmEdgeTrimmer(opts);
  const out = Buffer.concat([...trimmer.push(pcm), ...trimmer.end()]);
  return out.length ? out : pcm;
}

/** 把 TTS 的流式输出接上首尾静音裁剪。 */
export async function* trimPcmStream(
  source: AsyncIterable<Buffer>,
  opts: PcmEdgeTrimOptions = {},
): AsyncGenerator<Buffer> {
  const trimmer = new PcmEdgeTrimmer(opts);
  for await (const chunk of source) {
    for (const out of trimmer.push(chunk)) yield out;
  }
  for (const out of trimmer.end()) yield out;
}
