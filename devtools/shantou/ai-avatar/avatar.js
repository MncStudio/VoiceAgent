// 原创分层角色；语音、唤醒、打断和播放继续使用当前 SDK。
import { RobotRig, mountAudioInlays } from './robot-rig.js';
import { mountConversationStatus } from './conversation-status.js';
const baseUrl = (new URLSearchParams(location.search).get('baseUrl') ?? '').replace(/\/+$/u, '');
const baseWrap = document.getElementById('baseWrap');
const baseImg = document.getElementById('baseImg');
const log = (...args) => console.log('[AI头像]', ...args);
const desktop = !!globalThis.petDesktop;
if (desktop) document.documentElement.classList.add('desktop');
const kylinDesktop = desktop && (await globalThis.petDesktop.getSettings()).linux;
const robot = document.getElementById('robot');
const rig = new RobotRig(robot);
const conversationStatus = mountConversationStatus(document.querySelector('.stage'));
let followupUntil = 0;
let conversationSnapshot = {};
let agent;
let enabling = false;
let disposed = false;
let voiceIntent = false;
let failed = false;
let lastError = '';
let reconnecting = false;
const screenAvatar = !baseUrl;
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

const subtitleChannel = new BroadcastChannel('chaobao.subtitles');
let captionsEnabled = localStorage.getItem('chaobao.captions') !== '0';
subtitleChannel.addEventListener('message', ({ data }) => {
  if (data?.type === 'subtitle-request')
    subtitleChannel.postMessage({ type: 'captions', enabled: captionsEnabled });
});
addEventListener('pagehide', () => subtitleChannel.close());

{
const caption = document.getElementById('speechCaption');
let captionsEnabled = localStorage.getItem('chaobao.captions') !== '0';
let captionTimer;
let captionQueue = [];
let currentCaption;
// 静默切屏期间临时隐藏气泡字幕，不写入 captions 偏好。
let silentCaption = false, awaitingCaption = false;
function renderCaption() {
  caption.textContent = (currentCaption?.text ?? '').replace(/<cite\b[^>]*>[\s\S]*?<\/cite>/giu, '').replace(/<cite\b[\s\S]*$/giu, '');
  caption.hidden = silentCaption || awaitingCaption || !captionsEnabled || !caption.textContent;
}
function clearCaption() {
  clearTimeout(captionTimer);
  captionQueue = [];
  currentCaption = undefined;
  renderCaption();
}
function advanceCaption() {
  clearTimeout(captionTimer);
  currentCaption = captionQueue.shift();
  renderCaption();
  if (currentCaption) {
    currentCaption.started = performance.now();
    captionTimer = setTimeout(advanceCaption, currentCaption.durationMs);
  }
}
renderCaption();
const channel = new BroadcastChannel('chaobao.subtitles');
channel.addEventListener('message', ({ data: event }) => {
    if (event.type === 'captions') {
      captionsEnabled = event.enabled;
      localStorage.setItem('chaobao.captions', captionsEnabled ? '1' : '0');
      renderCaption();
    }
    if (event.type === 'ack' && !silentCaption) {
      awaitingCaption = false;
      clearCaption();
      captionQueue.push({ text: event.text, durationMs: Math.max(1000, event.text.length * 250) });
      advanceCaption();
    }
    if (event.type === 'silent-switch') {
      silentCaption = event.active === true;
      if (silentCaption) { awaitingCaption = true; clearCaption(); }
      else renderCaption();
    }
    if (event.type === 'state' && event.state === 'LISTENING' && !silentCaption) {
      awaitingCaption = false;
      clearCaption();
    }
    if ((silentCaption || awaitingCaption) && event.type !== 'captions') return;
    if (event.type === 'utterance') {
      // 桌面端独立累积全文，仅保留这里的唤醒应答；不再启动逐句字幕计时器。
      if (desktop) {
        clearCaption();
        return;
      }
      if (currentCaption && !currentCaption.turnId) clearCaption();
      captionQueue.push({ ...event });
      if (!currentCaption) advanceCaption();
    }
    if (event.type === 'alignment') {
      const item = [currentCaption, ...captionQueue].find(
        (item) => item?.turnId === event.turnId && item?.offset === event.offset,
      );
      if (item) {
        item.durationMs = event.durationMs;
        if (item === currentCaption) {
          clearTimeout(captionTimer);
          captionTimer = setTimeout(advanceCaption,
            Math.max(0, item.durationMs - (performance.now() - item.started)));
        }
      }
    }
    if (event.type === 'interrupted' || event.type === 'error' ||
        (event.type === 'state' && ['IDLE', 'LISTENING'].includes(event.state))) clearCaption();
});
channel.postMessage({ type: 'subtitle-request' });
addEventListener('pagehide', () => { clearTimeout(captionTimer); channel.close(); });
}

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
  const state = failed
      ? 'ERROR'
      : enabling || reconnecting
        ? 'CONNECTING'
        : agent?.voice
          ? agent.state
          : 'OFFLINE';
  rig.setState(state);
  conversationStatus.update({ ...conversationSnapshot, state, followupUntil });
  renderAudioStatus();
  setAwake(
    !!agent?.voice && (conversationStatus.canAsk || ['LISTENING', 'THINKING', 'SPEAKING', 'INTERRUPT'].includes(agent.state)),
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
  conversationStatus.update({ state: 'ERROR', followupUntil: 0 });
  renderAudioStatus();
  if (desktop) dispatchEvent(new CustomEvent('avatar-voice-pending', { detail: false }));
}

async function init() {
  // 桌宠从本地包加载 SDK，网页从语音服务加载。
  const { ChaobaoAssistant } = await import(`${baseUrl}/sdk/chaobao-sdk.js`).catch((error) => {
    throw new Error(`语音 SDK 加载失败：${error.message}`, { cause: error });
  });
  if (disposed) return;
  agent = new ChaobaoAssistant({
    baseUrl, screenAvatar, guardLocalWakePlayback: kylinDesktop, stableSpeech: kylinDesktop,
    answerCharts: desktop,
    followSpokenCaptions: desktop,
  });
  if (kylinDesktop) {
    const { installPlaybackDiagnostics } = await import('/desktop/playback-diagnostics.js');
    installPlaybackDiagnostics(globalThis.petDesktop, agent);
  }
  agent.on('state', (event) => {
    conversationSnapshot = event;
    followupUntil = event.followupUntil ?? 0;
    if (agent.voice && agent.connection === 'connected' && playbackAccess !== 'blocked' &&
        ['LISTENING', 'THINKING', 'SPEAKING'].includes(event.state)) failed = false;
    renderState();
  });
  agent.on('voice', (enabled) => {
    if (!enabled) followupUntil = 0;
    if (enabled) failed = false;
    else playbackAccess = 'unknown';
    log(enabled ? '语音监听已开启' : '语音监听已关闭');
    renderState();
    if (desktop) dispatchEvent(new CustomEvent('avatar-voice', { detail: enabled }));
  });
  agent.on('wake', () => {
    if (agent.voice && agent.connection === 'connected' && playbackAccess !== 'blocked') failed = false;
    renderState();
  });
  let pendingWakeCaption;
  agent.on('level', (level) => {
    setLevel(level);
    if (pendingWakeCaption && level >= 0.04) {
      const { event, expiresAt } = pendingWakeCaption;
      pendingWakeCaption = undefined;
      if (performance.now() < expiresAt) subtitleChannel.postMessage(event);
    }
  });
  agent.on('audio', ({ level }) => {
    if (agent.state === 'LISTENING' || agent.state === 'CANDIDATE') rig.setInputLevel(level);
  });
  agent.on('audioAccess', ({ microphone, playback }) => {
    microphoneAccess = microphone ?? microphoneAccess;
    playbackAccess = playback ?? playbackAccess;
    renderAudioStatus();
  });
  agent.on('event', (event) => {
    if (desktop) dispatchEvent(new CustomEvent('avatar-dialogue', { detail: event }));
    if (!['captions', 'ack', 'utterance', 'alignment', 'interrupted', 'error', 'state', 'silent-switch'].includes(event.type)) return;
    if (kylinDesktop && event.type === 'ack') {
      // 控制消息先到，等扬声器接收的远端音轨有声后再显示唤醒字幕。
      pendingWakeCaption = { event, expiresAt: performance.now() + 6000 };
      return;
    }
    if (
      ['utterance', 'interrupted', 'error', 'silent-switch'].includes(event.type) ||
      (event.type === 'state' && event.state === 'IDLE')
    ) pendingWakeCaption = undefined;
    if (event.type === 'captions') {
      captionsEnabled = event.enabled;
      localStorage.setItem('chaobao.captions', captionsEnabled ? '1' : '0');
    }
    subtitleChannel.postMessage(event);
  });
  if (desktop) agent.on('captionPosition', (position) => {
    dispatchEvent(new CustomEvent('avatar-dialogue', { detail: { type: 'caption-position', position } }));
  });
  if (desktop) addEventListener('avatar-clear-context', clearContext);
  agent.on('voice', (enabled) => {
    if (!enabled) {
      pendingWakeCaption = undefined;
      subtitleChannel.postMessage({ type: 'interrupted' });
    }
  });
  agent.on('transcript', ({ text, final }) => log(final ? '用户说:' : '识别中:', text));
  agent.on('delta', ({ text }) => log('回复增量:', text));
  agent.on('done', ({ text }) => log('回复:', text));
  // 单轮识别或回答失败由对话弹窗提示，语音连接状态由 SDK 单独报告。
  agent.on('connectionError', showError);
  agent.on('notice', log);
  agent.on('connection', (connection) => {
    if (connection === 'reconnecting') {
      reconnecting = true;
      failed = false;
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
function clearContext() { agent?.clearContext(); }
addEventListener('pagehide', () => {
  removeEventListener('avatar-clear-context', clearContext);
  disposed = true;
  stopWorkstationPolling();
  microphonePermission?.removeEventListener('change', onMicrophonePermission);
  document.removeEventListener('pointerdown', retryVoice);
  document.removeEventListener('keydown', retryVoice);
  rig.destroy();
  conversationStatus.destroy();
  void agent?.destroy().catch(log);
});
addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});
