import type { MicrophoneAccess, PlaybackAccess, WorkstationAudioStatus } from '../../shared/audio-access';
import type { MicTestResult } from '../../shared/mic-test';
import { Room, RoomEvent, Track, createLocalAudioTrack, LocalAudioTrack, type RemoteTrack } from 'livekit-client';
import type { ClientEvent, ServerEvent } from '../../shared/protocol';
import { MicrophonePipeline, type AudioStatus } from './audio';
import { serviceUrl, socketUrl } from './endpoint';
import { CaptionPlayback, type CaptionPosition } from './caption-playback';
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
  /** tokens：唤醒词的拼音 token 序列（每个元素一种读法），由服务端按 WAKE_WORD 生成。 */
  kws?: { threshold: number; boost: number; denoise: boolean; tokens?: string[] };
  assets: { kws: boolean; vad: boolean; speaker: boolean };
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
};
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
export class AssistantClient {
  private id?: string;
  private ws?: WebSocket;
  private room?: Room;
  private mic?: LocalAudioTrack;
  private publishedMic?: LocalAudioTrack;
  private pipeline?: MicrophonePipeline;
  private elements = new Set<HTMLMediaElement>();
  private context?: AudioContext;
  private analyser?: AnalyserNode;
  private remoteAudio?: { track: RemoteTrack; element: HTMLMediaElement };
  private volume = 1;
  private ducked = false;
  private closed = false;
  private heard = 0;
  private activeTurn?: string;
  private state = 'IDLE';
  private utterances: {
    text: string;
    turnId: string;
    offset: number;
    length: number;
    start: number;
    duration: number;
  }[] = [];
  private ticker?: ReturnType<typeof setInterval>;
  private stopped = false;
  private responseTurn?: string;
  private stoppedTurns = new Set<string>();
  private inputBlocked = false;
  private wakeDetectionOnly = false;
  private wakePlayback?: { releasedAt?: number; lastSoundAt?: number };
  private captionPlayback?: CaptionPlayback;
  constructor(
    private onEvent: (e: ServerEvent) => void,
    private onAudio: (s: AudioStatus) => void,
    private onLevel: (level: number) => void,
    /** 控制连接或语音连接意外断开时回调，由界面负责自动重连。 */
    private onLost: () => void = () => {},
    private external = false,
    private screenAvatar = false,
    private onAccess: (state: { microphone?: MicrophoneAccess; playback?: PlaybackAccess }) => void = () => {},
    private guardLocalWakePlayback = false,
    private stableSpeech = false,
    private answerCharts = false,
    onCaptionPosition?: (position: CaptionPosition | null) => void,
  ) {
    if (onCaptionPosition) this.captionPlayback = new CaptionPlayback(onCaptionPosition);
  }
  private applyInputGate() {
    const localHold = !!this.wakePlayback;
    this.pipeline?.setInputBlocked(this.inputBlocked || localHold, this.wakeDetectionOnly && !localHold);
  }
  private updateInputGate(active: boolean, wakeAllowed = false) {
    this.inputBlocked = active;
    this.wakeDetectionOnly = active && wakeAllowed;
    if (active) this.wakePlayback = undefined;
    else if (this.wakePlayback) this.wakePlayback.releasedAt = performance.now();
    this.applyInputGate();
  }
  private updateWakePlayback(level: number, now = performance.now()) {
    const pending = this.wakePlayback;
    if (!pending) return;
    if (level >= 0.025) pending.lastSoundAt = now;
    if (pending.releasedAt === undefined) return;
    const wait = now - pending.releasedAt;
    // 本机声卡可能晚于服务端播放完毕。正常情况等本机声轨安静，
    // 音轨没声或被设备断开时用有限超时兜底，避免麦克风一直关着。
    if (
      wait >= 4500 ||
      (pending.lastSoundAt === undefined ? wait >= 1300 : now - pending.lastSoundAt >= 180)
    ) {
      this.wakePlayback = undefined;
      this.applyInputGate();
    }
  }
  /** 正在（或即将）播报的句子里是否包含该词，用于识别命令词 / 唤醒词的回声误触发。 */
  private echoing(word: string) {
    const now = performance.now();
    return this.utterances.some(
      (u) => now >= u.start - 300 && now <= u.start + u.duration + 800 && u.text.includes(word),
    );
  }
  async connect() {
    const response = await fetch(serviceUrl('/api/sessions'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        external: this.external,
        ...(this.screenAvatar ? { screenAvatar: true } : {}),
        ...(this.stableSpeech ? { stableSpeech: true } : {}),
        ...(this.answerCharts ? { answerCharts: true } : {}),
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? '无法建立会话');
    this.id = result.id;
    this.ws = new WebSocket(socketUrl(`/control?session=${this.id}`));
    this.ws.onmessage = ({ data }) => {
      const event = JSON.parse(data) as ServerEvent;
      if (event.type === 'input-gate') {
        this.updateInputGate(event.active, !!event.wakeAllowed);
      }
      if ('turnId' in event && event.turnId && this.stoppedTurns.has(event.turnId)) {
        if (event.type === 'interrupted') this.onEvent(event);
        return;
      }
      if (event.type === 'question' || event.type === 'delta') this.responseTurn = event.turnId;
      if (event.type === 'state') this.state = event.state;
      if (event.type === 'duck') {
        this.ducked = event.active;
        this.setVolume(event.active ? 0.2 : 1);
      }
      if (event.type === 'wake-confirmed') {
        void this.pipeline?.confirmWake(event.wakeId, event.audio, event.sampleQuality);
        if (event.chime) this.chime();
      }
      if (event.type === 'speaker-enroll')
        void this.pipeline?.enrollSpeaker(event.wakeId, event.utteranceId);
      if (event.type === 'ack') {
        this.captionPlayback?.reset();
        // 打断后播放处于静音状态，应答前恢复音量。
        this.stopped = false;
        if (this.guardLocalWakePlayback && this.inputBlocked && !this.wakeDetectionOnly)
          this.wakePlayback = {};
        this.setVolume(this.ducked ? 0.2 : 1);
      }
      if (event.type === 'interrupted') {
        this.stopPlayback();
        this.utterances = [];
      }
      if (event.type === 'utterance') {
        this.captionPlayback?.enqueue(
          event.turnId, event.offset, event.text, event.durationMs,
          (this.remoteAudio?.element.currentTime ?? 0) * 1000,
        );
        if (this.activeTurn !== event.turnId) {
          this.utterances = [];
          this.heard = 0;
          this.activeTurn = event.turnId;
        }
        this.stopped = false;
        this.setVolume(this.ducked ? 0.2 : 1);
        const previous = this.utterances.at(-1);
        this.utterances.push({
          text: event.text,
          turnId: event.turnId,
          offset: event.offset,
          length: event.text.length,
          start: Math.max(
            performance.now() + 100,
            previous ? previous.start + previous.duration : 0,
          ),
          duration: event.durationMs,
        });
      }
      if (event.type === 'done') {
        this.captionPlayback?.reset();
        this.utterances = [];
        this.activeTurn = undefined;
      }
      if (event.type === 'alignment') {
        this.captionPlayback?.align(event.turnId, event.offset, event.durationMs);
        const index = this.utterances.findIndex(
          (u) => u.turnId === event.turnId && u.offset === event.offset,
        );
        if (index >= 0) {
          this.utterances[index].duration = event.durationMs;
          for (let i = index + 1; i < this.utterances.length; i++)
            this.utterances[i].start =
              this.utterances[i - 1].start + this.utterances[i - 1].duration;
        }
      }
      if (event.type === 'error' || (event.type === 'state' && event.state !== 'SPEAKING'))
        this.captionPlayback?.reset();
      this.onEvent(event);
    };
    this.ws.onclose = () => {
      if (!this.closed) this.onLost();
    };
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('会话连接超时。')), 10000);
      this.ws!.onopen = () => {
        clearTimeout(timeout);
        resolve();
      };
      this.ws!.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('会话连接失败。'));
      };
    });
    this.ticker = setInterval(() => {
      let level = 0;
      if (this.analyser && !this.stopped) {
        const data = new Float32Array(this.analyser.fftSize);
        this.analyser.getFloatTimeDomainData(data);
        level = Math.min(1, Math.sqrt(data.reduce((s, x) => s + x * x, 0) / data.length) * 5);
        this.onLevel(level);
      }
      this.updateWakePlayback(level);
      const playback = this.remoteAudio?.element;
      if (playback && !this.stopped && !playback.paused && !playback.muted && playback.volume > 0 && playback.readyState >= 2)
        this.captionPlayback?.tick(playback.currentTime * 1000, level >= 0.02);
      if (this.activeTurn && !this.stopped) {
        let heard = 0;
        for (const u of this.utterances)
          heard = Math.max(
            heard,
            u.offset +
              Math.floor(
                Math.min(1, Math.max(0, (performance.now() - u.start) / u.duration)) * u.length,
              ),
          );
        if (heard > this.heard) {
          this.heard = heard;
          this.send({ type: 'playback', turnId: this.activeTurn, heardChars: heard });
        }
      }
    }, 100);
  }
  send(event: ClientEvent) {
    if (event.type === 'text' || event.type === 'reset') this.stopPlayback();
    if (event.type === 'interrupt') {
      event = { ...event, heardChars: this.heard };
      this.stopPlayback();
    }
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(event));
  }
  private setVolume(value: number) {
    this.volume = value;
    this.elements.forEach((e) => {
      e.volume = this.stopped ? 0 : value;
    });
  }
  private chime() {
    if (!this.context || this.context.state !== 'running') return;
    const oscillator = this.context.createOscillator(),
      gain = this.context.createGain();
    oscillator.frequency.setValueAtTime(660, this.context.currentTime);
    oscillator.frequency.exponentialRampToValueAtTime(880, this.context.currentTime + 0.08);
    gain.gain.setValueAtTime(0.035, this.context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, this.context.currentTime + 0.14);
    oscillator.connect(gain).connect(this.context.destination);
    oscillator.start();
    oscillator.stop(this.context.currentTime + 0.15);
    oscillator.onended = () => {
      oscillator.disconnect();
      gain.disconnect();
    };
  }
  stopPlayback() {
    this.captionPlayback?.reset();
    const turn = this.responseTurn ?? this.activeTurn;
    if (turn) this.stoppedTurns.add(turn);
    if (this.stoppedTurns.size > 100)
      this.stoppedTurns.delete(this.stoppedTurns.values().next().value!);
    this.onLevel(0);
    this.stopped = true;
    this.elements.forEach((e) => {
      e.volume = 0;
    });
    if (this.wakePlayback) {
      this.wakePlayback = undefined;
      this.applyInputGate();
    }
  }
  async workstationAudioStatus(signal?: AbortSignal): Promise<WorkstationAudioStatus> {
    const response = await fetch(serviceUrl(`/api/sessions/${this.id}/audio-status`), { signal });
    if (!response.ok) throw new Error('工作站音频状态查询失败');
    return response.json();
  }
  async samplePlayback(): Promise<PlaybackStats> {
    const remote = this.remoteAudio;
    if (!remote) return { playback: 'no-track' };
    const { track, element } = remote;
    const report = await track.getRTCStatsReport();
    if (remote !== this.remoteAudio) return { playback: 'no-track' };
    const playback = element.paused ? 'paused' : element.readyState < 3 ? 'waiting' : 'playing';
    const inbound = [...(report?.values() ?? [])].find((item) => item.type === 'inbound-rtp');
    const result: PlaybackStats = { playback };
    if (inbound) {
      result.id = inbound.id;
      for (const key of [
        'packetsLost', 'packetsReceived', 'jitter', 'jitterBufferDelay',
        'jitterBufferEmittedCount', 'concealedSamples', 'totalSamplesReceived',
      ] as const) {
        if (Number.isFinite(inbound[key])) result[key] = inbound[key];
      }
    }
    return result;
  }
  async enableVoice(config: AppConfig, deviceId?: string) {
    if (!navigator.mediaDevices?.getUserMedia) {
      this.onAccess({ microphone: 'unavailable' });
      throw new Error('麦克风需要 localhost 或 HTTPS，请使用 Chrome / Edge。');
    }
    try {
      this.mic = await createLocalAudioTrack({
        echoCancellation: true,
        noiseSuppression: config.microphone?.noiseSuppression ?? true,
        autoGainControl: config.microphone?.autoGainControl ?? true,
        channelCount: 1,
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      }).catch((error) => {
        this.onAccess({ microphone: error?.name === 'NotAllowedError' || error?.name === 'SecurityError'
          ? 'blocked'
          : 'unavailable' });
        throw error;
      });
      this.onAccess({ microphone: 'allowed' });
      const micTrack = this.mic.mediaStreamTrack;
      micTrack.addEventListener('ended', () => {
        if (this.mic?.mediaStreamTrack === micTrack) this.onAccess({ microphone: 'unavailable' });
      }, { once: true });
      const response = await fetch(serviceUrl(`/api/sessions/${this.id}/voice`), {
        method: 'POST',
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      const room = new Room({ adaptiveStream: false, dynacast: false });
      this.room = room;
      const playback = (status: PlaybackAccess) => {
        if (this.room === room && !this.disabling) this.onAccess({ playback: status });
      };
      room.on(RoomEvent.AudioPlaybackStatusChanged, (allowed) => {
        if (!allowed) playback('blocked');
        else if ([...this.elements].some((element) => !element.paused)) playback('allowed');
      });
      this.context = new AudioContext();
      await this.context.resume();
      this.room.on(RoomEvent.TrackSubscribed, (track, _publication, participant) => {
        if (participant.identity !== `agent-${this.id}` || track.kind !== Track.Kind.Audio) return;
        // Keep WebRTC audio on the native HTML audio path for browser AEC reference.
        const element = track.attach();
        element.autoplay = true;
        element.volume = this.volume;
        document.body.appendChild(element);
        this.elements.add(element);
        this.remoteAudio = { track, element };
        element.addEventListener('playing', () => playback('allowed'));
        void element.play().then(
          () => playback('allowed'),
          (error) => {
            if (this.room !== room || this.disabling) return;
            if (error?.name === 'NotAllowedError') {
              playback('blocked');
              this.onEvent({ type: 'error', scope: 'playback', message: '浏览器阻止自动播放，请点击页面后重新连接语音。' });
            } else playback('unknown');
          },
        );
        const source = this.context!.createMediaStreamSource(
          new MediaStream([track.mediaStreamTrack]),
        );
        this.analyser = this.context!.createAnalyser();
        this.analyser.fftSize = 512;
        source.connect(this.analyser);
      });
      this.room.on(RoomEvent.TrackUnsubscribed, (track) => {
        if (this.remoteAudio?.track === track) {
          this.captionPlayback?.reset();
          this.remoteAudio = undefined;
        }
      });
      this.room.on(RoomEvent.Disconnected, () => {
        if (!this.closed && !this.disabling) this.onLost();
      });
      await this.room.connect(data.url, data.token);
      await this.room.startAudio();
      this.pipeline = new MicrophonePipeline(
        (e) => this.send(e),
        this.onAudio,
        () => {
          // 正在回答或聆听时不因本地候选静音/切状态，等待服务端 ASR 确认。
          if (this.state === 'IDLE') this.onEvent({ type: 'state', state: 'CANDIDATE' });
        },
        () => this.stopPlayback(),
        {
          allowCommand: (keyword) =>
            (this.state === 'SPEAKING' || this.state === 'THINKING') && !this.echoing(keyword),
          allowWake: () =>
            this.state !== 'LISTENING' &&
            ![config.wakeWord, ...(config.wakeAliases ?? [])].some((word) => this.echoing(word)),
          wakeWord: config.wakeWord,
          speakerThreshold: config.speakerThreshold ?? 0.5,
          speakerFocus: config.speakerFocus,
          speakerFocusMode: config.speakerFocusMode,
          kws: config.kws ?? { threshold: 0.15, boost: 2, denoise: true },
          microphone: config.microphone,
        },
      );
      this.applyInputGate();
      const processed = await this.pipeline.start(
        new MediaStream([this.mic.mediaStreamTrack]),
        config.assets,
      );
      this.publishedMic = new LocalAudioTrack(processed.getAudioTracks()[0], undefined, true);
      await this.room.localParticipant.publishTrack(this.publishedMic, {
        source: Track.Source.Microphone,
        forceStereo: false,
      });
    } catch (error) {
      await this.disableVoice();
      throw error;
    }
  }
  private disabling = false;
  async compareMicrophone(durationMs = 8000): Promise<MicTestResult> {
    if (!this.id || !this.pipeline || this.state !== 'IDLE' || this.inputBlocked)
      throw new Error('请连接麦克风，并等待回到待命后再开始录音');
    const pipeline = this.pipeline;
    const root = serviceUrl(`/api/sessions/${this.id}/mic-test`);
    const start = await fetch(root + '/start', { method: 'POST' });
    const recording = await start.json();
    if (!start.ok) throw new Error(recording.error ?? '无法开始录音');
    try {
      const samples = await pipeline.captureRecording(durationMs);
      // 现场部分浏览器没有 AbortSignal.timeout，使用基础 AbortController 保持兼容。
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 40000);
      try {
        const response = await fetch(root + '/finish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: recording.id, ...samples }),
          signal: abort.signal,
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error ?? '录音对比失败');
        return result as MicTestResult;
      } finally {
        clearTimeout(timer);
      }
    } finally {
      await fetch(root, { method: 'DELETE' }).catch(() => {});
    }
  }
  setInputGain(gain: number) {
    this.pipeline?.setGain(gain);
  }
  private async disableVoice() {
    this.disabling = true;
    this.wakePlayback = undefined;
    this.remoteAudio = undefined;
    await this.pipeline?.close();
    this.pipeline = undefined;
    this.publishedMic?.stop();
    this.publishedMic = undefined;
    this.mic?.stop();
    this.mic = undefined;
    await this.room?.disconnect();
    this.room = undefined;
    this.elements.forEach((e) => e.remove());
    this.elements.clear();
    await this.context?.close();
    this.context = undefined;
    this.analyser = undefined;
    this.disabling = false;
  }
  async close() {
    this.closed = true;
    this.captionPlayback?.reset();
    clearInterval(this.ticker);
    this.ws?.close();
    await this.disableVoice();
    if (this.id)
      await fetch(serviceUrl(`/api/sessions/${this.id}`), {
        method: 'DELETE',
        keepalive: true,
      }).catch(() => {});
  }
}
