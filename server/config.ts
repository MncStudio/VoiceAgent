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
  LOCAL_TTS_LONG_PREBUFFER: z.enum(['true', 'false']).default('false'),
  LOCAL_LLM_API_KEY: z.string().default('local'),
  TURN_MODEL: z.string().default(''),
  SPECULATIVE: z.enum(['true', 'false']).default('true'),
  // 句子明显没说完（如“帮我查询”“我想查一下”“还有”）时，停顿多久才当作说完（ms）。
  INCOMPLETE_PAUSE_MS: z.coerce.number().min(800).max(8000).default(3000),
  // 每次提问都要先说唤醒词：关闭回答后的免唤醒追问和回答中本人开口即打断（唤醒词、“别说了 / 暂停”仍可打断）。
  WAKE_REQUIRED: z.enum(['true', 'false']).default('true'),
  // 没唤醒时也识别开口的内容并写日志“[wake] 待机时未唤醒，听到：…”，排查唤醒词没喊醒 / 听错。
  // 只写日志不触发对话；开启后待机时的说话声也会送去识别（有识别用量）。
  WAKE_MISS_LOG: z.enum(['true', 'false']).default('true'),
  FOLLOWUP_MS: z.coerce.number().min(1000).max(30000).default(8000),
});
export type Config = z.infer<typeof schema>;
export const config = schema.parse(process.env);
