const caption = document.getElementById('speechCaption');
let captionsEnabled = localStorage.getItem('chaobao.captions') !== '0';
let captionTimer;
let captionQueue = [];
let currentCaption;
function renderCaption() {
  caption.textContent = (currentCaption?.text ?? '').replace(/<cite\b[^>]*>[\s\S]*?<\/cite>/giu, '').replace(/<cite\b[\s\S]*$/giu, '');
  caption.hidden = !captionsEnabled || !caption.textContent;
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
    if (event.type === 'ack') {
      clearCaption();
      captionQueue.push({ text: event.text, durationMs: Math.max(1000, event.text.length * 250) });
      advanceCaption();
    }
    if (event.type === 'utterance') {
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
