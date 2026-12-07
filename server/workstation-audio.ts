import { Agent, fetch } from 'undici';
import { z } from 'zod';
import type { WorkstationAudioStatus } from '../shared/audio-access.js';

const dispatcher = new Agent();
const microphoneSchema = z.object({
  enabled: z.boolean(),
  muted: z.boolean(),
  sources: z.array(z.object({ muted: z.boolean() })).optional(),
  lastError: z.string().nullable().optional(),
});
const speakerSchema = z.object({ muted: z.boolean(), volume: z.number().nonnegative() });
const cache = new Map<string, { expires: number; result: Promise<WorkstationAudioStatus> }>();

type MicrophoneState = 'enabled' | 'muted' | 'partial' | 'unknown';
type SpeakerState = 'enabled' | 'muted' | 'zero' | 'unknown';

function microphoneState(mic: z.infer<typeof microphoneSchema> | undefined): MicrophoneState {
  return !mic || mic.lastError || mic.muted === mic.enabled
    ? 'unknown'
    : mic.muted
      ? 'muted'
      : mic.sources?.some((source) => source.muted)
        ? 'partial'
        : 'enabled';
}

function speakerState(output: z.infer<typeof speakerSchema> | undefined): SpeakerState {
  return !output ? 'unknown' : output.muted ? 'muted' : output.volume === 0 ? 'zero' : 'enabled';
}

async function read<T>(ip: string, path: '/microphone' | '/volume', schema: z.ZodType<T>) {
  try {
    const response = await fetch(`http://${ip}:8765${path}`, {
      dispatcher,
      redirect: 'error',
      signal: AbortSignal.timeout(1200),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    return schema.parse(await response.json());
  } catch {
    return undefined;
  }
}

export function readWorkstationAudio(ip: string): Promise<WorkstationAudioStatus> {
  const now = Date.now();
  const cached = cache.get(ip);
  if (cached && now < cached.expires) return cached.result;
  const result = Promise.all([
    read(ip, '/microphone', microphoneSchema),
    read(ip, '/volume', speakerSchema),
  ]).then(([mic, output]): WorkstationAudioStatus => ({
    managed: true,
    microphone: microphoneState(mic),
    speaker: speakerState(output),
    volume: output?.volume,
  }));
  cache.set(ip, { expires: now + 2500, result });
  return result;
}

export async function readWorkstationMicrophone(ip: string): Promise<{ state: MicrophoneState; reachable: boolean }> {
  const mic = await read(ip, '/microphone', microphoneSchema);
  return { state: microphoneState(mic), reachable: mic !== undefined };
}

export async function setWorkstationMicrophone(
  ip: string,
  enabled: boolean,
): Promise<{ state: MicrophoneState; reachable: true }> {
  const response = await fetch(`http://${ip}:8765/microphone/${enabled ? 'on' : 'off'}`, {
    dispatcher,
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`工作站麦克风设置失败：HTTP ${response.status}`);
  }
  const mic = microphoneSchema.parse(await response.json());
  cache.delete(ip);
  return { state: microphoneState(mic), reachable: true };
}

export async function readWorkstationSpeaker(
  ip: string,
): Promise<{ state: SpeakerState; volume?: number; reachable: boolean }> {
  const output = await read(ip, '/volume', speakerSchema);
  return { state: speakerState(output), volume: output?.volume, reachable: output !== undefined };
}

export async function setWorkstationSpeaker(
  ip: string,
  enabled: boolean,
): Promise<{ state: SpeakerState; volume?: number; reachable: true }> {
  const response = await fetch(`http://${ip}:8765/volume/mute/${enabled ? 'off' : 'on'}`, {
    dispatcher,
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`工作站声音设置失败：HTTP ${response.status}`);
  }
  const output = speakerSchema.parse(await response.json());
  cache.delete(ip);
  return { state: speakerState(output), volume: output.volume, reachable: true };
}

export async function changeWorkstationVolume(
  ip: string,
  delta: number,
): Promise<{ state: SpeakerState; volume: number; reachable: true }> {
  const before = await readWorkstationSpeaker(ip);
  if (!before.reachable || before.volume === undefined) throw new Error('工作站音频服务未响应');
  const target = Math.max(0, Math.min(100, Math.round(before.volume + delta)));
  if (target !== before.volume) {
    const response = await fetch(`http://${ip}:8765/volume/${target}`, {
      dispatcher,
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`工作站音量设置失败：HTTP ${response.status}`);
    }
    await response.body?.cancel();
    cache.delete(ip);
  }
  const after = await readWorkstationSpeaker(ip);
  if (!after.reachable || after.volume === undefined) throw new Error('工作站音频服务未响应');
  return { state: after.state, volume: after.volume, reachable: true };
}
