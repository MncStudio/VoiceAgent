// Render only text and Markdown tables. Model output never becomes executable HTML.
function cells(line) {
  const value = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  return value.split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));
}

function tableAt(lines, index) {
  if (!lines[index]?.includes('|') || !lines[index + 1]?.includes('|')) return;
  const headers = cells(lines[index]);
  const separators = cells(lines[index + 1]);
  if (headers.length < 2 || headers.length !== separators.length ||
      !separators.every(cell => /^:?-{3,}:?$/.test(cell))) return;
  const rows = [];
  let end = index + 2;
  while (end < lines.length && lines[end].trim() && lines[end].includes('|')) {
    const row = cells(lines[end]);
    if (row.length !== headers.length) break;
    rows.push(row);
    end++;
  }
  return { headers, separators, rows, end };
}

export function hasAnswerTable(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fenced = !fenced;
    if (!fenced && tableAt(lines, i)) return true;
  }
  return false;
}

function inline(parent, text) {
  const pattern = /\*\*([^*]+)\*\*|`([^`]+)`/g;
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    parent.append(document.createTextNode(text.slice(start, match.index)));
    const element = document.createElement(match[1] ? 'strong' : 'code');
    element.textContent = match[1] ?? match[2];
    parent.append(element);
    start = match.index + match[0].length;
  }
  parent.append(document.createTextNode(text.slice(start)));
}

export function renderAnswerContent(element, text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const fragment = document.createDocumentFragment();
  let paragraph = [], fenced = false;
  const flush = () => {
    if (!paragraph.length) return;
    const p = document.createElement('p');
    inline(p, paragraph.join('\n'));
    fragment.append(p);
    paragraph = [];
  };
  for (let i = 0; i < lines.length;) {
    if (/^\s*(```|~~~)/.test(lines[i])) fenced = !fenced;
    const data = !fenced && tableAt(lines, i);
    if (!data) {
      if (lines[i].trim()) paragraph.push(lines[i]);
      else flush();
      i++;
      continue;
    }
    flush();
    const wrapper = document.createElement('div');
    wrapper.className = 'pet-answer-table';
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    for (const title of data.headers) {
      const th = document.createElement('th');
      th.scope = 'col';
      inline(th, title);
      head.append(th);
    }
    const body = table.createTBody();
    for (const row of data.rows) {
      const tr = body.insertRow();
      row.forEach((value, column) => {
        const td = tr.insertCell();
        const separator = data.separators[column];
        const align = separator.endsWith(':') ? (separator.startsWith(':') ? 'center' : 'right') : 'left';
        td.style.textAlign = align;
        head.cells[column].style.textAlign = align;
        inline(td, value);
      });
    }
    wrapper.append(table);
    fragment.append(wrapper);
    i = data.end;
  }
  flush();
  element.replaceChildren(fragment);
}
