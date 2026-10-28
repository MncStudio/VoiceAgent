const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');

const proxyPath =
  /^\/(?:api\/|sdk\/|models\/|vendor\/|control(?:\?|$)|audio-worklet\.js(?:\?|$)|kws-worker\.js(?:\?|$))/u;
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

/** 只在 127.0.0.1 监听：提供本地透明 UI，并代理当前 SDK / 语音服务。 */
async function startLocalServer(getSettings, root = __dirname) {
  let origin;
  const files = new Map([
    ['/pet/index.html', 'assets/avatar/index.html'],
    ['/pet/avatar.js', 'assets/avatar/avatar.js'],
    ['/pet/ai-avatar.svg', 'assets/avatar/ai-avatar.svg'],
    ['/pet/base.svg', 'assets/avatar/base.svg'],
    ['/desktop/pet.css', 'pet.css'],
    ['/desktop/pet.js', 'pet.js'],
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
    if (proxyPath.test(req.url)) {
      const target = endpoint(getSettings().serverUrl, req.url);
      const upstream = (target.protocol === 'https:' ? https : http).request(
        target,
        {
          method: req.method,
          headers: headers(req, target),
          timeout: 30000,
        },
        (response) => {
          const responseHeaders = { ...response.headers };
          delete responseHeaders['set-cookie'];
          delete responseHeaders['access-control-allow-origin'];
          res.writeHead(response.statusCode || 502, responseHeaders);
          response.pipe(res);
        },
      );
      upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')));
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '无法连接语音服务器，请检查服务地址、网络和证书。' }));
      });
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
      return;
    }
    const file = files.get(route);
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
    if (
      new URL(req.url, origin).pathname !== '/control' ||
      (req.headers.origin && req.headers.origin !== origin)
    ) {
      socket.destroy();
      return;
    }
    const target = endpoint(getSettings().serverUrl, req.url);
    const request = (target.protocol === 'https:' ? https : http).request(target, {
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
