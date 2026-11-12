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
    microphone:
      !mic || mic.lastError || mic.muted === mic.enabled
        ? 'unknown'
        : mic.muted
          ? 'muted'
          : mic.sources?.some((source) => source.muted)
            ? 'partial'
            : 'enabled',
    speaker: !output
      ? 'unknown'
      : output.muted
        ? 'muted'
        : output.volume === 0
          ? 'zero'
          : 'enabled',
    volume: output?.volume,
  }));
  cache.set(ip, { expires: now + 2500, result });
  return result;
}
