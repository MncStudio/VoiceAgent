import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadWakeAck } from '../server/wake-ack';
import { trimPcmEdges } from '../server/providers/pcm-edges';
import { Conversation, type AudioOutput } from '../server/engine';
import type { Providers } from '../server/providers/types';
import type { ServerEvent } from '../shared/protocol';

const active: Conversation[] = [];
afterEach(() => {
  active.forEach((c) => c.close());
  active.length = 0;
  vi.useRealTimers();
});
function harness(text: string, tts: Providers['tts'], recording = false) {
  vi.useFakeTimers();
  const events: ServerEvent[] = [],
    write = vi.fn(async () => {});
  const output: AudioOutput = { write, async drain() {}, clear() {} };
  const c = new Conversation(
    {
      demo: false,
      asr: {
        async open() {
          return { write() {}, finish() {}, close() {} };
        },
      },
      llm: {
        async *chat() {
          yield '好的';
        },
      },
      tts,
    },
    (e) => events.push(e),
    {
      wakeWord: '你好小能',
      wakeAck: [text],
      followupMs: 8000,
      listenMs: 15000,
      wakeAckDelayMs: 100,
      ...(recording
        ? { wakeAckRecording: loadWakeAck('devtools/shantou/wake_ack.wav', text) }
        : {}),
    },
    output,
  );
  active.push(c);
  return { c, events, write, output };
}
describe('固定唤醒应答与正常音量', () => {
  it('点击唤醒不等旁边人声安静，立即播放固定我在，聆听中重复点击仍回应', async () => {
    const { c, events, output } = harness('我在', { async *synth() { yield Buffer.alloc(960); } }, true);
    c.attachAudio(output);
    c.handle({ type: 'vad', speaking: true, target: false });
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(0);
    expect(events.filter(e => e.type === 'ack')).toHaveLength(1);
    c.handle({ type: 'vad', speaking: true, target: false });
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(0);
    expect(events.filter(e => e.type === 'ack')).toHaveLength(2);
  });

  it('已生成的我在跳过网络合成和预热，点击后立即整段送出', async () => {
    const synth = vi.fn(async function* () {
      throw Error('TTS unavailable');
      yield Buffer.alloc(0);
    });
    const { c, events, write, output } = harness('我在', { synth }, true);
    c.attachAudio(output);
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(130);
    expect(synth).not.toHaveBeenCalled();
    expect(events).toContainEqual({ type: 'ack', text: '我在' });
    expect(events.find((e) => e.type === 'metrics' && e.name === 'wakeAck')).toMatchObject({
      ms: 0,
    });
    expect(write).toHaveBeenCalledTimes(1);
    const recorded = loadWakeAck('devtools/shantou/wake_ack.wav', '我在')!.pcm;
    // 送出去的是削掉 220ms 前导静音的那版：正文不变、出声更快。
    expect((write.mock.calls[0] as unknown as [Buffer])[0]).toEqual(trimPcmEdges(recorded));
    expect((write.mock.calls[0] as unknown as [Buffer])[0].length).toBeLessThan(recorded.length);
  });
  it('冷启动合成超过旧的 1.5 秒限制仍然播放，不再悄悄跳过', async () => {
    const { c, events } = harness('冷启动应答校验', {
      async *synth() {
        await new Promise((r) => setTimeout(r, 2200));
        yield Buffer.alloc(960);
      },
    });
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(1800);
    expect(events.some((e) => e.type === 'ack')).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    expect(events).toContainEqual({ type: 'ack', text: '冷启动应答校验' });
    expect(events.some((e) => e.type === 'notice' && e.message.includes('暂不可用'))).toBe(false);
  });
  it('空合成结果不会永久缓存，下一次唤醒可重试并播放', async () => {
    let calls = 0;
    const { c, events } = harness('空应答重试校验', {
      async *synth() {
        if (++calls > 1) yield Buffer.alloc(960);
      },
    });
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(200);
    expect(events.some((e) => e.type === 'notice' && e.message.includes('暂不可用'))).toBe(true);
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toBe(2);
    expect(events).toContainEqual({ type: 'ack', text: '空应答重试校验' });
  });
  it('实际固定音频为 24kHz PCM，格式不符或全静音时拒绝加载', () => {
    const wav = readFileSync('devtools/shantou/wake_ack.wav');
    const loaded = loadWakeAck('devtools/shantou/wake_ack.wav', '我在')!;
    // 24kHz 16bit 单声道，加载后原样返回数据段。
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(loaded.pcm).toEqual(wav.subarray(44));
    expect(loadWakeAck('', '我在')).toBeUndefined();
    const dir = mkdtempSync(path.join(tmpdir(), 'wake-ack-'));
    try {
      const bad = Buffer.from(wav);
      bad.writeUInt32LE(16000, 24);
      const file = path.join(dir, 'bad.wav');
      writeFileSync(file, bad);
      expect(() => loadWakeAck(file, '我在')).toThrow();
      const silent = Buffer.from(wav);
      silent.fill(0, 44);
      writeFileSync(file, silent);
      expect(() => loadWakeAck(file, '我在')).toThrow('只有静音');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
