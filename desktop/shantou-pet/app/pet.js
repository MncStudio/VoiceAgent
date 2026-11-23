const desktop = window.petDesktop;
let voice = false,
  dragging = false,
  ignore,
  start,
  moved = false;
const stage = document.querySelector('.stage');
const dialogue = document.createElement('section');
dialogue.className = 'pet-dialogue';
dialogue.innerHTML = `
  <div class="pet-dialogue-copy">
    <p id="pet-dialogue-text" role="status" aria-live="polite"></p>
  </div>`;
const dialogueCopy = dialogue.querySelector('.pet-dialogue-copy');
const speechCaption = document.getElementById('speechCaption');
const speechBubble = speechCaption.parentElement;
dialogueCopy.append(speechCaption);
speechBubble.remove();
document.body.append(dialogue);
const dialogueText = document.getElementById('pet-dialogue-text');
let listening = false;
let spokenAnswer = false;
let interactionId;
let captionsEnabled = localStorage.getItem('chaobao.captions') !== '0';
function showDialogue(text, speaker = '') {
  dialogueText.dataset.speaker = speaker;
  dialogueText.textContent = text.trim();
  dialogueCopy.scrollTop = 0;
}
addEventListener('avatar-dialogue', ({ detail: event }) => {
  switch (event.type) {
    case 'captions':
      captionsEnabled = event.enabled;
      if (!captionsEnabled) showDialogue('');
      break;
    case 'state':
      if (listening && event.state === 'IDLE') showDialogue('');
      listening = event.state === 'LISTENING';
      break;
    case 'voice-point':
      if (event.status === 'sent' || event.status === 'failed') {
        if (interactionId !== event.id) break;
      } else {
        interactionId = event.id;
      }
      desktop.recordInteraction(event);
      break;
    case 'transcript':
      if (event.final && event.text.trim()) {
        interactionId = undefined;
        desktop.recordInteraction({ text: event.text });
      }
      if (captionsEnabled) showDialogue(event.text, event.final ? '你说' : '你说 · 识别中');
      spokenAnswer = false;
      break;
    case 'utterance':
      spokenAnswer = true;
      showDialogue('');
      break;
    case 'done':
      if (!spokenAnswer && captionsEnabled) showDialogue(event.text, '小能回答');
      break;
    case 'interrupted':
      showDialogue('');
      break;
    case 'error':
      showDialogue(event.message, '提示');
      break;
  }
});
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
  if (!voice) showDialogue('');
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
  const interactive = dragging || !!event.target.closest('.stage, .pet-dialogue, .pet-controls');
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
const settings = await desktop.getSettings();
document.documentElement.style.setProperty('--pet-scale', settings.scale);
if (settings.autoListen && settings.microphoneGranted) command('enable');
