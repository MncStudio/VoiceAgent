# 陕投本地中文语音合成

运行 Icefall AISHELL-3 VITS 中文模型，默认女声音色 ID 为 1（SSB0009），由 AISHELL_SPEAKER_ID 配置。模型原始采样率为 8 kHz，服务输出 VoiceAgent 使用的 24 kHz、单声道、16 位小端 PCM。该模型适合普通话播报，英语文本需另行验证。

- [Sherpa-ONNX 模型包及用法](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/vits.html#aishell3-chinese-multi-speaker-174-speakers)
- [OpenSLR AISHELL-3 训练数据](https://www.openslr.org/93/)

现场模型机目录为 `/opt/jiashidun/aishell-tts`。将模型解包到 `vits-icefall-zh-aishell3/`，将 Dockerfile 所需的 Python 3.10 Linux x86-64 wheels 放入 `linux-wheels/`，包括 `sherpa-onnx-core` 及其依赖。执行 `docker build -t jiashidun/aishell-tts:20261120-sweet .` 和 `docker compose up -d --wait`。

语音助手使用 `LOCAL_TTS_URL=http://192.168.112.22:50012/inference_sft`，并设置 `LOCAL_TTS_LONG_PREBUFFER=false`。接口接受 multipart 的 `tts_text`，每段完整合成后返回 PCM，语音助手负责按顺序播放和打断。默认只允许业务机和容器本机发起合成。

生产回滚使用业务机的 `/opt/jiashidun/sigc-exhibition/backup/20261120-sweet-aishell-tts/rollback.sh`。

默认语速为 1.1 倍，由 AISHELL_SPEECH_SPEED 配置。
