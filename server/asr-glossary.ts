/** 现场噪声大，Paraformer 常把专有名词听成同音词（“主题宣传片”→“主题宣传骗”）。
 * 这里用本地小模型做一次受限纠错：只允许把片段改成词表里的词，改不动就保持原样。 */
export interface AsrCorrectionOptions {
  /** OpenAI 兼容地址；以 /v1 结尾时自动补 /chat/completions。 */
  url: string;
  model: string;
  apiKey?: string;
  /** 超时直接放弃纠错，不拖慢回答。 */
  timeoutMs: number;
  /** 允许被纠正的专有名词表；模型改动出来的片段必须命中它。 */
  terms: string[];
  /** 超过这个字数不纠（长句容易改坏）。 */
  maxChars: number;
}

const normalize = (text: string) =>
  text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]+/gu, '');

const escapePrompt = (text: string) => text.replace(/[\p{C}]+/gu, '').trim();

function chatUrl(url: string) {
  const trimmed = url.replace(/\/+$/u, '');
  return /\/chat\/completions$/u.test(trimmed) ? trimmed : `${trimmed}/chat/completions`;
}

function similarity(a: string, b: string) {
  if (!a.length || !b.length) return 0;
  const counts = new Map<string, number>();
  for (const char of a) counts.set(char, (counts.get(char) ?? 0) + 1);
  let shared = 0;
  for (const char of b) {
    const left = counts.get(char) ?? 0;
    if (left > 0) {
      shared++;
      counts.set(char, left - 1);
    }
  }
  return (2 * shared) / (a.length + b.length);
}

/** 一处改动：原文 [fromStart, fromEnd) 被换成候选串 [toStart, toEnd)。 */
type Block = { fromStart: number; fromEnd: number; toStart: number; toEnd: number };

/** 逐字符最长公共子序列，把改动合成若干替换块。 */
function diffBlocks(source: string, target: string): Block[] {
  const rows = source.length + 1;
  const cols = target.length + 1;
  const table = new Uint16Array(rows * cols);
  for (let i = source.length - 1; i >= 0; i--) {
    for (let j = target.length - 1; j >= 0; j--) {
      table[i * cols + j] =
        source[i] === target[j]
          ? table[(i + 1) * cols + j + 1] + 1
          : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
    }
  }
  const blocks: Block[] = [];
  let block: Block | undefined;
  const flush = () => {
    if (block) blocks.push(block);
    block = undefined;
  };
  let i = 0;
  let j = 0;
  while (i < source.length && j < target.length) {
    if (source[i] === target[j]) {
      flush();
      i++;
      j++;
    } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) {
      block ??= { fromStart: i, fromEnd: i, toStart: j, toEnd: j };
      block.fromEnd = ++i;
    } else {
      block ??= { fromStart: i, fromEnd: i, toStart: j, toEnd: j };
      block.toEnd = ++j;
    }
  }
  while (i < source.length) {
    block ??= { fromStart: i, fromEnd: i, toStart: j, toEnd: j };
    block.fromEnd = ++i;
  }
  while (j < target.length) {
    block ??= { fromStart: i, fromEnd: i, toStart: j, toEnd: j };
    block.toEnd = ++j;
  }
  flush();
  return blocks;
}

/** 找出覆盖候选串 [start, end) 的词表词（返回词和它在候选串里的起点）。 */
function coveringTerm(glossary: string[], text: string, start: number, end: number) {
  for (const word of glossary) {
    for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
      if (at <= start && at + word.length >= end) return { word, start: at };
    }
  }
  return undefined;
}

/** 模型常把“人能→能源”拆成「删一个人、插一个源」，单看每一块都不合规。
 * 当整段改动都落在同一个词条内部时，先把相邻小块并成一次替换再判定。 */
function mergeBlocksWithinTerms(blocks: Block[], glossary: string[], candidate: string) {
  const merged: Block[] = [];
  for (const block of blocks) {
    const last = merged[merged.length - 1];
    if (last) {
      const fromStart = Math.min(last.fromStart, block.fromStart);
      const fromEnd = Math.max(last.fromEnd, block.fromEnd);
      const toStart = Math.min(last.toStart, block.toStart);
      const toEnd = Math.max(last.toEnd, block.toEnd);
      if (coveringTerm(glossary, candidate, toStart, toEnd))
        merged[merged.length - 1] = { fromStart, fromEnd, toStart, toEnd };
      else merged.push(block);
      continue;
    }
    merged.push(block);
  }
  return merged;
}

/** 只有“替换成词表里的词”才接受，其余一律回退原文。 */
export function applyCorrection(text: string, candidate: string, terms: string[]) {
  const trimmed = candidate.trim().replace(/^["'“”`]+|["'“”`]+$/gu, '').trim();
  if (!trimmed || trimmed === text) return text;
  if (/[\n\r]/u.test(trimmed) || trimmed.length > text.length + 8) return text;
  const glossary = terms.map(normalize).filter(Boolean);
  const words = new Set(glossary);
  for (const block of mergeBlocksWithinTerms(diffBlocks(text, trimmed), glossary, trimmed)) {
    const removed = normalize(text.slice(block.fromStart, block.fromEnd));
    const added = normalize(trimmed.slice(block.toStart, block.toEnd));
    if (!removed && !added) continue;
    if (!added) {
      // 纯删除只允许吞掉 1–2 个字（重复字、语气词）。
      if (removed.length > 2) return text;
      continue;
    }
    // 不许凭空加词：模型只能“改”，不能“补”。
    if (!removed) return text;
    if (Math.abs(removed.length - added.length) > 2) return text;
    if (words.has(added)) {
      if (similarity(removed, added) < 0.34) return text;
      continue;
    }
    // 词内改字：改动必须落在某个词表词内部，且原文那一小段也确实是同一个词（差一两个字）。
    const term = coveringTerm(glossary, trimmed, block.toStart, block.toEnd);
    if (!term) return text;
    const start = Math.max(0, block.fromStart - (block.toStart - term.start));
    const original = normalize(text.slice(start, start + term.word.length));
    if (Math.abs(original.length - term.word.length) > 2) return text;
    if (similarity(original, term.word) < 0.5) return text;
  }
  return trimmed;
}

export function correctionPrompt(terms: string[]) {
  return [
    '你是中文语音识别的纠错器。用户给一句语音转文字的结果，里面可能有同音字错误。',
    '只能把明显听错的片段替换成下面词表里的词；没有明显错误就原样输出。',
    '只输出纠正后的整句：不要解释、不要加标点、不要换行。',
    `词表：${terms.join('、')}`,
  ].join('\n');
}

/** 返回纠正后的整句；任何异常都退回原文。 */
export async function correctTranscript(
  text: string,
  opts: AsrCorrectionOptions,
  fetchImpl: typeof fetch = fetch,
) {
  const source = escapePrompt(text);
  if (!source || !opts.url || !opts.terms.length) return source;
  if (source.length > opts.maxChars || /\d/u.test(source)) return source;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const response = await fetchImpl(chatUrl(opts.url), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: opts.model,
        temperature: 0,
        max_tokens: Math.max(32, source.length * 2),
        stream: false,
        messages: [
          { role: 'system', content: correctionPrompt(opts.terms) },
          { role: 'user', content: source },
        ],
      }),
      signal: controller.signal,
    });
    if (!response.ok) return source;
    const payload = (await response.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    const candidate = payload.choices?.[0]?.message?.content ?? '';
    return applyCorrection(source, candidate, opts.terms);
  } catch {
    return source;
  } finally {
    clearTimeout(timer);
  }
}
