import { expect, it } from 'vitest';
import { compileVoicePointRules } from '../server/voice-point-rules';

it('按完整识别文本匹配树中的关键词，每个点位只返回一次', () => {
  const match = compileVoicePointRules([
    {
      title: '展厅',
      children: [
        { title: '人力资源', keywords: ['人才培养', 'HR'], point: 101 },
        { title: '培训', keywords: ['人才'], point: 101 },
        { title: '发展历程', keywords: ['发展历程'], point: 102 },
      ],
    },
  ]);

  expect(match('请介绍人才、培养和发展历程。').map((rule) => rule.point)).toEqual([101, 102]);
  expect(match('介绍ＨＲ').map((rule) => rule.point)).toEqual([101]);
  expect(match('你好')).toEqual([]);
});

it('拒绝空关键词和无效点位', () => {
  expect(() => compileVoicePointRules([{ title: '章节', keywords: ['， '], point: 1 }])).toThrow();
  expect(() => compileVoicePointRules([{ title: '章节', keywords: ['概况'], point: 0 }])).toThrow();
});

it('按展位隔离同名关键词，并保留原始报文大小写', () => {
  const match = compileVoicePointRules([
    {
      title: '序章',
      target: { host: '192.168.112.2', port: 9999 },
      children: [{ title: '企业文化', keywords: ['企业文化'], point: 'qywh' }],
    },
    {
      title: '党建领航',
      target: { host: '192.168.112.12', port: 9999 },
      children: [{ title: '企业文化', keywords: ['企业文化'], point: 'CULTURE' }],
    },
  ]);
  expect(match('介绍企业文化', '192.168.112.2').map((rule) => rule.point)).toEqual(['qywh']);
  expect(match('介绍企业文化', '192.168.112.12').map((rule) => rule.point)).toEqual(['CULTURE']);
  expect(match('介绍企业文化')).toEqual([]);
});

it('介绍式提问匹配切屏，否定或同句多目标时不发包', async () => {
  const { createVoicePointTrigger } = await import('../server/voice-point-rules');
  const trigger = createVoicePointTrigger(
    [
      { title: '企业文化', keywords: ['企业文化'], point: 'CULTURE' },
      { title: '党建工作', keywords: ['党建工作'], point: 'PARTY_WORK' },
    ],
    { host: '127.0.0.1', port: 9876, payload: '{point}' },
  );
  for (const [text, expected] of [
    ['不要打开企业文化', 'negated'],
    ['介绍一下企业文化，再打开党建工作', 'ambiguous'],
    ['你好', 'no-match'],
  ]) {
    const statuses: string[] = [];
    trigger(text, undefined, ({ status }) => statuses.push(status));
    expect(statuses).toEqual([expected]);
  }
  const status = await new Promise<string>((resolve) => {
    trigger('介绍一下企业文化', undefined, (result) => {
      if (result.status !== 'sending') resolve(result.status);
    });
  });
  expect(status).toBe('sent');
});

it('整句没有精确命中时按编辑距离容错切屏', () => {
  const rules = [
    { title: '主题宣传片', keywords: ['主题宣传片'], point: 'PLAY_VIDEO' },
    { title: '发展规划', keywords: ['十五五发展规划'], point: 'OPEN_DOCUMENT' },
  ];
  const fuzzy = compileVoicePointRules(rules, { fuzzy: true });
  const exact = compileVoicePointRules(rules);
  expect(fuzzy('打开主题宣传骗').map((rule) => rule.point)).toEqual(['PLAY_VIDEO']);
  expect(fuzzy('看一下十五五发展规化').map((rule) => rule.point)).toEqual(['OPEN_DOCUMENT']);
  expect(exact('打开主题宣传骗')).toEqual([]);
  expect(fuzzy('你好')).toEqual([]);
});

it('有精确命中时不做容错，避免把唯一指令变成多条', () => {
  const match = compileVoicePointRules(
    [
      { title: '企业文化', keywords: ['企业文化'], point: 'CULTURE' },
      { title: '党建工作', keywords: ['党建工作'], point: 'PARTY_WORK' },
    ],
    { fuzzy: true },
  );
  // 后半句“党建工做”是近音误识别，但整句已有精确命中，不应再触发第二条指令。
  expect(match('介绍一下企业文化，再说说党建工做').map((rule) => rule.point)).toEqual(['CULTURE']);
});

it('两个字的词不参与容错', () => {
  const match = compileVoicePointRules([{ title: '返回首页', keywords: ['返回'], point: 'BACK' }], {
    fuzzy: true,
  });
  expect(match('请再翻回首页')).toEqual([]);
});

it('收集整棵树的关键词供纠错词表使用', async () => {
  const { collectKeywords } = await import('../server/voice-point-rules');
  const keywords = collectKeywords([
    { title: '展厅', children: [{ title: 'a', keywords: ['主题宣传片', '宣传片'], point: 1 }] },
    { title: 'b', keywords: ['十五五发展规划'], point: 2 },
  ]);
  expect(keywords).toEqual(['主题宣传片', '宣传片', '十五五发展规划']);
});

