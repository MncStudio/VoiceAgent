import { setTimeout as delay } from 'node:timers/promises';
import type { Config } from '../config.js';
import type { LLMProvider, Providers } from './types.js';
import { OpenAILLM } from './llm.js';
import { YuxiLLM } from './yuxi.js';
import { YuxiChatLLM } from './yuxi-chat.js';
import { DashScopeASR, DashScopeTTS } from './dashscope.js';
import { FunASR, CosyVoiceLocal } from './local.js';
import { ParaformerHTTP } from './paraformer-http.js';
export function parseHotwords(value: string) {
  const words: Record<string, number> = {};
  for (const item of value.split(',')) {
    const [word, weight] = item.split(':').map((x) => x.trim());
    if (word) words[word] = Number(weight) || 20;
  }
  return words;
}
/** 文字问答独立构建 LLM，完全不创建 ASR / TTS / LiveKit。 */
export function createLLMProvider(c: Config, mode: 'voice' | 'text' = 'voice'): LLMProvider {
  if (c.PROVIDER === 'demo')
    return {
      async *chat(messages, signal) {
        const text = messages.at(-1)?.content ?? '';
        const reply =
          mode === 'text'
            ? `收到你的问题：“${text}”。\n\n这里是陕投集团智能问答助手的本地演示。正式部署后，将由配置的智能体结合业务知识回答你的问题；你也可以继续追问。`
            : text.includes('打断')
              ? '你可以随时点击暂停，或在语音连接后说“别说了”。我会取消当前回答，转为倾听。'
              : `收到，你说的是“${text}”。这是本地演示回答。接入百炼并连接语音后，就可以和超宝自然交谈了。`;
        for (const char of reply) {
          await delay(18, undefined, { signal });
          yield char;
        }
      },
    };
  return c.QA_PROVIDER === 'yuxi'
    ? c.YUXI_CHAT_URL
      ? new YuxiChatLLM(c.YUXI_CHAT_URL, c.YUXI_API_KEY, c.YUXI_USER_ID, mode)
      : new YuxiLLM(c.YUXI_BASE_URL, c.YUXI_API_KEY, c.YUXI_AGENT_SLUG, mode)
    : new OpenAILLM(
        c.LLM_BASE_URL,
        c.PROVIDER === 'local' ? c.LOCAL_LLM_API_KEY : c.DASHSCOPE_API_KEY,
        c.LLM_MODEL,
      );
}

export function createProviders(c: Config): Providers {
  if (c.PROVIDER === 'demo')
    return {
      demo: true,
      asr: {
        async open() {
          throw new Error('演示模式不识别麦克风，请使用文本对话。');
        },
      },
      llm: createLLMProvider(c),
      tts: { async *synth() {} },
    };
  return {
    demo: false,
    asr:
      c.PROVIDER === 'local'
        ? /^https?:\/\//u.test(c.LOCAL_ASR_URL)
          ? new ParaformerHTTP(c.LOCAL_ASR_URL, c.LOCAL_ASR_PREVIEW === 'true')
          : new FunASR(c.LOCAL_ASR_URL, parseHotwords(c.ASR_HOTWORDS))
        : new DashScopeASR(
            c.DASHSCOPE_WS_URL,
            c.DASHSCOPE_API_KEY,
            c.ASR_MODEL,
            c.ASR_VOCABULARY_ID,
            c.ASR_MAX_SENTENCE_SILENCE,
          ),
    llm: createLLMProvider(c),
    tts:
      c.PROVIDER === 'local'
        ? new CosyVoiceLocal(
            c.LOCAL_TTS_URL,
            c.LOCAL_TTS_VOICE,
            c.LOCAL_TTS_PROMPT_WAV,
            c.LOCAL_TTS_PROMPT_TEXT,
          )
        : new DashScopeTTS(c.DASHSCOPE_WS_URL, c.DASHSCOPE_API_KEY, c.TTS_MODEL, c.TTS_VOICE),
  };
}
