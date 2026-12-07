const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const dgram = require('node:dgram');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { AudioService, probe } = require('../app/audio-service.cjs');
const audioDir = path.resolve(__dirname, '../audio');
const python = process.env.SHANTOU_TEST_PYTHON || (process.platform === 'win32'
  ? path.resolve(__dirname, '../app/assets/audio-python/python.exe') : '/usr/bin/python3');
const stateFile = () => path.join(os.tmpdir(), 'shantou-audio-test-' + randomUUID(), 'microphone.json');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await sleep(40); }
  throw new Error('condition timed out');
}
async function freePort() {
  const s = net.createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening');
  const port = s.address().port; await new Promise(resolve => s.close(resolve)); return port;
}
async function fakeService(port) {
  const info = { ok: true, service: 'LanAudio', version: '2.1.2', udpPort: port,
    stationIPs: ['192.168.112.2'], points: [1, 2, 3, 4, 5, 6] };
  const udp = dgram.createSocket('udp4'); udp.bind(port, '127.0.0.1'); await once(udp, 'listening');
  udp.on('message', (data, peer) => {
    assert.equal(data.toString(), 'STATUS');
    udp.send(JSON.stringify(info), peer.port, peer.address);
  });
  const server = http.createServer((req, res) => {
    assert.equal(req.url, '/udp/info');
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(info));
  });
  server.listen(port, '127.0.0.1'); await once(server, 'listening');
  return { server, udp, close: async () => {
    udp.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  } };
}

test('复用已有 TCP/UDP 音频服务，退出数字人不停止旧服务', async t => {
  const port = await freePort(), existing = await fakeService(port);
  t.after(() => existing.close());
  const service = new AudioService({ platform: 'linux', audioDir, port, interval: 60, timeout: 200 });
  t.after(() => service.stop()); service.start();
  await until(() => service.status.mode === 'existing');
  assert.equal(service.child, undefined); service.stop();
  assert.equal((await probe(port, 200)).kind, 'ready');
});

test('不结束或覆盖未知 TCP/UDP 端口占用者', async t => {
  const port = await freePort();
  const other = http.createServer((_req, res) => res.end('not audio'));
  other.listen(port, '127.0.0.1'); await once(other, 'listening');
  const service = new AudioService({ platform: 'linux', audioDir, port, interval: 60, timeout: 200 });
  t.after(() => { service.stop(); other.closeAllConnections(); other.close(); });
  service.start(); await until(() => service.status.mode === 'conflict');
  assert.equal(service.child, undefined);
  service.stop(); await new Promise(resolve => other.close(resolve));
  const udp = dgram.createSocket('udp4'); udp.bind(port, '127.0.0.1'); await once(udp, 'listening');
  t.after(() => udp.close());
  service.start(); await until(() => service.status.mode === 'conflict');
  assert.equal(service.child, undefined);
});

test('自动启动真实子进程、异常重启，退出后释放 TCP/UDP', async t => {
  const port = await freePort();
  const service = new AudioService({ platform: 'linux', python, audioDir,
    stateFile: stateFile(), port, interval: 80, timeout: 300 });
  t.after(() => service.stop()); service.start();
  await until(() => service.status.mode === 'running');
  const first = service.child, pid = first.pid;
  assert.equal(service.status.info.pid, pid);
  assert.equal(service.status.info.desktopManaged, true);
  first.kill();
  await until(() => service.status.mode === 'running' && service.child?.pid !== pid);
  const second = service.child, exited = once(second, 'exit');
  service.stop(); await exited;
  assert.equal((await probe(port, 300)).kind, 'absent');
});

test('父进程管道关闭时，后台服务自行退出而非成为孤儿', async t => {
  const port = await freePort();
  const child = spawn(python, ['-u', path.join(audioDir, 'desktop_audio.py')], {
    env: { ...process.env, LAN_AUDIO_STATE_FILE: stateFile(), SHANTOU_AUDIO_PORT: String(port), SHANTOU_AUDIO_PARENT_PIPE: '1', PYTHONDONTWRITEBYTECODE: '1' },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  t.after(() => child.kill());
  await until(async () => (await probe(port, 200)).kind === 'ready');
  const exited = once(child, 'exit'); child.stdin.end(); await exited;
  assert.equal((await probe(port, 200)).kind, 'absent');
});

test('运行环境缺失时提供重试状态，不导致数字人进程崩溃', async t => {
  const port = await freePort();
  const service = new AudioService({ platform: 'linux', audioDir, port,
    python: path.join(os.tmpdir(), randomUUID(), 'missing-python'), interval: 60, timeout: 200 });
  t.after(() => service.stop()); service.start();
  await until(() => service.status.mode === 'retrying');
  assert.equal(service.child, undefined);
  assert.match(service.status.error, /ENOENT/);
});
