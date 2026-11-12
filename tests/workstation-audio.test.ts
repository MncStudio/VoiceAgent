import { expect, it, vi } from 'vitest';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('undici', () => ({ Agent: class {}, fetch: request }));

import { readWorkstationAudio } from '../server/workstation-audio';

it('保留实际静音和音量为零的区别并合并同一工作站的并发读取', async () => {
  request.mockImplementation(async (url: string) =>
    Response.json(
      url.endsWith('/microphone')
        ? { enabled: false, muted: true, sources: [{ muted: true }] }
        : { muted: false, volume: 0 },
    ),
  );
  const results = await Promise.all([
    readWorkstationAudio('192.168.112.150'),
    readWorkstationAudio('192.168.112.150'),
  ]);
  expect(results[0]).toEqual({ managed: true, microphone: 'muted', speaker: 'zero', volume: 0 });
  expect(results[1]).toEqual(results[0]);
  expect(request).toHaveBeenCalledTimes(2);
});

it('一侧离线时另一侧仍显示实际状态', async () => {
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/volume')) throw new Error('工作站扩声查询超时');
    return Response.json({
      enabled: true,
      muted: false,
      sources: [{ muted: true }, { muted: false }],
    });
  });
  expect(await readWorkstationAudio('192.168.112.11')).toMatchObject({
    managed: true,
    microphone: 'partial',
    speaker: 'unknown',
  });
});
