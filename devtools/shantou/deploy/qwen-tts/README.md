# Qwen3-TTS Serena 旁路验证

## 普通话一致性参数与试听记录（2026-11-25）

用户依次试听 0.65、0.5、0.1 后选定 0.1，已部署到现场 `192.168.112.22:50013`。网关默认值和 Compose 配置均为 0.1，服务重启后核实实际参数为 0.1。从业务机 192.168.112.23 实测首段 PCM 433ms 返回，合成耗时 2107ms，得到 5827ms 音频，问答服务健康检查正常。备份及回滚脚本在 `/opt/jiashidun/qwen-tts-stage/backups/temperature010-20261125-183741/`。Windows、麒麟客户端无需重新打包。

网关新增 `QWEN_TTS_TEMPERATURE`，在调用流式接口时显式传入；只修改模型目录的 `generation_config.json` 不会覆盖加速接口自己的默认参数。此次只调整主 Talker 温度，其余采样参数、Serena 音色、Chinese 语言和 1.1 倍语速保持一致。Predictor 的 CUDA Graph 内仍沿用原来的采样参数。现场 Compose 2.27 不支持原有的 `gpus: all` 写法，配置同步改用 GPU 设备预留；实际部署保留当前容器的运行参数，仅重启网关。

在现场 GPU 上另起临时进程生成了三句话，每种参数重复两次，共 12 份 WAV；进程显存上限为整卡的 7%，测试完成已退出，正式服务没有重启或切换参数。原参数剔除第一条冷启动后首包中位耗时 328ms，候选为 357.5ms。这只是直接合成的首包耗时，不含 LLM、网络播放和完整句等待时间。音频已成功生成；是否改善陕西口音需人工试听，不能由时延数据证明。

重跑试听（在已有模型的容器内，保留足够空闲显存）：

```sh
python compare.py --model /model --output /work/audition-new
```

继续降低的试听版本使用 `--candidate-temperature 0.5 --candidate-only`，沿用同样的三句话、每句两次和随机种子；只生成候选音频，不替换正式服务参数。

VoiceAgent 新增 `TTS_SENTENCE_MODE=sentence` 候选开关，保留首句逗号上下文；长段超过 60 字仍会切开，避免一直等待句号。默认 `balanced` 保留原有快速首段行为。该开关已做增量文本、引用过滤及原始字幕偏移回归；尚未在正式服务开启，实际问答首音等待需现场确认。

正式服务已采用 `QWEN_TTS_TEMPERATURE=0.1`（未配置环境变量时也默认 0.1）。完整句分段是独立候选项，本次未开启；若后续选用需部署 VoiceAgent 后端并设置 `TTS_SENTENCE_MODE=sentence`。采样温度回滚到 0.9 可修改环境变量并重建容器，或使用上述备份中的回滚脚本恢复此次部署前的网关及配置。

现场核实 `WAKE_ACK_FILE` 与文字均为“我在请说”，已走固定 WAV，无需重新合成。`THINKING_ACK` 当前为空，保留关闭；代码在启用等待提示时会预合成并缓存，但该缓存不跨进程重启，不等同于永久固定录音。

本目录的 server.py 使用 faster-qwen3-tts 0.3.2，加载官方 Qwen3-TTS-12Hz-0.6B-CustomVoice，采用 Serena 女声。四个独立 CUDA Graph 工作进程共享请求队列，避免同一模型缓存被并发修改。输出为 24 kHz 单声道 int16 little-endian PCM，流式 HTTP 在 /inference_sft 接收 multipart tts_text。仅业务机和容器本机允许调用。

2026-11-20 已授权切换正式服务。现场旁路服务目录为 /opt/jiashidun/qwen-tts-stage，HTTP 端口 50013。模型文件清单与校验在该目录 model.sha256，下载版本记录在本地 .runtime/onsite/qwen-tts/revision.txt。运行时 wheels 包括 qwen-tts 0.1.1、faster-qwen3-tts 0.3.2、transformers 4.57.3、tokenizers 0.22.2、accelerate 1.12.0、huggingface-hub 0.36.0、sox 1.5.0，继承现场候选镜像里的 PyTorch 2.7.0/cu126。

单句基准和浏览器实测在 .runtime/onsite/qwen-tts。浏览器测试用保存的真实回答经 host-answer 输入，绕过 LLM，以单独测量合成和播放。双屏实测曾出现约 3.8 秒开口等待，语音连接亦曾超时，该限制已告知用户。正式入口关闭 THINKING_ACK，固定“我在”也使用 Serena。回滚脚本位于业务机 /opt/jiashidun/sigc-exhibition/backup/20261120-serena/rollback.sh。
