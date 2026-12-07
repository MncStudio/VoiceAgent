import type { ToolProgress } from '../../shared/protocol.js';
import type { SemanticChatDelta } from './final-voice-answer.js';

export type ToolStreamChunk = {
  stream_event?: SemanticChatDelta;
  event?: {
    method?: string;
    data?: {
      event?: string;
      tool_call_id?: string;
      tool_name?: string;
      duration_ms?: number;
      error?: unknown;
      output?: { status?: string; error?: unknown; ok?: boolean };
    };
  };
};
function toolLabel(name = '') {
  if (/switch.*screen|切换.*展|切屏/iu.test(name)) return '切换展屏';
  if (/chart|图表/iu.test(name)) return '生成图表';
  if (/search|retriev|knowledge|知识|检索/iu.test(name)) return '查询资料';
  if (/sql|database|query|数据/iu.test(name)) return '查询数据';
  if (/web|browse|网页/iu.test(name)) return '查询网页';
  if (/calculat|计算/iu.test(name)) return '计算结果';
  if (/file|文档|文件/iu.test(name)) return '读取资料';
  if (/todo|plan|规划/iu.test(name)) return '整理任务';
  return /^[\p{Script=Han}\d\s]{2,16}$/u.test(name) ? name.trim() : '执行任务';
}
/** 只发送工具身份、状态和耗时，参数及返回数据不会进入客户端事件或 TTS。 */
export class ToolProgressTracker {
  private tools = new Map<string, { progress: ToolProgress; started: number }>();
  constructor(private report: (event: ToolProgress) => void, private now = () => performance.now()) {}
  private start(id: string, name?: string) {
    if (typeof id !== 'string' || !id || id.length > 256 || (!this.tools.has(id) && this.tools.size >= 64)) return;
    const old = this.tools.get(id);
    if (old) {
      if (name && old.progress.name === '执行任务') {
        old.progress.name = toolLabel(name);
        this.report({ ...old.progress, elapsedMs: old.progress.status === 'running'
          ? Math.round(this.now() - old.started) : old.progress.elapsedMs });
      }
      return;
    }
    const progress: ToolProgress = { toolId: id, name: toolLabel(name), status: 'running', elapsedMs: 0 };
    this.tools.set(id, { progress, started: this.now() });
    this.report({ ...progress });
  }
  observe(chunk: ToolStreamChunk) {
    const semantic = chunk.stream_event;
    if (semantic && ['tool_call', 'tool_call_delta'].includes(semantic.type ?? '') && semantic.tool_call_id)
      this.start(semantic.tool_call_id, semantic.name);
    const data = chunk.event?.method === 'tools' ? chunk.event.data : undefined;
    if (!data?.tool_call_id) return;
    const event = typeof data.event === 'string' ? data.event.toLowerCase().replace(/_/g, '-') : '';
    if (['tool-started', 'tool-start', 'on-tool-start', 'started', 'start'].includes(event)) {
      this.start(data.tool_call_id, data.tool_name);
      return;
    }
    if (!['tool-finished', 'tool-end', 'tool-ended', 'on-tool-end', 'tool-error', 'tool-failed', 'on-tool-error', 'ended', 'end', 'done', 'error', 'failed'].includes(event)) return;
    this.start(data.tool_call_id, data.tool_name);
    const failed = /error|failed/u.test(event ?? '') || !!data.error ||
      data.output?.status === 'error' || !!data.output?.error || data.output?.ok === false;
    this.end(data.tool_call_id, failed ? 'failed' : 'completed', data.duration_ms);
  }
  private end(id: string, status: ToolProgress['status'], duration?: number) {
    const row = this.tools.get(id);
    if (!row || row.progress.status !== 'running') return;
    row.progress.status = status;
    row.progress.elapsedMs = Math.round(Math.max(0,
      typeof duration === 'number' && Number.isFinite(duration) ? duration : this.now() - row.started));
    this.report({ ...row.progress });
  }
  finish(status: 'failed' | 'cancelled' | 'finished') {
    for (const id of this.tools.keys()) this.end(id, status);
  }
}
