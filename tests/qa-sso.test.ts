import express from 'express';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createQASso, decodeSession, encodeSession, normalizeAccount } from '../server/qa-sso';

let profileId = '004197';
let lastTokenQuery: Record<string, string> = {};
let iam: Server;
let iamUrl = '';
let server: Server;
let appBase = '';
let openServer: Server;
let openBase = '';
let service: ReturnType<typeof createQASso>;

const redirectUri = 'http://qa.local/ai-qa/';

async function listen(target: Server): Promise<string> {
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  return `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
}

function cookieValue(response: Response, name: string): string {
  for (const raw of response.headers.getSetCookie()) {
    const pair = raw.split(';', 1)[0] ?? '';
    const index = pair.indexOf('=');
    if (index > 0 && pair.slice(0, index) === name) return pair.slice(index + 1);
  }
  return '';
}

async function loginState(): Promise<string> {
  const response = await fetch(`${appBase}/api/qa/sso/login`, { redirect: 'manual' });
  return cookieValue(response, 'qa_sso_state');
}

const ssoOptions = (enabled: boolean) => ({
  enabled,
  baseUrl: iamUrl,
  clientId: 'test-client',
  clientSecret: 'test-secret',
  redirectUri,
  sessionSecret: 'session-secret',
  allowedIds: '004197,001221,001948',
  names: '004197:郑英,001221:宋策,001948:孟满团',
  sessionTtlSeconds: 3600,
});

beforeAll(async () => {
  iam = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/papi/sso/oauth2.0/accessToken') {
      lastTokenQuery = Object.fromEntries(url.searchParams);
      if (req.method !== 'POST' || lastTokenQuery.grant_type !== 'authorization_code') {
        res.statusCode = 400;
        res.end(JSON.stringify({ msg: '参数错误', code: 1012, status: 400 }));
        return;
      }
      res.end(
        JSON.stringify({ msg: 'SUCCESS', code: '0', access_token: 'tok-1', expire: 7200, status: 200 }),
      );
      return;
    }
    if (url.pathname === '/papi/sso/oauth2.0/profile') {
      if (url.searchParams.get('access_token') !== 'tok-1') {
        res.statusCode = 401;
        res.end(JSON.stringify({ msg: '令牌无效', code: 1012, status: 401 }));
        return;
      }
      res.end(JSON.stringify({ msg: 'SUCCESS', code: '0', attributes: {}, id: profileId, status: 200 }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  iamUrl = await listen(iam);

  service = createQASso(ssoOptions(true));
  const app = express();
  app.use('/api/qa/sso', service.router);
  app.use('/api/qa', service.requireUser, (_req, res) => {
    res.json({ ok: true });
  });
  server = createServer(app);
  appBase = await listen(server);

  const open = createQASso(ssoOptions(false));
  const openApp = express();
  openApp.use('/api/qa/sso', open.router);
  openApp.use('/api/qa', open.requireUser, (_req, res) => {
    res.json({ ok: true });
  });
  openServer = createServer(openApp);
  openBase = await listen(openServer);
});

afterAll(async () => {
  for (const target of [iam, server, openServer]) {
    target.closeAllConnections();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

beforeEach(() => {
  profileId = '004197';
});

describe('账号归一化与会话签名', () => {
  it('工号去前导 0，非数字转小写', () => {
    expect(normalizeAccount(' 004197 ')).toBe('4197');
    expect(normalizeAccount('ZhangSan')).toBe('zhangsan');
  });

  it('会话可往返，篡改后失效', () => {
    const raw = encodeSession({ id: '4197', account: '004197', name: '郑英' }, 'k', 60);
    expect(decodeSession(raw, 'k')?.account).toBe('004197');
    expect(decodeSession(raw, 'other')).toBeUndefined();
    expect(decodeSession(`${raw}x`, 'k')).toBeUndefined();
  });
});

describe('门户单点登录', () => {
  it('未登录访问问答返回 401，并提示重新登录', async () => {
    const response = await fetch(`${appBase}/api/qa`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }] }),
    });
    expect(response.status).toBe(401);
    expect(((await response.json()) as { code?: string }).code).toBe('QA_SSO_REQUIRED');
  });

  it('登录跳转到统一认证并带上回调地址', async () => {
    const response = await fetch(`${appBase}/api/qa/sso/login`, { redirect: 'manual' });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin + location.pathname).toBe(`${iamUrl}/papi/sso/oauth2.0/authorize`);
    expect(location.searchParams.get('client_id')).toBe('test-client');
    expect(location.searchParams.get('redirect_uri')).toBe(redirectUri);
    expect(location.searchParams.get('response_type')).toBe('code');
    expect(location.searchParams.get('state')).toBeTruthy();
    expect(cookieValue(response, 'qa_sso_state')).toBeTruthy();
  });

  it('回调换到登录态，之后可正常问答并读取当前用户', async () => {
    const state = await loginState();
    const response = await fetch(`${appBase}/api/qa/sso/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `qa_sso_state=${state}` },
      body: JSON.stringify({ code: 'code-1', state }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; user: { id: string; account: string; name: string } };
    expect(body.ok).toBe(true);
    expect(body.user).toEqual({ id: '4197', account: '004197', name: '郑英' });
    const session = cookieValue(response, 'qa_sso_session');
    expect(session).toBeTruthy();

    expect(lastTokenQuery.code).toBe('code-1');
    expect(lastTokenQuery.client_secret).toBe('test-secret');

    const me = await fetch(`${appBase}/api/qa/sso/me`, { headers: { Cookie: `qa_sso_session=${session}` } });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { user: { account: string } }).user.account).toBe('004197');

    const ask = await fetch(`${appBase}/api/qa`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `qa_sso_session=${session}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }] }),
    });
    expect(ask.status).toBe(200);
  });

  it('不在允许范围的账号被拒绝', async () => {
    profileId = '999999';
    const state = await loginState();
    const response = await fetch(`${appBase}/api/qa/sso/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `qa_sso_state=${state}` },
      body: JSON.stringify({ code: 'code-2', state }),
    });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { code?: string }).code).toBe('QA_SSO_FORBIDDEN');
  });

  it('state 不一致或缺少授权码时拒绝回调', async () => {
    const state = await loginState();
    const mismatch = await fetch(`${appBase}/api/qa/sso/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `qa_sso_state=${state}` },
      body: JSON.stringify({ code: 'code-3', state: 'forged' }),
    });
    expect(mismatch.status).toBe(400);

    const missing = await fetch(`${appBase}/api/qa/sso/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `qa_sso_state=${state}` },
      body: JSON.stringify({ state }),
    });
    expect(missing.status).toBe(400);
  });

  it('GET 回调成功后 302 回问答页', async () => {
    const state = await loginState();
    const response = await fetch(
      `${appBase}/api/qa/sso/callback?code=code-4&state=${encodeURIComponent(state)}`,
      { redirect: 'manual', headers: { Cookie: `qa_sso_state=${state}` } },
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(redirectUri);
    expect(cookieValue(response, 'qa_sso_session')).toBeTruthy();
  });

  it('退出清掉登录态并给出统一认证退出地址', async () => {
    const raw = encodeSession({ id: '4197', account: '004197', name: '郑英' }, 'session-secret', 60);
    const response = await fetch(`${appBase}/api/qa/sso/logout`, {
      method: 'POST',
      headers: { Cookie: `qa_sso_session=${raw}` },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; logoutUrl: string | null };
    expect(body.ok).toBe(true);
    expect(body.logoutUrl).toBe(`${iamUrl}/sp/integration/oauth2.0/logout?service=${encodeURIComponent(redirectUri)}`);
    expect(cookieValue(response, 'qa_sso_session')).toBe('');
  });

  it('关闭单点时问答不受影响', async () => {
    const status = await fetch(`${openBase}/api/qa/sso/status`);
    expect(((await status.json()) as { enabled: boolean }).enabled).toBe(false);
    const ask = await fetch(`${openBase}/api/qa`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '你好' }] }),
    });
    expect(ask.status).toBe(200);
  });
});
