const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const { once } = require('node:events');
const WebSocket = require('ws');
const { onsiteOrigin } = require('../app/config.cjs');
const { startLocalServer } = require('../app/local-server.cjs');

test('本地代理只提供桌宠资源，保留服务前缀并转发控制 WebSocket', async () => {
  const requests = [];
  const upstream = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ wakeWord: '你好小能' }));
  });
  const wss = new WebSocket.Server({ server: upstream });
  wss.on('connection', (socket, req) => {
    requests.push({ url: req.url, headers: req.headers });
    socket.on('message', (text) => socket.send(text));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const settings = { serverUrl: `http://127.0.0.1:${upstream.address().port}/voice` };
  const local = await startLocalServer(() => settings);
  let ws;
  try {
    const page = await fetch(`${local.origin}/pet/index.html`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /\/desktop\/pet\.js/);
    assert.match(page.headers.get('content-security-policy'), /object-src 'none'/);
    for (const route of ['/pet/avatar.css', '/pet/robot-rig.js', '/pet/robot-rig.svg', '/pet/conversation-status.js', '/desktop/chat-dialogue.js', '/desktop/tool-card.js'])
      assert.equal((await fetch(local.origin + route)).status, 200);
    for (const route of ['/.env', '/app/main.cjs', '/pet/../../package.json'])
      assert.equal((await fetch(local.origin + route)).status, 404);
    assert.equal(
      (await fetch(`${local.origin}/api/config`, { headers: { Origin: 'https://evil.test' } }))
        .status,
      403,
    );
    const config = await fetch(`${local.origin}/api/config`, {
      headers: { Origin: local.origin, Authorization: 'do-not-forward', Cookie: 'private=1' },
    });
    assert.equal((await config.json()).wakeWord, '你好小能');
    assert.equal(requests[0].url, '/voice/api/config');
    assert.equal(requests[0].headers.authorization, undefined);
    assert.equal(requests[0].headers.cookie, undefined);
    ws = new WebSocket(local.origin.replace('http:', 'ws:') + '/control?session=test', {
      origin: local.origin,
    });
    await once(ws, 'open');
    const reply = once(ws, 'message');
    ws.send('hello');
    assert.equal((await reply)[0].toString(), 'hello');
    assert.equal(requests.at(-1).url, '/voice/control?session=test');
    ws.close();
    await once(ws, 'close');
  } finally {
    ws?.terminate();
    for (const client of wss.clients) client.terminate();
    local.server.closeAllConnections();
    local.server.close();
    upstream.closeAllConnections();
    upstream.close();
    wss.close();
  }
});

test('桌宠在本地加载 SDK 及分块，现场 API 和 LiveKit 仍验证 TLS', async (t) => {
  const onsiteVoice = `wss://${new URL(onsiteOrigin).host}/livekit`;
  let voiceUrl = onsiteVoice;
  let serverUrl = onsiteOrigin;
  const upstream = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ url: voiceUrl, token: 'test-token' }));
  });
  const wss = new WebSocket.Server({ server: upstream });
  wss.on('connection', (socket, req) => socket.send(req.url));
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const requests = [];
  t.mock.method(https, 'request', (target, options, callback) => {
    requests.push({ target, options });
    return http.request(
      `http://127.0.0.1:${upstream.address().port}${target.pathname}${target.search}`,
      options,
      callback,
    );
  });
  const local = await startLocalServer(() => ({ serverUrl }));
  t.after(() => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    local.server.closeAllConnections();
    local.server.close();
    upstream.closeAllConnections();
    upstream.close();
  });
  const sdk = await fetch(local.origin + '/sdk/chaobao-sdk.js');
  assert.equal(sdk.status, 200);
  assert.match(sdk.headers.get('content-type'), /javascript/u);
  const sdkEntry = await sdk.text();
  assert.match(sdkEntry, /ChaobaoAssistant/u);
  const chunkPath = sdkEntry.match(/["']\.\/(chunks\/[^"']+\.js)["']/u)?.[1];
  assert.ok(chunkPath);
  const chunk = await fetch(local.origin + '/sdk/' + chunkPath);
  assert.equal(chunk.status, 200);
  assert.match(chunk.headers.get('content-type'), /javascript/u);
  assert.ok((await chunk.text()).length > 1000);
  assert.equal(requests.length, 0);
  const voice = () => fetch(local.origin + '/api/sessions/test/voice', { method: 'POST' });
  const reply = await (await voice()).json();
  assert.equal(reply.url, local.origin.replace('http:', 'ws:') + '/livekit');
  assert.equal(reply.token, 'test-token');
  assert.match(requests[0].options.ca.toString(), /BEGIN CERTIFICATE/u);
  assert.equal(requests[0].options.rejectUnauthorized, undefined);
  assert.equal(requests.at(-1).options.headers['accept-encoding'], 'identity');
  const socket = new WebSocket(reply.url + '/rtc/v1?access_token=test', { origin: local.origin });
  t.after(() => socket.terminate());
  assert.equal((await once(socket, 'message'))[0].toString(), '/livekit/rtc/v1?access_token=test');
  assert.deepEqual(requests.at(-1).options.ca, requests[0].options.ca);

  voiceUrl = 'wss://separate.example/livekit';
  assert.equal((await (await voice()).json()).url, voiceUrl);
  serverUrl = 'https://other.example';
  voiceUrl = onsiteVoice;
  assert.equal((await (await voice()).json()).url, onsiteVoice);
  assert.equal(requests.at(-1).options.ca, undefined);
  assert.equal((await fetch(local.origin + '/livekit/rtc/v1/validate')).status, 404);
});
