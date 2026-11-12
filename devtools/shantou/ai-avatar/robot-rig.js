// 基于用户原始图片的 SVG 分层动画，不集成 Spine 或收费运行时。
export const AVATAR_STATES = [
  'OFFLINE',
  'CONNECTING',
  'IDLE',
  'CANDIDATE',
  'LISTENING',
  'THINKING',
  'SPEAKING',
  'INTERRUPT',
  'ERROR',
];
const labels = {
  OFFLINE: '未连接',
  CONNECTING: '连接中',
  IDLE: '待机',
  CANDIDATE: '确认唤醒',
  LISTENING: '聆听',
  THINKING: '思考',
  SPEAKING: '说话',
  INTERRUPT: '打断',
  ERROR: '连接异常',
};
const colors = {
  OFFLINE: '#8199b3',
  CONNECTING: '#76baff',
  IDLE: '#62dcff',
  CANDIDATE: '#80d8ff',
  LISTENING: '#57eeec',
  THINKING: '#bb9bff',
  SPEAKING: '#64ddff',
  INTERRUPT: '#ffbe66',
  ERROR: '#ff9688',
};
const pivots = {
  root: [204, 265],
  head: [204, 268],
  topScreen: [210, 143],
  leftEar: [67, 260],
  rightEar: [332, 292],
  leftEye: [130, 264],
  rightEye: [228, 272],
  mouth: [188, 332],
};
const clamp = (n, low = 0, high = 1) => Math.max(low, Math.min(high, Number.isFinite(n) ? n : 0));

/** Keep the supplied spherical robot intact; animate only its own parts and screen feedback. */
export function poseAt(state, seconds, output = 0, input = 0, reduced = false) {
  const t = reduced ? 0 : Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  // A short glance followed by a long rest feels attentive without constant swaying.
  const glance = reduced ? 0 : Math.exp(-((((t % 8.4) - 5.7) / 0.75) ** 2));
  const arrival = reduced ? 0 : Math.sin(t * 8) * Math.exp(-t * 3.5);
  const p = Object.fromEntries(
    Object.keys(pivots).map((name) => [name, { x: 0, y: 0, angle: 0, sx: 1, sy: 1 }]),
  );
  p.root.y = reduced ? 0 : Math.sin(t * 1.8) * 5 + Math.sin(t * 0.7) * 1.2;
  p.head.angle = Math.sin(t * 1.1) * 1.1 + glance * 3.5;
  p.head.x = glance * 2;
  p.topScreen.angle = -glance * 1.4;
  p.mouth.sy = 0.1;
  if (state === 'OFFLINE') {
    p.head.angle = -2;
    p.head.y = 3;
  } else if (state === 'CONNECTING' || state === 'CANDIDATE') {
    p.head.angle = Math.sin(t * 2.4) * 3 + arrival * 3;
    p.head.y = -arrival * 3;
    p.topScreen.angle = Math.sin(t * 3 + 0.4) * 1.5;
    if (state === 'CANDIDATE') {
      p.root.y -= reduced ? 0 : Math.sin(Math.min(t / 0.65, 1) * Math.PI) * 7;
    }
  } else if (state === 'LISTENING') {
    const attention = reduced ? 0 : Math.sin(t * 2.2) * 0.9 + clamp(input) * 1.3;
    p.head.angle = 5 + attention + arrival * 2;
    p.head.x = 3;
    p.head.y = 2 - clamp(input) * 2;
    p.topScreen.angle = -1 - attention * 0.35;
    p.leftEar.x = -1 - clamp(input) * 2;
    p.rightEar.x = 1 + clamp(input) * 2;
    p.leftEar.angle = -1.5;
    p.rightEar.angle = 1.5;
  } else if (state === 'THINKING') {
    const ponder = reduced ? 0 : Math.sin(t * 1.5) * 1.8 + glance;
    p.head.angle = -8 + ponder;
    p.head.y = -3 + (reduced ? 0 : Math.sin(t * 1.5 + 0.8) * 1.2);
    p.topScreen.angle = -2 - ponder * 0.45;
  } else if (state === 'SPEAKING') {
    const loud = clamp(output);
    p.head.angle = Math.sin(t * 3.4) * (0.9 + loud * 3.2);
    p.head.y = -loud * 3 + (reduced ? 0 : Math.sin(t * 6.8) * loud * 1.4);
    p.head.sx = p.head.sy = 1 + loud * 0.012;
    p.topScreen.angle = -Math.sin(t * 3.4 + 0.5) * loud * 1.2;
    p.mouth.sy = 0.1 + loud * 1.15;
    p.mouth.sx = 0.9 + loud * 0.15;
    p.leftEar.angle = -loud;
    p.rightEar.angle = loud;
  } else if (state === 'INTERRUPT') {
    p.root.x = reduced ? 0 : Math.sin(t * 23) * Math.max(0, 1 - t * 2) * 3;
    p.head.angle = -3 - arrival * 5;
    p.head.y = -2 - Math.abs(arrival) * 3;
  } else if (state === 'ERROR') {
    p.head.angle = 3;
    p.head.y = 3;
  }
  return p;
}

const svgNamespace = 'http://www.w3.org/2000/svg';
const audioParts = {
  microphone: {
    bone: 'rightEar',
    hitArea: [344, 243, 62, 94],
    paths: `
      <path class="inlay-track" transform="translate(374 289) rotate(11)" d="M0-34a14 34 0 1 0 0 68a14 34 0 1 0 0-68"/>
      <path data-when="allowed" transform="translate(374 289) rotate(11)" d="M0-34A14 34 0 0 1 0 34 M-5 31.75A14 34 0 0 1-5-31.75"/>
      <path data-when="muted" transform="translate(374 289) rotate(11)" d="M0-34A14 34 0 0 1 12.12-17 M12.12 17A14 34 0 0 1 0 34"/>
      <path data-when="blocked" transform="translate(374 289) rotate(11)" d="M0-34A14 34 0 0 1 10-24 M14 9A14 34 0 0 1 0 34 M7 3l7-9"/>
      <path data-when="unknown" transform="translate(374 289) rotate(11)" d="M13-7v7"/>`,
  },
  speaker: {
    bone: 'mouth',
    hitArea: [111, 303, 120, 53],
    paths: `
      <path data-when="allowed" d="M128 326v5 M142 323v10 M156 320v14 M170 318v17 M184 320v14 M198 323v10 M212 326v5"/>
      <path data-when="muted" d="M139 329h23 M179 329h23"/>
      <path data-when="blocked" d="M133 330h25 M183 330h25 M163 339l16-20"/>
      <path data-when="unknown" d="M151 329h2 M169 329h2 M187 329h2"/>`,
  },
};

export function mountAudioInlays(robot, buttons) {
  const svg = robot.querySelector('svg');
  if (!svg) return;
  svg.removeAttribute('aria-hidden');
  const equalizer = svg.querySelector('[data-part="equalizer"]');
  equalizer.setAttribute('transform', 'translate(-18 0) translate(188 332) scale(1.35 1.15) translate(-188 -332)');
  for (const bar of equalizer.children) bar.setAttribute('width', '6.5');

  for (const [key, part] of Object.entries(audioParts)) {
    const layer = document.createElementNS(svgNamespace, 'g');
    layer.dataset.inlay = key;
    layer.innerHTML = part.paths;
    const slot = document.createElementNS(svgNamespace, 'foreignObject');
    ['x', 'y', 'width', 'height'].forEach((attr, i) => slot.setAttribute(attr, part.hitArea[i]));
    const button = buttons[key];
    button.classList.add('audio-status-icon');
    slot.append(button);
    layer.append(slot);
    // 耳罩和面屏是原图的一部分，指示层随头部一起移动。
    svg.querySelector(`[data-bone="${part.bone}"]`).after(layer);
    button.hidden = false;
  }

  if (buttons.connection) {
    const slot = document.createElementNS(svgNamespace, 'foreignObject');
    slot.setAttribute('data-error-action', '');
    slot.setAttribute('x', '175');
    slot.setAttribute('y', '70');
    slot.setAttribute('width', '70');
    slot.setAttribute('height', '68');
    buttons.connection.classList.add('audio-status-icon');
    slot.append(buttons.connection);
    svg.querySelector('[data-bone="topScreen"]').append(slot);
    buttons.connection.hidden = false;
  }
}

export class RobotRig {
  constructor(host) {
    this.host = host;
    this.state = 'OFFLINE';
    this.output = this.input = this.smoothedOutput = this.smoothedInput = 0;
    this.elapsed = 0;
    this.disposed = false;
    this.motion = matchMedia('(prefers-reduced-motion: reduce)');
    this.visible = () => {
      cancelAnimationFrame(this.frame);
      this.last = undefined;
      if (!document.hidden && !this.disposed) this.frame = requestAnimationFrame(this.tick);
    };
    this.tick = (now) => {
      if (this.disposed || document.hidden) return;
      const dt = this.last === undefined ? 1 / 60 : Math.min((now - this.last) / 1000, 0.05);
      this.last = now;
      this.elapsed += dt;
      const follow = 1 - Math.exp(-dt * 17);
      this.smoothedOutput += (this.output - this.smoothedOutput) * follow;
      this.smoothedInput += (this.input - this.smoothedInput) * follow;
      const target = poseAt(
        this.state,
        this.elapsed,
        this.smoothedOutput,
        this.smoothedInput,
        this.motion.matches,
      );
      if (this.state === 'SPEAKING' && this.host.dataset.speaker === 'allowed')
        target.mouth.sy = Math.max(0.55, target.mouth.sy);
      const mix = this.motion.matches ? 1 : 1 - Math.exp(-dt * 11);
      for (const [name, bone] of this.bones) {
        const current = this.pose[name],
          next = target[name];
        for (const key of Object.keys(current)) current[key] += (next[key] - current[key]) * mix;
        const [x, y] = pivots[name];
        bone.setAttribute(
          'transform',
          `translate(${current.x} ${current.y}) translate(${x} ${y}) rotate(${current.angle}) scale(${current.sx} ${current.sy}) translate(${-x} ${-y})`,
        );
      }
      for (const effect of this.effects) {
        const t = this.motion.matches ? 0 : this.elapsed;
        const phase = Number(effect.dataset.phase ?? 0);
        if (effect.dataset.effect === 'thought') {
          effect.style.opacity = String(
            this.motion.matches ? 0.75 : 0.3 + (Math.sin(t * 3.5 - phase) + 1) * 0.35,
          );
          effect.setAttribute(
            'transform',
            `translate(0 ${this.motion.matches ? 0 : -Math.sin(t * 3.5 - phase) * 3})`,
          );
        } else if (effect.dataset.effect === 'listen') {
          const wave = this.motion.matches ? 0.5 : (t * 0.9 + phase) % 1;
          effect.style.opacity = String((1 - wave) * (0.35 + this.smoothedInput * 0.65));
          // Draw outward from the head, leaving the base anchored at its centre.
          effect.setAttribute(
            'transform',
            `translate(204 280) scale(${1 + wave * 0.07}) translate(-204 -280)`,
          );
        } else if (effect.dataset.effect === 'eye') {
          effect.style.opacity = String(
            this.motion.matches
              ? 0.3
              : 0.2 + (Math.sin(t * 2.1) + 1) * 0.18 + this.smoothedOutput * 0.2,
          );
        }
      }
      for (const [i, bar] of this.screenBars.entries()) {
        const t = this.motion.matches ? 0 : this.elapsed;
        bar.style.opacity = String(0.25 + (Math.sin(t * 3.5 - i * 0.9) + 1) * 0.3);
      }
      if (this.equalizer)
        for (const [i, bar] of [...this.equalizer.children].entries()) {
          const height = 3 + this.smoothedOutput * (14 + Math.sin(this.elapsed * 13 + i) * 7);
          bar.setAttribute('height', String(height));
          bar.setAttribute('y', String(332 - height));
        }
      this.frame = requestAnimationFrame(this.tick);
    };
    this.ready = this.mount();
  }
  async mount() {
    const response = await fetch(new URL('./robot-rig.svg', import.meta.url));
    if (!response.ok) throw new Error('数字人动画资源加载失败');
    const xml = new DOMParser().parseFromString(await response.text(), 'image/svg+xml');
    if (xml.querySelector('parsererror')) throw new Error('数字人动画资源格式错误');
    if (this.disposed) return;
    this.svg = document.importNode(xml.documentElement, true);
    // Unique definition IDs allow several independently posed rigs in the preview.
    const prefix = `rig-${Math.random().toString(36).slice(2, 9)}-`;
    const ids = new Map(
      [...this.svg.querySelectorAll('[id]')].map((el) => [el.id, prefix + el.id]),
    );
    for (const el of [this.svg, ...this.svg.querySelectorAll('*')])
      for (const attr of [...el.attributes]) {
        let value = attr.value;
        if (attr.name === 'id') value = ids.get(value) ?? value;
        if ((attr.name === 'href' || attr.name === 'xlink:href') && value.startsWith('#'))
          value = '#' + (ids.get(value.slice(1)) ?? value.slice(1));
        value = value.replace(/url\(#([^)]+)\)/g, (_, id) => `url(#${ids.get(id) ?? id})`);
        if (value !== attr.value) el.setAttribute(attr.name, value);
      }
    this.bones = new Map(
      [...this.svg.querySelectorAll('[data-bone]')].map((el) => [el.dataset.bone, el]),
    );
    this.pose = poseAt('OFFLINE', 0);
    this.layers = [...this.svg.querySelectorAll('[data-show]')];
    this.effects = [...this.svg.querySelectorAll('[data-effect]')];
    this.screenBars = [...this.svg.querySelectorAll('[data-screen-bar]')];
    this.equalizer = this.svg.querySelector('[data-part="equalizer"]');
    this.host.replaceChildren(this.svg);
    this.host.setAttribute('aria-busy', 'false');
    this.applyState();
    document.addEventListener('visibilitychange', this.visible);
    this.frame = requestAnimationFrame(this.tick);
  }
  applyState() {
    this.host.dataset.state = this.state;
    this.host.setAttribute('aria-label', `小能：${labels[this.state]}`);
    this.host.style.setProperty('--signal', colors[this.state]);
    for (const layer of this.layers ?? [])
      layer.style.display = layer.dataset.show.split(' ').includes(this.state) ? '' : 'none';
    if (!this.svg) return;
    this.svg.querySelector('[data-bone="mouth"]').style.display =
      this.state === 'SPEAKING' ? '' : 'none';
    this.svg.style.filter = this.state === 'OFFLINE' ? 'saturate(.6) brightness(.85)' : '';
  }
  setState(state) {
    if (this.disposed) return;
    const next = AVATAR_STATES.includes(state) ? state : 'IDLE';
    if (next === this.state) return;
    // SDK 可在同一帧发出 INTERRUPT → IDLE/LISTENING。给收势保留一个可辨认的瞬间，
    // 只延长视觉反馈，不延迟停止音频；新回答、断线和错误仍立即切换。
    if (
      this.state === 'INTERRUPT' &&
      ['IDLE', 'LISTENING', 'CANDIDATE'].includes(next) &&
      performance.now() < this.holdUntil
    ) {
      this.pendingState = next;
      clearTimeout(this.releaseTimer);
      this.releaseTimer = setTimeout(() => {
        const pending = this.pendingState;
        this.pendingState = undefined;
        this.setState(pending);
      }, this.holdUntil - performance.now());
      return;
    }
    clearTimeout(this.releaseTimer);
    this.pendingState = undefined;
    this.holdUntil = next === 'INTERRUPT' ? performance.now() + 650 : 0;
    this.state = next;
    this.elapsed = 0;
    if (next !== 'SPEAKING') this.output = 0;
    if (!['LISTENING', 'CANDIDATE'].includes(next)) this.input = 0;
    this.applyState();
  }
  setOutputLevel(level) {
    this.output = clamp(level);
  }
  setInputLevel(level) {
    this.input = clamp(level);
  }
  destroy() {
    this.disposed = true;
    clearTimeout(this.releaseTimer);
    cancelAnimationFrame(this.frame);
    document.removeEventListener('visibilitychange', this.visible);
  }
}
