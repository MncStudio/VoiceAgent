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

export function compileVoicePointRules(config: unknown) {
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
    for (const rule of leaves) {
      if (rule.target && rule.target.host !== screenIp) continue;
      const key = `${rule.target?.host ?? ''}:${rule.target?.port ?? ''}:${rule.point}`;
      if (!matched.has(key) && rule.keywords.some((keyword) => normalized.includes(keyword)))
        matched.set(key, rule);
    }
    return [...matched.values()];
  };
}

export function createVoicePointTrigger(
  rules: unknown,
  target: { host: string; port: number; payload: string },
) {
  const match = compileVoicePointRules(rules);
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
