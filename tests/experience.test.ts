import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { Conversation } from '../server/engine';
import {
  hasWake,
  isEcho,
  kwsTokens,
  nextSegment,
  stripWake,
  unmatchedPinyin,
} from '../server/audio';
import { FunASR } from '../server/providers/local';
import { DashScopeTTS } from '../server/providers/dashscope';
import { SemanticPolicy } from '../server/semantic';
import type { Providers, Transcript } from '../server/providers/types';
import type { ServerEvent, Message } from '../shared/protocol';
const active: Conversation[] = [];
afterEach(() => {
  active.forEach((c) => c.close());
  active.length = 0;
  vi.useRealTimers();
});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
function harness(
  options: Partial<ConstructorParameters<typeof Conversation>[2]> = {},
  llm?: Providers['llm'],
  tts?: Providers['tts'],
) {
  const events: ServerEvent[] = [];
  const played: number[] = [];
  const opened: { result: (r: Transcript) => void; written: number; closed: boolean }[] = [];
  const p: Providers = {
    demo: false,
    asr: {
      async open(onResult) {
        const entry = { result: onResult, written: 0, closed: false };
        opened.push(entry);
        return {
          write(pcm) {
            entry.written += pcm.length;
          },
          finish() {},
          close() {
            entry.closed = true;
          },
        };
      },
    },
    llm: llm ?? {
      async *chat() {
        yield '好的。';
      },
    },
    tts: tts ?? {
      async *synth() {
        yield Buffer.alloc(960);
      },
    },
  };
  const c = new Conversation(
    p,
    (e) => events.push(e),
    { wakeWord: '你好超宝', followupMs: 8000, ...options },
    {
      async write(pcm) {
        played.push(pcm.length);
      },
      async drain() {},
      clear() {},
    },
  );
  active.push(c);
  return { c, events, opened, played };
}
describe('唤醒词拼音匹配', () => {
  it('同音 / 近音字也能通过复核', () => {
    for (const text of ['你好超宝', '你好，潮宝。', '你好朝保', '李好超宝', '你好超宝介绍一下'])
      expect(hasWake(text, '你好超宝')).toBe(true);
  });
  it('不同音节不能通过复核', () => {
    for (const text of ['你好宝宝', '你好', '超宝你好', '你好小宝'])
      expect(hasWake(text, '你好超宝')).toBe(false);
  });
  it('本地唤醒已命中时，复核容忍一个音节听错或漏字', () => {
    for (const text of ['我好超宝', '你要超宝', '好超宝', '你超宝，几点了'])
      expect(hasWake(text, '你好超宝', true)).toBe(true);
    for (const text of ['我好超宝', '好超宝']) expect(hasWake(text, '你好超宝')).toBe(false);
  });
  it('宽松复核仍要求“超宝”两个音节完全对上', () => {
    for (const text of ['超宝', '你好宝宝', '超宝你好', '你好小宝', '我想超市'])
      expect(hasWake(text, '你好超宝', true)).toBe(false);
  });
  it('去唤醒词也能处理听错一个字的情况', () => {
    expect(stripWake('好超宝，明天会下雨吗', '你好超宝')).toBe('明天会下雨吗');
    expect(stripWake('我好超宝介绍一下', '你好超宝')).toBe('介绍一下');
  });
  it('按拼音定位并去掉唤醒词', () => {
    expect(stripWake('你好潮宝，明天会下雨吗', '你好超宝')).toBe('明天会下雨吗');
  });
});
describe('回声与分句', () => {
  it('识别出正在播报内容的回声', () => {
    expect(isEcho('今天天气晴', '今天天气晴朗，适合出门。')).toBe(true);
    expect(isEcho('帮我查一下快递', '今天天气晴朗，适合出门。')).toBe(false);
  });
  it('首段遇到逗号尽早切出，之后按整句切', () => {
    // 逗号前不足 6 个字时不切，避免首段过碎
    expect(nextSegment('好的，我来帮你查一下', true)).toBeUndefined();
    expect(nextSegment('今天北京晴转多云，最高气温', true)).toBe('今天北京晴转多云，');
    expect(nextSegment('今天北京晴转多云，最高气温', false)).toBeUndefined();
    expect(nextSegment('好的。接下来', true)).toBe('好的。');
  });
});
describe('打断、追问与播报体验', () => {
  it('免唤醒打断确认后沿用同一识别流，不重开连接也不重复文字', async () => {
    let release: () => void = () => {};
    const hold = new Promise<void>((r) => (release = r));
    const { c, events, opened } = harness(
      {},
      {
        async *chat(_m, signal) {
          yield '这是一段比较长的回答。';
          await hold;
          signal.throwIfAborted();
        },
      },
    );
    c.handle({ type: 'text', text: '讲个故事' });
    await wait(20);
    expect(c.state).toBe('SPEAKING');
    c.handle({ type: 'speaker', locked: true, match: true });
    c.handle({ type: 'vad', speaking: true, target: true });
    await wait(20);
    expect(opened).toHaveLength(1);
    opened[0].result({ text: '帮我查一下天气', final: true });
    await wait(20);
    expect(c.state).toBe('LISTENING');
    expect(events.some((e) => e.type === 'interrupted')).toBe(true);
    expect(opened).toHaveLength(1);
    expect(opened[0].closed).toBe(false);
    c.handle({ type: 'vad', speaking: false, target: true });
    await wait(520);
    // 打断时还没播出任何字，不写入助手回复；新问题只出现一次
    expect(c.history.at(-1)).toEqual({ role: 'user', content: '帮我查一下天气' });
    expect(c.history.filter((m) => m.content === '帮我查一下天气')).toHaveLength(1);
    expect(opened).toHaveLength(1);
    release();
  });
  it('播报内容的回声不会被当成打断', async () => {
    let release: () => void = () => {};
    const hold = new Promise<void>((r) => (release = r));
    const { c, opened } = harness(
      {},
      {
        async *chat(_m, signal) {
          yield '今天天气晴朗，适合出门。';
          await hold;
          signal.throwIfAborted();
        },
      },
    );
    c.handle({ type: 'text', text: '天气' });
    await wait(20);
    c.handle({ type: 'speaker', locked: true, match: true });
    c.handle({ type: 'vad', speaking: true, target: true });
    await wait(20);
    opened[0].result({ text: '今天天气晴朗', final: false });
    await wait(20);
    expect(c.state).toBe('SPEAKING');
    release();
  });
  it('追问时回放从开口前开始，不截掉句首', async () => {
    const { c, opened } = harness();
    c.handle({ type: 'text', text: '你好' });
    await wait(30);
    c.handle({ type: 'speaker', locked: true, match: true });
    for (let i = 0; i < 100; i++) c.ingest(Buffer.alloc(640)); // 2 秒音频
    // 已锁定声纹也不等声纹确认，开口即开始识别
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(20);
    expect(c.state).toBe('LISTENING');
    // 至少回放 0.7s，覆盖 VAD 的 300ms 前置判定和句首
    expect(opened[0].written).toBeGreaterThanOrEqual(0.7 * 32000);
  });
  it('未锁定声纹时也能免唤醒追问', async () => {
    const { c } = harness();
    c.handle({ type: 'text', text: '你好' });
    await wait(30);
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(20);
    expect(c.state).toBe('LISTENING');
  });
  it('追问判断超时默认作答，不再要求点按', async () => {
    const semantic = new SemanticPolicy({
      async *chat() {
        yield '1';
      },
    });
    vi.spyOn(semantic, 'complete').mockResolvedValue(true);
    vi.spyOn(semantic, 'directed').mockRejectedValue(new Error('timeout'));
    const chat = vi.fn(async function* () {
      yield '好的。';
    });
    const { c, opened } = harness({ semantic }, { chat });
    c.handle({ type: 'text', text: '你好' });
    await wait(30);
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(20);
    opened[0].result({ text: '那明天呢', final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    await wait(400);
    expect(chat).toHaveBeenCalledTimes(2);
  });
  it('下一句在上一句播放时已开始合成', async () => {
    const started: string[] = [];
    let playing: () => void = () => {};
    const firstPlayed = new Promise<void>((r) => (playing = r));
    const events: ServerEvent[] = [];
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
            yield '第一句话。第二句话。';
          },
        },
        tts: {
          async *synth(text) {
            started.push(text);
            yield Buffer.alloc(960);
          },
        },
      },
      (e) => events.push(e),
      { wakeWord: '你好超宝', followupMs: 8000 },
      {
        async write() {
          // 第一句播放被“卡住”，期间第二句应已开始合成。
          if (started.length && !events.some((e) => e.type === 'alignment')) await firstPlayed;
        },
        async drain() {},
        clear() {},
      },
    );
    active.push(c);
    c.handle({ type: 'text', text: '说两句' });
    await wait(30);
    expect(started).toEqual(['第一句话。', '第二句话。']);
    playing();
    await wait(30);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });
});
describe('本地 FunASR 结果归一', () => {
  it('2pass-online 增量片段累加，2pass-offline 整句替换并结束', async () => {
    const server = new WebSocketServer({ port: 0 });
    const port = await new Promise<number>((r) =>
      server.on('listening', () => r((server.address() as { port: number }).port)),
    );
    server.on('connection', (ws) => {
      ws.once('message', () => {
        ws.send(JSON.stringify({ mode: '2pass-online', text: '你好' }));
        ws.send(JSON.stringify({ mode: '2pass-online', text: '超宝' }));
        ws.send(JSON.stringify({ mode: '2pass-offline', text: '你好，超宝。' }));
      });
    });
    const results: Transcript[] = [];
    const asr = new FunASR(`ws://127.0.0.1:${port}`, { 超宝: 20 });
    const stream = await asr.open(
      (r) => results.push(r),
      () => {},
      new AbortController().signal,
    );
    await wait(100);
    stream.close();
    server.close();
    expect(results).toEqual([
      { text: '你好', final: false },
      { text: '你好超宝', final: false },
      { text: '你好，超宝。', final: true },
    ]);
  });
});
describe('追问灵敏度', () => {
  it('已锁定声纹时短句追问不等声纹，直接识别并作答', async () => {
    const { c, opened, events } = harness();
    c.handle({ type: 'text', text: '今天天气' });
    await wait(30);
    c.handle({ type: 'speaker', locked: true, match: true });
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(20);
    expect(c.state).toBe('LISTENING');
    opened[0].result({ text: '那明天呢', final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    // 短句声纹分数不可靠：不拒绝
    c.handle({
      type: 'speaker',
      locked: true,
      match: false,
      final: true,
      score: 0.3,
      speechMs: 600,
    });
    await wait(1000);
    expect(c.history.some((m) => m.role === 'user' && m.content === '那明天呢')).toBe(true);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });
  it('明显是他人的长句追问被忽略，但追问窗口保留', async () => {
    const { c, opened, events } = harness();
    c.handle({ type: 'text', text: '今天天气' });
    await wait(30);
    c.handle({ type: 'speaker', locked: true, match: true });
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(20);
    opened[0].result({ text: '妈你看到我的钥匙了吗', final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    c.handle({
      type: 'speaker',
      locked: true,
      match: false,
      final: true,
      score: 0.1,
      speechMs: 2000,
    });
    await wait(1000);
    expect(c.history.some((m) => m.content === '妈你看到我的钥匙了吗')).toBe(false);
    expect(c.state).toBe('IDLE');
    const last = events.filter((e) => e.type === 'state').at(-1) as { followupUntil?: number };
    expect(last.followupUntil ?? 0).toBeGreaterThan(Date.now());
    // 本人随后追问仍然生效
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(20);
    expect(c.state).toBe('LISTENING');
  });
  it('追问窗口到期时正在说的话不会被丢弃', async () => {
    const { c, opened } = harness({ followupMs: 300 });
    c.handle({ type: 'text', text: '你好' });
    await wait(250);
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(200); // 窗口已过期，用户还在说
    opened[0].result({ text: '再讲一个笑话吧', final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    await wait(800);
    expect(c.history.some((m) => m.content === '再讲一个笑话吧')).toBe(true);
  });
  it('播报结束后的残余回声不会被当成追问', async () => {
    const { c, opened } = harness(
      {},
      {
        async *chat() {
          yield '今天北京晴朗，适合出门。';
        },
      },
    );
    c.handle({ type: 'text', text: '天气' });
    await wait(30);
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(20);
    opened[0].result({ text: '适合出门', final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    await wait(800);
    expect(c.history.filter((m) => m.role === 'user')).toHaveLength(1);
  });
});
describe('唤醒应答', () => {
  const wakeOnly = async (text: string, opts = {}) => {
    const h = harness({ wakeAck: ['我在'], ...opts });
    h.c.handle({ type: 'wake', source: 'kws' });
    await wait(20);
    h.opened[0].result({ text, final: false });
    return h;
  };
  it('只说唤醒词时先应答“我在”，不播提示音', async () => {
    const { events, played } = await wakeOnly('你好超宝');
    expect(events.find((e) => e.type === 'wake-confirmed')).toMatchObject({ chime: false });
    await wait(400);
    expect(events.some((e) => e.type === 'ack' && e.text === '我在')).toBe(true);
    expect(played.length).toBeGreaterThan(0);
  });
  it('唤醒词后直接说命令（一句话直达）也应答“我在”，再回答命令', async () => {
    const { events } = await wakeOnly('你好超宝明天天气怎么样');
    await wait(1800);
    const ack = events.findIndex((e) => e.type === 'ack' && e.text === '我在');
    expect(ack).toBeGreaterThanOrEqual(0);
    // 回答的语音排在应答之后
    expect(events.findIndex((e) => e.type === 'utterance')).toBeGreaterThan(ack);
  });
  it('唤醒后用户马上接着说：等用户说完再应答，不盖住用户的话', async () => {
    const { c, events } = await wakeOnly('你好超宝');
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(400);
    expect(events.some((e) => e.type === 'ack')).toBe(false);
    c.handle({ type: 'vad', speaking: false, target: false });
    await wait(400);
    expect(events.some((e) => e.type === 'ack' && e.text === '我在')).toBe(true);
  });
  it('点按唤醒也应答“我在”', async () => {
    const { c, events } = harness({ wakeAck: ['我在'] });
    c.handle({ type: 'wake', source: 'button' });
    await wait(400);
    expect(events.some((e) => e.type === 'ack' && e.text === '我在')).toBe(true);
  });
  it('应答的回声不会混进用户的话', async () => {
    const { c, opened } = await wakeOnly('你好超宝');
    await wait(400);
    opened[0].result({ text: '你好超宝。我在，帮我查一下快递', final: true });
    await wait(700);
    expect(c.history.find((m) => m.role === 'user')?.content).toBe('帮我查一下快递');
  });
  it('未配置应答时改用提示音', async () => {
    const { events } = await wakeOnly('你好超宝', { wakeAck: [] });
    await wait(400);
    expect(events.find((e) => e.type === 'wake-confirmed')).toMatchObject({ chime: true });
    expect(events.some((e) => e.type === 'ack')).toBe(false);
  });
});
describe('说一半想一想不抢答', () => {
  const woke = async (opts = {}) => {
    const asked: string[] = [];
    const h = harness(
      { incompleteMs: 1200, ...opts },
      {
        async *chat(messages) {
          asked.push(messages.at(-1)!.content);
          yield '好的。';
        },
      },
    );
    h.c.handle({ type: 'wake', source: 'button' });
    await wait(20);
    return { ...h, asked };
  };
  it('“帮我查询”后停顿思考，接着说的内容并入同一句', async () => {
    const { c, opened, asked } = await woke();
    c.handle({ type: 'vad', speaking: true, target: false });
    opened[0].result({ text: '帮我查询。', final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    await wait(900);
    expect(asked).toEqual([]);
    expect(c.state).toBe('LISTENING');
    c.handle({ type: 'vad', speaking: true, target: false });
    opened[0].result({ text: 'A01的库存', final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    await wait(500);
    expect(asked).toEqual(['帮我查询。A01的库存']);
  });
  it('只说了“帮我查询”就不再说话，等够停顿后照常回答', async () => {
    const { c, opened, asked } = await woke();
    opened[0].result({ text: '帮我查询', final: true });
    await wait(900);
    expect(asked).toEqual([]);
    await wait(500);
    expect(asked).toEqual(['帮我查询']);
  });
  it('完整的问题照常快速断句', async () => {
    const { opened, asked } = await woke();
    opened[0].result({ text: '帮我查询A01的库存', final: true });
    await wait(400);
    expect(asked).toEqual(['帮我查询A01的库存']);
  });
});
describe('回答中需要唤醒打断（WAKE_REQUIRED）', () => {
  it('回答结束开放限时续问，未攒够声纹的短句也能先开始识别', async () => {
    const { c, events, opened } = harness({ wakeRequired: true, followupMs: 10000 });
    c.handle({ type: 'text', text: '天气' });
    await wait(50);
    expect(c.state).toBe('IDLE');
    const state = events.filter((e) => e.type === 'state').at(-1);
    if (state?.type !== 'state') throw new Error('未下发回答后的状态');
    expect(state.followupUntil).toBeGreaterThan(Date.now() + 9000);
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(20);
    expect(opened).toHaveLength(1);
    expect(c.state).toBe('LISTENING');
  });
  it('回答中本人开口不打断', async () => {
    let signal: AbortSignal | undefined;
    const { c, opened } = harness(
      { wakeRequired: true },
      {
        async *chat(_m, s) {
          signal = s;
          yield '从前有座山。';
          await new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason)));
        },
      },
    );
    c.handle({ type: 'text', text: '讲个故事' });
    await wait(20);
    c.handle({ type: 'speaker', locked: true, match: true });
    c.handle({ type: 'vad', speaking: true, target: true });
    await wait(20);
    expect(opened).toHaveLength(0);
    expect(signal?.aborted).toBe(false);
    expect(c.state).toBe('SPEAKING');
  });
  it('回答中的噪声唤醒候选未通过 ASR 复核时，原回答继续播放', async () => {
    const { c, events } = harness(
      { wakeRequired: true, wakeAck: ['我在'] },
      {
        async *chat(_m, s) {
          yield '从前有座山。';
          await new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason)));
        },
      },
    );
    c.handle({ type: 'text', text: '讲个故事' });
    await wait(20);
    c.handle({ type: 'wake', source: 'kws' });
    await wait(20);
    expect(events.some((e) => e.type === 'interrupted')).toBe(false);
    await wait(2700);
    expect(c.state).toBe('SPEAKING');
    expect(events.filter((e) => e.type === 'state').at(-1)).toMatchObject({ followupUntil: 0 });
  });
});
describe('思考中声纹续问与关键词打断', () => {
  const thinking = async (question = '帮我查询') => {
    let signal: AbortSignal | undefined;
    const asked: string[] = [];
    const contexts: string[][] = [];
    const h = harness(
      { wakeAck: ['我在'] },
      {
        async *chat(messages, s) {
          asked.push(messages.at(-1)!.content);
          contexts.push(messages.filter((m) => m.role !== 'system').map((m) => m.content));
          if (asked.length > 1) {
            yield '好的。';
            return;
          }
          signal = s;
          await new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason)));
        },
      },
    );
    h.c.handle({ type: 'text', text: question });
    await wait(20);
    expect(h.c.state).toBe('THINKING');
    h.c.handle({ type: 'speaker', locked: true, match: true });
    return { ...h, asked, contexts, aborted: () => !!signal?.aborted };
  };
  it('本人开口说新内容：停止思考，丢掉刚才的问题，只回答新说的话', async () => {
    const { c, opened, asked, contexts, aborted } = await thinking();
    c.handle({ type: 'vad', speaking: true, target: true });
    await wait(20);
    expect(opened).toHaveLength(1);
    opened[0].result({ text: 'A01的库存', final: true });
    await wait(20);
    expect(aborted()).toBe(true);
    expect(c.state).toBe('LISTENING');
    c.handle({ type: 'vad', speaking: false, target: true });
    await wait(600);
    expect(asked.at(-1)).toBe('A01的库存');
    expect(contexts.at(-1)).toEqual(['A01的库存']);
  });
  it('本人说唤醒词：停止思考并应答“我在”，不再回答刚才的问题', async () => {
    const { c, events, opened, contexts, aborted } = await thinking('讲个故事');
    c.handle({ type: 'vad', speaking: true, target: true });
    await wait(20);
    opened[0].result({ text: '你好超宝', final: false });
    c.handle({ type: 'vad', speaking: false, target: true });
    await wait(400);
    expect(aborted()).toBe(true);
    expect(events.some((e) => e.type === 'ack' && e.text === '我在')).toBe(true);
    opened[0].result({ text: '你好超宝。查一下快递', final: true });
    await wait(600);
    expect(contexts.at(-1)).toEqual(['查一下快递']);
  });
  it('附和声（嗯、好）不打断思考', async () => {
    const { c, opened, aborted } = await thinking();
    c.handle({ type: 'vad', speaking: true, target: true });
    await wait(20);
    opened[0].result({ text: '嗯', final: true });
    await wait(20);
    expect(aborted()).toBe(false);
    expect(c.state).toBe('THINKING');
  });
  it('不是本人（声纹未匹配）说话不打断思考', async () => {
    const { c, opened, aborted } = await thinking();
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(20);
    expect(opened).toHaveLength(0);
    expect(aborted()).toBe(false);
  });
  it('思考中点击打断立即取消回答并恢复聆听', async () => {
    const { c, aborted } = await thinking();
    c.handle({ type: 'interrupt', reason: 'stop' });
    await wait(20);
    expect(aborted()).toBe(true);
    expect(c.state).toBe('LISTENING');
  });
});
describe('回答中再次唤醒', () => {
  /** 一段放不完的回答：hold 不释放就一直处于播报中。 */
  const answering = async (opts = {}) => {
    let signal: AbortSignal | undefined;
    const asked: string[] = [];
    const contexts: string[][] = [];
    const h = harness(
      { wakeAck: ['我在'], rewakeAck: ['你好'], ...opts },
      {
        async *chat(messages, s) {
          const q = messages.at(-1)!.content;
          asked.push(q);
          contexts.push(messages.filter((m) => m.role !== 'system').map((m) => m.content));
          if (q !== '讲个故事') {
            yield '新回答。';
            return;
          }
          signal = s;
          yield '从前有座山，山里有座庙。';
          await new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason)));
        },
      },
    );
    h.c.handle({ type: 'text', text: '讲个故事' });
    await wait(20);
    expect(h.c.state).toBe('SPEAKING');
    return { ...h, asked, contexts, aborted: () => !!signal?.aborted };
  };
  it('本地候选先复核，只有 ASR 确认唤醒后才停止原回答', async () => {
    const { c, events, opened, aborted } = await answering();
    c.handle({ type: 'wake', source: 'kws' });
    await wait(20);
    expect(aborted()).toBe(false);
    expect(events.some((e) => e.type === 'interrupted')).toBe(false);
    expect(c.state).toBe('SPEAKING');
    opened[0].result({ text: '你好超宝', final: true });
    await wait(20);
    expect(aborted()).toBe(true);
    expect(events.some((e) => e.type === 'interrupted')).toBe(true);
    expect(c.state).toBe('LISTENING');
  });
  it('复核没通过：不停止回答，也不开追问窗口', async () => {
    const { c, events, aborted } = await answering();
    c.handle({ type: 'wake', source: 'kws' });
    await wait(2700);
    expect(c.state).toBe('SPEAKING');
    expect(aborted()).toBe(false);
    const last = events.filter((e) => e.type === 'state').at(-1);
    expect(last).toMatchObject({ state: 'SPEAKING', followupUntil: 0 });
    expect(events.some((e) => e.type === 'ack')).toBe(false);
  });
  it.each(['别说了', '暂停', '下一个'] as const)(
    '“%s”端侧误报不停止，ASR 确认后才执行',
    async (keyword) => {
      const { c, opened, events, aborted } = await answering();
      vi.useFakeTimers();
      c.handle({ type: 'keyword', keyword });
      await vi.advanceTimersByTimeAsync(20);
      expect(aborted()).toBe(false);
      opened[0].result({ text: '旁边有人咳嗽', final: true });
      await vi.advanceTimersByTimeAsync(2600);
      expect(c.state).toBe('SPEAKING');
      expect(aborted()).toBe(false);
      expect(events.some((e) => e.type === 'interrupted')).toBe(false);
      c.handle({ type: 'keyword', keyword });
      await vi.advanceTimersByTimeAsync(20);
      opened[1].result({ text: keyword, final: true });
      await vi.advanceTimersByTimeAsync(20);
      expect(aborted()).toBe(true);
      expect(events.some((e) => e.type === 'interrupted')).toBe(true);
    },
  );
  it('只说唤醒词：停止回答并应答，接着回答用户的新问题，不再回答之前的问题', async () => {
    const { c, events, opened, asked, contexts, aborted } = await answering();
    c.handle({ type: 'wake', source: 'kws' });
    await wait(20);
    opened[0].result({ text: '你好超宝', final: false });
    await wait(20);
    expect(aborted()).toBe(true);
    expect(c.state).toBe('LISTENING');
    expect(events.some((e) => e.type === 'interrupted')).toBe(true);
    await wait(400);
    expect(events.filter((e) => e.type === 'ack').map((e) => e.type === 'ack' && e.text)).toEqual([
      '你好',
    ]);
    opened[0].result({ text: '你好超宝。你好，帮我查一下快递', final: true });
    await wait(700);
    expect(asked.at(-1)).toBe('帮我查一下快递');
    // 被打断的问题和半句回答整轮移出上下文
    expect(contexts.at(-1)).toEqual(['帮我查一下快递']);
    expect(c.history.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      '帮我查一下快递',
    ]);
  });
  it('唤醒词后直接接新问题：停止回答，应答后直接回答新问题', async () => {
    const { c, events, opened, asked, contexts, aborted } = await answering();
    c.handle({ type: 'wake', source: 'kws' });
    await wait(20);
    opened[0].result({ text: '你好超宝明天天气怎么样', final: true });
    await wait(20);
    expect(aborted()).toBe(true);
    await wait(700);
    expect(events.some((e) => e.type === 'ack' && e.text === '你好')).toBe(true);
    expect(asked.at(-1)).toBe('明天天气怎么样');
    expect(contexts.at(-1)).toEqual(['明天天气怎么样']);
  });
  it('点按唤醒打断：应答并且不再回答之前的问题', async () => {
    const { c, events, opened, contexts, aborted } = await answering();
    c.handle({ type: 'wake', source: 'button' });
    await wait(400);
    expect(aborted()).toBe(true);
    expect(events.some((e) => e.type === 'ack' && e.text === '你好')).toBe(true);
    opened.at(-1)!.result({ text: '查一下快递', final: true });
    await wait(500);
    expect(contexts.at(-1)).toEqual(['查一下快递']);
  });
  it('思考中（还没出声）再次唤醒同样停止并应答', async () => {
    let signal: AbortSignal | undefined;
    const { c, events, opened } = harness(
      { wakeAck: ['我在'], rewakeAck: ['你好'] },
      {
        async *chat(_m, s) {
          signal = s;
          await new Promise((_, reject) => s.addEventListener('abort', () => reject(s.reason)));
        },
      },
    );
    c.handle({ type: 'text', text: '讲个故事' });
    await wait(20);
    expect(c.state).toBe('THINKING');
    c.handle({ type: 'wake', source: 'kws' });
    await wait(20);
    opened[0].result({ text: '你好超宝', final: false });
    await wait(400);
    expect(signal?.aborted).toBe(true);
    expect(c.state).toBe('LISTENING');
    expect(events.some((e) => e.type === 'ack' && e.text === '你好')).toBe(true);
  });
  it('免唤醒打断先停了回答、随后才认出唤醒词：按再次唤醒应答，晚到的本地唤醒不重复复核', async () => {
    const { c, events, opened, aborted } = await answering();
    c.handle({ type: 'speaker', locked: true, match: true });
    c.handle({ type: 'vad', speaking: true, target: true });
    await wait(20);
    expect(opened).toHaveLength(1);
    opened[0].result({ text: '你好', final: false });
    await wait(20);
    expect(aborted()).toBe(true);
    opened[0].result({ text: '你好超宝', final: false });
    c.handle({ type: 'wake', source: 'kws' });
    c.handle({ type: 'vad', speaking: false, target: true });
    await wait(500);
    expect(opened).toHaveLength(1);
    expect(events.filter((e) => e.type === 'wake-confirmed')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'ack').map((e) => e.type === 'ack' && e.text)).toEqual([
      '你好',
    ]);
    expect(c.state).toBe('LISTENING');
  });
  it('本地唤醒先到、识别结果后到：沿用打断的识别流确认', async () => {
    const { c, events, opened } = await answering();
    c.handle({ type: 'speaker', locked: true, match: true });
    c.handle({ type: 'vad', speaking: true, target: true });
    await wait(20);
    opened[0].result({ text: '你好', final: false });
    await wait(20);
    c.handle({ type: 'wake', source: 'kws' });
    await wait(20);
    // 本地唤醒命中过，识别听错一个字也能确认
    opened[0].result({ text: '你号超宝', final: false });
    c.handle({ type: 'vad', speaking: false, target: true });
    await wait(500);
    expect(opened).toHaveLength(1);
    expect(events.some((e) => e.type === 'ack' && e.text === '你好')).toBe(true);
  });
  it('未配置 REWAKE_ACK 时沿用唤醒应答', async () => {
    const { c, events, opened } = await answering({ rewakeAck: [] });
    c.handle({ type: 'wake', source: 'kws' });
    await wait(20);
    opened[0].result({ text: '你好超宝', final: false });
    await wait(400);
    expect(events.some((e) => e.type === 'ack' && e.text === '我在')).toBe(true);
  });
  it('普通免唤醒打断不受影响，不应答', async () => {
    const { c, events, opened, asked } = await answering();
    c.handle({ type: 'speaker', locked: true, match: true });
    c.handle({ type: 'vad', speaking: true, target: true });
    await wait(20);
    opened[0].result({ text: '帮我查一下天气', final: true });
    c.handle({ type: 'vad', speaking: false, target: true });
    await wait(700);
    expect(events.some((e) => e.type === 'ack' || e.type === 'wake-confirmed')).toBe(false);
    expect(asked.at(-1)).toBe('帮我查一下天气');
  });
});
describe('百炼 TTS 预热连接', () => {
  it('预热连接被服务端判为空闲超时（InvalidParameter）时，换新连接重试且不报错', async () => {
    const server = new WebSocketServer({ port: 0 });
    let connections = 0;
    server.on('connection', (ws) => {
      const index = ++connections;
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        const id = msg.header.task_id;
        if (msg.header.action === 'run-task') {
          if (index === 1)
            ws.send(
              JSON.stringify({
                header: {
                  event: 'task-failed',
                  task_id: id,
                  error_code: 'InvalidParameter',
                  error_message: 'request timeout after 23 seconds.',
                },
              }),
            );
          else ws.send(JSON.stringify({ header: { event: 'task-started', task_id: id } }));
        } else if (msg.header.action === 'finish-task') {
          ws.send(Buffer.alloc(960));
          ws.send(JSON.stringify({ header: { event: 'task-finished', task_id: id } }));
        }
      });
    });
    await new Promise((r) => server.once('listening', r));
    const port = (server.address() as { port: number }).port;
    const tts = new DashScopeTTS(`ws://127.0.0.1:${port}`, 'k', 'cosyvoice-v2', 'v');
    tts.warm();
    await wait(50);
    let bytes = 0;
    for await (const pcm of tts.synth('你好。', new AbortController().signal)) bytes += pcm.length;
    expect(bytes).toBe(960);
    expect(connections).toBeGreaterThanOrEqual(2);
    tts.close();
    server.close();
  });
});
describe('没唤醒时打印听到的内容（WAKE_MISS_LOG）', () => {
  it('待机时开口但端侧唤醒没命中：单独识别并写日志，不触发对话', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { c, opened, events } = harness({ missLog: true, wakeRequired: true });
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(10);
    expect(opened).toHaveLength(1);
    opened[0].result({ text: '你好朝宝', final: false });
    opened[0].result({ text: '你好朝宝，几点了', final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    await wait(1600);
    expect(opened[0].closed).toBe(true);
    expect(c.state).toBe('IDLE');
    expect(events.some((e) => e.type === 'transcript' && e.text)).toBe(false);
    const line = log.mock.calls.map((a) => String(a[0])).find((m) => m.includes('未唤醒'));
    expect(line).toContain('待机时未唤醒，听到：“你好朝宝，几点了”');
    expect(line).toContain('端侧唤醒没命中');
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'heard',
          final: true,
          source: 'standby',
          detail: expect.stringContaining('端侧唤醒未命中'),
        }),
      ]),
    );
    log.mockRestore();
  });
  it('旁听期间端侧唤醒命中：旁听作废不写日志，按正常唤醒复核', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { c, opened } = harness({ missLog: true });
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(10);
    opened[0].result({ text: '你好超宝', final: false });
    c.handle({ type: 'wake', source: 'kws' });
    await wait(20);
    expect(opened[0].closed).toBe(true);
    expect(opened).toHaveLength(2);
    expect(c.state).toBe('CANDIDATE');
    c.handle({ type: 'vad', speaking: false, target: false });
    await wait(1600);
    expect(log.mock.calls.some((a) => String(a[0]).includes('未唤醒'))).toBe(false);
    log.mockRestore();
  });
  it('普通说话不含唤醒词：只记听到的内容', async () => {
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    const { c, opened } = harness({ missLog: true });
    c.handle({ type: 'vad', speaking: true, target: false });
    await wait(10);
    opened[0].result({ text: '今天吃什么', final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    await wait(1600);
    const line = log.mock.calls.map((a) => String(a[0])).find((m) => m.includes('未唤醒'));
    expect(line).toBe('[wake] 待机时未唤醒，听到：“今天吃什么”');
    log.mockRestore();
  });
});
describe('现场近音与 ASR 待机兜底', () => {
  const options = {
    wakeWord: '你好小能',
    wakeAliases: [
      '你好小德',
      '你好小头',
      '你好小涛',
      '你好小龙',
      '你好小度',
      '你好小哥',
      '你好小农',
      '你好小刀',
      '你好小何',
      '小能小能',
      '小德小德',
      '小头小头',
      '小涛小涛',
      '小龙小龙',
      '小度小度',
      '小哥小哥',
      '小农小农',
      '小刀小刀',
      '小何小何',
    ],
    missLog: true,
    asrWakeFallback: true,
    wakeRequired: true,
  };
  it.each(['你好小能', ...options.wakeAliases])(
    '没有 KWS 命中时，%s 的整句识别可唤醒；晚到的 KWS 不重复应答',
    async (text) => {
      vi.useFakeTimers();
      const { c, opened, events } = harness(options);
      c.handle({ type: 'vad', speaking: true, target: false });
      await vi.advanceTimersByTimeAsync(10);
      c.handle({ type: 'vad', speaking: false, target: false });
      opened[0].result({ text, final: true });
      await vi.advanceTimersByTimeAsync(20);
      expect(c.state).toBe('LISTENING');
      expect(events.filter((e) => e.type === 'wake-confirmed')).toHaveLength(1);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'heard',
            final: true,
            detail: expect.stringContaining('兜底已唤醒'),
          }),
        ]),
      );
      c.handle({ type: 'wake', source: 'kws' });
      await vi.advanceTimersByTimeAsync(20);
      expect(events.filter((e) => e.type === 'wake-confirmed')).toHaveLength(1);
      expect(opened).toHaveLength(2);
      expect(events.some((e) => e.type === 'delta')).toBe(false);
    },
  );
  it.each([
    '你好小王',
    '你好小啊',
    '你好小朋友',
    '你好像',
    '今天吃什么',
    '他说你好小德没有反应',
    '小头',
    '小能',
    '他说小能小能没有反应',
    '你好',
  ])('普通文字或转述“%s”不会兜底唤醒', async (text) => {
    vi.useFakeTimers();
    const { c, opened, events } = harness(options);
    c.handle({ type: 'vad', speaking: true, target: false });
    await vi.advanceTimersByTimeAsync(10);
    opened[0].result({ text, final: true });
    c.handle({ type: 'vad', speaking: false, target: false });
    await vi.advanceTimersByTimeAsync(1700);
    expect(c.state).toBe('IDLE');
    expect(events.some((e) => e.type === 'wake-confirmed' || e.type === 'delta')).toBe(false);
  });
  it('兜底保留唤醒词后面的整句问题，去掉别名后只回答一次', async () => {
    vi.useFakeTimers();
    const asked: Message[][] = [];
    const { c, opened, events } = harness(options, {
      async *chat(messages) {
        asked.push(messages);
        yield '可以查询集团业务。';
      },
    });
    c.handle({ type: 'vad', speaking: true, target: false });
    await vi.advanceTimersByTimeAsync(10);
    c.handle({ type: 'vad', speaking: false, target: false });
    opened[0].result({ text: '你好小头，请介绍陕投集团', final: true });
    await vi.advanceTimersByTimeAsync(400);
    expect(asked).toHaveLength(1);
    expect(asked[0].at(-1)?.content).toBe('请介绍陕投集团');
    expect(events.filter((e) => e.type === 'wake-confirmed')).toHaveLength(1);
  });
  it('未结束的临时识别不自动唤醒，关闭兜底时仍然只记录', async () => {
    vi.useFakeTimers();
    for (const extra of [{ asrWakeFallback: false }, { asrWakeFallback: true }]) {
      const { c, opened, events } = harness({ ...options, ...extra });
      c.handle({ type: 'vad', speaking: true, target: false });
      await vi.advanceTimersByTimeAsync(10);
      opened[0].result({ text: '你好小德', final: !extra.asrWakeFallback });
      c.handle({ type: 'vad', speaking: false, target: false });
      await vi.advanceTimersByTimeAsync(1700);
      expect(c.state).toBe('IDLE');
      expect(events.some((e) => e.type === 'wake-confirmed')).toBe(false);
    }
  });
  it('兜底已经开始回答后，晚到的同段 KWS 不会把新回答打断', async () => {
    vi.useFakeTimers();
    const { c, opened, events } = harness(options, {
      async *chat(_messages, signal) {
        yield '这是陕投集团的介绍。';
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
      },
    });
    c.handle({ type: 'vad', speaking: true, target: false });
    await vi.advanceTimersByTimeAsync(10);
    c.handle({ type: 'vad', speaking: false, target: false });
    opened[0].result({ text: '你好小德，请介绍陕投集团', final: true });
    await vi.advanceTimersByTimeAsync(400);
    expect(c.state).toBe('SPEAKING');
    c.handle({ type: 'wake', source: 'kws' });
    await vi.advanceTimersByTimeAsync(20);
    expect(c.state).toBe('SPEAKING');
    expect(events.some((e) => e.type === 'interrupted')).toBe(false);
  });
  it('回答结束附近的播报回声不会在 ASR 延迟返回后重新唤醒', async () => {
    vi.useFakeTimers();
    const { c, opened, events } = harness(options, {
      async *chat() {
        yield '可以说你好小德来唤醒我。';
      },
    });
    c.handle({ type: 'text', text: '如何唤醒你' });
    await vi.advanceTimersByTimeAsync(20);
    expect(c.state).toBe('IDLE');
    c.handle({ type: 'vad', speaking: true, target: false });
    await vi.advanceTimersByTimeAsync(10);
    c.handle({ type: 'vad', speaking: false, target: false });
    // 识别结果已到达；最终收尾晚于保护时段，仍须按采集时的回声状态过滤。
    await vi.advanceTimersByTimeAsync(700);
    opened[0].result({ text: '你好小德', final: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(events.some((e) => e.type === 'wake-confirmed')).toBe(false);
  });
});
describe('多个唤醒词与近音写法（WAKE_WORD / WAKE_WORD_ALIASES）', () => {
  const words = ['你好小圆', '你好小月', '嗨小圆'];
  const aliases = ['你好小严', '你好小云', '你好小圈', '你好小丸', '你好小鱼', '你好小连'];
  it('逗号分隔的多个唤醒词，命中任意一个都算', () => {
    for (const t of ['你好小圆', '你好，小月。', '嗨小圆，几点了'])
      expect(hasWake(t, words.join(','))).toBe(true);
    expect(hasWake('你好小宝', words.join(','))).toBe(false);
    expect(stripWake('你好小月帮我查库存', words)).toBe('帮我查库存');
  });
  it('近音写法：识别成“你好小严 / 小鱼…”也能复核通过', () => {
    for (const t of ['你好小严', '你好小鱼帮我查库存', '你好小丸'])
      expect(hasWake(t, [...words, ...aliases], true)).toBe(true);
    expect(hasWake('你好小严', words, true)).toBe(false);
  });
  it('近音写法自动生成本地唤醒拼音，手动拼音对不上任何写法时能找出来', () => {
    expect(kwsTokens(aliases)).toContain('n ǐ h ǎo x iǎo y án');
    expect(kwsTokens('你好小圆,你好小月')).toEqual(
      expect.arrayContaining(['n ǐ h ǎo x iǎo y uán', 'n ǐ h ǎo x iǎo y uè']),
    );
    expect(
      unmatchedPinyin(
        ['n ǐ h ǎo x iǎo y uè', 'h āi x iǎo y uán', 'w èi x iǎo y uán', 'n ín h ǎo x iǎo y uán'],
        words,
      ),
    ).toEqual(['w èi x iǎo y uán']);
  });
  it('会话复核：本地唤醒命中后识别成近音写法也确认唤醒', async () => {
    const { c, opened } = harness({ wakeWord: '你好小圆,你好小月', wakeAliases: ['你好小严'] });
    c.handle({ type: 'wake', source: 'kws' });
    await wait(10);
    opened[0].result({ text: '你好小严', final: false });
    expect(c.state).toBe('LISTENING');
    c.handle({ type: 'wake', source: 'kws' });
    await wait(10);
    opened.at(-1)!.result({ text: '你好小月', final: false });
    expect(c.state).toBe('LISTENING');
  });
});
