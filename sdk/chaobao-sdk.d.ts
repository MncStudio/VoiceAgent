type MicrophoneAccess = 'unknown' | 'allowed' | 'blocked' | 'unavailable';
type PlaybackAccess = 'unknown' | 'allowed' | 'blocked';
type WorkstationAudioStatus =
  | { managed: false }
  | { managed: true; microphone: 'enabled' | 'muted' | 'partial' | 'unknown'; speaker: 'enabled' | 'muted' | 'zero' | 'unknown'; volume?: number };
/**
 * 超宝 SDK 类型声明。运行时由超宝服务提供：`${baseUrl}/sdk/chaobao-sdk.js`。
 * 用法见 README「在其他项目中接入（SDK）」。
 */
export type AssistantState =
  'IDLE' | 'CANDIDATE' | 'LISTENING' | 'THINKING' | 'SPEAKING' | 'INTERRUPT';
export type ChaobaoConnection = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'closed';
export type ToolProgress = {
  toolId: string;
  name: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'finished';
  elapsedMs: number;
};
export type ChaobaoMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  interrupted?: boolean;
};
export type AudioStatus = {
  kws: string;
  vad: string;
  noise: string;
  speaker: string;
  /** 麦克风音量 0~1 */
  level: number;
  inputDb: number;
  processedDb: number;
  peak: number;
  clipping: boolean;
  speechProbability: number;
  speaking: boolean;
  gain: number;
  device: string;
  sampleRate: number;
  lastKeyword?: string;
  lastKeywordAt?: number;
  inputBlocked?: boolean;
  wakeDetectionOnly?: boolean;
  captureSettings?: {
    channelCount?: number;
    echoCancellation?: boolean;
    noiseSuppression?: boolean;
    autoGainControl?: boolean;
  };
};
export type AppConfig = {
  provider: 'demo' | 'dashscope' | 'local';
  qaProvider: 'demo' | 'openai' | 'yuxi';
  wakeWord: string;
  followupMs: number;
  /** 回答中需要唤醒才能语音打断；回答结束仍开放 followupMs 续问窗口。 */
  wakeRequired?: boolean;
  wakeAck?: string;
  /** 回答中再次唤醒后的应答，逗号分隔；为空时沿用 wakeAck。 */
  rewakeAck?: string;
  configured: boolean;
  llmModel: string;
  asrModel: string;
  ttsModel: string;
  turnModel: string;
  speculative: boolean;
  speakerThreshold?: number;
  speakerFocus?: boolean;
  speakerFocusMode?: 'strict' | 'balanced';
  microphone?: {
    gain: number;
    noiseSuppression: boolean;
    autoGainControl?: boolean;
    vadPositive: number;
    vadNegative: number;
    minSpeechMs?: number;
    redemptionMs?: number;
  };
  wakeMissLog?: boolean;
  wakeAsrFallback?: boolean;
  wakeAliases?: string[];
  wakeListenMs?: number;
  playbackInputGuard?: boolean;
  playbackWakeInterrupt?: boolean;
  playbackInputTailMs?: number;
  /** tokens：唤醒词的拼音 token 序列（每个元素一种读法），由服务端按 WAKE_WORD 生成。 */
  kws?: { threshold: number; boost: number; denoise: boolean; tokens?: string[] };
  assets: { kws: boolean; vad: boolean; speaker: boolean };
};
export type ServerEvent = { type: string; [key: string]: unknown };
export type PlaybackStats = {
  id?: string;
  playback: 'playing' | 'paused' | 'waiting' | 'no-track';
  packetsLost?: number;
  packetsReceived?: number;
  jitter?: number;
  jitterBufferDelay?: number;
  jitterBufferEmittedCount?: number;
  concealedSamples?: number;
  totalSamplesReceived?: number;
};
export type ChaobaoOptions = {
  /** 业务问答由宿主处理，通过 question 事件和 appendAnswer 回传正文。 */
  external?: boolean;
  /** 展厅数字人页面，允许按受信任网关识别的工作站 IP 接收中控点位。 */
  screenAvatar?: boolean;
  /** 按本机回放进度隔离唤醒应答的回声。 */
  guardLocalWakePlayback?: boolean;
  /** 回答预缓冲，优先保证语音连续播放。 */
  stableSpeech?: boolean;
  /** 请求语音回答携带可渲染的图表。 */
  answerCharts?: boolean;
  followSpokenCaptions?: boolean;
  /** 超宝服务地址，如 https://chaobao.example.com 或 /chaobao；缺省为当前页面同源。 */
  baseUrl?: string;
  /** 断线自动重连，默认 true。 */
  reconnect?: boolean;
  /** 记住麦克风开关，下次在用户首次点击 / 按键时自动恢复语音，默认 false。 */
  rememberVoice?: boolean;
};
export type ChaobaoEventMap = {
  tool: ToolProgress & { type: 'tool'; turnId: string };
  question: { turnId: string; text: string };
  state: { state: AssistantState; followupUntil?: number; interaction?: 'wake-required' | 'followup' | 'listening' | 'confirming' | 'thinking' | 'speaking' | 'interrupted' | 'playback' | 'paused'; serverNow?: number };
  transcript: { text: string; final: boolean };
  messages: ChaobaoMessage[];
  delta: { turnId: string; text: string };
  done: { turnId: string; text: string };
  captionPosition: { turnId: string; start: number; end: number } | null;
  /** 播报音量 0~1，驱动口型 */
  level: number;
  audio: AudioStatus;
  audioAccess: { microphone?: MicrophoneAccess; playback?: PlaybackAccess };
  connection: ChaobaoConnection;
  voice: boolean;
  wake: { chime: boolean };
  notice: string;
  error: string;
  connectionError: string;
  metrics: { name: string; ms: number };
  event: ServerEvent;
};
export declare class ChaobaoAssistant {
  constructor(options?: ChaobaoOptions);
  config?: AppConfig;
  state: AssistantState;
  connection: ChaobaoConnection;
  voice: boolean;
  messages: ChaobaoMessage[];
  partial: string;
  on<K extends keyof ChaobaoEventMap>(
    name: K,
    handler: (payload: ChaobaoEventMap[K]) => void,
  ): () => void;
  off<K extends keyof ChaobaoEventMap>(
    name: K,
    handler: (payload: ChaobaoEventMap[K]) => void,
  ): void;
  /** 读取服务端配置 */
  init(): Promise<AppConfig>;
  /** 建立会话（文字可用） */
  connect(): Promise<unknown>;
  /** 开启麦克风与语音（需在用户手势中调用） */
  enableVoice(): Promise<void>;
  disableVoice(): Promise<void>;
  toggleVoice(): Promise<void>;
  workstationAudioStatus(signal?: AbortSignal): Promise<WorkstationAudioStatus | undefined>;
  samplePlayback(): Promise<PlaybackStats | undefined>;
  /** 点按唤醒 */
  wake(): Promise<void>;
  sendText(text: string): Promise<void>;
  appendAnswer(turnId: string, text: string, done?: boolean): void;
  /** 停止当前回答 */
  stop(): void;
  /** 清空对话 */
  clearContext(): void;
  reset(): void;
  destroy(): Promise<void>;
}
export default ChaobaoAssistant;
