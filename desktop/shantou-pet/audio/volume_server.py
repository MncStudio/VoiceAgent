#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""麒麟桌面用户会话的局域网收音/音量服务，Python 3.8+，无第三方依赖。"""
import http.server
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time

PORT = 8765          # 局域网控制接口端口
STEP = 5
SINK_ENV = 'VOLUME_SINK'
CMD_TIMEOUT = 5
VERSION = '2.1.0'
POINT_RANGE = '1-48'
LOCK = threading.RLock()
STATE_FILE = os.environ.get('LAN_AUDIO_STATE_FILE') or os.path.join(
    os.environ.get('XDG_CONFIG_HOME') or os.path.expanduser('~/.config'),
    'lancontrol', 'microphone.json')
MIC_REQUESTED = None
MIC_ERROR = None
UDP_SERVICE = None
# 点号严格沿用 control-points.md；智能巡检暂不在 48 点中。
POINT_GROUPS = (
    ('序章', '192.168.112.2', 1),
    ('党建领航', '192.168.112.12', 7),
    ('人力资源', '192.168.112.11', 13),
    ('经营管控左', '192.168.112.8', 19),
    ('经营管控中', '192.168.112.9', 25),
    ('经营管控右', '192.168.112.10', 31),
    ('未来展望', '192.168.112.13', 37),
    ('投资建设', '192.168.112.150', 43),
)
POINT_ACTIONS = ('microphone_off', 'microphone_on', 'speaker_off',
                 'speaker_on', 'volume_up', 'volume_down')
POINTS = {start + offset: {'station': name, 'ip': ip, 'action': action}
          for name, ip, start in POINT_GROUPS
          for offset, action in enumerate(POINT_ACTIONS)}


class BackendError(RuntimeError):
    pass


def run(cmd):
    env = dict(os.environ, LC_ALL='C')
    try:
        p = subprocess.run(cmd, text=True, stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, timeout=CMD_TIMEOUT, env=env)
    except FileNotFoundError:
        raise BackendError('找不到命令 %s' % cmd[0])
    except subprocess.TimeoutExpired:
        raise BackendError('%s 超时（%d 秒）' % (cmd[0], CMD_TIMEOUT))
    if p.returncode:
        raise BackendError('%s 失败: %s' % (' '.join(cmd),
                           (p.stderr or p.stdout).strip() or '无输出'))
    return p.stdout


def hint_for(text):
    if any(x in text.lower() for x in ('connection refused', 'connection failure', 'pa_context_connect')):
        return '请用图形桌面登录用户运行，不要用 sudo 或系统级服务；确认桌面音频会话已启动。'
    return None


def error_text(e):
    msg = str(e)
    tip = hint_for(msg)
    return msg + (' | 建议: ' + tip if tip else '')


def _probe(cmd):
    try:
        run(cmd)
        return None
    except BackendError as e:
        return str(e)


def detect_backend():
    notes = []
    for name, cmd in [('pipewire', ['wpctl', 'get-volume', '@DEFAULT_AUDIO_SINK@']),
                      ('pulseaudio', ['pactl', 'info'])]:
        if shutil.which(cmd[0]):
            err = _probe(cmd)
            if err is None:
                return name, '%s 实测可用' % cmd[0]
            notes.append(err)
    return None, '; '.join(notes) or '未找到 wpctl / pactl'


BACKEND, BACKEND_NOTE = detect_backend()
SINK = os.environ.get(SINK_ENV) or ('@DEFAULT_AUDIO_SINK@' if BACKEND == 'pipewire' else '@DEFAULT_SINK@')
SINK_NOTE = 'VOLUME_SINK 指定' if os.environ.get(SINK_ENV) else '当前默认输出'


def ensure_backend():
    """用户服务可能早于桌面音频启动；请求时重新探测尚未就绪的后端。"""
    global BACKEND, BACKEND_NOTE, SINK
    if BACKEND is None:
        BACKEND, BACKEND_NOTE = detect_backend()
        SINK = os.environ.get(SINK_ENV) or ('@DEFAULT_AUDIO_SINK@' if BACKEND == 'pipewire' else '@DEFAULT_SINK@')
    if BACKEND is None:
        raise BackendError('音频会话尚未就绪: ' + BACKEND_NOTE)


def pulse_devices(kind):
    """兼容麒麟旧 pactl：list 命令一直可用，无需 get-sink-volume/get-sink-mute。"""
    out = run(['pactl', 'list', kind])
    header = 'Sink' if kind == 'sinks' else 'Source'
    devices = []
    current = None
    for line in out.splitlines():
        match = re.match(r'^%s #(\d+)\s*$' % header, line.strip())
        if match:
            current = {'id': match.group(1)}
            devices.append(current)
        elif current is not None:
            match = re.match(r'\s*(Name|Description|Mute|Volume|Monitor of Sink):\s*(.*)', line)
            if not match:
                continue
            key, value = match.groups()
            if key == 'Name': current['name'] = value
            elif key == 'Description': current['description'] = value
            elif key == 'Mute':
                if value not in ('yes', 'no'):
                    raise BackendError('无法解析 Mute: ' + value)
                current['muted'] = value == 'yes'
            elif key == 'Volume' and 'volume' not in current:
                values = re.findall(r'(\d+)%', value)
                if values: current['volume'] = int(values[0])
            elif key == 'Monitor of Sink': current['monitor'] = value != 'n/a'
    return devices


def pulse_sink():
    devices = pulse_devices('sinks')
    target = os.environ.get(SINK_ENV)
    if not target or target == '@DEFAULT_SINK@':
        info = run(['pactl', 'info'])
        match = re.search(r'^Default Sink:\s*(.+)$', info, re.M)
        target = match.group(1).strip() if match else None
    selected = next((d for d in devices if target in (d.get('name'), d['id'])), None) if target else next(iter(devices), None)
    if selected is None or 'volume' not in selected or 'muted' not in selected or 'name' not in selected:
        raise BackendError('找不到可读取的音频输出设备: %s' % target)
    return selected


def wp_state(target):
    out = run(['wpctl', 'get-volume', str(target)])
    match = re.search(r'Volume:\s*([\d.]+)', out)
    if not match: raise BackendError('无法解析 wpctl 输出: ' + out.strip())
    return {'volume': round(float(match.group(1)) * 100), 'muted': '[MUTED]' in out.upper()}


def volume_state():
    ensure_backend()
    if BACKEND == 'pipewire': return wp_state(SINK)
    if BACKEND == 'pulseaudio':
        device = pulse_sink()
        return {key: device[key] for key in ('volume', 'muted')}
    raise BackendError('未找到可用音频后端: ' + BACKEND_NOTE)


def get_volume(): return volume_state()['volume']
def get_muted(): return volume_state()['muted']


def set_volume(percent):
    ensure_backend()
    percent = max(0, min(100, int(percent)))
    if BACKEND == 'pipewire': run(['wpctl', 'set-volume', SINK, '%.2f' % (percent / 100)])
    elif BACKEND == 'pulseaudio': run(['pactl', 'set-sink-volume', pulse_sink()['name'], '%d%%' % percent])
    else: raise BackendError('未找到可用音频后端')


def set_muted(muted):
    ensure_backend()
    if BACKEND == 'pipewire': run(['wpctl', 'set-mute', SINK, '1' if muted else '0'])
    elif BACKEND == 'pulseaudio': run(['pactl', 'set-sink-mute', pulse_sink()['name'], '1' if muted else '0'])
    else: raise BackendError('未找到可用音频后端')
    actual = volume_state()
    if actual['muted'] != muted: raise BackendError('输出静音状态回读不一致')
    return actual


def toggle_mute(): return set_muted(not get_muted())['muted']


def capture_devices():
    ensure_backend()
    # PipeWire 桌面通常也有 pactl 桥；它可列举全部输入而非仅默认麦克风。
    if shutil.which('pactl') and _probe(['pactl', 'info']) is None:
        devices = pulse_devices('sources')
        sources = [dict(d, control='pactl') for d in devices
                   if not d.get('monitor') and not d.get('name', '').endswith('.monitor')]
    elif BACKEND == 'pipewire':
        nodes = json.loads(run(['pw-dump']))
        sources = []
        for node in nodes:
            props = (node.get('info') or {}).get('props') or {}
            if node.get('type') != 'PipeWire:Interface:Node' or props.get('media.class') not in ('Audio/Source', 'Audio/Source/Virtual'):
                continue
            ident = str(node['id'])
            sources.append(dict(wp_state(ident), id=ident, name=props.get('node.name', ident),
                                description=props.get('node.description', ident), control='wpctl'))
    else:
        raise BackendError('无法连接采集音频会话')
    if not sources: raise BackendError('未找到非 monitor 的音频输入设备；请连接麦克风')
    if any('muted' not in d or 'name' not in d for d in sources):
        raise BackendError('无法读取全部麦克风状态')
    return sources


def microphone_state():
    sources = capture_devices()
    enabled = any(not d['muted'] for d in sources)
    return {'enabled': enabled, 'muted': not enabled, 'requestedEnabled': MIC_REQUESTED,
            'sources': [{k: d[k] for k in ('id', 'name', 'muted')} for d in sources],
            'lastError': MIC_ERROR}


def mute_source(source, muted):
    run([source['control'], 'set-source-mute' if source['control'] == 'pactl' else 'set-mute',
         source['name'] if source['control'] == 'pactl' else source['id'], '1' if muted else '0'])


def save_policy(enabled):
    os.makedirs(os.path.dirname(os.path.abspath(STATE_FILE)), exist_ok=True)
    tmp = STATE_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump({'enabled': enabled}, f)
    os.chmod(tmp, 0o600)
    os.replace(tmp, STATE_FILE)


def set_microphone(enabled):
    global MIC_REQUESTED, MIC_ERROR
    sources = capture_devices()
    # 先持久化关闭策略；后续某个设备失败仍由守护循环重试，HTTP 不假报成功。
    save_policy(enabled)
    MIC_REQUESTED = enabled
    try:
        for source in sources: mute_source(source, not enabled)
        state = microphone_state()
        if any(d['muted'] == enabled for d in state['sources']):
            raise BackendError('麦克风状态回读不一致')
        MIC_ERROR = None
        state['lastError'] = None
        return state
    except Exception as e:
        MIC_ERROR = error_text(e)
        raise


def enforce_microphone_off():
    global MIC_ERROR
    for source in capture_devices():
        if not source['muted']: mute_source(source, True)
    if microphone_state()['enabled']: raise BackendError('收音关闭状态未生效')
    MIC_ERROR = None


def load_policy():
    global MIC_REQUESTED
    try:
        with open(STATE_FILE, encoding='utf-8') as f: value = json.load(f)['enabled']
        if type(value) is not bool: raise ValueError('enabled 必须为布尔值')
        MIC_REQUESTED = value
    except FileNotFoundError:
        pass


def microphone_watch(stop):
    global MIC_ERROR
    while not stop.is_set():
        with LOCK:
            if MIC_REQUESTED is False:
                try: enforce_microphone_off()
                except Exception as e: MIC_ERROR = error_text(e)
        stop.wait(1)


def is_local_ip(ip):
    """仅检查地址是否属于本机，不访问其他工作站，也不依赖额外命令。"""
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        probe.bind((ip, 0))
        return True
    except OSError:
        return False
    finally:
        probe.close()


def execute_point(point):
    action = POINTS[point]['action']
    if action.startswith('microphone_'):
        state = set_microphone(action == 'microphone_on')
        return {key: state[key] for key in ('enabled', 'muted')}
    if action.startswith('speaker_'):
        return set_muted(action == 'speaker_off')
    target = max(0, min(100, get_volume() + (STEP if action == 'volume_up' else -STEP)))
    set_volume(target)
    state = volume_state()
    if abs(state['volume'] - target) > 1:
        raise BackendError('音量回读不一致，实际为 %s%%' % state['volume'])
    return state


class UDPService:
    def __init__(self, address, owns_ip=None):
        self.owns_ip = owns_ip or is_local_ip
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            self.sock.bind(address)
            self.sock.settimeout(0.5)
        except Exception:
            self.sock.close()
            raise
        self.port = self.sock.getsockname()[1]
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.serve, daemon=True)

    def info(self):
        ips = [ip for _, ip, _ in POINT_GROUPS if self.owns_ip(ip)]
        return {'ok': True, 'service': 'LanAudio', 'version': VERSION,
                'udpPort': self.port, 'stationIPs': ips,
                'points': [p for p, data in POINTS.items() if data['ip'] in ips]}

    def handle(self, data):
        point = None
        try:
            if len(data) > 64:
                raise ValueError('报文过长；每包只发送一个 ASCII 点号')
            text = data.decode('ascii').strip()
            if text == 'STATUS':
                return self.info()
            if not re.fullmatch(r'[1-9][0-9]?', text):
                raise ValueError('请发送 ASCII 点号 %s，不使用 HEX 单字节、引号或补零' % POINT_RANGE)
            point = int(text)
            if point not in POINTS:
                raise ValueError('点号必须为 %s' % POINT_RANGE)
            item = POINTS[point]
            if not self.owns_ip(item['ip']):
                raise ValueError('点号 %d 应发送到 %s，当前工作站不执行' % (point, item['ip']))
            with LOCK:
                state = execute_point(point)
            return {'ok': True, 'point': point, 'action': item['action'], 'state': state}
        except (ValueError, UnicodeError) as e:
            return {'ok': False, 'point': point, 'error': str(e), 'code': 'bad_request'}
        except Exception as e:
            return {'ok': False, 'point': point, 'error': error_text(e)[:250], 'code': 'backend_error'}

    def serve(self):
        while not self.stop.is_set():
            try:
                data, peer = self.sock.recvfrom(65)
            except socket.timeout:
                continue
            except OSError:
                break
            result = self.handle(data)
            packet = json.dumps(result, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
            try:
                self.sock.sendto(packet, peer)
            except OSError as e:
                if not self.stop.is_set(): sys.stderr.write('UDP 回复失败: %s\n' % e)
            sys.stderr.write('[%s] UDP %s point=%s ok=%s\n' %
                             (time.strftime('%H:%M:%S'), peer[0], result.get('point'), result['ok']))

    def start(self):
        self.thread.start()

    def close(self):
        self.stop.set()
        self.sock.close()
        if self.thread.is_alive(): self.thread.join(timeout=CMD_TIMEOUT + 1)


def relay_udp_point(point):
    """HTML 经 HTTP 调用本机 UDP；不向其他主机转发，不直接执行音频命令。"""
    if UDP_SERVICE is None: raise BackendError('UDP 服务未启动')
    if point not in POINTS: raise ValueError('点号必须为 %s' % POINT_RANGE)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as client:
        client.settimeout(15)
        client.connect(('127.0.0.1', UDP_SERVICE.port))
        client.send(str(point).encode('ascii'))
        result = json.loads(client.recv(2048).decode('utf-8'))
    if result.get('point') != point: raise BackendError('UDP 回复点号不一致')
    return result


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = 'LanAudio/' + VERSION

    def _send(self, status, body, ctype='text/plain; charset=utf-8'):
        data = body.encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, OPTIONS')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Connection', 'close')
        self.end_headers()
        try: self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError): pass

    def _json(self, obj, status=200):
        self._send(status, json.dumps(obj, ensure_ascii=False, separators=(',', ':')), 'application/json; charset=utf-8')

    def do_GET(self):
        try:
            # 转发时不能持有音频锁，否则 UDP 线程无法执行该命令。
            if self.path.split('?')[0].startswith('/udp/'):
                self._route()
            else:
                with LOCK: self._route()
        except Exception as e:
            self._json({'error': error_text(e)}, 500)

    def do_POST(self): self._send(405, 'Only GET is supported.')
    do_PUT = do_DELETE = do_PATCH = do_POST
    def do_OPTIONS(self): self._send(200, '')
    def log_message(self, fmt, *args):
        sys.stderr.write('[%s] %s %s\n' % (time.strftime('%H:%M:%S'), self.command, self.path))

    def _route(self):
        path = self.path.split('?')[0].rstrip('/') or '/'
        if path == '/':
            self._json({'service': 'LanAudio', 'version': VERSION, 'backend': BACKEND,
                        'udpPort': UDP_SERVICE.port if UDP_SERVICE else None,
                        'routes': ['/udp/info', '/volume', '/volume/50', '/microphone', '/microphone/off', '/microphone/on']})
        elif path == '/udp/info':
            if UDP_SERVICE is None: raise BackendError('UDP 服务未启动')
            self._json(UDP_SERVICE.info())
        elif re.fullmatch(r'/udp/point/[1-9][0-9]?', path):
            point = int(path.rsplit('/', 1)[1])
            if point not in POINTS:
                self._json({'ok': False, 'error': '点号必须为 %s' % POINT_RANGE}, 400)
            else:
                result = relay_udp_point(point)
                self._json(result, 200 if result['ok'] else (400 if result.get('code') == 'bad_request' else 500))
        elif path.startswith('/udp/'):
            self._json({'ok': False, 'error': '无效 UDP 测试路径'}, 400)
        elif path == '/microphone': self._json(microphone_state())
        elif path in ('/microphone/on', '/microphone/off'):
            self._json(set_microphone(path.endswith('/on')))
        elif path == '/volume': self._json(volume_state())
        elif path in ('/volume/mute/on', '/volume/mute/off'):
            self._json(set_muted(path.endswith('/on')))
        elif path == '/volume/mute':
            self._send(200, 'Mute toggled. Currently muted = %s' % toggle_mute())
        elif path in ('/volume/up', '/volume/down'):
            up = path.endswith('/up')
            percent = max(0, min(100, get_volume() + (STEP if up else -STEP)))
            set_volume(percent)
            self._send(200, 'Volume %s -> %d%%' % ('up' if up else 'down', percent))
        elif re.fullmatch(r'/volume/\d+', path):
            percent = int(path.rsplit('/', 1)[1])
            if percent > 100: self._json({'error': 'Volume must be 0-100'}, 400)
            else:
                set_volume(percent)
                self._send(200, 'Volume set to %d%%' % percent)
        elif path.startswith('/volume/') or path.startswith('/microphone/'):
            self._json({'error': 'Invalid action'}, 400)
        else: self._json({'error': 'Unknown path'}, 404)


def get_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('8.8.8.8', 80))
        return s.getsockname()[0]
    except OSError: return '127.0.0.1'
    finally: s.close()


def main():
    global MIC_ERROR, UDP_SERVICE
    load_policy()
    if MIC_REQUESTED is False:
        try: enforce_microphone_off()
        except Exception as e: MIC_ERROR = error_text(e)
    print('LAN 收音/音量服务 %s — http://%s:%d' % (VERSION, get_ip(), PORT), flush=True)
    print('后端: %s (%s)；请使用桌面登录用户运行。' % (BACKEND, BACKEND_NOTE), flush=True)
    server = http.server.ThreadingHTTPServer(('0.0.0.0', PORT), Handler)
    try:
        UDP_SERVICE = UDPService(('0.0.0.0', PORT))
    except OSError:
        server.server_close()
        raise
    UDP_SERVICE.start()
    print('UDP 点位服务：端口 %d，ASCII 点号 %s；本机点号 %s' %
          (UDP_SERVICE.port, POINT_RANGE, UDP_SERVICE.info()['points']), flush=True)
    stop = threading.Event()
    worker = threading.Thread(target=microphone_watch, args=(stop,), daemon=True)
    worker.start()
    try: server.serve_forever()
    except KeyboardInterrupt: pass
    finally:
        stop.set()
        server.server_close()
        UDP_SERVICE.close()
        worker.join(timeout=CMD_TIMEOUT + 1)


if __name__ == '__main__': main()
