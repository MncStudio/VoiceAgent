const http = require('node:http');
const dgram = require('node:dgram');
const { spawn } = require('node:child_process');
const path = require('node:path');

function readInfo(port, timeout) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/udp/info' }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 16384) request.destroy(new Error('本机音频接口响应过大'));
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const info = JSON.parse(body);
          if (response.statusCode !== 200 || info.service !== 'LanAudio' ||
              info.udpPort !== port || !Array.isArray(info.points) || !Array.isArray(info.stationIPs))
            throw new Error('8765 已被其他服务占用或音频接口不兼容');
          resolve(info);
        } catch (error) { reject(error); }
      });
    });
    request.setTimeout(timeout, () => request.destroy(new Error('本机音频接口超时')));
    request.on('error', reject);
  });
}

function udpInfo(port, timeout) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    let finished = false;
    const timer = setTimeout(() => finish(new Error('UDP STATUS 无响应')), timeout);
    function finish(error, info) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      try { socket.close(); } catch {}
      if (error) reject(error);
      else resolve(info);
    }
    socket.once('error', finish);
    socket.once('message', data => {
      try { finish(undefined, JSON.parse(data.toString())); }
      catch { finish(new Error('UDP STATUS 响应不兼容')); }
    });
    socket.connect(port, '127.0.0.1', () => socket.send('STATUS'));
  });
}

async function probe(port, timeout) {
  let info;
  try { info = await readInfo(port, timeout); }
  catch (error) { return { kind: error.code === 'ECONNREFUSED' ? 'absent' : 'conflict', error: error.message }; }
  try {
    const udp = await udpInfo(port, timeout);
    if (!udp.ok || udp.service !== 'LanAudio' || udp.udpPort !== port || udp.version !== info.version)
      throw new Error('TCP 与 UDP 音频服务不一致');
    return { kind: 'ready', info };
  } catch (error) { return { kind: 'conflict', error: error.message }; }
}

function udpAvailable(port) {
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', () => { try { socket.close(); } catch {} resolve(false); });
    socket.bind(port, '0.0.0.0', () => { socket.close(); resolve(true); });
  });
}

class AudioService {
  constructor(options) {
    this.platform = options.platform ?? process.platform;
    this.audioDir = options.audioDir;
    this.python = options.python ?? (this.platform === 'win32'
      ? path.join(this.audioDir, 'python', 'python.exe') : '/usr/bin/python3');
    this.port = options.port ?? 8765;
    this.stateFile = options.stateFile;
    this.interval = options.interval ?? 3000;
    this.timeout = options.timeout ?? 1200;
    this.onChange = options.onChange ?? (() => {});
    this.stopped = true;
    this.status = { mode: 'stopped', port: this.port };
    this.output = '';
    this.nextStart = 0;
  }
  update(mode, extra = {}) {
    this.status = { mode, port: this.port, ...extra };
    this.onChange(this.status);
  }
  start() {
    if (!this.stopped) return;
    if (!['win32', 'linux'].includes(this.platform)) {
      this.update('unsupported');
      return;
    }
    this.stopped = false;
    this.update('starting');
    void this.tick();
  }
  async tick() {
    try {
      const result = await probe(this.port, this.timeout);
      if (this.stopped) return;
      if (result.kind === 'ready') {
        this.failures = 0;
        const owned = this.child && result.info.desktopManaged && result.info.pid === this.child.pid;
        // A previous independently started instance may have won a startup race.
        if (this.child && !owned) {
          const pending = this.child;
          this.child = undefined;
          pending.stdin.end();
          pending.kill();
        }
        this.update(owned ? 'running' : 'existing', { info: result.info });
      } else if (this.child) {
        this.failures = (this.failures || 0) + 1;
        if (Date.now() - this.startedAt > 15000 && this.failures >= 3) {
          this.update('retrying', { error: result.error || this.output.slice(-800) });
          this.child.kill();
        }
      } else if (result.kind === 'conflict') {
        this.update('conflict', { error: result.error });
      } else if (Date.now() >= this.nextStart) {
        const available = await udpAvailable(this.port);
        if (this.stopped) return;
        if (!available) this.update('conflict', { error: 'UDP 8765 已被其他程序占用' });
        else this.launch();
      }
    } catch (error) {
      if (!this.stopped) this.update('retrying', { error: error.message });
    } finally {
      if (!this.stopped) this.timer = setTimeout(() => void this.tick(), this.interval).unref();
    }
  }
  launch() {
    const child = spawn(this.python, ['-X', 'utf8', '-u', path.join(this.audioDir, 'desktop_audio.py')], {
      cwd: this.audioDir,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1',
        ...(this.stateFile ? { LAN_AUDIO_STATE_FILE: this.stateFile } : {}),
        SHANTOU_AUDIO_PARENT_PIPE: '1', SHANTOU_AUDIO_PORT: String(this.port) },
    });
    this.child = child;
    this.startedAt = Date.now();
    this.failures = 0;
    this.output = '';
    const capture = data => { this.output = (this.output + data.toString()).slice(-8192); };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    child.stdin.on('error', () => {});
    const ended = error => {
      if (this.child !== child) return;
      this.child = undefined;
      this.nextStart = Date.now() + 3000;
      if (!this.stopped) this.update('retrying', { error: error?.message || this.output.slice(-800) || '音频服务已退出，正在重试' });
    };
    child.once('error', ended);
    child.once('exit', () => ended());
    this.update('starting', { pid: child.pid });
  }
  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    const child = this.child;
    this.child = undefined;
    if (child) {
      child.stdin.end();
      child.kill();
    }
    this.update('stopped');
  }
}

module.exports = { AudioService, probe };
