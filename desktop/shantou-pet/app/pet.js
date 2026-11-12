const desktop = window.petDesktop;
let voice = false,
  dragging = false,
  ignore,
  start,
  moved = false;
const stage = document.querySelector('.stage');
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
  const interactive = dragging || !!event.target.closest('.stage, .hint, .pet-controls');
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
  if (event.button !== 0 || event.target.closest('.audio-status-icon, .audio-status-details'))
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
const settings = await desktop.getSettings();
document.documentElement.style.setProperty('--pet-scale', settings.scale);
if (settings.autoListen && settings.microphoneGranted) command('enable');
