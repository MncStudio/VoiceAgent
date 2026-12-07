const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  serverUrl,
  readSettings,
  editSettings,
  writeSettings,
  clampPosition,
} = require('../app/config.cjs');

test('服务地址保留代理前缀，拒绝代码协议、凭证和查询参数', () => {
  assert.equal(serverUrl(' https://192.168.112.23/voice/ '), 'https://192.168.112.23/voice');
  assert.equal(serverUrl('http://localhost:3111'), 'http://localhost:3111');
  for (const value of [
    'javascript:alert(1)',
    'file:///tmp/test',
    'https://a:b@example.com',
    'https://example.com/?key=test',
    'https://example.com/#x',
    'wrong',
  ])
    assert.throws(() => serverUrl(value));
});
test('设置持久化仅恢复合法值，页面不能自行授予麦克风', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pet-settings-'));
  const file = path.join(dir, 'settings.json');
  try {
    const defaults = readSettings(file);
    assert.equal(defaults.microphoneGranted, false);
    assert.equal(defaults.autoListen, false);
    assert.equal(defaults.dialogueWidth, 800);
    assert.equal(editSettings({}).dialogueWidth, 800);
    const editable = editSettings({ serverUrl: 'http://localhost:3111', microphoneGranted: true, dialogueWidth: 1120 });
    assert.equal(editable.microphoneGranted, undefined);
    writeSettings(file, { ...defaults, ...editable, position: { x: 12, y: 24 }, avatarPosition: { x: 300, y: 0 } });
    assert.deepEqual(readSettings(file).position, { x: 12, y: 24 });
    assert.deepEqual(readSettings(file).avatarPosition, { x: 300, y: 0 });
    assert.equal(readSettings(file).dialogueWidth, 1120);
    writeSettings(file, { ...editable, dialogueWidth: 'invalid' });
    assert.equal(readSettings(file).dialogueWidth, 800);
    assert.equal(readSettings(file).serverUrl, editable.serverUrl);
    for (const dialogueWidth of [359, 1441, 600.5, '600'])
      assert.throws(() => editSettings({ dialogueWidth }), /对话弹窗宽度/u);
    fs.writeFileSync(file, '{ broken');
    assert.equal(readSettings(file).serverUrl, defaults.serverUrl);
    assert.throws(() => editSettings({ scale: 100 }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('显示器变化或拖出边界时，位置恢复在工作区内', () => {
  const area = { x: -1920, y: 0, width: 1920, height: 1040 };
  assert.deepEqual(clampPosition({ x: 5000, y: -200 }, { width: 260, height: 300 }, area), {
    x: -260,
    y: 0,
  });
  assert.deepEqual(clampPosition({ x: -3000, y: 1500 }, { width: 260, height: 300 }, area), {
    x: -1920,
    y: 740,
  });
});
