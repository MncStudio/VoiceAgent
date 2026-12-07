import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../server/engine';
import type { Providers, Transcript } from '../server/providers/types';
import type { ServerEvent } from '../shared/protocol';

const active: Conversation[] = [];
afterEach(() => {
  active.forEach((c) => c.close());
  active.length = 0;
  vi.useRealTimers();
});
function setup(answer = '六加六等于十二。') {
  vi.useFakeTimers();
  const events: ServerEvent[] = [];
  const asked: string[] = [];
  const streams: {
    result: (r: Transcript) => void;
    write: ReturnType<typeof vi.fn>;
    closed: boolean;
  }[] = [];
  const p: Providers = {
    demo: false,
    asr: {
      async open(result) {
        const s = { result, write: vi.fn(), closed: false };
        streams.push(s);
        return {
          write: s.write,
          finish() {},
          close() {
            s.closed = true;
          },
        };
      },
    },
    llm: {
      async *chat(m) {
        asked.push(m.at(-1)!.content);
        yield answer;
      },
    },
    tts: {
      async *synth() {
        yield Buffer.alloc(2400);
      },
    },
  };
  const audio = { write: vi.fn(async () => {}), drain: vi.fn(async () => {}), clear: vi.fn() };
  const c = new Conversation(
    p,
    (e) => events.push(e),
    {
      wakeWord: '你好小能',
      wakeAck: ['我在'],
      wakeRequired: true,
      followupMs: 8000,
      listenMs: 15000,
      missLog: true,
      asrWakeFallback: true,
      playbackInputGuard: true,
      playbackInputTailMs: 1000,
    },
    audio,
  );
  active.push(c);
  return { c, events, streams, asked, audio, p };
}
async function holdAnswer(answer?: string) {
  const h = setup(answer);
  let drain!: () => void;
  h.audio.drain.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        drain = resolve;
      }),
  );
  h.c.handle({ type: 'text', text: '原问题' });
  await vi.advanceTimersByTimeAsync(10);
  expect(h.c.state).toBe('SPEAKING');
  return { ...h, drain };
}
describe('独立扩音器的播报收音隔离', () => {
  it('我在播报期间隔离收音，播完立即接收问题首音', async () => {
    const { c, events, streams, asked, audio } = setup();
    let drain!: () => void;
    audio.drain.mockImplementationOnce(() => new Promise<void>((resolve) => { drain = resolve; }));
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(350);
    expect(events).toContainEqual({ type: 'input-gate', active: true });
    expect(streams[0].closed).toBe(true);
    const count = streams[0].write.mock.calls.length;
    c.ingest(Buffer.alloc(6400, 5));
    c.handle({ type: 'vad', speaking: true, target: true });
    c.handle({ type: 'wake', source: 'kws' });
    streams[0].result({ text: '我装', final: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(streams).toHaveLength(1);
    expect(streams[0].write).toHaveBeenCalledTimes(count);
    expect(c.ring.snapshot()).toHaveLength(0);
    expect(asked).toEqual([]);
    drain();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toContainEqual({ type: 'input-gate', active: false });
    expect(streams).toHaveLength(2);
    expect(streams[1].write.mock.calls[0][0]).toHaveLength(0);
    streams[0].result({ text: '我家', final: true });
    const firstAudio = Buffer.alloc(6400, 3);
    c.ingest(firstAudio);
    expect(streams[1].write).toHaveBeenLastCalledWith(firstAudio);
    await vi.advanceTimersByTimeAsync(8000);
    expect(c.state).toBe('LISTENING');
    streams[1].result({ text: '六加六等于多少', final: true });
    await vi.advanceTimersByTimeAsync(300);
    expect(asked).toEqual(['六加六等于多少']);
  });
  it('保留唤醒时已说出的半句问题，恢复后能继续同一句', async () => {
    const { c, streams, asked } = setup();
    c.handle({ type: 'wake', source: 'kws' });
    await vi.advanceTimersByTimeAsync(10);
    streams[0].result({ text: '你好小能，帮我查询', final: true });
    await vi.advanceTimersByTimeAsync(350);
    expect(streams).toHaveLength(2);
    expect(asked).toEqual([]);
    c.handle({ type: 'vad', speaking: true, target: false });
    streams[1].result({ text: '陕投集团的业务', final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    await vi.advanceTimersByTimeAsync(300);
    expect(asked).toEqual(['帮我查询陕投集团的业务']);
  });
  it('回答整段和尾音都不旁听、不响应 KWS/暂停候选，按钮仍能立即停止', async () => {
    const { c, events, streams, audio } = setup();
    let drain!: () => void;
    audio.drain.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          drain = resolve;
        }),
    );
    c.handle({ type: 'text', text: '六加六等于多少' });
    await vi.advanceTimersByTimeAsync(10);
    expect(c.state).toBe('SPEAKING');
    c.ingest(Buffer.alloc(6400));
    c.handle({ type: 'vad', speaking: true, target: true });
    c.handle({ type: 'keyword', keyword: '暂停' });
    c.handle({ type: 'wake', source: 'kws' });
    await vi.advanceTimersByTimeAsync(10);
    expect(streams).toHaveLength(0);
    expect(events.some((e) => e.type === 'interrupted')).toBe(false);
    c.handle({ type: 'interrupt', reason: 'stop' });
    expect(c.state).toBe('IDLE');
    expect(audio.clear).toHaveBeenCalled();
    expect(events.some((e) => e.type === 'interrupted')).toBe(true);
    drain();
    await vi.advanceTimersByTimeAsync(1100);
    expect(events.filter(e => e.type === 'input-gate').at(-1)).toMatchObject({ active: false });
    c.handle({ type: 'vad', speaking: true, target: false });
    await vi.advanceTimersByTimeAsync(10);
    expect(streams).toHaveLength(1);
  });
  it('播放失败也解除隔离并回待命，避免永久收不到声音', async () => {
    const { c, events, audio } = setup();
    audio.write.mockRejectedValueOnce(new Error('speaker disconnected'));
    c.handle({ type: 'text', text: '六加六等于多少' });
    await vi.advanceTimersByTimeAsync(1200);
    expect(events).toContainEqual({ type: 'input-gate', active: false });
    expect(c.state).toBe('IDLE');
    expect(events.some((e) => e.type === 'error')).toBe(true);
  });
  it('隔离中只将候选短音频送去复核，完整唤醒通过才打断，并接收新问题', async () => {
    const { c, events, streams, asked, drain } = await holdAnswer();
    const pcm = Buffer.alloc(96000, 7);
    c.handle({ type: 'wake-audio', pcm: pcm.toString('base64') });
    c.handle({ type: 'wake-audio', pcm: pcm.toString('base64') });
    await vi.advanceTimersByTimeAsync(10);
    expect(streams).toHaveLength(1);
    expect(streams[0].write.mock.calls[0][0]).toEqual(pcm);
    expect(events.some((e) => e.type === 'interrupted')).toBe(false);
    expect(events).toContainEqual({ type: 'duck', active: true });
    streams[0].result({ text: '你好小能', final: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(c.state).toBe('LISTENING');
    expect(events.some((e) => e.type === 'interrupted')).toBe(true);
    expect(asked).toEqual(['原问题']);
    drain();
    await vi.advanceTimersByTimeAsync(1500);
    expect(streams).toHaveLength(2);
    streams[1].result({ text: '三加三等于多少', final: true });
    await vi.advanceTimersByTimeAsync(300);
    expect(asked).toEqual(['原问题', '三加三等于多少']);
    expect(c.history.some((m) => m.content === '原问题')).toBe(false);
  });
  it.each(['旁边有人在聊天', '六加六等于十二', '你好'])(
    '隔离中的误候选“%s”不打断，音量恢复',
    async (text) => {
      const { c, events, streams, drain } = await holdAnswer();
      c.handle({ type: 'wake-audio', pcm: Buffer.alloc(6400).toString('base64') });
      await vi.advanceTimersByTimeAsync(10);
      streams[0].result({ text, final: true });
      await vi.advanceTimersByTimeAsync(10);
      expect(c.state).toBe('SPEAKING');
      expect(events.some((e) => e.type === 'interrupted')).toBe(false);
      expect(events.at(-1)).toEqual({ type: 'duck', active: false });
      expect(streams[0].closed).toBe(true);
      drain();
    },
  );
  it('回答自身含唤醒词时，原音回录不能唤醒自己', async () => {
    const { c, events, streams, drain } = await holdAnswer('说你好小能可以唤醒我。');
    c.handle({ type: 'wake-audio', pcm: Buffer.alloc(6400).toString('base64') });
    await vi.advanceTimersByTimeAsync(10);
    streams[0].result({ text: '你好小能', final: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(c.state).toBe('SPEAKING');
    expect(events.some((e) => e.type === 'interrupted')).toBe(false);
    drain();
  });
  it('KWS 已命中时，混有回答回录且前缀错一个音节仍能确认唤醒', async () => {
    const { c, events, streams, drain } = await holdAnswer('让我先查看可用的知识库。');
    c.handle({ type: 'wake-audio', pcm: Buffer.alloc(6400).toString('base64') });
    await vi.advanceTimersByTimeAsync(10);
    streams[0].result({ text: '让我先查看可用的笔好小能', final: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(c.state).toBe('LISTENING');
    expect(events.some((e) => e.type === 'interrupted')).toBe(true);
    drain();
  });
  it('唤醒词后混入旧回答的回录片段时只打断，不把尾部回录当成新问题', async () => {
    const { c, events, streams, asked, drain } =
      await holdAnswer('我来为您查询集团的主要业务板块。');
    c.handle({ type: 'wake-audio', pcm: Buffer.alloc(6400).toString('base64') });
    await vi.advanceTimersByTimeAsync(10);
    streams[0].result({ text: '我来为您查询你好小能的主要业', final: true });
    await vi.advanceTimersByTimeAsync(10);
    drain();
    await vi.advanceTimersByTimeAsync(1600);
    expect(events.some((e) => e.type === 'interrupted')).toBe(true);
    expect(c.state).toBe('LISTENING');
    expect(asked).toEqual(['原问题']);
  });
  it.each([
    '陕投集团的业务你好小能源',
    '闪投集团你好小能手',
    '闪投集团你好小能首家公司',
  ])('混有播报的候选“%s”只用于打断，残字不抢先提交问答', async (text) => {
    const { c, events, streams, asked, drain } =
      await holdAnswer('陕投集团的业务主要围绕能源产业链展开。');
    c.handle({ type: 'wake-audio', pcm: Buffer.alloc(6400).toString('base64') });
    await vi.advanceTimersByTimeAsync(10);
    streams[0].result({ text, final: true });
    await vi.advanceTimersByTimeAsync(10);
    drain();
    await vi.advanceTimersByTimeAsync(1600);
    expect(events.some((e) => e.type === 'interrupted')).toBe(true);
    expect(c.state).toBe('LISTENING');
    expect(asked).toEqual(['原问题']);
  });
  it('没有混合播报前缀的完整唤醒加问题仍可直接提问', async () => {
    const { c, streams, asked, drain } = await holdAnswer();
    c.handle({ type: 'wake-audio', pcm: Buffer.alloc(6400).toString('base64') });
    await vi.advanceTimersByTimeAsync(10);
    streams[0].result({ text: '你好小能三加三等于多少', final: true });
    await vi.advanceTimersByTimeAsync(10);
    drain();
    await vi.advanceTimersByTimeAsync(1600);
    expect(asked).toEqual(['原问题', '三加三等于多少']);
  });
  it('候选识别超时不会停止回答，之后仍能重新复核', async () => {
    const { c, events, streams, drain } = await holdAnswer();
    c.handle({ type: 'wake-audio', pcm: Buffer.alloc(6400).toString('base64') });
    await vi.advanceTimersByTimeAsync(5100);
    expect(c.state).toBe('SPEAKING');
    expect(events.some((e) => e.type === 'interrupted')).toBe(false);
    expect(events.at(-1)).toEqual({ type: 'duck', active: false });
    c.handle({ type: 'wake-audio', pcm: Buffer.alloc(6400).toString('base64') });
    await vi.advanceTimersByTimeAsync(10);
    expect(streams).toHaveLength(2);
    drain();
  });
  it('手动停止后晚到的唤醒结果不会把旧回答重新唤醒', async () => {
    const { c, events, streams, drain } = await holdAnswer();
    c.handle({ type: 'wake-audio', pcm: Buffer.alloc(6400).toString('base64') });
    await vi.advanceTimersByTimeAsync(10);
    c.handle({ type: 'interrupt', reason: 'stop' });
    streams[0].result({ text: '你好小能', final: true });
    await vi.advanceTimersByTimeAsync(10);
    expect(c.state).toBe('IDLE');
    expect(events.some((e) => e.type === 'wake-confirmed')).toBe(false);
    drain();
  });
});
