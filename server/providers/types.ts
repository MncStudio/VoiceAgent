import type { Message, ToolProgress } from '../../shared/protocol.js';
export type Transcript = { text: string; final: boolean; utteranceId?: string };
export interface ASRStream {
  /** 文件识别接口：在端侧 VAD 停顿时 finish 一段，流本身仍可继续收音。 */
  batch?: boolean;
  /** 文件请求尚在处理中，不能把网络等待当成“没有识别到语音”。 */
  readonly pending?: boolean;
  write(pcm: Buffer): void;
  /** 文件识别的临时字幕，不能用作提问或控制指令。 */
  preview?(onText: (text: string) => void): void;
  finish(utteranceId?: string): void;
  close(): void;
}
/**
 * 结果约定：text 为“当前句”的累计文本（不是增量片段）；final=true 表示该句结束，
 * 下一条结果属于新句。各 Provider 负责把服务原生协议归一到这个约定。
 */
export interface ASRProvider {
  open(
    onResult: (value: Transcript) => void,
    onError: (error: Error) => void,
    signal: AbortSignal,
  ): Promise<ASRStream>;
  /** 提前建立网络连接，隐藏握手延迟；可选。 */
  warm?(): void;
  close?(): void;
}
export interface LLMProvider {
  chat(messages: Message[], signal: AbortSignal, onTool?: (event: ToolProgress) => void): AsyncIterable<string>;
}
export interface TTSProvider {
  synth(text: string, signal: AbortSignal): AsyncIterable<Buffer>;
  warm?(): void;
  close?(): void;
}
export type Providers = { asr: ASRProvider; llm: LLMProvider; tts: TTSProvider; demo: boolean };
