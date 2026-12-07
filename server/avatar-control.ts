import { timingSafeEqual } from 'node:crypto';
import { createSocket } from 'node:dgram';
import type { AssistantState, ClientEvent } from '../shared/protocol.js';

// 单独登记每组的唤醒点。65–70 是调度中心音频点，由本服务转发到调度中心工作站。
const screenWakePoints = new Map<number, string>([
  [49, '192.168.112.2'],
  [51, '192.168.112.12'],
  [53, '192.168.112.11'],
  [55, '192.168.112.8'],
  [57, '192.168.112.9'],
  [59, '192.168.112.10'],
  [61, '192.168.112.13'],
  [63, '192.168.112.150'],
  [71, '193.168.1.99'],
]);
const captionPoints = new Map([...screenWakePoints.values()].map((ip, index) => [73 + index * 2, ip]));
const screenIps = new Set(screenWakePoints.values());

export function avatarPointIp(point: number) {
  return Number.isInteger(point) ? (point >= 73 ? captionPoints : screenWakePoints).get(point % 2 === 0 ? point - 1 : point) : undefined;
}

export function isAvatarControlPoint(point: number) {
  return avatarPointIp(point) !== undefined;
}

export function sendAvatarTestPoint(port: number, point: number, key: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const client = createSocket('udp4');
    const timeout = setTimeout(() => {
      client.close();
      reject(new Error('UDP 服务未返回结果'));
    }, 2000);
    client.once('close', () => clearTimeout(timeout));
    client.once('error', (error) => {
      client.close();
      reject(error);
    });
    client.once('message', (message) => {
      client.close();
      try {
        resolve(JSON.parse(message.toString()));
      } catch (error) {
        reject(error);
      }
    });
    client.connect(port, '127.0.0.1', () => {
      client.send(`${point} ${key}`);
    });
  });
}

export function avatarScreenIp(ip: unknown) {
  return typeof ip === 'string' && screenIps.has(ip) ? ip : undefined;
}

export function validControlKey(value: unknown, key: string) {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value) === key.length &&
    timingSafeEqual(Buffer.from(value), Buffer.from(key))
  );
}

type Target = {
  state: AssistantState;
  handle(event: ClientEvent): void;
};

export type AvatarPacketReceipt = {
  receivedAt: number;
  source: string;
  sourcePort: number;
  bytes: number;
  point?: number;
  result: string;
};

export type AudioForwardTarget = { host: string; port: number; timeoutMs?: number };

const audioPoints = new Set([65, 66, 67, 68, 69, 70]);
export const defaultAudioForwardTarget: AudioForwardTarget = { host: '193.168.1.99', port: 8765, timeoutMs: 2500 };

function forwardAudioPoint(point: number, target: AudioForwardTarget): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = createSocket('udp4');
    let settled = false;
    const finish = (error?: Error, reply?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      client.close();
      if (error) reject(error);
      else resolve(reply!);
    };
    const timeout = setTimeout(
      () => finish(new Error('调度中心音频服务未响应')),
      target.timeoutMs ?? 2500,
    );
    client.once('error', (error) => finish(error));
    client.once('message', (message) => finish(undefined, message.toString()));
    client.connect(target.port, target.host, () => client.send(String(point)));
  });
}

export function listenForAvatarControl(
  port: number,
  key: string,
  targets: (ip: string) => Target[],
  onReceive?: (receipt: AvatarPacketReceipt) => void,
  audioTarget: AudioForwardTarget = defaultAudioForwardTarget,
) {
  const socket = createSocket('udp4');
  socket.on('error', (error) => console.error('[avatar-control]', error.message));
  socket.on('message', async (message, peer) => {
    const receipt = (result: string, point?: number) =>
      onReceive?.({
        receivedAt: Date.now(),
        source: peer.address,
        sourcePort: peer.port,
        bytes: message.length,
        point,
        result,
      });
    // 未授权的包不回复，诊断只保留元数据。
    if (message.length > 128) {
      receipt('invalid_format');
      return;
    }
    const text = message.toString('utf8').trim();
    // 音频点只发点号；也接受带控制码的写法，转发时统一去掉控制码。
    const audioMatch = /^(\d{2})(?: ([a-f0-9]{32}))?$/u.exec(text);
    const audioPoint = audioMatch ? Number(audioMatch[1]) : undefined;
    if (audioPoint !== undefined && audioPoints.has(audioPoint)) {
      if (audioMatch?.[2] && !validControlKey(audioMatch[2], key)) {
        receipt('bad_key', audioPoint);
        socket.send(JSON.stringify({ ok: false, point: audioPoint, error: 'bad_key' }), peer.port, peer.address);
        return;
      }
      try {
        const reply = await forwardAudioPoint(audioPoint, audioTarget);
        receipt('audio_forwarded', audioPoint);
        socket.send(reply, peer.port, peer.address);
      } catch (error) {
        const messageText = error instanceof Error ? error.message : '调度中心音频服务未响应';
        receipt('audio_failed', audioPoint);
        socket.send(JSON.stringify({ ok: false, point: audioPoint, error: messageText }), peer.port, peer.address);
      }
      return;
    }
    const match = /^(\d{2}) ([a-f0-9]{32})$/u.exec(text);
    if (!match) {
      const point = /^\d{2}(?=\s|$)/u.exec(text);
      const reason = /^\d{2}$/u.test(text)
        ? 'missing_key'
        : /^(?:[a-f0-9]{2}\s*){35}$/iu.test(text)
          ? 'literal_hex'
          : 'invalid_format';
      receipt(reason, point ? Number(point[0]) : undefined);
      return;
    }
    const point = Number(match[1]);
    if (!validControlKey(match[2], key)) {
      receipt('bad_key', point);
      return;
    }
    const captions = point >= 73;
    const action = captions ? (point % 2 ? 'captions-on' : 'captions-off') : (point % 2 ? 'wake' : 'stop');
    const ip = avatarPointIp(point);
    const available = ip ? targets(ip) : [];
    const target = available.length === 1 ? available[0] : undefined;
    if (!target) {
      const error = !ip
        ? 'unknown_point'
        : available.length > 1
          ? 'multiple_sessions'
          : 'screen_offline';
      receipt(error, point);
      socket.send(JSON.stringify({ ok: false, point, error }), peer.port, peer.address);
      return;
    }
    const active = target.state !== 'IDLE';
    const dispatched = captions || action === 'wake' || active;
    if (dispatched) {
      target.handle(
        captions ? { type: 'captions', enabled: point % 2 === 1 } : action === 'wake'
          ? { type: 'wake', source: 'button' }
          : target.state === 'LISTENING'
            ? { type: 'finish-question' }
            : { type: 'interrupt', reason: 'stop' },
      );
    }
    receipt(dispatched ? 'dispatched' : 'already_in_state', point);
    socket.send(JSON.stringify({ ok: true, point, action, dispatched }), peer.port, peer.address);
  });
  socket.bind(port, '0.0.0.0');
  return socket;
}
