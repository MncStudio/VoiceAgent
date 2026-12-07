const $ = (id) => document.getElementById(id);
const baseUrl = (new URLSearchParams(location.search).get('baseUrl') ?? '').replace(/\/+$/u, '');
const sso = (path) => `${baseUrl}/api/qa/sso${path}`;
const auth = { enabled: false, user: null };
let authBlocked = false;
const form = $('chat-form'),
  input = $('question'),
  messages = $('messages');
const conversation = $('conversation'),
  welcome = $('welcome');
let rounds = [],
  active;

const avatarLink = new URL('../ai-avatar/', location.href);
if (baseUrl) avatarLink.searchParams.set('baseUrl', baseUrl);
$('avatar-link').href = avatarLink.href;

function inputChanged() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(150, Math.max(54, input.scrollHeight))}px`;
  $('count').textContent = `${input.value.length} / 2000`;
  $('send').disabled = !!active || !input.value.trim();
}
function error(text = '') {
  $('error').textContent = text;
  $('error').hidden = !text;
}
function cleanUrl() {
  const params = new URLSearchParams(location.search);
  for (const key of ['code', 'state', 'sso_error', 'sso_msg']) params.delete(key);
  const query = params.toString();
  history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
}
async function requestJson(url, init) {
  try {
    const response = await fetch(url, { credentials: 'same-origin', ...init });
    const result = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, result };
  } catch {
    return { ok: false, status: 0, result: null };
  }
}
function setUser(user) {
  auth.user = user;
  $('account-name').textContent = user.name || user.account || '已登录';
  $('account').title = user.account || '';
  $('account').hidden = false;
}
function blockAuth(text) {
  authBlocked = true;
  input.disabled = true;
  $('send').disabled = true;
  error(text);
}
/**
 * 门户单点登录：带 code 先换本服务登录态，没登录整页跳统一认证。
 * 服务端没开（展厅/桌面）或跨域接入时保持原样，不能把页面锁死。
 */
async function initAuth() {
  if (baseUrl) {
    try {
      if (new URL(baseUrl, location.href).origin !== location.origin) return;
    } catch {
      return;
    }
  }
  const params = new URLSearchParams(location.search);
  const callbackCode = params.get('code');
  const callbackState = params.get('state') ?? '';
  const callbackError = params.get('sso_error');
  const callbackMessage = params.get('sso_msg') ?? '';
  if (callbackCode || callbackError) cleanUrl();
  const status = await requestJson(sso('/status'));
  if (!status.ok || !status.result?.enabled) return;
  auth.enabled = true;
  if (callbackError) {
    blockAuth(callbackMessage || '统一认证登录失败，请关闭页面后从门户重新进入。');
    return;
  }
  if (callbackCode) {
    const { ok, result } = await requestJson(sso('/callback'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: callbackCode, state: callbackState }),
    });
    if (!ok || !result?.user) {
      blockAuth(result?.error || '统一认证登录失败，请关闭页面后从门户重新进入。');
      return;
    }
    setUser(result.user);
    return;
  }
  if (status.result.user) {
    setUser(status.result.user);
    return;
  }
  location.replace(sso('/login'));
}
const authReady = initAuth().catch(() => {});
function scroll(force = false) {
  if (force || conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 180)
    conversation.scrollTop = conversation.scrollHeight;
}
function busy(value) {
  $('send').hidden = value;
  $('stop').hidden = !value;
  $('status').textContent = value ? '正在生成回答' : '等待提问';
  messages.setAttribute('aria-busy', String(value));
  inputChanged();
}
function message(role, text) {
  const article = document.createElement('article');
  article.className = `message ${role}`;
  const main = document.createElement('div');
  main.className = 'message-main';
  const name = document.createElement('p');
  name.className = 'message-name';
  name.textContent = role === 'user' ? '你' : '陕投集团智能问答助手';
  const content = document.createElement('div');
  content.className = 'message-content';
  content.textContent = text;
  main.append(name, content);
  if (role === 'assistant') {
    const icon = document.createElement('img');
    icon.className = 'message-icon';
    icon.src = '../ai-avatar/ai-avatar.svg';
    icon.alt = '';
    icon.setAttribute('aria-hidden', 'true');
    article.append(icon);
  }
  article.append(main);
  messages.append(article);
  return { article, main, content };
}
function history(question) {
  const pairs = rounds
    .slice(0, -1)
    .filter((round) => round.answer && round.state !== 'failed')
    .map((round) => [
      { role: 'user', content: round.question },
      { role: 'assistant', content: round.answer },
    ]);
  while (
    pairs.length > 12 ||
    pairs.flat().reduce((sum, m) => sum + m.content.length, 0) + question.length > 14000
  )
    pairs.shift();
  return [...pairs.flat(), { role: 'user', content: question }];
}

async function submit() {
  await authReady;
  if (authBlocked) return;
  const question = input.value.trim();
  if (!question || active) return;
  if (question.length > 2000) {
    error('每个问题最多输入 2000 字。');
    return;
  }
  error();
  messages.querySelectorAll('.retry').forEach((button) => {
    button.hidden = true;
  });
  welcome.hidden = true;
  const user = message('user', question);
  const assistant = message('assistant', '正在整理回答…');
  assistant.article.classList.add('pending');
  const footer = document.createElement('div');
  footer.className = 'message-footer';
  const status = document.createElement('span');
  status.className = 'message-status';
  status.textContent = '正在生成';
  footer.append(status);
  assistant.main.append(footer);
  const round = { question, answer: '', state: 'pending', user, assistant };
  rounds.push(round);
  const run = { controller: new AbortController(), discarded: false };
  active = run;
  input.value = '';
  busy(true);
  scroll(true);
  let finished = false;
  try {
    const response = await fetch(`${baseUrl}/api/qa`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: history(question) }),
      signal: run.controller.signal,
    });
    if (!response.ok) {
      if (response.status === 401) {
        location.replace(sso('/login'));
        return;
      }
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || `服务暂不可用（HTTP ${response.status}），请稍后重试。`);
    }
    if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream'))
      throw new Error('服务返回格式异常，请检查问答接口。');
    for await (const { event, data } of readEvents(response.body)) {
      if (run.discarded || run.controller.signal.aborted) break;
      const payload = JSON.parse(data);
      if (event === 'error') throw new Error(payload.message || '回答生成失败，请重试。');
      if (event === 'delta' && typeof payload.text === 'string') {
        const follow =
          conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 180;
        round.answer += payload.text;
        assistant.content.textContent = round.answer;
        assistant.article.classList.remove('pending');
        if (follow) scroll(true);
      }
      if (event === 'done') {
        if (typeof payload.text !== 'string' || !payload.text.trim())
          throw new Error('没有收到回答，请重试。');
        round.answer = payload.text;
        assistant.content.textContent = round.answer;
        round.state = 'done';
        status.textContent = '';
        finished = true;
        break;
      }
    }
    if (!finished && !run.discarded && !run.controller.signal.aborted)
      throw new Error('连接中断，回答未完成，请重试。');
  } catch (cause) {
    if (run.discarded) return;
    if (run.controller.signal.aborted) {
      round.state = 'stopped';
      status.textContent = '已停止生成';
    } else {
      round.state = 'failed';
      assistant.article.classList.add('failed');
      status.textContent = '回答未完成';
      error(cause instanceof Error ? cause.message : '回答生成失败，请重试。');
      const retry = document.createElement('button');
      retry.className = 'retry';
      retry.type = 'button';
      retry.textContent = '重新生成';
      retry.addEventListener('click', () => {
        if (active || rounds.at(-1) !== round) return;
        rounds.pop();
        user.article.remove();
        assistant.article.remove();
        input.value = question;
        void submit();
      });
      footer.append(retry);
    }
  } finally {
    if (!run.discarded) {
      if (run.controller.signal.aborted && round.state === 'pending') {
        round.state = 'stopped';
        status.textContent = '已停止生成';
      }
      assistant.article.classList.remove('pending');
      if (!round.answer)
        assistant.content.textContent =
          round.state === 'stopped' ? '本次回答已停止。' : '暂时没有生成回答。';
      if (round.answer) {
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.textContent = '复制回答';
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(round.answer);
            copy.textContent = '已复制';
            setTimeout(() => {
              copy.textContent = '复制回答';
            }, 1600);
          } catch {
            error('复制失败，可以直接选中文字复制。');
          }
        });
        footer.prepend(copy);
      }
    }
    if (active === run) {
      active = undefined;
      busy(false);
    }
  }
}

async function* readEvents(body) {
  const reader = body.getReader(),
    decoder = new TextDecoder();
  let pending = '',
    event = '',
    data = [];
  const line = (raw) => {
    const text = raw.replace(/\r$/u, '');
    if (text.startsWith('event:')) event = text.slice(6).trim();
    else if (text.startsWith('data:')) data.push(text.slice(5).trimStart());
    else if (!text) {
      const frame = data.length ? { event, data: data.join('\n') } : undefined;
      event = '';
      data = [];
      return frame;
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const raw of lines) {
        const frame = line(raw);
        if (frame) yield frame;
      }
    }
    pending += decoder.decode();
    if (pending) line(pending);
    const frame = line('');
    if (frame) yield frame;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  void submit();
});
input.addEventListener('input', inputChanged);
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void submit();
  }
});
$('stop').addEventListener('click', () => active?.controller.abort());
document.querySelectorAll('[data-question]').forEach((button) =>
  button.addEventListener('click', () => {
    input.value = button.dataset.question;
    inputChanged();
    input.focus();
  }),
);
document.querySelectorAll('[data-new-chat]').forEach((button) =>
  button.addEventListener('click', () => {
    if (active) {
      active.discarded = true;
      active.controller.abort();
      active = undefined;
    }
    rounds = [];
    messages.replaceChildren();
    welcome.hidden = false;
    input.value = '';
    error();
    busy(false);
    input.focus();
  }),
);
addEventListener('pagehide', () => {
  if (active) {
    active.discarded = true;
    active.controller.abort();
  }
});
$('logout').addEventListener('click', async () => {
  const { result } = await requestJson(sso('/logout'), { method: 'POST' });
  location.replace(result?.logoutUrl || location.pathname);
});
inputChanged();
