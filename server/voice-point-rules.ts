import { createSocket } from 'node:dgram';
import { z } from 'zod';
import type { VoicePointResult } from '../shared/protocol.js';

type Target = { host: string; port: number };

interface RuleGroup {
  title: string;
  children: RuleNode[];
  target?: Target;
}

interface PointRule {
  title: string;
  keywords: string[];
  point: number | string;
}

type RuleNode = RuleGroup | PointRule;

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{White_Space}\p{P}]+/gu, '');
}

function levenshtein(a: string, b: string) {
  let previous = new Uint16Array(b.length + 1);
  let current = new Uint16Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) previous[j] = j;
  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length];
}

/** 现场 ASR 常把专有名词错一个字，允许在滑动窗口内做容错匹配。 */
function fuzzyHit(text: string, keyword: string) {
  const size = keyword.length;
  if (size < 3) return false;
  const tolerance = size >= 6 ? 2 : 1;
  for (let i = 0; i + size - tolerance <= text.length; i++) {
    for (const width of [size - 1, size, size + 1]) {
      if (width < size - tolerance) continue;
      if (levenshtein(text.slice(i, i + width), keyword) <= tolerance) return true;
    }
  }
  return false;
}

export function collectKeywords(rules: unknown): string[] {
  const found = new Set<string>();
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const keywords = (node as { keywords?: unknown }).keywords;
    if (Array.isArray(keywords))
      for (const keyword of keywords)
        if (typeof keyword === 'string' && keyword.trim()) found.add(keyword.trim());
    const children = (node as { children?: unknown }).children;
    if (Array.isArray(children)) visit(children);
  };
  visit(rules);
  return [...found];
}

const title = z.string().trim().min(1);
const pointRule = z.strictObject({
  title,
  keywords: z.array(z.string().refine((keyword) => !!normalize(keyword), '关键词不能为空')).min(1),
  point: z.union([z.number().int().positive().max(65535), z.string().regex(/^[A-Za-z0-9_-]+$/u).max(128)]),
});
const node: z.ZodType<RuleNode> = z.lazy(() =>
  z.union([pointRule, z.strictObject({
    title,
    children: z.array(node).min(1),
    target: z.strictObject({ host: z.ipv4(), port: z.number().int().min(1).max(65535) }).optional(),
  })]),
);

export function compileVoicePointRules(config: unknown, options: { fuzzy?: boolean } = {}) {
  const rules = z.array(node).parse(config);
  const leaves: (PointRule & { target?: Target })[] = [];
  function visit(rule: RuleNode, target?: Target) {
    if ('children' in rule) {
      for (const child of rule.children) visit(child, rule.target ?? target);
    } else {
      leaves.push({ ...rule, keywords: rule.keywords.map(normalize), target });
    }
  }
  rules.forEach((rule) => visit(rule));

  return (text: string, screenIp?: string) => {
    const normalized = normalize(text);
    const matched = new Map<string, (typeof leaves)[number]>();
    const collect = (fuzzy: boolean) => {
      for (const rule of leaves) {
        if (rule.target && rule.target.host !== screenIp) continue;
        const key = `${rule.target?.host ?? ''}:${rule.target?.port ?? ''}:${rule.point}`;
        if (matched.has(key)) continue;
        const hit = fuzzy
          ? rule.keywords.some((keyword) => fuzzyHit(normalized, keyword))
          : rule.keywords.some((keyword) => normalized.includes(keyword));
        if (hit) matched.set(key, rule);
      }
    };
    collect(false);
    // 只有整句一个精确命中都没有时才容错：否则原本唯一的指令可能变成“多条命中”被当成歧义。
    if (!matched.size && options.fuzzy) collect(true);
    return [...matched.values()];
  };
}

export function createVoicePointTrigger(
  rules: unknown,
  target: { host: string; port: number; payload: string },
  options: { fuzzy?: boolean } = {},
) {
  const match = compileVoicePointRules(rules, options);
  return (text: string, screenIp: string | undefined, report: (result: VoicePointResult) => void) => {
    const matched = match(text, screenIp);
    const matches = matched.map(({ title, point, target: screenTarget }) => {
      const { host, port } = screenTarget ?? target;
      return { title, point, host, port };
    });
    const details = { screenIp, matches };
    if (!matches.length) return report({ ...details, status: 'no-match' });
    if (/(?:不要|不用|不需要|不必|暂不|取消(?:打开|切换|播放)|别(?:再|给我)?(?:打开|切|播|返回|介绍))/u.test(normalize(text)))
      return report({ ...details, status: 'negated' });
    if (matches.length > 1) return report({ ...details, status: 'ambiguous' });

    report({ ...details, status: 'sending' });
    const [{ title, point, host, port }] = matches;
    const payload = (matched[0].target ? '{point}' : target.payload).replaceAll('{point}', String(point));
    const socket = createSocket('udp4');
    socket.send(payload, port, host, (error) => {
      socket.close();
      if (error) {
        console.warn('[voice-point] UDP 发送失败', { title, point, error: error.message });
        report({ ...details, status: 'failed', error: error.message });
      } else {
        console.info('[voice-point] UDP 已发送', { title, point, host, port });
        report({ ...details, status: 'sent' });
      }
    });
  };
}
