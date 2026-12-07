import { describe, expect, it, vi } from 'vitest';
import { FinalVoiceAnswer } from '../server/providers/final-voice-answer';
import { YuxiChatLLM } from '../server/providers/yuxi-chat';
import { Conversation } from '../server/engine';

describe('工具运行后的最终语音结论', () => {
  it('真实会话编排在工具运行期间不调用 TTS，完成后只合成结论', async () => {
    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(value) { writer = value; } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })));
    const events: any[] = [];
    const spoken: string[] = [];
    const pcm = Buffer.alloc(960);
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(6000 * Math.sin(i / 6)), i);
    const c = new Conversation({ demo: false,
      llm: new YuxiChatLLM('http://yuxi.test/chat', 'test-key', 'test-user'),
      asr: { async open() { return { write() {}, finish() {}, close() {} }; } },
      tts: { async *synth(text) { spoken.push(text); yield pcm; } },
    }, event => events.push(event), { wakeWord: '你好小能', wakeRequired: true, followupMs: 10000 },
    { async write() {}, async drain() {}, clear() {} });
    const emit = (value: object) => writer.enqueue(new TextEncoder().encode(
      `event: messages\ndata: ${JSON.stringify({ payload: { chunk: { stream_event: value } } })}\n\n`,
    ));
    try {
      c.handle({ type: 'text', text: '介绍企业文化' });
      emit({ type: 'message_delta', message_id: 'tool', content: '我现在调用查询工具。' });
      emit({ type: 'tool_call', message_id: 'tool', tool_call_id: 'search-1', name: 'search' });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(c.state).toBe('THINKING');
      expect(spoken).toEqual([]);
      expect(events.filter(event => event.type === 'tool')).toEqual([
        expect.objectContaining({ name: '查询资料', status: 'running', toolId: 'search-1', turnId: expect.any(String) }),
      ]);
      writer.enqueue(new TextEncoder().encode('event: custom\ndata: ' + JSON.stringify({ payload: { chunk: {
        event: { method: 'tools', data: { event: 'tool-finished', tool_call_id: 'search-1', duration_ms: 1250 } },
      } } }) + '\n\n'));
      emit({ type: 'message_delta', message_id: 'answer', content: '陕投集团坚持高质量发展。' });
      writer.enqueue(new TextEncoder().encode('event: end\ndata: {"payload":{"status":"completed"}}\n\n'));
      writer.close();
      await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
      expect(spoken).toEqual(['陕投集团坚持高质量发展。']);
      expect(events.filter(event => event.type === 'tool').at(-1)).toMatchObject({ status: 'completed', elapsedMs: 1250 });
      expect(events.filter(event => event.type === 'delta').map(event => event.text).join('')).toBe('陕投集团坚持高质量发展。');
    } finally { c.close(); vi.unstubAllGlobals(); }
  });
  it('多轮工具执行只保留最后助手消息，工具前的自然语言也不能被朗读', () => {
    const result = new FinalVoiceAnswer();
    result.push({ type: 'message_delta', message_id: 'first', content: '我先查一下。' });
    result.push({ type: 'tool_call_delta', message_id: 'first' });
    result.push({ type: 'message_delta', message_id: 'second', content: '我再确认一下。' });
    result.push({ type: 'tool_call', message_id: 'second' });
    result.push({ type: 'message_delta', message_id: 'final', content: '陕投集团' });
    result.push({ type: 'message_delta', message_id: 'final', content: '坚持高质量发展。' });
    expect(result.finish()).toBe('陕投集团坚持高质量发展。');
  });
  it('工具后没有助手结论时不能退回工具前的说明', () => {
    const result = new FinalVoiceAnswer();
    result.push({ type: 'message_delta', message_id: 'a', content: '马上为您切换。' });
    result.push({ type: 'tool_call', message_id: 'a' });
    expect(result.finish()).toBe('');
  });
  it('兼容没有消息编号的旧接口，工具边界清除上一阶段内容', () => {
    const result = new FinalVoiceAnswer();
    result.push({ type: 'message_delta', content: '正在调用工具。' });
    result.push({ type: 'tool_call' });
    result.push({ type: 'message_delta', content: '最终' });
    result.push({ type: 'message_delta', content: '结论。' });
    expect(result.finish()).toBe('最终结论。');
  });
  it('过滤推理事件与内嵌 think 内容，图表数据原样保留', () => {
    const result = new FinalVoiceAnswer();
    result.push({ type: 'reasoning_delta', message_id: 'a', content: '内部分析。' });
    result.push({ type: 'message_delta', message_id: 'a', content: '<think>内部分析。</think>结论。\n```echarts\n{"type":"bar"}\n```' });
    expect(result.finish()).toBe('结论。\n```echarts\n{"type":"bar"}\n```');
  });
});
