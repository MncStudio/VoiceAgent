import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssistantClient } from '../web/src/client';
vi.mock('../web/src/audio', () => ({ MicrophonePipeline: class {} }));
vi.mock('../web/src/endpoint', () => ({ serviceUrl: (s: string) => s }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
function setup(stalled = false) {
  vi.useFakeTimers();
  // 模拟只有基础 AbortController、没有静态 timeout/any 的旧浏览器。
  vi.stubGlobal('AbortSignal', class {});
  const client = new AssistantClient(vi.fn(), vi.fn(), vi.fn());
  Object.assign(client, {
    id: 'test-session',
    pipeline: {
      captureRecording: vi.fn(async () => ({
        raw: 'AAAA',
        processed: 'AAAA',
        startedAt: 1,
        endedAt: 8001,
      })),
    },
  });
  let signal: AbortSignal | undefined;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/start')) return { ok: true, json: async () => ({ id: 'test-recording' }) };
    if (url.endsWith('/finish')) {
      signal = init!.signal!;
      if (stalled)
        return await new Promise<never>((_, reject) =>
          signal!.addEventListener('abort', () => reject(new Error('请求超时')), { once: true }),
        );
      return { ok: true, json: async () => ({ id: 'test-recording', streams: [] }) };
    }
    return { ok: true };
  });
  vi.stubGlobal('fetch', fetch);
  return { client, fetch, signal: () => signal };
}
describe('旧浏览器录音超时兼容', () => {
  it('缺少 AbortSignal.timeout/any 时仍完成上传并清理测试', async () => {
    const h = setup();
    const result = await h.client.compareMicrophone();
    expect(result.id).toBe('test-recording');
    expect(h.signal()?.aborted).toBe(false);
    expect(h.fetch).toHaveBeenLastCalledWith('/api/sessions/test-session/mic-test', {
      method: 'DELETE',
    });
    expect(vi.getTimerCount()).toBe(0);
  });
  it('请求超过 40 秒时中止上传、清理服务器测试，不遗留计时器', async () => {
    const h = setup(true);
    const pending = h.client.compareMicrophone();
    const rejection = expect(pending).rejects.toThrow('请求超时');
    await vi.advanceTimersByTimeAsync(40001);
    await rejection;
    expect(h.signal()?.aborted).toBe(true);
    expect(h.fetch).toHaveBeenLastCalledWith('/api/sessions/test-session/mic-test', {
      method: 'DELETE',
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
