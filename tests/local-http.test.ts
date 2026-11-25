import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ParaformerHTTP } from '../server/providers/paraformer-http';
import { CosyVoiceLocal } from '../server/providers/local';

afterEach(() => vi.unstubAllGlobals());
describe('现场 HTTP 语音接口', () => {
  it('预览从开头开始只发布相邻两次识别共同确认的文字', async () => {
    const request = vi.fn(async () => Response.json({
      text: ['介绍', '介绍人力滋', '介绍人力资源', '介绍人力资源。'][request.mock.calls.length - 1],
    }));
    vi.stubGlobal('fetch', request);
    const render = vi.fn();
    const final = vi.fn();
    const stream = await new ParaformerHTTP('http://asr.test/transcribe', true)
      .open(final, vi.fn(), new AbortController().signal);
    try {
      for (let step = 1; step <= 3; step++) {
        stream.write(Buffer.alloc(9600));
        stream.preview?.(render);
        await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(step));
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(render.mock.calls.map(([text]) => text)).toEqual(['介绍', '介绍人力']);
      expect(final).not.toHaveBeenCalled();
      stream.finish();
      await vi.waitFor(() => expect(final).toHaveBeenCalledWith({ text: '介绍人力资源。', final: true }));
    } finally {
      stream.close();
    }
  });
  it('每次提交冻结语音片段编号，晚到的 HTTP 结果保留原编号', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ text: '一段话' })),
    );
    const result = vi.fn();
    const stream = await new ParaformerHTTP('http://asr.test/transcribe').open(
      result,
      vi.fn(),
      new AbortController().signal,
    );
    stream.write(Buffer.alloc(3200));
    stream.finish('segment-A');
    stream.write(Buffer.alloc(3200));
    stream.finish('segment-B');
    await vi.waitFor(() => expect(stream.pending).toBe(false));
    expect(result.mock.calls.map(([r]) => r.utteranceId)).toEqual(['segment-A', 'segment-B']);
    stream.close();
  });
  it('按 VAD 分段上传真实 WAV，连续两段不重复、不丢字，提交后可取消', async () => {
    const bodies: FormData[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        bodies.push(init.body);
        return Response.json({ text: bodies.length === 1 ? '你好超宝' : '介绍陕投集团' });
      }),
    );
    const result = vi.fn(),
      error = vi.fn();
    const abort = new AbortController();
    const stream = await new ParaformerHTTP('http://asr.test/transcribe').open(
      result,
      error,
      abort.signal,
    );
    stream.write(Buffer.from([1, 0, 2, 0]));
    stream.finish();
    stream.write(Buffer.from([3, 0]));
    stream.finish();
    expect(stream.pending).toBe(true);
    await vi.waitFor(() => expect(stream.pending).toBe(false));
    expect(result.mock.calls.map(([r]) => r)).toEqual([
      { text: '你好超宝', final: true },
      { text: '介绍陕投集团', final: true },
    ]);
    const file = bodies[0].get('file') as File;
    const wav = Buffer.from(await file.arrayBuffer());
    expect(file.type).toBe('audio/wav');
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(16000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.subarray(44)).toEqual(Buffer.from([1, 0, 2, 0]));
    abort.abort();
    stream.write(Buffer.from([4, 0]));
    stream.finish();
    expect(bodies).toHaveLength(2);
    expect(error).not.toHaveBeenCalled();
  });
  it('关闭后丢弃晚到识别结果，HTTP 失败通过错误回调报告', async () => {
    let release!: (value: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((r) => {
            release = r;
          }),
      ),
    );
    const result = vi.fn(),
      error = vi.fn();
    const stream = await new ParaformerHTTP('http://asr.test/transcribe').open(
      result,
      error,
      new AbortController().signal,
    );
    stream.write(Buffer.alloc(3200));
    stream.finish();
    await vi.waitFor(() => expect(release).toBeDefined());
    stream.close();
    release(Response.json({ text: '旧轮次不应出现' }));
    await vi.waitFor(() => expect(stream.pending).toBe(false));
    expect(result).not.toHaveBeenCalled();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 503 })),
    );
    const failed = await new ParaformerHTTP('http://asr.test/transcribe').open(
      result,
      error,
      new AbortController().signal,
    );
    failed.write(Buffer.alloc(3200));
    failed.finish();
    await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
    expect(error.mock.calls[0][0].message).toContain('HTTP 503');
  });
  it('预置音色不读取参考文件，zero_shot 上传配置的参考音频和原文', async () => {
    const forms: FormData[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        forms.push(init.body);
        return new Response(new Uint8Array([1, 0, 2, 0]));
      }),
    );
    const collect = async (provider: CosyVoiceLocal) => {
      const chunks: Buffer[] = [];
      for await (const chunk of provider.synth('你好', new AbortController().signal))
        chunks.push(chunk);
      return Buffer.concat(chunks);
    };
    expect(await collect(new CosyVoiceLocal('http://tts.test/inference_sft', '中文女'))).toEqual(
      Buffer.from([1, 0, 2, 0]),
    );
    expect(forms[0].get('spk_id')).toBe('中文女');
    expect(forms[0].has('prompt_wav')).toBe(false);
    await expect(
      collect(new CosyVoiceLocal('http://tts.test/inference_zero_shot', '')),
    ).rejects.toThrow('需要 LOCAL_TTS_PROMPT_WAV');
    const dir = await mkdtemp(join(tmpdir(), 'voiceagent-tts-'));
    try {
      const path = join(dir, 'reference.wav');
      await writeFile(path, Buffer.from('reference-audio'));
      await collect(
        new CosyVoiceLocal(
          'http://tts.test/inference_zero_shot',
          '',
          path,
          'You are a helpful assistant.<|endofprompt|>参考原文',
        ),
      );
      expect(forms[1].has('spk_id')).toBe(false);
      expect(forms[1].get('tts_text')).toBe('你好');
      expect(forms[1].get('prompt_text')).toContain('<|endofprompt|>参考原文');
      expect(await (forms[1].get('prompt_wav') as File).text()).toBe('reference-audio');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
