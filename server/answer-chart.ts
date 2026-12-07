import { z } from 'zod';
import type { AnswerChart } from '../shared/protocol.js';

const openFence = '```echarts';
const closeFence = '```';
const maxChartLength = 16000;
const values = z.array(z.number().finite()).min(1).max(24);
// 附加的 ECharts 样式字段不参与数据校验，也不透传执行；保留统一的客户端样式。
const chartSchema = z.object({
  type: z.enum(['bar', 'line', 'pie']),
  title: z.string().trim().min(1).max(100),
  unit: z.string().trim().max(16).optional(),
  categories: z.array(z.string().trim().min(1).max(40)).min(1).max(24),
  series: z.array(z.object({ name: z.string().trim().min(1).max(40), values })).min(1),
}).refine(({ type, categories, series }) =>
  series.every(item => item.values.length === categories.length) &&
  (type !== 'pie' || (series.length === 1 && series[0].values.every(value => value >= 0) &&
    series[0].values.some(value => value > 0))),
);

const chartType = z.enum(['bar', 'line', 'pie']);
const nativeChartSchema = z.object({
  title: z.union([z.string(), z.object({ text: z.string() })]),
  xAxis: z.object({ data: z.array(z.string()).max(24) }).optional(),
  series: z.array(z.object({
    name: z.string().optional(),
    type: chartType,
    data: z.union([values, z.array(z.object({ name: z.string(), value: z.number().finite() })).min(1).max(24)]),
  })).min(1),
}).refine(({ series }) => series.every(item => item.type === series[0].type))
.transform(({ title, xAxis, series }) => ({
  title: typeof title === 'string' ? title : title.text,
  type: series[0].type,
  categories: xAxis?.data ?? series[0].data.map(item => (typeof item === 'number' ? '' : item.name)),
  series: series.map(item => ({
    name: item.name || '数值',
    values: item.data.map(value => typeof value === 'number' ? value : value.value),
  })),
})).pipe(chartSchema);

const parsers = z.union([chartSchema, nativeChartSchema]);

/** 只修复已知的样式字段笔误，不猜测正文、分类或业务数值。 */
function parseChartJson(text: string): unknown {
  try { return JSON.parse(text); } catch (originalError) {
    let result = '', quoted = false, escaped = false, previous = '', repairs = 0;
    for (let i = 0; i < text.length;) {
      const char = text[i];
      if (!quoted && char === '"' && (previous === '{' || previous === ',')) {
        // "color:"#5470C6" → "color":"#5470C6"，仅接受完整的十六进制颜色值。
        const match = /^"color\s*:\s*"(#[\da-fA-F]{8}|#[\da-fA-F]{6}|#[\da-fA-F]{4}|#[\da-fA-F]{3})"(?=\s*[,}])/u.exec(text.slice(i));
        if (match) {
          result += '"color":' + JSON.stringify(match[1]);
          i += match[0].length;
          previous = '"';
          repairs++;
          continue;
        }
      }
      result += char;
      i++;
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') { quoted = false; previous = '"'; }
      } else {
        if (char === '"') quoted = true;
        if (!/\s/u.test(char)) previous = char;
      }
    }
    if (!repairs) throw originalError;
    const value = JSON.parse(result); // 仍必须是完整 JSON，其他语法错误继续拒绝。
    console.info('[answer-chart] repaired missing color key quote', { count: repairs });
    return value;
  }
}
export const CHART_PROMPT = '若用户明确要求图表，使用用户已给出的数值或工具已返回的可靠数值。先写一句可朗读的结论，再单独输出图表数据块。以下只演示格式，实际数值和标签必须来自当前问题或工具结果：\n' +
  openFence + '\n{"type":"bar","title":"两组对比","unit":"项","categories":["甲组","乙组"],"series":[{"name":"数量","values":[3,5]}]}\n' + closeFence +
  '\n折线图使用 line，饼图使用 pie。每组 values 与 categories 等长，饼图只有一组、数值非负。没有可靠数值时说明缺口，省略图表。' +
  '\n图表数据块必须是严格 JSON，每个字段名都用完整双引号包围。仅输出上述数据字段，不添加 color、legend、tooltip、label 等样式字段，样式由数字人客户端统一处理。';

export class AnswerChartStream {
  chart?: AnswerChart;
  readonly issues: { code: string; reason: string }[] = [];
  private issue(code: string, reason: string) {
    if (this.issues.length < 8) this.issues.push({ code, reason });
  }
  private carry = '';
  private chartText?: string;
  private overflow = false;

  write(delta: string) {
    let text = this.carry + delta;
    let prose = '';
    this.carry = '';
    while (text) {
      const inChart = this.chartText !== undefined;
      const fence = inChart ? closeFence : openFence;
      const at = text.indexOf(fence);
      if (at < 0) {
        let suffix = Math.min(text.length, fence.length - 1);
        while (suffix && !text.endsWith(fence.slice(0, suffix))) suffix--;
        this.carry = suffix ? text.slice(-suffix) : '';
        const content = text.slice(0, text.length - suffix);
        if (inChart) this.appendChart(content);
        else prose += content;
        break;
      }
      const content = text.slice(0, at);
      text = text.slice(at + fence.length);
      if (inChart) {
        this.appendChart(content);
        if (!this.chart && !this.overflow) {
          try {
            const parsed = parsers.safeParse(parseChartJson(this.chartText!));
            if (parsed.success) this.chart = parsed.data;
            else this.issue('invalid_schema', '图表字段不符合要求：' + parsed.error.issues.slice(0, 3)
              .map(issue => `${issue.path.join('.') || '图表'}：${issue.message}`).join('；').slice(0, 300));
          } catch {
            this.issue('invalid_json', '图表数据不是有效 JSON，请检查引号、逗号和括号。');
          }
        }
        this.chartText = undefined;
      } else {
        prose += content;
        this.chartText = '';
        this.overflow = false;
      }
    }
    return prose;
  }

  finish() {
    if (this.chartText !== undefined && !this.overflow)
      this.issue('incomplete', '图表代码块未完整结束，未收到结束标记。');
    return this.chartText === undefined ? this.carry : '';
  }

  private appendChart(text: string) {
    if (this.overflow) return;
    if (this.chartText!.length + text.length > maxChartLength) {
      this.issue('too_large', '图表数据超过 16000 字符限制。');
      this.chartText = '';
      this.overflow = true;
    } else this.chartText += text;
  }
}
