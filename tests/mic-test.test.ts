import { afterEach, describe, expect, it, vi } from 'vitest';
import { MicrophoneTest } from '../server/mic-test';
import type { ASRProvider } from '../server/providers/types';
import { pcmBase64, wavUrl } from '../web/src/recording';
const active: MicrophoneTest[] = [];
afterEach(() => {
  active.forEach((t) => t.cancel());
  active.length = 0;
  vi.useRealTimers();
});
function setup() {
  const writes: Buffer[] = [];
  const asr: ASRProvider = {
    async open(result) {
      let pcm = Buffer.alloc(0);
      return {
        batch: true,
        write(b) {
          pcm = Buffer.concat([pcm, b]);
        },
        finish() {
          writes.push(pcm);
          result({ text: '十加十等于多少', final: true });
        },
        close() {},
      };
    },
  };
  const t = new MicrophoneTest(asr);
  active.push(t);
  return { t, writes };
}
describe('三路录音对比', () => {
  it('同一编号关联原始、降噪及实际收到的服务器 PCM，三路独立识别', async () => {
    const { t, writes } = setup();
    const start = t.start();
    const server = Buffer.alloc(32000, 7);
    t.ingest(server);
    server.fill(0);
    const result = await t.finish({
      id: start.id,
      raw: Buffer.alloc(32000, 1).toString('base64'),
      processed: Buffer.alloc(32000, 2).toString('base64'),
      startedAt: 100,
      endedAt: 1100,
    });
    expect(result.id).toBe(start.id);
    expect(result.streams.map((s) => s.kind)).toEqual(['raw', 'processed', 'server']);
    expect(writes.map((p) => p[0])).toEqual([1, 2, 7]);
    expect(result.streams.every((s) => s.text === '十加十等于多少' && s.durationMs === 1000)).toBe(
      true,
    );
    expect(t.active).toBe(false);
  });
  it('错误编号不结束当前测试，取消后不能取回上次录音', async () => {
    const { t } = setup();
    const r = t.start();
    t.ingest(Buffer.alloc(32000));
    await expect(
      t.finish({ id: 'wrong', raw: 'AAAA', processed: 'AAAA', startedAt: 1, endedAt: 2 }),
    ).rejects.toThrow('编号');
    expect(t.active).toBe(true);
    t.cancel();
    await expect(
      t.finish({ id: r.id, raw: 'AAAA', processed: 'AAAA', startedAt: 1, endedAt: 2 }),
    ).rejects.toThrow();
  });
  it('无操作超时及音频超过上限均清空内存测试', async () => {
    vi.useFakeTimers();
    const { t } = setup();
    t.start();
    await vi.advanceTimersByTimeAsync(20001);
    expect(t.active).toBe(false);
    t.start();
    t.ingest(Buffer.alloc(480002));
    expect(t.active).toBe(false);
  });
  it('WAV 下载保留 16kHz 单声道 PCM 及负数幅度，不做文本修正或增益', () => {
    const pcm = pcmBase64([new Float32Array([-1, 0, 0.5, 1])]);
    const wav = Buffer.from(wavUrl(pcm).split(',')[1], 'base64');
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readInt16LE(44)).toBe(-32768);
    expect(wav.subarray(44).equals(Buffer.from(pcm, 'base64'))).toBe(true);
  });
});

it('取消录音对比时，迟到的 ASR 建连也会关闭，不留下识别流', async () => {
  const resolves: ((s: import('../server/providers/types').ASRStream) => void)[] = [];
  const close = vi.fn();
  const t = new MicrophoneTest({ open: () => new Promise((resolve) => resolves.push(resolve)) });
  active.push(t);
  const r = t.start();
  t.ingest(Buffer.alloc(32000));
  const pending = t.finish({
    id: r.id,
    raw: Buffer.alloc(32000).toString('base64'),
    processed: Buffer.alloc(32000).toString('base64'),
    startedAt: 1,
    endedAt: 1001,
  });
  t.cancel();
  await expect(pending).rejects.toThrow();
  resolves.forEach((resolve) => resolve({ write() {}, finish() {}, close }));
  await Promise.resolve();
  await Promise.resolve();
  expect(close).toHaveBeenCalledTimes(3);
});
