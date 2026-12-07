import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../', import.meta.url));
const desktop = root + 'desktop/shantou-pet/';
const files = new Map(['chat-dialogue.js', 'answer-content.js', 'tool-card.js', 'answer-chart.js', 'pet.css']
  .map(name => ['/desktop/' + name, desktop + 'app/' + name]));
files.set('/desktop/avatar.css', root + 'devtools/shantou/ai-avatar/avatar.css');
files.set('/desktop/vendor/echarts.js', desktop + 'node_modules/echarts/dist/echarts.esm.min.js');
const server = createServer(async (req, res) => {
  try {
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<link rel="stylesheet" href="/desktop/avatar.css"><link rel="stylesheet" href="/desktop/pet.css"><style>html{background:#102538!important}body{background:#102538}.stage{position:absolute;left:870px;top:100px;width:142px;height:180px}</style><div class="stage"></div><div><div id="speechCaption" hidden></div></div>');
    } else if (files.has(req.url)) {
      res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript');
      res.end(await readFile(files.get(req.url)));
    } else { res.writeHead(404); res.end(); }
  } catch { res.writeHead(500); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1060, height: 720 }, reducedMotion: 'reduce' });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.evaluate(async () => {
    document.documentElement.classList.add('desktop');
    const { mountChatDialogue } = await import('/desktop/chat-dialogue.js');
    window.conversation = mountChatDialogue(document.getElementById('speechCaption'));
    window.conversation.setVoice(true);
  });
  const send = event => page.evaluate(e => window.conversation.handle(e), event);
  const chart = { type: 'bar', title: '测试对照', categories: ['甲', '乙'], series: [{ name: '数量', values: [3, 5] }] };
  await send({ type: 'state', state: 'THINKING' });
  await send({ type: 'delta', turnId: 'early', text: '这是测试结论。' });
  await send({ type: 'chart', turnId: 'early', chart });
  await page.locator('.pet-dialogue-chart canvas').waitFor({ state: 'visible' });
  await page.locator('.chat-chart-toggle').click();
  await send({ type: 'done', turnId: 'early', text: '这是测试结论。', chart });
  assert.equal(await page.locator('.pet-dialogue-chart').isVisible(), false, 'done 不重新展开用户收起的图');
  await send({ type: 'interrupted', turnId: 'early', heardChars: 2 });
  await send({ type: 'ack', text: '我在请说' });
  await send({ type: 'chart', turnId: 'early', chart });
  assert.equal(await page.locator('.pet-dialogue-chart').count(), 0, '新唤醒后丢弃旧图');
  await send({ type: 'delta', turnId: 'bad', text: '正文正常。' });
  await send({ type: 'chart-error', turnId: 'bad', code: 'invalid_schema', reason: 'series 数量与分类不一致' });
  assert.equal(await page.locator('.chat-chart-error p').isVisible(), false);
  await page.locator('.chat-chart-error summary').click();
  assert.equal(await page.locator('.chat-chart-error p').isVisible(), true);
  await send({ type: 'chart', turnId: 'bad', chart });
  await page.locator('.pet-dialogue-chart canvas').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.chat-chart-error').count(), 0);
  // 实际跟读过的长回答，手动上翻后，done 必须退出跟读并滚到图表底部。
  await send({ type: 'ack', text: '我在请说' });
  const long = '这是长回答中的一段说明，读完后应看到下方图表。\n'.repeat(35);
  await send({ type: 'state', state: 'SPEAKING' });
  await send({ type: 'delta', turnId: 'long', text: long });
  await send({ type: 'chart', turnId: 'long', chart });
  await page.locator('.pet-dialogue-chart canvas').waitFor({ state: 'visible' });
  await send({ type: 'caption-position', position: { turnId: 'long', start: 0, end: 12 } });
  await page.evaluate(() => {
    const copy = document.querySelector('.pet-dialogue-copy');
    copy.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
    copy.scrollTop = 0;
  });
  await send({ type: 'done', turnId: 'long', text: long, chart });
  await send({ type: 'caption-position', position: { turnId: 'long', start: 0, end: 12 } });
  await page.waitForFunction(() => {
    const copy = document.querySelector('.pet-dialogue-copy');
    return copy.scrollHeight - copy.clientHeight - copy.scrollTop < 3;
  });
  const visible = await page.evaluate(() => {
    const copy = document.querySelector('.pet-dialogue-copy').getBoundingClientRect();
    const panel = document.querySelector('.pet-dialogue-chart').getBoundingClientRect();
    const body = document.body.getBoundingClientRect();
    return panel.top >= copy.top && panel.bottom <= copy.bottom && panel.bottom <= innerHeight && panel.right <= innerWidth && panel.bottom <= body.bottom && panel.right <= body.right;
  });
  assert.equal(visible, true, '长回答结束后图表完整处于可视区');
  // 检查真实 ECharts 柱图生成的文字，不仅检查配置。
  for (const [values, expected] of [
    [[0, -12.35], ['0', '-12.35']],
    [[0, -0.00001], ['0', '0']],
    [[718.123456, 566.1], ['718.123', '566.1']],
  ]) {
    const labels = await page.evaluate(async values => {
      const { init } = await import('/desktop/vendor/echarts.js');
      const { mountAnswerChart } = await import('/desktop/answer-chart.js');
      const element = document.querySelector('.pet-dialogue-chart');
      init(element).dispose();
      const graph = mountAnswerChart(element, { type: 'bar', title: '柱顶数值验证', categories: ['甲', '乙'],
        series: [{ name: '数量', values }] });
      const data = graph.getModel().getSeriesByIndex(0).getData();
      return values.map((_, index) => data.getItemGraphicEl(index).getTextContent().style.text);
    }, values);
    assert.deepEqual(labels, expected, '柱顶数值最多三位小数，不补尾零');
  }
  const precision = await page.evaluate(async () => {
    const { getInstanceByDom } = await import('/desktop/vendor/echarts.js');
    const { mountAnswerChart } = await import('/desktop/answer-chart.js');
    const element = document.querySelector('.pet-dialogue-chart');
    const values = [1.23456789, 2.46913578];
    const results = [];
    for (const type of ['bar', 'line', 'pie']) {
      getInstanceByDom(element)?.dispose();
      const graph = mountAnswerChart(element, { type, title: '精度验证', categories: ['甲', '乙'],
        series: [{ name: '数量', values }] });
      graph.dispatchAction({ type: 'showTip', seriesIndex: 0, dataIndex: 0 });
      graph.getZr().flush();
      const text = graph.getZr().storage.getDisplayList(true).map(item => item.style?.text).filter(Boolean);
      const axis = graph.getOption().yAxis?.[0].axisLabel.formatter;
      results.push({ type, tooltipText: text, axisLabel: axis?.(1.23456789),
        raw: graph.getOption().series[0].data.map(item => typeof item === 'object' ? item.value : item) });
    }
    return results;
  });
  for (const { type, tooltipText, axisLabel, raw } of precision) {
    assert.deepEqual(raw, [1.23456789, 2.46913578]);
    assert.ok(tooltipText.includes('1.235'), `${type} 悬浮提示应四舍五入到三位小数，实际 ${JSON.stringify(tooltipText)}`);
    assert.ok(!tooltipText.includes('1.23456789'), `${type} 不显示原始长小数`);
    if (type === 'pie') assert.ok(tooltipText.includes('甲 33.333%'));
    else assert.equal(axisLabel, '1.235');
  }
  await send({ type: 'ack', text: '我在请说' });
  const sixLines = JSON.parse(await readFile(new URL('../tests/fixtures/chart-power-six-lines.json', import.meta.url), 'utf8'));
  await send({ type: 'delta', turnId: 'six-lines', text: '六个电厂近三年发电量对比。' });
  await send({ type: 'chart', turnId: 'six-lines', chart: sixLines });
  await page.locator('.pet-dialogue-chart canvas').waitFor({ state: 'visible' });
  const rendered = await page.evaluate(async () => {
    const { getInstanceByDom } = await import('/desktop/vendor/echarts.js');
    const graph = getInstanceByDom(document.querySelector('.pet-dialogue-chart'));
    return graph.getOption().series.map(({ name, data }) => ({ name, values: data }));
  });
  assert.deepEqual(rendered, sixLines.series, '六条折线都保留名称和三年数值');
  await mkdir(root + '.runtime/chart-ready', { recursive: true });
  await page.screenshot({ path: root + '.runtime/chart-ready/ready.png' });
  console.log('图表浏览器验证通过。已检查提前显示、播完滚动、六条折线和三种图表的小数精度。');
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
