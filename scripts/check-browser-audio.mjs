import { chromium } from '@playwright/test';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const port = Number(process.env.AUDIO_TEST_PORT || 3120);
const root = fileURLToPath(new URL('../', import.meta.url));
const child = spawn(
  process.execPath,
  [
    root + 'node_modules/vite/bin/vite.js',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--strictPort',
  ],
  { cwd: root, stdio: 'pipe' },
);
let startup = '';
child.stderr.on('data', (s) => (startup += s.toString()));
async function ready() {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw Error(startup || 'Vite exited');
    try {
      if ((await fetch('http://127.0.0.1:' + port + '/audio-worklet.js')).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw Error('Local Vite startup timeout');
}
await fs.mkdir(root + '.runtime/denoise', { recursive: true });
const voicePath = fileURLToPath(new URL('../devtools/shantou/storage_ai.wav', import.meta.url));
let browser;
try {
  await ready();
  browser = await chromium.launch({
    headless: true,
    args: ['--autoplay-policy=no-user-gesture-required'],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await page.goto('http://127.0.0.1:' + port + '/audio-worklet.js');
  const result = await page.evaluate(async (voicePath) => {
    const { MicrophonePipeline, wakeAudio } = await import('/src/audio.ts');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const statuses = [],
      events = [];
    const context = new AudioContext({ sampleRate: 48000 });
    await context.resume();
    const destination = context.createMediaStreamDestination();
    const p = new MicrophonePipeline(
      (e) => events.push(e),
      (s) => statuses.push(s),
      () => {},
      () => {},
      {
        allowWake: () => true,
        allowCommand: () => true,
        speakerThreshold: 0.5,
        speakerFocus: true,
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
      },
    );
    const output = await p.start(destination.stream, { kws: false, vad: true, speaker: true });
    const post = context.createMediaStreamSource(output),
      meter = context.createAnalyser();
    meter.fftSize = 2048;
    post.connect(meter);
    const muted = context.createGain();
    muted.gain.value = 0;
    meter.connect(muted).connect(context.destination);
    const noise = context.createBuffer(1, 48000 * 8, 48000),
      data = noise.getChannelData(0);
    let seed = 12345;
    for (let i = 0; i < data.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      data[i] =
        ((seed / 4294967296) * 2 - 1) * 0.04 + Math.sin((2 * Math.PI * 150 * i) / 48000) * 0.025;
    }
    const source = context.createBufferSource();
    source.buffer = noise;
    source.connect(destination);
    source.start();
    await sleep(2500);
    const inputRms = Math.sqrt(data.reduce((s, v) => s + v * v, 0) / data.length),
      levels = [],
      frame = new Float32Array(2048);
    for (let i = 0; i < 20; i++) {
      meter.getFloatTimeDomainData(frame);
      levels.push(Math.sqrt(frame.reduce((s, v) => s + v * v, 0) / frame.length));
      await sleep(100);
    }
    source.stop();
    await sleep(1000);
    const outputRms = levels.reduce((s, v) => s + v, 0) / levels.length;
    const voice = await context.decodeAudioData(
      await (await fetch('/@fs' + voicePath)).arrayBuffer(),
    );
    const samples = voice.getChannelData(0),
      enrollment = new Float32Array(32000);
    for (let i = 0; i < enrollment.length; i++)
      enrollment[i] = samples[Math.floor((i * voice.sampleRate) / 16000)] ?? 0;
    await p.confirmWake('browser-replay-owner', wakeAudio(enrollment));
    const locked = statuses.at(-1).speaker;
    const noiseSegments = events.filter(
      (e) => e.type === 'vad' && e.speaking === false && e.valid === true,
    ).length;
    const voiceStart = events.length;
    const speech = context.createBufferSource();
    speech.buffer = voice;
    speech.connect(destination);
    speech.start();
    await sleep(Math.ceil(voice.duration * 1000) + 1200);
    const spoken = events
      .slice(voiceStart)
      .filter((e) => e.type === 'vad' && e.speaking === false && e.valid === true);
    const verdicts = events.filter((e) => e.type === 'speaker' && e.final);
    // 双声道输入、单声道 RNNoise 时，发布轨不能比本地采样低 6dB。
    // 使用同一参考录音的两秒片段，前后留静音，避免两路时延影响整段 RMS 对比。
    await context.audioWorklet.addModule('/audio-worklet.js');
    const publicationCapture = new AudioWorkletNode(context, 'pcm-capture', {
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    const publicationMute = context.createGain();
    publicationMute.gain.value = 0;
    post.connect(publicationCapture);
    publicationCapture.connect(publicationMute).connect(context.destination);
    const publicationChunks = [];
    publicationCapture.port.onmessage = ({ data }) => publicationChunks.push(data.slice());
    const recording = p.captureRecording(3000);
    const excerpt = context.createBuffer(
      1,
      Math.min(voice.length, voice.sampleRate * 2),
      voice.sampleRate,
    );
    excerpt.copyToChannel(voice.getChannelData(0).subarray(0, excerpt.length), 0);
    const excerptSource = context.createBufferSource();
    excerptSource.buffer = excerpt;
    excerptSource.connect(destination);
    excerptSource.start(context.currentTime + 0.1);
    const clips = await recording;
    publicationCapture.port.onmessage = null;
    const bytes = Uint8Array.from(atob(clips.processed), (c) => c.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    let captureEnergy = 0,
      publicationEnergy = 0,
      publicationSamples = 0;
    for (let i = 0; i < bytes.length; i += 2)
      captureEnergy += (view.getInt16(i, true) / 32768) ** 2;
    for (const chunk of publicationChunks)
      for (const value of chunk) {
        publicationEnergy += value * value;
        publicationSamples++;
      }
    const publishedTrackDeltaDb =
      10 *
      Math.log10(publicationEnergy / publicationSamples / (captureEnergy / (bytes.length / 2)));
    publicationCapture.disconnect();
    publicationMute.disconnect();
    const result = {
      publishedTrackDeltaDb,
      noiseMode: statuses.at(-1).noise,
      vad: statuses.at(-1).vad,
      ownerState: locked,
      inputNoiseRms: inputRms,
      processedNoiseRms: outputRms,
      attenuationDb: 20 * Math.log10(inputRms / Math.max(outputRms, 1e-9)),
      noiseSegments,
      validSpeechSegments: spoken.length,
      speakerVerdicts: verdicts,
      events,
    };
    await p.close();
    await context.close();
    return result;
  }, voicePath);
  await fs.writeFile(
    root + '.runtime/denoise/browser-audio-result.json',
    JSON.stringify({ result, errors }, null, 2),
  );
  if (
    !result.noiseMode.includes('RNNoise · 本地') ||
    !result.vad.includes('本地') ||
    errors.length ||
    result.attenuationDb < 6 ||
    Math.abs(result.publishedTrackDeltaDb) > 1 ||
    result.noiseSegments !== 0 ||
    !result.validSpeechSegments ||
    !result.ownerState.includes('已锁定') ||
    !result.speakerVerdicts.some((e) => e.score >= 0.5)
  )
    throw Error(JSON.stringify({ result, errors }));
  console.log(JSON.stringify({ ...result, events: undefined }));
} finally {
  await browser?.close();
  child.kill();
}
