import { mountChatDialogue } from '/desktop/chat-dialogue.js';

const desktop = window.petDesktop;
let voice = false, dragging = false, ignore, start, moved = false;
const settings = await desktop.getSettings();
const stage = document.querySelector('.stage');
const conversation = mountChatDialogue(document.getElementById('speechCaption'), () => {
  dispatchEvent(new Event('avatar-clear-context'));
});
const { dialogue } = conversation;
let interactionId;
addEventListener('avatar-dialogue', ({ detail: event }) => {
  if (event.type === 'voice-point') {
    if (event.status === 'sent' || event.status === 'failed') {
      if (interactionId !== event.id) return;
    } else interactionId = event.id;
    desktop.recordInteraction(event);
  } else if (event.type === 'transcript' && event.final && event.text.trim()) {
    interactionId = undefined;
    desktop.recordInteraction({ text: event.text });
  }
  conversation.handle(event);
});
addEventListener('pagehide', () => conversation.destroy(), { once: true });
const controls = document.createElement('div');
controls.className = 'pet-controls';
controls.innerHTML = `
  <button type="button" id="pet-mic" aria-label="开启麦克风" title="开启麦克风" aria-pressed="false"><svg viewBox="0 0 24 24"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8"/></svg></button>
  <button type="button" id="pet-settings" aria-label="服务设置" title="服务设置"><svg viewBox="0 0 24 24"><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/></svg></button>
  <button type="button" id="pet-menu" aria-label="更多操作" title="更多操作"><svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg></button>`;
document.body.append(controls);
const mic = document.getElementById('pet-mic');
function command(value) {
  dispatchEvent(
    new Event(
      `avatar-${value === 'enable' ? 'enable-voice' : value === 'disable' ? 'disable-voice' : 'stop'}`,
    ),
  );
}
mic.addEventListener('click', () => command(voice ? 'disable' : 'enable'));
document.getElementById('pet-settings').addEventListener('click', () => desktop.openSettings());
document.getElementById('pet-menu').addEventListener('click', () => desktop.openMenu());
addEventListener('avatar-voice-pending', (event) => {
  mic.disabled = event.detail;
});
addEventListener('avatar-voice', (event) => {
  voice = event.detail;
  conversation.setVoice(voice);
  if (!voice) {
    conversation.reset();
  }
  mic.setAttribute('aria-pressed', String(voice));
  const text = voice ? '关闭麦克风' : '开启麦克风';
  mic.setAttribute('aria-label', text);
  mic.title = text;
  desktop.voiceChanged(voice);
});
desktop.onVoiceCommand(command);
document.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  desktop.openMenu();
});
document.addEventListener('mousemove', (event) => {
  const interactive =
    settings.linux || dragging || !!event.target.closest('.stage, .pet-dialogue, .pet-controls');
  document.body.classList.toggle('interactive', interactive);
  const next = !interactive;
  if (ignore !== next) {
    ignore = next;
    desktop.passthrough(next);
  }
});
document.addEventListener('mouseleave', () => {
  if (!dragging) {
    document.body.classList.remove('interactive');
    ignore = true;
    desktop.passthrough(true);
  }
});
stage.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || event.target.closest('button, .audio-status-details'))
    return;
  start = { x: event.screenX, y: event.screenY };
  moved = false;
  dragging = true;
  stage.classList.add('dragging');
  stage.setPointerCapture(event.pointerId);
  desktop.beginDrag();
});
stage.addEventListener('pointermove', (event) => {
  if (!dragging) return;
  if (Math.abs(event.screenX - start.x) + Math.abs(event.screenY - start.y) > 5) moved = true;
  if (moved) desktop.move();
});
const end = () => {
  if (dragging) {
    dragging = false;
    stage.classList.remove('dragging');
    desktop.endDrag();
  }
};
stage.addEventListener('pointerup', end);
stage.addEventListener('pointercancel', end);
stage.addEventListener('lostpointercapture', end);
document.documentElement.style.setProperty('--pet-scale', settings.scale);
document.documentElement.style.setProperty('--pet-dialogue-width', settings.dialogueWidth);
let avatarPlacement = settings.placement;
function placeAvatar(value = avatarPlacement) {
  if (!value) return;
  avatarPlacement = value;
  if (Number.isFinite(value.dialogueWidth))
    document.documentElement.style.setProperty('--pet-dialogue-width', value.dialogueWidth);
  const scale = settings.scale;
  const width = Math.min(value.width, innerWidth) / scale;
  const height = Math.min(value.height, innerHeight) / scale;
  const x = Math.max(0, Math.min(value.x / scale, innerWidth / scale - width));
  const y = Math.max(0, Math.min(value.y / scale, innerHeight / scale - height));
  Object.assign(stage.style, {
    left: `${x}px`, top: `${y}px`, right: 'auto', bottom: 'auto',
    width: `${width}px`, height: `${height}px`,
  });
  Object.assign(controls.style, {
    left: `${Math.max(4, x + width - controls.offsetWidth - 12)}px`,
    top: `${y + 6}px`, right: 'auto', bottom: 'auto',
  });
  dispatchEvent(new Event('avatar-placement'));
}
const stopPlacement = desktop.onPlacement(placeAvatar);
addEventListener('pagehide', stopPlacement, { once: true });
function fitViewport() {
  document.documentElement.style.setProperty('--pet-width', `${innerWidth / settings.scale}px`);
  document.documentElement.style.setProperty('--pet-height', `${innerHeight / settings.scale}px`);
  placeAvatar();
}
fitViewport();
addEventListener('resize', fitViewport);
if (settings.linux) {
  // X11 cannot forward hover events through an ignored window. Shape it around
  // the visible controls, robot and dialogue so those regions remain clickable.
  const regions = [
    ...stage.querySelectorAll('.robot, .baseWrap, .audio-status-details, .conversation-status'),
    controls,
    dialogue,
  ];
  const updateShape = () => {
    const rects = [];
    for (const region of regions) {
      const rect = region.getBoundingClientRect();
      const x = Math.max(0, Math.floor(rect.left));
      const y = Math.max(0, Math.floor(rect.top));
      const width = Math.min(innerWidth, Math.ceil(rect.right)) - x;
      const height = Math.min(innerHeight, Math.ceil(rect.bottom)) - y;
      if (width > 0 && height > 0) rects.push({ x, y, width, height });
    }
    desktop.windowShape(rects);
  };
  const observer = new ResizeObserver(updateShape);
  for (const region of regions) observer.observe(region);
  addEventListener('resize', updateShape);
  addEventListener('avatar-placement', updateShape);
  addEventListener('pagehide', () => {
    observer.disconnect();
    removeEventListener('avatar-placement', updateShape);
  }, { once: true });
  updateShape();
}
if (settings.autoListen && settings.microphoneGranted) command('enable');
