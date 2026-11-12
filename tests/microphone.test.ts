import { afterEach, describe, expect, it, vi } from 'vitest';
import { MicrophonePipeline, wakeAudio, type AudioStatus } from '../web/src/audio';
const mocks = vi.hoisted(() => ({
  vadNew: vi.fn(),
  worker: {
    onmessage: undefined as undefined | ((e: { data: { type: string; keyword: string } }) => void),
    onerror: undefined,
    postMessage: vi.fn(),
    terminate: vi.fn(),
  },
}));
vi.mock('../web/src/endpoint', () => ({
  serviceUrl: (p: string) => p,
  createWorker: () => mocks.worker,
}));
vi.mock('@ricky0123/vad-web', () => ({ MicVAD: { new: mocks.vadNew } }));
vi.mock('@sapphi-red/web-noise-suppressor', () => ({
  RnnoiseWorkletNode: class {},
  loadRnnoise: vi.fn(),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});
describe('会议麦克风输入链路', () => {
  it('同一增益信号用于 VAD 与发布给识别的音轨，同时区分采集音量和处理后音量', async () => {
    const node = () => ({
      connect: vi.fn(function (this: unknown) {
        return this;
      }),
      disconnect: vi.fn(),
    });
    const gainSet = vi.fn();
    const gateSet = vi.fn();
    const outputTrack = { stop: vi.fn() };
    const amplified = { getAudioTracks: () => [outputTrack], getTracks: () => [outputTrack] };
    let capture!: { port: { onmessage?: (event: { data: Float32Array }) => void } };
    vi.stubGlobal(
      'AudioWorkletNode',
      class {
        port = {};
        connect = vi.fn(() => node());
        disconnect = vi.fn();
        constructor() {
          capture = this;
        }
      },
    );
    vi.stubGlobal(
      'AudioContext',
      class {
        currentTime = 0;
        sampleRate = 48000;
        destination = node();
        audioWorklet = { addModule: vi.fn() };
        resume = vi.fn();
        close = vi.fn();
        createMediaStreamSource = () => node();
        createAnalyser = () => ({
          ...node(),
          fftSize: 2048,
          getFloatTimeDomainData: (array: Float32Array) => array.fill(0.01),
        });
        createGain = () => ({
          ...node(),
          gain: {
            value: 1,
            setTargetAtTime: gainSet,
            cancelScheduledValues: vi.fn(),
            setValueAtTime: gateSet,
          },
        });
        createMediaStreamDestination = () => ({ ...node(), stream: amplified, channelCount: 2 });
      },
    );
    mocks.vadNew.mockResolvedValue({ start: vi.fn(), destroy: vi.fn() });
    const samples: AudioStatus[] = [];
    const sent = vi.fn(),
      stop = vi.fn();
    const pipeline = new MicrophonePipeline(sent, (s) => samples.push(s), vi.fn(), stop, {
      allowCommand: () => true,
      allowWake: () => true,
      speakerThreshold: 0.5,
      kws: { threshold: 0.08, boost: 2.5, denoise: false },
      microphone: { gain: 2, noiseSuppression: false, vadPositive: 0.5, vadNegative: 0.3 },
    });
    const input = {
      getAudioTracks: () => [{ label: 'MN108', getSettings: () => ({ sampleRate: 48000 }) }],
    } as unknown as MediaStream;
    const published = await pipeline.start(input, { kws: true, vad: true, speaker: false });
    mocks.worker.onmessage!({ data: { type: 'keyword', keyword: '暂停' } });
    expect(sent).toHaveBeenCalledWith({ type: 'keyword', keyword: '暂停' });
    expect(stop).not.toHaveBeenCalled();
    const options = mocks.vadNew.mock.calls[0][0];
    expect(published).toBe(amplified);
    expect(await options.getStream()).toBe(amplified);
    expect(options.positiveSpeechThreshold).toBe(0.5);
    expect(gainSet).toHaveBeenCalledWith(2, 0, 0.05);
    capture.port.onmessage!({ data: new Float32Array(512).fill(0.02) });
    expect(samples.at(-1)?.inputDb).toBeCloseTo(-40);
    expect(samples.at(-1)?.processedDb).toBeCloseTo(-33.979, 2);
    expect(samples.at(-1)?.device).toBe('MN108');
    expect(samples.at(-1)?.clipping).toBe(false);
    pipeline.setGain(4);
    expect(gainSet).toHaveBeenLastCalledWith(4, 0, 0.05);
    pipeline.setInputBlocked(true);
    expect(gateSet).toHaveBeenLastCalledWith(0, 0);
    sent.mockClear();
    mocks.worker.postMessage.mockClear();
    options.onSpeechStart();
    options.onSpeechEnd(new Float32Array(16000));
    mocks.worker.onmessage!({ data: { type: 'keyword', keyword: '你好超宝' } });
    capture.port.onmessage!({ data: new Float32Array(512).fill(0.02) });
    expect(sent).not.toHaveBeenCalled();
    expect(mocks.worker.postMessage).not.toHaveBeenCalled();
    expect(samples.at(-1)?.inputBlocked).toBe(true);
    pipeline.setInputBlocked(false);
    expect(gateSet).toHaveBeenLastCalledWith(1, 0);
    options.onSpeechStart();
    expect(sent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'vad',
        speaking: true,
        target: false,
        utteranceId: expect.any(String),
      }),
    );
    pipeline.setInputBlocked(true, true);
    expect(gateSet).toHaveBeenLastCalledWith(0, 0);
    sent.mockClear();
    mocks.worker.postMessage.mockClear();
    for (let i = 0; i < 10; i++)
      capture.port.onmessage!({ data: new Float32Array(512).fill(0.02) });
    expect(mocks.worker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'audio' }),
      expect.anything(),
    );
    options.onSpeechStart();
    expect(sent).not.toHaveBeenCalled();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
    mocks.worker.onmessage!({ data: { type: 'keyword', keyword: '你好超宝' } });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][0]).toMatchObject({ type: 'wake-audio' });
    expect(Buffer.from(sent.mock.calls[0][0].pcm, 'base64').length).toBe(10240);
    expect(stop).not.toHaveBeenCalled();
    expect(samples.at(-1)?.wakeDetectionOnly).toBe(true);
    await pipeline.close();
    expect(outputTrack.stop).toHaveBeenCalled();
  });
  it('候选快照保持 16bit PCM 幅度和字节序，并限制为最近三秒', () => {
    const pcm = Buffer.from(wakeAudio(new Float32Array([-1, 0, 1, NaN])), 'base64');
    expect([...Array(4)].map((_, i) => pcm.readInt16LE(i * 2))).toEqual([-32768, 0, 32767, 0]);
    expect(wakeAudio(new Float32Array(48001))).toHaveLength(128000);
  });
});
