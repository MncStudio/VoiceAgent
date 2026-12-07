import { expect, it } from 'vitest';
import { applyCorrection, correctionPrompt, correctTranscript } from '../server/asr-glossary';

const terms = ['主题宣传片', '十五五发展规划', '陕投集团'];

it('把同音错字改成词表里的词', () => {
  expect(applyCorrection('打开主题宣传骗', '打开主题宣传片', terms)).toBe('打开主题宣传片');
  expect(applyCorrection('介绍一下十五武发展规划', '介绍一下十五五发展规划', terms)).toBe(
    '介绍一下十五五发展规划',
  );
});

it('模型改到词表以外时保留原文', () => {
  expect(applyCorrection('打开主题宣传骗', '打开宣传片', terms)).toBe('打开主题宣传骗');
  expect(applyCorrection('介绍陕投集团', '介绍陕煤集团', terms)).toBe('介绍陕投集团');
});

it('拒绝凭空加词和整句改写', () => {
  expect(applyCorrection('打开宣传片', '打开主题宣传片', terms)).toBe('打开宣传片');
  expect(applyCorrection('我想看宣传片', '今天天气不错，我们先去看场电影吧', terms)).toBe('我想看宣传片');
  expect(applyCorrection('打开宣传片', '打开主题\n宣传片', terms)).toBe('打开宣传片');
});

it('同一词条内被拆成“删一字+插一字”的改动合并后仍能纠正', () => {
  const hot = [...terms, '陕西能源'];
  // 模型把“人能→能源”拆成「删 人」+「插 源」，合并后整段落在词条内才放行
  expect(applyCorrection('陕西人能是省属企业', '陕西能源是省属企业', hot)).toBe('陕西能源是省属企业');
  // 合并只对词条内生效：词条外的同类改动仍然拒绝
  expect(applyCorrection('今天天气怎么样', '今天天气咋么样', hot)).toBe('今天天气怎么样');
});

it('允许吞掉一两个语气词', () => {
  expect(applyCorrection('嗯嗯打开主题宣传片', '打开主题宣传片', terms)).toBe('打开主题宣传片');
});

it('超长句、含阿拉伯数字、词表为空都不纠错', async () => {
  let calls = 0;
  const stub = (async () => {
    calls++;
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  const base = { url: 'http://127.0.0.1:8000/v1', model: 'q', timeoutMs: 400, terms, maxChars: 4 };
  expect(await correctTranscript('打开主题宣传骗', base, stub)).toBe('打开主题宣传骗');
  expect(await correctTranscript('打开3号展厅', { ...base, maxChars: 40 }, stub)).toBe('打开3号展厅');
  expect(await correctTranscript('打开主题宣传骗', { ...base, maxChars: 40, terms: [] }, stub)).toBe(
    '打开主题宣传骗',
  );
  expect(calls).toBe(0);
});

it('按 OpenAI 协议请求，并通过护栏采用模型结果', async () => {
  let request: { url: string; body: any; headers: any } | undefined;
  const stub = (async (url: string, init: any) => {
    request = { url, body: JSON.parse(init.body), headers: init.headers };
    return new Response(JSON.stringify({ choices: [{ message: { content: '打开主题宣传片' } }] }), {
      status: 200,
    });
  }) as unknown as typeof fetch;
  const text = await correctTranscript(
    '打开主题宣传骗',
    { url: 'http://127.0.0.1:8000/v1/', model: 'qwen', apiKey: 'k', timeoutMs: 400, terms, maxChars: 40 },
    stub,
  );
  expect(text).toBe('打开主题宣传片');
  expect(request?.url).toBe('http://127.0.0.1:8000/v1/chat/completions');
  expect(request?.headers.authorization).toBe('Bearer k');
  expect(request?.body.model).toBe('qwen');
  expect(request?.body.temperature).toBe(0);
  expect(request?.body.messages[0].content).toBe(correctionPrompt(terms));
  expect(request?.body.messages[1].content).toBe('打开主题宣传骗');
});

it('请求失败或超时都退回原文', async () => {
  const failing = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch;
  expect(
    await correctTranscript(
      '打开主题宣传骗',
      { url: 'http://127.0.0.1:8000/v1', model: 'q', timeoutMs: 400, terms, maxChars: 40 },
      failing,
    ),
  ).toBe('打开主题宣传骗');

  const hanging = ((_url: string, init: any) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    })) as unknown as typeof fetch;
  expect(
    await correctTranscript(
      '打开主题宣传骗',
      { url: 'http://127.0.0.1:8000/v1', model: 'q', timeoutMs: 50, terms, maxChars: 40 },
      hanging,
    ),
  ).toBe('打开主题宣传骗');
});
