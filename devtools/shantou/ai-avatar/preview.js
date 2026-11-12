import { RobotRig, mountAudioInlays } from './robot-rig.js';
const states = [
  ['IDLE', '待机', '#69bfef'],
  ['LISTENING', '聆听', '#37c7bc'],
  ['THINKING', '思考', '#a287dc'],
  ['SPEAKING', '说话', '#4e9fe9'],
  ['INTERRUPT', '打断', '#e6a34c'],
  ['CANDIDATE', '确认唤醒', '#71b9f2'],
  ['OFFLINE', '未连接', '#8199b3'],
  ['CONNECTING', '连接中', '#76baff'],
  ['ERROR', '连接异常', '#ff9688'],
];
const accessStates = {
  allowed: ['已允许', '浏览器允许，工作站已开启。'],
  muted: ['工作站静音', '浏览器允许，工作站已静音。'],
  blocked: ['浏览器拒绝', '浏览器阻止使用此音频功能。'],
  unknown: ['状态待确认', '浏览器权限或工作站状态尚未确认。'],
};
const audioControls = {
  microphone: document.getElementById('preview-mic'),
  speaker: document.getElementById('preview-output'),
};
for (const control of Object.values(audioControls)) {
  for (const [value, [label]] of Object.entries(accessStates)) {
    control.add(new Option(label, value));
  }
}

const audioNames = { microphone: '耳罩麦克风', speaker: '面屏扩声' };

function mountAudioDesign(robot, card, state) {
  const detail = card.querySelector('.audio-preview-detail');
  const buttons = {};
  let opened;

  function refresh() {
    for (const [key, control] of Object.entries(audioControls)) {
      const state = control.value;
      robot.dataset[key] = state;
      buttons[key].setAttribute('aria-label', audioNames[key] + '，' + accessStates[state][0]);
      buttons[key].setAttribute('aria-expanded', String(opened === key));
    }
    buttons.connection?.setAttribute('aria-expanded', String(opened === 'connection'));
    detail.hidden = !opened;
    if (opened === 'connection') {
      detail.querySelector('strong').textContent = '连接异常';
      detail.querySelector('p').textContent = '预览模拟的是语音服务连接超时。';
    } else if (opened) {
      detail.querySelector('strong').textContent = audioNames[opened];
      detail.querySelector('p').textContent = accessStates[audioControls[opened].value][1];
    }
  }

  const keys = Object.keys(audioControls);
  if (state === 'ERROR') keys.push('connection');
  for (const key of keys) {
    const button = document.createElement('button');
    button.type = 'button';
    if (key === 'connection') button.setAttribute('aria-label', '查看连接异常原因');
    button.addEventListener('click', () => {
      opened = opened === key ? undefined : key;
      refresh();
    });
    buttons[key] = button;
  }
  mountAudioInlays(robot, buttons);

  for (const control of Object.values(audioControls)) control.addEventListener('change', refresh);
  document.addEventListener('click', (event) => {
    if (!opened || detail.contains(event.target) || Object.values(buttons).some((button) => button.contains(event.target))) return;
    opened = undefined;
    refresh();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !opened) return;
    buttons[opened].focus();
    opened = undefined;
    refresh();
  });
  refresh();
}

const rigs = [];
for (const [state, name, accent] of states) {
  const card = document.createElement('article');
  card.className = 'card';
  card.style.setProperty('--accent', accent);
  card.innerHTML = `<div class="card-head"><span class="dot"></span><h2></h2></div><div class="robot" role="group" aria-busy="true"></div><div class="audio-preview-detail" hidden><strong></strong><p></p></div><div class="baseWrap"><img src="base.svg" width="190" height="88" alt=""></div>`;
  card.querySelector('h2').textContent = name;
  document.querySelector('.board').append(card);
  const robot = card.querySelector('.robot');
  const rig = new RobotRig(robot);
  void rig.ready.then(() => mountAudioDesign(robot, card, state));
  rig.setState(state);
  rigs.push(rig);
}
let frame;
const animate = (now) => {
  // Preview only: a synthetic envelope demonstrates the real audio level input.
  rigs[3].setOutputLevel(audioControls.speaker.value === 'allowed'
    ? 0.42 + Math.abs(Math.sin(now / 130) * Math.cos(now / 370)) * 0.55 : 0);
  rigs[1].setInputLevel(audioControls.microphone.value === 'allowed'
    ? 0.25 + Math.abs(Math.sin(now / 480)) * 0.55 : 0);
  frame = requestAnimationFrame(animate);
};
frame = requestAnimationFrame(animate);
document.getElementById('theme').addEventListener('click', (event) => {
  const dark = document.body.classList.toggle('dark');
  event.currentTarget.setAttribute('aria-pressed', String(dark));
  event.currentTarget.textContent = dark ? '切换浅色背景' : '切换深色背景';
});
document.getElementById('preview-size').addEventListener('change', (event) => {
  document.body.classList.toggle('onsite-size', event.currentTarget.checked);
});
addEventListener('pagehide', () => {
  cancelAnimationFrame(frame);
  rigs.forEach((rig) => rig.destroy());
});
