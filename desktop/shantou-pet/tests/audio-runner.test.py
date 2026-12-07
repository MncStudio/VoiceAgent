import importlib.util
import json
from pathlib import Path
import socket
import sys
import tempfile
import threading
import urllib.request
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'audio'))
import desktop_audio as app
server = app.server


class IntegratedPoints(unittest.TestCase):
    def test_health_is_not_blocked_by_audio_device_lock(self):
        app.configure()
        udp = server.UDPService(('127.0.0.1', 0))
        http = server.http.server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        worker = threading.Thread(target=http.serve_forever, daemon=True)
        worker.start()
        try:
            with patch.object(server, 'UDP_SERVICE', udp), server.LOCK:
                with urllib.request.urlopen('http://127.0.0.1:%s/udp/info' % http.server_port, timeout=1) as response:
                    self.assertEqual(json.load(response)['service'], 'LanAudio')
        finally:
            http.shutdown(); http.server_close(); udp.close(); worker.join()

    def test_windows_uses_existing_core_audio_backend(self):
        import volume_server_windows as windows
        with patch.object(app.os, 'name', 'nt'):
            app.configure()
        self.assertEqual(server.BACKEND, 'windows-core-audio')
        self.assertIs(server.volume_state, windows.volume_state)
        self.assertIs(server.capture_devices, windows.capture_devices)
        self.assertEqual(sorted(server.POINTS), list(range(1, 49)) + list(range(65, 71)))

    def test_all_station_points_and_ip_isolation(self):
        app.configure()
        app.configure()  # Reloading configuration must not duplicate groups.
        self.assertEqual(len(server.POINT_GROUPS), 9)
        self.assertEqual(sorted(server.POINTS), list(range(1, 49)) + list(range(65, 71)))
        with tempfile.TemporaryDirectory() as directory, patch.object(server, 'STATE_FILE', str(Path(directory) / 'microphone.json')):
            volume = {'volume': 50, 'muted': False}
            mic = {'muted': False}
            def captures(): return [dict(id='test', name='test', muted=mic['muted'])]
            def mute_source(_source, muted): mic['muted'] = muted
            def mute_output(muted): volume['muted'] = muted; return dict(volume)
            def set_volume(value): volume['volume'] = value
            with patch.object(server, 'capture_devices', captures), patch.object(server, 'mute_source', mute_source), \
                 patch.object(server, 'volume_state', lambda: dict(volume)), patch.object(server, 'set_muted', mute_output), \
                 patch.object(server, 'set_volume', set_volume):
                for name, ip, first in server.POINT_GROUPS:
                    udp = server.UDPService(('127.0.0.1', 0), owns_ip=lambda value: value == ip)
                    try:
                        udp.start()
                        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as client:
                            client.settimeout(3); client.connect(('127.0.0.1', udp.port))
                            def send(value):
                                client.send(value.encode('ascii'))
                                return json.loads(client.recv(4096))
                            info = send('STATUS')
                            self.assertEqual(info['points'], list(range(first, first + 6)), name)
                            self.assertTrue(info['desktopManaged'])
                            self.assertTrue(send(str(first))['ok']); self.assertTrue(mic['muted'])
                            self.assertTrue(send(str(first + 1))['ok']); self.assertFalse(mic['muted'])
                            self.assertTrue(send(str(first + 2))['state']['muted'])
                            self.assertFalse(send(str(first + 3))['state']['muted'])
                            volume['volume'] = 50
                            self.assertEqual(send(str(first + 4))['state']['volume'], 55)
                            self.assertEqual(send(str(first + 5))['state']['volume'], 50)
                            before = (dict(volume), dict(mic))
                            other = 7 if first == 1 else 1
                            for bad in ['49', '64', '71', '72', '01', str(other)]:
                                self.assertFalse(send(bad)['ok'])
                            self.assertEqual(before, (volume, mic))
                    finally: udp.close()


if __name__ == '__main__': unittest.main()
