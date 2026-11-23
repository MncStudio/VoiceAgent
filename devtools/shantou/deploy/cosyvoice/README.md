# CosyVoice3 原音色特征复用与推理加速候选

使用现场原版 Fun-CosyVoice3-0.5B 权重和参考音。在隔离实例完成开口时间、音频供给缺口和打断验收后再发布。

## 构建

基底为 jiashidun/cosyvoice3-api:2026.11.11-stream。
将 Linux x64 / Python 3.10 对应的 vLLM 0.9.0、Torch 2.7.0、CUDA 12.6、
transformers 4.51.3、numpy 1.26.4 及完整依赖 wheel 放到 wheels/ 后构建 Dockerfile。
补丁校验现场运行时代码 SHA256，版本不符即终止。

将原模型目录只读挂载到 /original-model，在容器可写目录 /staged-model 创建指向原文件的链接，
设置 COSYVOICE_MODEL_DIR=/staged-model，然后启动原服务命令。
vLLM 导出目录为 /staged-model/vllm，显存预算为 GPU 总量的 16%，
使用 V0 eager 模式、最大上下文 1024 token、单请求解码。

原参考音和对应文字分别只读挂载，通过 COSYVOICE_REFERENCE_WAV 和
COSYVOICE_REFERENCE_TEXT_FILE 指定。启动时归一化文字并预计算一个固定音色特征。
健康接口 reference_preset_ready 表示注册完成。

POST /inference_zero_shot 接受原有 tts_text、prompt_text、prompt_wav 和 stream。
音频 SHA256 与归一化文字同时匹配时复用特征，其余请求走原流程。
输出为 24kHz 单声道 PCM，日志记录排队、前处理、解码和波形生成耗时。

业务后端 LOCAL_TTS_LONG_PREBUFFER 默认为 false。
开启后，在首批音频到达时，累计朗读正文至少 30 个文字或数字的回答启用跨段缓冲。
累计 3.6 秒 PCM、等待 3 秒或合成完成任一满足就开始播报。
每轮最多等待一次，取消丢弃旧轮音频。

## 验收

20 条短答、20 条真实长答、3 条压力长句配对。
短答开口中位数至少提前 200ms，P95 退化不超过 200ms。
真实长答开口中位数不慢于基线，供给缺口 P95 不超过 500ms。
双会话、取消后下一轮、完整朗读和音色也须通过现场验收。
正式切换前备份两个服务的镜像和 Compose，先验证一块屏幕。
