import 'dotenv/config';
import { z } from 'zod';
const schema = z.object({
  PROVIDER: z.enum(['demo', 'dashscope', 'local']).default('demo'),
  DASHSCOPE_API_KEY: z.string().default(''),
  DASHSCOPE_WS_URL: z.url().default('wss://dashscope.aliyuncs.com/api-ws/v1/inference'),
  LLM_BASE_URL: z.url().default('https://dashscope.aliyuncs.com/compatible-mode/v1'),
  LLM_MODEL: z.string().default('qwen-plus'),
  QA_PROVIDER: z.enum(['openai', 'yuxi']).default('openai'),
  YUXI_BASE_URL: z.url().default('http://127.0.0.1:5050'),
  YUXI_API_KEY: z.string().default(''),
  YUXI_AGENT_SLUG: z.string().default('wms'),
  // 填写完整 OpenAPI /chat 地址时使用公开 chat 接口；留空沿用 agent/runs。
  YUXI_CHAT_URL: z.union([z.url(), z.literal('')]).default(''),
  YUXI_USER_ID: z.string().default('external-user-001'),
  ASR_MODEL: z.string().default('paraformer-realtime-v2'),
  ASR_VOCABULARY_ID: z.string().default(''),
  // 百炼 Paraformer v2 的 VAD 断句静音阈值（ms），0 表示使用服务默认值。
  ASR_MAX_SENTENCE_SILENCE: z.coerce.number().min(0).max(6000).default(500),
  // 本地 FunASR 热词，格式：词:权重,词:权重
  ASR_HOTWORDS: z.string().default('超宝:20'),
  // 声纹余弦相似度阈值，需用真实录音标定。
  SPEAKER_THRESHOLD: z.coerce.number().min(0).max(1).default(0.5),
  SPEAKER_FOCUS: z.enum(['true', 'false']).default('false'),
  SPEAKER_FOCUS_MODE: z.enum(['strict', 'balanced']).default('strict'),
  TTS_MODEL: z.string().default('cosyvoice-v2'),
  TTS_VOICE: z.string().default('longxiaochun_v2'),
  LIVEKIT_URL: z.url().default('ws://127.0.0.1:7880'),
  LIVEKIT_INTERNAL_URL: z.url().default('ws://127.0.0.1:7880'),
  LIVEKIT_API_KEY: z.string().default('devkey'),
  LIVEKIT_API_SECRET: z.string().default('secret'),
  // 唤醒词，可用逗号分隔多个（第一个用于界面显示），如 你好小圆,你好小月。
  WAKE_WORD: z.string().default('你好超宝'),
  // 唤醒词常被听成的近音写法，逗号分隔（如 你好小严,你好小云）：本地唤醒也会听这些读音，复核时也算唤醒。
  WAKE_WORD_ALIASES: z.string().default(''),
  // 待机时允许 ASR 对句首完整唤醒词兜底；现场按需开启，不放宽任意错字。
  WAKE_ASR_FALLBACK: z.enum(['true', 'false']).default('false'),
  WAKE_LISTEN_MS: z.coerce.number().int().min(5000).max(60000).default(15000),
  // 独立扩音器现场隔离普通回录；可通过独立 KWS 短音频复核保留唤醒打断。
  PLAYBACK_INPUT_GUARD: z.enum(['true', 'false']).default('false'),
  PLAYBACK_WAKE_INTERRUPT: z.enum(['true', 'false']).default('true'),
  PLAYBACK_INPUT_TAIL_MS: z.coerce.number().int().min(300).max(3000).default(1000),
  // 只说唤醒词时的语音应答，逗号分隔多条随机播报；设为空字符串则改为提示音。
  /** 唤醒词的拼音 token（可选，多个读法用 | 分隔）；留空按 WAKE_WORD 自动生成。 */
  WAKE_WORD_PINYIN: z.string().default(''),
  WAKE_ACK: z.string().default('我在'),
  WAKE_ACK_FILE: z.string().default(''),
  WAKE_ACK_FILE_TEXT: z.string().default('我在'),
  WAKE_ACK_DELAY_MS: z.coerce.number().int().min(0).max(1000).default(250),
  // 回答过程中再次唤醒（停止当前回答）后的语音应答，逗号分隔；留空则沿用 WAKE_ACK。
  REWAKE_ACK: z.string().default('我在'),
  // 本地唤醒（sherpa-onnx）灵敏度：阈值越低越容易唤醒，加权越高越容易唤醒。
  // 一级只负责“宁可多报”，误报由服务端 ASR 复核过滤。
  KWS_THRESHOLD: z.coerce.number().min(0.01).max(0.9).default(0.15),
  KWS_BOOST: z.coerce.number().min(0.5).max(5).default(2),
  // 唤醒链路是否叠加 RNNoise（浏览器已自带降噪，叠加可能损伤语音，建议实测对比）。
  KWS_DENOISE: z.enum(['true', 'false']).default('true'),
  MIC_GAIN: z.coerce.number().min(0.5).max(6).default(1),
  MIC_NOISE_SUPPRESSION: z.enum(['true', 'false']).default('true'),
  MIC_AUTO_GAIN_CONTROL: z.enum(['true', 'false']).default('true'),
  VAD_POSITIVE_THRESHOLD: z.coerce.number().min(0.1).max(0.95).default(0.65),
  VAD_NEGATIVE_THRESHOLD: z.coerce.number().min(0.05).max(0.9).default(0.4),
  VAD_MIN_SPEECH_MS: z.coerce.number().int().min(100).max(1500).default(160),
  VAD_REDEMPTION_MS: z.coerce.number().int().min(100).max(2000).default(250),
  VOICE_POINT_RULES_FILE: z.string().default(''),
  VOICE_POINT_UDP_HOST: z.string().trim().min(1).default('127.0.0.1'),
  VOICE_POINT_UDP_PORT: z.coerce.number().int().min(1).max(65535).default(9876),
  VOICE_POINT_UDP_PAYLOAD: z.string().includes('{point}').default('{point}'),
  // 现场 ASR 常把指令错一个字（“主题宣传片”→“主题宣传骗”）导致整条指令失效。
  // 开着时先精确匹配，整句没有精确命中才按编辑距离容错；关掉即恢复逐字匹配。
  VOICE_POINT_FUZZY: z.enum(['true', 'false']).default('true'),
  AVATAR_UDP_PORT: z.coerce.number().int().min(1).max(65535).default(8765),
  AVATAR_UDP_KEY: z.string().regex(/^(?:[a-f0-9]{32})?$/u).default(''),
  AVATAR_PROXY_KEY: z.string().regex(/^(?:[a-f0-9]{32})?$/u).default(''),
  PORT: z.coerce.number().default(3001),
  // 同时在线的语音页面数量；失联连接由服务端心跳回收。
  MAX_SESSIONS: z.coerce.number().int().min(1).max(256).default(32),
  // 监听地址，默认 0.0.0.0（本机和局域网都能访问）；只允许本机访问时填 127.0.0.1。
  // 只能填一个地址，误填成逗号分隔的多个地址时按 0.0.0.0 处理。
  HOST: z
    .string()
    .default('0.0.0.0')
    .transform((h) => (h.includes(',') || !h.trim() ? '0.0.0.0' : h.trim())),
  LOCAL_ASR_PREVIEW: z.enum(['true', 'false']).default('false'),
  LOCAL_ASR_URL: z.url().default('ws://127.0.0.1:10095'),
  LOCAL_TTS_URL: z.url().default('http://127.0.0.1:50000/inference_sft'),
  LOCAL_TTS_VOICE: z.string().default('中文女'),
  LOCAL_TTS_PROMPT_WAV: z.string().default(''),
  LOCAL_TTS_PROMPT_TEXT: z.string().default(''),
  THINKING_ACK: z.string().default('请稍等。'),
  // sentence 保留首句的逗号上下文；仍限制长段为 60 字，避免无限等句号。
  TTS_SENTENCE_MODE: z.enum(['balanced', 'sentence']).default('balanced'),
  // 连续几句合成一次再播：同一请求内韵律连续，句间少一次“重新起调”。1 = 逐句（旧行为）。
  // 首句仍单独先合成，保证首音不变慢；实测现场 TTS 单请求超过约 50 字会跑飞，上限别放飞。
  TTS_BATCH_SENTENCES: z.coerce.number().int().min(1).max(4).default(1),
  TTS_BATCH_MAX_CHARS: z.coerce.number().int().min(10).max(120).default(40),
  LOCAL_TTS_LONG_PREBUFFER: z.enum(['true', 'false']).default('false'),
  // 现场 TTS（qwen-tts / CosyVoice）每段自带 200–380ms 首尾静音，拼接后句界变成空洞。
  // 默认裁到 30ms 起音 + 60ms 收尾；关掉即恢复“原样拼接”。
  TTS_EDGE_TRIM: z.enum(['true', 'false']).default('true'),
  TTS_EDGE_LEAD_MS: z.coerce.number().int().min(0).max(300).default(30),
  TTS_EDGE_TAIL_MS: z.coerce.number().int().min(0).max(300).default(60),
  // 判为有声的 RMS 阈值（dBFS），现场 TTS 底噪在 −85dB 以下，取 −42 足够稳。
  TTS_EDGE_THRESHOLD_DB: z.coerce.number().min(-80).max(-10).default(-42),
  // 开播前先攒多少毫秒音频、最长等多久；0 表示收到即播（首音最快）。
  SPEECH_PREBUFFER_MS: z.coerce.number().int().min(0).max(3600).default(600),
  SPEECH_PREBUFFER_TIMEOUT_MS: z.coerce.number().int().min(0).max(10000).default(1200),
  // 识别结果在进入问答前过一遍本地小模型做受限纠错：只允许改成词表里的词，改不动就保持原样。
  // URL 留空等于关闭；超时或请求失败直接使用原文，不阻塞回答。
  ASR_CORRECT: z.enum(['true', 'false']).default('true'),
  ASR_CORRECT_URL: z.union([z.url(), z.literal('')]).default(''),
  ASR_CORRECT_MODEL: z.string().default('Qwen3.6-35B-A3B'),
  ASR_CORRECT_API_KEY: z.string().default(''),
  // 额外词表，逗号分隔；切屏规则里的 keywords 会自动并入，一般不用填。
  ASR_CORRECT_TERMS: z.string().default(''),
  ASR_CORRECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(5000).default(400),
  // 长句纠错容易改坏，超过这个字数不做纠错。
  ASR_CORRECT_MAX_CHARS: z.coerce.number().int().min(4).max(200).default(40),
  LOCAL_LLM_API_KEY: z.string().default('local'),
  TURN_MODEL: z.string().default(''),
  SPECULATIVE: z.enum(['true', 'false']).default('true'),
  // 句子明显没说完（如“帮我查询”“我想查一下”“还有”）时，停顿多久才当作说完（ms）。
  INCOMPLETE_PAUSE_MS: z.coerce.number().min(800).max(8000).default(3000),
  // 回答中本人直接开口不打断（唤醒词、“别说了 / 暂停”仍可打断）；回答后仍开放限时续问。
  WAKE_REQUIRED: z.enum(['true', 'false']).default('true'),
  // 没唤醒时也识别开口的内容并写日志“[wake] 待机时未唤醒，听到：…”，排查唤醒词没喊醒 / 听错。
  // 只写日志不触发对话；开启后待机时的说话声也会送去识别（有识别用量）。
  WAKE_MISS_LOG: z.enum(['true', 'false']).default('true'),
  FOLLOWUP_MS: z.coerce.number().min(1000).max(30000).default(10000),
  // 统一门户单点登录（E10 OAuth2）。默认关闭，展厅/桌面问答页保持免登录。
  QA_SSO_ENABLED: z.enum(['true', 'false']).default('false'),
  // 统一认证服务地址，与页面同为 http 时按文档要求协议一致；带端口。
  QA_SSO_BASE_URL: z.string().default('http://iam.sxigc.com:20600'),
  QA_SSO_CLIENT_ID: z.string().default(''),
  QA_SSO_CLIENT_SECRET: z.string().default(''),
  // 在 E10 应用管理里登记的“业务系统URL地址”；必须完全一致，否则授权页报 80013。
  QA_SSO_REDIRECT_URI: z.string().default(''),
  // 会话 Cookie 的签名密钥，填 32 位以上随机字符；修改后所有人需重新登录。
  QA_SSO_SESSION_SECRET: z.string().default(''),
  // 允许使用的账号（E10 “账号映射规则”返回的 id，一般是工号），逗号分隔；留空不限制。
  QA_SSO_ALLOWED_IDS: z.string().default(''),
  // 可选：账号与姓名对应，格式“004197:郑英,001221:宋策”；E10 profile 不返回姓名。
  QA_SSO_NAMES: z.string().default(''),
  // 本地登录态有效期（秒）。到期后自动再走一次统一认证，E10 会话还在时无感。
  QA_SSO_SESSION_TTL: z.coerce.number().int().min(300).max(604800).default(28800),
});
export type Config = z.infer<typeof schema>;
export const config = schema.parse(process.env);
