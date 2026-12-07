#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Windows 工作站音频服务；仅启用当前工作站点号。Python 3.8+。"""
from contextlib import contextmanager
import ctypes as C
import errno
import json
import os
import sys
import time
import uuid

# 官方嵌入式 Python 的 ._pth 不会自动加入脚本所在目录。
app_dir = os.path.dirname(os.path.abspath(__file__))
if app_dir not in sys.path:
    sys.path.insert(0, app_dir)

import volume_server as server


VERSION = '2.1.2'
PROLOGUE = ('序章', '192.168.112.2', 1)
STATION_FILE = 'windows-station.json'
DISPATCH = ('调度中心', '193.168.1.99', 65)


def station_profile(key, ip):
    station = {'prologue': PROLOGUE, 'dispatch': DISPATCH}.get(key)
    if station is not None and ip == station[1]:
        return station
    raise ValueError('工作站名称或固定 IP 配置无效。')


def read_station(path):
    if not os.path.exists(path):
        return PROLOGUE
    with open(path, encoding='utf-8-sig') as config:
        data = json.load(config)
    return station_profile(data['station'], data['ip'])


class GUID(C.Structure):
    _fields_ = [('data1', C.c_uint32), ('data2', C.c_uint16),
                ('data3', C.c_uint16), ('data4', C.c_ubyte * 8)]

    @classmethod
    def parse(cls, value):
        return cls.from_buffer_copy(uuid.UUID(value).bytes_le)


class CoreAudioSession:
    """每次操作在调用线程初始化 COM，按逆序释放接口；不跨线程缓存接口。"""
    ENUMERATOR_CLASS = GUID.parse('BCDE0395-E52F-467C-8E3D-C4579291692E')
    ENUMERATOR_IID = GUID.parse('A95664D2-9614-4F35-A746-DE8DB63617E6')
    VOLUME_IID = GUID.parse('5CDF2C82-841E-4546-9722-0CF74078229A')

    def __init__(self):
        if os.name != 'nt':
            raise server.BackendError('Windows 音频后端只能在 Windows 上运行')
        # 用 WinDLL 保留 HRESULT，统一处理失败，不让 OleDLL 自动抛出异常。
        self.ole = C.WinDLL('ole32')
        self.ole.CoInitializeEx.argtypes = [C.c_void_p, C.c_uint32]
        self.ole.CoInitializeEx.restype = C.c_int32
        self.ole.CoCreateInstance.argtypes = [C.POINTER(GUID), C.c_void_p,
                                             C.c_uint32, C.POINTER(GUID),
                                             C.POINTER(C.c_void_p)]
        self.ole.CoCreateInstance.restype = C.c_int32
        self.ole.CoTaskMemFree.argtypes = [C.c_void_p]
        self.ole.CoTaskMemFree.restype = None
        self.ole.CoUninitialize.argtypes = []
        self.ole.CoUninitialize.restype = None
        self.pointers = []
        self.initialized = False

    @staticmethod
    def check(hr):
        if hr < 0:
            raise server.BackendError('Windows Core Audio 失败（HRESULT 0x%08X），'
                                      '请检查桌面登录会话、音频设备和 Windows Audio 服务'
                                      % (hr & 0xffffffff))

    def __enter__(self):
        hr = self.ole.CoInitializeEx(None, 2)  # COINIT_APARTMENTTHREADED
        # RPC_E_CHANGED_MODE：该线程已初始化成另一模式，可直接使用 COM。
        if (hr & 0xffffffff) != 0x80010106:
            self.check(hr)
            self.initialized = True
        try:
            self.enumerator = self.acquire(lambda out: self.check(self.ole.CoCreateInstance(
                C.byref(self.ENUMERATOR_CLASS), None, 1,
                C.byref(self.ENUMERATOR_IID), out)))
            return self
        except Exception:
            self.__exit__(None, None, None)
            raise

    def __exit__(self, *_):
        for pointer in reversed(self.pointers):
            self.method(pointer, 2, C.c_uint32, [])(pointer)  # IUnknown::Release
        self.pointers.clear()
        if self.initialized:
            self.ole.CoUninitialize()
            self.initialized = False

    @staticmethod
    def method(pointer, slot, result, types):
        table = C.cast(pointer, C.POINTER(C.POINTER(C.c_void_p))).contents
        return C.WINFUNCTYPE(result, C.c_void_p, *types)(table[slot])

    def call(self, pointer, slot, types, *args):
        self.check(self.method(pointer, slot, C.c_int32, types)(pointer, *args))

    def acquire(self, callback):
        pointer = C.c_void_p()
        callback(C.byref(pointer))
        if not pointer.value:
            raise server.BackendError('Windows 未返回音频设备接口')
        self.pointers.append(pointer)
        return pointer

    def render(self):
        # eRender=0, eMultimedia=1：Windows 默认多媒体输出。
        return self.acquire(lambda out: self.call(self.enumerator, 4,
            [C.c_int, C.c_int, C.POINTER(C.c_void_p)], 0, 1, out))

    def device(self, ident):
        return self.acquire(lambda out: self.call(self.enumerator, 5,
            [C.c_wchar_p, C.POINTER(C.c_void_p)], ident, out))

    def endpoint(self, device):
        return self.acquire(lambda out: self.call(device, 3,
            [C.POINTER(GUID), C.c_uint32, C.c_void_p, C.POINTER(C.c_void_p)],
            C.byref(self.VOLUME_IID), 23, None, out))

    def ident(self, device):
        memory = C.c_void_p()
        self.call(device, 5, [C.POINTER(C.c_void_p)], C.byref(memory))
        try:
            return C.wstring_at(memory)
        finally:
            self.ole.CoTaskMemFree(memory)

    def muted(self, endpoint):
        value = C.c_int32()  # Win32 BOOL 为 4 字节
        self.call(endpoint, 15, [C.POINTER(C.c_int32)], C.byref(value))
        return bool(value.value)

    def state(self, endpoint):
        value = C.c_float()
        self.call(endpoint, 9, [C.POINTER(C.c_float)], C.byref(value))
        return {'volume': round(value.value * 100), 'muted': self.muted(endpoint)}

    def mute(self, endpoint, muted):
        self.call(endpoint, 14, [C.c_int32, C.c_void_p], int(muted), None)
        if self.muted(endpoint) != muted:
            raise server.BackendError('Windows 静音状态回读不一致')

    def captures(self):
        # eCapture=1，DEVICE_STATE_ACTIVE=1：所有当前连接且启用的输入。
        collection = self.acquire(lambda out: self.call(self.enumerator, 3,
            [C.c_int, C.c_uint32, C.POINTER(C.c_void_p)], 1, 1, out))
        count = C.c_uint32()
        self.call(collection, 3, [C.POINTER(C.c_uint32)], C.byref(count))
        sources = []
        for index in range(count.value):
            device = self.acquire(lambda out: self.call(collection, 4,
                [C.c_uint32, C.POINTER(C.c_void_p)], index, out))
            ident = self.ident(device)
            sources.append({'id': ident, 'name': ident,
                            'muted': self.muted(self.endpoint(device))})
        if not sources:
            raise server.BackendError('未找到启用的 Windows 麦克风输入，请连接并启用麦克风')
        return sources


def volume_state():
    with CoreAudioSession() as audio:
        return audio.state(audio.endpoint(audio.render()))


def set_volume(percent):
    percent = max(0, min(100, int(percent)))
    with CoreAudioSession() as audio:
        endpoint = audio.endpoint(audio.render())
        audio.call(endpoint, 7, [C.c_float, C.c_void_p], percent / 100.0, None)
        if abs(audio.state(endpoint)['volume'] - percent) > 1:
            raise server.BackendError('Windows 音量回读不一致')


def set_muted(muted):
    with CoreAudioSession() as audio:
        endpoint = audio.endpoint(audio.render())
        audio.mute(endpoint, muted)
        return audio.state(endpoint)


def capture_devices():
    with CoreAudioSession() as audio:
        return audio.captures()


def mute_source(source, muted):
    with CoreAudioSession() as audio:
        audio.mute(audio.endpoint(audio.device(source['id'])), muted)


def configure(station=PROLOGUE):
    """只替换 Windows 进程内的后端；原麒麟服务文件和点位均保持不变。"""
    server.VERSION = VERSION
    server.Handler.server_version = 'LanAudio/' + VERSION
    server.BACKEND = 'windows-core-audio'
    server.BACKEND_NOTE = 'Windows 默认多媒体输出及全部启用的麦克风输入'
    server.STATE_FILE = os.environ.get('LAN_AUDIO_STATE_FILE') or os.path.join(
        os.environ.get('LOCALAPPDATA') or os.path.expanduser('~'),
        'LanControl', 'microphone.json')
    name, ip, first = station
    server.POINT_GROUPS = (station,)
    server.POINTS = {first + offset: {'station': name, 'ip': ip, 'action': action}
                     for offset, action in enumerate(server.POINT_ACTIONS)}
    server.POINT_RANGE = '%d-%d' % (first, first + len(server.POINT_ACTIONS) - 1)
    for name in ('volume_state', 'set_volume', 'set_muted', 'capture_devices', 'mute_source'):
        setattr(server, name, globals()[name])


@contextmanager
def instance_lock(path):
    """同一 Windows 用户只允许一个服务实例；进程退出时系统自动释放锁。"""
    import msvcrt
    with open(path, 'a+b') as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            if exc.errno != errno.EACCES:
                raise
            yield False
        else:
            yield True


def run_service(station=PROLOGUE):
    name, ip, _ = station
    deadline = time.monotonic() + 45
    if not server.is_local_ip(ip):
        print('等待%s网络地址 %s 就绪。' % (name, ip), flush=True)
    while not server.is_local_ip(ip):
        if time.monotonic() >= deadline:
            raise server.BackendError('%s网络未就绪：找不到本机 IP %s' % (name, ip))
        time.sleep(1)

    deadline = time.monotonic() + 15
    warned = False
    while True:
        try:
            server.main()
            return
        except OSError as exc:
            if (getattr(exc, 'winerror', None) not in (10048, 10013)
                    and exc.errno != errno.EADDRINUSE):
                raise
            if time.monotonic() >= deadline:
                raise server.BackendError(
                    '无法监听 TCP/UDP %s：端口被占用或不可绑定，请核查旧服务或其他占用程序。'
                    % server.PORT) from exc
            if not warned:
                print('端口 %s 暂不可用，等待后重试。' % server.PORT, flush=True)
                warned = True
            time.sleep(2)


def main():
    if os.name != 'nt':
        sys.exit('此入口只用于 Windows 工作站；麒麟请继续使用原安装入口。')
    station = read_station(os.path.join(app_dir, STATION_FILE))
    configure(station)
    os.makedirs(os.path.dirname(os.path.abspath(server.STATE_FILE)), exist_ok=True)
    log_path = os.path.join(os.path.dirname(os.path.abspath(server.STATE_FILE)), 'service.log')
    lock_dir = os.path.join(os.environ.get('LOCALAPPDATA') or os.path.expanduser('~'), 'LanControl')
    os.makedirs(lock_dir, exist_ok=True)
    previous_streams = sys.stdout, sys.stderr
    with open(log_path, 'a', encoding='utf-8', buffering=1) as log:
        sys.stdout = sys.stderr = log
        try:
            with instance_lock(os.path.join(lock_dir, 'service.lock')) as acquired:
                if not acquired:
                    print('[%s] %s服务已在运行，跳过重复启动。' % (time.strftime('%H:%M:%S'), station[0]))
                    return
                print('[%s] %s Windows 服务 %s 启动，PID %d。' %
                      (time.strftime('%H:%M:%S'), station[0], VERSION, os.getpid()))
                run_service(station)
        except server.BackendError as exc:
            print('[%s] 启动失败：%s' % (time.strftime('%H:%M:%S'), exc))
            raise SystemExit(1)
        except Exception:
            import traceback
            traceback.print_exc()
            raise
        finally:
            sys.stdout, sys.stderr = previous_streams


if __name__ == '__main__':
    main()
