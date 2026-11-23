# Qwen3-TTS Serena 旁路验证

本目录的 server.py 使用 faster-qwen3-tts 0.3.2，加载官方 Qwen3-TTS-12Hz-0.6B-CustomVoice，采用 Serena 女声。四个独立 CUDA Graph 工作进程共享请求队列，避免同一模型缓存被并发修改。输出为 24 kHz 单声道 int16 little-endian PCM，流式 HTTP 在 /inference_sft 接收 multipart tts_text。仅业务机和容器本机允许调用。

2026-11-20 已授权切换正式服务。现场旁路服务目录为 /opt/jiashidun/qwen-tts-stage，HTTP 端口 50013。模型文件清单与校验在该目录 model.sha256，下载版本记录在本地 .runtime/onsite/qwen-tts/revision.txt。运行时 wheels 包括 qwen-tts 0.1.1、faster-qwen3-tts 0.3.2、transformers 4.57.3、tokenizers 0.22.2、accelerate 1.12.0、huggingface-hub 0.36.0、sox 1.5.0，继承现场候选镜像里的 PyTorch 2.7.0/cu126。

单句基准和浏览器实测在 .runtime/onsite/qwen-tts。浏览器测试用保存的真实回答经 host-answer 输入，绕过 LLM，以单独测量合成和播放。双屏实测曾出现约 3.8 秒开口等待，语音连接亦曾超时，该限制已告知用户。正式入口关闭 THINKING_ACK，固定“我在”也使用 Serena。回滚脚本位于业务机 /opt/jiashidun/sigc-exhibition/backup/20261120-serena/rollback.sh。
