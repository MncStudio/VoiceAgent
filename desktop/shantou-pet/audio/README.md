# 内置收音与音量服务

`volume_server.py` 和 `volume_server_windows.py` 原样来自用户项目 `moHui/LanControl/程序`，分别为 2.1.0 和 2.1.2；平台音频操作、HTTP 接口和 UDP 点位协议保持原实现。

数字人通过 `desktop_audio.py` 启动它们，统一识别本机展位 IP。原 1–48 与调度中心 65–70 音频点保留；49–64、71–72 等数字人点仍由业务服务器处理，不在本机执行。未匹配展位 IP 时不会执行其他展位的 UDP 控制。

服务后台监听 TCP / UDP 8765，沿用原麦克风策略文件（Windows `%LOCALAPPDATA%/LanControl/microphone.json`，麒麟 `~/.config/lancontrol/microphone.json`），启动不会擅自开麦、解除静音或改变音量。HTTP 状态及 UDP STATUS 为只读探测。

父进程管道关闭时，后台进程自动退出。已有兼容 LanAudio 服务时由数字人复用，避免冲突；不会停止未知进程，也不会删除原任务计划或用户服务。

Windows x64 使用官方 Python 3.13.17 嵌入式发行包，保留发行包内许可证，无需客户安装 Python 或下载依赖。构建时放入 `build/python-embed/python-3.13.17-embed-amd64.zip`，SHA256 为 `9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38`。官方源为 `https://www.python.org/ftp/python/3.13.17/python-3.13.17-embed-amd64.zip`。麒麟使用 `/usr/bin/python3` 与桌面会话的 pactl / wpctl。
