import { pcmBase64 } from './recording';
import { MicVAD } from '@ricky0123/vad-web';
import { RnnoiseWorkletNode, loadRnnoise } from '@sapphi-red/web-noise-suppressor';
import type { ClientEvent } from '../../shared/protocol';
import { createWorker, serviceUrl } from './endpoint';
export type AudioStatus = {
  kws: string;
  vad: string;
  noise: string;
  speaker: string;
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
export class MicrophonePipeline {
  private quietUntil = 0;
  private recording?: {
    raw: Float32Array[];
    processed: Float32Array[];
    startedAt: number;
    timer: ReturnType<typeof setTimeout>;
    reject: (e: Error) => void;
  };
  private send(event: ClientEvent) {
    if (this.recording || Date.now() < this.quietUntil) return;
    this.emitClient(event);
  }
  private speakerTrusted = false;
  private samples = new Map<string, { audio: Float32Array; wakeId?: string; speechMs: number }>();
  private context?: AudioContext;
  private vad?: Awaited<ReturnType<typeof MicVAD.new>>;
  private worker?: Worker;
  private noise?: RnnoiseWorkletNode;
  private nodes: AudioNode[] = [];
  private gainNode?: GainNode;
  private output?: MediaStreamAudioDestinationNode;
  private inputGate?: GainNode;
  private inputBlocked = false;
  private wakeDetectionOnly = false;
  private kwsEpoch = 0;
  private status: AudioStatus = {
    kws: '加载中',
    vad: '加载中',
    noise: '加载中',
    speaker: '未启用',
    level: 0,
    inputDb: -96,
    processedDb: -96,
    peak: 0,
    clipping: false,
    speechProbability: 0,
    speaking: false,
    gain: 1,
    device: '',
    sampleRate: 0,
  };
  private stopped = false;
  private lastWake = 0;
  private recent: Float32Array[] = [];
  private locked?: Float32Array;
  private pendingLock?: Promise<Float32Array>;
  private lockEpoch = 0;
  private ownerWakeId?: string;
  private utteranceId?: string;
  private speaker?: import('./speaker').SpeakerEncoder;
  private voiceEpoch = 0;
  private speaking = false;
  /** 本段语音已持续的采样数（16kHz），用于只取开口之后的音频做声纹比对。 */
  private speechSamples = 0;
  /** 本段语音最近一次滚动比对的结果，说话结束时立即随 VAD 事件发出。 */
  private lastMatch = false;
  constructor(
    private emitClient: (event: ClientEvent) => void,
    private update: (s: AudioStatus) => void,
    private onWake: () => void,
    private onStop: () => void,
    private policy: {
      /** 命令词只在播报/思考时生效，且不能是正在播报内容的回声。 */
      allowCommand: (keyword: string) => boolean;
      allowWake: () => boolean;
      /** 唤醒词文字（服务端 WAKE_WORD），也用作本地唤醒模型的关键词标签。 */
      wakeWord?: string;
      speakerThreshold: number;
      speakerFocus?: boolean;
      speakerFocusMode?: 'strict' | 'balanced';
      kws?: { threshold: number; boost: number; denoise: boolean; tokens?: string[] };
      microphone?: {
        gain: number;
        noiseSuppression: boolean;
        autoGainControl?: boolean;
        vadPositive: number;
        vadNegative: number;
        minSpeechMs?: number;
        redemptionMs?: number;
      };
    } = { allowCommand: () => true, allowWake: () => true, speakerThreshold: 0.5 },
  ) {}
  private report(patch: Partial<AudioStatus>) {
    Object.assign(this.status, patch);
    if (!this.stopped) this.update({ ...this.status });
  }
  async start(stream: MediaStream, assets: { kws: boolean; vad: boolean; speaker: boolean }) {
    this.context = new AudioContext({ sampleRate: 48000 });
    await this.context.resume();
    const source = this.context.createMediaStreamSource(stream);
    this.nodes.push(source);
    const raw = this.context.createAnalyser();
    raw.fftSize = 2048;
    source.connect(raw);
    this.nodes.push(raw);
    const rawSamples = new Float32Array(raw.fftSize);
    this.gainNode = this.context.createGain();
    // RNNoise maxChannels=1 只处理第一声道；先统一为 mono，避免空的右声道在上传前
    // 被 (L+R)/2 混音，使上传/VAD 比本地第一声道采样无故低 6dB。
    this.gainNode.channelCount = 1;
    this.gainNode.channelCountMode = 'explicit';
    raw.connect(this.gainNode);
    this.nodes.push(this.gainNode);
    this.setGain(this.policy.microphone?.gain ?? 1);
    this.output = this.context.createMediaStreamDestination();
    this.output.channelCount = 1;
    this.inputGate = this.context.createGain();
    this.inputGate.channelCount = 1;
    this.inputGate.channelCountMode = 'explicit';
    this.inputGate.gain.value = this.inputBlocked ? 0 : 1;
    this.inputGate.connect(this.output);
    this.nodes.push(this.inputGate);
    this.nodes.push(this.output);
    const track = stream.getAudioTracks()[0];
    this.report({
      device: track?.label || '系统默认麦克风',
      sampleRate: track?.getSettings().sampleRate ?? this.context.sampleRate,
      captureSettings: track
        ? {
            channelCount: track.getSettings().channelCount,
            echoCancellation: track.getSettings().echoCancellation,
            noiseSuppression: track.getSettings().noiseSuppression,
            autoGainControl: track.getSettings().autoGainControl,
          }
        : undefined,
      inputBlocked: this.inputBlocked,
    });
    let processed: AudioNode = this.gainNode;
    if (this.policy.kws?.denoise === false)
      this.report({
        noise:
          this.policy.microphone?.noiseSuppression === false
            ? '关闭额外降噪（保留设备处理）'
            : '浏览器降噪（不叠加 RNNoise）',
      });
    else
      try {
        const wasmBinary = await loadRnnoise({
          url: serviceUrl('/vendor/rnnoise/rnnoise.wasm'),
          simdUrl: serviceUrl('/vendor/rnnoise/rnnoise_simd.wasm'),
        });
        await this.context.audioWorklet.addModule(serviceUrl('/vendor/rnnoise/rnnoise-worklet.js'));
        this.noise = new RnnoiseWorkletNode(this.context, { wasmBinary, maxChannels: 1 });
        this.noise.channelCount = 1;
        this.noise.channelCountMode = 'explicit';
        this.gainNode.connect(this.noise);
        processed = this.noise;
        this.nodes.push(this.noise);
        this.report({ noise: 'RNNoise · 本地' });
      } catch {
        let fallback = false;
        try {
          await track?.applyConstraints({ noiseSuppression: true });
          fallback = track?.getSettings().noiseSuppression === true;
          this.report({ captureSettings: track?.getSettings() });
        } catch {
          /* 不伪装成降噪成功，诊断中显示实际状态。 */
        }
        this.report({
          noise: fallback ? 'RNNoise 加载失败 · 已退回浏览器降噪' : 'RNNoise 加载失败 · 降噪不可用',
        });
      }
    // 同一份降噪信号用于上传、VAD、KWS 和声纹；隔离开关只控制上传/VAD。
    processed.connect(this.inputGate);
    await this.context.audioWorklet.addModule(serviceUrl('/audio-worklet.js'));
    const rawCapture = new AudioWorkletNode(this.context, 'pcm-capture');
    const rawSilent = this.context.createGain();
    rawSilent.gain.value = 0;
    this.gainNode.connect(rawCapture);
    rawCapture.connect(rawSilent).connect(this.context.destination);
    this.nodes.push(rawCapture, rawSilent);
    rawCapture.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      if (this.recording && this.recording.raw.length < 320) this.recording.raw.push(data.slice());
    };
    const capture = new AudioWorkletNode(this.context, 'pcm-capture');
    this.nodes.push(capture);
    processed.connect(capture);
    const silent = this.context.createGain();
    silent.gain.value = 0;
    capture.connect(silent).connect(this.context.destination);
    this.nodes.push(silent);
    let lastReport = 0;
    capture.port.onmessage = ({ data: pcm }: MessageEvent<Float32Array>) => {
      if (this.recording && this.recording.processed.length < 320)
        this.recording.processed.push(pcm.slice());
      let energy = 0;
      let peak = 0;
      for (const s of pcm) {
        energy += s * s;
        peak = Math.max(peak, Math.abs(s));
      }
      this.status.level = this.inputBlocked ? 0 : Math.min(1, Math.sqrt(energy / pcm.length) * 8);
      if (Date.now() - lastReport >= 100) {
        lastReport = Date.now();
        raw.getFloatTimeDomainData(rawSamples);
        let inputEnergy = 0;
        for (const sample of rawSamples) inputEnergy += sample * sample;
        const db = (rms: number) => Math.max(-96, 20 * Math.log10(Math.max(rms, 1e-6)));
        this.report({
          inputDb: db(Math.sqrt(inputEnergy / rawSamples.length)),
          processedDb: this.inputBlocked ? -96 : db(Math.sqrt(energy / pcm.length)),
          peak: this.inputBlocked ? 0 : peak,
          clipping: !this.inputBlocked && peak >= 0.98,
        });
      }
      if (this.inputBlocked && !this.wakeDetectionOnly) return;
      this.recent.push(pcm.slice());
      if (this.recent.length > 94) this.recent.shift();
      if (this.speaking) this.speechSamples += pcm.length;
      if (this.worker) this.worker.postMessage({ type: 'audio', pcm }, [pcm.buffer]);
    };
    if (assets.speaker) {
      try {
        const { SpeakerEncoder } = await import('./speaker');
        this.speaker = await SpeakerEncoder.create();
        this.report({ speaker: '等待声纹锁定' });
      } catch {
        this.report({ speaker: '模型加载失败' });
      }
    } else this.report({ speaker: '未安装声纹模型' });
    // 旧版服务端不下发 tokens 时沿用默认唤醒词“你好超宝”。
    const wakeLabel = (this.policy.wakeWord || '你好超宝').replace(/\s+/gu, '');
    const wakeTokens = this.policy.kws?.tokens ?? ['n ǐ h ǎo ch āo b ǎo', 'n í h ǎo ch āo b ǎo'];
    if (assets.kws && !wakeTokens.length) this.report({ kws: `不支持“${wakeLabel}” · 请点按唤醒` });
    else if (assets.kws) {
      this.worker = createWorker('/kws-worker.js');
      this.worker.onmessage = async ({ data }) => {
        if (data.type === 'ready') this.report({ kws: `${wakeLabel} · 本地` });
        if (data.type === 'error') this.report({ kws: '不可用 · 请点按唤醒' });
        if (data.type === 'keyword') {
          if (this.recording || Date.now() < this.quietUntil) return;
          if (
            (this.inputBlocked && !this.wakeDetectionOnly) ||
            (data.epoch !== undefined && data.epoch !== this.kwsEpoch)
          )
            return;
          this.report({ lastKeyword: data.keyword, lastKeywordAt: Date.now() });
          if (Date.now() - this.lastWake < 1600) return;
          if (data.keyword === wakeLabel) {
            if (!this.policy.allowWake()) return;
            this.lastWake = Date.now();
            this.onWake();
            if (this.inputBlocked) {
              this.send({ type: 'wake-audio', pcm: wakeAudio(this.window(48000)) });
              return;
            }
            this.send({ type: 'wake', source: 'kws', at: Date.now() });
            // 只用唤醒词本身（命中前约 1.5 秒）锁定声纹，避免混入旁人说话和播报回声。
            if (this.speaker && !this.policy.speakerFocus)
              this.pendingLock = this.speaker
                .encode(this.window(24000))
                .catch(() => new Float32Array());
          } else {
            if (this.inputBlocked) return;
            if (!this.policy.allowCommand(data.keyword)) return;
            this.lastWake = Date.now();
            // 命令候选也先交给 ASR 复核，不能让环境噪声直接停止播放。
            this.send({ type: 'keyword', keyword: data.keyword });
          }
        }
      };
      this.worker.onerror = () => this.report({ kws: '加载失败 · 请点按唤醒' });
      const { threshold, boost } = this.policy.kws ?? { threshold: 0.15, boost: 2 };
      this.worker.postMessage({
        type: 'init',
        epoch: this.kwsEpoch,
        keywords:
          // 唤醒词：放低阈值、提高加权，保证一级“宁可多报”。拼音由服务端按 WAKE_WORD 生成，
          // 含三声连读变调读法（如“你好”读 ní hǎo）。
          wakeTokens.map((t) => `${t} :${boost} #${threshold} @${wakeLabel}\n`).join('') +
          // 命令词短、易误报：单独提高触发阈值、降低加权。
          'b ié sh uō l e :1.0 #0.35 @别说了\n' +
          'z àn t íng :1.0 #0.45 @暂停\n' +
          'x ià y ī g è :1.0 #0.4 @下一个',
      });
    } else this.report({ kws: '未安装 · 请点按唤醒' });
    if (assets.vad) {
      try {
        this.vad = await MicVAD.new({
          model: 'v5',
          baseAssetPath: serviceUrl('/vendor/vad/'),
          onnxWASMBasePath: serviceUrl('/vendor/ort/'),
          getStream: async () => this.output!.stream,
          pauseStream: async () => {},
          resumeStream: async () => this.output!.stream,
          positiveSpeechThreshold: this.policy.microphone?.vadPositive ?? 0.65,
          negativeSpeechThreshold: this.policy.microphone?.vadNegative ?? 0.4,
          minSpeechMs: this.policy.microphone?.minSpeechMs ?? 160,
          redemptionMs: this.policy.microphone?.redemptionMs ?? 250,
          preSpeechPadMs: 300,
          onSpeechStart: () => {
            if (this.inputBlocked) return;
            this.report({ speaking: true });
            this.speaking = true;
            this.speechSamples = 4800; // 含 preSpeechPadMs 的 300ms
            this.lastMatch = false;
            this.voiceEpoch++;
            this.utteranceId = crypto.randomUUID();
            this.send({
              type: 'vad',
              speaking: true,
              target: false,
              utteranceId: this.utteranceId,
            });
          },
          onVADMisfire: () => {
            if (this.inputBlocked) return;
            this.report({ speaking: false });
            this.speaking = false;
            this.voiceEpoch++;
            this.send({
              type: 'vad',
              speaking: false,
              target: false,
              utteranceId: this.utteranceId,
              valid: false,
            });
          },
          onSpeechEnd: (audio) => {
            if (this.inputBlocked) return;
            this.report({ speaking: false });
            this.speaking = false;
            const epoch = this.voiceEpoch;
            const utteranceId = this.utteranceId,
              wakeId = this.ownerWakeId;
            const speechMs = Math.max(
              0,
              Math.round(audio.length / 16) - 300 - (this.policy.microphone?.redemptionMs ?? 250),
            );
            if (utteranceId)
              this.samples.set(utteranceId, { audio: audio.slice(), wakeId, speechMs });
            if (this.samples.size > 4) this.samples.delete(this.samples.keys().next().value!);
            // 立即上报说话结束，断句不再等待声纹推理；整段声纹结果随后单独更新。
            this.send({
              type: 'vad',
              speaking: false,
              target: this.lastMatch,
              utteranceId,
              valid: true,
              speechMs,
            });
            if (!this.speaker || !this.locked) return;
            void this.speaker
              .similarity(audio, this.locked)
              .then((score) => {
                if (this.stopped || epoch !== this.voiceEpoch || wakeId !== this.ownerWakeId)
                  return;
                const match = score >= this.policy.speakerThreshold;
                this.send({
                  type: 'speaker',
                  locked: true,
                  match,
                  final: true,
                  score,
                  speechMs,
                  utteranceId,
                  wakeId,
                });
              })
              .catch(() => {
                if (!this.stopped && epoch === this.voiceEpoch && wakeId === this.ownerWakeId)
                  this.send({
                    type: 'speaker',
                    locked: true,
                    match: false,
                    final: true,
                    speechMs,
                    utteranceId,
                    wakeId,
                  });
              });
          },
          onFrameProcessed: (probability) => {
            if (this.inputBlocked) return;
            this.status.speechProbability = probability.isSpeech;
            // Compare a rolling segment while speech is active, not after the entire utterance.
            if (
              this.speaking &&
              this.speaker &&
              this.locked &&
              probability.isSpeech > 0.65 &&
              this.status.level > 0.08
            )
              void this.checkTarget();
          },
        });
        await this.vad.start();
        this.report({ vad: 'Silero VAD · 本地' });
      } catch {
        this.report({ vad: '加载失败 · 服务端断句' });
      }
    } else this.report({ vad: '未安装 · 服务端断句' });
    return this.output.stream;
  }
  /** 普通上传/VAD 始终隔离；回答中可只保留本地 KWS 与候选短音频复核。 */
  setInputBlocked(blocked: boolean, wakeAllowed = false) {
    this.inputBlocked = blocked;
    this.wakeDetectionOnly = blocked && wakeAllowed;
    if (this.context && this.inputGate) {
      this.inputGate.gain.cancelScheduledValues(this.context.currentTime);
      this.inputGate.gain.setValueAtTime(blocked ? 0 : 1, this.context.currentTime);
    }
    this.voiceEpoch++;
    this.speaking = false;
    this.speechSamples = 0;
    this.lastMatch = false;
    this.recent = [];
    // 已确认唤醒的声纹推理可跨过“我在”的回录隔离，不在这里清掉。
    this.worker?.postMessage({ type: 'reset', epoch: ++this.kwsEpoch });
    this.report({
      inputBlocked: blocked,
      wakeDetectionOnly: this.wakeDetectionOnly,
      speaking: false,
      speechProbability: 0,
      level: 0,
    });
  }
  setGain(value: number) {
    const gain = Math.max(0.5, Math.min(6, Number.isFinite(value) ? value : 1));
    this.gainNode?.gain.setTargetAtTime(gain, this.context!.currentTime, 0.05);
    this.report({ gain });
  }
  private checking = false;
  private checkedAt = 0;
  private async checkTarget() {
    if (
      this.checking ||
      Date.now() - this.checkedAt < 400 ||
      !this.locked ||
      !this.speaker ||
      this.speechSamples < 12000
    )
      return;
    this.checking = true;
    this.checkedAt = Date.now();
    const epoch = this.voiceEpoch;
    const wakeId = this.ownerWakeId,
      utteranceId = this.utteranceId;
    try {
      // 只取开口之后的音频，避免把开口前的播报回声算进声纹。
      const match = await this.speaker.matches(
        this.window(Math.min(32000, this.speechSamples)),
        this.locked,
        this.policy.speakerThreshold,
      );
      if (
        !this.stopped &&
        this.speaking &&
        epoch === this.voiceEpoch &&
        wakeId === this.ownerWakeId
      ) {
        this.lastMatch = match;
        this.send({ type: 'speaker', locked: true, match, wakeId, utteranceId });
        if (match) this.send({ type: 'vad', speaking: true, target: true, utteranceId });
      }
    } catch {
      if (epoch === this.voiceEpoch && wakeId === this.ownerWakeId)
        this.send({ type: 'speaker', locked: true, match: false, wakeId, utteranceId });
    } finally {
      this.checking = false;
    }
  }
  private window(max = 48000) {
    const data = new Float32Array(this.recent.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of this.recent) {
      data.set(p, at);
      at += p.length;
    }
    return data.slice(-max);
  }
  async confirmWake(
    wakeId?: string,
    audio?: string,
    quality?: 'clean' | 'short' | 'playback' | 'unknown',
  ) {
    const epoch = ++this.lockEpoch;
    this.ownerWakeId = wakeId;
    this.locked = undefined;
    this.speakerTrusted = false;
    this.samples.clear();
    if (this.policy.speakerFocusMode === 'balanced' && quality !== 'clean') {
      this.report({ speaker: '声纹待确认：应答后的完整问题将用于建立声纹' });
      this.send({
        type: 'speaker',
        locked: false,
        match: false,
        trusted: false,
        quality: quality ?? 'unknown',
        wakeId,
      });
      return;
    }
    this.report({ speaker: '正在锁定当前唤醒者' });
    this.send({ type: 'speaker', locked: false, match: false, wakeId });
    const pending = this.pendingLock;
    this.pendingLock = undefined;
    let embedding: Float32Array | undefined;
    try {
      if (audio && this.speaker) {
        const binary = atob(audio),
          bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
        const view = new DataView(bytes.buffer),
          samples = new Float32Array(Math.floor(bytes.length / 2));
        for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
        embedding = await this.speaker.encode(samples);
      } else if (!wakeId) embedding = await pending;
    } catch {
      /* 样本过短或模型不可用时保持未锁定，不能沿用上一个人。 */
    }
    if (this.stopped || epoch !== this.lockEpoch) return;
    if (
      embedding?.length &&
      embedding.every(Number.isFinite) &&
      embedding.reduce((n, x) => n + x * x, 0) > 0.5
    ) {
      this.locked = embedding;
      this.speakerTrusted = this.policy.speakerFocusMode === 'balanced';
      this.report({ speaker: '目标说话人已锁定' });
      this.send({
        type: 'speaker',
        locked: true,
        match: true,
        wakeId,
        ...(this.policy.speakerFocusMode === 'balanced'
          ? { trusted: true, quality: 'clean' as const }
          : {}),
      });
    } else {
      this.report({ speaker: '未锁定：样本过短或声纹不可用，请重新唤醒' });
    }
  }
  captureRecording(
    durationMs = 8000,
  ): Promise<{ raw: string; processed: string; startedAt: number; endedAt: number }> {
    if (this.recording || this.stopped || this.inputBlocked)
      return Promise.reject(new Error('当前不能开始录音'));
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const timer = setTimeout(
        () => {
          const r = this.recording;
          this.recording = undefined;
          this.quietUntil = Date.now() + 1000;
          this.recent = [];
          this.speaking = false;
          this.voiceEpoch++;
          this.worker?.postMessage({ type: 'reset', epoch: ++this.kwsEpoch });
          if (!r?.raw.length || !r.processed.length) {
            reject(new Error('没有采集到完整的两路音频'));
            return;
          }
          resolve({
            raw: pcmBase64(r.raw),
            processed: pcmBase64(r.processed),
            startedAt: r.startedAt,
            endedAt: Date.now(),
          });
        },
        Math.max(1000, Math.min(10000, durationMs)),
      );
      this.recording = { raw: [], processed: [], startedAt, timer, reject };
    });
  }
  async enrollSpeaker(wakeId: string, utteranceId: string) {
    const sample = this.samples.get(utteranceId);
    if (
      this.policy.speakerFocusMode !== 'balanced' ||
      !sample ||
      sample.wakeId !== wakeId ||
      wakeId !== this.ownerWakeId ||
      sample.speechMs < 1000 ||
      !this.speaker
    )
      return;
    const epoch = ++this.lockEpoch;
    const previous = this.speakerTrusted ? this.locked : undefined;
    try {
      const next = await this.speaker.encode(sample.audio);
      if (
        this.stopped ||
        epoch !== this.lockEpoch ||
        wakeId !== this.ownerWakeId ||
        !next.length ||
        !next.every(Number.isFinite) ||
        next.reduce((n, x) => n + x * x, 0) < 0.5
      )
        return;
      const merged =
        previous?.length === next.length ? next.map((x, i) => 0.8 * previous[i] + 0.2 * x) : next;
      const norm = Math.sqrt(merged.reduce((n, x) => n + x * x, 0));
      this.locked = merged.map((x) => x / Math.max(norm, 1e-10));
      this.speakerTrusted = true;
      this.report({ speaker: '目标说话人已锁定' });
      this.send({
        type: 'speaker',
        locked: true,
        match: true,
        trusted: true,
        quality: 'clean',
        wakeId,
      });
    } catch {
      if (!this.stopped && epoch === this.lockEpoch && wakeId === this.ownerWakeId && !previous)
        this.report({ speaker: '声纹待确认：样本不可用，仍优先接收问题' });
    } finally {
      this.samples.delete(utteranceId);
    }
  }
  async close() {
    this.stopped = true;
    if (this.recording) {
      clearTimeout(this.recording.timer);
      this.recording.reject(new Error('麦克风已关闭，录音已取消'));
      this.recording = undefined;
    }
    this.worker?.terminate();
    await this.vad?.destroy();
    this.output?.stream.getTracks().forEach((track) => track.stop());
    this.nodes.forEach((n) => n.disconnect());
    this.noise?.destroy();
    await this.context?.close();
    await this.speaker?.close();
    this.recent = [];
    this.locked = undefined;
  }
}
/** 端侧 KWS 使用的 16kHz Float32 帧 → 有界的 int16 PCM 候选快照。 */
export function wakeAudio(samples: Float32Array) {
  const data = new Uint8Array(Math.min(samples.length, 48000) * 2);
  const view = new DataView(data.buffer);
  const tail = samples.subarray(-48000);
  for (let i = 0; i < tail.length; i++) {
    const s = Math.max(-1, Math.min(1, tail[i] || 0));
    view.setInt16(i * 2, Math.round(s * (s < 0 ? 32768 : 32767)), true);
  }
  let binary = '';
  for (let i = 0; i < data.length; i += 8192)
    binary += String.fromCharCode(...data.subarray(i, i + 8192));
  return btoa(binary);
}
