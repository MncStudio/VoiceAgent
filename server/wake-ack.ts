import { readFileSync } from 'node:fs';

export type WakeAckRecording = { text: string; pcm: Buffer };
/** 播放链路固定为 24kHz/mono/int16，显式校验，避免把 WAV 文件头当声音播放。 */
export function loadWakeAck(file: string, text: string): WakeAckRecording | undefined {
  if (!file) return undefined;
  const wav = readFileSync(file);
  if (
    wav.length < 44 ||
    wav.length > 240044 ||
    wav.toString('ascii', 0, 4) !== 'RIFF' ||
    wav.toString('ascii', 8, 12) !== 'WAVE'
  )
    throw new Error('唤醒应答文件必须是 5 秒内的 24kHz 单声道 16bit PCM WAV。');
  let valid = false,
    pcm: Buffer | undefined;
  for (let at = 12; at + 8 <= wav.length;) {
    const kind = wav.toString('ascii', at, at + 4),
      size = wav.readUInt32LE(at + 4),
      start = at + 8;
    if (start + size > wav.length) throw new Error('唤醒应答 WAV 数据不完整。');
    if (kind === 'fmt ' && size >= 16)
      valid =
        wav.readUInt16LE(start) === 1 &&
        wav.readUInt16LE(start + 2) === 1 &&
        wav.readUInt32LE(start + 4) === 24000 &&
        wav.readUInt16LE(start + 14) === 16;
    if (kind === 'data') pcm = wav.subarray(start, start + size);
    at = start + size + (size % 2);
  }
  if (!valid || !pcm?.length || pcm.length % 2 || !text.trim())
    throw new Error('唤醒应答 WAV 格式或应答文字无效。');
  let audible = false;
  for (let i = 0; i < pcm.length; i += 2)
    if (Math.abs(pcm.readInt16LE(i)) > 64) {
      audible = true;
      break;
    }
  if (!audible) throw new Error('唤醒应答 WAV 只有静音。');
  return { text: text.trim(), pcm };
}
