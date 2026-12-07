import { describe, expect, it } from 'vitest';
import { PcmEdgeTrimmer, trimPcmEdges, trimPcmStream } from '../server/providers/pcm-edges';
const RATE = 24000;
const ms = (value: number) => Math.round((RATE * value) / 1000);
const pcmOf = (parts: Buffer[]) => Buffer.concat(parts);
const silent = (value: number) => Buffer.alloc(ms(value) * 2);
function tone(value: number, amp = 6000) {
  const out = Buffer.alloc(ms(value) * 2);
  for (let i = 0; i < out.length / 2; i++)
    out.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * 220 * i) / RATE)), i * 2);
  return out;
}
const samples = (pcm: Buffer) => pcm.length / 2;
describe('TTS 首尾静音裁剪', () => {
  it('段首留 30ms、段尾留 60ms，正文一个字节不丢', () => {
    const source = pcmOf([silent(250), tone(500), silent(300)]);
    const out = trimPcmEdges(source);
    // 250ms 之前全是静音，起音留白 30ms + 500ms 正文 + 60ms 收尾。
    expect(Math.abs(samples(out) - (ms(30) + ms(500) + ms(60)))).toBeLessThanOrEqual(ms(5) * 2);
  });
  it('句内停顿原样保留，只削句子首尾', () => {
    const source = pcmOf([silent(120), tone(200), silent(300), tone(200), silent(280)]);
    const out = trimPcmEdges(source);
    // 300ms 的句内停顿不动：正文 400ms + 30ms 起音 + 60ms 收尾 + 300ms 停顿。
    expect(Math.abs(samples(out) - (ms(400) + ms(300) + ms(90)))).toBeLessThanOrEqual(ms(10) * 2);
  });
  it('按块流式送入与整段一次送入结果完全一致', () => {
    const source = pcmOf([silent(237), tone(311), silent(97), tone(263), silent(401)]);
    const once = trimPcmEdges(source);
    const chunks: Buffer[] = [];
    for (let i = 0; i < source.length; i += 997) chunks.push(source.subarray(i, i + 997));
    const trimmer = new PcmEdgeTrimmer();
    const streamed = Buffer.concat([...chunks.flatMap((chunk) => trimmer.push(chunk)), ...trimmer.end()]);
    expect(streamed.equals(once)).toBe(true);
  });
  it('整段没有有声样本时原样返回，不会让服务端以为合成失败', () => {
    const source = silent(400);
    expect(trimPcmEdges(source).equals(source)).toBe(true);
  });
  it('起音和收尾都做了淡入淡出，接缝没有突跳', () => {
    const source = pcmOf([silent(200), tone(300), silent(240)]);
    const out = trimPcmEdges(source);
    expect(Math.abs(out.readInt16LE(0))).toBeLessThan(200);
    expect(Math.abs(out.readInt16LE(out.length - 2))).toBeLessThan(200);
    let worst = 0;
    for (let i = 2; i < out.length; i += 2)
      worst = Math.max(worst, Math.abs(out.readInt16LE(i) - out.readInt16LE(i - 2)));
    // 220Hz 正弦在 24kHz 下相邻样本差约 2×6000×sin(π×220/24000)≈345，接缝不应超过它太多。
    expect(worst).toBeLessThan(1200);
  });
  it('流式接口逐块吐出裁剪后的数据', async () => {
    async function* source() {
      yield pcmOf([silent(150), tone(250)]);
      yield silent(260);
    }
    const out: Buffer[] = [];
    for await (const chunk of trimPcmStream(source())) out.push(chunk);
    expect(Math.abs(samples(Buffer.concat(out)) - (ms(250) + ms(90)))).toBeLessThanOrEqual(ms(10) * 2);
  });
});
