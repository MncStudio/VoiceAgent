import '../net.js';
import type { Message } from '../../shared/protocol.js';
import type { LLMProvider } from './types.js';

type ChatEvent = {
  answer?: string;
  error?: unknown;
  status?: string;
  payload?: {
    status?: string;
    chunk?: { stream_event?: { type?: string; content?: string } };
    items?: { stream_event?: { type?: string; content?: string } }[];
  };
};

/** OpenAPI /chat 不创建 runs；每次带本地上下文，不复用已被打断的远程线程。 */
export class YuxiChatLLM implements LLMProvider {
  constructor(
    private url: string,
    private key: string,
    private user: string,
    private mode: 'voice' | 'text' = 'voice',
  ) {
    if (!key) throw new Error('请配置 YUXI_API_KEY。');
  }

  async *chat(messages: Message[], signal: AbortSignal) {
    signal.throwIfAborted();
    const last = messages.at(-1);
    if (!last || last.role !== 'user') throw new Error('Yuxi 问答缺少用户问题。');
    const context = messages.slice(0, -1).filter((message) => message.role !== 'system');
    const input = [
      this.mode === 'voice'
        ? '沿用你的业务知识、身份和工具回答。回答会直接朗读，请简洁、口语化，不用 Markdown、表格或列表。'
        : '沿用你的业务知识、身份和工具回答。请用清楚易读的中文段落，必要时分点说明，不输出 Markdown 标记。',
      ...(context.length ? [`此前对话（JSON）：${JSON.stringify(context)}`] : []),
      `用户当前问题：${last.content}`,
    ].join('\n');
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
    const response = await fetch(this.url, {
      method: 'POST',
      signal: requestSignal,
      headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input, user: this.user, stream: true }),
    });
    if (!response.ok || !response.body)
      throw new Error(`Yuxi chat 接口失败（HTTP ${response.status}），请检查服务地址和密钥。`);
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      const result = (await response.json()) as ChatEvent;
      requestSignal.throwIfAborted();
      if (result.error || (result.status && result.status !== 'completed'))
        throw new Error('Yuxi chat 回答未成功完成。');
      if (typeof result.answer !== 'string' || !result.answer.trim())
        throw new Error('Yuxi chat 没有返回回答文本。');
      yield result.answer;
      return;
    }
    let received = false;
    for await (const { event, data } of events(response.body)) {
      requestSignal.throwIfAborted();
      if (data === '[DONE]') {
        if (!received) throw new Error('Yuxi chat 没有返回回答文本。');
        return;
      }
      const result = JSON.parse(data) as ChatEvent;
      if (event === 'error' || result.error || result.payload?.status === 'failed')
        throw new Error('Yuxi chat 回答失败，请检查服务端运行日志。');
      if (event === 'messages') {
        const chunks =
          result.payload?.items ?? (result.payload?.chunk ? [result.payload.chunk] : []);
        for (const chunk of chunks) {
          const delta = chunk.stream_event;
          if (
            delta?.type === 'message_delta' &&
            typeof delta.content === 'string' &&
            delta.content
          ) {
            requestSignal.throwIfAborted();
            received = true;
            yield delta.content;
          }
        }
      }
      if (event === 'end') {
        if (result.payload?.status !== 'completed') throw new Error('Yuxi chat 回答未成功完成。');
        if (!received) throw new Error('Yuxi chat 没有返回回答文本。');
        return;
      }
    }
    requestSignal.throwIfAborted();
    throw new Error('Yuxi chat 回答连接中断，请重试。');
  }
}

async function* events(body: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let pending = '',
    event = '';
  let data: string[] = [];
  const line = (raw: string) => {
    const value = raw.replace(/\r$/u, '');
    if (value.startsWith('event:')) event = value.slice(6).trim();
    else if (value.startsWith('data:')) data.push(value.slice(5).trimStart());
    else if (!value) {
      const frame = data.length ? { event, data: data.join('\n') } : undefined;
      event = '';
      data = [];
      return frame;
    }
  };
  for await (const part of body) {
    pending += decoder.decode(part, { stream: true });
    if (pending.length > 1000000) throw new Error('Yuxi chat 事件超过大小限制。');
    const lines = pending.split('\n');
    pending = lines.pop()!;
    for (const raw of lines) {
      const frame = line(raw);
      if (frame) yield frame;
    }
  }
  pending += decoder.decode();
  if (pending) line(pending);
  const frame = line('');
  if (frame) yield frame;
}
