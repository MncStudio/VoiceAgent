import { afterEach, describe, expect, it, vi } from 'vitest';
import { YuxiChatLLM } from '../server/providers/yuxi-chat';

afterEach(() => vi.unstubAllGlobals());
const url = 'http://yuxi.test/yuxi/openapi/v1/agents/agent-test/chat';
const question = [{ role: 'user' as const, content: '陕投集团有哪些业务？' }];
const delta = (text: string) =>
  `event: messages\r\ndata: ${JSON.stringify({ payload: { items: [{ stream_event: { type: 'message_delta', content: text } }] } })}\r\n\r\n`;
const end = 'event: end\ndata: {"payload":{"status":"completed"}}';
const stream = (text: string) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
async function collect(model: YuxiChatLLM) {
  const output: string[] = [];
  for await (const text of model.chat(question, new AbortController().signal)) output.push(text);
  return output;
}

describe('汕头 Yuxi OpenAPI chat', () => {
  it('文字页面使用文字回答风格，不带朗读约束', async () => {
    const request = vi.fn(async (_url: string, _init: RequestInit) =>
      stream(delta('文字回答。') + end),
    );
    vi.stubGlobal('fetch', request);
    expect(await collect(new YuxiChatLLM(url, 'test-secret', 'test-user', 'text'))).toEqual([
      '文字回答。',
    ]);
    const body = JSON.parse(request.mock.calls[0][1].body as string);
    expect(body.input).toContain('清楚易读的中文段落');
    expect(body.input).not.toContain('直接朗读');
  });
  it('使用给定 chat 地址与 Bearer 鉴权，流式只读取正文，处理中文分块和无末尾换行', async () => {
    const request = vi.fn(async () =>
      stream(
        'event: custom\ndata: {"payload":{"name":"yuxi.init"}}\n\n' +
          'event: messages\ndata: {"payload":{"items":[{"stream_event":{"type":"tool_call","content":"内部参数"}},{"stream_event":{"type":"reasoning_delta","content":"内部推理"}}]}}\n\n' +
          delta('集团业务') +
          delta('包括能源。') +
          end,
      ),
    );
    vi.stubGlobal('fetch', request);
    const model = new YuxiChatLLM(url, 'test-secret', 'external-user-001');
    const output: string[] = [];
    for await (const text of model.chat(
      [
        { role: 'system', content: '本机通用身份提示' },
        { role: 'user', content: '我是小王' },
        { role: 'assistant', content: '你好小王' },
        ...question,
      ],
      new AbortController().signal,
    ))
      output.push(text);
    expect(output).toEqual(['集团业务', '包括能源。']);
    expect(request).toHaveBeenCalledOnce();
    const [target, init] = request.mock.calls[0] as unknown as [string, RequestInit];
    expect(target).toBe(url);
    expect(init.headers).toMatchObject({ Authorization: 'Bearer test-secret' });
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ user: 'external-user-001', stream: true });
    expect(body.input).toContain('我是小王');
    expect(body.input).toContain('陕投集团有哪些业务');
    expect(body.input).not.toContain('本机通用身份提示');
    expect(body).not.toHaveProperty('thread_id');
  });
  it('兼容 JSON answer 响应', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ answer: '连接成功。', status: 'completed', error: null })),
    );
    expect(await collect(new YuxiChatLLM(url, 'test-secret', 'test-user'))).toEqual(['连接成功。']);
  });
  it('流断开不能把半句回答当作完成，错误信息不回显接口密钥', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => stream(delta('半句'))),
    );
    await expect(collect(new YuxiChatLLM(url, 'test-secret', 'test-user'))).rejects.toThrow(
      '连接中断',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('test-secret', { status: 401 })),
    );
    await expect(collect(new YuxiChatLLM(url, 'test-secret', 'test-user'))).rejects.toThrow(
      'HTTP 401',
    );
    await expect(collect(new YuxiChatLLM(url, 'test-secret', 'test-user'))).rejects.not.toThrow(
      'test-secret',
    );
  });
  it('打断后不继续输出下一条增量', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => stream(delta('第一句。') + delta('不应输出。') + end)),
    );
    const abort = new AbortController();
    const result = new YuxiChatLLM(url, 'test-secret', 'test-user')
      .chat(question, abort.signal)
      [Symbol.asyncIterator]();
    expect((await result.next()).value).toBe('第一句。');
    abort.abort();
    await expect(result.next()).rejects.toThrow();
  });
  it('上游失败或没有正文不能作为成功回答', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => stream('event: end\ndata: {"payload":{"status":"failed"}}\n\n')),
    );
    await expect(collect(new YuxiChatLLM(url, 'test-secret', 'test-user'))).rejects.toThrow(
      '回答失败',
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => stream(end)),
    );
    await expect(collect(new YuxiChatLLM(url, 'test-secret', 'test-user'))).rejects.toThrow(
      '没有返回回答文本',
    );
  });
});
