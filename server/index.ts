import express from 'express';
import { z } from 'zod';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { config } from './config.js';
import { kwsTokens, unmatchedPinyin, wakeList } from './audio.js';
import { Conversation } from './engine.js';
import { createLLMProvider, createProviders } from './providers/index.js';
import { createQARouter } from './qa.js';
import { createQASso } from './qa-sso.js';
import { clientEventSchema, type ServerEvent } from '../shared/protocol.js';
import { joinAgent, token } from './livekit.js';
import { SemanticPolicy } from './semantic.js';
import { OpenAILLM } from './providers/llm.js';
import {
  avatarPointIp,
  avatarScreenIp,
  isAvatarControlPoint,
  listenForAvatarControl,
  sendAvatarTestPoint,
  validControlKey,
  type AvatarPacketReceipt,
} from './avatar-control.js';
import {
  changeWorkstationVolume,
  readWorkstationAudio,
  readWorkstationMicrophone,
  readWorkstationSpeaker,
  setWorkstationMicrophone,
  setWorkstationSpeaker,
} from './workstation-audio.js';
import { loadWakeAck } from './wake-ack.js';
import { collectKeywords, createVoicePointTrigger } from './voice-point-rules.js';
import { correctTranscript, type AsrCorrectionOptions } from './asr-glossary.js';

const voiceRules: unknown = config.VOICE_POINT_RULES_FILE
  ? JSON.parse(readFileSync(config.VOICE_POINT_RULES_FILE, 'utf8'))
  : undefined;
const onVoiceQuestion = voiceRules
  ? createVoicePointTrigger(
      voiceRules,
      {
        host: config.VOICE_POINT_UDP_HOST,
        port: config.VOICE_POINT_UDP_PORT,
        payload: config.VOICE_POINT_UDP_PAYLOAD,
      },
      { fuzzy: config.VOICE_POINT_FUZZY === 'true' },
    )
  : undefined;
// 纠错词表 = 切屏指令里的专有名词 + 额外补充；只允许把识别片段改成这些词。
const asrCorrection: AsrCorrectionOptions | undefined =
  config.ASR_CORRECT === 'true' && config.ASR_CORRECT_URL
    ? {
        url: config.ASR_CORRECT_URL,
        model: config.ASR_CORRECT_MODEL,
        apiKey: config.ASR_CORRECT_API_KEY || undefined,
        timeoutMs: config.ASR_CORRECT_TIMEOUT_MS,
        maxChars: config.ASR_CORRECT_MAX_CHARS,
        terms: [
          ...new Set([
            ...(voiceRules ? collectKeywords(voiceRules) : []),
            ...config.ASR_CORRECT_TERMS.split(/[,，]/)
              .map((term) => term.trim())
              .filter(Boolean),
          ]),
        ],
      }
    : undefined;
const app = express();
const server = createServer(app);
app.disable('x-powered-by');
app.use((req, res, next) => {
  const origin = req.headers.origin;
  // 不限制网页来源：任何页面（含局域网 IP、其他系统）都可跨域使用 SDK；
  // 接口、模型、Worker 与 AudioWorklet 都需要 CORS。
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  // 只有接口禁止缓存；端侧模型体积大，按 ETag 协商缓存，避免每次打开都重新下载。
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});
// 统一门户单点登录：先挂 /api/qa/sso，登录接口本身不能要求登录。
const qaSso = createQASso({
  enabled: config.QA_SSO_ENABLED === 'true',
  baseUrl: config.QA_SSO_BASE_URL,
  clientId: config.QA_SSO_CLIENT_ID,
  clientSecret: config.QA_SSO_CLIENT_SECRET,
  redirectUri: config.QA_SSO_REDIRECT_URI,
  sessionSecret: config.QA_SSO_SESSION_SECRET,
  allowedIds: config.QA_SSO_ALLOWED_IDS,
  names: config.QA_SSO_NAMES,
  sessionTtlSeconds: config.QA_SSO_SESSION_TTL,
});
app.use('/api/qa/sso', qaSso.router);
// 文字页的多轮上下文独立解析；其余接口保持原来的 8kb 上限。
app.use(
  '/api/qa',
  qaSso.requireUser,
  express.json({ limit: '64kb' }),
  createQARouter(() => createLLMProvider(config, 'text')),
);
app.use('/api/sessions/:id/mic-test', express.json({ limit: '1mb' }));
app.use(express.json({ limit: '8kb' }));
type Session = {
  id: string;
  engine: Conversation;
  events: Set<WebSocket>;
  screenIp?: string;
  agent?: Awaited<ReturnType<typeof joinAgent>>;
  created: number;
  disconnectedAt?: number;
  voicePending?: Promise<void>;
};
const sessions = new Map<string, Session>();
const avatarPacketReceipts: AvatarPacketReceipt[] = [];
if (config.AVATAR_UDP_KEY && config.AVATAR_PROXY_KEY) {
  const control = listenForAvatarControl(
    config.AVATAR_UDP_PORT,
    config.AVATAR_UDP_KEY,
    (ip) => [...sessions.values()]
      .filter(
        (s) =>
          s.screenIp === ip &&
          s.agent &&
          [...s.events].some((ws) => ws.readyState === WebSocket.OPEN),
      )
      .map((s) => s.engine),
    (receipt) => {
      avatarPacketReceipts.push(receipt);
      if (avatarPacketReceipts.length > 100) avatarPacketReceipts.shift();
    },
  );
  server.on('close', () => control.close());
}
const avatarControlKeySchema = z.string().regex(/^[a-f0-9]{32}$/u);
app.use('/api/avatar-control', (req, res, next) => {
  if (!config.AVATAR_UDP_KEY || !config.AVATAR_PROXY_KEY) {
    res.status(503).json({ error: '中控服务未启用' });
    return;
  }
  const key = avatarControlKeySchema.safeParse(req.body?.key);
  if (!key.success || !validControlKey(key.data, config.AVATAR_UDP_KEY)) {
    res.status(403).json({ error: '控制码不正确' });
    return;
  }
  next();
});
app.post('/api/avatar-control/received', (_req, res) => {
  res.json({ port: config.AVATAR_UDP_PORT, now: Date.now(), received: avatarPacketReceipts.slice().reverse() });
});
const avatarTestPointSchema = z.number().int().refine(isAvatarControlPoint);
app.post('/api/avatar-control/test', async (req, res) => {
  const point = avatarTestPointSchema.safeParse(req.body?.point);
  if (!point.success) {
    res.status(400).json({ error: '点号格式不正确' });
    return;
  }
  try {
    res.json(await sendAvatarTestPoint(config.AVATAR_UDP_PORT, point.data, config.AVATAR_UDP_KEY));
  } catch {
    res.status(502).json({ error: '中控 UDP 服务未响应，请检查服务器' });
  }
});
const avatarMicrophoneSchema = z.object({
  point: avatarTestPointSchema,
  enabled: z.boolean().optional(),
});
app.post('/api/avatar-control/microphone', async (req, res) => {
  const parsed = avatarMicrophoneSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: '点号格式不正确' });
    return;
  }
  const ip = avatarPointIp(parsed.data.point);
  if (!ip) {
    res.status(400).json({ error: '点号格式不正确' });
    return;
  }
  try {
    if (parsed.data.enabled === undefined) {
      const result = await readWorkstationMicrophone(ip);
      if (!result.reachable) {
        res.status(502).json({ ok: false, error: '工作站音频服务未响应' });
        return;
      }
      res.json({ ok: true, point: parsed.data.point, ip, microphone: result.state });
      return;
    }
    const result = await setWorkstationMicrophone(ip, parsed.data.enabled);
    res.json({
      ok: true,
      point: parsed.data.point,
      ip,
      microphone: result.state,
      enabled: parsed.data.enabled,
    });
  } catch {
    res.status(502).json({ ok: false, error: '工作站音频服务未响应' });
  }
});
const avatarSpeakerSchema = z.object({
  point: avatarTestPointSchema,
  enabled: z.boolean().optional(),
});
app.post('/api/avatar-control/speaker', async (req, res) => {
  const parsed = avatarSpeakerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: '点号格式不正确' });
    return;
  }
  const ip = avatarPointIp(parsed.data.point);
  if (!ip) {
    res.status(400).json({ error: '点号格式不正确' });
    return;
  }
  try {
    if (parsed.data.enabled === undefined) {
      const result = await readWorkstationSpeaker(ip);
      if (!result.reachable) {
        res.status(502).json({ ok: false, error: '工作站音频服务未响应' });
        return;
      }
      res.json({
        ok: true,
        point: parsed.data.point,
        ip,
        speaker: result.state,
        volume: result.volume,
      });
      return;
    }
    const result = await setWorkstationSpeaker(ip, parsed.data.enabled);
    res.json({
      ok: true,
      point: parsed.data.point,
      ip,
      speaker: result.state,
      volume: result.volume,
      enabled: parsed.data.enabled,
    });
  } catch {
    res.status(502).json({ ok: false, error: '工作站音频服务未响应' });
  }
});
const avatarVolumeSchema = z.object({
  point: avatarTestPointSchema,
  delta: z.number().int().min(-100).max(100).refine((value) => value !== 0),
});
app.post('/api/avatar-control/volume', async (req, res) => {
  const parsed = avatarVolumeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: '点号或音量不正确' });
    return;
  }
  const ip = avatarPointIp(parsed.data.point);
  if (!ip) {
    res.status(400).json({ error: '点号或音量不正确' });
    return;
  }
  try {
    const result = await changeWorkstationVolume(ip, parsed.data.delta);
    res.json({
      ok: true,
      point: parsed.data.point,
      ip,
      speaker: result.state,
      volume: result.volume,
      delta: parsed.data.delta,
    });
  } catch {
    res.status(502).json({ ok: false, error: '工作站音频服务未响应' });
  }
});
const pcmField = z
  .string()
  .min(4)
  .max(640000)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/u);
const micTestSchema = z.object({
  id: z.string().uuid(),
  raw: pcmField,
  processed: pcmField,
  startedAt: z.number().finite(),
  endedAt: z.number().finite(),
});
app.post('/api/sessions/:id/mic-test/start', (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) {
    res.status(404).json({ error: '会话不存在' });
    return;
  }
  try {
    res.json(session.engine.startMicrophoneTest());
  } catch (e) {
    res.status(409).json({ error: e instanceof Error ? e.message : '无法开始录音' });
  }
});
app.post('/api/sessions/:id/mic-test/finish', async (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) {
    res.status(404).json({ error: '会话不存在' });
    return;
  }
  const parsed = micTestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: '录音数据无效' });
    return;
  }
  try {
    res.json(await session.engine.microphoneTest.finish(parsed.data));
  } catch (e) {
    res.status(400).json({ error: e instanceof Error ? e.message : '录音对比失败' });
  }
});
app.delete('/api/sessions/:id/mic-test', (req, res) => {
  sessions.get(req.params.id)?.engine.microphoneTest.cancel();
  res.sendStatus(204);
});
const wakeAckRecording = loadWakeAck(config.WAKE_ACK_FILE, config.WAKE_ACK_FILE_TEXT);
const publicRoot = path.resolve('web/public');
const wakeWords = wakeList(config.WAKE_WORD);
const wakeAliases = wakeList(config.WAKE_WORD_ALIASES).filter((w) => !wakeWords.includes(w));
/** 界面显示 / 本地唤醒标签用的主唤醒词（WAKE_WORD 的第一个）。 */
const primaryWake = wakeWords[0] ?? '你好超宝';
/**
 * 本地唤醒模型要用的唤醒词拼音 token：WAKE_WORD_PINYIN 优先，否则按 WAKE_WORD 自动生成；
 * WAKE_WORD_ALIASES 的读音总是自动追加。
 * 模型词表里没有的 token 会让唤醒模型初始化失败，这里先按 tokens.txt 过滤并提示。
 */
let wakeWarned = '';
function wakeTokens() {
  const manual = config.WAKE_WORD_PINYIN.split('|')
    .map((s) => s.trim().replace(/\s+/gu, ' '))
    .filter(Boolean);
  const wanted = [
    ...new Set([...(manual.length ? manual : kwsTokens(wakeWords)), ...kwsTokens(wakeAliases)]),
  ];
  const file = path.join(publicRoot, 'models/kws/tokens.txt');
  const vocab = existsSync(file)
    ? new Set(
        readFileSync(file, 'utf8')
          .split(/\r?\n/u)
          .map((l) => l.split(' ')[0]),
      )
    : undefined;
  const valid = vocab
    ? wanted.filter((line) => line.split(' ').every((t) => vocab.has(t)))
    : wanted;
  const key = wanted.join('|');
  if (wakeWarned !== key) {
    wakeWarned = key;
    const bad = wanted.filter((l) => !valid.includes(l));
    if (bad.length)
      console.warn(
        `[wake] 唤醒词“${config.WAKE_WORD}”的拼音 ${bad.map((l) => `“${l}”`).join('、')} 含本地唤醒模型不认识的 token，已忽略；${manual.length ? '请检查' : '可用'} WAKE_WORD_PINYIN 手动指定。`,
      );
    const orphan = unmatchedPinyin(manual, [...wakeWords, ...wakeAliases]);
    if (orphan.length)
      console.warn(
        `[wake] WAKE_WORD_PINYIN 里的读法 ${orphan.map((l) => `“${l}”`).join('、')} 与 WAKE_WORD / WAKE_WORD_ALIASES 都对不上：本地会触发但服务端复核不认（回答中还会白白打断回答），请把对应汉字写法加进 WAKE_WORD 或 WAKE_WORD_ALIASES。`,
      );
  }
  return valid;
}
app.get('/api/health', (_req, res) =>
  res.json({
    ok: true,
    provider: config.PROVIDER,
    sessions: sessions.size,
    maxSessions: config.MAX_SESSIONS,
  }),
);
app.get('/api/config', (_req, res) =>
  res.json({
    provider: config.PROVIDER,
    qaProvider: config.PROVIDER === 'demo' ? 'demo' : config.QA_PROVIDER,
    wakeWord: primaryWake,
    wakeAck: config.WAKE_ACK,
    rewakeAck: config.REWAKE_ACK,
    followupMs: config.FOLLOWUP_MS,
    wakeRequired: config.WAKE_REQUIRED === 'true',
    llmModel:
      config.QA_PROVIDER === 'yuxi'
        ? config.YUXI_CHAT_URL
          ? 'yuxi / OpenAPI chat'
          : `yuxi / ${config.YUXI_AGENT_SLUG}`
        : config.LLM_MODEL,
    asrModel: config.ASR_MODEL,
    ttsModel: config.TTS_MODEL,
    turnModel: config.TURN_MODEL,
    speculative: config.QA_PROVIDER !== 'yuxi' && config.SPECULATIVE === 'true',
    speakerThreshold: config.SPEAKER_THRESHOLD,
    speakerFocus: config.SPEAKER_FOCUS === 'true',
    speakerFocusMode: config.SPEAKER_FOCUS_MODE,
    microphone: {
      gain: config.MIC_GAIN,
      noiseSuppression: config.MIC_NOISE_SUPPRESSION === 'true',
      autoGainControl: config.MIC_AUTO_GAIN_CONTROL === 'true',
      vadPositive: config.VAD_POSITIVE_THRESHOLD,
      minSpeechMs: config.VAD_MIN_SPEECH_MS,
      redemptionMs: config.VAD_REDEMPTION_MS,
      vadNegative: Math.min(config.VAD_NEGATIVE_THRESHOLD, config.VAD_POSITIVE_THRESHOLD - 0.05),
    },
    wakeMissLog: config.WAKE_MISS_LOG === 'true',
    wakeAsrFallback: config.WAKE_ASR_FALLBACK === 'true',
    wakeListenMs: config.WAKE_LISTEN_MS,
    playbackInputGuard: config.PLAYBACK_INPUT_GUARD === 'true',
    playbackWakeInterrupt: config.PLAYBACK_WAKE_INTERRUPT === 'true',
    playbackInputTailMs: config.PLAYBACK_INPUT_TAIL_MS,
    wakeAliases,
    kws: {
      threshold: config.KWS_THRESHOLD,
      boost: config.KWS_BOOST,
      denoise: config.KWS_DENOISE === 'true',
      tokens: wakeTokens(),
    },
    configured: config.PROVIDER !== 'dashscope' || !!config.DASHSCOPE_API_KEY,
    assets: {
      kws: [
        'sherpa-onnx-wasm-web.wasm',
        'encoder-epoch-12-avg-2-chunk-16-left-64.onnx',
        'tokens.txt',
      ].every((name) => existsSync(path.join(publicRoot, 'models/kws', name))),
      vad: existsSync(path.join(publicRoot, 'vendor/vad/silero_vad_v5.onnx')),
      speaker: existsSync(path.join(publicRoot, 'models/speaker/cam++.onnx')),
    },
  }),
);
app.post('/api/sessions', (req, res) => {
  reapDisconnectedSessions();
  if (sessions.size >= config.MAX_SESSIONS) {
    res.setHeader('Retry-After', '15');
    res.status(429).json({
      error: `语音会话已达上限（${config.MAX_SESSIONS}），请关闭其他语音页面或稍后重试。`,
    });
    return;
  }
  const id = randomUUID();
  const events = new Set<WebSocket>();
  const semantic = config.TURN_MODEL
    ? new SemanticPolicy(
        new OpenAILLM(
          config.LLM_BASE_URL,
          config.PROVIDER === 'local' ? config.LOCAL_LLM_API_KEY : config.DASHSCOPE_API_KEY,
          config.TURN_MODEL,
        ),
      )
    : undefined;
  const screenIp =
    req.body?.screenAvatar === true &&
    config.AVATAR_PROXY_KEY &&
    validControlKey(req.headers['x-avatar-proxy-key'], config.AVATAR_PROXY_KEY)
      ? avatarScreenIp(req.headers['x-real-ip'])
      : undefined;
  const engine = new Conversation(
    createProviders(config),
    (event: ServerEvent) => {
      for (const ws of events) if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
    },
    {
      wakeWord: config.WAKE_WORD,
      wakeAliases,
      wakeAck: config.WAKE_ACK.split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
      rewakeAck: config.REWAKE_ACK.split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
      thinkingAck: config.THINKING_ACK,
      preferTtsSentence: config.TTS_SENTENCE_MODE === 'sentence',
      ttsBatchSentences: config.TTS_BATCH_SENTENCES,
      ttsBatchMaxChars: config.TTS_BATCH_MAX_CHARS,
      onVoiceQuestion: (text, report) => {
        if (onVoiceQuestion) onVoiceQuestion(text, screenIp, report);
        else report({ status: 'disabled', screenIp, matches: [] });
      },
      correct: asrCorrection
        ? (text: string) => correctTranscript(text, asrCorrection)
        : undefined,
      followupMs: config.FOLLOWUP_MS,
      answerCharts: req.body?.answerCharts === true,
      wakeRequired: config.WAKE_REQUIRED === 'true',
      stableSpeech: config.PROVIDER === 'local' && req.body?.stableSpeech === true,
      longTtsPrebuffer:
        config.PROVIDER === 'local' && config.LOCAL_TTS_LONG_PREBUFFER === 'true',
      edgeTrim:
        config.TTS_EDGE_TRIM === 'true'
          ? {
              leadMs: config.TTS_EDGE_LEAD_MS,
              tailMs: config.TTS_EDGE_TAIL_MS,
              thresholdDb: config.TTS_EDGE_THRESHOLD_DB,
            }
          : false,
      prebufferMs: config.SPEECH_PREBUFFER_MS,
      prebufferTimeoutMs: config.SPEECH_PREBUFFER_TIMEOUT_MS,
      missLog: config.WAKE_MISS_LOG === 'true',
      asrWakeFallback: config.WAKE_ASR_FALLBACK === 'true',
      listenMs: config.WAKE_LISTEN_MS,
      playbackInputGuard: config.PLAYBACK_INPUT_GUARD === 'true',
      playbackWakeInterrupt: config.PLAYBACK_WAKE_INTERRUPT === 'true',
      playbackInputTailMs: config.PLAYBACK_INPUT_TAIL_MS,
      // 投资建设屏双 USB 音频链路实测回录晚约 1.27s；覆盖延迟和短尾音。
      wakeAckTailMs: screenIp === '192.168.112.150' ? 1700 : 0,
      wakeAckRecording,
      wakeAckDelayMs: config.WAKE_ACK_DELAY_MS,
      incompleteMs: config.INCOMPLETE_PAUSE_MS,
      speakerReject: Math.max(0, config.SPEAKER_THRESHOLD - 0.15),
      speakerFocus: config.SPEAKER_FOCUS === 'true',
      speakerFocusMode: config.SPEAKER_FOCUS_MODE,
      speakerThreshold: config.SPEAKER_THRESHOLD,
      semantic,
      speculative:
        !req.body?.external && config.QA_PROVIDER !== 'yuxi' && config.SPECULATIVE === 'true',
      external: req.body?.external === true,
    },
  );
  sessions.set(id, { id, engine, events, screenIp, created: Date.now() });
  res.json({ id });
});
app.get('/api/sessions/:id/audio-status', async (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) {
    res.sendStatus(404);
    return;
  }
  res.json(session.screenIp ? await readWorkstationAudio(session.screenIp) : { managed: false });
});
app.post('/api/sessions/:id/voice', async (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) {
    res.status(404).json({ error: '会话已过期。' });
    return;
  }
  if (config.PROVIDER === 'demo') {
    res.status(409).json({ error: '演示模式只支持文字。' });
    return;
  }
  try {
    if (!session.agent && !session.voicePending) {
      session.voicePending = joinAgent(config, `chaobao-${session.id}`, session.id, session.engine)
        .then((agent) => {
          session.agent = agent;
        })
        .finally(() => {
          session.voicePending = undefined;
        });
    }
    await session.voicePending;
    if (!sessions.has(session.id)) {
      await session.agent?.close();
      res.status(410).json({ error: '会话已结束。' });
      return;
    }
    res.json({
      url: config.LIVEKIT_URL,
      token: await token(config, `chaobao-${session.id}`, session.id),
      room: `chaobao-${session.id}`,
    });
  } catch {
    res.status(503).json({ error: '语音服务连接失败。请先运行 npm run livekit，再重新连接。' });
  }
});
async function remove(id: string) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  session.engine.close();
  session.events.forEach((ws) => ws.close());
  await session.agent?.close();
}
app.delete('/api/sessions/:id', async (req, res) => {
  await remove(req.params.id);
  res.sendStatus(204);
});
// 3 秒 int16 PCM 候选的 base64 为 128000 字节，协议仍逐字段限制大小。
const wss = new WebSocketServer({ noServer: true, maxPayload: 132 * 1024 });
// 浏览器自动响应协议层 ping，失联网页不能永久占用会话名额。
const awaitingPong = new WeakSet<WebSocket>();
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (awaitingPong.has(ws)) {
      ws.terminate();
      continue;
    }
    if (ws.readyState === WebSocket.OPEN) {
      awaitingPong.add(ws);
      ws.ping();
    }
  }
}, 30000);
heartbeat.unref();
wss.on('close', () => clearInterval(heartbeat));
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const id = url.searchParams.get('session') ?? '';
  if (url.pathname !== '/control' || !sessions.has(id)) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const session = sessions.get(id)!;
    session.events.add(ws);
    session.disconnectedAt = undefined;
    ws.on('pong', () => awaitingPong.delete(ws));
    for (const event of session.engine.getStatusEvents()) ws.send(JSON.stringify(event));
    let count = 0,
      windowStart = Date.now();
    ws.on('message', (data) => {
      if (Date.now() - windowStart > 1000) {
        count = 0;
        windowStart = Date.now();
      }
      if (++count > 80) {
        ws.close(1008, 'Too many events');
        return;
      }
      try {
        const event = clientEventSchema.safeParse(JSON.parse(data.toString()));
        if (event.success) session.engine.handle(event.data);
        else ws.send(JSON.stringify({ type: 'error', message: '消息格式错误。' }));
      } catch {
        ws.send(JSON.stringify({ type: 'error', message: '无法解析消息。' }));
      }
    });
    ws.on('close', () => {
      session.events.delete(ws);
      if (session.events.size) return;
      const disconnectedAt = Date.now();
      session.disconnectedAt = disconnectedAt;
      setTimeout(() => {
        if (!session.events.size && session.disconnectedAt === disconnectedAt) void remove(id);
      }, 10000).unref();
    });
  });
});
// SDK（npm run build:sdk 生成）供其他系统通过 ${baseUrl}/sdk/chaobao-sdk.js 加载。
const sdk = path.resolve('dist/sdk');
// 始终注册，允许服务启动后才构建 SDK；缺失资源不能落入后面的 SPA HTML 回退。
app.use('/sdk', express.static(sdk, { cacheControl: true, maxAge: 0 }));
app.use('/sdk', (_req, res) =>
  res.status(404).json({ error: 'SDK 资源不存在，请在超宝服务目录运行 npm run build:sdk。' }),
);
const web = path.resolve('dist/web');
// 汕头独立头像页，使用当前 SDK；缺失文件不能回退成主界面。
app.use('/shantou', express.static(path.resolve('devtools/shantou')));
app.use('/shantou', (_req, res) => res.sendStatus(404));
// 开发模式（未构建前端）下同样提供端侧模型、Worker 与 AudioWorklet，SDK 接入方可直接连 3001。
// public 是 SDK 配套资源的源文件，优先于旧 dist/web 中的副本，避免反代前缀等修复被旧构建覆盖。
app.use(express.static(publicRoot));
if (existsSync(web)) app.use(express.static(web));
if (existsSync(web)) app.get('/{*path}', (_req, res) => res.sendFile(path.join(web, 'index.html')));
// 只回收没有控制连接的会话；常驻使用的助手只要连接还在就不会被定时删除。
// 有连接的会话在连接关闭 10 秒后由 close 回调回收。
function reapDisconnectedSessions() {
  for (const [id, s] of sessions)
    if (
      !s.events.size &&
      Date.now() > (s.disconnectedAt === undefined ? s.created + 60000 : s.disconnectedAt + 10000)
    )
      void remove(id);
}
const cleanup = setInterval(reapDisconnectedSessions, 15000);
cleanup.unref();
server.listen(config.PORT, config.HOST, () => {
  const lan =
    config.HOST === '0.0.0.0'
      ? Object.values(networkInterfaces())
          .flat()
          .filter((n) => n && n.family === 'IPv4' && !n.internal)
          .map((n) => `http://${n!.address}:${config.PORT}`)
      : [];
  console.log(
    `超宝服务已启动：http://${config.HOST === '0.0.0.0' ? '127.0.0.1' : config.HOST}:${config.PORT}${lan.length ? `（局域网：${lan.join('、')}）` : ''}，Provider=${config.PROVIDER}，唤醒词=${wakeWords.join(' / ')}${wakeAliases.length ? `（近音：${wakeAliases.join(' / ')}）` : ''}（${wakeTokens().join(' / ') || '本地唤醒不可用'}）`,
  );
});
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    server.close();
    void Promise.all([...sessions.keys()].map(remove)).finally(() => process.exit(0));
  });
