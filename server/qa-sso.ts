import express, { Router, type Request, type RequestHandler, type Response } from 'express';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// E10（致远）统一身份认证 OAuth2 接口，路径见《认证对接只需看3.2.3到3.2.5》。
const AUTHORIZE_PATH = '/papi/sso/oauth2.0/authorize';
const TOKEN_PATH = '/papi/sso/oauth2.0/accessToken';
const PROFILE_PATH = '/papi/sso/oauth2.0/profile';
const LOGOUT_PATH = '/sp/integration/oauth2.0/logout';
const SESSION_COOKIE = 'qa_sso_session';
const STATE_COOKIE = 'qa_sso_state';
const STATE_TTL_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10000;

export type QAUser = { id: string; account: string; name: string };

export type QASsoOptions = {
  enabled: boolean;
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  sessionSecret: string;
  /** 允许使用的账号（E10 账号映射规则返回的 id），逗号分隔；留空表示不限制。 */
  allowedIds: string;
  /** 账号与姓名对应，格式“004197:郑英,001221:宋策”；E10 profile 不返回姓名。 */
  names: string;
  sessionTtlSeconds: number;
};

type Failure = { error: string; code: string; status: number };

/** 工号类账号去掉前导 0 再比较，“004197”和“4197”视为同一人。 */
export function normalizeAccount(value: string): string {
  const text = value.trim();
  if (!text) return '';
  return /^\d+$/u.test(text) ? text.replace(/^0+(?=\d)/u, '') : text.toLowerCase();
}

function accountSet(value: string): Set<string> {
  return new Set(
    value
      .split(/[,，;；\s]+/u)
      .map(normalizeAccount)
      .filter(Boolean),
  );
}

function accountNames(value: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const entry of value.split(/[,，;；]+/u)) {
    const [id, name] = entry.split(/[:：]/u).map((part) => part.trim());
    if (id && name) names.set(normalizeAccount(id), name);
  }
  return names;
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function encodeSession(user: QAUser, secret: string, ttlSeconds: number): string {
  const payload = Buffer.from(
    JSON.stringify({ user, exp: Date.now() + ttlSeconds * 1000 }),
  ).toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

/** 校验签名与有效期；任何异常都当作未登录，避免坏 Cookie 把接口打挂。 */
export function decodeSession(raw: string, secret: string): QAUser | undefined {
  if (!raw) return undefined;
  const [payload, signature] = raw.split('.');
  if (!payload || !signature) return undefined;
  const expected = sign(payload, secret);
  if (signature.length !== expected.length) return undefined;
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return undefined;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      user?: Partial<QAUser>;
      exp?: unknown;
    };
    if (typeof data.exp !== 'number' || data.exp < Date.now()) return undefined;
    if (!data.user || typeof data.user.id !== 'string') return undefined;
    return {
      id: data.user.id,
      account: typeof data.user.account === 'string' ? data.user.account : data.user.id,
      name: typeof data.user.name === 'string' ? data.user.name : '',
    };
  } catch {
    return undefined;
  }
}

function readCookie(req: Request, name: string): string {
  const header = req.headers.cookie;
  if (!header) return '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      return '';
    }
  }
  return '';
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** E10 profile 的 id 就是应用里“账号映射规则”选的字段；attributes 目前返回空，一并兜底。 */
function profileCandidates(profile: Record<string, unknown>): string[] {
  const values: string[] = [];
  if (profile.id !== undefined && profile.id !== null) values.push(String(profile.id));
  const attributes = profile.attributes;
  if (attributes && typeof attributes === 'object') {
    for (const value of Object.values(attributes as Record<string, unknown>)) {
      if (typeof value === 'string' || typeof value === 'number') values.push(String(value));
    }
  }
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

export function profileUser(
  profile: Record<string, unknown>,
  allowed: Set<string>,
  names: Map<string, string>,
): QAUser | undefined {
  const candidates = profileCandidates(profile);
  const matched = allowed.size
    ? candidates.find((value) => allowed.has(normalizeAccount(value)))
    : candidates[0];
  if (!matched) return undefined;
  const id = normalizeAccount(matched);
  return { id, account: matched, name: names.get(id) ?? '' };
}

function readMessage(data: Record<string, unknown> | undefined, fallback: string): string {
  const message = data?.msg;
  return typeof message === 'string' && message && message !== 'SUCCESS' ? message : fallback;
}

function readCode(data: Record<string, unknown> | undefined): string {
  const code = data?.code;
  return typeof code === 'string' || typeof code === 'number' ? String(code) : 'QA_SSO_FAILED';
}

async function readJson(
  response: { json: () => Promise<unknown> },
): Promise<Record<string, unknown> | undefined> {
  try {
    const data = await response.json();
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** 由回调地址推出问答页地址：注册成 /api/qa/sso/callback 时回到 /ai-qa/。 */
function deriveAppUrl(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    if (url.pathname.startsWith('/api/qa/sso')) return new URL('/ai-qa/', url.origin).toString();
    return url.toString();
  } catch {
    return '';
  }
}

function publicUser(user: QAUser) {
  return { id: user.id, account: user.account, name: user.name };
}

/**
 * 问答页统一门户单点登录。
 * - 关闭时 requireUser 直接放行，页面与展厅/桌面用法完全不变；
 * - 开启后 /api/qa 必须带有效会话，否则 401，由页面跳转统一认证。
 */
export function createQASso(options: QASsoOptions) {
  const baseUrl = options.baseUrl.replace(/\/+$/u, '');
  const appUrl = deriveAppUrl(options.redirectUri);
  const allowed = accountSet(options.allowedIds);
  const names = accountNames(options.names);
  const enabled = options.enabled;
  const secure = /^https:/iu.test(options.redirectUri);
  const missing = [
    !baseUrl && 'QA_SSO_BASE_URL',
    !options.clientId && 'QA_SSO_CLIENT_ID',
    !options.clientSecret && 'QA_SSO_CLIENT_SECRET',
    !options.redirectUri && 'QA_SSO_REDIRECT_URI',
    !options.sessionSecret && 'QA_SSO_SESSION_SECRET',
  ].filter((name): name is string => Boolean(name));

  if (enabled && missing.length)
    console.error(`[qa-sso] 已开启统一认证但缺少配置：${missing.join('、')}，登录将不可用。`);
  if (enabled && !allowed.size)
    console.warn('[qa-sso] 未设置 QA_SSO_ALLOWED_IDS，任何通过统一认证的账号都能使用问答。');

  const sessionUser = (req: Request): QAUser | undefined => {
    if (!enabled) return undefined;
    return decodeSession(readCookie(req, SESSION_COOKIE), options.sessionSecret);
  };

  const requireUser: RequestHandler = (req, res, next) => {
    if (!enabled) {
      next();
      return;
    }
    const user = sessionUser(req);
    if (!user) {
      res.status(401).json({ error: '登录状态已过期，请重新登录。', code: 'QA_SSO_REQUIRED' });
      return;
    }
    res.locals.qaUser = user;
    next();
  };

  const exchange = async (code: string): Promise<QAUser | Failure> => {
    try {
      const tokenUrl = new URL(`${baseUrl}${TOKEN_PATH}`);
      tokenUrl.searchParams.set('grant_type', 'authorization_code');
      tokenUrl.searchParams.set('client_id', options.clientId);
      tokenUrl.searchParams.set('client_secret', options.clientSecret);
      tokenUrl.searchParams.set('code', code);
      tokenUrl.searchParams.set('redirect_uri', options.redirectUri);
      // 文档示例用 POST + 查询参数（curl --request POST '...?client_id=...'），不带请求体。
      const tokenResponse = await fetch(tokenUrl, {
        method: 'POST',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const tokenData = await readJson(tokenResponse);
      const token = typeof tokenData?.access_token === 'string' ? tokenData.access_token : '';
      if (!tokenResponse.ok || !token || tokenData?.msg !== 'SUCCESS')
        return {
          error: readMessage(tokenData, '统一认证未返回登录令牌。'),
          code: readCode(tokenData),
          status: 502,
        };

      const profileUrl = new URL(`${baseUrl}${PROFILE_PATH}`);
      profileUrl.searchParams.set('access_token', token);
      const profileResponse = await fetch(profileUrl, {
        method: 'POST',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const profileData = await readJson(profileResponse);
      if (!profileResponse.ok || profileData?.msg !== 'SUCCESS')
        return {
          error: readMessage(profileData, '统一认证未返回用户信息。'),
          code: readCode(profileData),
          status: 502,
        };

      const user = profileUser(profileData, allowed, names);
      if (!user) {
        console.warn(
          `[qa-sso] 账号不在允许范围：${profileCandidates(profileData).join('、') || '(空)'}`,
        );
        return {
          error: '当前账号不在问答系统的使用范围内。',
          code: 'QA_SSO_FORBIDDEN',
          status: 403,
        };
      }
      return user;
    } catch {
      return {
        error: '无法连接统一认证服务，请稍后重试。',
        code: 'QA_SSO_UNAVAILABLE',
        status: 502,
      };
    }
  };

  const router = Router();
  router.use(express.json({ limit: '8kb' }));

  router.get('/status', (req, res) => {
    const user = sessionUser(req);
    res.json({ enabled, user: user ? publicUser(user) : null });
  });

  router.get('/login', (_req, res) => {
    if (!enabled) {
      res.status(404).json({ error: '未开启统一认证。' });
      return;
    }
    if (missing.length) {
      res.status(503).json({
        error: `统一认证配置不完整：${missing.join('、')}。`,
        code: 'QA_SSO_CONFIG',
      });
      return;
    }
    const state = randomBytes(16).toString('hex');
    res.cookie(STATE_COOKIE, state, {
      httpOnly: true,
      sameSite: 'lax',
      secure,
      path: '/',
      maxAge: STATE_TTL_MS,
    });
    const url = new URL(`${baseUrl}${AUTHORIZE_PATH}`);
    url.searchParams.set('client_id', options.clientId);
    url.searchParams.set('redirect_uri', options.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', state);
    res.redirect(302, url.toString());
  });

  const complete = async (req: Request, res: Response, source: 'get' | 'post') => {
    const fail = (failure: Failure) => {
      if (source === 'post') {
        res.status(failure.status).json({ error: failure.error, code: failure.code });
        return;
      }
      const target = appUrl || options.redirectUri;
      if (!target) {
        res.status(failure.status).json({ error: failure.error, code: failure.code });
        return;
      }
      const url = new URL(target);
      url.searchParams.set('sso_error', failure.code);
      url.searchParams.set('sso_msg', failure.error);
      res.redirect(302, url.toString());
    };

    if (!enabled) {
      fail({ error: '未开启统一认证。', code: 'QA_SSO_DISABLED', status: 404 });
      return;
    }
    if (missing.length) {
      fail({
        error: `统一认证配置不完整：${missing.join('、')}。`,
        code: 'QA_SSO_CONFIG',
        status: 503,
      });
      return;
    }
    const code = String((source === 'post' ? req.body?.code : req.query.code) ?? '').trim();
    const state = String((source === 'post' ? req.body?.state : req.query.state) ?? '').trim();
    if (!code) {
      fail({ error: '缺少授权码，请重新登录。', code: 'QA_SSO_NO_CODE', status: 400 });
      return;
    }
    const expected = readCookie(req, STATE_COOKIE);
    // E10 文档没有 state 参数：返回了就校验，没返回不阻断（授权码本身只能换一次令牌）。
    if (state && expected && !sameText(state, expected)) {
      fail({ error: '登录状态校验失败，请重新登录。', code: 'QA_SSO_STATE', status: 400 });
      return;
    }
    res.clearCookie(STATE_COOKIE, { path: '/' });

    const result = await exchange(code);
    if ('error' in result) {
      fail(result);
      return;
    }
    res.cookie(
      SESSION_COOKIE,
      encodeSession(result, options.sessionSecret, options.sessionTtlSeconds),
      {
        httpOnly: true,
        sameSite: 'lax',
        secure,
        path: '/',
        maxAge: options.sessionTtlSeconds * 1000,
      },
    );
    console.log(`[qa-sso] 登录成功：${result.account}${result.name ? `（${result.name}）` : ''}`);
    if (source === 'get') {
      res.redirect(302, appUrl || options.redirectUri);
      return;
    }
    res.json({ ok: true, user: publicUser(result) });
  };

  router.get('/callback', (req, res) => {
    void complete(req, res, 'get');
  });
  router.post('/callback', (req, res) => {
    void complete(req, res, 'post');
  });

  router.get('/me', (req, res) => {
    if (!enabled) {
      res.json({ enabled: false, user: null });
      return;
    }
    const user = sessionUser(req);
    if (!user) {
      res.status(401).json({ error: '未登录。', code: 'QA_SSO_REQUIRED' });
      return;
    }
    res.json({ enabled: true, user: publicUser(user) });
  });

  router.post('/logout', (_req, res) => {
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    res.clearCookie(STATE_COOKIE, { path: '/' });
    const service = appUrl || options.redirectUri;
    const logoutUrl =
      enabled && baseUrl && service
        ? `${baseUrl}${LOGOUT_PATH}?service=${encodeURIComponent(service)}`
        : null;
    res.json({ ok: true, logoutUrl });
  });

  return { router, requireUser };
}
