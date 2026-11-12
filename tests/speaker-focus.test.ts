import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../server/engine';
import type { Transcript } from '../server/providers/types';
import type { ServerEvent } from '../shared/protocol';
const active: Conversation[] = [];
afterEach(() => {
  active.forEach((c) => c.close());
  active.length = 0;
  vi.useRealTimers();
});
function setup(fallback = false, ack = false, mode: 'strict' | 'balanced' = 'strict') {
  vi.useFakeTimers();
  const events: ServerEvent[] = [],
    asked: string[] = [];
  const streams: {
    result: (t: Transcript) => void;
    finish: ReturnType<typeof vi.fn>;
    closed: boolean;
  }[] = [];
  const c = new Conversation(
    {
      demo: false,
      asr: {
        async open(result) {
          const s = { result, finish: vi.fn(), closed: false };
          streams.push(s);
          return {
            batch: true,
            write() {},
            finish: s.finish,
            close() {
              s.closed = true;
            },
          };
        },
      },
      llm: {
        async *chat(m) {
          asked.push(m.at(-1)!.content);
          yield '好的。';
        },
      },
      tts: {
        async *synth() {
          yield Buffer.alloc(960);
        },
      },
    },
    (e) => events.push(e),
    {
      wakeWord: '你好小能',
      followupMs: 8000,
      listenMs: 15000,
      wakeRequired: true,
      speakerFocus: true,
      speakerFocusMode: mode,
      asrWakeFallback: fallback,
      ...(ack ? { wakeAck: ['我在'], playbackInputGuard: true, wakeAckDelayMs: 100 } : {}),
    },
  );
  active.push(c);
  if (ack) c.attachAudio({ async write() {}, async drain() {}, clear() {} });
  const tick = (ms = 10) => vi.advanceTimersByTimeAsync(ms);
  const vad = (id: string, speaking: boolean, ms?: number, valid = true) =>
    c.handle({ type: 'vad', utteranceId: id, speaking, target: false, speechMs: ms, valid });
  const latestWake = () =>
    [...events].reverse().find((e) => e.type === 'wake-confirmed') as Extract<
      ServerEvent,
      { type: 'wake-confirmed' }
    >;
  const lock = (trusted = mode === 'balanced') =>
    c.handle({ type: 'speaker', wakeId: latestWake().wakeId, locked: true, match: true, trusted });
  const score = (id: string, n: number, ms = 1500, wakeId = latestWake().wakeId) =>
    c.handle({
      type: 'speaker',
      wakeId,
      utteranceId: id,
      locked: true,
      match: n >= 0.5,
      score: n,
      speechMs: ms,
      final: true,
    });
  const wake = async () => {
    vad('wake', true);
    c.ingest(Buffer.alloc(32000, 4));
    if (!fallback) c.handle({ type: 'wake', source: 'kws' });
    await tick();
    vad('wake', false, 800);
    streams.at(-1)!.result({ text: '你好小能', final: true });
    await tick();
    lock();
  };
  const question = async (id: string, text: string, ms: number, n?: number) => {
    vad(id, true);
    await tick();
    vad(id, false, ms);
    streams.at(-1)!.result({ text, final: true });
    if (n !== undefined) score(id, n, ms);
    await tick(1100);
  };
  return { c, events, asked, streams, tick, vad, wake, latestWake, lock, score, question };
}
describe('优先唤醒者与片段关联', () => {
  it.each([false, true])('%s：KWS/ASR 兜底都发送冻结的唤醒音频及新唤醒编号', async (fallback) => {
    const h = setup(fallback);
    await h.wake();
    expect(h.latestWake().wakeId).toBeTruthy();
    expect(Buffer.from(h.latestWake().audio!, 'base64')).toHaveLength(32000);
    await h.question('owner-q', '介绍一下集团的主要业务', 1600, 0.8);
    expect(h.asked).toEqual(['介绍一下集团的主要业务']);
  });
  it('首个长问题也过滤旁人，过滤后本人仍能提问', async () => {
    const h = setup();
    await h.wake();
    await h.question('outsider', '我在旁边和朋友聊天', 1800, 0.1);
    expect(h.asked).toEqual([]);
    expect(h.c.state).toBe('LISTENING');
    expect(h.events.some((e) => e.type === 'notice' && e.message.includes('非当前说话人'))).toBe(
      true,
    );
    await h.question('owner', '请介绍陕投集团的业务', 1600, 0.8);
    expect(h.asked).toEqual(['请介绍陕投集团的业务']);
  });
  it('短句优先：低分或尚无声纹结果时也接收不足一秒的问题', async () => {
    const h = setup();
    await h.wake();
    await h.question('short', '三加三', 650, 0.1);
    expect(h.asked).toEqual(['三加三']);
    expect(h.events.some((e) => e.type === 'heard' && e.detail?.includes('短句放行'))).toBe(true);
  });
  it('较长问题无声纹结果或边缘分数时提示重说，不能静默回待命', async () => {
    const h = setup();
    await h.wake();
    await h.question('uncertain', '这是一段比较长的问题', 1800, 0.42);
    expect(h.asked).toEqual([]);
    expect(h.c.state).toBe('LISTENING');
    await h.question('missing', '这个问题还没返回声纹', 1600);
    expect(h.asked).toEqual([]);
    expect(h.c.state).toBe('LISTENING');
  });
  it('旧片段的高分结果和旧唤醒的锁定结果不能覆盖当前判定', async () => {
    const h = setup();
    await h.wake();
    h.vad('old', true);
    h.vad('old', false, 1600);
    h.vad('new', true);
    h.score('old', 0.99);
    h.c.handle({ type: 'speaker', wakeId: 'old-wake-id', locked: true, match: true });
    h.vad('new', false, 1600);
    h.streams.at(-1)!.result({ text: '旁人的新片段', final: true });
    h.score('new', 0.1);
    await h.tick(1100);
    expect(h.asked).toEqual([]);
  });
  it('杂音误触发取消识别，旧识别结果不能晚到后提交', async () => {
    const h = setup();
    await h.wake();
    h.vad('noise', true);
    await h.tick();
    const old = h.streams.at(-1)!;
    const finishes = old.finish.mock.calls.length;
    h.vad('noise', false, 80, false);
    await h.tick();
    expect(old.closed).toBe(true);
    expect(old.finish).toHaveBeenCalledTimes(finishes);
    old.result({ text: '噪声被错误转写的文字', final: true });
    await h.tick(1500);
    expect(h.asked).toEqual([]);
    expect(h.c.state).toBe('LISTENING');
  });
  it('新的完整唤醒允许换人，旧锁定失效，新说话人可提问', async () => {
    const h = setup();
    await h.wake();
    const old = h.latestWake().wakeId;
    h.vad('new-wake', true);
    h.c.ingest(Buffer.alloc(32000, 8));
    h.vad('new-wake', false, 800);
    h.streams.at(-1)!.result({ text: '你好小能', final: true });
    await h.tick();
    expect(h.latestWake().wakeId).not.toBe(old);
    h.c.handle({ type: 'speaker', wakeId: old, locked: true, match: true });
    h.lock();
    await h.question('new-person', '请介绍一下公司的主要业务', 1600, 0.8);
    expect(h.asked).toEqual(['请介绍一下公司的主要业务']);
  });
  it('唤醒词与问题在同一片段时，在有效锁定后保留问题全文', async () => {
    const h = setup();
    h.vad('one-shot', true);
    h.c.ingest(Buffer.alloc(64000, 8));
    h.c.handle({ type: 'wake', source: 'kws' });
    await h.tick();
    h.vad('one-shot', false, 2200);
    h.streams.at(-1)!.result({ text: '你好小能请介绍集团的主要业务', final: true });
    await h.tick();
    h.lock();
    await h.tick(1100);
    expect(h.asked).toEqual(['请介绍集团的主要业务']);
  });
  it('首个问题和锁定推理跨过我在隔离时仍能完成，锁定消息不被隔离丢弃', async () => {
    const h = setup(false, true);
    h.vad('one-shot-audio', true);
    h.c.ingest(Buffer.alloc(64000, 8));
    h.c.handle({ type: 'wake', source: 'kws' });
    await h.tick();
    h.vad('one-shot-audio', false, 2200);
    h.streams.at(-1)!.result({ text: '你好小能请介绍集团的主要业务', final: true });
    await h.tick(200);
    expect(h.events.some((e) => e.type === 'input-gate' && e.active)).toBe(true);
    h.lock();
    await h.tick(1400);
    expect(h.asked).toEqual(['请介绍集团的主要业务']);
  });
  it('上一段旁人的 HTTP 转写晚到，不能混入当前本人的问题', async () => {
    const h = setup();
    await h.wake();
    h.vad('old-other', true);
    h.vad('old-other', false, 1800);
    h.score('old-other', 0.1);
    h.vad('current-owner', true);
    h.streams.at(-1)!.result({ text: '旁人的闲聊', final: true, utteranceId: 'old-other' });
    h.vad('current-owner', false, 1500);
    h.score('current-owner', 0.8);
    h.streams.at(-1)!.result({ text: '请介绍集团业务', final: true, utteranceId: 'current-owner' });
    await h.tick(1100);
    expect(h.asked).toEqual(['请介绍集团业务']);
  });
  it('本人跨停顿的前半句晚到时，按自己的声纹判定保留，不错误裁掉', async () => {
    const h = setup();
    await h.wake();
    h.vad('owner-first', true);
    h.vad('owner-first', false, 1500);
    h.score('owner-first', 0.8);
    h.vad('owner-next', true);
    h.streams.at(-1)!.result({ text: '请介绍一下', final: true, utteranceId: 'owner-first' });
    h.vad('owner-next', false, 1200);
    h.score('owner-next', 0.8);
    h.streams.at(-1)!.result({ text: '集团的主要业务', final: true, utteranceId: 'owner-next' });
    await h.tick(1100);
    expect(h.asked).toEqual(['请介绍一下集团的主要业务']);
  });
});

describe('接题优先模式与现场问题回归', () => {
  it.each([undefined, 0.42])('可信样本的声纹分数 %s 不误拦完整问题', async (score) => {
    const h = setup(false, false, 'balanced');
    await h.wake();
    await h.question('math', '十加十等于多少', 1500, score);
    expect(h.asked).toEqual(['十加十等于多少']);
    expect(h.events.find((e) => e.type === 'heard' && e.detail === '已提交问答')).toMatchObject({
      utteranceId: 'math',
      speechMs: 1500,
      speakerTrusted: true,
      startedAt: expect.any(Number),
      endedAt: expect.any(Number),
      decisionReason: expect.stringContaining('优先接题'),
    });
  });
  it('短或受回录污染的参考未可信时，低分不拒答，首个完整问题请求建立声纹', async () => {
    const h = setup(false, false, 'balanced');
    await h.wake();
    h.lock(false);
    await h.question('first-clean', '十加十等于多少', 1400, 0.1);
    expect(h.asked).toEqual(['十加十等于多少']);
    expect(h.events).toContainEqual({
      type: 'speaker-enroll',
      wakeId: h.latestWake().wakeId,
      utteranceId: 'first-clean',
    });
  });
  it('可信样本明确低于拒绝线时仍过滤；不会用旁人样本更新身份', async () => {
    const h = setup(false, false, 'balanced');
    await h.wake();
    await h.question('other', '旁边有人和我讲话', 1800, 0.1);
    expect(h.asked).toEqual([]);
    expect(h.c.state).toBe('LISTENING');
    expect(h.events.some((e) => e.type === 'speaker-enroll')).toBe(false);
    expect(h.events.find((e) => e.type === 'heard' && e.status === 'suppressed')).toMatchObject({
      decisionReason: '可信声纹明确不匹配',
      score: 0.1,
    });
  });
  it('短句仍放行，可信身份仅用明确匹配的完整问题更新', async () => {
    const h = setup(false, false, 'balanced');
    await h.wake();
    await h.question('brief', '三加三', 700, 0.1);
    expect(h.asked).toEqual(['三加三']);
    expect(h.events.some((e) => e.type === 'speaker-enroll')).toBe(false);
  });
  it.each(['吗', '呢', '啊', '哥', '吗？'])(
    '唤醒尾字“%s”不抢答，之后的算术问题仍接收',
    async (tail) => {
      const h = setup(false, false, 'balanced');
      h.vad('wake-tail', true);
      h.c.ingest(Buffer.alloc(48000));
      h.c.handle({ type: 'wake', source: 'kws' });
      await h.tick();
      h.vad('wake-tail', false, 1200);
      h.streams.at(-1)!.result({ text: '你好小能' + tail, final: true });
      await h.tick(1000);
      expect(h.asked).toEqual([]);
      expect(h.c.state).toBe('LISTENING');
      await h.question('real', '十加十等于多少', 1500);
      expect(h.asked).toEqual(['十加十等于多少']);
    },
  );
  it.each(['谁', '十加十等于多少'])('唤醒后有意义的问题“%s”保留', async (text) => {
    const h = setup(false, false, 'balanced');
    h.vad('one-shot', true);
    h.c.ingest(Buffer.alloc(48000));
    h.c.handle({ type: 'wake', source: 'kws' });
    await h.tick();
    h.vad('one-shot', false, 1400);
    h.streams.at(-1)!.result({ text: '你好小能' + text, final: true });
    await h.tick(1200);
    expect(h.asked).toEqual([text]);
  });
});

describe('手动录音与问答隔离', () => {
  it('采集服务器音轨期间忽略唤醒和语音片段，不调用问答', async () => {
    const h = setup(false, false, 'balanced');
    h.c.startMicrophoneTest();
    h.c.ingest(Buffer.alloc(32000));
    h.c.handle({ type: 'wake', source: 'kws' });
    h.vad('manual', true);
    h.vad('manual', false, 1500);
    await h.tick(100);
    expect(h.asked).toEqual([]);
    expect(h.c.state).toBe('IDLE');
    h.c.microphoneTest.cancel();
    await h.wake();
    await h.question('after', '十加十等于多少', 1400, 0.8);
    expect(h.asked).toEqual(['十加十等于多少']);
  });
});
