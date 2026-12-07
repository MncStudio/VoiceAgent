"""Run the existing LanControl backend as a desktop-owned background process."""
import os
import sys
import threading

for stream in (sys.stdout, sys.stderr):
    if stream is not None and hasattr(stream, 'reconfigure'):
        stream.reconfigure(encoding='utf-8', errors='replace')

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import volume_server as server
POINT_GROUPS = tuple(server.POINT_GROUPS)
UDP_INFO = server.UDPService.info
HTTP_HANDLER = server.Handler


def configure():
    groups = POINT_GROUPS
    if os.name == 'nt':
        import volume_server_windows as windows
        windows.configure()
    dispatch = ('调度中心', '193.168.1.99', 65)
    server.POINT_GROUPS = groups + (dispatch,)
    server.POINTS = {
        start + offset: {'station': name, 'ip': ip, 'action': action}
        for name, ip, start in server.POINT_GROUPS
        for offset, action in enumerate(server.POINT_ACTIONS)
    }
    server.POINT_RANGE = '1-48、65-70'
    server.VERSION = '2.2.0-desktop'
    server.Handler.server_version = 'LanAudio/' + server.VERSION
    server.PORT = int(os.environ.get('SHANTOU_AUDIO_PORT', '8765'))
    if not 1 <= server.PORT <= 65535:
        raise ValueError('invalid audio service port')

    def info(service):
        result = UDP_INFO(service)
        result.update(desktopManaged=True, pid=os.getpid())
        return result

    server.UDPService.info = info

    class DesktopHandler(HTTP_HANDLER):
        def do_GET(self):
            # Read-only liveness must not wait behind a slow audio device call.
            if self.path.split('?')[0].rstrip('/') in ('', '/udp/info'):
                try:
                    self._route()
                except Exception as error:
                    self._json({'error': server.error_text(error)}, 500)
            else:
                super().do_GET()

    server.Handler = DesktopHandler


def watch_parent():
    # The only writer belongs to Electron. EOF also occurs on an app crash,
    # so a background audio process cannot outlive its owner indefinitely.
    try:
        while sys.stdin.buffer.read(1):
            pass
    finally:
        os._exit(0)


if __name__ == '__main__':
    configure()
    if os.environ.get('SHANTOU_AUDIO_PARENT_PIPE') == '1':
        threading.Thread(target=watch_parent, daemon=True).start()
    server.main()
