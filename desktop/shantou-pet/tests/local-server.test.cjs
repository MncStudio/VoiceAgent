const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const WebSocket = require('ws');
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
