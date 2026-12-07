import { hasAnswerTable, renderAnswerContent } from '/desktop/answer-content.js';
import { mountToolCard } from '/desktop/tool-card.js';

const captionText = text => text.replace(/<cite\b[^>]*>[\s\S]*?<\/cite>/giu, '').replace(/<cite\b[\s\S]*$/giu, '');
const spokenHighlight = 'shantou-spoken-caption';

function textRange(element, start, end) {
  const range = document.createRange();
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let node, offset = 0; (node = walker.nextNode());) {
    const next = offset + node.length;
    if (start >= offset && start < next) range.setStart(node, start - offset);
    if (end > offset && end <= next) {
      range.setEnd(node, end - offset);
      return range.collapsed ? null : range;
    }
    offset = next;
  }
  return null;
}

/** 同一次唤醒的连续问答保留显示；重新唤醒、自动收起或静默切屏时清空。 */
export function mountChatDialogue(speechCaption, onDismiss) {
  const dialogue = document.createElement('section');
  dialogue.className = 'pet-dialogue chat-dialogue';
  dialogue.hidden = true;
  dialogue.setAttribute('aria-label', '与小能的对话');
  dialogue.innerHTML = `
    <div class="pet-dialogue-frame" aria-hidden="true"></div>
    <div class="pet-dialogue-sweep" aria-hidden="true"></div>
    <header class="chat-heading"><span>小能 · 语音对话</span><span class="chat-activity"></span></header>
    <div class="pet-dialogue-copy" role="log" aria-label="对话记录" aria-live="polite" tabindex="0"></div>
    <button class="chat-latest" type="button" hidden>回到最新对话 ↓</button>`;
  document.body.append(dialogue);
  const copy = dialogue.querySelector('.pet-dialogue-copy');
  const activity = dialogue.querySelector('.chat-activity');
  const latest = dialogue.querySelector('.chat-latest');
  // 透明画布留在屏幕内，头像贴边时把对话移到有空间的一侧。
  function placeDialogue() {
    const stage = document.querySelector('.stage');
    if (!stage) return;
    const rootStyle = getComputedStyle(document.documentElement);
    const scale = Number(rootStyle.getPropertyValue('--pet-scale')) || 1;
    const preferredWidth = Number(rootStyle.getPropertyValue('--pet-dialogue-width')) || 800;
    const w = innerWidth / scale, h = innerHeight / scale;
    const rect = stage.getBoundingClientRect();
    const x = rect.left / scale, y = rect.top / scale, right = rect.right / scale;
    const leftSpace = x - 22, rightSpace = w - right - 22;
    const left = leftSpace >= rightSpace;
    const width = Math.min(Math.max(0, w - 32), Math.max(100, Math.min(preferredWidth, left ? leftSpace : rightSpace)));
    dialogue.style.width = `${width}px`;
    dialogue.style.left = `${Math.max(16, Math.min(left ? x - width : right, w - width - 16))}px`;
    dialogue.style.maxHeight = `${Math.max(120, h - 64)}px`;
    dialogue.style.minHeight = `${Math.min(240, Math.max(120, h - 64))}px`;
    const height = dialogue.getBoundingClientRect().height / scale;
    const top = Math.max(16, Math.min(y - 10, h - 40 - height));
    Object.assign(dialogue.style, { top: `${top}px`, bottom: 'auto', transform: 'none' });
  }
  const layoutResize = new ResizeObserver(placeDialogue);
  layoutResize.observe(dialogue);
  addEventListener('avatar-placement', placeDialogue);
  addEventListener('resize', placeDialogue);
  placeDialogue();
  // 原头像仍在这里更新唤醒应答的播放字幕；观察它，但不用逐句字幕覆盖对话。
  const legacy = document.createElement('div');
  legacy.hidden = true;
  speechCaption.parentElement.replaceWith(legacy);
  legacy.append(speechCaption);
  const rows = [];
  const ignoredTurns = new Set();
  function ignoreTurn(turnId) {
    if (turnId) ignoredTurns.add(turnId);
    if (ignoredTurns.size > 64) ignoredTurns.delete(ignoredTurns.values().next().value);
  }
  let userRow, assistantRow, state = 'IDLE', follow = true;
  let voice = false, spokenRow, spokenPosition;
  let enabled = localStorage.getItem('chaobao.captions') !== '0';
  let dismissed = true, timer, frame, alive = true, lastAck = '';
  // 静默切屏（PLAY_VIDEO/OPEN_DOCUMENT）：临时隐藏对话面板，但不改字幕偏好，恢复后也不主动把旧内容盖回视频。
  let silent = false, awaitingQuestion = false;
  let dismissReady = false, dismissDelay = 15000, dismissEpoch = 0;
  function cancelDismiss() {
    clearTimeout(timer);
    timer = undefined;
    dismissReady = false;
    dismissEpoch++;
  }
  const nearEnd = () => copy.scrollHeight - copy.clientHeight - copy.scrollTop <= 28;
  const syncLatest = () => {
    latest.hidden = follow || dialogue.hidden;
    latest.textContent = spokenPosition ? '回到跟读 ↓' : '回到最新对话 ↓';
  };
  function currentRange() {
    const { start, end } = spokenPosition;
    const sentence = captionText(spokenRow.text.slice(start, end));
    if (!sentence.trim()) return null;
    if (!spokenRow.element.classList.contains('has-table')) {
      const base = captionText(spokenRow.text.slice(0, start)).length;
      return textRange(spokenRow.body, base, base + sentence.length);
    }
    // 表格单独渲染。只定位能唯一匹配的正文，避免把高亮落到错误的单元格。
    const plain = sentence.replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, '$1$2').trim();
    const paragraphs = [...spokenRow.body.querySelectorAll(':scope > p')].filter(p => p.textContent.includes(plain));
    if (paragraphs.length !== 1) return null;
    const [paragraph] = paragraphs;
    const index = paragraph.textContent.indexOf(plain);
    if (index !== paragraph.textContent.lastIndexOf(plain)) return null;
    return textRange(paragraph, index, index + plain.length);
  }
  function setSpokenPosition(position) {
    spokenPosition = position;
    if (position && assistantRow?.turnId === position.turnId) {
      spokenRow = assistantRow;
      spokenRow.spoken = true;
    }
    if (!position) {
      CSS.highlights?.delete(spokenHighlight);
      if (spokenRow) copy.scrollTo({ top: copy.scrollTop, behavior: 'instant' });
    }
    if (position && spokenRow?.turnId === position.turnId) scroll();
    else syncLatest();
  }
  function releaseSpokenRow() {
    spokenRow = undefined;
    setSpokenPosition(null);
  }
  function scroll(force = false) {
    if (force) follow = true;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      if (dialogue.hidden) {
        CSS.highlights?.delete(spokenHighlight);
      } else if (spokenRow && spokenPosition?.turnId === spokenRow.turnId && spokenPosition.end <= spokenRow.text.length) {
        const range = currentRange();
        if (range) {
          CSS.highlights?.set(spokenHighlight, new Highlight(range));
          if (follow) {
            const viewport = copy.getBoundingClientRect();
            const bounds = range.getBoundingClientRect();
            const firstLine = range.getClientRects()[0];
            const scale = viewport.height / (copy.offsetHeight || 1) || 1;
            const top = viewport.top + 12 * scale;
            const bottom = viewport.bottom - 24 * scale;
            let distance = 0;
            if (bounds.top < top || (bounds.height > bottom - top && firstLine?.bottom > bottom))
              distance = bounds.top - top;
            else if (bounds.height <= bottom - top && bounds.bottom > bottom)
              distance = bounds.bottom - bottom;
            if (Math.abs(distance) > 1) copy.scrollTo({
              top: copy.scrollTop + distance / scale,
              behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
            });
          }
        } else CSS.highlights?.delete(spokenHighlight);
      } else if (follow && (!spokenRow || force)) {
        copy.scrollTop = copy.scrollHeight;
      }
      syncLatest();
    });
  }
  function show() {
    dismissed = false;
    dialogue.hidden = silent || awaitingQuestion || !enabled;
    for (const row of rows) row.tools?.setVisible(enabled);
  }
  function updateActivity() {
    activity.textContent = { LISTENING: '正在听', THINKING: '思考中', SPEAKING: '回答中' }[state] ?? '';
    dialogue.dataset.state = state;
  }
  function disposeChart(row) {
    row.chartRequest = (row.chartRequest ?? 0) + 1;
    row.chart?.dispose();
    row.chart = undefined;
  }
  function remove(row) {
    if (spokenRow === row) releaseSpokenRow();
    row.tools?.destroy();
    disposeChart(row);
    row.element.remove();
    rows.splice(rows.indexOf(row), 1);
    if (userRow === row) userRow = undefined;
    if (assistantRow === row) assistantRow = undefined;
    if (!rows.length) {
      cancelDismiss();
      dialogue.hidden = true;
      dismissed = true;
      syncLatest();
    }
  }
  function trim() {
    while (rows.length > 32 || (rows.length > 2 && rows.reduce((n, r) => n + r.text.length, 0) > 60000))
      remove(rows[0]);
  }
  function create(role, label) {
    const element = document.createElement('article');
    element.className = `chat-message chat-message-${role}`;
    element.dataset.role = role;
    const name = document.createElement('div');
    name.className = 'chat-message-name';
    name.textContent = label;
    const bubble = document.createElement('div');
    bubble.className = 'chat-bubble';
    const body = document.createElement('div');
    body.className = 'chat-message-text';
    bubble.append(body);
    element.append(name, bubble);
    copy.append(element);
    const row = { element, name, bubble, body, role, text: '', complete: false };
    rows.push(row);
    trim();
    show();
    return row;
  }
  function write(row, text) {
    const clean = text.replace(/<cite\b[^>]*>[\s\S]*?<\/cite>/giu, '').replace(/<cite\b[\s\S]*$/giu, '');
    row.text = text;
    row.element.classList.toggle('has-answer', !!clean.trim() || !!row.chartData);
    row.body.classList.remove('chat-thinking');
    row.body.removeAttribute('aria-label');
    row.element.classList.remove('is-thinking');
    row.bubble.removeAttribute('aria-busy');
    if (row.role === 'assistant' && hasAnswerTable(clean)) renderAnswerContent(row.body, clean);
    else row.body.textContent = clean;
    row.element.classList.toggle('has-table', hasAnswerTable(clean));
    show();
    trim();
    scroll();
  }
  function thinking() {
    releaseSpokenRow();
    cancelDismiss();
    if (!assistantRow || assistantRow.complete) assistantRow = create('assistant', '小能');
    if (assistantRow.text) return;
    assistantRow.element.classList.add('is-thinking');
    assistantRow.bubble.setAttribute('aria-busy', 'true');
    assistantRow.body.className = 'chat-message-text chat-thinking';
    assistantRow.body.setAttribute('aria-label', '正在思考，请稍等');
    assistantRow.body.innerHTML = `<span class="chat-thinking-orb" aria-hidden="true"><i></i><i></i><i></i></span>
      <span class="chat-thinking-window" aria-hidden="true"><span class="chat-thinking-track">
        <span>正在思考，请稍等</span><span>正在思考，请稍等</span><span>正在思考，请稍等</span>
      </span></span><span class="chat-thinking-scan" aria-hidden="true"></span>`;
    show();
    scroll();
  }
  function answer(event) {
    if (event.turnId && ignoredTurns.has(event.turnId)) return;
    const known = event.turnId && rows.find(row => row.turnId === event.turnId);
    if (known?.complete) return;
    if (!assistantRow || (event.turnId && assistantRow.turnId && event.turnId !== assistantRow.turnId))
      assistantRow = create('assistant', '小能');
    if (event.turnId) assistantRow.turnId = event.turnId;
    return assistantRow;
  }
  async function openChart(row) {
    if (!row.chartData || !row.chartOpen || !enabled || dismissed) return;
    disposeChart(row);
    const request = row.chartRequest;
    try {
      const { mountAnswerChart } = await import('/desktop/answer-chart.js');
      if (!alive || request !== row.chartRequest || !row.element.isConnected || !row.chartOpen || !enabled) return;
      // 最多同时保留三个画布；旧图仍可点击重新打开。
      for (const old of rows.filter(r => r !== row && r.chart).slice(0, -2)) {
        disposeChart(old);
        old.chartOpen = false;
        old.chartPanel.hidden = true;
        old.chartButton.textContent = '查看图表';
      }
      row.chart = mountAnswerChart(row.chartPanel, row.chartData);
      scroll();
    } catch (error) {
      if (request !== row.chartRequest) return;
      row.chartPanel.hidden = true;
      row.chartButton.textContent = '重新加载图表';
      row.chartOpen = false;
      console.warn('回答图表无法显示', error);
    }
  }
  function attachChart(row, data) {
    row.chartError?.remove();
    row.chartError = undefined;
    row.element.classList.add('has-answer');
    row.chartData = data;
    if (!row.chartPanel) {
      row.chartButton = document.createElement('button');
      row.chartButton.className = 'chat-chart-toggle';
      row.chartButton.type = 'button';
      row.chartPanel = document.createElement('div');
      row.chartPanel.className = 'pet-dialogue-chart';
      row.chartPanel.setAttribute('role', 'img');
      row.bubble.append(row.chartButton, row.chartPanel);
      row.chartButton.addEventListener('click', () => {
        row.chartOpen = !row.chartOpen;
        row.chartPanel.hidden = !row.chartOpen;
        row.chartButton.textContent = row.chartOpen ? '收起图表' : '查看图表';
        if (row.chartOpen) void openChart(row);
        else disposeChart(row);
        scroll();
      });
    }
    row.chartPanel.setAttribute('aria-label', data.title);
    row.chartOpen = true;
    row.chartPanel.hidden = false;
    row.chartButton.textContent = '收起图表';
    void openChart(row);
  }
  function dismissLater() {
    clearTimeout(timer);
    timer = undefined;
    if (dismissed || !rows.length) return;
    const epoch = ++dismissEpoch;
    dismissReady = true;
    timer = setTimeout(() => {
      if (epoch !== dismissEpoch || !dismissReady) return;
      reset();
      onDismiss();
    }, dismissDelay);
  }
  function settleDialogue(row = rows.at(-1)) {
    dismissDelay = row?.chartData || (row && hasAnswerTable(row.text)) ? 30000 : 15000;
    dismissLater();
  }
  function stopThinking(interrupted = false) {
    if (!assistantRow || assistantRow.complete) return;
    if (assistantRow.tools) {
      assistantRow.tools.finish(interrupted ? 'cancelled' : 'finished');
      if (!assistantRow.text) {
        assistantRow.body.textContent = '';
        assistantRow.body.classList.remove('chat-thinking');
        assistantRow.bubble.removeAttribute('aria-busy');
        assistantRow.complete = true;
      }
    }
    if (!assistantRow.text && !assistantRow.tools) remove(assistantRow);
    else {
      if (interrupted) assistantRow.name.textContent = '小能 · 已打断';
      assistantRow.complete = true;
    }
  }
  copy.addEventListener('wheel', event => {
    if (event.deltaY < 0) follow = false;
    else if (event.deltaY > 0 && nearEnd()) follow = true;
    syncLatest();
  }, { passive: true });
  copy.addEventListener('scroll', () => {
    if (!spokenRow) follow = nearEnd();
    syncLatest();
  }, { passive: true });
  copy.addEventListener('touchstart', () => { follow = false; syncLatest(); }, { passive: true });
  for (const name of ['touchend', 'touchcancel'])
    copy.addEventListener(name, () => { if (!spokenRow) follow = nearEnd(); syncLatest(); }, { passive: true });
  copy.addEventListener('keydown', event => {
    if (['Home', 'PageUp', 'ArrowUp'].includes(event.key) || (event.key === ' ' && event.shiftKey)) follow = false;
    if (event.key === 'End') scroll(true);
    syncLatest();
  });
  latest.addEventListener('click', () => scroll(true));
  // 静止鼠标不影响收起；只有真实阅读操作才延长已经开始的计时。
  for (const name of ['pointerdown', 'wheel', 'keydown', 'touchstart'])
    dialogue.addEventListener(name, event => {
      if (event.isTrusted && dismissReady && !dialogue.hidden) dismissLater();
    }, { passive: true });
  const resize = new ResizeObserver(() => {
    for (const row of rows) row.chart?.resize();
    scroll();
  });
  resize.observe(copy);
  const observer = new MutationObserver(() => {
    const text = speechCaption.hidden ? '' : speechCaption.textContent.trim();
    if (!text) { lastAck = ''; return; }
    if (silent || awaitingQuestion) return;
    if (text === lastAck || state === 'THINKING' || state === 'SPEAKING') return;
    lastAck = text;
    // 唤醒短应答放在对话中，之后的逐句字幕不再替换它。
    const row = create('assistant', '小能');
    row.complete = true;
    write(row, text);
    if (state === 'IDLE') settleDialogue(row);
  });
  observer.observe(speechCaption, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
  function handle(event) {
    // 静默期间丢弃迟到内容；恢复后须等下一次真实聆听/唤醒，不能重放旧回答。
    if (silent && !['silent-switch', 'captions'].includes(event.type)) {
      ignoreTurn(event.turnId);
      return;
    }
    if (awaitingQuestion && !['silent-switch', 'captions'].includes(event.type)) {
      if (event.type === 'ack' || (event.type === 'state' && event.state === 'LISTENING'))
        awaitingQuestion = false;
      else { ignoreTurn(event.turnId); return; }
    }
    switch (event.type) {
      case 'silent-switch':
        silent = event.active === true;
        if (silent) {
          reset();
          state = 'IDLE';
          updateActivity();
          awaitingQuestion = true;
        }
        break;
      case 'ack':
        reset();
        break;
      case 'captions':
        enabled = event.enabled;
        dialogue.hidden = silent || awaitingQuestion || !enabled || dismissed;
        for (const row of rows) row.tools?.setVisible(enabled && !dismissed);
        if (!enabled) {
          CSS.highlights?.delete(spokenHighlight);
          for (const row of rows) disposeChart(row);
        }
        else if (!dismissed) { for (const row of rows) if (row.chartOpen) void openChart(row); scroll(); }
        syncLatest();
        break;
      case 'caption-position':
        if (!event.position || (assistantRow?.turnId === event.position.turnId && !assistantRow.complete))
          setSpokenPosition(event.position);
        break;
      case 'state': {
        const previous = state;
        state = event.state;
        updateActivity();
        if (state === 'LISTENING' && previous !== 'LISTENING') {
          releaseSpokenRow();
          cancelDismiss();
          stopThinking();
          userRow = assistantRow = undefined;
          follow = true;
        }
        if (state === 'SPEAKING' && voice && assistantRow && !assistantRow.complete)
          spokenRow = assistantRow;
        if (state === 'IDLE') setSpokenPosition(null);
        if (state === 'THINKING') thinking();
        if (state === 'IDLE' && previous === 'THINKING') stopThinking();
        if (state === 'IDLE' && previous !== 'IDLE' && !dismissReady) settleDialogue();
        break;
      }
      case 'transcript': {
        const text = event.text.trim();
        if (!text) {
          if (userRow && !userRow.complete) remove(userRow);
          break;
        }
        cancelDismiss();
        if (!userRow || (userRow.complete && assistantRow?.complete)) {
          releaseSpokenRow();
          userRow = create('user', '你说');
          assistantRow = undefined;
          follow = true;
        }
        userRow.name.textContent = event.final ? '你说' : '你说 · 识别中';
        userRow.complete = event.final;
        write(userRow, text);
        break;
      }
      case 'delta': {
        const row = answer(event);
        if (!row) break;
        cancelDismiss();
        if (voice && !spokenRow) spokenRow = row;
        row.fromDeltas = true;
        write(row, row.text + event.text);
        break;
      }
      case 'tool': {
        if (event.turnId && ignoredTurns.has(event.turnId)) break;
        const completed = event.turnId && rows.find(row => row.turnId === event.turnId && row.complete);
        if (completed) {
          completed.tools?.update(event);
          break; // 迟到的工具状态不能取消自动收起，也不能重新打开历史对话。
        }
        if (state === 'IDLE') break;
        const row = answer(event);
        if (!row) break;
        cancelDismiss();
        if (!row.tools) row.tools = mountToolCard(row.bubble, scroll);
        row.tools.update(event);
        row.tools.setVisible(enabled);
        show();
        scroll();
        break;
      }
      case 'utterance': {
        const row = answer(event);
        if (!row) break;
        if (voice) spokenRow = row;
        if (row.fromDeltas) break;
        cancelDismiss();
        const offset = Number.isInteger(event.offset) && event.offset >= 0 ? Math.min(event.offset, row.text.length) : row.text.length;
        write(row, row.text.slice(0, offset) + event.text + row.text.slice(offset + event.text.length));
        break;
      }
      case 'chart': {
        const row = answer(event);
        if (!row || row.chartData) break;
        cancelDismiss();
        attachChart(row, event.chart);
        show();
        scroll();
        break;
      }
      case 'chart-error': {
        const row = answer(event);
        if (!row || row.chartData) break;
        row.element.classList.add('has-answer');
        if (!row.chartError) {
          row.chartError = document.createElement('details');
          row.chartError.className = 'chat-chart-error';
          const summary = document.createElement('summary');
          summary.textContent = '图表暂不可用（查看原因）';
          row.chartErrorReason = document.createElement('p');
          row.chartError.append(summary, row.chartErrorReason);
          row.bubble.append(row.chartError);
        }
        row.chartErrorReason.textContent = event.reason;
        console.warn('回答图表解析失败', event.code, event.reason);
        show();
        scroll();
        break;
      }
      case 'done': {
        const row = answer(event);
        if (!row) break;
        // 播报结束后退出跟读定位，否则仍会停留在正文最后一句、挡住下方图表。
        releaseSpokenRow();
        write(row, event.text);
        row.complete = true;
        row.tools?.finish('finished');
        if (event.chart && !row.chartData) {
          releaseSpokenRow();
          attachChart(row, event.chart);
        }
        settleDialogue(row);
        scroll(true);
        break;
      }
      case 'interrupted':
        setSpokenPosition(null);
        ignoreTurn(event.turnId);
        stopThinking(true);
        settleDialogue();
        break;
      case 'error': {
        releaseSpokenRow();
        assistantRow?.tools?.finish('failed');
        stopThinking();
        const row = create('system', '提示');
        write(row, event.message);
        settleDialogue(row);
        break;
      }
    }
  }
  function reset() {
    releaseSpokenRow();
    cancelDismiss();
    cancelAnimationFrame(frame);
    for (const row of [...rows]) {
      ignoreTurn(row.turnId);
      remove(row);
    }
    userRow = assistantRow = undefined;
    dialogue.hidden = true;
    dismissed = true;
    follow = true;
    lastAck = '';
    syncLatest();
  }
  return { dialogue, handle, reset, setVoice(enabled) { voice = enabled; }, destroy() {
    layoutResize.disconnect();
    removeEventListener('avatar-placement', placeDialogue);
    removeEventListener('resize', placeDialogue);
    alive = false; observer.disconnect(); resize.disconnect(); reset(); dialogue.remove(); legacy.remove();
  } };
}
