import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const origin = process.env.CHART_TEST_URL || 'http://127.0.0.1:30122';
const response = await fetch(origin + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ external: true, answerCharts: true }) });
assert.equal(response.status, 200);
const { id } = await response.json();
let ws;
const rows = [];
const wait = async predicate => {
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    const found = rows.find(predicate);
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('图表协议验证超时：' + JSON.stringify(rows.map(e => e.type)));
};
try {
  ws = new WebSocket(origin.replace('http', 'ws') + '/control?session=' + id);
  ws.onmessage = ({ data }) => rows.push(JSON.parse(data));
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const send = e => ws.send(JSON.stringify(e));
  send({ type: 'text', text: '请显示测试图表' });
  const question = await wait(e => e.type === 'question');
  const chart = process.env.CHART_EXPECTED_FILE
    ? JSON.parse(await readFile(process.env.CHART_EXPECTED_FILE, 'utf8'))
    : { type: 'bar', title: '协议验证', categories: ['甲', '乙'], series: [{ name: '数量', values: [3, 5] }] };
  const styledChart = { ...chart, legend: { show: true }, tooltip: { trigger: 'axis' },
    series: [{ ...chart.series[0], color: '#f00' }] };
  const raw = process.env.CHART_RAW_FILE ? await readFile(process.env.CHART_RAW_FILE, 'utf8') : JSON.stringify(styledChart);
  send({ type: 'host-answer', turnId: question.turnId, text: '测试结论。\n```echarts\n' + raw + '\n```', done: false });
  assert.deepEqual((await wait(e => e.type === 'chart')).chart, chart);
  assert.equal(rows.some(e => e.type === 'done'), false);
  send({ type: 'host-answer', turnId: question.turnId, text: '', done: true });
  assert.deepEqual((await wait(e => e.type === 'done')).chart, chart);
  assert.equal(rows.some(e => e.type === 'chart-error'), false);
  console.log('实际 HTTP/WebSocket 验证通过：输入图表正确解析，分类、系列和数值保持不变，提前发送 chart，done 保留兼容数据。');
} finally {
  ws?.close();
  await fetch(origin + '/api/sessions/' + id, { method: 'DELETE' });
}
