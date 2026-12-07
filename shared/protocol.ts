import { z } from 'zod';
export const stateNames = [
  'IDLE',
  'CANDIDATE',
  'LISTENING',
  'THINKING',
  'SPEAKING',
  'INTERRUPT',
] as const;
export type AssistantState = (typeof stateNames)[number];
export type Message = { role: 'user' | 'assistant' | 'system'; content: string };
export type CharMark = { char: string; startMs: number; endMs: number; estimated: boolean };
export type ToolProgress = {
  toolId: string;
  name: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'finished';
  elapsedMs: number;
};
export const clientEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('captions'), enabled: z.boolean() }),
  z.object({ type: z.literal('finish-question') }),
  z.object({
    type: z.literal('wake'),
    source: z.enum(['kws', 'button']),
    at: z.number().optional(),
  }),
  z.object({ type: z.literal('text'), text: z.string().trim().min(1).max(2000) }),
  z.object({
    type: z.literal('interrupt'),
    reason: z.enum(['wake', 'stop', 'pause', 'next', 'speech']),
    heardChars: z.number().int().min(0).max(20000).optional(),
  }),
  z.object({
    type: z.literal('vad'),
    speaking: z.boolean(),
    target: z.boolean(),
    utteranceId: z.string().min(1).max(128).optional(),
    valid: z.boolean().optional(),
    speechMs: z.number().min(0).max(600000).optional(),
  }),
  z.object({
    type: z.literal('speaker'),
    locked: z.boolean(),
    match: z.boolean(),
    /** 整句说完后的最终声纹结果（相似度与有效语音时长），用于追问放行判断。 */
    final: z.boolean().optional(),
    score: z.number().min(-1).max(1).optional(),
    speechMs: z.number().min(0).max(600000).optional(),
    utteranceId: z.string().min(1).max(128).optional(),
    wakeId: z.string().min(1).max(128).optional(),
    trusted: z.boolean().optional(),
    quality: z.enum(['clean', 'short', 'playback', 'unknown']).optional(),
  }),
  z.object({
    type: z.literal('playback'),
    turnId: z.string(),
    heardChars: z.number().int().min(0).max(20000),
    done: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('host-answer'),
    turnId: z.string().uuid(),
    text: z.string().max(2000),
    done: z.boolean().optional(),
  }),
  z.object({ type: z.literal('reset') }),
  z.object({ type: z.literal('clear-context') }),
  z.object({ type: z.literal('diagnose') }),
  z.object({ type: z.literal('keyword'), keyword: z.enum(['别说了', '暂停', '下一个']) }),
  // 播报隔离中的 KWS 候选：最多 3 秒 16kHz 单声道 int16 PCM，仅用于唤醒复核。
  z.object({
    type: z.literal('wake-audio'),
    pcm: z
      .string()
      .min(4)
      .max(128000)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/u),
  }),
]);
export type ClientEvent = z.infer<typeof clientEventSchema>;
export type AnswerChart = {
  type: 'bar' | 'line' | 'pie';
  title: string;
  unit?: string;
  categories: string[];
  series: { name: string; values: number[] }[];
};
export type VoicePointResult = {
  status: 'disabled' | 'no-match' | 'negated' | 'ambiguous' | 'sending' | 'sent' | 'failed';
  screenIp?: string;
  matches: { title: string; point: number | string; host: string; port: number }[];
  error?: string;
};

export type InteractionStatus = 'wake-required' | 'followup' | 'listening' | 'confirming' | 'thinking' | 'speaking' | 'interrupted' | 'playback' | 'paused';

export type ServerEvent =
  | ({ type: 'voice-point'; id: string; text: string } & VoicePointResult)
  | { type: 'captions'; enabled: boolean }
  | { type: 'state'; state: AssistantState; followupUntil?: number; interaction?: InteractionStatus; serverNow?: number }
  /** 收音排查信息，独立于对话记录，不会触发问答。 */
  | {
      type: 'heard';
      id: string;
      text: string;
      final: boolean;
      source: 'standby' | 'conversation' | 'wake-check' | 'manual' | 'playback';
      status: 'listening' | 'recognized' | 'empty' | 'error' | 'cancelled' | 'suppressed';
      detail?: string;
      utteranceId?: string;
      wakeId?: string;
      startedAt?: number;
      endedAt?: number;
      speechMs?: number;
      score?: number;
      speakerTrusted?: boolean;
      sampleQuality?: string;
      decisionReason?: string;
    }
  | { type: 'transcript'; text: string; final: boolean }
  | { type: 'question'; text: string; turnId: string }
  | ({ type: 'tool'; turnId: string } & ToolProgress)
  | { type: 'delta'; text: string; turnId: string }
  | {
      type: 'utterance';
      text: string;
      turnId: string;
      offset: number;
      marks: CharMark[];
      durationMs: number;
      estimated: boolean;
    }
  | {
      type: 'alignment';
      turnId: string;
      offset: number;
      marks: CharMark[];
      durationMs: number;
      estimated: boolean;
    }
  | { type: 'done'; turnId: string; text: string; chart?: AnswerChart }
  | { type: 'chart'; turnId: string; chart: AnswerChart }
  | { type: 'chart-error'; turnId: string; code: string; reason: string }
  | { type: 'interrupted'; turnId?: string; heardChars: number }
  | { type: 'duck'; active: boolean }
  | { type: 'error'; message: string; scope?: 'playback' }
  | { type: 'notice'; message: string }
  /** chime=true 时由浏览器播放提示音；否则服务端会在需要时播报语音应答。 */
  | {
      type: 'wake-confirmed';
      chime: boolean;
      wakeId?: string;
      audio?: string;
      sampleQuality?: 'clean' | 'short' | 'playback' | 'unknown';
      speechMs?: number;
    }
  | { type: 'speaker-enroll'; wakeId: string; utteranceId: string }
  /** 服务端即将播放唤醒应答（如“我在”），浏览器需恢复播放音量。 */
  | { type: 'ack'; text: string }
  /** 扩音器与麦克风分离时隔离回录；恢复事件在音频排空及尾音等待之后发出。 */
  | { type: 'input-gate'; active: boolean; wakeAllowed?: boolean }
  | { type: 'silent-switch'; active: boolean; host: string; point: string; resume?: 'manual-wake' }
  | { type: 'metrics'; name: string; ms: number };
