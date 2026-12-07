import '../net.js';
import { CHART_PROMPT } from '../answer-chart.js';
import { FinalVoiceAnswer } from './final-voice-answer.js';
import { ToolProgressTracker, type ToolStreamChunk } from './tool-progress.js';
import type { Message, ToolProgress } from '../../shared/protocol.js';
import type { LLMProvider } from './types.js';

type ChatEvent = {
  answer?: string;
  error?: unknown;
  status?: string;
  payload?: {
    status?: string;
    chunk?: ToolStreamChunk;
    items?: ToolStreamChunk[];
  };
};

/** OpenAPI /chat 会创建后台 run；语音请求断开时由服务端取消对应 run。 */
export class YuxiChatLLM implements LLMProvider {
  constructor(
    private url: string,
    private key: string,
    private user: string,
    private mode: 'voice' | 'text' = 'voice',
  ) {
    if (!key) throw new Error('请配置 YUXI_API_KEY。');
  }

  async *chat(messages: Message[], signal: AbortSignal, onTool?: (event: ToolProgress) => void) {
    signal.throwIfAborted();
    const last = messages.at(-1);
    if (!last || last.role !== 'user') throw new Error('Yuxi 问答缺少用户问题。');
    const context = messages.slice(0, -1).filter((message) => message.role !== 'system');
    const chartEnabled = this.mode === 'voice' &&
      messages.some(m => m.role === 'system' && m.content.includes(CHART_PROMPT));
    const input = [
      this.mode === 'voice'
        ? '沿用你的业务知识、身份和工具回答。可朗读正文请简洁、口语化，不在正文中使用 Markdown、表格或列表。调用工具时不要描述调用过程、入参、原始返回、检索步骤和内部分析；工具完成后只输出面向用户的最终结论。'
        : '沿用你的业务知识、身份和工具回答。请用清楚易读的中文段落，必要时分点说明，不输出 Markdown 标记。',
      ...(context.length ? [`此前对话（JSON）：${JSON.stringify(context)}`] : []),
      `用户当前问题：${last.content}`,
      ...(chartEnabled ? [CHART_PROMPT] : []),
    ].join('\n');
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
    const response = await fetch(this.url, {
      method: 'POST',
      signal: requestSignal,
      headers: { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input, user: this.user, stream: true, cancel_on_disconnect: this.mode === 'voice' }),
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
    const conclusion = this.mode === 'voice' ? new FinalVoiceAnswer() : undefined;
    const tools = this.mode === 'voice' && onTool ? new ToolProgressTracker(onTool) : undefined;
    const aborted = () => tools?.finish(signal.aborted ? 'cancelled' : 'failed');
    requestSignal.addEventListener('abort', aborted, { once: true });
    try {
      for await (const { event, data } of events(response.body)) {
        requestSignal.throwIfAborted();
        if (data === '[DONE]') {
          if (conclusion) {
            const answer = conclusion.finish();
            if (!answer) throw new Error('Yuxi chat 没有返回回答文本。');
            tools?.finish('finished');
            yield answer;
            requestSignal.throwIfAborted();
            return;
          }
          if (!received) throw new Error('Yuxi chat 没有返回回答文本。');
          return;
        }
        const result = JSON.parse(data) as ChatEvent;
        if (event === 'error' || result.error || result.payload?.status === 'failed')
          throw new Error('Yuxi chat 回答失败，请检查服务端运行日志。');
        for (const chunk of result.payload?.items ?? (result.payload?.chunk ? [result.payload.chunk] : []))
          tools?.observe(chunk);
        if (event === 'messages') {
          const chunks =
            result.payload?.items ?? (result.payload?.chunk ? [result.payload.chunk] : []);
          for (const chunk of chunks) {
            const delta = chunk.stream_event;
            if (delta && conclusion) {
              conclusion.push(delta);
              continue;
            }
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
          if (conclusion) {
            const answer = conclusion.finish();
            if (!answer) throw new Error('Yuxi chat 没有返回回答文本。');
            tools?.finish('finished');
            yield answer;
            requestSignal.throwIfAborted();
            return;
          }
          if (!received) throw new Error('Yuxi chat 没有返回回答文本。');
          return;
        }
      }
      requestSignal.throwIfAborted();
      throw new Error('Yuxi chat 回答连接中断，请重试。');
    } catch (error) {
      tools?.finish(signal.aborted ? 'cancelled' : 'failed');
      throw error;
    } finally {
      requestSignal.removeEventListener('abort', aborted);
      tools?.finish(signal.aborted ? 'cancelled' : 'finished');
    }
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
