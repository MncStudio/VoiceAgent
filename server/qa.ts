import { Router } from 'express';
import { z } from 'zod';
import type { LLMProvider } from './providers/types.js';
import type { Message } from '../shared/protocol.js';

const input = z
  .object({
    messages: z
      .array(
        z.object({
          role: z.enum(['user', 'assistant']),
          content: z.string().trim().min(1).max(12000),
        }),
      )
      .min(1)
      .max(25),
  })
  .refine(
    ({ messages }) =>
      messages.at(-1)?.role === 'user' &&
      messages.every(
        (m, i) =>
          m.role === (i % 2 === 0 ? 'user' : 'assistant') &&
          (m.role !== 'user' || m.content.length <= 2000),
      ) &&
      messages.reduce((sum, m) => sum + m.content.length, 0) <= 16000,
  );

/** 文字专用 SSE：没有语音会话、预热或媒体连接，关闭网页 / 停止生成立即取消 LLM。 */
export function createQARouter(getLLM: () => LLMProvider, limit = 8) {
  const router = Router();
  let active = 0;
  router.post('/', async (req, res) => {
    const parsed = input.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: '问题或上下文无效，每个问题最多 2000 字。' });
      return;
    }
    if (active >= limit) {
      res.status(429).json({ error: '当前提问较多，请稍后重试。' });
      return;
    }
    let model: LLMProvider;
    try {
      model = getLLM();
    } catch {
      res.status(503).json({ error: '问答服务暂不可用，请检查服务端配置。' });
      return;
    }
    active++;
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(120000)]);
    const cancel = () => abort.abort();
    res.on('close', cancel);
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const send = (event: string, data: object) => {
      if (!res.destroyed && !res.writableEnded)
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const heartbeat = setInterval(() => {
      if (!res.destroyed) res.write(': waiting\n\n');
    }, 15000);
    const messages: Message[] = [
      {
        role: 'system',
        content:
          '你是陕投集团智能问答助手。结合已有知识和实际提供的工具回答用户问题，使用清楚易读的中文段落，必要时分点说明，不输出 Markdown 标记。保留上下文，不编造资料、数据或执行结果。',
      },
      ...parsed.data.messages,
    ];
    try {
      let answer = '';
      for await (const text of model.chat(messages, signal)) {
        signal.throwIfAborted();
        answer += text;
        if (answer.length > 12000) throw new Error('回答超过长度限制');
        if (text) send('delta', { text });
      }
      signal.throwIfAborted();
      if (!answer.trim()) throw new Error('没有回答文本');
      send('done', { text: answer });
    } catch {
      if (!abort.signal.aborted)
        send('error', {
          message: signal.aborted ? '回答生成超时，请重新提问。' : '回答生成失败，请稍后重试。',
        });
    } finally {
      clearInterval(heartbeat);
      active--;
      res.off('close', cancel);
      abort.abort();
      res.end();
    }
  });
  return router;
}
