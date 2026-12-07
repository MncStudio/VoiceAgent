import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { avatarPointIp, avatarScreenIp, isAvatarControlPoint, listenForAvatarControl } from '../server/avatar-control';
import type { AssistantState } from '../shared/protocol';

it('中控 UDP 只向点位对应的唯一在线屏幕发送操作', async () => {
  const left = { state: 'IDLE' as AssistantState, handle: vi.fn() };
  const center = { state: 'SPEAKING' as AssistantState, handle: vi.fn() };
  const dispatch = { state: 'IDLE' as AssistantState, handle: vi.fn() };
  const key = 'a'.repeat(32);
  const listener = listenForAvatarControl(0, key, (ip) => {
    if (ip === '192.168.112.8') return [left];
    if (ip === '192.168.112.9') return [center];
    if (ip === '192.168.112.10') return [left, center];
    if (ip === '193.168.1.99') return [dispatch];
    return [];
  });
  const client = createSocket('udp4');
  await once(listener, 'listening');
  const send = async (point: number, code = key) => {
    const response = once(client, 'message', { signal: AbortSignal.timeout(1000) });
    client.send(`${point} ${code}`, listener.address().port, '127.0.0.1');
    const [data] = await response;
    return JSON.parse(data.toString());
  };
  try {
    client.send('55 ' + 'b'.repeat(32), listener.address().port, '127.0.0.1');
    expect(await send(57)).toMatchObject({ ok: true, point: 57, dispatched: true });
    expect(left.handle).not.toHaveBeenCalled();
    expect(await send(55)).toMatchObject({ ok: true, point: 55, action: 'wake', dispatched: true });
    expect(left.handle).toHaveBeenCalledExactlyOnceWith({ type: 'wake', source: 'button' });
    expect(center.handle).toHaveBeenCalledExactlyOnceWith({ type: 'wake', source: 'button' });
    expect(await send(58)).toMatchObject({ ok: true, point: 58, action: 'stop', dispatched: true });
    expect(center.handle).toHaveBeenLastCalledWith({ type: 'interrupt', reason: 'stop' });
    center.state = 'THINKING';
    expect(await send(58)).toMatchObject({ ok: true, dispatched: true });
    expect(center.handle).toHaveBeenLastCalledWith({ type: 'interrupt', reason: 'stop' });
    expect(center.handle).toHaveBeenCalledTimes(3);
    center.state = 'SPEAKING';
    expect(await send(59)).toMatchObject({ ok: false, error: 'multiple_sessions' });
    expect(await send(49)).toMatchObject({ ok: false, error: 'screen_offline' });
    expect(await send(37)).toMatchObject({ ok: false, error: 'unknown_point' });
    expect(await send(91)).toMatchObject({ ok: false, point: 91, error: 'unknown_point' });
    expect(dispatch.handle).not.toHaveBeenCalled();
    expect(await send(71)).toMatchObject({ ok: true, point: 71, action: 'wake', dispatched: true });
    expect(dispatch.handle).toHaveBeenNthCalledWith(1, { type: 'wake', source: 'button' });
    dispatch.state = 'SPEAKING';
    expect(await send(72)).toMatchObject({ ok: true, point: 72, action: 'stop', dispatched: true });
    expect(dispatch.handle).toHaveBeenNthCalledWith(2, { type: 'interrupt', reason: 'stop' });
    expect(left.handle).toHaveBeenCalledTimes(1);
    expect(center.handle).toHaveBeenCalledTimes(3);
    left.state = 'LISTENING';
    expect(await send(56)).toMatchObject({ ok: true, dispatched: true });
    expect(left.handle).toHaveBeenLastCalledWith({ type: 'finish-question' });
    expect(await send(55)).toMatchObject({ ok: true, dispatched: true });
    expect(left.handle).toHaveBeenLastCalledWith({ type: 'wake', source: 'button' });
    expect(await send(79)).toMatchObject({ ok: true, action: 'captions-on', dispatched: true });
    expect(left.handle).toHaveBeenLastCalledWith({ type: 'captions', enabled: true });
    expect(await send(80)).toMatchObject({ ok: true, action: 'captions-off', dispatched: true });
    expect(left.handle).toHaveBeenLastCalledWith({ type: 'captions', enabled: false });
    expect(await send(83)).toMatchObject({ ok: false, error: 'multiple_sessions' });
    expect(await send(73)).toMatchObject({ ok: false, error: 'screen_offline' });
  } finally {
    client.close();
    listener.close();
  }
});

it('只有 LanControl 预先分配的工作站 IP 可以登记', () => {
  expect(avatarScreenIp('192.168.112.150')).toBe('192.168.112.150');
  expect(avatarScreenIp('193.168.1.99')).toBe('193.168.1.99');
  expect(avatarScreenIp('192.168.112.3')).toBeUndefined();
  expect(avatarScreenIp(['192.168.112.8'])).toBeUndefined();
});


it('HTTP 中控测试只接受已分配的数字人点号', () => {
  for (const point of [...Array.from({ length: 16 }, (_, i) => 49 + i), 71, 72, ...Array.from({ length: 18 }, (_, i) => 73 + i)]) {
    expect(isAvatarControlPoint(point)).toBe(true);
  }
  for (const point of [48, 65, 66, 67, 68, 69, 70, 91, 71.5]) {
    expect(isAvatarControlPoint(point)).toBe(false);
  }
});

it('麦克风控制按任意已分配点位找到工作站 IP', () => {
  expect(avatarPointIp(49)).toBe('192.168.112.2');
  expect(avatarPointIp(71)).toBe('193.168.1.99');
  expect(avatarPointIp(72)).toBe('193.168.1.99');
  expect(avatarPointIp(89)).toBe('193.168.1.99');
  expect(avatarPointIp(90)).toBe('193.168.1.99');
  expect(avatarPointIp(65)).toBeUndefined();
});
it('音频点位经 23 转发到调度中心并回传结果', async () => {
  const audio = createSocket('udp4');
  const received: string[] = [];
  audio.on('message', (message, peer) => {
    const point = message.toString();
    received.push(point);
    const reply = point === '68'
      ? { ok: false, point: 68, error: 'bad_request' }
      : { ok: true, point: Number(point), action: 'test' };
    audio.send(JSON.stringify(reply), peer.port, peer.address);
  });
  audio.bind(0, '127.0.0.1');
  await once(audio, 'listening');
  const key = 'a'.repeat(32);
  const listener = listenForAvatarControl(0, key, () => [], undefined, {
    host: '127.0.0.1',
    port: audio.address().port,
    timeoutMs: 1000,
  });
  const client = createSocket('udp4');
  await once(listener, 'listening');
  const send = async (payload: string) => {
    const response = once(client, 'message', { signal: AbortSignal.timeout(1500) });
    client.send(payload, listener.address().port, '127.0.0.1');
    const [data] = await response;
    return JSON.parse(data.toString());
  };
  try {
    expect(await send('65')).toMatchObject({ ok: true, point: 65, action: 'test' });
    expect(await send(`66 ${key}`)).toMatchObject({ ok: true, point: 66, action: 'test' });
    expect(await send(`67 ${'b'.repeat(32)}`)).toMatchObject({ ok: false, point: 67, error: 'bad_key' });
    expect(await send('68')).toMatchObject({ ok: false, point: 68, error: 'bad_request' });
    expect(received).toEqual(['65', '66', '68']);
  } finally {
    client.close();
    listener.close();
    audio.close();
  }
});
