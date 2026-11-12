import { afterEach, describe, expect, it, vi } from 'vitest';
import { MicrophonePipeline } from '../web/src/audio';
const m = vi.hoisted(() => ({
  vad: vi.fn(),
  loadNoise: vi.fn(),
  noise: { connect: vi.fn(), disconnect: vi.fn(), destroy: vi.fn() },
  encode: vi.fn(),
  similarity: vi.fn(),
  matches: vi.fn(),
}));
vi.mock('@ricky0123/vad-web', () => ({ MicVAD: { new: m.vad } }));
vi.mock('@sapphi-red/web-noise-suppressor', () => ({
  loadRnnoise: m.loadNoise,
  RnnoiseWorkletNode: class {
    constructor() {
      return m.noise;
    }
  },
}));
vi.mock('../web/src/speaker', () => ({
  SpeakerEncoder: {
    create: async () => ({
      encode: m.encode,
      similarity: m.similarity,
      matches: m.matches,
      close: vi.fn(),
    }),
  },
}));
vi.mock('../web/src/endpoint', () => ({ serviceUrl: (s: string) => s, createWorker: vi.fn() }));
const pipelines: MicrophonePipeline[] = [];
afterEach(async () => {
  for (const p of pipelines) await p.close();
  pipelines.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});
async function setup(speaker = false, failNoise = false, mode: 'strict' | 'balanced' = 'strict') {
  const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  const ports: any[] = [];
  const gains: any[] = [],
    output = { getTracks: () => [], getAudioTracks: () => [] };
  vi.stubGlobal(
    'AudioContext',
    class {
      currentTime = 0;
      sampleRate = 48000;
      destination = node();
      audioWorklet = { addModule: vi.fn() };
      resume = vi.fn();
      close = vi.fn();
      createMediaStreamSource = node;
      createAnalyser = () => ({
        ...node(),
        fftSize: 2048,
        getFloatTimeDomainData: (a: Float32Array) => a.fill(0.1),
      });
      createGain = () => {
        const g = {
          ...node(),
          gain: {
            value: 1,
            setTargetAtTime: vi.fn(),
            cancelScheduledValues: vi.fn(),
            setValueAtTime: vi.fn(),
          },
        };
        gains.push(g);
        return g;
      };
      createMediaStreamDestination = () => ({ ...node(), stream: output, channelCount: 1 });
    },
  );
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      port: any = {};
      constructor() {
        ports.push(this.port);
      }
      connect = vi.fn(() => ({ connect: vi.fn() }));
      disconnect = vi.fn();
    },
  );
  const settings = { sampleRate: 48000, noiseSuppression: false };
  const track = {
    label: 'test',
    getSettings: () => settings,
    applyConstraints: vi.fn(async () => {
      settings.noiseSuppression = true;
    }),
  };
  if (failNoise) m.loadNoise.mockRejectedValue(new Error('missing wasm'));
  else m.loadNoise.mockResolvedValue(new ArrayBuffer(8));
  m.vad.mockResolvedValue({ start: vi.fn(), destroy: vi.fn() });
  const send = vi.fn(),
    status = vi.fn();
  const p = new MicrophonePipeline(send, status, vi.fn(), vi.fn(), {
    allowWake: () => true,
    allowCommand: () => true,
    speakerThreshold: 0.5,
    speakerFocus: true,
    speakerFocusMode: mode,
    kws: { denoise: true, threshold: 0.08, boost: 2.5 },
    microphone: {
      gain: 1,
      noiseSuppression: false,
      autoGainControl: false,
      vadPositive: 0.65,
      vadNegative: 0.4,
      minSpeechMs: 250,
      redemptionMs: 500,
    },
  });
  pipelines.push(p);
  const published = await p.start({ getAudioTracks: () => [track] } as unknown as MediaStream, {
    kws: false,
    vad: true,
    speaker,
  });
  return { p, send, status, gains, ports, track, published, output, vad: m.vad.mock.calls[0][0] };
}
const sample = () => Buffer.alloc(32000, 10).toString('base64');
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};
describe('统一降噪与声纹锁定', () => {
  it('RNNoise 输出同时接上传隔离开关及捕获，VAD 使用同一上传轨', async () => {
    const h = await setup();
    expect(h.gains[0]).toMatchObject({ channelCount: 1, channelCountMode: 'explicit' });
    expect(m.noise).toMatchObject({ channelCount: 1, channelCountMode: 'explicit' });
    expect(h.gains[1]).toMatchObject({ channelCount: 1, channelCountMode: 'explicit' });
    expect(h.gains[0].connect).toHaveBeenCalledWith(m.noise);
    expect(h.gains[0].connect).not.toHaveBeenCalledWith(h.gains[1]);
    expect(m.noise.connect).toHaveBeenCalledWith(h.gains[1]);
    expect(m.noise.connect).toHaveBeenCalledTimes(2);
    expect(h.published).toBe(h.output);
    expect(await h.vad.getStream()).toBe(h.output);
    expect(h.vad.minSpeechMs).toBe(250);
    expect(h.vad.redemptionMs).toBe(500);
  });
  it('RNNoise 加载失败时尝试浏览器降噪并显示实际降级状态', async () => {
    const h = await setup(false, true);
    expect(h.track.applyConstraints).toHaveBeenCalledWith({ noiseSuppression: true });
    expect(h.status.mock.calls.at(-1)![0].noise).toContain('已退回浏览器降噪');
    expect(h.gains[0].connect).toHaveBeenCalledWith(h.gains[1]);
  });
  it('无 KWS 的兜底唤醒也使用服务器冻结音频，跨过应答隔离完成锁定', async () => {
    const h = await setup(true);
    let resolve!: (e: Float32Array) => void;
    m.encode.mockImplementation(
      () =>
        new Promise<Float32Array>((r) => {
          resolve = r;
        }),
    );
    const lock = h.p.confirmWake('fallback-wake', sample());
    h.p.setInputBlocked(true);
    resolve(new Float32Array([1, 0]));
    await lock;
    expect(h.send).toHaveBeenCalledWith({
      type: 'speaker',
      locked: true,
      match: true,
      wakeId: 'fallback-wake',
    });
    expect(m.encode.mock.calls[0][0]).toHaveLength(16000);
  });
  it('新唤醒样本失败时清除旧身份，旧的慢推理不能覆盖新身份', async () => {
    const h = await setup(true);
    let old!: (e: Float32Array) => void;
    m.encode
      .mockImplementationOnce(
        () =>
          new Promise<Float32Array>((r) => {
            old = r;
          }),
      )
      .mockRejectedValueOnce(new Error('too short'));
    const first = h.p.confirmWake('old', sample());
    await h.p.confirmWake('new', sample());
    old(new Float32Array([1, 0]));
    await first;
    expect(h.send.mock.calls.filter(([e]) => e.locked)).toHaveLength(0);
    expect(h.status.mock.calls.at(-1)![0].speaker).toContain('未锁定');
  });
  it('上一句迟到的声纹结果作废，当前句结果携带同一片段和唤醒编号', async () => {
    const h = await setup(true);
    m.encode.mockResolvedValue(new Float32Array([1, 0]));
    await h.p.confirmWake('owner', sample());
    let old!: (score: number) => void;
    m.similarity
      .mockImplementationOnce(
        () =>
          new Promise<number>((r) => {
            old = r;
          }),
      )
      .mockResolvedValueOnce(0.8);
    h.vad.onSpeechStart();
    const id1 = h.send.mock.calls.at(-1)![0].utteranceId;
    h.vad.onSpeechEnd(new Float32Array(32000));
    h.vad.onSpeechStart();
    const id2 = h.send.mock.calls.at(-1)![0].utteranceId;
    old(0.9);
    await flush();
    expect(
      h.send.mock.calls.some(([e]) => e.type === 'speaker' && e.final && e.utteranceId === id1),
    ).toBe(false);
    h.vad.onSpeechEnd(new Float32Array(32000));
    await flush();
    expect(h.send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'speaker',
        final: true,
        utteranceId: id2,
        wakeId: 'owner',
        score: 0.8,
        speechMs: 1200,
      }),
    );
    h.vad.onSpeechStart();
    h.vad.onVADMisfire();
    expect(h.send.mock.calls.at(-1)![0]).toMatchObject({
      type: 'vad',
      valid: false,
      speaking: false,
    });
  });
  it('非有限或无效声纹不能冒充已锁定', async () => {
    const h = await setup(true);
    m.encode.mockResolvedValue(new Float32Array([NaN, 0]));
    await h.p.confirmWake('invalid-owner', sample());
    expect(h.send.mock.calls.some(([e]) => e.locked)).toBe(false);
    expect(h.status.mock.calls.at(-1)![0].speaker).toContain('未锁定');
  });
});

describe('可信声纹的建立与更新', () => {
  it.each(['short', 'playback', 'unknown'] as const)(
    '%s 唤醒样本保持待确认，首个干净问题才能建立可信身份',
    async (quality) => {
      const h = await setup(true, false, 'balanced');
      m.encode.mockResolvedValue(new Float32Array([1, 0]));
      await h.p.confirmWake('wake', sample(), quality);
      expect(m.encode).not.toHaveBeenCalled();
      expect(h.status.mock.calls.at(-1)![0].speaker).toContain('待确认');
      h.vad.onSpeechStart();
      const id = h.send.mock.calls.at(-1)![0].utteranceId;
      h.vad.onSpeechEnd(new Float32Array(32000));
      await h.p.enrollSpeaker('wake', id);
      expect(h.send).toHaveBeenCalledWith(
        expect.objectContaining({ locked: true, trusted: true, quality: 'clean', wakeId: 'wake' }),
      );
    },
  );
  it('新唤醒不能使用上一人的待确认问题建立身份', async () => {
    const h = await setup(true, false, 'balanced');
    m.encode.mockResolvedValue(new Float32Array([1, 0]));
    await h.p.confirmWake('old', sample(), 'short');
    h.vad.onSpeechStart();
    const id = h.send.mock.calls.at(-1)![0].utteranceId;
    h.vad.onSpeechEnd(new Float32Array(32000));
    await h.p.confirmWake('new', sample(), 'short');
    await h.p.enrollSpeaker('old', id);
    expect(m.encode).not.toHaveBeenCalled();
  });
});

describe('浏览器显式手动录音', () => {
  it('同一测试同时采集两路 PCM，期间不发送唤醒和 VAD 控制', async () => {
    vi.useFakeTimers();
    const h = await setup();
    h.send.mockClear();
    const recording = h.p.captureRecording(1000);
    h.ports[0].onmessage({ data: new Float32Array(512).fill(0.2) });
    h.ports[1].onmessage({ data: new Float32Array(512).fill(0.1) });
    h.vad.onSpeechStart();
    h.vad.onSpeechEnd(new Float32Array(32000));
    expect(h.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    const result = await recording;
    expect(Buffer.from(result.raw, 'base64').readInt16LE(0)).toBe(6553);
    expect(Buffer.from(result.processed, 'base64').readInt16LE(0)).toBe(3277);
    expect(result.endedAt - result.startedAt).toBe(1000);
  });
});
