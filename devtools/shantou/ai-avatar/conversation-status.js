/** 服务端决定交互状态；倒计时使用服务端剩余时间及本机单调时钟。 */
export function mountConversationStatus(stage) {
  const panel = document.createElement('div');
  panel.className = 'conversation-status';
  panel.innerHTML = '<i aria-hidden="true"></i><span role="status" aria-live="polite"></span><b aria-hidden="true"></b>';
  stage.append(panel);
  const label = panel.querySelector('span');
  const countdown = panel.querySelector('b');
  let timer, deadline = 0;
  let current = { state: 'CONNECTING', followupUntil: 0 };
  const labels = {
    'wake-required': '请先唤醒', followup: '可直接提问', listening: '正在听，请说',
    confirming: '正在确认唤醒', thinking: '思考中，请稍等', speaking: '正在回答',
    interrupted: '已打断', playback: '播报隔离中，请稍等', paused: '已暂停，请手动唤醒',
  };
  function render() {
    clearTimeout(timer);
    const { state } = current;
    const seconds = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
    const local = { CONNECTING: '正在连接', OFFLINE: '语音未开启', ERROR: '连接异常，请检查' }[state];
    // 兼容旧服务端，但新服务端提供明确状态时不再靠 IDLE 猜测。
    let interaction = current.interaction ?? (state === 'IDLE'
      ? (seconds > 0 ? 'followup' : 'wake-required')
      : { LISTENING: 'listening', CANDIDATE: 'confirming', THINKING: 'thinking', SPEAKING: 'speaking', INTERRUPT: 'interrupted' }[state]);
    if (interaction === 'followup' && seconds === 0) interaction = 'wake-required';
    const followup = !local && interaction === 'followup';
    const text = local ?? labels[interaction] ?? '正在连接';
    panel.dataset.state = local ? state : followup ? 'FOLLOWUP' : interaction === 'paused' ? 'PAUSED' : state;
    panel.dataset.interaction = local ? '' : interaction ?? '';
    if (label.textContent !== text) label.textContent = text;
    countdown.textContent = followup ? `${seconds}s` : '';
    panel.title = followup ? '倒计时结束前开口可直接续问，开始说话后可以把问题说完。'
      : interaction === 'paused' ? '静默切屏已暂停收音，请通过平板中控手动唤醒恢复。'
      : interaction === 'wake-required' ? '请说唤醒词，或通过中控唤醒后提问。' : text;
    if (followup) timer = setTimeout(render, 100);
  }
  render();
  return {
    get canAsk() { return ['followup', 'listening'].includes(panel.dataset.interaction); },
    update(value) {
      // 音量变化等重绘不能重新开始倒计时，电脑时钟偏差也不能令续问提前到期。
      if (value.followupUntil !== current.followupUntil || value.serverNow !== current.serverNow) {
        const now = Number.isFinite(value.serverNow) ? value.serverNow : Date.now();
        deadline = performance.now() + Math.max(0, (value.followupUntil ?? 0) - now);
      }
      current = value;
      render();
    },
    destroy() { clearTimeout(timer); panel.remove(); },
  };
}
