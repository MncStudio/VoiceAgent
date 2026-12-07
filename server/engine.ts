import { randomUUID } from 'node:crypto';
import { MicrophoneTest } from './mic-test.js';
import { AnswerChartStream, CHART_PROMPT } from './answer-chart.js';
import type { AssistantState, ClientEvent, Message, ServerEvent, VoicePointResult } from '../shared/protocol.js';
import type { Providers, ASRStream } from './providers/types.js';
import {
  AudioRing,
  estimatedMarks,
  hasWake,
  findWake,
  incomplete,
  incompleteLevel,
  isBackchannel,
  isEcho,
  nextSpeechSegment,
  stripWake,
  wakeList,
} from './audio.js';
import type { SemanticPolicy } from './semantic.js';
import { AsyncQueue, Semaphore, prebufferSpeech } from './providers/queue.js';
import { trimPcmEdges, trimPcmStream } from './providers/pcm-edges.js';
import type { PcmEdgeTrimOptions } from './providers/pcm-edges.js';
import type { WakeAckRecording } from './wake-ack.js';
export interface AudioOutput {
  write(pcm: Buffer, signal: AbortSignal): Promise<void>;
  drain(): Promise<void>;
  clear(): void;
}
/**
 * 识别通道的用途：
 * - verify：空闲时 KWS 候选，用环形缓冲复核唤醒词；
 * - verify-speaking：播报/思考中 KWS 候选，复核通过后直接沿用这条识别流聆听；
 * - barge：播报中检测到目标说话人，先压低音量再判断是否真的打断；
 * - query：普通聆听（点按唤醒、追问、打断后）。
 */
type ListenMode = 'verify' | 'verify-speaking' | 'barge' | 'query';
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** 唤醒应答音频缓存：同一音色下“我在”只合成一次，之后零延迟播放。 */
const ackCache = new Map<string, Promise<Buffer>>();
export class Conversation {
  state: AssistantState = 'IDLE';
  readonly microphoneTest: MicrophoneTest;
  readonly ring = new AudioRing();
  readonly history: Message[] = [];
  private generation = 0;
  /** 回答（LLM / TTS）生命周期。 */
  private abort = new AbortController();
  /** 识别生命周期，与回答分开：打断时停止回答但保留正在进行的识别。 */
  private listenAbort = new AbortController();
  private asr?: ASRStream;
  private hearingId = randomUUID();
  private fallbackEcho = { text: '', until: 0 };
  private asrWakeAt = -Infinity;
  private diagnosticAbort?: AbortController;
  private asrReady?: Promise<void>;
  private pendingAudio: Buffer[] = [];
  private transcript = '';
  private committed = '';
  private lastFinal = false;
  private lastResultAt = 0;
  private candidate = false;
  private barge = false;
  private turnId?: string;
  private answer = '';
  private heardChars = 0;
  private followupUntil = 0;
  private endpoint?: ReturnType<typeof setTimeout>;
  private timeout?: ReturnType<typeof setTimeout>;
  private duckTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private processing = Promise.resolve();
  private speechAt = 0;
  private userSpeaking = false;
  private finishingQuestion = false;
  private recognizerEpoch = 0;
  private speakerLocked = false;
  private speakerTrusted = false;
  private sampleQuality = 'unknown';
  private speakerMatch = false;
  private ownerWakeId?: string;
  private wakeUtteranceId?: string;
  private utteranceId?: string;
  private utteranceMs?: number;
  private voiceSegments = new Map<
    string,
    {
      wakeId?: string;
      ms?: number;
      score?: number;
      startedAt?: number;
      endedAt?: number;
      trusted?: boolean;
      reason?: string;
      enrolled?: boolean;
    }
  >();
  private lastSpeechAudio?: { pcm: Buffer; at: number };
  private followupListening = false;
  private acking?: AbortController;
  /** 应答代次：新的唤醒 / 打断 / 停止会作废尚未播出的应答。 */
  private ackEpoch = 0;
  /** 当前应答播完的时刻；回答的语音排在应答之后播放。 */
  private ackDone?: Promise<void>;
  private waitingForAck = false;
  private inputGate?: { token: number; id: string; label: string; wakeAllowed: boolean; tailMs: number };
  private silentGate?: { host: string; point: string };
  private inputGateToken = 0;
  private inputGateRelease?: Promise<void>;
  private isolatedWake?: AbortController;
  private spokenSegments: { text: string; at: number }[] = [];
  private keywordCandidate?: '别说了' | '暂停' | '下一个';
  private keywordEcho = '';
  /** 当前回答这一轮在 history 中的起点（用户问题的位置）。 */
  private turnStart = 0;
  /** 被停止的那一轮的起点：再次唤醒时整轮移出上下文，不再回答之前的问题。 */
  private stoppedTurnStart?: number;
  /** 回答中本地唤醒命中、已停止回答，正在复核唤醒词。 */
  private rewaking = false;
  /** 唤醒复核期间最后一次识别结果，复核失败时写日志，便于判断是哪一级没通过。 */
  private lastVerifyText = '';
  /** 唤醒已在哪条识别流上确认过：同一条流上晚到的 KWS 候选不再重新复核。 */
  private wakeEpoch = -1;
  /** 免唤醒打断停止回答的时刻与识别流：随后识别出唤醒词时按“回答中再次唤醒”处理。 */
  private bargeStop = { epoch: -1, at: 0 };
  /** 本地唤醒在哪条识别流期间命中过：命中过才允许宽松匹配（容忍一个音节听错）。 */
  private kwsEpoch = -1;
  /** 当前识别流最近一次原始识别结果。 */
  private lastRaw = '';
  /** 刚播过的应答文本，识别结果开头若是它的回声需去掉。 */
  private ackEcho = '';
  private ackEchoVariantsUntil = 0;
  /** 当前这句话说完后的整句声纹结果。 */
  private verdict?: { match: boolean; score?: number; speechMs?: number };
  private noSpeechMs = 6000;
  private decisionEpoch = 0;
  private decisionAbort?: AbortController;
  private hostAnswer?: { turnId: string; queue: AsyncQueue<string>; size: number };
  private speculative?: { text: string; queue: AsyncQueue<string>; abort: AbortController };
  private speculationTimer?: ReturnType<typeof setTimeout>;
  /**
   * 未唤醒旁听：待机（以及 WAKE_REQUIRED 下回答中）有人开口但端侧唤醒没命中时，
   * 单独开一条识别流听这句话，说完只写日志“听成了什么”，不触发任何对话。
   */
  private probe?: {
    id: string;
    stream?: ASRStream;
    pending: Buffer[];
    abort: AbortController;
    committed: string;
    partial: string;
    finalSeen: boolean;
    echoText: string;
    state: AssistantState;
    done?: ReturnType<typeof setTimeout>;
    limit: ReturnType<typeof setTimeout>;
  };
  constructor(
    private p: Providers,
    private output: (e: ServerEvent) => void,
    private opts: {
      /** 唤醒词，可用逗号分隔多个（如“你好小圆,你好小月”）。 */
      wakeWord: string;
      /** 唤醒词常被识别成的近音写法（如“你好小严”），复核时也算唤醒。 */
      wakeAliases?: string[];
      /** 只说唤醒词时播报的短应答（随机选一条）；为空时只播提示音。 */
      wakeAck?: string[];
      /** 回答过程中再次唤醒时的短应答；为空时沿用 wakeAck。 */
      rewakeAck?: string[];
      followupMs: number;
      thinkingAck?: string;
      preferTtsSentence?: boolean;
      /** 连续几句并成一次 TTS 请求（音色/语调更连贯）；1 = 逐句，旧行为。 */
      ttsBatchSentences?: number;
      /** 合并批次的最大字数；到上限先发当前批次。 */
      ttsBatchMaxChars?: number;
      onVoiceQuestion?: (text: string, report: (result: VoicePointResult) => void) => void;
      /** 识别结果进入问答前做一次受限纠错（现场同音字多）；超时或失败即用原文。 */
      correct?: (text: string) => Promise<string>;
      longTtsPrebuffer?: boolean;
      stableSpeech?: boolean;
      /** TTS 每段首尾静音裁剪参数（现场 TTS 自带 200–380ms 首尾静音）；false 关闭。 */
      edgeTrim?: PcmEdgeTrimOptions | false;
      /** 开播前先攒多少毫秒音频、最长等多久（0 表示不缓冲，收到即播）。 */
      prebufferMs?: number;
      prebufferTimeoutMs?: number;
      answerCharts?: boolean;
      /** 回答中需要唤醒才能语音打断；回答后的限时续问始终开放。 */
      wakeRequired?: boolean;
      /** 句子明显没说完（“帮我查询”）时，停顿多久才当作说完；默认 3000ms。 */
      incompleteMs?: number;
      semantic?: SemanticPolicy;
      speculative?: boolean;
      /** 宿主负责业务问答，只把正文增量交给语音队列。 */
      external?: boolean;
      /** 整句声纹低于该分数且时长足够时才判为他人；默认 0.35。 */
      speakerReject?: number;
      speakerFocus?: boolean;
      speakerFocusMode?: 'strict' | 'balanced';
      speakerThreshold?: number;
      /** 没唤醒时也识别开口的内容并写日志（排查唤醒词没喊醒 / 听错），不影响对话；默认关闭。 */
      missLog?: boolean;
      /** 只在待机、句首完整匹配配置的唤醒词/别名时允许 ASR 兜底。 */
      asrWakeFallback?: boolean;
      listenMs?: number;
      /** 现场回录隔离：普通输入关闭，可单独放行经复核的唤醒快照。 */
      playbackInputGuard?: boolean;
      playbackWakeInterrupt?: boolean;
      playbackInputTailMs?: number;
      /** 单独为存在扩声延迟的屏幕配置唤醒应答尾音隔离。 */
      wakeAckTailMs?: number;
      wakeAckRecording?: WakeAckRecording;
      wakeAckDelayMs?: number;
    },
    private audio?: AudioOutput,
  ) {
    this.microphoneTest = new MicrophoneTest(p.asr);
    this.wakeWords = wakeList([...wakeList(opts.wakeWord), ...wakeList(opts.wakeAliases)]);
  }
  /** 复核时认可的全部写法：唤醒词（可多个）+ 近音写法（WAKE_WORD_ALIASES）。 */
  private wakeWords: string[];
  private get balancedFocus() {
    return this.opts.speakerFocus && this.opts.speakerFocusMode === 'balanced';
  }
  private emit(e: ServerEvent) {
    if (e.type === 'heard' && (e.source === 'conversation' || e.source === 'wake-check')) {
      const id = e.utteranceId ?? this.utteranceId;
      const segment = id ? this.voiceSegments.get(id) : undefined;
      e = {
        utteranceId: id,
        wakeId: this.ownerWakeId,
        startedAt: segment?.startedAt,
        endedAt: segment?.endedAt,
        speechMs: segment?.ms,
        score: segment?.score,
        speakerTrusted: this.speakerTrusted,
        sampleQuality: this.sampleQuality,
        decisionReason: segment?.reason,
        ...e,
      };
    }
    this.output(e);
  }
  private get listenMs() {
    return this.opts.listenMs ?? 6000;
  }
  private blockInput(label: string, allowWake = false, tailMs = this.opts.playbackInputTailMs ?? 1000) {
    if (!this.opts.playbackInputGuard) return undefined;
    const token = ++this.inputGateToken;
    this.inputGateRelease = undefined;
    const wakeAllowed = allowWake && this.opts.playbackWakeInterrupt !== false;
    this.inputGate = { token, id: randomUUID(), label, wakeAllowed, tailMs };
    this.closeProbe(true, '播报开始，已隔离扩音器回录');
    this.closeRecognizer();
    this.ring.clear();
    this.userSpeaking = false;
    this.speechAt = 0;
    this.verdict = undefined;
    clearTimeout(this.endpoint);
    clearTimeout(this.speculationTimer);
    this.abortSpeculation();
    this.decisionAbort?.abort();
    this.decisionEpoch++;
    this.emit({ type: 'input-gate', active: true, ...(wakeAllowed ? { wakeAllowed: true } : {}) });
    this.emit(this.getStatus());
    this.emit({
      type: 'heard',
      id: this.inputGate.id,
      source: 'playback',
      text: label,
      final: false,
      status: 'suppressed',
      detail: wakeAllowed
        ? '普通收音已隔离；仍检测唤醒词，候选经 ASR 复核后才停止回答。'
        : '暂停识别扩音器回录；播完及尾音结束后恢复收音。',
    });
    return token;
  }
  private releaseInput(token = this.inputGate?.token): Promise<void> {
    if (token === undefined || this.inputGate?.token !== token) return Promise.resolve();
    if (this.inputGateRelease) return this.inputGateRelease;
    const gate = this.inputGate;
    const release = (async () => {
      await (gate.tailMs > 0 ? delay(gate.tailMs) : undefined);
      if (this.disposed || this.inputGate?.token !== token) return;
      this.isolatedWake?.abort();
      this.inputGate = undefined;
      this.inputGateRelease = undefined;
      this.ring.clear();
      this.userSpeaking = false;
      this.speechAt = 0;
      // 丢掉播报前识别流及其晚到结果，新的提问从空缓冲开始。
      this.emit({ type: 'input-gate', active: !!this.silentGate });
      this.emit(this.getStatus());
      this.emit({
        type: 'heard',
        id: gate.id,
        source: 'playback',
        text: gate.label,
        final: true,
        status: 'suppressed',
        detail: '播报及尾音隔离结束，已恢复收音。',
      });
      if (this.state === 'LISTENING') {
        const saved = {
          transcript: this.transcript,
          committed: this.committed,
          final: this.lastFinal,
        };
        try {
          await this.listen('query', 0);
          if (this.inputGate || this.state !== 'LISTENING') return;
          // 保留用户在“唤醒词+问题”中已经说出的内容。
          this.transcript = saved.transcript;
          this.committed = saved.committed;
          this.lastFinal = saved.final;
          this.armNoSpeech(this.listenMs);
          if (this.transcript) this.scheduleEndpoint(this.transcript);
        } catch (error) {
          this.fail(error);
        }
      }
    })();
    this.inputGateRelease = release;
    return release;
  }
  attachAudio(audio: AudioOutput) {
    this.audio = audio;
    // 语音一接通就预合成应答，第一次唤醒也不用等 TTS。
    for (const text of [...(this.opts.wakeAck ?? []), ...(this.opts.rewakeAck ?? []), ...(this.opts.thinkingAck ? [this.opts.thinkingAck] : [])])
      void this.ackAudio(text).catch(() => {});
  }
  private ackAudio(text: string) {
    if (this.opts.wakeAckRecording?.text === text)
      return Promise.resolve(this.opts.wakeAckRecording.pcm);
    let cached = ackCache.get(text);
    if (!cached) {
      cached = (async () => {
        const chunks: Buffer[] = [];
        for await (const pcm of this.p.tts.synth(text, AbortSignal.timeout(5000))) chunks.push(pcm);
        const pcm = Buffer.concat(chunks);
        if (!pcm.length) throw new Error('唤醒应答合成没有返回音频。');
        return pcm;
      })();
      cached.catch(() => ackCache.delete(text));
      ackCache.set(text, cached);
    }
    return cached;
  }
  private acks(rewake: boolean) {
    return (rewake && this.opts.rewakeAck?.length ? this.opts.rewakeAck : this.opts.wakeAck) ?? [];
  }
  /**
   * 每次唤醒都先应一声（“我在”）。用户还在说（一句话直达）时等这句说完再应答，
   * 不盖住用户的话；应答不因用户开口而中断，回答的语音排在应答之后播放。
   */
  private acknowledge(texts: string[], immediate = false) {
    if (!texts.length || this.p.demo || !this.audio) return;
    this.stopAck();
    const epoch = ++this.ackEpoch,
      audio = this.audio;
    const requestedAt = performance.now();
    const live = () => epoch === this.ackEpoch && !this.disposed;
    this.waitingForAck = true;
    const done = (async () => {
      try {
        // 用户继续说问题时不盖住人声；安静后按配置的短间隔直接播放应答。
        const start = performance.now();
        let quietSince = performance.now();
        while (!immediate && live() && performance.now() - start < 10000) {
          if (this.userSpeaking || (this.asr?.batch && this.asr.pending))
            quietSince = performance.now();
          else if (performance.now() - quietSince >= (this.opts.wakeAckDelayMs ?? 250)) break;
          await delay(30);
        }
        if (!live()) return;
        const text = texts[Math.floor(Math.random() * texts.length)];
        let pcm: Buffer;
        let synthesisTimeout: ReturnType<typeof setTimeout> | undefined;
        try {
          pcm = await Promise.race([
            this.ackAudio(text),
            new Promise<never>((_, reject) => {
              synthesisTimeout = setTimeout(() => reject(new Error('应答合成超时')), 5500);
            }),
          ]);
        } catch {
          if (live())
            this.emit({ type: 'notice', message: '语音提示暂不可用。' });
          return;
        } finally {
          clearTimeout(synthesisTimeout);
        }
        if (!live() || !pcm.length) return;
        const controller = new AbortController();
        this.acking = controller;
        this.ackEcho = text;
        this.ackEchoVariantsUntil = performance.now() + pcm.length / 48 + 4000;
        const inputToken = this.blockInput(`唤醒应答：${text}`, false, this.opts.wakeAckTailMs ?? 0);
        this.emit({ type: 'ack', text });
        this.emit({
          type: 'metrics',
          name: 'wakeAck',
          ms: Math.round(performance.now() - requestedAt),
        });
        try {
          // 唤醒应答的 WAV 自带 220ms 前导静音，削掉后“我在”更快出声。
          const voice = this.opts.edgeTrim === false ? pcm : trimPcmEdges(pcm, this.opts.edgeTrim);
          await audio.write(voice, controller.signal);
          await audio.drain();
        } catch {
          // 新的唤醒 / 打断停止了应答
        } finally {
          if (this.acking === controller) this.acking = undefined;
          await this.releaseInput(inputToken);
          if (live()) this.ackEchoVariantsUntil = performance.now() + 4000;
        }
      } finally {
        if (live()) {
          this.waitingForAck = false;
          if (this.state === 'LISTENING' && !this.transcript && !this.userSpeaking)
            this.armNoSpeech(this.listenMs);
        }
      }
    })();
    this.ackDone = done;
  }
  private stopAck() {
    this.waitingForAck = false;
    this.ackEpoch++;
    this.ackDone = undefined;
    if (!this.acking) return;
    this.acking.abort();
    this.acking = undefined;
    this.audio?.clear();
  }
  private setState(state: AssistantState) {
    // 状态变化（唤醒、开始回答、回答结束）时旁听作废：这句话已经有了去处。
    if (this.probe && state !== this.probe.state) this.closeProbe();
    this.state = state;
    this.emit(this.getStatus());
  }
  /** 正常广播与重连使用同一份服务端状态，不让界面根据 IDLE 猜测。 */
  getStatus(): Extract<ServerEvent, { type: 'state' }> {
    const serverNow = Date.now();
    const interaction = this.silentGate ? 'paused'
      : this.inputGate && ['IDLE', 'LISTENING'].includes(this.state) ? 'playback'
      : this.state === 'IDLE' ? (this.followupUntil > serverNow ? 'followup' : 'wake-required')
      : ({ LISTENING: 'listening', CANDIDATE: 'confirming', THINKING: 'thinking',
           SPEAKING: 'speaking', INTERRUPT: 'interrupted' } as const)[this.state];
    return { type: 'state', state: this.state, followupUntil: this.followupUntil, interaction, serverNow };
  }
  getStatusEvents(): ServerEvent[] {
    // 先同步输入门和静默开关，再发交互状态，解除断线前遗留的暂停标记。
    return [
      { type: 'input-gate', active: !!(this.inputGate || this.silentGate),
        ...(this.inputGate?.wakeAllowed ? { wakeAllowed: true } : {}) },
      { type: 'silent-switch', active: !!this.silentGate,
        host: this.silentGate?.host ?? '', point: this.silentGate?.point ?? '',
        ...(this.silentGate ? { resume: 'manual-wake' as const } : {}) },
      this.getStatus(),
    ];
  }
  startMicrophoneTest() {
    if (this.state !== 'IDLE' || this.inputGate || this.silentGate || this.disposed)
      throw new Error('请等待回答结束并回到待命后再录音');
    this.closeProbe();
    this.closeRecognizer();
    this.ring.clear();
    return this.microphoneTest.start();
  }
  handle(event: ClientEvent) {
    if (event.type === 'clear-context') {
      // A new answer may already have started while an older popup was closing.
      if (!this.disposed && !this.turnId) {
        this.history.length = 0;
        this.stoppedTurnStart = undefined;
        this.abortSpeculation();
      }
      return;
    }
    if (event.type === 'captions') {
      this.emit(event);
      return;
    }
    if (this.silentGate) {
      if (event.type === 'wake' && event.source === 'button') this.releaseSilentSwitch();
      else return;
    }
    if (this.microphoneTest.active && !['interrupt', 'reset'].includes(event.type)) return;
    if (this.microphoneTest.active) this.microphoneTest.cancel();
    if (event.type === 'wake-audio') {
      void this.verifyIsolatedWake(event.pcm);
      return;
    }
    if (event.type === 'diagnose') {
      void this.diagnose();
      return;
    }
    if (event.type === 'host-answer') {
      const host = this.hostAnswer;
      if (!host || event.turnId !== host.turnId) return;
      host.size += event.text.length;
      if (host.size > 20000) {
        this.fail(new Error('朗读内容超过 20000 字。'));
        return;
      }
      if (event.text) host.queue.push(event.text);
      if (event.done) {
        clearTimeout(this.timeout);
        host.queue.end();
      }
      return;
    }
    if (event.type === 'finish-question') {
      void this.finishQuestion().catch((error) => this.fail(error));
      return;
    }
    // Stop/cancel must never sit behind a slow network operation.
    if (event.type === 'interrupt') {
      this.interrupt(event.reason, event.heardChars, true);
      return;
    }
    if (event.type === 'playback') {
      if (event.turnId === this.turnId)
        this.heardChars = Math.max(this.heardChars, Math.min(event.heardChars, this.answer.length));
      return;
    }
    if (event.type === 'vad') {
      if (this.inputGate || this.finishingQuestion) return;
      if (event.utteranceId && !event.speaking && event.utteranceId !== this.utteranceId) return;
      if (event.speaking && !this.userSpeaking) {
        this.lastSpeechAudio = undefined;
        this.utteranceId = event.utteranceId;
        this.utteranceMs = undefined;
        if (event.utteranceId) {
          this.voiceSegments.set(event.utteranceId, {
            wakeId: this.ownerWakeId,
            startedAt: Date.now(),
            trusted: this.speakerTrusted,
          });
          if (this.voiceSegments.size > 32)
            this.voiceSegments.delete(this.voiceSegments.keys().next().value!);
        }
        if (this.opts.speakerFocus) this.speakerMatch = false;
      }
      if (!event.speaking && event.valid === false) {
        this.lastSpeechAudio = undefined;
        this.userSpeaking = false;
        this.closeProbe(true, '杂音片段：有效人声过短，已取消识别');
        if (this.state === 'LISTENING' && !this.candidate)
          this.continueListening('杂音片段：有效人声过短，未提交问答');
        this.ring.clear();
        return;
      }
      if (!event.speaking) {
        this.utteranceMs = event.speechMs;
        if (this.utteranceId) {
          const segment = this.voiceSegments.get(this.utteranceId);
          if (segment) {
            segment.ms = event.speechMs;
            segment.endedAt = Date.now();
          }
        }
        this.lastSpeechAudio = { pcm: this.ring.snapshot(), at: performance.now() };
      }
      this.vad(event.speaking, event.target);
      return;
    }
    if (event.type === 'speaker') {
      if (this.opts.speakerFocus) {
        if (!this.ownerWakeId || event.wakeId !== this.ownerWakeId) return;
        if (event.final && event.utteranceId) {
          const segment = this.voiceSegments.get(event.utteranceId);
          if (segment?.wakeId === event.wakeId) segment.score = event.score;
        }
        if (event.utteranceId && event.utteranceId !== this.utteranceId) return;
        // 锁定推理允许跨过“我在”隔离，但片段判定不能跨片段/跨唤醒覆盖。
        if (!event.utteranceId) {
          this.speakerLocked = event.locked;
          this.speakerTrusted = event.trusted === true;
          this.sampleQuality = event.quality ?? (event.locked ? 'clean' : 'unknown');
          return;
        }
      }
      if (this.inputGate) return;
      this.speakerLocked = event.locked;
      this.speakerMatch = event.match;
      if (event.final) this.verdict = event;
      return;
    }
    this.processing = this.processing
      .then(async () => {
        if (this.disposed) return;
        if (event.type === 'reset') {
          this.cancel();
          this.history.length = 0;
          this.answer = '';
          this.turnId = undefined;
          this.heardChars = 0;
          this.transcript = '';
          this.committed = '';
          this.ring.clear();
          this.followupUntil = 0;
          this.setState('IDLE');
        }
        if (event.type === 'wake') await this.wake(event.source);
        if (event.type === 'keyword') await this.checkKeyword(event.keyword);
        if (event.type === 'text') {
          this.cancel();
          this.transcript = event.text;
          void this.respond(event.text);
        }
      })
      .catch((error) => this.fail(error));
  }
  ingest(pcm: Buffer) {
    if (this.silentGate) return;
    if (this.microphoneTest.active) {
      this.microphoneTest.ingest(pcm);
      return;
    }
    if (this.inputGate) return;
    this.ring.push(pcm);
    if (this.probe) {
      if (this.probe.stream) this.probe.stream.write(pcm);
      else if (this.probe.pending.length < 150) this.probe.pending.push(Buffer.from(pcm));
    }
    if (this.finishingQuestion) return;
    if (this.asr) {
      const stream = this.asr;
      stream.write(pcm);
      if (this.state === 'LISTENING' && this.userSpeaking && !this.candidate) {
        const utteranceId = this.utteranceId;
        stream.preview?.((text) => {
          if (this.asr !== stream || this.utteranceId !== utteranceId || this.inputGate ||
              this.state !== 'LISTENING' || !this.userSpeaking || this.candidate) return;
          const partial = this.stripAckEcho(stripWake(text, this.wakeWords)).trim();
          if (partial && !isBackchannel(partial)) {
            this.emit({ type: 'transcript', text: this.committed + partial, final: false });
          }
        });
      }
    } else if (this.asrReady && this.pendingAudio.length < 150)
      this.pendingAudio.push(Buffer.from(pcm));
  }
  private closeRecognizer() {
    this.recognizerEpoch++;
    this.listenAbort.abort();
    this.listenAbort = new AbortController();
    this.asr?.close();
    this.asr = undefined;
    this.asrReady = undefined;
    this.pendingAudio = [];
  }
  /** keepAck：开始回答时保留正在播放的唤醒应答，回答排在它之后。 */
  private cancel(keepAck = false) {
    this.finishingQuestion = false;
    this.verdict = undefined;
    this.isolatedWake?.abort();
    this.hostAnswer?.queue.end();
    this.hostAnswer = undefined;
    if (!keepAck) this.stopAck();
    if (!keepAck) void this.releaseInput();
    this.generation++;
    this.abort.abort();
    this.abort = new AbortController();
    this.closeRecognizer();
    clearTimeout(this.endpoint);
    clearTimeout(this.timeout);
    clearTimeout(this.duckTimer);
    clearTimeout(this.speculationTimer);
    this.abortSpeculation();
    this.decisionAbort?.abort();
    this.decisionEpoch++;
    if (!keepAck || !this.acking) this.audio?.clear();
    this.emit({ type: 'duck', active: false });
    this.candidate = false;
    this.keywordCandidate = undefined;
    this.keywordEcho = '';
    this.barge = false;
    this.followupListening = false;
  }
  /** 停止当前回答（LLM / TTS / 播放），保留正在进行的识别流。 */
  private stopResponse() {
    const turnId = this.turnId,
      heardChars = this.heardChars;
    if (turnId) this.stoppedTurnStart = this.turnStart;
    this.generation++;
    this.abort.abort();
    this.abort = new AbortController();
    clearTimeout(this.duckTimer);
    clearTimeout(this.timeout);
    this.abortSpeculation();
    this.hostAnswer?.queue.end();
    this.hostAnswer = undefined;
    this.audio?.clear();
    this.emit({ type: 'duck', active: false });
    this.barge = false;
    this.candidate = false;
    this.retainHeard();
    this.followupUntil = 0;
    this.emit({ type: 'interrupted', turnId, heardChars });
  }
  private retainHeard() {
    if (this.turnId && this.answer) {
      const heard = this.answer.slice(0, this.heardChars);
      if (heard) {
        this.history.push({ role: 'assistant', content: heard });
        this.fallbackEcho = { text: heard, until: performance.now() + 1500 };
      }
    }
    this.answer = '';
    this.turnId = undefined;
    this.heardChars = 0;
  }
  /** 回放起点从 VAD 判定开口前约 400ms 开始，避免截掉句首。 */
  private preRoll(minimum = 700) {
    if (!this.speechAt) return minimum;
    return Math.min(3000, Math.max(minimum, performance.now() - this.speechAt + 400));
  }
  private stripAckEcho(text: string) {
    const echo = this.ackEcho.replace(/[\s\p{P}]/gu, '');
    if (!echo) return text;
    const echoes = [echo];
    // 投资建设实测回录近音，仅在实际播报后的短窗口处理，不改写用户原文。
    if ((this.opts.wakeAckTailMs ?? 0) > 0 && echo === '我在请说' &&
        performance.now() <= this.ackEchoVariantsUntil)
      echoes.push('我再请说', '我在挺说');
    let remaining = text;
    while (remaining) {
      let cut = 0;
      for (const candidate of echoes) {
        let matched = 0;
        for (const part of remaining.matchAll(/[^\s\p{P}]/gu)) {
          if (!candidate.startsWith(part[0], matched)) break;
          matched += part[0].length;
          if (matched === candidate.length) { cut = Math.max(cut, part.index + part[0].length); break; }
        }
      }
      if (!cut) break;
      remaining = remaining.slice(cut).replace(/^[\s\p{P}]+/u, '');
    }
    const compact = remaining.replace(/[\s\p{P}]/gu, '');
    return compact.length >= 2 && echoes.some(candidate => candidate.startsWith(compact) || candidate.endsWith(compact)) ? '' : remaining;
  }
  private interrupt(reason: string, heard?: number, manual = false) {
    // 思考时的手动打断取消当前问题，并重新聆听。
    const stopThinking = manual && reason === 'stop' && this.state === 'THINKING';
    if (heard !== undefined) this.heardChars = Math.min(heard, this.answer.length);
    const turnId = this.turnId,
      heardChars = this.heardChars,
      turnStart = this.turnStart;
    this.cancel();
    this.retainHeard();
    // 点按唤醒打断：这一轮整轮移出上下文，不再回答之前的问题。
    if ((reason === 'wake' || stopThinking) && turnId) this.history.splice(turnStart);
    this.stoppedTurnStart = undefined;
    this.followupUntil = 0;
    this.emit({ type: 'interrupted', turnId, heardChars });
    this.setState('INTERRUPT');
    if ((reason === 'stop' && !stopThinking) || reason === 'pause') {
      this.setState('IDLE');
      return;
    }
    this.setState('LISTENING');
    // 点按打断时缓冲里多是播报回声，只回放很短的一段。
    void this.listen('query', stopThinking ? 0 : reason === 'wake' ? 300 : 700).catch((e) => this.fail(e));
    if (reason === 'wake') this.acknowledge(this.acks(true), true);
  }
  /** 视频/文档切屏后持续静默，仅平板/按钮手动唤醒可恢复。 */
  silentSwitch(host: string, point: string) {
    if (this.disposed || this.microphoneTest.active) return false;
    const turnId = this.turnId, heardChars = this.heardChars;
    this.closeProbe();
    this.cancel();
    this.retainHeard();
    this.stoppedTurnStart = undefined;
    this.followupUntil = 0;
    this.silentGate = { host: String(host || ''), point: String(point || '') };
    this.ring.clear();
    this.emit({ type: 'interrupted', turnId, heardChars });
    this.setState('IDLE');
    this.emit({ type: 'input-gate', active: true });
    this.emit({ type: 'silent-switch', active: true, ...this.silentGate, resume: 'manual-wake' });
    return true;
  }
  private releaseSilentSwitch() {
    const gate = this.silentGate;
    if (!gate) return;
    this.silentGate = undefined;
    this.ring.clear();
    this.emit({ type: 'silent-switch', active: false, ...gate });
    this.emit({ type: 'input-gate', active: !!this.inputGate });
  }
  private async wake(source: 'button' | 'kws') {
    if (source === 'kws' && (this.inputGate || this.state === 'CANDIDATE')) return;
    // 同一段语音的 KWS 事件可能晚于 HTTP ASR 返回，不能再次打断刚开始的回答。
    if (source === 'kws' && performance.now() - this.asrWakeAt < 1600)
      return this.setState(this.state);
    this.closeProbe();
    if (source === 'kws' && this.state === 'LISTENING' && (this.asr || this.asrReady)) {
      // 这条识别流上已确认过唤醒（识别结果先于本地唤醒到达），不重复复核、不重复应答。
      // 浏览器命中本地唤醒时已先显示“疑似唤醒”，重发当前状态让界面恢复。
      if (this.wakeEpoch === this.recognizerEpoch) return this.setState(this.state);
      // 刚被免唤醒打断停掉回答：唤醒词就在这条识别流里，直接沿用它确认，不重开连接、不丢句首。
      if (this.rewakeOpen()) {
        this.kwsEpoch = this.recognizerEpoch;
        if (hasWake(this.lastRaw, this.wakeWords, true)) this.confirmWake(this.lastRaw, true);
        else this.setState(this.state);
        return;
      }
      return this.setState(this.state);
    }
    if (this.state === 'SPEAKING' || this.state === 'THINKING') {
      if (source === 'button') {
        this.interrupt('wake');
        return;
      }
      // 噪声造成的 KWS 候选不能打断回答，先保持当前状态并完成 ASR 复核。
      if (this.candidate) return;
      this.rewaking = true;
      this.candidate = true;
      this.keywordCandidate = undefined;
      this.keywordEcho = this.answer;
      if (this.asr || this.asrReady) {
        // 免唤醒打断的识别流已在运行，直接用它复核（唤醒词可能已在识别结果里）。
        clearTimeout(this.duckTimer);
        this.duckTimer = setTimeout(() => this.finishBarge(), 2500);
        if (this.lastRaw) this.onTranscript(this.lastRaw, false, 'barge');
        return;
      }
      this.p.asr.warm?.();
      await this.listen('verify-speaking');
      return;
    }
    if (this.state !== 'CANDIDATE') this.rewaking = false;
    this.cancel();
    this.followupUntil = 0;
    this.candidate = source === 'kws';
    this.setState(this.candidate ? 'CANDIDATE' : 'LISTENING');
    if (this.p.demo) {
      this.setState('LISTENING');
      this.emit({ type: 'notice', message: '演示模式：请在下方输入文字。' });
      return;
    }
    if (source === 'button') {
      if (this.opts.speakerFocus)
        this.emit({ type: 'wake-confirmed', chime: false, ...this.newOwner() });
      this.acknowledge(this.acks(false), true);
    }
    await this.listen(source === 'kws' ? 'verify' : 'query');
  }
  private async checkKeyword(keyword: '别说了' | '暂停' | '下一个') {
    if (this.inputGate) return;
    if ((this.state !== 'SPEAKING' && this.state !== 'THINKING') || this.candidate) return;
    this.closeProbe();
    this.candidate = true;
    this.keywordCandidate = keyword;
    this.keywordEcho = this.answer;
    await this.listen('verify-speaking');
  }
  /** 播报中的独立短音频仅复核唤醒，不开启普通旁听、不把回录当问题。 */
  private async verifyIsolatedWake(encoded: string) {
    const gate = this.inputGate;
    if (!gate?.wakeAllowed || this.state !== 'SPEAKING' || this.isolatedWake || this.disposed)
      return;
    const pcm = Buffer.from(encoded, 'base64');
    if (pcm.length < 3200 || pcm.length > 96000 || pcm.length % 2) return;
    const controller = new AbortController();
    this.isolatedWake = controller;
    const generation = this.generation;
    const cutoff = performance.now() - 4000;
    const reference = this.spokenSegments
      .filter((_, i, all) => i === all.length - 1 || all[i + 1].at >= cutoff)
      .map((s) => s.text)
      .join('');
    const live = () =>
      !controller.signal.aborted &&
      !this.disposed &&
      this.generation === generation &&
      this.inputGate?.token === gate.token &&
      this.state === 'SPEAKING';
    const id = randomUUID();
    let raw = '',
      failure = '',
      reported = false,
      stream: ASRStream | undefined;
    let finish!: () => void;
    const complete = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const onAbort = () => finish();
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const timeout = setTimeout(() => {
      failure = '复核超时';
      finish();
    }, 5000);
    this.emit({ type: 'duck', active: true });
    this.emit({
      type: 'heard',
      id,
      source: 'wake-check',
      text: '',
      final: false,
      status: 'listening',
      detail: '回答中检测到唤醒候选，已压低音量并复核。',
    });
    try {
      const opening = this.p.asr
        .open(
          (result) => {
            if (live()) {
              raw = result.text;
              if (result.final) finish();
            }
          },
          () => {
            failure = '复核识别失败';
            finish();
          },
          controller.signal,
        )
        .then((opened) => {
          stream = opened;
          if (!live()) opened.close();
          return opened;
        });
      const opened = await Promise.race([opening, complete.then(() => undefined)]);
      if (opened && live()) {
        opened.write(pcm);
        opened.finish();
        await complete;
      }
      if (!live()) return;
      // 已有本地 KWS 命中，沿用常规复核的拼音容错，末尾两个音节仍必须匹配。
      // 回录可与真实唤醒混在一句转写中，只比较匹配的唤醒片段，不能让整句回声占比否定它。
      const match = findWake(raw, this.wakeWords, true);
      const confirmed =
        !failure &&
        !!match &&
        !findWake(reference, this.wakeWords, true) &&
        !isEcho(raw.slice(match.start, match.end), reference);
      reported = true;
      this.emit({
        type: 'heard',
        id,
        source: 'wake-check',
        text: raw,
        final: true,
        status: failure ? 'error' : raw ? 'recognized' : 'empty',
        detail: confirmed
          ? '回答中唤醒复核通过，已停止原回答。'
          : `${failure || '未通过完整唤醒词或回声复核'}，原回答继续。`,
      });
      if (!confirmed) return;
      const tail = stripWake(raw, this.wakeWords).trim();
      // 转写中唤醒词后面也可能夹着旧回答的回录，不能作为一句话直达的新问题。
      // 混有播报前缀时，重叠语音的尾部不可靠，仅确认打断，等应答后重新收问题。
      // ASR 还可能把“小能”与回录的“能源”合并，留下单个“源”或错字；不直接提交残字。
      const plainTail = tail.replace(/[\s\p{P}]/gu, '');
      const echoTail =
        isEcho(raw.slice(0, match!.start), reference) ||
        isEcho(tail, reference) ||
        plainTail.length === 1;
      const question = echoTail ? '' : tail;
      // 先关闭这个播放段的候选入口，避免迟到的 KWS 与即将播报的“我在”重复触发。
      gate.wakeAllowed = false;
      this.emit({ type: 'input-gate', active: true });
      this.confirmWake(raw, true, pcm, true);
      if (question && !isBackchannel(question)) {
        this.transcript = question;
        this.committed = question;
        this.lastFinal = true;
        this.emit({ type: 'transcript', text: question, final: false });
      }
    } catch {
      if (live()) {
        reported = true;
        this.emit({
          type: 'heard',
          id,
          source: 'wake-check',
          text: raw,
          final: true,
          status: 'error',
          detail: '唤醒复核失败，原回答继续。',
        });
      }
    } finally {
      clearTimeout(timeout);
      controller.signal.removeEventListener('abort', onAbort);
      controller.abort();
      stream?.close();
      if (!reported)
        this.emit({
          type: 'heard',
          id,
          source: 'wake-check',
          text: raw,
          final: true,
          status: 'cancelled',
          detail: '原回答已结束或已切换，本次唤醒复核作废。',
        });
      if (this.isolatedWake === controller) {
        this.isolatedWake = undefined;
        this.emit({ type: 'duck', active: false });
      }
    }
  }
  private armNoSpeech(ms = this.noSpeechMs) {
    this.noSpeechMs = ms;
    clearTimeout(this.timeout);
    this.timeout = setTimeout(() => this.finishListening(), ms);
  }
  private async listen(mode: ListenMode, preRollMs = 700, noSpeechMs = this.listenMs) {
    if (this.p.demo) return;
    this.closeRecognizer();
    this.hearingId = randomUUID();
    const recognizerEpoch = this.recognizerEpoch,
      signal = this.listenAbort.signal,
      verify = mode === 'verify' || mode === 'verify-speaking';
    this.transcript = '';
    this.committed = '';
    this.lastRaw = '';
    this.lastFinal = false;
    this.lastResultAt = performance.now();
    this.noSpeechMs = noSpeechMs;
    const initial = this.ring.snapshot();
    this.pendingAudio = [];
    const ready = (async () => {
      const stream = await this.p.asr.open(
        (result) => {
          if (recognizerEpoch !== this.recognizerEpoch || signal.aborted) return;
          if (
            this.opts.speakerFocus &&
            result.utteranceId &&
            result.utteranceId !== this.utteranceId
          ) {
            const segment = this.voiceSegments.get(result.utteranceId);
            if (
              !segment ||
              segment.wakeId !== this.ownerWakeId ||
              !(
                (segment.ms !== undefined && segment.ms < 1000) ||
                (this.balancedFocus
                  ? !segment.trusted ||
                    segment.score === undefined ||
                    segment.score >= (this.opts.speakerReject ?? 0.35)
                  : segment.score !== undefined &&
                    segment.score >= (this.opts.speakerThreshold ?? 0.5))
              )
            ) {
              this.emit({
                type: 'heard',
                id: randomUUID(),
                source: 'conversation',
                text: result.text,
                final: true,
                status: 'suppressed',
                detail: '旧片段不属于当前说话人或声纹不明，未拼入当前问题；需要时请完整重说',
              });
              return;
            }
          }
          this.onTranscript(result.text, result.final, mode, result.utteranceId);
        },
        (error) => {
          if (recognizerEpoch === this.recognizerEpoch && !signal.aborted) {
            if (mode === 'verify-speaking' && this.candidate) this.finishBarge();
            else this.fail(error);
          }
        },
        signal,
      );
      if (recognizerEpoch !== this.recognizerEpoch || signal.aborted) {
        stream.close();
        return;
      }
      this.asr = stream;
      const bytes = Math.floor(preRollMs * 16) * 2;
      stream.write(verify ? initial : initial.subarray(Math.max(0, initial.length - bytes)));
      for (const pcm of this.pendingAudio) stream.write(pcm);
      this.pendingAudio = [];
      this.asrReady = undefined;
    })();
    this.asrReady = ready;
    try {
      await ready;
    } catch (error) {
      // 旧连接的握手失败可能晚于打断 / 下一轮提问，不能再取消当前对话。
      if (recognizerEpoch !== this.recognizerEpoch || signal.aborted) return;
      if (mode === 'verify-speaking' && this.candidate) {
        this.finishBarge();
        return;
      }
      throw error;
    }
    if (recognizerEpoch !== this.recognizerEpoch) return;
    // 超时从识别连接就绪后开始计算，握手时间不再吃掉判断窗口。
    if (mode === 'verify' && this.candidate) {
      clearTimeout(this.timeout);
      this.timeout = setTimeout(() => this.finishListening(), 2500);
    } else if (mode === 'verify-speaking' && this.candidate) {
      clearTimeout(this.duckTimer);
      this.duckTimer = setTimeout(() => this.finishBarge(), 2500);
    } else if (mode === 'barge' && this.barge) {
      clearTimeout(this.duckTimer);
      // 思考时没有播报压着，多给一点时间等识别结果。
      this.duckTimer = setTimeout(
        () => this.finishBarge(),
        this.state === 'THINKING' ? 2000 : 1200,
      );
    } else if (mode === 'query') this.armNoSpeech(noSpeechMs);
    // HTTP 文件识别：唤醒可能晚于端侧 VAD 停顿到达，先提交已回放的唤醒片段。
    if (this.asr?.batch && !this.userSpeaking) this.asr.finish(this.utteranceId);
  }
  private rewakeOpen() {
    return (
      this.bargeStop.epoch === this.recognizerEpoch && performance.now() - this.bargeStop.at < 4000
    );
  }
  /**
   * 唤醒确认。rewake=true 表示回答（思考 / 播报）过程中再次唤醒：立即停止回答，
   * 只说了唤醒词就应答一声（REWAKE_ACK，默认“你好”）等用户提问；唤醒词后直接接了
   * 问题（一句话直达）则不应答，直接听完回答新问题。
   */
  private newOwner(pcm?: Buffer, playback = false) {
    if (!this.opts.speakerFocus) return {};
    this.ownerWakeId = randomUUID();
    this.wakeUtteranceId = this.utteranceId;
    const previous = this.utteranceId ? this.voiceSegments.get(this.utteranceId) : undefined;
    this.voiceSegments.clear();
    const sampleQuality = playback
      ? 'playback'
      : this.utteranceMs === undefined
        ? 'unknown'
        : this.utteranceMs < 1000
          ? 'short'
          : 'clean';
    this.speakerTrusted = false;
    this.sampleQuality = sampleQuality;
    if (this.utteranceId)
      this.voiceSegments.set(this.utteranceId, {
        ...previous,
        wakeId: this.ownerWakeId,
        ms: this.utteranceMs,
        trusted: false,
      });
    this.speakerLocked = false;
    this.speakerMatch = false;
    this.verdict = undefined;
    return {
      wakeId: this.ownerWakeId,
      sampleQuality,
      speechMs: this.utteranceMs,
      ...(pcm?.length ? { audio: pcm.subarray(-96000).toString('base64') } : {}),
    };
  }
  private confirmWake(raw: string, rewake: boolean, pcm?: Buffer, playback = false) {
    playback ||= this.state === 'SPEAKING';
    const owner = this.newOwner(
      pcm ??
        (!this.userSpeaking && this.lastSpeechAudio
          ? this.lastSpeechAudio.pcm
          : this.ring.snapshot()),
      playback,
    );
    rewake ||= this.rewaking;
    this.rewaking = false;
    this.candidate = false;
    this.keywordCandidate = undefined;
    this.keywordEcho = '';
    this.wakeEpoch = this.recognizerEpoch;
    this.lastVerifyText = '';
    console.info(`[wake] ${rewake ? '回答中再次唤醒' : '复核通过'}：“${raw}”`);
    if (this.state === 'SPEAKING' || this.state === 'THINKING' || this.barge || this.turnId)
      this.stopResponse();
    else {
      clearTimeout(this.duckTimer);
      this.emit({ type: 'duck', active: false });
    }
    // 再次唤醒：被打断的那一轮（问题 + 已播出的半句回答）整轮移出上下文，不再回答之前的问题。
    if (rewake && this.stoppedTurnStart !== undefined) this.history.splice(this.stoppedTurnStart);
    this.stoppedTurnStart = undefined;
    this.barge = false;
    this.followupListening = false;
    this.setState('LISTENING');
    const acks = this.acks(rewake);
    const voiceAck = !!acks.length && !this.p.demo && !!this.audio;
    this.emit({ type: 'wake-confirmed', chime: !voiceAck, ...owner });
    this.emit({ type: 'notice', message: rewake ? '已停止回答，请说。' : '我在，请说。' });
    // 打断时已显示的半句（多是唤醒词本身）清掉，下面按去掉唤醒词后的内容重新显示。
    this.transcript = '';
    this.committed = '';
    this.emit({ type: 'transcript', text: '', final: false });
    this.armNoSpeech(this.listenMs);
    this.ackEcho = '';
    // 每次唤醒都应答；一句话直达时等用户说完再应答，随后回答新问题。
    if (voiceAck) this.acknowledge(acks);
  }
  private onTranscript(raw: string, final: boolean, mode: ListenMode, sourceUtteranceId?: string) {
    if (this.inputGate) return;
    if (
      this.opts.speakerFocus &&
      (!sourceUtteranceId || sourceUtteranceId === this.utteranceId) &&
      !this.candidate &&
      this.state === 'LISTENING' &&
      final &&
      this.utteranceId &&
      this.utteranceId !== this.wakeUtteranceId &&
      hasWake(raw, this.wakeWords)
    )
      this.confirmWake(raw, false);
    this.emit({
      type: 'heard',
      id: this.hearingId,
      source: mode.startsWith('verify') ? 'wake-check' : 'conversation',
      ...(sourceUtteranceId ? { utteranceId: sourceUtteranceId } : {}),
      text: raw,
      final,
      status: raw.trim() ? 'recognized' : 'empty',
    });
    this.lastResultAt = performance.now();
    this.lastRaw = raw;
    if (this.finishingQuestion) {
      const clean = this.stripAckEcho(stripWake(raw, this.wakeWords)).trim();
      if (clean && !isBackchannel(clean)) {
        this.transcript = this.committed + clean;
        this.lastFinal = final;
        if (final) this.committed = this.transcript;
        this.emit({ type: 'transcript', text: this.transcript, final: false });
      }
      return;
    }
    const speakingNow = this.state === 'SPEAKING' || this.state === 'THINKING';
    if (this.candidate) {
      if (this.keywordCandidate) {
        const words = raw.replace(/[\s\p{P}\p{S}]/gu, '');
        if (
          !isEcho(raw, this.answer || this.keywordEcho) &&
          ['别说了', '暂停', '下一个'].includes(words)
        ) {
          this.interrupt(words === '下一个' ? 'next' : 'stop');
        } else this.lastVerifyText = raw;
        return;
      }
      if (!hasWake(raw, this.wakeWords, true)) {
        this.lastVerifyText = raw;
        return;
      }
      // 播报内容本身含唤醒词时，残余回声不能算唤醒。
      if (
        (speakingNow || mode === 'verify-speaking') &&
        isEcho(raw, this.answer || this.keywordEcho)
      )
        return;
      this.confirmWake(raw, speakingNow || mode === 'verify-speaking' || mode === 'barge');
    } else if (this.barge) {
      // 播报时过滤播报内容的回声；思考时还没出声，只过滤唤醒应答“我在”的回声。
      if (isEcho(raw, this.state === 'SPEAKING' ? this.answer : '')) return;
      if (this.ackEcho && isEcho(raw, this.ackEcho)) return;
      if (hasWake(raw, this.wakeWords)) this.confirmWake(raw, true);
      else if (isBackchannel(raw)) {
        if (final) this.finishBarge();
        return;
      } else {
        // 思考中（用户还没听到任何回答）本人开口：丢掉刚才的问题，只回答新说的话，
        // 刚才的问题也移出上下文，不会连带回答。
        const pending = this.state === 'THINKING' && !!this.turnId;
        // 确认是真实打断：停止回答，沿用这条识别流继续聆听，不重新建连、不丢句首。
        this.stopResponse();
        if (pending && this.stoppedTurnStart !== undefined) {
          this.history.splice(this.stoppedTurnStart);
          this.stoppedTurnStart = undefined;
        }
        this.bargeStop = { epoch: this.recognizerEpoch, at: performance.now() };
        this.setState('LISTENING');
        this.armNoSpeech(this.listenMs);
      }
    } else if (
      this.state === 'LISTENING' &&
      this.wakeEpoch !== this.recognizerEpoch &&
      this.rewakeOpen() &&
      hasWake(raw, this.wakeWords, this.kwsEpoch === this.recognizerEpoch)
    )
      // 打断时先听到“你好…”就停了回答，随后才认出完整唤醒词：同样按再次唤醒处理。
      this.confirmWake(raw, true);
    else if (mode !== 'query' && this.state !== 'LISTENING') return;
    let clean = stripWake(raw, this.wakeWords);
    // 只清除含唤醒词的同一片段留下的语气/称呼尾字，不删除普通问题中的有意义单字。
    if (
      hasWake(raw, this.wakeWords, true) &&
      /^(?:[吗呢啊呀吧嗯呃哦噢哥][，。！？、,.!?\s]*)+$/u.test(clean.trim())
    ) {
      this.emit({
        type: 'heard',
        id: this.hearingId,
        source: 'conversation',
        text: raw,
        final,
        status: 'suppressed',
        detail: '唤醒尾字已忽略，继续等待完整问题',
      });
      this.armNoSpeech(this.listenMs);
      return;
    }
    clean = this.stripAckEcho(clean);
    if (!clean.trim() || isBackchannel(clean)) {
      if (this.state === 'LISTENING') this.armNoSpeech(this.listenMs);
      return;
    }
    this.transcript = this.committed + clean;
    this.lastFinal = final;
    if (final) this.committed = this.transcript;
    if (this.state === 'LISTENING') this.armNoSpeech();
    if (this.transcript) {
      this.emit({ type: 'transcript', text: this.transcript, final: false });
      if (!this.userSpeaking) this.scheduleEndpoint(this.transcript);
    }
  }
  /**
   * 已锁定声纹时判断这句话是否放行。只有“足够长且明显不像本人”才拒绝；
   * 短句、边缘分数或声纹未算完一律放行，避免本人追问被误拒。
   */
  private async speakerAccepted() {
    if (this.opts.speakerFocus) {
      const wakeId = this.ownerWakeId,
        utteranceId = this.utteranceId;
      const start = performance.now();
      while (
        !this.verdict &&
        !(this.utteranceMs !== undefined && this.utteranceMs < 1000) &&
        !(this.speakerLocked && utteranceId && utteranceId === this.wakeUtteranceId) &&
        performance.now() - start < (this.balancedFocus ? 300 : 800)
      )
        await delay(30);
      if (wakeId !== this.ownerWakeId || utteranceId !== this.utteranceId) return false;
      const ms = this.verdict?.speechMs ?? this.utteranceMs;
      if (this.balancedFocus) {
        const short = ms !== undefined && ms < 1000;
        const different =
          !short &&
          this.speakerLocked &&
          this.speakerTrusted &&
          this.verdict?.score !== undefined &&
          this.verdict.score < (this.opts.speakerReject ?? 0.35);
        const reason = short
          ? '短句放行'
          : !this.speakerTrusted
            ? '声纹待确认，优先接题'
            : this.verdict?.score === undefined
              ? '声纹结果未到，优先接题'
              : different
                ? '可信声纹明确不匹配'
                : this.verdict.score < (this.opts.speakerThreshold ?? 0.5)
                  ? '声纹中间分数，优先接题'
                  : '声纹匹配';
        const segment = utteranceId ? this.voiceSegments.get(utteranceId) : undefined;
        if (segment) segment.reason = reason;
        if (different) {
          this.emit({ type: 'notice', message: '已忽略非当前说话人的内容，请继续说。' });
          return false;
        }
        if (
          utteranceId &&
          wakeId &&
          segment &&
          !segment.enrolled &&
          ms !== undefined &&
          ms >= 1000 &&
          utteranceId !== this.wakeUtteranceId &&
          (!this.speakerTrusted ||
            (this.verdict?.score ?? -1) >= (this.opts.speakerThreshold ?? 0.5))
        ) {
          segment.enrolled = true;
          this.emit({ type: 'speaker-enroll', wakeId, utteranceId });
        }
        return true;
      }
      if (ms !== undefined && ms < 1000) {
        this.emit({
          type: 'heard',
          id: this.hearingId,
          source: 'conversation',
          text: this.transcript,
          final: true,
          status: 'recognized',
          detail: '短句放行：优先接收不足 1 秒的问题',
        });
        return true;
      }
      if (
        this.speakerLocked &&
        this.verdict?.score !== undefined &&
        this.verdict.score >= (this.opts.speakerThreshold ?? 0.5)
      )
        return true;
      if (this.speakerLocked && utteranceId && utteranceId === this.wakeUtteranceId) return true;
      const different =
        this.speakerLocked &&
        this.verdict?.score !== undefined &&
        this.verdict.score < (this.opts.speakerReject ?? 0.35);
      this.emit({
        type: 'notice',
        message: different
          ? '已忽略非当前说话人的内容，请继续说。'
          : '当前说话人判断不清，请重新唤醒或再说一遍。',
      });
      return false;
    }
    // 明确唤醒后的首个问题不因远场声纹误差被静默丢弃；声纹仍用于免唤醒追问。
    if (this.opts.wakeRequired && !this.followupListening) return true;
    if (!this.speakerLocked || this.speakerMatch) return true;
    const start = performance.now();
    while (!this.verdict && performance.now() - start < 400) await delay(30);
    const v = this.verdict;
    if (!v || v.match) return true;
    return !(
      (v.speechMs ?? 0) >= 1000 &&
      v.score !== undefined &&
      v.score < (this.opts.speakerReject ?? 0.35)
    );
  }
  private lastAnswer() {
    for (let i = this.history.length - 1; i >= 0; i--)
      if (this.history[i].role === 'assistant') return this.history[i].content;
    return '';
  }
  /** 丢弃这句话并回到待机；追问窗口剩余时间保留，本人仍可继续追问。 */
  private dropUtterance() {
    const until = this.followupUntil;
    this.cancel();
    this.closeRecognizer();
    this.transcript = '';
    this.committed = '';
    this.emit({ type: 'transcript', text: '', final: false });
    const left = until - Date.now();
    this.followupUntil = left > 0 ? until : 0;
    if (left > 0)
      this.timeout = setTimeout(() => {
        this.followupUntil = 0;
        this.setState('IDLE');
      }, left);
    this.setState('IDLE');
  }
  private continueListening(detail: string) {
    this.emit({
      type: 'heard',
      id: this.hearingId,
      source: 'conversation',
      text: this.transcript,
      final: true,
      status: 'suppressed',
      detail,
    });
    clearTimeout(this.endpoint);
    this.decisionEpoch++;
    this.closeRecognizer();
    this.transcript = '';
    this.committed = '';
    this.userSpeaking = false;
    this.verdict = undefined;
    this.utteranceId = undefined;
    this.utteranceMs = undefined;
    this.ring.clear();
    this.emit({ type: 'transcript', text: '', final: false });
    void this.listen('query', 0).catch((e) => this.fail(e));
  }
  /** 中控结束提问：冻结本次收音，收齐识别结果后直接提交。 */
  private async finishQuestion() {
    if (this.state !== 'LISTENING' || this.candidate || this.finishingQuestion) return;
    this.finishingQuestion = true;
    this.userSpeaking = false;
    clearTimeout(this.endpoint);
    clearTimeout(this.timeout);
    clearTimeout(this.speculationTimer);
    this.decisionAbort?.abort();
    this.decisionEpoch++;
    const generation = this.generation;
    this.setState('THINKING');
    try {
      await this.asrReady;
    } catch (error) {
      if (generation === this.generation && !this.disposed) this.fail(error);
      return;
    }
    if (generation !== this.generation || this.disposed) return;
    const stream = this.asr;
    stream?.finish(this.utteranceId);
    const start = performance.now();
    while (generation === this.generation && !this.disposed &&
      (stream?.batch ? stream.pending : !this.lastFinal) &&
      performance.now() - start < (stream?.batch ? 30000 : 900)) await delay(30);
    if (generation !== this.generation || this.disposed) return;
    if (stream?.pending) {
      this.fail(new Error('提问识别超时，请重新唤醒后提问。'));
      return;
    }
    const text = this.transcript.trim();
    if (!text) {
      this.cancel();
      this.setState('IDLE');
      this.emit({ type: 'notice', message: '尚未识别到问题，请重新唤醒后提问。' });
      return;
    }
    this.submitVoiceQuestion(text);
  }
  private finishListening() {
    if (this.finishingQuestion) return;
    if (this.inputGate && this.state === 'LISTENING') {
      this.armNoSpeech(this.listenMs);
      return;
    }
    if (this.waitingForAck && this.state === 'LISTENING' && !this.candidate) {
      this.timeout = setTimeout(() => this.finishListening(), 1000);
      return;
    }
    if (
      this.asr?.batch &&
      (this.asr.pending || (this.userSpeaking && performance.now() - this.speechAt < 30000))
    ) {
      this.timeout = setTimeout(() => this.finishListening(), 250);
      return;
    }
    // 用户还在说（例如追问开头被短暂静音分隔），不因“无结果”超时结束聆听。
    if (
      !this.candidate &&
      this.userSpeaking &&
      this.state === 'LISTENING' &&
      performance.now() - this.speechAt < 10000
    ) {
      this.armNoSpeech(1000);
      return;
    }
    const text = this.transcript;
    const wasCandidate = this.candidate;
    if (this.candidate) this.logRejected();
    if (!text || this.candidate) {
      const stopped = this.rewaking && this.candidate;
      this.rewaking = false;
      this.cancel();
      if (stopped && !this.opts.wakeRequired) {
        // 回答已因本地唤醒停止但复核没通过：打开追问窗口，用户可直接说话。
        this.followupUntil = Date.now() + this.opts.followupMs;
        this.timeout = setTimeout(() => {
          this.followupUntil = 0;
          this.setState('IDLE');
        }, this.opts.followupMs);
      }
      this.setState('IDLE');
      if (!wasCandidate && !stopped)
        this.emit({ type: 'notice', message: '等待问题超时，已回到待命。请重新说唤醒词。' });
      return;
    }
    if (this.opts.speakerFocus) {
      if (this.userSpeaking) this.armNoSpeech(1000);
      else this.scheduleEndpoint(text);
    } else this.submitVoiceQuestion(text);
  }
  /**
   * 等这句话的字收齐：流式识别的中间结果常常还差句尾一两个字（“你是谁”先出“你是”），
   * 句尾要等句末 final（ASR 断句静音 + 链路延迟）才补上。VAD 判停时 final 往往还在路上，
   * 所以没拿到 final 就继续等，最多 maxMs；final 一到会重新排期提交（见 scheduleEndpoint）。
   */
  private async settle(maxMs = 900) {
    const start = performance.now();
    while (!this.lastFinal && performance.now() - start < maxMs) await delay(40);
  }
  private scheduleEndpoint(text: string) {
    clearTimeout(this.endpoint);
    clearTimeout(this.speculationTimer);
    this.decisionAbort?.abort();
    const decision = ++this.decisionEpoch;
    if (this.opts.speculative && !this.opts.external && !incomplete(text))
      this.speculationTimer = setTimeout(() => this.startSpeculation(text), 120);
    const commit = async () => {
      const stale = () =>
        decision !== this.decisionEpoch ||
        !!this.inputGate ||
        this.userSpeaking ||
        this.candidate ||
        this.state !== 'LISTENING';
      if (stale()) return;
      await this.settle();
      if (stale()) return;
      if (!(await this.speakerAccepted()) || stale()) {
        if (!stale()) {
          if (this.opts.speakerFocus)
            this.continueListening('非当前说话人或声纹不确定，未提交问答；继续等待当前说话人');
          else this.dropUtterance();
        }
        return;
      }
      if (
        this.followupListening &&
        this.transcript.length >= 4 &&
        isEcho(this.transcript, this.lastAnswer())
      ) {
        // 播报结束后的残余回声被识别成了“追问”。
        this.dropUtterance();
        return;
      }
      if (this.followupListening && this.opts.semantic) {
        this.decisionAbort = new AbortController();
        try {
          const directed = await this.opts.semantic.directed(
            this.transcript,
            this.history,
            AbortSignal.any([this.decisionAbort.signal, AbortSignal.timeout(1000)]),
          );
          if (decision !== this.decisionEpoch) return;
          if (!directed) {
            this.dropUtterance();
            return;
          }
        } catch {
          // 判断超时不拒答：已通过声纹 / VAD 门控的追问默认视为对助手说的。
          if (decision !== this.decisionEpoch) return;
        }
      }
      this.followupListening = false;
      this.submitVoiceQuestion(this.transcript);
    };
    const level = incompleteLevel(text),
      dangling = level === 2,
      pause = dangling ? (this.opts.incompleteMs ?? 3000) : 1500;
    // 没说完时“无语音”超时不能早于断句等待，否则用户想下文时会被提前提交。
    if (dangling && this.state === 'LISTENING') {
      clearTimeout(this.timeout);
      this.timeout = setTimeout(
        () => this.finishListening(),
        Math.max(this.noSpeechMs, pause + 1500),
      );
    }
    if (!this.opts.semantic) {
      // 已拿到句末 final（ASR 已确认静音断句）时字已齐，短等即可提交；否则先等 450ms 看是否继续说。
      // 明显没说完（“帮我查询”）时多等用户想一想，期间一开口就继续听同一句。
      const wait = level ? pause : this.lastFinal ? 200 : 450;
      this.endpoint = setTimeout(() => void commit(), wait);
      return;
    }
    this.endpoint = setTimeout(() => {
      this.decisionAbort = new AbortController();
      const started = performance.now();
      void this.opts
        .semantic!.complete(
          text,
          AbortSignal.any([this.decisionAbort.signal, AbortSignal.timeout(600)]),
        )
        .catch(() => !incomplete(text))
        .then((complete) => {
          if (decision !== this.decisionEpoch || this.userSpeaking) return;
          // 规则已判定没说完时，不因语义模型误判“完整”而抢答。
          if (complete && !dangling) void commit();
          else
            this.endpoint = setTimeout(
              () => void commit(),
              Math.max(0, pause - 200 - (performance.now() - started)),
            );
        });
    }, 200);
  }
  private prompt(): Message {
    return {
      role: 'system',
      content: `你是超宝，一个友善、简洁的中文语音助手。回答会被直接朗读：第一句尽量简短（15字以内），整体优先在80字以内，口语化，不用Markdown、列表、表情符号。不能假装执行未提供的工具，也不能编造实时信息。当前北京时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}。` +
        (this.opts.answerCharts ? '\n' + CHART_PROMPT : ''),
    };
  }
  private abortSpeculation() {
    this.speculative?.abort.abort();
    this.speculative?.queue.end();
    this.speculative = undefined;
  }
  private startSpeculation(text: string) {
    if (
      this.state !== 'LISTENING' ||
      this.userSpeaking ||
      this.candidate ||
      this.speculative?.text === text ||
      (this.speakerLocked && !this.speakerMatch)
    )
      return;
    this.abortSpeculation();
    const abort = new AbortController(),
      queue = new AsyncQueue<string>();
    this.speculative = { text, abort, queue };
    this.p.tts.warm?.();
    void (async () => {
      try {
        let size = 0;
        for await (const delta of this.p.llm.chat(
          [this.prompt(), ...this.history, { role: 'user', content: text }],
          abort.signal,
        )) {
          if (abort.signal.aborted) return;
          size += delta.length;
          if (size > 8000) throw new Error('投机回复过长');
          queue.push(delta);
        }
        queue.end();
      } catch (e) {
        queue.end(
          abort.signal.aborted ? undefined : e instanceof Error ? e : new Error('投机请求失败'),
        );
      }
    })();
  }
  private vad(speaking: boolean, target: boolean) {
    if (this.inputGate) return;
    const started = speaking && !this.userSpeaking;
    this.userSpeaking = speaking;
    if (!speaking && this.asr?.batch) this.asr.finish(this.utteranceId);
    if (this.speakerLocked && !speaking) this.speakerMatch = target;
    if (started) {
      if (this.state === 'LISTENING' && !this.candidate) this.armNoSpeech(this.listenMs);
      this.speechAt = performance.now();
      this.verdict = undefined;
      // 用户一开口就预热识别连接；唤醒词说完时握手已完成。
      if (!this.asr && !this.asrReady) this.p.asr.warm?.();
    }
    this.probeVad(speaking);
    if (speaking) {
      clearTimeout(this.endpoint);
      clearTimeout(this.speculationTimer);
      this.abortSpeculation();
      this.decisionAbort?.abort();
      this.decisionEpoch++;
    }
    if (!speaking && this.state === 'LISTENING' && this.transcript)
      this.scheduleEndpoint(this.transcript);
    if (
      speaking &&
      target &&
      !this.opts.wakeRequired &&
      (this.state === 'SPEAKING' || this.state === 'THINKING') &&
      !this.barge &&
      !this.candidate
    ) {
      // 播报 / 思考中本人开口：先识别再判断（唤醒词 → 应答“我在”；附和 → 忽略；其他 → 当作提问）。
      this.barge = true;
      if (this.state === 'SPEAKING') this.emit({ type: 'duck', active: true });
      void this.listen('barge', this.preRoll()).catch((e) => this.fail(e));
    } else if (
      speaking &&
      this.state === 'IDLE' &&
      Date.now() < this.followupUntil &&
      !this.followupListening
    ) {
      // 追问窗口内一开口就开始识别，不等声纹（短句根本攒不够声纹片段）；
      // 是否本人在整句说完后用整句声纹判断，明显是他人才丢弃。
      this.followupListening = true;
      clearTimeout(this.timeout); // 窗口到期不能打断正在说的追问
      this.setState('LISTENING');
      void this.listen('query', this.preRoll(), 3000).catch((e) => this.fail(e));
    }
  }
  /** 未唤醒旁听：开口时开流（续说沿用同一条），说完 1.5s 内等最终结果再写日志。 */
  private probeVad(speaking: boolean) {
    const probe = this.probe;
    if (probe) {
      clearTimeout(probe.done);
      if (!speaking) {
        if (probe.stream?.batch) probe.stream.finish();
        probe.done = setTimeout(() => this.finishProbe(probe), 1500);
      }
      return;
    }
    if (
      !speaking ||
      (!this.opts.missLog && !this.opts.asrWakeFallback) ||
      this.p.demo ||
      this.disposed
    )
      return;
    const idle =
      this.state === 'IDLE' && Date.now() >= this.followupUntil && !this.followupListening;
    const answering =
      !!this.opts.wakeRequired &&
      (this.state === 'SPEAKING' || this.state === 'THINKING') &&
      !this.barge &&
      !this.candidate;
    if (!idle && !answering) return;
    if (this.asr || this.asrReady) return;
    const abort = new AbortController();
    const next: NonNullable<Conversation['probe']> = {
      id: randomUUID(),
      pending: [],
      abort,
      committed: '',
      partial: '',
      finalSeen: false,
      echoText: performance.now() < this.fallbackEcho.until ? this.fallbackEcho.text : '',
      state: this.state,
      // 一直有人声（电视、旁人聊天）也最多旁听 15s。
      limit: setTimeout(() => this.probe === next && this.closeProbe(true), 15000),
    };
    this.probe = next;
    this.emit({
      type: 'heard',
      id: next.id,
      source: 'standby',
      text: '',
      final: false,
      status: 'listening',
    });
    const initial = this.ring.snapshot();
    const bytes = Math.floor(this.preRoll() * 16) * 2;
    void this.p.asr
      .open(
        (result) => {
          if (this.probe !== next) return;
          next.finalSeen = result.final;
          if (result.final) {
            next.committed += result.text;
            next.partial = '';
          } else next.partial = result.text;
          this.emit({
            type: 'heard',
            id: next.id,
            source: 'standby',
            text: next.committed + next.partial,
            final: false,
            status: 'recognized',
          });
          if (result.final && this.canFallbackWake(next)) this.finishProbe(next);
        },
        () => {
          if (this.probe === next) {
            this.closeProbe();
            this.emit({
              type: 'heard',
              id: next.id,
              source: 'standby',
              text: '',
              final: true,
              status: 'error',
              detail: '语音识别请求失败',
            });
          }
        },
        abort.signal,
      )
      .then((stream) => {
        if (this.probe !== next || abort.signal.aborted) return stream.close();
        next.stream = stream;
        stream.write(initial.subarray(Math.max(0, initial.length - bytes)));
        for (const pcm of next.pending) stream.write(pcm);
        next.pending = [];
        // 停顿可能早于识别连接就绪；HTTP ASR 仍需提交这一段音频。
        if (stream.batch && !this.userSpeaking) stream.finish();
      })
      .catch(() => {
        if (this.probe === next) {
          this.closeProbe();
          this.emit({
            type: 'heard',
            id: next.id,
            source: 'standby',
            text: '',
            final: true,
            status: 'error',
            detail: '无法连接语音识别服务',
          });
        }
      });
  }
  private finishProbe(probe: NonNullable<Conversation['probe']>) {
    if (this.probe !== probe) return;
    clearTimeout(probe.done);
    // HTTP 识别在提交后才返回文字，不能按流式 ASR 的 1.5s 等待提前取消。
    // 仍由 probe.limit 保留原来的 15s 总时限。
    if (probe.stream?.batch && probe.stream.pending) {
      probe.done = setTimeout(() => this.finishProbe(probe), 100);
      return;
    }
    if (this.canFallbackWake(probe)) {
      const text = (probe.committed + probe.partial).trim();
      this.closeProbe(true, 'ASR 兜底已唤醒：开头完整命中唤醒词或兼容写法');
      console.info(`[wake] ASR 兜底唤醒：“${text}”`);
      this.asrWakeAt = performance.now();
      this.rewaking = false;
      this.followupUntil = 0;
      // 已经识别出的整句话直接沿用，避免重新识别三秒缓冲时丢掉句首或后续问题。
      void this.listen('query', 0).catch((e) => this.fail(e));
      this.confirmWake(text, false);
      this.onTranscript(text, true, 'query');
      return;
    }
    this.closeProbe(true);
  }
  private canFallbackWake(probe: NonNullable<Conversation['probe']>) {
    if (
      !this.opts.asrWakeFallback ||
      !probe.finalSeen ||
      this.userSpeaking ||
      probe.state !== 'IDLE' ||
      this.state !== 'IDLE' ||
      this.disposed
    )
      return false;
    const text = (probe.committed + probe.partial).trim();
    const match = findWake(text, this.wakeWords);
    // 允许招呼前的一两声语气词，仍排除旁人聊天或转述中的唤醒词。
    if (!match) return false;
    const prefix = text.slice(0, match.start).replace(/[\s\p{P}]/gu, '');
    if (!/^[啊呃哎诶欸嗯喂]{0,2}$/u.test(prefix)) return false;
    if (probe.echoText && isEcho(text, probe.echoText)) return false;
    return true;
  }
  private closeProbe(log = false, detail?: string) {
    const probe = this.probe;
    if (!probe) return;
    this.probe = undefined;
    clearTimeout(probe.done);
    clearTimeout(probe.limit);
    probe.abort.abort();
    probe.stream?.close();
    const text = (probe.committed + probe.partial).trim();
    this.emit({
      type: 'heard',
      id: probe.id,
      source: 'standby',
      text,
      final: true,
      status: !log ? 'cancelled' : text ? 'recognized' : 'empty',
      detail:
        detail ??
        (!log
          ? '切换到唤醒复核或对话识别'
          : hasWake(text, this.wakeWords)
            ? '识别到唤醒词，但端侧唤醒未命中'
            : hasWake(text, this.wakeWords, true)
              ? '接近唤醒词，但端侧唤醒未命中'
              : text
                ? '未检测到唤醒词，仅作收音排查'
                : '检测到声音，但没有识别出文字'),
    });
    if (detail || !log || !text) return;
    const answering = probe.state === 'SPEAKING' || probe.state === 'THINKING';
    // 回答中旁听到的多半是播报回声，回声不记。
    if (answering && isEcho(text, this.answer)) return;
    const where = answering ? '回答中' : '待机时';
    const hint = hasWake(text, this.wakeWords)
      ? '，识别结果含唤醒词，端侧唤醒没命中'
      : hasWake(text, this.wakeWords, true)
        ? '，接近唤醒词（差一个音节），端侧唤醒没命中'
        : '';
    console.info(`[wake] ${where}未唤醒，听到：“${text}”${hint}`);
  }
  private logRejected() {
    this.emit({
      type: 'heard',
      id: this.hearingId,
      source: 'wake-check',
      text: this.lastVerifyText,
      final: true,
      status: this.lastVerifyText ? 'recognized' : 'empty',
      detail: '端侧唤醒已命中，但服务端复核未通过',
    });
    console.info(
      `[wake] 本地唤醒命中但复核未通过，识别结果：${this.lastVerifyText ? `“${this.lastVerifyText}”` : '（无）'}`,
    );
    this.lastVerifyText = '';
  }
  private finishBarge() {
    if (
      this.asr?.batch &&
      (this.asr.pending || (this.userSpeaking && performance.now() - this.speechAt < 30000))
    ) {
      this.duckTimer = setTimeout(() => this.finishBarge(), 250);
      return;
    }
    if (this.candidate) this.logRejected();
    this.closeRecognizer();
    // timeout 此时可能是宿主问答的 10 分钟兜底，只有唤醒复核才需要清掉。
    if (this.candidate) clearTimeout(this.timeout);
    this.barge = false;
    this.candidate = false;
    this.rewaking = false;
    this.keywordCandidate = undefined;
    this.keywordEcho = '';
    clearTimeout(this.duckTimer);
    this.emit({ type: 'duck', active: false });
    this.setState(this.state);
  }
  private submitVoiceQuestion(text: string) {
    const correct = this.opts.correct;
    if (!correct) return this.deliverQuestion(text);
    const generation = this.generation;
    void correct(text).then(
      (fixed) => {
        if (generation !== this.generation || this.disposed) return;
        this.deliverQuestion(fixed && fixed !== text ? fixed : text);
      },
      () => {
        if (generation === this.generation && !this.disposed) this.deliverQuestion(text);
      },
    );
  }
  private deliverQuestion(text: string) {
    this.emit({
      type: 'heard',
      id: this.hearingId,
      source: 'conversation',
      text,
      final: true,
      status: 'recognized',
      detail: '已提交问答',
    });
    void this.respond(text);
    if (this.opts.onVoiceQuestion) {
      const id = randomUUID();
      this.opts.onVoiceQuestion(text, (result) => this.emit({ ...result, type: 'voice-point', id, text }));
    }
  }
  private async respond(text: string) {
    if (!text.trim()) return;
    const speculative = this.speculative?.text === text ? this.speculative : undefined;
    if (speculative) this.speculative = undefined;
    if (this.turnId && this.answer) this.retainHeard();
    this.cancel(true);
    this.rewaking = false;
    this.stoppedTurnStart = undefined;
    this.p.tts.warm?.();
    const generation = this.generation,
      controller = this.abort,
      signal = controller.signal;
    const stopSpeculation = () => {
      speculative?.abort.abort();
      speculative?.queue.end();
    };
    signal.addEventListener('abort', stopSpeculation, { once: true });
    this.followupUntil = 0;
    this.transcript = '';
    this.committed = '';
    this.ackEcho = '';
    this.emit({ type: 'transcript', text, final: true });
    this.history.push({ role: 'user', content: text });
    if (this.history.length > 24) this.history.splice(0, this.history.length - 24);
    this.turnStart = this.history.length - 1;
    this.turnId = randomUUID();
    const turnId = this.turnId;
    this.answer = '';
    this.heardChars = 0;
    this.setState('THINKING');
    this.spokenSegments = [];
    const host = this.opts.external
      ? { turnId, queue: new AsyncQueue<string>(), size: 0 }
      : undefined;
    if (host) {
      this.hostAnswer = host;
      // 宿主失联/未完成时不能让会话永久停在 THINKING。
      this.timeout = setTimeout(
        () => this.fail(new Error('业务回答超时，请重新提问。')),
        10 * 60 * 1000,
      );
      this.emit({ type: 'question', turnId, text });
    }
    const start = performance.now();
    let firstAudio = true;
    // 每句话一拿到就开始合成（最多 2 句并行），播放按顺序进行；
    // 下一句在上一句播放期间已合成好，句间不再出现“建连 + 首包”的空白。
    type Job = { text: string; source: string; offset: number; audio: AsyncQueue<Buffer> };
    const jobs = new AsyncQueue<Job>(),
      slots = new Semaphore(2);
    const synthesize = (text: string, source: string, offset: number) => {
      const audio = new AsyncQueue<Buffer>();
      jobs.push({ text, source, offset, audio });
      if (this.p.demo || !this.audio) {
        audio.end();
        return;
      }
      void (async () => {
        await slots.acquire();
        try {
          if (signal.aborted) return audio.end();
          const source = this.p.tts.synth(text, signal);
          // 每段的首尾静音削短后再送播放：句界不再出现 400–700ms 的数字空洞。
          const trimmed =
            this.opts.edgeTrim === false ? source : trimPcmStream(source, this.opts.edgeTrim);
          for await (const pcm of trimmed) {
            signal.throwIfAborted();
            if (pcm.length) audio.push(pcm);
          }
          audio.end();
        } catch (e) {
          audio.end(
            signal.aborted ? undefined : e instanceof Error ? e : new Error('TTS 合成失败。'),
          );
        } finally {
          slots.release();
        }
      })();
    };
    let buffer = '',
      sourceOffset = 0,
      speechCharacters = 0,
      firstSegment = true;
    // 连续几句并成一次 TTS 请求再播：同一请求内韵律连续，句间不再各自“重新起调”。
    // 首句仍立刻单独合成，首音不变慢；合并到字数上限就先发当前批次。
    const batchLimit = Math.max(1, this.opts.ttsBatchSentences ?? 1),
      batchChars = Math.max(10, this.opts.ttsBatchMaxChars ?? 40);
    let pending: { text: string; source: string; offset: number; chars: number }[] = [],
      pendingChars = 0,
      queued = 0;
    const flushPending = () => {
      if (!pending.length) return;
      const text = pending.map((item) => item.text).join('');
      const source = pending.map((item) => item.source).join('');
      const { offset } = pending[0];
      pending = [];
      pendingChars = 0;
      queued++;
      synthesize(text, source, offset);
    };
    const queueSpeech = (final = false) => {
      for (;;) {
        const part = nextSpeechSegment(buffer, firstSegment, final, this.opts.preferTtsSentence);
        if (!part) break;
        const source = buffer.slice(0, part.sourceLength);
        buffer = buffer.slice(part.sourceLength);
        const offset = sourceOffset;
        sourceOffset += part.sourceLength;
        if (!part.text.trim()) continue;
        // 只有引用和标点的段落没有可朗读正文。
        if (source !== part.text && !/[\p{L}\p{N}\p{S}]/u.test(part.text)) continue;
        speechCharacters += part.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
        const chars = part.text.length;
        // 再加这段就超字数上限：先把当前批次发出去。
        if (pending.length && pendingChars + chars > batchChars) flushPending();
        pending.push({ text: part.text, source, offset, chars });
        pendingChars += chars;
        if (pending.length >= batchLimit || pendingChars >= batchChars) flushPending();
        firstSegment = false;
      }
      // 还没开播（首段）就立刻发，别为凑批延迟首音；其余余量留到下一段或 final。
      if (pending.length && (final || queued === 0)) flushPending();
    };
    if (this.opts.thinkingAck) this.acknowledge([this.opts.thinkingAck]);
    const ack = this.ackDone;
    const speaking = (async () => {
      // 唤醒应答还没播完时，回答排在它之后，不与“我在”交叠。
      if (ack) await ack;
      let inputToken: number | undefined;
      try {
        const frames = async function* () {
          for await (const job of jobs) {
            let first = true;
            for await (const pcm of job.audio) {
              yield { job, pcm, first };
              first = false;
            }
            yield { job, pcm: undefined, first: false };
          }
        };
        let bytes = 0;
        for await (const frame of prebufferSpeech(
          frames(),
          signal,
          () =>
            this.opts.stableSpeech === true ||
            (this.opts.longTtsPrebuffer === true && speechCharacters >= 30),
          { audioMs: this.opts.prebufferMs, timeoutMs: this.opts.prebufferTimeoutMs },
        )) {
          if (generation !== this.generation) return;
          const { job, pcm, first } = frame;
          if (this.p.demo || !this.audio) {
            if (!this.p.demo)
              this.emit({ type: 'notice', message: '语音尚未连接，本次仅显示文字。' });
            this.heardChars = job.offset + job.source.length;
            continue;
          }
          if (pcm) {
            signal.throwIfAborted();
            if (first) {
              if (inputToken === undefined) inputToken = this.blockInput('数字人语音回答', true);
              this.spokenSegments.push({ text: job.text, at: performance.now() });
              if (this.spokenSegments.length > 12) this.spokenSegments.shift();
              this.setState('SPEAKING');
              // 思考时本人已开口、正在判断是否打断：开播即压低音量。
              if (this.barge) this.emit({ type: 'duck', active: true });
              if (firstAudio) {
                this.emit({
                  type: 'metrics',
                  name: 'firstAudio',
                  ms: Math.round(performance.now() - start),
                });
                firstAudio = false;
              }
              this.emit({
                type: 'utterance',
                // 客户端用原文长度对齐字幕和打断位置。
                text: job.source,
                turnId,
                offset: job.offset,
                marks: estimatedMarks(job.source, job.text.length * 190),
                durationMs: job.text.length * 190,
                estimated: true,
              });
            }
            bytes += pcm.length;
            await this.audio.write(pcm, signal);
            continue;
          }
          signal.throwIfAborted();
          if (!bytes) throw new Error('TTS 未返回音频，请检查音色权限。');
          const durationMs = bytes / 48;
          this.emit({
            type: 'alignment',
            turnId,
            offset: job.offset,
            marks: estimatedMarks(job.source, durationMs),
            durationMs,
            estimated: true,
          });
          bytes = 0;
        }
        await this.audio?.drain();
      } finally {
        if (inputToken !== undefined) await this.releaseInput(inputToken);
      }
    })();
    // Attach a handler immediately so a TTS failure during LLM streaming is not unhandled.
    let speechError: unknown;
    const safeSpeaking = speaking.catch((e) => {
      speechError = e;
      jobs.end();
      controller.abort();
      host?.queue.end();
    });
    const chartStream = this.opts.answerCharts ? new AnswerChartStream() : undefined;
    let chartSent = false, chartIssuesSent = 0;
    const publishChart = () => {
      if (!chartStream || generation !== this.generation || signal.aborted) return;
      if (chartStream.chart && !chartSent) {
        chartSent = true;
        this.emit({ type: 'chart', turnId, chart: chartStream.chart });
      }
      for (const issue of chartStream.issues.slice(chartIssuesSent)) {
        this.emit({ type: 'chart-error', turnId, ...issue });
        // 只记录校验原因，不输出原始业务数据。
        console.warn('[answer-chart]', { turnId, ...issue });
      }
      chartIssuesSent = chartStream.issues.length;
    };
    const appendText = (delta: string) => {
      if (!delta) return;
      if (firstAudio && !this.answer)
        this.emit({ type: 'metrics', name: 'firstToken', ms: Math.round(performance.now() - start) });
      this.answer += delta;
      buffer += delta;
      this.emit({ type: 'delta', text: delta, turnId });
      queueSpeech();
    };
    try {
      for await (const delta of host?.queue ??
        speculative?.queue ??
        this.p.llm.chat([this.prompt(), ...this.history], signal, (progress) => {
          if (generation === this.generation && !signal.aborted)
            this.emit({ ...progress, type: 'tool', turnId });
        })) {
        signal.throwIfAborted();
        if (generation !== this.generation) return;
        appendText(chartStream ? chartStream.write(delta) : delta);
        publishChart();
      }
      if (chartStream) appendText(chartStream.finish());
      publishChart();
      queueSpeech(true);
      jobs.end();
      await safeSpeaking;
      if (speechError) throw speechError;
      if (generation !== this.generation || signal.aborted) return;
      clearTimeout(this.timeout);
      this.hostAnswer = undefined;
      this.history.push({ role: 'assistant', content: this.answer });
      const answer = this.answer;
      this.fallbackEcho = { text: answer, until: performance.now() + 1500 };
      this.answer = '';
      this.turnId = undefined;
      this.emit({ type: 'done', turnId, text: answer, ...(chartStream?.chart ? { chart: chartStream.chart } : {}) });
      this.ackEcho = '';
      // 首次 / 超时后仍需唤醒；完整播报结束后始终开放续问窗口。
      // wakeRequired 继续控制回答中的自动语音打断，不影响这里的续问。
      this.followupUntil = Date.now() + this.opts.followupMs;
      this.setState('IDLE');
      this.timeout = setTimeout(() => {
        this.followupUntil = 0;
        this.setState('IDLE');
      }, this.opts.followupMs);
    } catch (error) {
      jobs.end();
      await safeSpeaking;
      if (generation === this.generation && (speechError || !signal.aborted))
        this.fail(speechError ?? error);
    } finally {
      jobs.end();
      signal.removeEventListener('abort', stopSpeculation);
      stopSpeculation();
    }
  }
  /** 直接识别环形缓冲中的三秒音频，不依赖 VAD/KWS，不改对话状态。 */
  private async diagnose() {
    if (this.diagnosticAbort || this.disposed) return;
    const id = randomUUID();
    const pcm = this.ring.snapshot();
    const emit = (
      text: string,
      final: boolean,
      status: 'listening' | 'recognized' | 'empty' | 'error',
      detail = '手动采样，绕过人声检测与唤醒判断，不触发问答',
    ) => {
      if (!this.disposed)
        this.emit({ type: 'heard', id, source: 'manual', text, final, status, detail });
    };
    if (this.p.demo || !pcm.length) {
      emit('', true, 'empty', '没有收到音频，请先连接麦克风并说话');
      return;
    }
    const abort = new AbortController();
    this.diagnosticAbort = abort;
    const timeout = setTimeout(() => abort.abort(), 32000);
    let stream: ASRStream | undefined;
    let text = '';
    let failure = false;
    emit('', false, 'listening');
    try {
      stream = await this.p.asr.open(
        (result) => {
          text = result.text;
          emit(text, false, 'recognized');
        },
        () => {
          failure = true;
          abort.abort();
        },
        abort.signal,
      );
      if (abort.signal.aborted) {
        emit('', true, 'error');
        return;
      }
      stream.write(pcm);
      stream.finish();
      if (stream.batch) {
        while (stream.pending && !abort.signal.aborted) await delay(100);
      } else await delay(2000);
      if (abort.signal.aborted || failure)
        emit('', true, 'error', '强制识别失败或超时，请检查 ASR 服务');
      else emit(text, true, text.trim() ? 'recognized' : 'empty');
    } catch {
      emit('', true, 'error', '无法完成强制识别，请检查 ASR 服务');
    } finally {
      clearTimeout(timeout);
      stream?.close();
      abort.abort();
      this.diagnosticAbort = undefined;
    }
  }
  private fail(error: unknown) {
    if (this.disposed) return;
    this.cancel();
    this.retainHeard();
    this.followupUntil = 0;
    this.setState('IDLE');
    this.emit({
      type: 'error',
      message: error instanceof Error ? error.message : '请求失败，请重试。',
    });
  }
  close() {
    this.disposed = true;
    this.diagnosticAbort?.abort();
    this.microphoneTest.cancel();
    this.closeProbe();
    this.cancel();
    this.ring.clear();
    this.p.asr.close?.();
    this.p.tts.close?.();
  }
}
