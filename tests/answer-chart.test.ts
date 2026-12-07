import { describe, expect, it } from 'vitest';
import { AnswerChartStream } from '../server/answer-chart';
import { readFileSync } from 'node:fs';

const chart = { type: 'bar', title: '两组对比', categories: ['甲', '乙'],
  series: [{ name: '数量', values: [3, 5] }] };
const block = (text: string) => '```echarts\n' + text + '\n```';
describe('图表解析诊断', () => {
  it.each([6, 12, 32])('简化格式和原生 ECharts 都保留 %i 条完整折线', (count) => {
    const raw = readFileSync(new URL('./fixtures/chart-power-six-lines.json', import.meta.url), 'utf8');
    const expected = JSON.parse(raw);
    if (count > expected.series.length) {
      expected.series = Array.from({ length: count }, (_, index) => ({
        name: `测试电厂${index + 1}`,
        values: [index + 0.5, index + 1, index + 2],
      }));
    }
    const native = {
      title: { text: expected.title },
      xAxis: { data: expected.categories },
      series: expected.series.map(({ name, values }: { name: string; values: number[] }) =>
        ({ name, type: 'line', data: values })),
    };
    for (const [input, unit] of [[JSON.stringify(expected), expected.unit], [JSON.stringify(native), undefined]]) {
      const stream = new AnswerChartStream();
      stream.write(block(input));
      expect({ ...stream.chart, unit }).toEqual({ ...expected, unit });
      expect(stream.chart?.unit).toBe(unit);
      expect(stream.issues).toEqual([]);
    }
  });
  it('现场原始数据三处 color 缺引号仍可显示，6 个电厂、3 年共 18 个数值不变', () => {
    const raw = readFileSync(new URL('./fixtures/chart-missing-color-quote.txt', import.meta.url), 'utf8');
    const expected = JSON.parse(readFileSync(new URL('./fixtures/chart-power-expected.json', import.meta.url), 'utf8'));
    expect(() => JSON.parse(raw)).toThrow();
    const stream = new AnswerChartStream();
    const input = '结论。\n' + block(raw);
    let prose = '';
    for (let i = 0; i < input.length; i += 17) prose += stream.write(input.slice(i, i + 17));
    expect(prose).toBe('结论。\n');
    expect(stream.chart).toEqual(expected);
    expect(stream.issues).toEqual([]);
  });
  it('不修复字符串中的 color 字样，也不猜测有问题的数值或其他键', () => {
    const title = '示例："color:"#5470C6"';
    const good = new AnswerChartStream();
    good.write(block(JSON.stringify({ ...chart, title })));
    expect(good.chart?.title).toBe(title);
    const mixed = new AnswerChartStream();
    mixed.write(block(JSON.stringify({ ...chart, title, color: '#fff' }).replace('"color":', '"color:')));
    expect(mixed.chart?.title).toBe(title);
    expect(mixed.chart?.series).toEqual(chart.series);
    for (const raw of [
      '{"type":"bar","values:[1,2]}',
      '{"type":"bar","color:"#5470C6","values":[1,,2]}',
      '{"type":"bar","color:"red"}',
      '{"type":"bar","color:"#5470C6"',
    ]) {
      const stream = new AnswerChartStream();
      stream.write(block(raw));
      expect(stream.chart).toBeUndefined();
      expect(stream.issues[0].code).toBe('invalid_json');
    }
  });
  it('修复颜色键后仍校验数据结构', () => {
    const stream = new AnswerChartStream();
    stream.write(block(JSON.stringify({ ...chart, categories: ['甲'], color: '#fff' }).replace('"color":', '"color:')));
    expect(stream.chart).toBeUndefined();
    expect(stream.issues[0].code).toBe('invalid_schema');
  });
  it('兼容简化数据中的 color、legend、tooltip，过滤附加字段并保留原始数值', () => {
    const stream = new AnswerChartStream();
    stream.write(block(JSON.stringify({ ...chart, legend: { show: true }, tooltip: { trigger: 'axis' },
      series: [{ ...chart.series[0], color: '#f00', itemStyle: { borderRadius: 4 } }] })));
    expect(stream.chart).toEqual(chart);
    expect(stream.issues).toEqual([]);
  });
  it('原生 ECharts 附加样式同样可解析', () => {
    const stream = new AnswerChartStream();
    stream.write(block(JSON.stringify({ title: { text: chart.title }, legend: {}, tooltip: {},
      xAxis: { data: chart.categories }, series: [{ type: 'bar', name: '数量',
        data: [3, 5], color: '#f00' }] })));
    expect(stream.chart).toEqual(chart);
    expect(stream.issues).toEqual([]);
  });
  it('容忍样式字段仍拒绝错误数据、长度不匹配及超出规模', () => {
    for (const series of [
      [{ name: '数量', values: ['3', 5], color: '#f00' }],
      [{ name: '数量', values: [3], color: '#f00' }],
      [{ name: '数量', values: Array(25).fill(3), color: '#f00' }],
    ]) {
      const stream = new AnswerChartStream();
      stream.write(block(JSON.stringify({ ...chart, legend: {}, tooltip: {}, series })));
      expect(stream.chart).toBeUndefined();
      expect(stream.issues[0].code).toBe('invalid_schema');
    }
  });
  it('分包闭合后立即得到图表，正文与图表数据分离', () => {
    const stream = new AnswerChartStream();
    expect(stream.write('结论。\n```ech')).toBe('结论。\n');
    expect(stream.write('arts\n' + JSON.stringify(chart) + '\n``')).toBe('');
    expect(stream.chart).toBeUndefined();
    expect(stream.write('`')).toBe('');
    expect(stream.chart).toEqual(chart);
    expect(stream.issues).toEqual([]);
  });
  it('区分 JSON 错误、字段错误、超长和不完整代码块', () => {
    for (const [text, code] of [
      [block('{'), 'invalid_json'],
      [block(JSON.stringify({ ...chart, categories: ['甲'] })), 'invalid_schema'],
      [block(' '.repeat(16001)), 'too_large'],
      ['```echarts\n' + JSON.stringify(chart), 'incomplete'],
    ]) {
      const stream = new AnswerChartStream();
      stream.write(text); stream.finish();
      expect(stream.chart).toBeUndefined();
      expect(stream.issues).toEqual([expect.objectContaining({ code, reason: expect.any(String) })]);
    }
  });
  it('错误块之后有效块仍能解析，诊断不包含原始数据', () => {
    const stream = new AnswerChartStream();
    stream.write(block('{private-business-data') + block(JSON.stringify(chart)));
    expect(stream.chart).toEqual(chart);
    expect(JSON.stringify(stream.issues)).not.toContain('private-business-data');
  });
});
