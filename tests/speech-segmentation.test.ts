import { describe, expect, it } from 'vitest';
import { nextSegment, nextSpeechSegment } from '../server/audio';

describe('完整句优先的 TTS 分段', () => {
  it('保留短首分句上下文，普通模式仍可提前出声', () => {
    const text = '陕西能源坚持高质量发展，持续推进绿色转型。';
    expect(nextSegment(text, true)).toBe('陕西能源坚持高质量发展，');
    expect(nextSegment(text, true, true)).toBe(text);
    expect(nextSegment('陕西能源坚持高质量发展，持续推进', true, true)).toBeUndefined();
  });
  it('没有句号的超长文本仍有长度上限，末尾残句仍完整朗读', () => {
    const text = '绿色发展'.repeat(20);
    expect(nextSegment(text, true, true)).toHaveLength(60);
    expect(nextSegment(`${text}。`, true, true)).toHaveLength(60);
    expect(nextSpeechSegment('接下来为您介绍', true, true, true))
      .toEqual({ text: '接下来为您介绍', sourceLength: 7 });
  });
  it('完整句模式保持引用过滤和原始字幕偏移，增量引用不截断', () => {
    const citation = '<cite id="a">来源一</cite>';
    const source = `陕西能源坚持高质量发展，${citation}持续推进绿色转型。下一句`;
    expect(nextSpeechSegment(source, true, false, true)).toEqual({
      text: '陕西能源坚持高质量发展，持续推进绿色转型。',
      sourceLength: source.length - 3,
    });
    expect(nextSpeechSegment('陕西能源坚持高质量发展，<cite id="', true, false, true))
      .toBeUndefined();
  });
  it('朗读过滤格式符号，保留括号内文字、自然停顿和原文长度', () => {
    const text = '「陕 投」（集团）:『有 3.25%』，计划 12:30 开始。';
    expect(nextSpeechSegment(text, true, false, true)).toEqual({
      text: '陕投集团有3.25%，计划12，30开始。',
      sourceLength: text.length,
    });
    const symbols = '\t（ ） : 「」 【】';
    expect(nextSpeechSegment(symbols, false, true)).toEqual({ text: '', sourceLength: symbols.length });
    expect(nextSpeechSegment('预计开始时间12:', true)).toBeUndefined();
  });
});
