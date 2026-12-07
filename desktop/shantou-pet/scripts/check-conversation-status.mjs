import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';
const require = createRequire(import.meta.url), root = fileURLToPath(new URL('../', import.meta.url));
const data = await mkdtemp(join(tmpdir(), 'pet-status-'));
await writeFile(join(data, 'settings.json'), JSON.stringify({ alwaysOnTop: false }));
let app;
try {
  const env = { ...process.env, SHANTOU_PET_DATA_DIR: data }; delete env.ELECTRON_RUN_AS_NODE;
  app = await electron.launch({ executablePath: require('electron'), args: [root], env });
  const page = await app.firstWindow(); await page.waitForURL('**/pet/index.html');
  await page.clock.install(); await page.clock.pauseAt(new Date('2036-01-01'));
  await page.evaluate(async () => {
    const { mountConversationStatus } = await import('/pet/conversation-status.js');
    const stage = document.createElement('div'); stage.id = 'test-status'; document.body.append(stage);
    window.statusFixture = mountConversationStatus(stage);
  });
  const update = e => page.evaluate(e => window.statusFixture.update(e), e);
  const label = () => page.locator('#test-status span').textContent();
  const event = { state: 'IDLE', interaction: 'followup', serverNow: 100000, followupUntil: 110000 };
  await update(event); assert.equal(await label(), '可直接提问');
  assert.equal(await page.locator('#test-status b').textContent(), '10s');
  await page.clock.fastForward(5000); await update(event);
  assert.equal(await page.locator('#test-status b').textContent(), '5s', '重绘不得重新计时');
  await update({ ...event, serverNow: 105000 });
  assert.equal(await label(), '可直接提问', '重连时使用服务端剩余时间');
  await page.clock.fastForward(5100); assert.equal(await label(), '请先唤醒');
  for (const [interaction, state, expected] of [
    ['paused', 'IDLE', '已暂停，请手动唤醒'], ['playback', 'LISTENING', '播报隔离中，请稍等'],
    ['listening', 'LISTENING', '正在听，请说'], ['thinking', 'THINKING', '思考中，请稍等'],
    ['speaking', 'SPEAKING', '正在回答'], ['wake-required', 'IDLE', '请先唤醒'],
  ]) { await update({ state, interaction, serverNow: 200000, followupUntil: 0 }); assert.equal(await label(), expected); }
  await update({ state: 'ERROR', interaction: 'followup', serverNow: 100000, followupUntil: 110000 });
  assert.equal(await label(), '连接异常，请检查');
  console.log('PASS explicit states, reconnect countdown, clock skew, repaint, expiry and offline precedence');
} finally { await app?.close(); await rm(data, { recursive: true, force: true }); }
