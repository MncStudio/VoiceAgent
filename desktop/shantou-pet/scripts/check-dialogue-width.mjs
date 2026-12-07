import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const require = createRequire(import.meta.url);
const directory = await mkdtemp(join(tmpdir(), 'pet-width-'));
const settingsFile = join(directory, 'settings.json');
const env = { ...process.env, SHANTOU_PET_DATA_DIR: directory };
delete env.ELECTRON_RUN_AS_NODE;
let app;
try {
  await writeFile(settingsFile, JSON.stringify({ serverUrl: 'http://127.0.0.1:1', alwaysOnTop: false }));
  const launch = async () => {
    app = await electron.launch({ executablePath: require('electron'),
      args: [fileURLToPath(new URL('../', import.meta.url))], env });
    const page = await app.firstWindow();
    await page.waitForURL('**/pet/index.html');
    await page.locator('.chat-dialogue').waitFor({ state: 'attached' });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    return page;
  };
  let page = await launch();
  await page.evaluate(() => {
    window.widthTestSession = true;
    const send = detail => dispatchEvent(new CustomEvent('avatar-dialogue', { detail }));
    send({ type: 'state', state: 'SPEAKING' });
    send({ type: 'delta', turnId: 'width-test', text: '这个回答在保存宽度后还会保留。' });
    send({ type: 'chart', turnId: 'width-test', chart: { type: 'bar', title: '宽度测试',
      categories: ['甲', '乙'], series: [{ name: '数值', values: [1, 2] }] } });
  });
  const panel = page.locator('.chat-dialogue');
  const canvas = panel.locator('canvas').first();
  await canvas.waitFor({ state: 'visible' });
  const oldChartWidth = (await canvas.boundingBox()).width;
  const opened = app.waitForEvent('window');
  await page.evaluate(() => window.petDesktop.openSettings());
  const settings = await opened;
  const widthInput = settings.getByLabel('对话弹窗宽度（像素）');
  await widthInput.waitFor();
  assert.equal(await widthInput.inputValue(), '800');
  const getAvatar = async () => page.evaluate(async () => {
    const { placement } = await window.petDesktop.getSettings();
    return { x: screenX + placement.x, y: screenY + placement.y, width: placement.width };
  });
  const before = await getAvatar();
  for (const width of [460, 1320]) {
    await widthInput.fill(String(width));
    await settings.getByRole('button', { name: '保存设置' }).click();
    await page.waitForFunction(width => getComputedStyle(document.documentElement)
      .getPropertyValue('--pet-dialogue-width').trim() === String(width), width);
    assert.equal(JSON.parse(await readFile(settingsFile, 'utf8')).dialogueWidth, width);
    assert.deepEqual(await getAvatar(), before);
    assert.ok(await page.evaluate(() => window.widthTestSession));
    assert.match(await panel.textContent(), /这个回答在保存宽度后还会保留/u);
    const rect = await panel.boundingBox();
    assert.ok(rect.width <= width + 1);
    if (width === 460) {
      assert.equal(Math.round(rect.width), 460);
      await canvas.evaluate((el, oldWidth) => {
        if (el.getBoundingClientRect().width >= oldWidth) throw Error('图表未随弹窗缩窄');
      }, oldChartWidth);
    } else assert.ok(rect.width > 460);
    assert.ok(await panel.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth + 1;
    }));
  }
  await app.close();
  page = await launch();
  assert.equal(await page.evaluate(async () => (await window.petDesktop.getSettings()).dialogueWidth), 1320);
  console.log('Electron 实测通过：设置保存立即生效，图表随宽度重排，头像位置和对话内容保留，重启后恢复所选宽度。');
} finally {
  await app?.close();
  await rm(directory, { recursive: true, force: true });
}
