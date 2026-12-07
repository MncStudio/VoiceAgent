import { describe, expect, it } from 'vitest';
import { ToolProgressTracker } from '../server/providers/tool-progress';
import type { ToolProgress } from '../shared/protocol';

describe('工具状态旁路', () => {
  it('关联语义调用和真实 tools 事件，重复参数分片只生成一条卡片', () => {
    let now = 100;
    const events: ToolProgress[] = [];
    const tracker = new ToolProgressTracker(event => events.push(event), () => now);
    for (let i = 0; i < 10; i++) tracker.observe({ stream_event: {
      type: 'tool_call_delta', tool_call_id: 'call-1', name: 'switch_exhibit_screen',
    } });
    now = 500;
    tracker.observe({ event: { method: 'tools', data: {
      event: 'tool-started', tool_call_id: 'call-1', tool_name: 'switch_exhibit_screen',
    } } });
    now = 1400;
    tracker.observe({ event: { method: 'tools', data: {
      event: 'tool-finished', tool_call_id: 'call-1', tool_name: 'switch_exhibit_screen',
      duration_ms: 900, output: { status: 'success' },
    } } });
    expect(events).toEqual([
      { toolId: 'call-1', name: '切换展屏', status: 'running', elapsedMs: 0 },
      { toolId: 'call-1', name: '切换展屏', status: 'completed', elapsedMs: 900 },
    ]);
  });
  it('并行任务独立结束，错误与成功分开；返回内容不进入公开事件', () => {
    const events: ToolProgress[] = [];
    const tracker = new ToolProgressTracker(event => events.push(event));
    for (const id of ['one', 'two']) tracker.observe({ event: { method: 'tools', data: {
      event: 'tool-started', tool_call_id: id, tool_name: 'knowledge_search',
    } } });
    tracker.observe({ event: { method: 'tools', data: {
      event: 'tool-finished', tool_call_id: 'one', output: { status: 'error', error: 'private query data' },
    } } });
    tracker.observe({ event: { method: 'tools', data: {
      event: 'tool-finished', tool_call_id: 'two', output: { status: 'success' },
    } } });
    expect(events.map(event => event.status)).toEqual(['running', 'running', 'failed', 'completed']);
    expect(JSON.stringify(events)).not.toContain('private');
  });
  it('缺少工具结束事件只标记处理结束，不虚报成功；取消后不能重新启动旧工具', () => {
    const events: ToolProgress[] = [];
    const tracker = new ToolProgressTracker(event => events.push(event));
    tracker.observe({ stream_event: { type: 'tool_call', tool_call_id: 'one', name: 'query_data' } });
    tracker.finish('finished');
    tracker.observe({ stream_event: { type: 'tool_call_delta', tool_call_id: 'one', name: 'query_data' } });
    expect(events.map(event => event.status)).toEqual(['running', 'finished']);
    tracker.observe({ stream_event: { type: 'tool_call', tool_call_id: 'two', name: 'create_chart' } });
    tracker.finish('cancelled');
    tracker.finish('failed');
    expect(events.at(-1)).toMatchObject({ toolId: 'two', status: 'cancelled' });
  });
});
