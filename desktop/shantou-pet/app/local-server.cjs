const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { onsiteOrigin } = require('./config.cjs');

const onsiteCa = fs.readFileSync(path.join(__dirname, 'shantou-ca.crt'));
const voicePath = /^\/api\/sessions\/[^/]+\/voice$/u;
const sdkPath = /^\/sdk\/(?:chaobao-sdk\.js|chunks\/[a-zA-Z0-9_-]+\.js)$/u;
const livekitPath = /^\/livekit\/rtc(?:\/v1)?(?:\/validate)?$/u;

const proxyPath =
  /^\/(?:api\/|models\/|vendor\/|control(?:\?|$)|audio-worklet\.js(?:\?|$)|kws-worker\.js(?:\?|$))/u;
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
function endpoint(base, requestPath) {
  return new URL(base.replace(/\/+$/u, '') + requestPath);
}
function headers(req, target) {
  const result = { ...req.headers, host: target.host, origin: target.origin };
  delete result.cookie;
  delete result.authorization;
  delete result['proxy-authorization'];
  return result;
}

function onsiteTls(target) {
  return target.origin === onsiteOrigin ? { ca: onsiteCa } : {};
}

async function relayVoiceResponse(response, res, responseHeaders, origin) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error('voice session response too large');
    chunks.push(chunk);
  }
  let body = Buffer.concat(chunks, size);
  const voice = JSON.parse(body.toString());
  const onsiteSignal = `wss://${new URL(onsiteOrigin).host}/livekit`;
  if (voice?.url === onsiteSignal || voice?.url === `${onsiteSignal}/`) {
    voice.url = `${origin.replace('http:', 'ws:')}/livekit`;
    body = Buffer.from(JSON.stringify(voice));
    delete responseHeaders.etag;
  }
  delete responseHeaders['transfer-encoding'];
  responseHeaders['content-length'] = body.length;
  res.writeHead(response.statusCode, responseHeaders);
  res.end(body);
}

function proxyError(res) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(502, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: '无法连接语音服务器，请检查服务地址、网络和证书。' }));
}

/** 只在 127.0.0.1 监听：提供本地透明 UI，并代理当前 SDK / 语音服务。 */
async function startLocalServer(getSettings, root = __dirname) {
  let origin;
  const files = new Map([
    ['/pet/index.html', 'assets/avatar/index.html'],
    ['/pet/avatar.js', 'assets/avatar/avatar.js'],
    ['/pet/conversation-status.js', 'assets/avatar/conversation-status.js'],
    ['/pet/avatar.css', 'assets/avatar/avatar.css'],
    ['/pet/robot-rig.js', 'assets/avatar/robot-rig.js'],
    ['/pet/robot-rig.svg', 'assets/avatar/robot-rig.svg'],
    ['/pet/ai-avatar.svg', 'assets/avatar/ai-avatar.svg'],
    ['/pet/base.svg', 'assets/avatar/base.svg'],
    ['/desktop/pet.css', 'pet.css'],
    ['/desktop/pet.js', 'pet.js'],
    ['/desktop/chat-dialogue.js', 'chat-dialogue.js'],
    ['/desktop/tool-card.js', 'tool-card.js'],
    ['/desktop/answer-chart.js', 'answer-chart.js'],
    ['/desktop/answer-content.js', 'answer-content.js'],
    ['/desktop/vendor/echarts.js', 'assets/echarts/echarts.js'],
    ['/desktop/playback-diagnostics.js', 'playback-diagnostics.js'],
    ['/desktop/settings.html', 'settings.html'],
    ['/desktop/settings.js', 'settings.js'],
  ]);
  const server = http.createServer((req, res) => {
    if (req.headers.origin && req.headers.origin !== origin) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const route = new URL(req.url, origin).pathname;
    const base = getSettings().serverUrl;
    const onsite = base === onsiteOrigin;
    if (proxyPath.test(req.url) || (onsite && livekitPath.test(route))) {
      const target = endpoint(base, req.url);
      const rewriteVoice = onsite && req.method === 'POST' && voicePath.test(route);
      const requestHeaders = headers(req, target);
      if (rewriteVoice) requestHeaders['accept-encoding'] = 'identity';
      const upstream = (target.protocol === 'https:' ? https : http).request(
        target,
        {
          ...onsiteTls(target),
          method: req.method,
          headers: requestHeaders,
          timeout: 30000,
        },
        (response) => {
          const responseHeaders = { ...response.headers };
          delete responseHeaders['set-cookie'];
          delete responseHeaders['access-control-allow-origin'];
          if (rewriteVoice && response.statusCode === 200) {
            void relayVoiceResponse(response, res, responseHeaders, origin).catch(() => proxyError(res));
            return;
          }
          response.on('error', () => proxyError(res));
          res.writeHead(response.statusCode || 502, responseHeaders);
          response.pipe(res);
        },
      );
      upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')));
      upstream.on('error', () => proxyError(res));
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
      return;
    }
    const file = sdkPath.test(route) ? 'assets' + route : files.get(route);
    if (!file || !['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    try {
      let body = fs.readFileSync(path.join(root, file));
      if (route === '/pet/index.html')
        body = Buffer.from(
          body
            .toString()
            .replace('</head>', '<link rel="stylesheet" href="/desktop/pet.css"></head>')
            .replace('</body>', '<script type="module" src="/desktop/pet.js"></script></body>'),
        );
      res.writeHead(200, {
        'Content-Type': types[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self' blob:; media-src 'self' blob:; connect-src 'self' http: https: ws: wss:; object-src 'none'; base-uri 'none'",
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  server.on('upgrade', (req, socket, head) => {
    const base = getSettings().serverUrl;
    const route = new URL(req.url, origin).pathname;
    const allowed = route === '/control' || (base === onsiteOrigin && livekitPath.test(route));
    if (!allowed || (req.headers.origin && req.headers.origin !== origin)) {
      socket.destroy();
      return;
    }
    const target = endpoint(base, req.url);
    const request = (target.protocol === 'https:' ? https : http).request(target, {
      ...onsiteTls(target),
      headers: headers(req, target),
      timeout: 10000,
    });
    request.on('upgrade', (response, upstream, upstreamHead) => {
      const raw = response.rawHeaders;
      const lines = [];
      for (let i = 0; i < raw.length; i += 2) lines.push(`${raw[i]}: ${raw[i + 1]}`);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      if (upstreamHead.length) socket.write(upstreamHead);
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.pipe(socket).pipe(upstream);
    });
    request.on('timeout', () => request.destroy());
    request.on('response', (response) => {
      response.resume();
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    request.on('error', () => socket.destroy());
    socket.on('close', () => request.destroy());
    request.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin };
}
module.exports = { startLocalServer, endpoint };
