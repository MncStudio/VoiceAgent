// 保留汕头头像页面；语音、唤醒、再次唤醒打断和播放全部使用当前服务的 SDK。
const baseUrl = (new URLSearchParams(location.search).get('baseUrl') ?? '').replace(/\/+$/u, '');
const baseWrap = document.getElementById('baseWrap');
const baseImg = document.getElementById('baseImg');
const log = (...args) => console.log('[AI头像]', ...args);
const desktop = !!globalThis.petDesktop;
let agent;
let enabling = false;
let disposed = false;
let voiceIntent = false;

function setAwake(awake = false) {
  baseWrap.classList.toggle('awake', awake);
}

function setLevel(level) {
  const value = Math.max(0, Math.min(1, level));
  baseImg.style.filter = `drop-shadow(0 0 ${4 + value * 10}px rgba(162,155,254,${0.25 + value * 0.7}))`;
}

function renderState() {
  setAwake(
    !!agent?.voice && ['LISTENING', 'THINKING', 'SPEAKING', 'INTERRUPT'].includes(agent.state),
  );
  if (!agent?.voice || agent.state !== 'SPEAKING') setLevel(0);
}

function showError(error) {
  const text = error instanceof Error ? error.message : String(error);
  console.error('[AI头像] 错误:', text);
  setLevel(0);
  setAwake();
  if (desktop) dispatchEvent(new CustomEvent('avatar-voice-pending', { detail: false }));
}

async function init() {
  // 使用服务当前的 SDK，不携带 main 分支的旧 voice-agent.js。
  const { ChaobaoAssistant } = await import(`${baseUrl}/sdk/chaobao-sdk.js`);
  if (disposed) return;
  agent = new ChaobaoAssistant({ baseUrl });
  agent.on('state', renderState);
  agent.on('voice', (enabled) => {
    log(enabled ? '语音监听已开启' : '语音监听已关闭');
    renderState();
    if (desktop) dispatchEvent(new CustomEvent('avatar-voice', { detail: enabled }));
  });
  agent.on('wake', () => setAwake(true));
  agent.on('level', setLevel);
  agent.on('audio', ({ level }) => {
    if (agent.state === 'LISTENING' || agent.state === 'CANDIDATE') setLevel(level);
  });
  agent.on('transcript', ({ text, final }) => log(final ? '用户说:' : '识别中:', text));
  agent.on('delta', ({ text }) => log('回复增量:', text));
  agent.on('done', ({ text }) => log('回复:', text));
  agent.on('error', showError);
  agent.on('notice', log);
  agent.on('connection', (connection) => {
    if (connection === 'reconnecting') {
      setLevel(0);
      setAwake();
    } else if (connection === 'connected') renderState();
  });
  const config = await agent.init();
  if (disposed) return;
  log('语音服务已连接，唤醒词:', config.wakeWord);
  renderState();
}

const ready = init();
void ready.catch(showError);

async function enableVoice() {
  if (disposed || enabling || agent?.voice) return;
  voiceIntent = true;
  enabling = true;
  if (desktop) dispatchEvent(new CustomEvent('avatar-voice-pending', { detail: true }));
  setAwake();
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
    if (desktop) dispatchEvent(new CustomEvent('avatar-voice-pending', { detail: false }));
  }
}

async function disableVoice() {
  voiceIntent = false;
  if (enabling) return;
  await agent?.disableVoice();
  renderState();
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
  document.addEventListener('pointerdown', enableVoice);
  document.addEventListener('keydown', enableVoice);
}
addEventListener('pagehide', () => {
  disposed = true;
  document.removeEventListener('pointerdown', enableVoice);
  document.removeEventListener('keydown', enableVoice);
  void agent?.destroy().catch(log);
});
addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});
