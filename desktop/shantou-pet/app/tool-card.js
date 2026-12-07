/** 轻量工具状态条：只渲染友好名称、状态和耗时，不渲染工具数据。 */
export function mountToolCard(before, onLayout) {
  const element = document.createElement('section');
  element.className = 'tool-card';
  element.setAttribute('aria-label', '工具执行状态');
  element.innerHTML = `<button class="tool-card-summary" type="button" aria-expanded="false">
    <span class="tool-card-icon" aria-hidden="true">◈</span>
    <span class="tool-card-label" role="status" aria-live="polite"></span>
    <span class="tool-card-time" aria-hidden="true"></span>
    <span class="tool-card-chevron" aria-hidden="true">⌄</span>
    </button><div class="tool-card-details" role="list" hidden></div>`;
  before.before(element);
  const summary = element.querySelector('button');
  const label = element.querySelector('.tool-card-label');
  const time = element.querySelector('.tool-card-time');
  const icon = element.querySelector('.tool-card-icon');
  const details = element.querySelector('.tool-card-details');
  const records = new Map();
  let timer, expanded = false, visible = true, alive = true, totalStart, totalEnd;
  const statusText = { running: '进行中', completed: '已完成', failed: '未完成', cancelled: '已停止', finished: '处理结束' };
  const symbols = { running: '◈', completed: '✓', failed: '×', cancelled: '−', finished: '◇' };
  const format = ms => `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
  const elapsed = row => row.elapsedMs + (row.status === 'running' ? performance.now() - row.received : 0);
  function render() {
    clearTimeout(timer);
    const rows = [...records.values()];
    if (!rows.length || !alive) return;
    const running = rows.some(row => row.status === 'running');
    const status = running ? 'running' : rows.some(row => row.status === 'failed') ? 'failed'
      : rows.some(row => row.status === 'cancelled') ? 'cancelled'
        : rows.some(row => row.status === 'finished') ? 'finished' : 'completed';
    const text = rows.length === 1
      ? (running ? `正在${rows[0].name}` : `${rows[0].name} · ${statusText[status]}`)
      : (running ? `正在执行 ${rows.length} 项任务` : `${rows.length} 项任务 · ${statusText[status]}`);
    element.dataset.state = status;
    if (label.textContent !== text) label.textContent = text;
    icon.textContent = symbols[status];
    time.textContent = format(Math.max((totalEnd ?? performance.now()) - totalStart, ...rows.map(elapsed)));
    summary.disabled = rows.length < 2;
    summary.setAttribute('aria-expanded', String(expanded && rows.length > 1));
    details.hidden = !expanded || rows.length < 2;
    for (const row of rows) {
      row.element.dataset.state = row.status;
      row.stateLabel.textContent = `${row.name} · ${statusText[row.status]}`;
      row.duration.textContent = format(elapsed(row));
    }
    if (running && visible && !document.hidden) timer = setTimeout(render, 250);
  }
  function update(event) {
    if (!alive || !event.toolId || !Object.hasOwn(statusText, event.status)) return;
    let row = records.get(event.toolId);
    if (!row) {
      if (records.size >= 64) return;
      const item = document.createElement('div');
      item.className = 'tool-card-item';
      item.setAttribute('role', 'listitem');
      const stateLabel = document.createElement('span');
      const duration = document.createElement('span');
      item.append(stateLabel, duration);
      details.append(item);
      row = { element: item, stateLabel, duration };
      records.set(event.toolId, row);
    } else if (row.status && row.status !== 'running' && event.status === 'running') return;
    const now = performance.now();
    const ms = Number.isFinite(event.elapsedMs) ? Math.max(0, event.elapsedMs) : 0;
    totalStart ??= now - ms;
    const previous = row.status;
    Object.assign(row, { name: String(event.name || '执行任务').slice(0, 24), status: event.status, elapsedMs: ms, received: now });
    if ([...records.values()].some(row => row.status === 'running')) totalEnd = undefined;
    else totalEnd = now;
    render();
    if (previous !== row.status || records.size === 1) onLayout();
  }
  function finish(status) {
    for (const [toolId, row] of records) {
      if (row.status === 'running') update({ toolId, name: row.name, status, elapsedMs: elapsed(row) });
    }
  }
  summary.addEventListener('click', () => { expanded = !expanded; render(); onLayout(); });
  const visibility = () => render();
  document.addEventListener('visibilitychange', visibility);
  return { update, finish, setVisible(value) { visible = value; render(); }, destroy() {
    alive = false; clearTimeout(timer); document.removeEventListener('visibilitychange', visibility); element.remove();
  } };
}
