import { beforeEach, expect, it, vi } from 'vitest';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('undici', () => ({ Agent: class {}, fetch: request }));

import {
  changeWorkstationVolume,
  readWorkstationAudio,
  readWorkstationMicrophone,
  readWorkstationSpeaker,
  setWorkstationMicrophone,
  setWorkstationSpeaker,
} from '../server/workstation-audio';

beforeEach(() => {
  request.mockReset();
});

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

it('读取声音状态时只查音量接口并返回音量', async () => {
  request.mockImplementation(async () => Response.json({ muted: false, volume: 35 }));

  expect(await readWorkstationSpeaker('192.168.112.2')).toEqual({
    state: 'enabled',
    volume: 35,
    reachable: true,
  });
  expect(request).toHaveBeenCalledExactlyOnceWith(
    'http://192.168.112.2:8765/volume',
    expect.anything(),
  );
});

it('开关声音会调用工作站的 mute 路由并清掉音频缓存', async () => {
  let muted = true;
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/volume/mute/off')) {
      muted = false;
      return Response.json({ muted, volume: 35 });
    }
    if (url.endsWith('/volume/mute/on')) {
      muted = true;
      return Response.json({ muted, volume: 35 });
    }
    if (url.endsWith('/volume')) return Response.json({ muted, volume: 35 });
    return Response.json({ enabled: true, muted: false, sources: [{ muted: false }] });
  });

  const before = await readWorkstationAudio('192.168.112.9');
  expect(before).toMatchObject({ speaker: 'muted' });
  expect(await setWorkstationSpeaker('192.168.112.9', true)).toEqual({
    state: 'enabled',
    volume: 35,
    reachable: true,
  });
  expect(request).toHaveBeenCalledWith(
    'http://192.168.112.9:8765/volume/mute/off',
    expect.anything(),
  );

  const after = await readWorkstationAudio('192.168.112.9');
  expect(after).toMatchObject({ speaker: 'enabled' });
  expect(await setWorkstationSpeaker('192.168.112.9', false)).toEqual({
    state: 'muted',
    volume: 35,
    reachable: true,
  });
});

it('只读取麦克风状态时不会顺带查询音量', async () => {
  request.mockImplementation(async () =>
    Response.json({ enabled: true, muted: false, sources: [{ muted: false }] }),
  );

  expect(await readWorkstationMicrophone('192.168.112.2')).toEqual({
    state: 'enabled',
    reachable: true,
  });
  expect(request).toHaveBeenCalledExactlyOnceWith(
    'http://192.168.112.2:8765/microphone',
    expect.anything(),
  );
});

it('开关麦克风会调用工作站的 on/off 路由并清掉音频缓存', async () => {
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/microphone/off')) {
      return Response.json({ enabled: false, muted: true, sources: [{ muted: true }] });
    }
    if (url.endsWith('/microphone')) {
      return Response.json({ enabled: true, muted: false, sources: [{ muted: false }] });
    }
    return Response.json({ muted: false, volume: 50 });
  });

  const before = await readWorkstationAudio('192.168.112.12');
  expect(before).toMatchObject({ microphone: 'enabled' });
  expect(await setWorkstationMicrophone('192.168.112.12', false)).toEqual({
    state: 'muted',
    reachable: true,
  });
  expect(request).toHaveBeenCalledWith(
    'http://192.168.112.12:8765/microphone/off',
    expect.anything(),
  );

  const after = await readWorkstationAudio('192.168.112.12');
  expect(after).toMatchObject({ microphone: 'enabled' });
  expect(request.mock.calls.filter(([url]) => url === 'http://192.168.112.12:8765/microphone')).toHaveLength(2);
});

it('工作站音频服务离线时返回不可达而不是假报已开启', async () => {
  request.mockRejectedValue(new Error('connect ECONNREFUSED'));

  expect(await readWorkstationMicrophone('192.168.112.8')).toEqual({
    state: 'unknown',
    reachable: false,
  });
  await expect(setWorkstationMicrophone('192.168.112.8', true)).rejects.toThrow('ECONNREFUSED');
});

it('音量加减会读取当前值、写入目标音量并回读', async () => {
  let volume = 35;
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/volume')) return Response.json({ muted: false, volume });
    if (url.endsWith('/volume/40')) {
      volume = 40;
      return new Response('Volume set to 40%');
    }
    return new Response('unexpected', { status: 500 });
  });

  expect(await changeWorkstationVolume('192.168.112.2', 5)).toEqual({
    state: 'enabled',
    volume: 40,
    reachable: true,
  });
  expect(request).toHaveBeenCalledWith(
    'http://192.168.112.2:8765/volume/40',
    expect.anything(),
  );
});

it('音量加减会夹在 0 到 100 之间', async () => {
  let volume = 98;
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/volume')) return Response.json({ muted: false, volume });
    const match = url.match(/\/volume\/(\d+)$/u);
    if (match) {
      volume = Number(match[1]);
      return new Response('Volume set to ' + volume + '%');
    }
    return new Response('unexpected', { status: 500 });
  });

  expect(await changeWorkstationVolume('192.168.112.9', 5)).toMatchObject({ volume: 100 });
  volume = 2;
  expect(await changeWorkstationVolume('192.168.112.9', -5)).toEqual({
    state: 'zero',
    volume: 0,
    reachable: true,
  });
});

it('音量加减遇到音频服务离线时抛出错误', async () => {
  request.mockRejectedValue(new Error('connect ECONNREFUSED'));

  await expect(changeWorkstationVolume('192.168.112.8', 5)).rejects.toThrow('工作站音频服务未响应');
});
