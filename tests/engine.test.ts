import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../server/engine';
import type { Providers, Transcript } from '../server/providers/types';
import type { ServerEvent } from '../shared/protocol';
import { SemanticPolicy } from '../server/semantic';
import { ParaformerHTTP } from '../server/providers/paraformer-http';
import { createVoicePointTrigger } from '../server/voice-point-rules';
const active: Conversation[] = [];
afterEach(() => {
  active.forEach((c) => c.close());
  active.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function harness(
  llm?: Providers['llm'],
  audio = false,
  options: Partial<ConstructorParameters<typeof Conversation>[2]> = {},
  tts?: Providers['tts'],
  asr?: Providers['asr'],
) {
  const events: ServerEvent[] = [];
  let result: ((r: Transcript) => void) | undefined;
  let aborted = false;
  const p: Providers = {
    demo: false,
    asr: asr ?? {
      async open(onResult, _error, signal) {
        result = onResult;
        signal.addEventListener('abort', () => (aborted = true));
        return { write() {}, finish() {}, close() {} };
      },
    },
    llm: llm ?? {
      async *chat() {
        yield '你好。';
      },
    },
    tts: tts ?? {
      async *synth() {
        yield speech();
      },
    },
  };
  const c = new Conversation(
    p,
    (e) => events.push(e),
    { wakeWord: '你好超宝', followupMs: 8000, ...options },
    audio ? { async write() {}, async drain() {}, clear() {} } : undefined,
  );
  active.push(c);
  return { c, events, result: (r: Transcript) => result?.(r), aborted: () => aborted };
}
const flush = async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
};
/** 测试用的“有声”PCM：全静音会被首尾静音裁剪整段吞掉，这里用正弦代替。 */
const speech = (bytes = 960) => {
  const out = Buffer.alloc(Math.max(2, bytes - (bytes % 2)));
  for (let i = 0; i < out.length; i += 2) out.writeInt16LE(Math.round(6000 * Math.sin(i / 6)), i);
  return out;
};
describe('真实会话编排', () => {
  it('服务端快照区分追问、唤醒和静默，重连带剩余时间与输入门', async () => {
    vi.useFakeTimers();
    const { c, events } = harness();
    expect(c.getStatus()).toMatchObject({ interaction: 'wake-required', followupUntil: 0 });
    c.handle({ type: 'text', text: '你好' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(events.some(e => e.type === 'done')).toBe(true);
    const ready = c.getStatus();
    expect(ready.interaction).toBe('followup');
    expect(ready.followupUntil! - ready.serverNow!).toBeGreaterThan(0);
    expect(c.getStatusEvents().find(e => e.type === 'state')).toEqual(ready);
    await vi.advanceTimersByTimeAsync(8000);
    expect(c.getStatus().interaction).toBe('wake-required');
    c.silentSwitch('192.168.112.13', 'PLAY_VIDEO');
    expect(c.getStatus().interaction).toBe('paused');
    expect(c.getStatusEvents()).toContainEqual({ type: 'input-gate', active: true });
    expect(c.getStatusEvents()).toContainEqual(expect.objectContaining({ type: 'silent-switch', active: true }));
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(0);
    expect(c.getStatus().interaction).toBe('listening');
    expect(c.getStatusEvents()).toContainEqual({ type: 'silent-switch', active: false, host: '', point: '' });
  });

  it('静默切屏持续阻止收音和自动唤醒，仅手动唤醒解除', async () => {
    vi.useFakeTimers();
    const chat = vi.fn(async function* () { yield '回答'; });
    const { c, events } = harness({ chat });
    expect(c.silentSwitch('192.168.112.13', 'PLAY_VIDEO')).toBe(true);
    await vi.advanceTimersByTimeAsync(120000);
    c.ingest(speech());
    c.handle({ type: 'wake', source: 'kws' });
    c.handle({ type: 'text', text: '视频里的声音' });
    c.handle({ type: 'interrupt', reason: 'wake' });
    c.handle({ type: 'reset' });
    expect(chat).not.toHaveBeenCalled();
    expect(c.state).toBe('IDLE');
    expect(events.some(e => e.type === 'silent-switch' && !e.active)).toBe(false);
    c.handle({ type: 'captions', enabled: true });
    expect(events.at(-1)).toEqual({ type: 'captions', enabled: true });
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(0);
    expect(events.some(e => e.type === 'silent-switch' && !e.active)).toBe(true);
    expect(c.state).toBe('LISTENING');
    c.handle({ type: 'text', text: '新问题' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('弹窗收起后清空模型上下文，迟到的清空事件不打断已经开始的回答', async () => {
    vi.useFakeTimers();
    let releaseSecond!: () => void;
    const pending = new Promise<void>(resolve => { releaseSecond = resolve; });
    const chat = vi.fn<Providers['llm']['chat']>(async function* (messages) {
      if (messages.at(-1)?.content === '新问题') await pending;
      yield '这是回答。';
    });
    const { c, events } = harness({ chat });

    c.handle({ type: 'text', text: '上一轮问题' });
    await vi.advanceTimersByTimeAsync(0);
    expect(c.history).toHaveLength(2);
    const stateBefore = events.at(-1);
    c.handle({ type: 'clear-context' });
    expect(c.history).toEqual([]);
    expect(events.at(-1)).toBe(stateBefore);

    c.handle({ type: 'text', text: '新问题' });
    await vi.advanceTimersByTimeAsync(0);
    c.handle({ type: 'clear-context' });
    expect(c.history).toEqual([{ role: 'user', content: '新问题' }]);
    expect(chat.mock.calls.at(-1)?.[0].filter(message => message.role !== 'system'))
      .toEqual([{ role: 'user', content: '新问题' }]);
    releaseSecond();
    await vi.advanceTimersByTimeAsync(0);
    expect(events.filter(event => event.type === 'done')).toHaveLength(2);
  });
  it('要求唤醒时，仍从音频播完开始开放十秒续问，超时后不直接接收问题', async () => {
    vi.useFakeTimers();
    const { c, events } = harness(undefined, true, { wakeRequired: true, followupMs: 10000 });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    // 实际播放未结束时，不能提前启动续问倒计时。
    Object.assign(c, { audio: { async write() {}, drain: () => pending, clear() {} } });
    c.handle({ type: 'text', text: '介绍一下自己' });
    await vi.advanceTimersByTimeAsync(12000);
    expect(events.some(event => event.type === 'done')).toBe(false);
    expect(events.some(event => event.type === 'state' && !!event.followupUntil)).toBe(false);
    const ended = Date.now();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(events.at(-1)).toMatchObject({ type: 'state', state: 'IDLE', followupUntil: ended + 10000 });
    await vi.advanceTimersByTimeAsync(9999);
    expect(events.at(-1)).toMatchObject({ followupUntil: ended + 10000 });
    await vi.advanceTimersByTimeAsync(1);
    expect(events.at(-1)).toMatchObject({ type: 'state', state: 'IDLE', followupUntil: 0 });
    c.handle({ type: 'vad', speaking: true, target: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state).toBe('IDLE');
    expect(c.history.filter(message => message.role === 'user')).toHaveLength(1);
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state).toBe('LISTENING');
  });

  it('倒计时结束前开口可把问题说完，下一次回答播完重新计满十秒', async () => {
    vi.useFakeTimers();
    const { c, events, result } = harness(undefined, true, {
      wakeRequired: true, followupMs: 10000,
    });
    c.handle({ type: 'text', text: '第一个问题' });
    await vi.advanceTimersByTimeAsync(0);
    const first = Date.now();
    await vi.advanceTimersByTimeAsync(9500);
    c.handle({ type: 'vad', speaking: true, target: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state).toBe('LISTENING');
    await vi.advanceTimersByTimeAsync(1200);
    expect(Date.now()).toBeGreaterThan(first + 10000);
    expect(c.state).toBe('LISTENING');
    result({ text: '再介绍一下企业文化', final: true });
    c.handle({ type: 'vad', speaking: false, target: true });
    await vi.advanceTimersByTimeAsync(2500);
    expect(c.history).toContainEqual({ role: 'user', content: '再介绍一下企业文化' });
    const last = events.filter(event => event.type === 'state' && event.state === 'IDLE').at(-1);
    expect(last).toMatchObject({ followupUntil: expect.any(Number) });
    if (last?.type === 'state') expect(last.followupUntil).toBeGreaterThan(first + 20000);
    // 中控停止关闭续问窗口，不被旧倒计时重新打开。
    c.handle({ type: 'interrupt', reason: 'stop' });
    await vi.advanceTimersByTimeAsync(10000);
    expect(events.filter(event => event.type === 'state').at(-1)).toMatchObject({ followupUntil: 0 });
  });

  it('完整句模式等待后半句，合成时保留逗号上下文与字幕原文', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const first = '陕西能源坚持高质量发展，';
    const rest = '持续推进绿色转型。';
    const synth = vi.fn(async function* () { yield speech(); });
    const { c, events } = harness({ async *chat() {
      yield first;
      await pending;
      yield rest;
    } }, true, { preferTtsSentence: true }, { synth });
    try {
      c.handle({ type: 'text', text: '介绍陕西能源' });
      await vi.advanceTimersByTimeAsync(0);
      expect(synth).not.toHaveBeenCalled();
      expect(events).toContainEqual(expect.objectContaining({ type: 'delta', text: first }));
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(synth).toHaveBeenCalledExactlyOnceWith(first + rest, expect.any(AbortSignal));
      expect(events).toContainEqual(expect.objectContaining({ type: 'utterance', text: first + rest, offset: 0 }));
      expect(events).toContainEqual(expect.objectContaining({ type: 'done', text: first + rest }));
    } finally {
      finish();
    }
  });

  it('图表数据分包到达时不进入语音、实时文字和问答正文', async () => {
    const spoken = '第二年的数值高于第一年。';
    const chart = {
      type: 'bar', title: '两年对照', categories: ['第一年', '第二年'],
      series: [{ name: '数值', values: [10, 20] }],
    };
    const synth = vi.fn(async function* () { yield speech(); });
    const { c, events } = harness({ async *chat() {
      yield spoken + '\n``';
      yield '`ech';
      yield 'arts\n' + JSON.stringify(chart) + '\n`';
      yield '``';
    } }, true, { answerCharts: true }, { synth });
    c.handle({ type: 'text', text: '用图表对照两年' });
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'done', chart })));
    expect(synth).toHaveBeenCalledExactlyOnceWith(spoken, expect.any(AbortSignal));
    const reply = events.filter(event => event.type === 'delta').map(event => event.text).join('');
    expect(reply.trim()).toBe(spoken);
  });

  it.each([false, true])('图表在语音排空前发送；打断=%s 时不迟到补发', async (interrupted) => {
    const chart = { type: 'bar', title: '两组对比', categories: ['甲', '乙'],
      series: [{ name: '数量', values: [3, 5] }] };
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const { c, events } = harness({ async *chat() {
      yield '测试结论。\n```echarts\n' + JSON.stringify(chart) + '\n```';
    } }, false, { answerCharts: true });
    c.attachAudio({ async write() {}, async drain() { await hold; }, clear() {} });
    try {
      c.handle({ type: 'text', text: '请显示图表' });
      await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'chart', chart })));
      expect(events.some(e => e.type === 'done')).toBe(false);
      if (interrupted) c.handle({ type: 'interrupt', reason: 'stop' });
      release(); await flush();
      expect(events.filter(e => e.type === 'chart')).toHaveLength(1);
      expect(events.some(e => e.type === 'done')).toBe(!interrupted);
    } finally { release(); }
  });

  it('图表解析错误发送原因，正文仍正常完成', async () => {
    const { c, events } = harness({ async *chat() {
      yield '正常结论。\n```echarts\n{"type":"unknown"}\n```';
    } }, false, { answerCharts: true });
    c.handle({ type: 'text', text: '请显示图表' });
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: 'done' })));
    expect(events).toContainEqual(expect.objectContaining({ type: 'chart-error', code: 'invalid_schema' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'done', text: '正常结论。\n' }));
  });

  it('投资建设唤醒播报后保留尾音隔离，随后正常接题', async () => {
    vi.useFakeTimers();
    const { c, events, result } = harness(undefined, true, {
      wakeAck: ['我在请说'], playbackInputGuard: true, wakeAckTailMs: 1700,
    });
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(100);
    expect(events).toContainEqual({ type: 'ack', text: '我在请说' });
    expect(events.filter(e => e.type === 'input-gate').at(-1)).toMatchObject({ active: true });
    result({ text: '我在请说', final: true });
    // 覆盖现场 1.27 秒延迟到达的回录，且不依赖识别为哪几个字。
    await vi.advanceTimersByTimeAsync(1250);
    result({ text: '啊无奈请说', final: true });
    expect(events.some(e => e.type === 'transcript' && e.text)).toBe(false);
    expect(events.filter(e => e.type === 'input-gate').at(-1)).toMatchObject({ active: true });
    await vi.advanceTimersByTimeAsync(400);
    expect(events.filter(e => e.type === 'input-gate').at(-1)).toMatchObject({ active: false });
    result({ text: '我在请说。我在，请说。', final: true });
    expect(events.some(e => e.type === 'transcript' && e.text)).toBe(false);
    result({ text: '请介绍重点项目', final: true });
    expect(events).toContainEqual({ type: 'transcript', text: '请介绍重点项目', final: false });
  });

  it('投资建设应答后的近音回录不显示不提交，正常问题与窗口外文字保留', async () => {
    vi.useFakeTimers();
    const trigger = vi.fn();
    const { c, events, result } = harness(undefined, true, {
      wakeAck: ['我在请说'], playbackInputGuard: true, wakeAckTailMs: 450, onVoiceQuestion: trigger,
    });
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(600);
    c.handle({ type: 'vad', speaking: true, target: false });
    for (const text of ['我再请', '我在挺说', '我再请说', '我在挺说。我再请说。']) {
      result({ text, final: true });
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(events.some(e => e.type === 'transcript' && e.text)).toBe(false);
    expect(trigger).not.toHaveBeenCalled();
    result({ text: '我再请说，请介绍重点项目', final: false });
    expect(events).toContainEqual({ type: 'transcript', text: '请介绍重点项目', final: false });
    result({ text: '我再问一下重点项目', final: false });
    expect(events).toContainEqual({ type: 'transcript', text: '我再问一下重点项目', final: false });
    await vi.advanceTimersByTimeAsync(4200);
    result({ text: '我再请说', final: false });
    expect(events).toContainEqual({ type: 'transcript', text: '我再请说', final: false });
    const other = harness(undefined, true, { wakeAck: ['我在请说'], playbackInputGuard: true });
    other.c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(100);
    other.result({ text: '我再请说', final: false });
    expect(other.events).toContainEqual({ type: 'transcript', text: '我再请说', final: false });
  });

  it('清除实时字幕和最终问题开头带标点的唤醒应答回声', async () => {
    vi.useFakeTimers();
    const question = '我在陕投工作，请介绍一下集团。';
    const onVoiceQuestion = vi.fn();
    let preview = '我在。';
    let result!: (value: Transcript) => void;
    const { c, events } = harness(undefined, true, {
      wakeAck: ['我在请说'], playbackInputGuard: true, onVoiceQuestion,
    }, undefined, {
      async open(onResult) {
        result = onResult;
        return { write() {}, finish() {}, close() {}, preview: (show) => show(preview) };
      },
    });
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(100);
    expect(events).toContainEqual({ type: 'ack', text: '我在请说' });
    c.handle({ type: 'vad', speaking: true, target: false });
    c.ingest(Buffer.alloc(9600));
    result({ text: '请说。', final: true });
    expect(events.some(event => event.type === 'transcript' && event.text)).toBe(false);
    preview = `我在，请说。我在请说。 ${question}`;
    c.ingest(Buffer.alloc(9600));
    expect(events).toContainEqual({ type: 'transcript', text: question, final: false });
    result({ text: preview, final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    await vi.advanceTimersByTimeAsync(300);
    expect(onVoiceQuestion).toHaveBeenCalledExactlyOnceWith(question, expect.any(Function));
    expect(events).toContainEqual({ type: 'transcript', text: question, final: true });
  });

  it('说话时显示 HTTP 临时字幕，句末才提交正式识别结果', async () => {
    const trigger = vi.fn();
    const request = vi.fn(async () =>
      Response.json({ text: request.mock.calls.length <= 2 ? '介绍一下' : '介绍一下集团' }),
    );
    vi.stubGlobal('fetch', request);
    const { c, events } = harness(undefined, false, { onVoiceQuestion: trigger }, undefined,
      new ParaformerHTTP('http://asr.test/transcribe', true),
    );
    c.handle({ type: 'wake', source: 'button' });
    await flush();
    c.handle({ type: 'vad', speaking: true, target: false });
    c.ingest(Buffer.alloc(9600));
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    await flush();
    c.ingest(Buffer.alloc(6400));
    await vi.waitFor(() => expect(events).toContainEqual({
      type: 'transcript', text: '介绍一下', final: false,
    }));
    expect(trigger).not.toHaveBeenCalled();
    expect(c.history).toHaveLength(0);
    c.handle({ type: 'vad', speaking: false, target: false });
    await vi.waitFor(() => expect(events).toContainEqual({
      type: 'transcript', text: '介绍一下集团', final: true,
    }));
    expect(trigger).toHaveBeenCalledExactlyOnceWith('介绍一下集团', expect.any(Function));
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('语音问题命中规则后发出 UDP 并继续回答，临时转写和文字输入不发包', async () => {
    const receiver = createSocket('udp4');
    receiver.bind(0, '127.0.0.1');
    await once(receiver, 'listening');
    const packets: string[] = [];
    receiver.on('message', (packet) => packets.push(packet.toString('ascii')));
    try {
      const trigger = createVoicePointTrigger(
        [{ title: '人力资源', keywords: ['人力资源'], point: 101 }],
        { host: '127.0.0.1', port: receiver.address().port, payload: '{point}' },
      );
      const onVoiceQuestion = vi.fn<NonNullable<ConstructorParameters<typeof Conversation>[2]['onVoiceQuestion']>>(
        (text, report) => trigger(text, undefined, report),
      );
      const { c, result, events } = harness(undefined, false, { onVoiceQuestion });
      c.handle({ type: 'text', text: '介绍人力资源' });
      await flush();
      expect(onVoiceQuestion).not.toHaveBeenCalled();
      c.handle({ type: 'wake', source: 'button' });
      await flush();
      c.handle({ type: 'vad', speaking: true, target: false });
      result({ text: '人力资源', final: false });
      expect(onVoiceQuestion).not.toHaveBeenCalled();
      events.length = 0;
      const received = once(receiver, 'message', { signal: AbortSignal.timeout(2000) });
      result({ text: '介绍人力资源', final: true });
      c.handle({ type: 'vad', speaking: false, target: false });
      await received;
      await flush();
      expect(onVoiceQuestion).toHaveBeenCalledExactlyOnceWith('介绍人力资源', expect.any(Function));
      expect(packets).toEqual(['101']);
      expect(events).toContainEqual(expect.objectContaining({ type: 'voice-point', status: 'sent' }));
      expect(events.find((event) => event.type === 'done')).toMatchObject({ text: '你好。' });
    } finally {
      receiver.close();
    }
  });

  it('中控在持续收音时结束提问，收齐批量识别后只回答一次', async () => {
    vi.useFakeTimers();
    let pending = false;
    let armed = false;
    const chat = vi.fn(async function* () { yield '我是数字人。'; });
    const { c, events, result } = harness({ chat }, false, {}, undefined, {
      async open(onResult) {
        const finish = () => {
          if (!armed) return;
          pending = true;
          setTimeout(() => { onResult({ text: '你是谁？', final: true }); pending = false; }, 300);
        };
        return { batch: true, get pending() { return pending; }, write() {}, finish, close() {} };
      },
    });
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(0);
    c.handle({ type: 'vad', speaking: true, target: false });
    result({ text: '你是', final: false });
    // 模拟 HTTP ASR，人工结束提问时仍在收音且请求尚未返回。
    armed = true;
    c.handle({ type: 'finish-question' });
    expect(c.state).toBe('THINKING');
    c.handle({ type: 'vad', speaking: true, target: false });
    await vi.advanceTimersByTimeAsync(400);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(c.history.find(m => m.role === 'user')?.content).toBe('你是谁？');
    expect(events.filter(e => e.type === 'done')).toHaveLength(1);
  });

  it('手动提交尚无识别文字时不生成问题，等待识别时停止取消问题并恢复聆听', async () => {
    vi.useFakeTimers();
    const chat = vi.fn(async function* () { yield '回答'; });
    const { c, result } = harness({ chat });
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(0);
    c.handle({ type: 'finish-question' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(c.state).toBe('IDLE');
    expect(chat).not.toHaveBeenCalled();
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(0);
    c.handle({ type: 'vad', speaking: true, target: false });
    result({ text: '介绍一下集团', final: false });
    c.handle({ type: 'finish-question' });
    c.handle({ type: 'interrupt', reason: 'stop' });
    expect(c.state).toBe('LISTENING');
    await vi.advanceTimersByTimeAsync(1000);
    expect(chat).not.toHaveBeenCalled();
    expect(c.state).toBe('LISTENING');
    expect(c.history.filter(m => m.role === 'user')).toHaveLength(0);
  });

  it('模型思考时停止取消旧回答并能接收新问题', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let signal: AbortSignal | undefined;
    const chat = vi.fn<Providers['llm']['chat']>(async function* (messages, abort) {
      if (messages.at(-1)?.content === '旧问题') {
        signal = abort;
        await pending;
        yield '旧回答';
      } else yield '新回答';
    });
    const { c, events } = harness({ chat });
    c.handle({ type: 'text', text: '旧问题' });
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state).toBe('THINKING');
    c.handle({ type: 'interrupt', reason: 'stop' });
    expect(signal?.aborted).toBe(true);
    expect(c.state).toBe('LISTENING');
    expect(c.history.some(m => m.content === '旧问题')).toBe(false);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(c.state).toBe('LISTENING');
    expect(JSON.stringify(events)).not.toContain('旧回答');
    c.handle({ type: 'text', text: '新问题' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(chat).toHaveBeenCalledTimes(2);
    expect(c.history.some(m => m.content === '新问题')).toBe(true);
  });

  it('首段很短而后段很长时，整轮共用缓冲并保持原文坐标', async () => {
    vi.useFakeTimers();
    const first = '集团以能源产业为核心。';
    const second = '长'.repeat(32) + '。';
    let finish!: () => void;
    const tail = new Promise<void>((resolve) => { finish = resolve; });
    const { c, events } = harness(
      { async *chat() { yield first + second; } },
      true,
      { longTtsPrebuffer: true },
      { async *synth(text) {
        yield speech(480);
        if (text === second) await tail;
      } },
    );
    try {
      c.handle({ type: 'text', text: '集团业务' });
      await vi.advanceTimersByTimeAsync(0);
      expect(events.some((e) => e.type === 'utterance')).toBe(false);
      await vi.advanceTimersByTimeAsync(1199);
      expect(events.some((e) => e.type === 'utterance')).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(events.filter((e) => e.type === 'utterance').map((e) => e.offset))
        .toEqual([0, first.length]);
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(events.some((e) => e.type === 'done')).toBe(true);
    } finally {
      finish();
    }
  });

  it('开启句子合并后首句照常先合成，后续两句并成一次请求', async () => {
    vi.useFakeTimers();
    const texts: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { c } = harness(
      {
        async *chat() {
          yield '第一句。';
          await gate;
          yield '第二句。第三句。';
        },
      },
      true,
      { ttsBatchSentences: 2, ttsBatchMaxChars: 40 },
      {
        async *synth(text) {
          texts.push(text);
          yield speech(480);
        },
      },
    );
    try {
      c.handle({ type: 'text', text: '讲三句' });
      await vi.advanceTimersByTimeAsync(20);
      // 首句不为凑批等待，立刻单独合成。
      expect(texts).toEqual(['第一句。']);
      release();
      await vi.advanceTimersByTimeAsync(20);
      // 后两句在同一次请求里合成，句间韵律连续。
      expect(texts).toEqual(['第一句。', '第二句。第三句。']);
    } finally {
      release();
    }
  });

  it('合并超过字数上限时先发当前批次，不把长文本堆进一次请求', async () => {
    vi.useFakeTimers();
    const texts: string[] = [];
    const { c } = harness(
      { async *chat() { yield '第一句很长很长。第二句也很长很长。'; } },
      true,
      { ttsBatchSentences: 2, ttsBatchMaxChars: 10 },
      {
        async *synth(text) {
          texts.push(text);
          yield speech(480);
        },
      },
    );
    c.handle({ type: 'text', text: '两句' });
    await vi.advanceTimersByTimeAsync(50);
    expect(texts).toEqual(['第一句很长很长。', '第二句也很长很长。']);
  });

  it('默认不合并，三句仍分三次合成', async () => {
    vi.useFakeTimers();
    const texts: string[] = [];
    const { c } = harness(
      { async *chat() { yield '第一句。第二句。第三句。'; } },
      true,
      {},
      {
        async *synth(text) {
          texts.push(text);
          yield speech(480);
        },
      },
    );
    c.handle({ type: 'text', text: '三句' });
    await vi.advanceTimersByTimeAsync(50);
    expect(texts).toEqual(['第一句。', '第二句。', '第三句。']);
  });

  it('稳定播报模式给短句也预留缓冲，合成完成就开播', async () => {
    vi.useFakeTimers();
    const { c, events } = harness(
      { async *chat() { yield '现在开始测试。'; } },
      true,
      { stableSpeech: true },
      { async *synth() {
        yield speech(480);
        await new Promise(resolve => setTimeout(resolve, 400));
        yield speech(480);
      } },
    );
    c.handle({ type: 'text', text: '测试' });
    await vi.advanceTimersByTimeAsync(399);
    expect(events.some(event => event.type === 'utterance')).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(events.some(event => event.type === 'utterance')).toBe(true);
  });

  it('提问后先说请稍等，再播回答，打断时取消等待提示', async () => {
    vi.useFakeTimers();
    const { c, events } = harness(undefined, true, { thinkingAck: '请稍等。', wakeAckDelayMs: 100 });
    c.handle({ type: 'text', text: '介绍集团' });
    await vi.advanceTimersByTimeAsync(130);
    const ack = events.findIndex((e) => e.type === 'ack' && e.text === '请稍等。');
    const answer = events.findIndex((e) => e.type === 'utterance');
    expect(ack).toBeGreaterThan(-1);
    expect(answer).toBeGreaterThan(ack);
    events.length = 0;
    c.handle({ type: 'text', text: '再介绍一下' });
    await vi.advanceTimersByTimeAsync(0);
    c.handle({ type: 'interrupt', reason: 'stop' });
    await vi.advanceTimersByTimeAsync(100);
    expect(events.some((e) => e.type === 'ack' || e.type === 'utterance')).toBe(false);
  });

  it.each([
    ['短答', '十加十等于二十。', 480, 0, true],
    ['长答等满缓冲时间', '长'.repeat(30) + '。', 480, 1200, false],
    ['长答缓冲满', '长'.repeat(30) + '。', 28800, 0, true],
  ] as const)('%s按对应的启动条件播报', async (_name, text, bytes, delay, immediate) => {
    vi.useFakeTimers();
    let finish!: () => void;
    const tail = new Promise<void>((resolve) => { finish = resolve; });
    const { c, events } = harness(
      { async *chat() { yield text; } },
      true,
      { longTtsPrebuffer: true },
      { async *synth() { yield speech(bytes); await tail; } },
    );
    try {
      c.handle({ type: 'text', text: '测试' });
      await vi.advanceTimersByTimeAsync(0);
      expect(events.some((event) => event.type === 'utterance')).toBe(immediate);
      if (delay) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(events.some((event) => event.type === 'utterance')).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(events.some((event) => event.type === 'utterance')).toBe(true);
    } finally {
      finish();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

  it('长段合成完立即播，缓冲时打断则丢弃旧音频', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const tail = new Promise<void>((resolve) => { finish = resolve; });
    let count = 0;
    const { c, events } = harness(
      { async *chat() { yield '长'.repeat(30) + '。'; } },
      true,
      { longTtsPrebuffer: true },
      { async *synth() { yield speech(480); if (count++ === 0) await tail; } },
    );
    c.handle({ type: 'text', text: '第一轮' });
    await vi.advanceTimersByTimeAsync(0);
    c.handle({ type: 'interrupt', reason: 'wake' });
    finish();
    await vi.advanceTimersByTimeAsync(1000);
    expect(events.some((event) => event.type === 'utterance')).toBe(false);
    c.handle({ type: 'text', text: '第二轮' });
    await vi.advanceTimersByTimeAsync(0);
    expect(events.filter((event) => event.type === 'utterance')).toHaveLength(1);
  });

  it('增量引用不进入合成，文字和播报的原文坐标仍然一致', async () => {
    const first =
      '十加十等于二十<cite source="知识库:常见问题 > ' + '长'.repeat(65) + '">1</cite>。';
    const second = '欢迎继续提问。';
    let completeCitation!: () => void;
    let completeAnswer!: () => void;
    const citation = new Promise<void>((resolve) => {
      completeCitation = resolve;
    });
    const answer = new Promise<void>((resolve) => {
      completeAnswer = resolve;
    });
    const synth = vi.fn(async function* (_text: string) {
      yield speech();
    });
    const { c, events } = harness(
      {
        async *chat() {
          yield first.slice(0, first.indexOf('<') + 2);
          yield first.slice(first.indexOf('<') + 2, -4);
          await citation;
          yield first.slice(-4);
          await answer;
          yield second;
        },
      },
      true,
      {},
      { synth },
    );

    try {
      c.handle({ type: 'text', text: '十加十等于多少？' });
      await flush();
      expect(synth).not.toHaveBeenCalled();
      completeCitation();
      await flush();
      expect(synth.mock.calls.map(([text]) => text)).toEqual(['十加十等于二十。']);
      expect(events.some((e) => e.type === 'done')).toBe(false);

      completeAnswer();
      await flush();
      expect(synth.mock.calls.map(([text]) => text)).toEqual(['十加十等于二十。', second]);
      expect(events.filter((e) => e.type === 'utterance').map((e) => [e.offset, e.text])).toEqual([
        [0, first],
        [first.length, second],
      ]);
      expect(
        events
          .filter((e) => e.type === 'delta')
          .map((e) => e.text)
          .join(''),
      ).toBe(first + second);
      expect(events.find((e) => e.type === 'done')).toMatchObject({ text: first + second });
    } finally {
      completeCitation();
      completeAnswer();
    }
  });

  it('格式符号不进入 TTS，字幕保留原文，纯符号不单独合成', async () => {
    const first = '「陕 投」（集团）：绿色发 展。';
    const second = '【年度目标】增长 3.25%。';
    const symbols = '（ ：）「 」';
    const synth = vi.fn(async function* (_text: string) { yield speech(); });
    const { c, events } = harness({ async *chat() {
      yield first + second + symbols;
    } }, true, { preferTtsSentence: true }, { synth });
    c.handle({ type: 'text', text: '介绍年度目标' });
    await vi.waitFor(() => expect(events.some(e => e.type === 'done')).toBe(true));
    expect(synth.mock.calls.map(([text]) => text)).toEqual(['陕投集团绿色发展。', '年度目标增长3.25%。']);
    expect(events.filter(e => e.type === 'utterance').map(e => [e.offset, e.text]))
      .toEqual([[0, first], [first.length, second]]);
    expect(events.find(e => e.type === 'done')).toMatchObject({ text: first + second + symbols });
  });

  it('跳过独立引用和末尾不完整的引用，同时继续朗读正文', async () => {
    const text = '<cite>1</cite>。正文没有句号<cite source="未完成';
    const synth = vi.fn(async function* (_text: string) {
      yield speech();
    });
    const { c, events } = harness(
      {
        async *chat() {
          yield text;
        },
      },
      true,
      {},
      { synth },
    );
    c.handle({ type: 'text', text: '测试' });
    await flush();
    expect(synth.mock.calls.map(([part]) => part)).toEqual(['正文没有句号']);
    expect(events.find((e) => e.type === 'done')).toMatchObject({ text });
  });
  it('噪声候选的 ASR 复核连接失败也不会停止正在播放的回答', async () => {
    const { c, events } = harness(
      {
        async *chat(_messages, signal) {
          yield '这是正在播放的回答。';
          await new Promise<void>((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          );
        },
      },
      true,
      { wakeRequired: true },
      undefined,
      {
        async open() {
          throw new Error('ASR temporarily unavailable');
        },
      },
    );
    c.handle({ type: 'text', text: '讲一个故事' });
    await flush();
    expect(c.state).toBe('SPEAKING');
    c.handle({ type: 'wake', source: 'kws' });
    await flush();
    expect(c.state).toBe('SPEAKING');
    expect(events.some((e) => e.type === 'interrupted' || e.type === 'error')).toBe(false);
  });
  it('唤醒后八秒再问问题仍进入问答，听题期间的噪声 KWS 不重建识别流', async () => {
    vi.useFakeTimers();
    const asked: string[] = [];
    const { c, result, events } = harness(
      {
        async *chat(messages) {
          asked.push(messages.at(-1)!.content);
          yield '十二。';
        },
      },
      false,
      { wakeRequired: true, listenMs: 15000 },
    );
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(8000);
    expect(c.state).toBe('LISTENING');
    c.handle({ type: 'wake', source: 'kws' });
    await vi.advanceTimersByTimeAsync(20);
    result({ text: '嗯', final: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(asked).toEqual([]);
    expect(c.state).toBe('LISTENING');
    result({ text: '六加六等于多少', final: true });
    await vi.advanceTimersByTimeAsync(400);
    expect(asked).toEqual(['六加六等于多少']);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'heard', detail: '已提交问答', text: '六加六等于多少' }),
      ]),
    );
  });
  it('慢速唤醒应答不消耗用户提问窗口，播完八秒后提问仍被接受', async () => {
    vi.useFakeTimers();
    let onResult!: (r: Transcript) => void;
    let drains = 0;
    const asked: string[] = [];
    const p: Providers = {
      demo: false,
      asr: {
        async open(result) {
          onResult = result;
          return { write() {}, finish() {}, close() {} };
        },
      },
      llm: {
        async *chat(messages) {
          asked.push(messages.at(-1)!.content);
          yield '十二。';
        },
      },
      tts: {
        async *synth() {
          yield speech();
        },
      },
    };
    const c = new Conversation(
      p,
      () => {},
      {
        wakeWord: '你好小能',
        followupMs: 8000,
        wakeRequired: true,
        wakeAck: ['慢速唤醒应答测试'],
        listenMs: 15000,
      },
      {
        async write() {},
        async drain() {
          if (drains++ === 0) await new Promise((r) => setTimeout(r, 18000));
        },
        clear() {},
      },
    );
    active.push(c);
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(16000);
    expect(c.state).toBe('LISTENING');
    await vi.advanceTimersByTimeAsync(10500);
    expect(c.state).toBe('LISTENING');
    onResult({ text: '六加六等于多少', final: true });
    await vi.advanceTimersByTimeAsync(400);
    expect(asked).toEqual(['六加六等于多少']);
  });
  it('明确唤醒后的问题不被远场低声纹分数静默丢弃', async () => {
    vi.useFakeTimers();
    const asked: string[] = [];
    const { c, result } = harness(
      {
        async *chat(messages) {
          asked.push(messages.at(-1)!.content);
          yield '十二。';
        },
      },
      false,
      { wakeRequired: true, listenMs: 15000 },
    );
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(20);
    c.handle({
      type: 'speaker',
      locked: true,
      match: false,
      final: true,
      score: 0.1,
      speechMs: 2000,
    });
    result({ text: '六加六等于多少', final: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(asked).toEqual(['六加六等于多少']);
  });
  it('无 VAD 和唤醒时也能手动识别最近音频，结果只进入排查记录', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async () => Response.json({ text: '小声说话也能识别' }));
    vi.stubGlobal('fetch', request);
    const { c, events } = harness(
      undefined,
      false,
      { wakeRequired: true },
      undefined,
      new ParaformerHTTP('http://asr.test/transcribe'),
    );
    c.ingest(Buffer.alloc(16000));
    c.handle({ type: 'diagnose' });
    c.handle({ type: 'diagnose' });
    await vi.advanceTimersByTimeAsync(300);
    expect(request).toHaveBeenCalledOnce();
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'heard',
          source: 'manual',
          text: '小声说话也能识别',
          final: true,
          status: 'recognized',
        }),
      ]),
    );
    expect(events.some((e) => ['question', 'delta', 'done', 'transcript'].includes(e.type))).toBe(
      false,
    );
    expect(c.state).toBe('IDLE');
  });
  it('未唤醒日志兼容 HTTP ASR 分段，等待迟于 1.5 秒返回的识别结果', async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    let release!: (response: Response) => void;
    const request = vi.fn(
      (_url: unknown, _init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    vi.stubGlobal('fetch', request);
    const { c, events } = harness(
      undefined,
      false,
      { missLog: true, wakeRequired: true },
      undefined,
      new ParaformerHTTP('http://asr.test/transcribe'),
    );
    try {
      c.handle({ type: 'vad', speaking: true, target: false });
      await vi.advanceTimersByTimeAsync(20);
      c.ingest(Buffer.alloc(3200));
      expect(request).not.toHaveBeenCalled();
      c.handle({ type: 'vad', speaking: false, target: false });
      await vi.advanceTimersByTimeAsync(2000);
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0][1]?.signal?.aborted).not.toBe(true);
      release(Response.json({ text: '今天吃什么' }));
      await vi.advanceTimersByTimeAsync(200);
      expect(log).toHaveBeenCalledWith('[wake] 待机时未唤醒，听到：“今天吃什么”');
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'heard',
            source: 'standby',
            text: '今天吃什么',
            final: true,
            status: 'recognized',
          }),
        ]),
      );
      expect(events.some((e) => ['question', 'delta', 'done', 'error'].includes(e.type))).toBe(
        false,
      );
      expect(c.state).toBe('IDLE');
    } finally {
      log.mockRestore();
    }
  });
  it.each([
    ['哎，喂，你好小能，十加十等于多少', true],
    ['我知道了，你好小能，十加十等于多少', false],
    ['哎，你好小朋友，十加十等于多少', false],
  ])('待机兜底匹配 %s 时是否唤醒 %s', async (text, wakes) => {
    vi.useFakeTimers();
    const { c, events, result } = harness(undefined, false, {
      wakeWord: '你好小能',
      wakeRequired: true,
      asrWakeFallback: true,
    });
    c.handle({ type: 'vad', speaking: true, target: false });
    await vi.advanceTimersByTimeAsync(20);
    c.handle({ type: 'vad', speaking: false, target: false });
    result({ text, final: true });
    await vi.advanceTimersByTimeAsync(2000);
    expect(events.filter((e) => e.type === 'wake-confirmed')).toHaveLength(wakes ? 1 : 0);
    expect(c.history.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(
      wakes ? ['十加十等于多少'] : [],
    );
  });
  it('HTTP ASR 等待现场请求时不误判唤醒失败，结果返回后沿用当前问答流程', async () => {
    vi.useFakeTimers();
    let release!: (response: Response) => void;
    const request = vi.fn(
      (_url: unknown, _init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    vi.stubGlobal('fetch', request);
    const { c, events } = harness(
      undefined,
      false,
      { wakeRequired: true },
      undefined,
      new ParaformerHTTP('http://asr.test/transcribe'),
    );
    c.ingest(Buffer.alloc(3200));
    c.handle({ type: 'wake', source: 'kws' });
    await vi.advanceTimersByTimeAsync(20);
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(3000);
    expect(c.state).toBe('CANDIDATE');
    c.handle({ type: 'wake', source: 'kws' });
    await vi.advanceTimersByTimeAsync(20);
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(false);
    release(Response.json({ text: '你好超宝，请介绍陕投集团。' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(events.some((e) => e.type === 'wake-confirmed')).toBe(true);
    expect(c.history.some((m) => m.role === 'user' && m.content.includes('请介绍陕投集团'))).toBe(
      true,
    );
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });
  it('HTTP ASR 用当前端侧 VAD 分段，讲话时不提前提交，停顿后上传', async () => {
    vi.useFakeTimers();
    const request = vi.fn(async () => Response.json({ text: '请介绍陕投集团。' }));
    vi.stubGlobal('fetch', request);
    const { c } = harness(
      undefined,
      false,
      {},
      undefined,
      new ParaformerHTTP('http://asr.test/transcribe'),
    );
    c.handle({ type: 'vad', speaking: true, target: true });
    c.handle({ type: 'wake', source: 'button' });
    await vi.advanceTimersByTimeAsync(20);
    c.ingest(Buffer.alloc(3200));
    expect(request).not.toHaveBeenCalled();
    c.handle({ type: 'vad', speaking: false, target: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(request).toHaveBeenCalledOnce();
    expect(c.history.some((m) => m.role === 'user' && m.content.includes('请介绍陕投集团'))).toBe(
      true,
    );
  });
  it('旧追问的 ASR 握手延迟失败不能中断新的回答', async () => {
    let rejectOpen: (error: Error) => void = () => {};
    let releaseAnswer: () => void = () => {};
    const hold = new Promise<void>((resolve) => (releaseAnswer = resolve));
    let answerSignal: AbortSignal | undefined;
    const { c, events } = harness(
      {
        async *chat(messages, signal) {
          if (messages.at(-1)?.content === '新问题') {
            answerSignal = signal;
            await hold;
            signal.throwIfAborted();
          }
          yield '有效回答。';
        },
      },
      false,
      {},
      undefined,
      {
        open() {
          return new Promise((_resolve, reject) => (rejectOpen = reject));
        },
      },
    );
    c.handle({ type: 'text', text: '第一个问题' });
    await flush();
    c.handle({ type: 'vad', speaking: true, target: false });
    c.handle({ type: 'text', text: '新问题' });
    await flush();
    rejectOpen(new Error('百炼语音连接失败，请检查网络、地域和密钥。'));
    await flush();
    const aborted = answerSignal?.aborted;
    releaseAnswer();
    await flush();
    expect(aborted).toBe(false);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.filter((e) => e.type === 'done')).toHaveLength(2);
    expect(c.history.at(-1)?.content).toBe('有效回答。');
  });

  it('旧 TTS 延迟报错不能取消新的回答', async () => {
    const { c, events } = harness(
      {
        async *chat(messages, signal) {
          const text = messages.at(-1)!.content;
          if (text === '新问题') await new Promise((r) => setTimeout(r, 120));
          signal.throwIfAborted();
          yield text === '旧问题' ? '旧回答。' : '新回答。';
        },
      },
      true,
      {},
      {
        async *synth(text, signal) {
          if (text.includes('旧'))
            await new Promise((_, reject) =>
              signal.addEventListener(
                'abort',
                () => setTimeout(() => reject(new Error('旧请求取消')), 40),
                { once: true },
              ),
            );
          else yield speech();
        },
      },
    );
    c.handle({ type: 'text', text: '旧问题' });
    await flush();
    c.handle({ type: 'text', text: '新问题' });
    await new Promise((r) => setTimeout(r, 250));
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
    expect(c.history.at(-1)?.content).toBe('新回答。');
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });
  it('清空后不把中断前的助手内容带回新会话', async () => {
    let release: () => void = () => {};
    const wait = new Promise<void>((r) => (release = r));
    const { c, events } = harness(
      {
        async *chat(messages) {
          yield messages.at(-1)?.content === '旧问题' ? '旧回答。' : '新回答。';
          if (messages.at(-1)?.content === '旧问题') await wait;
        },
      },
      true,
    );
    c.handle({ type: 'text', text: '旧问题' });
    await flush();
    const old = events.find((e) => e.type === 'delta');
    if (old?.type === 'delta') c.handle({ type: 'playback', turnId: old.turnId, heardChars: 2 });
    c.handle({ type: 'reset' });
    await flush();
    release();
    c.handle({ type: 'text', text: '新问题' });
    await flush();
    expect(c.history).toEqual([
      { role: 'user', content: '新问题' },
      { role: 'assistant', content: '新回答。' },
    ]);
  });
  it('文字流式回答按句合成并进入追问窗口', async () => {
    const { c, events } = harness(undefined, true);
    c.handle({ type: 'text', text: '你好' });
    await flush();
    expect(c.history).toEqual([
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好。' },
    ]);
    expect(events.some((e) => e.type === 'utterance')).toBe(true);
    expect(events.filter((e) => e.type === 'transcript')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'state', state: 'IDLE' });
  });
  it('唤醒复核失败不调用 LLM', async () => {
    const chat = vi.fn(async function* () {
      yield '错误回答';
    });
    const { c, result, events } = harness({ chat });
    c.handle({ type: 'wake', source: 'kws' });
    await flush();
    result({ text: '你好宝宝', final: true });
    await flush();
    expect(chat).not.toHaveBeenCalled();
    expect(c.state).toBe('CANDIDATE');
    expect(events.some((e) => e.type === 'delta')).toBe(false);
  });
  it('唤醒后带命令只把命令送入上下文', async () => {
    const { c, result } = harness();
    c.handle({ type: 'wake', source: 'kws' });
    await flush();
    result({ text: '你好，超宝，介绍一下自己。', final: true });
    await new Promise((resolve) => setTimeout(resolve, 520));
    expect(c.history[0]).toEqual({ role: 'user', content: '介绍一下自己。' });
  });
  it('播报打断取消请求且只保留听到的文字', async () => {
    let finish: () => void = () => {};
    const wait = new Promise<void>((r) => (finish = r));
    let signal: AbortSignal | undefined;
    const { c, events } = harness(
      {
        async *chat(_messages, s) {
          signal = s;
          yield '这是第一句话。';
          await wait;
          if (!s.aborted) yield '这是第二句话。';
        },
      },
      true,
    );
    c.handle({ type: 'text', text: '说两句话' });
    await flush();
    const delta = events.find((e) => e.type === 'delta');
    expect(delta?.type).toBe('delta');
    c.handle({
      type: 'playback',
      turnId: delta!.type === 'delta' ? delta!.turnId : '',
      heardChars: 2,
    });
    c.handle({ type: 'interrupt', reason: 'stop' });
    finish();
    await flush();
    expect(signal?.aborted).toBe(true);
    expect(c.history).toEqual([
      { role: 'user', content: '说两句话' },
      { role: 'assistant', content: '这是' },
    ]);
    expect(c.state).toBe('IDLE');
    expect(events.some((e) => e.type === 'done')).toBe(false);
  });
  it('未锁定说话人不能免唤醒打断', async () => {
    const { c } = harness();
    c.state = 'SPEAKING';
    c.handle({ type: 'vad', speaking: true, target: false });
    expect(c.state).toBe('SPEAKING');
  });
  it('断句不会在 VAD 仍检测到说话时抢答', async () => {
    const chat = vi.fn(async function* () {
      yield '你好。';
    });
    const { c, result } = harness({ chat });
    c.handle({ type: 'wake', source: 'button' });
    await flush();
    c.handle({ type: 'vad', speaking: true, target: false });
    result({ text: '我还没说完', final: false });
    await new Promise((resolve) => setTimeout(resolve, 520));
    expect(chat).not.toHaveBeenCalled();
    c.handle({ type: 'vad', speaking: false, target: false });
    // 一直没有句末 final：450ms 断句 + 最多 900ms 等句尾后仍按已有文字回答
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(chat).toHaveBeenCalledOnce();
  });
  it('VAD 判停后句末 final 晚到，问题不丢句尾', async () => {
    const chat = vi.fn(async function* () {
      yield '我是超宝。';
    });
    const { c, result, events } = harness({ chat });
    c.handle({ type: 'wake', source: 'button' });
    await flush();
    c.handle({ type: 'vad', speaking: true, target: false });
    result({ text: '你是', final: false });
    c.handle({ type: 'vad', speaking: false, target: false });
    // final 晚于 450ms 断句到达（ASR 断句静音 + 链路延迟）
    await new Promise((resolve) => setTimeout(resolve, 650));
    expect(chat).not.toHaveBeenCalled();
    result({ text: '你是谁？', final: true });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(chat).toHaveBeenCalledOnce();
    expect(events.find((e) => e.type === 'transcript' && e.final)).toMatchObject({
      text: '你是谁？',
    });
    expect(c.history.find((m) => m.role === 'user')?.content).toBe('你是谁？');
  });
  it('投机请求在确认断句后复用，不重复调用 LLM', async () => {
    const chat = vi.fn(async function* () {
      yield '有效回答。';
    });
    const { c, result } = harness({ chat }, false, { speculative: true });
    c.handle({ type: 'wake', source: 'button' });
    await flush();
    result({ text: '完整问题。', final: true });
    await new Promise((r) => setTimeout(r, 520));
    expect(chat).toHaveBeenCalledOnce();
    expect(c.history.at(-1)?.content).toBe('有效回答。');
  });
  it('继续说话立即丢弃投机内容，不输出旧回答', async () => {
    const signals: AbortSignal[] = [];
    const { c, result, events } = harness(
      {
        async *chat(messages, signal) {
          signals.push(signal);
          yield `回答${messages.at(-1)?.content}。`;
        },
      },
      false,
      { speculative: true },
    );
    c.handle({ type: 'wake', source: 'button' });
    await flush();
    result({ text: '第一部分', final: false });
    await new Promise((r) => setTimeout(r, 250));
    expect(events.some((e) => e.type === 'delta')).toBe(false);
    c.handle({ type: 'vad', speaking: true, target: false });
    expect(signals[0]?.aborted).toBe(true);
    result({ text: '完整的新问题。', final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    await new Promise((r) => setTimeout(r, 520));
    expect(
      events
        .filter((e) => e.type === 'delta')
        .map((e) => (e.type === 'delta' ? e.text : ''))
        .join(''),
    ).toBe('回答完整的新问题。。');
  });
  it('过时的语义断句结果不能在恢复说话后抢答', async () => {
    let resolve: (v: boolean) => void = () => {};
    const semantic = new SemanticPolicy({
      async *chat() {
        yield '1';
      },
    });
    vi.spyOn(semantic, 'complete').mockImplementation(() => new Promise((r) => (resolve = r)));
    const chat = vi.fn(async function* () {
      yield '不该输出';
    });
    const { c, result } = harness({ chat }, false, { semantic });
    c.handle({ type: 'wake', source: 'button' });
    await flush();
    result({ text: '还没说完', final: false });
    await new Promise((r) => setTimeout(r, 250));
    c.handle({ type: 'vad', speaking: true, target: false });
    resolve(true);
    await flush();
    expect(chat).not.toHaveBeenCalled();
  });
  it('非目标说话人转写不能触发回答', async () => {
    const chat = vi.fn(async function* () {
      yield '错误响应';
    });
    const { c, result } = harness({ chat });
    c.handle({ type: 'wake', source: 'button' });
    await flush();
    c.handle({ type: 'speaker', locked: true, match: false });
    result({ text: '旁人的问题。', final: true });
    // 整句声纹足够长且明显不像本人
    c.handle({
      type: 'speaker',
      locked: true,
      match: false,
      final: true,
      score: 0.1,
      speechMs: 2000,
    });
    await new Promise((r) => setTimeout(r, 900));
    expect(chat).not.toHaveBeenCalled();
  });
});

describe('宿主流式回答', () => {
  it('业务回答可等待超过两分钟，满十分钟仍未完成才超时', async () => {
    vi.useFakeTimers();
    const { c, events } = harness(undefined, false, { external: true, wakeRequired: true });
    c.handle({ type: 'text', text: '耗时业务问题' });
    await vi.advanceTimersByTimeAsync(120000);
    expect(events.some((e) => e.type === 'question')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(c.state).toBe('THINKING');
    await vi.advanceTimersByTimeAsync(480000 - 1);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(events.filter((e) => e.type === 'error')).toEqual([
      { type: 'error', message: '业务回答超时，请重新提问。' },
    ]);
    expect(c.state).toBe('IDLE');
  });

  it('超过两分钟后正常收到完整业务回答，清除超时计时器', async () => {
    vi.useFakeTimers();
    const { c, events } = harness(undefined, false, { external: true, wakeRequired: true });
    c.handle({ type: 'text', text: '耗时业务问题' });
    await vi.advanceTimersByTimeAsync(180000);
    const question = events.find((e) => e.type === 'question');
    if (question?.type !== 'question') throw new Error('缺少宿主事件');
    c.handle({ type: 'host-answer', turnId: question.turnId, text: '业务回答。', done: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(events.find((e) => e.type === 'done')).toMatchObject({ text: '业务回答。' });
    await vi.advanceTimersByTimeAsync(600000);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('只请求一次宿主问答，未结束就开始合成，并按顺序播完', async () => {
    const llm = {
      chat: vi.fn(async function* () {
        yield '不应调用';
      }),
    };
    const synthesized: string[] = [];
    const { c, events } = harness(
      llm,
      true,
      { external: true },
      {
        async *synth(text) {
          synthesized.push(text);
          yield speech();
        },
      },
    );
    c.handle({ type: 'text', text: '业务问题' });
    await flush();
    const question = events.find((e) => e.type === 'question');
    expect(question?.type).toBe('question');
    if (question?.type !== 'question') throw new Error('缺少宿主事件');
    c.handle({ type: 'host-answer', turnId: question.turnId, text: '第一句话。' });
    await flush();
    expect(synthesized).toEqual(['第一句话。']);
    expect(events.some((e) => e.type === 'done')).toBe(false);
    c.handle({ type: 'host-answer', turnId: question.turnId, text: '第二句话。', done: true });
    await flush();
    expect(synthesized).toEqual(['第一句话。', '第二句话。']);
    expect(events.find((e) => e.type === 'done')).toMatchObject({ text: '第一句话。第二句话。' });
    expect(llm.chat).not.toHaveBeenCalled();
  });

  it('暂停后丢弃旧增量，新一轮不串音、不重复问答', async () => {
    const synthesized: string[] = [];
    const { c, events } = harness(
      undefined,
      true,
      { external: true },
      {
        async *synth(text) {
          synthesized.push(text);
          yield speech();
        },
      },
    );
    c.handle({ type: 'text', text: '旧问题' });
    await flush();
    const old = events.find((e) => e.type === 'question');
    if (old?.type !== 'question') throw new Error('缺少宿主事件');
    c.handle({ type: 'interrupt', reason: 'pause' });
    c.handle({ type: 'host-answer', turnId: old.turnId, text: '不能播放。', done: true });
    c.handle({ type: 'text', text: '新问题' });
    await flush();
    const next = events.filter((e) => e.type === 'question').at(-1);
    if (next?.type !== 'question') throw new Error('缺少新问题');
    c.handle({ type: 'host-answer', turnId: old.turnId, text: '不能串入新回答。' });
    c.handle({ type: 'host-answer', turnId: next.turnId, text: '新回答。', done: true });
    await flush();
    expect(synthesized).toEqual(['新回答。']);
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
  });
});

describe('提交前的受限纠错', () => {
  it('纠错结果同时用于问答、字幕与点位匹配', async () => {
    const chat = vi.fn(async function* () { yield '好的。'; });
    const correct = vi.fn(async (text: string) => text.replace('竹题', '主题'));
    const points = vi.fn();
    const { c, events, result } = harness({ chat }, false, {
      correct,
      onVoiceQuestion: (text: string) => points(text),
    });
    c.handle({ type: 'wake', source: 'button' });
    await flush();
    c.handle({ type: 'vad', speaking: true, target: false });
    result({ text: '打开竹题宣传片', final: true });
    c.handle({ type: 'finish-question' });
    await vi.waitFor(() =>
      expect(events).toContainEqual(expect.objectContaining({ type: 'heard', text: '打开主题宣传片' })),
    );
    await vi.waitFor(() => expect(points).toHaveBeenCalledWith('打开主题宣传片'));
    expect(correct).toHaveBeenCalledWith('打开竹题宣传片');
    const submitted = events.filter(
      (e) => e.type === 'heard' && e.detail === '已提交问答',
    );
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toMatchObject({ text: '打开主题宣传片', final: true });
    await vi.waitFor(() =>
      expect(c.history.find((m) => m.role === 'user')?.content).toBe('打开主题宣传片'),
    );
  });

  it('纠错失败时按原文提问，不阻塞回答', async () => {
    const chat = vi.fn(async function* () { yield '好的。'; });
    const correct = vi.fn(async () => {
      throw new Error('纠错超时');
    });
    const { c, events, result } = harness({ chat }, false, { correct });
    c.handle({ type: 'wake', source: 'button' });
    await flush();
    c.handle({ type: 'vad', speaking: true, target: false });
    result({ text: '打开竹题宣传片', final: true });
    c.handle({ type: 'finish-question' });
    await vi.waitFor(() =>
      expect(events).toContainEqual(expect.objectContaining({ type: 'heard', text: '打开竹题宣传片' })),
    );
    await vi.waitFor(() => expect(chat).toHaveBeenCalled());
  });
});
