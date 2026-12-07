import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';
const require = createRequire(import.meta.url);
const petRoot = fileURLToPath(new URL('../', import.meta.url));
const data = await mkdtemp(join(tmpdir(), 'pet-silent-'));
await writeFile(join(data, 'settings.json'), JSON.stringify({ alwaysOnTop: false }));
let app;
try {
  const env = { ...process.env, SHANTOU_PET_DATA_DIR: data };
  // 本机调试环境可能预设 ELECTRON_RUN_AS_NODE=1，会让 Electron 以 Node 方式启动。
  delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({ executablePath: require('electron'), args: [petRoot, '--no-sandbox'], env, timeout: 25000 });
  const page = await app.firstWindow();
  await page.waitForURL('**/pet/index.html');
  await page.locator('#robot > svg').waitFor({ timeout: 20000 });
  await page.locator('.chat-dialogue').waitFor({ state: 'attached' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const panel = page.locator('.chat-dialogue');
  const send = (event) => page.evaluate((detail) => dispatchEvent(new CustomEvent('avatar-dialogue', { detail })), event);
  const tick = (ms = 80) => page.waitForTimeout(ms);
  const pref = () => page.evaluate(() => localStorage.getItem('chaobao.captions'));
  async function ask(text, turnId) {
    await send({ type: 'state', state: 'LISTENING' });
    await send({ type: 'transcript', text, final: true });
    await send({ type: 'state', state: 'THINKING' });
    await send({ type: 'delta', turnId, text: '好的。' });
    await send({ type: 'state', state: 'SPEAKING' });
    await send({ type: 'done', turnId, text: '好的。' });
    await send({ type: 'state', state: 'IDLE' });
    await tick(30);
  }
  await ask('播放主题宣传片。', 't1');
  assert.equal(await panel.isVisible(), true, '回答后对话面板应可见');
  const prefBefore = await pref();
  await send({ type: 'silent-switch', active: true, point: 'PLAY_VIDEO' });
  await tick(30);
  assert.equal(await panel.isVisible(), false, '静默切屏应立即隐藏对话面板');
  assert.equal(await pref(), prefBefore, '静默切屏不得改写字幕偏好');
  for (const event of [
    { type: 'delta', turnId: 'late-silent', text: '静默期迟到的文字' },
    { type: 'done', turnId: 't1', text: '旧回答又到了' },
    { type: 'state', state: 'THINKING' },
    { type: 'transcript', text: '视频声音', final: true },
    { type: 'error', message: '迟到错误' },
  ]) await send(event);
  await tick(30);
  assert.equal(await panel.isVisible(), false, '静默期的迟到消息不得打开面板');
  assert.equal(await panel.locator('.chat-message').count(), 0, '静默应清空旧行');
  await send({ type: 'silent-switch', active: false, point: 'PLAY_VIDEO' });
  await tick(30);
  assert.equal(await panel.isVisible(), false, '恢复收音后不得把旧回答盖回视频');
  await send({ type: 'done', turnId: 'late-release', text: '解除后迟到' });
  await send({ type: 'captions', enabled: true });
  assert.equal(await panel.isVisible(), false, '解除后旧结果和字幕开关不得复活面板');
  await page.screenshot({ path: join(data, 'silent.png') });
  await ask('继续介绍一下展位。', 't2');
  assert.equal(await panel.isVisible(), true, '下一次真实提问应重新显示对话面板');
  assert.match(await panel.textContent(), /继续介绍一下展位/, '新对话应包含新问题');
  assert.doesNotMatch(await panel.textContent(), /播放主题宣传片|旧回答|视频声音|解除后迟到/);
  await send({ type: 'state', state: 'LISTENING' });
  assert.match(await panel.textContent(), /继续介绍一下展位/, '普通续问聆听保留当前会话');
  await send({ type: 'transcript', text: '第二个问题', final: false });
  await send({ type: 'transcript', text: '第二个问题完整文字', final: true });
  await send({ type: 'state', state: 'THINKING' });
  await send({ type: 'done', turnId: 't3', text: '第二个答案' });
  assert.equal(await panel.locator('.chat-message-user').count(), 2);
  assert.equal(await panel.locator('.chat-message-assistant').count(), 2);
  assert.match(await panel.textContent(), /继续介绍一下展位/);
  await send({ type: 'transcript', text: '第三个问题', final: true });
  assert.match(await panel.textContent(), /第二个问题完整文字/);
  assert.match(await panel.textContent(), /第二个答案/);
  await send({ type: 'state', state: 'THINKING' });
  await send({ type: 'done', turnId: 't3', text: '第二个答案迟到' });
  assert.doesNotMatch(await panel.textContent(), /第二个答案迟到/);
  await send({ type: 'done', turnId: 't4', text: '第三个答案' });
  await send({ type: 'ack', text: '我在请说' });
  assert.equal(await panel.locator('.chat-message').count(), 0, '重新唤醒清空之前记录');
  await send({ type: 'done', turnId: 't4', text: '上一轮迟到回答' });
  assert.equal(await panel.locator('.chat-message').count(), 0, '重新唤醒后旧回答不能复活');
  await ask('重新唤醒后的新问题', 't5');
  assert.equal(await panel.locator('.chat-message-user').count(), 1);
  assert.doesNotMatch(await panel.textContent(), /第二个问题|第二个答案|第三个问题/);
  // 字幕偏好为关闭时，静默与恢复都不能改变状态。
  await page.evaluate(() => localStorage.setItem('chaobao.captions', '0'));
  await page.reload(); await page.locator('.chat-dialogue').waitFor({ state: 'attached' });
  await send({ type: 'silent-switch', active: true, point: 'OPEN_DOCUMENT' });
  await tick(30);
  assert.equal(await pref(), '0', '关闭字幕时静默切屏不得改写偏好');
  await send({ type: 'silent-switch', active: false, point: 'OPEN_DOCUMENT' });
  await tick(30);
  assert.equal(await pref(), '0', '恢复后字幕偏好仍应为关闭');
  console.log('PASS silent switch hides dialogue, keeps caption preference, and reveals on next question');
} finally {
  await app?.close().catch(() => {});
  await rm(data, { recursive: true, force: true });
}
