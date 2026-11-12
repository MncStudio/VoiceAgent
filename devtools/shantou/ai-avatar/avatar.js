// 原创分层角色；语音、唤醒、打断和播放继续使用当前 SDK。
import { RobotRig, mountAudioInlays } from './robot-rig.js';
const baseUrl = (new URLSearchParams(location.search).get('baseUrl') ?? '').replace(/\/+$/u, '');
const baseWrap = document.getElementById('baseWrap');
const baseImg = document.getElementById('baseImg');
const log = (...args) => console.log('[AI头像]', ...args);
const desktop = !!globalThis.petDesktop;
const robot = document.getElementById('robot');
const rig = new RobotRig(robot);
let agent;
let enabling = false;
let disposed = false;
let voiceIntent = false;
let failed = false;
let lastError = '';
let reconnecting = false;
const screenAvatar = !desktop && !baseUrl;
let microphoneAccess = 'unknown';
let playbackAccess = 'unknown';
let microphonePermission;
let workstation;
let workstationTimer;
let workstationRequest;
let expandedStatus;
const audioStatus = document.getElementById('audioStatus');
const statusDetails = document.getElementById('audioStatusDetails');
const statusHeading = document.getElementById('audioStatusHeading');
const statusReason = document.getElementById('audioStatusReason');

const micStatus = { icon: document.getElementById('micStatus'), name: '麦克风', key: 'microphone' };
const outputStatus = {
  icon: document.getElementById('outputStatus'),
  name: '扬声器',
  key: 'speaker',
};
const connectionStatus = { icon: document.getElementById('connectionStatus'), name: '连接异常' };
const statuses = [micStatus, outputStatus];
const detailTriggers = [...statuses, connectionStatus];

function browserAccess(status) {
  if (status === outputStatus) return playbackAccess;
  if (microphonePermission?.state === 'denied') return 'blocked';
  if (microphoneAccess !== 'unknown') return microphoneAccess;
  return microphonePermission?.state === 'granted' ? 'allowed' : 'unknown';
}

function workstationAccess(status) {
  if (!screenAvatar || workstation?.managed === false) return undefined;
  return workstation?.[status.key] ?? 'unknown';
}

function statusLines(status) {
  const browser = browserAccess(status);
  const hardware = workstationAccess(status);
  const browserText = {
    allowed: '浏览器已允许。',
    blocked: status === micStatus ? '浏览器拒绝麦克风授权。' : '浏览器阻止了音频播放。',
    unavailable: '浏览器无法打开麦克风设备。',
    unknown: status === micStatus ? '浏览器麦克风权限尚未确认。' : '浏览器播报权限尚未确认。',
  }[browser];
  const hardwareText = {
    enabled:
      status === micStatus
        ? '工作站麦克风已开启。'
        : `工作站扩声已开启，音量 ${workstation?.volume}%。`,
    muted: status === micStatus ? '工作站麦克风已静音。' : '工作站扩声已静音。',
    partial: '工作站部分麦克风已静音。',
    zero: '工作站扩声音量为 0。',
    unknown: '工作站音频状态查不到。',
  }[hardware];
  return [browserText, hardwareText, !agent?.voice || reconnecting ? '语音当前未连接。' : undefined]
    .filter(Boolean)
    .join('\n');
}

function renderAudioStatus() {
  for (const status of statuses) {
    const browser = browserAccess(status);
    const hardware = workstationAccess(status);
    const state =
      browser === 'blocked'
        ? 'blocked'
        : ['muted', 'partial', 'zero'].includes(hardware)
          ? 'muted'
          : browser === 'allowed' && hardware !== 'unknown' && agent?.voice && !reconnecting
            ? 'allowed'
            : 'unknown';
    status.icon.dataset.state = state;
    robot.dataset[status.key] = state;
    status.icon.setAttribute('aria-label', status.name + '。' + statusLines(status));
  }
  if (expandedStatus === connectionStatus && rig.state !== 'ERROR') {
    connectionStatus.icon.setAttribute('aria-expanded', 'false');
    expandedStatus = undefined;
    statusDetails.hidden = true;
  }
  if (expandedStatus) {
    statusHeading.textContent = expandedStatus.name;
    statusReason.textContent = expandedStatus === connectionStatus
      ? lastError || '暂未收到具体异常原因。'
      : statusLines(expandedStatus);
  }
}

function toggleStatusDetails(status) {
  expandedStatus?.icon.setAttribute('aria-expanded', 'false');
  expandedStatus = expandedStatus === status ? undefined : status;
  statusDetails.hidden = !expandedStatus;
  expandedStatus?.icon.setAttribute('aria-expanded', 'true');
  renderAudioStatus();
}

function insideAudioStatus(target) {
  return audioStatus.contains(target) || detailTriggers.some(({ icon }) => icon.contains(target));
}

for (const status of detailTriggers) {
  status.icon.addEventListener('click', () => toggleStatusDetails(status));
}
document.addEventListener('click', (event) => {
  if (expandedStatus && !insideAudioStatus(event.target)) toggleStatusDetails(expandedStatus);
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !expandedStatus) return;
  const status = expandedStatus;
  toggleStatusDetails(status);
  status.icon.focus();
  event.preventDefault();
});

function onMicrophonePermission() {
  if (microphonePermission.state === 'granted' && microphoneAccess === 'blocked')
    microphoneAccess = 'unknown';
  renderAudioStatus();
}
if (navigator.permissions?.query) {
  void navigator.permissions
    .query({ name: 'microphone' })
    .then((permission) => {
      if (disposed) return;
      microphonePermission = permission;
      permission.addEventListener('change', onMicrophonePermission);
      renderAudioStatus();
    })
    .catch(() => {});
}

function stopWorkstationPolling() {
  clearTimeout(workstationTimer);
  workstationRequest?.abort();
  workstationRequest = undefined;
}
async function pollWorkstation() {
  const request = new AbortController();
  workstationRequest = request;
  const timeout = setTimeout(() => request.abort(), 2000);
  let result;
  try {
    result = await agent.workstationAudioStatus?.(request.signal);
  } catch {
    // 一次查询失败只影响工作站状态。
  } finally {
    clearTimeout(timeout);
  }
  if (workstationRequest !== request || disposed) return;
  workstation = result;
  renderAudioStatus();
  workstationTimer = setTimeout(pollWorkstation, 3000);
}

function setAwake(awake = false) {
  baseWrap.classList.toggle('awake', awake);
}

function setLevel(level) {
  const value = Math.max(0, Math.min(1, level));
  rig.setOutputLevel(value);
  baseImg.style.filter = `drop-shadow(0 0 ${4 + value * 10}px rgba(162,155,254,${0.25 + value * 0.7}))`;
}

function renderState() {
  rig.setState(
    failed
      ? 'ERROR'
      : enabling || reconnecting
        ? 'CONNECTING'
        : agent?.voice
          ? agent.state
          : 'OFFLINE',
  );
  renderAudioStatus();
  setAwake(
    !!agent?.voice && ['LISTENING', 'THINKING', 'SPEAKING', 'INTERRUPT'].includes(agent.state),
  );
  if (!agent?.voice || agent.state !== 'SPEAKING') setLevel(0);
}

function showError(error) {
  failed = true;
  const text = error instanceof Error ? error.message : String(error ?? '');
  lastError = microphoneAccess === 'blocked' && /permission denied|notallowederror/iu.test(text)
    ? '浏览器拒绝了麦克风权限。请在站点权限中允许麦克风。'
    : text.trim();
  console.error('[AI头像] 错误:', text);
  setLevel(0);
  setAwake();
  rig.setState('ERROR');
  renderAudioStatus();
  if (desktop) dispatchEvent(new CustomEvent('avatar-voice-pending', { detail: false }));
}

async function init() {
  // 使用服务当前的 SDK，不携带 main 分支的旧 voice-agent.js。
  const { ChaobaoAssistant } = await import(`${baseUrl}/sdk/chaobao-sdk.js`);
  if (disposed) return;
  agent = new ChaobaoAssistant({ baseUrl, screenAvatar });
  agent.on('state', renderState);
  agent.on('voice', (enabled) => {
    if (enabled) failed = false;
    else playbackAccess = 'unknown';
    log(enabled ? '语音监听已开启' : '语音监听已关闭');
    renderState();
    if (desktop) dispatchEvent(new CustomEvent('avatar-voice', { detail: enabled }));
  });
  agent.on('wake', () => {
    rig.setState('LISTENING');
    renderAudioStatus();
    setAwake(true);
  });
  agent.on('level', setLevel);
  agent.on('audio', ({ level }) => {
    if (agent.state === 'LISTENING' || agent.state === 'CANDIDATE') rig.setInputLevel(level);
  });
  agent.on('audioAccess', ({ microphone, playback }) => {
    microphoneAccess = microphone ?? microphoneAccess;
    playbackAccess = playback ?? playbackAccess;
    renderAudioStatus();
  });
  agent.on('transcript', ({ text, final }) => log(final ? '用户说:' : '识别中:', text));
  agent.on('delta', ({ text }) => log('回复增量:', text));
  agent.on('done', ({ text }) => log('回复:', text));
  agent.on('error', showError);
  agent.on('notice', log);
  agent.on('connection', (connection) => {
    if (connection === 'reconnecting') {
      reconnecting = true;
      playbackAccess = 'unknown';
      setLevel(0);
      setAwake();
    } else if (connection === 'connected') {
      reconnecting = false;
      failed = false;
    }
    stopWorkstationPolling();
    if (screenAvatar && connection === 'connected') void pollWorkstation();
    else workstation = undefined;
    renderState();
  });
  const config = await agent.init();
  if (disposed) return;
  log('语音服务已连接，唤醒词:', config.wakeWord);
  renderState();
}

const ready = init();
void ready.catch(showError);
void rig.ready
  .then(() => {
    mountAudioInlays(robot, {
      microphone: micStatus.icon,
      speaker: outputStatus.icon,
      connection: connectionStatus.icon,
    });
    renderState();
  })
  .catch(showError);

async function enableVoice() {
  if (disposed || enabling || agent?.voice) return;
  voiceIntent = true;
  playbackAccess = 'unknown';
  failed = false;
  enabling = true;
  if (desktop) dispatchEvent(new CustomEvent('avatar-voice-pending', { detail: true }));
  setAwake();
  renderState();
  try {
    await ready;
    if (disposed) return;
    await agent.enableVoice();
    if (!voiceIntent) await agent.disableVoice();
    renderState();
  } catch (error) {
    showError(error);
  } finally {
    enabling = false;
    if (!disposed) renderState();
    if (desktop) dispatchEvent(new CustomEvent('avatar-voice-pending', { detail: false }));
  }
}

async function disableVoice() {
  voiceIntent = false;
  if (enabling) return;
  await agent?.disableVoice();
  renderState();
}

function retryVoice(event) {
  if (!event.defaultPrevented && !insideAudioStatus(event.target)) void enableVoice();
}

if (desktop) {
  addEventListener('avatar-enable-voice', enableVoice);
  addEventListener('avatar-disable-voice', () => {
    void disableVoice().catch(showError);
  });
  addEventListener('avatar-stop', () => agent?.stop());
} else {
  // 页面就绪即开启监听；首次使用仍由浏览器请求麦克风授权。
  void ready.then(enableVoice).catch(showError);
  // 兼容被浏览器拦截后的重试，不作为启动监听的前置条件。
  document.addEventListener('pointerdown', retryVoice);
  document.addEventListener('keydown', retryVoice);
}
addEventListener('pagehide', () => {
  disposed = true;
  stopWorkstationPolling();
  microphonePermission?.removeEventListener('change', onMicrophonePermission);
  document.removeEventListener('pointerdown', retryVoice);
  document.removeEventListener('keydown', retryVoice);
  rig.destroy();
  void agent?.destroy().catch(log);
});
addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});
