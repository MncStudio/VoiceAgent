const fs = require('node:fs');

const onsiteOrigin = 'https://192.168.112.23';
const defaults = Object.freeze({
  serverUrl: onsiteOrigin,
  alwaysOnTop: true,
  launchAtLogin: false,
  autoListen: false,
  microphoneGranted: false,
  scale: 1,
  dialogueWidth: 800,
  position: null,
  avatarPosition: null,
});
function serverUrl(value) {
  if (typeof value !== 'string' || value.length > 2048)
    throw new Error('请填写语音服务的 HTTP 或 HTTPS 地址。');
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('服务地址格式无效。');
  }
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('只支持不带账号、密码、查询参数的 HTTP / HTTPS 服务地址。');
  return url.href.replace(/\/+$/u, '');
}
function readSettings(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const result = { ...defaults, ...editSettings({
      ...raw, dialogueWidth: isDialogueWidth(raw.dialogueWidth) ? raw.dialogueWidth : defaults.dialogueWidth,
    }) };
    result.microphoneGranted = raw.microphoneGranted === true;
    if (raw.position && Number.isFinite(raw.position.x) && Number.isFinite(raw.position.y))
      result.position = { x: Math.round(raw.position.x), y: Math.round(raw.position.y) };
    if (raw.avatarPosition && Number.isFinite(raw.avatarPosition.x) && Number.isFinite(raw.avatarPosition.y))
      result.avatarPosition = { x: Math.round(raw.avatarPosition.x), y: Math.round(raw.avatarPosition.y) };
    return result;
  } catch {
    return { ...defaults };
  }
}
function isDialogueWidth(value) {
  return Number.isInteger(value) && value >= 360 && value <= 1440;
}
function editSettings(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('设置格式无效。');
  const scale = Number(raw.scale ?? defaults.scale);
  if (![0.8, 1, 1.25, 1.5].includes(scale)) throw new Error('请选择支持的桌宠大小。');
  const dialogueWidth = raw.dialogueWidth ?? defaults.dialogueWidth;
  if (!isDialogueWidth(dialogueWidth)) throw new Error('对话弹窗宽度请输入 360 至 1440 的整数。');
  return {
    serverUrl: serverUrl(raw.serverUrl ?? defaults.serverUrl),
    alwaysOnTop: raw.alwaysOnTop !== false,
    launchAtLogin: raw.launchAtLogin === true,
    autoListen: raw.autoListen === true,
    scale,
    dialogueWidth,
  };
}
function writeSettings(file, settings) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(settings, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}
function clampPosition(position, size, workArea) {
  const x = position?.x ?? workArea.x + workArea.width - size.width - 28;
  const y = position?.y ?? workArea.y + workArea.height - size.height - 24;
  return {
    x: Math.round(
      Math.max(workArea.x, Math.min(x, workArea.x + Math.max(0, workArea.width - size.width))),
    ),
    y: Math.round(
      Math.max(workArea.y, Math.min(y, workArea.y + Math.max(0, workArea.height - size.height))),
    ),
  };
}
module.exports = { onsiteOrigin, defaults, serverUrl, readSettings, editSettings, writeSettings, clampPosition };
