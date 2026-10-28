# 汕头数字人与 AI 问答服务器部署

汕头页面只沿用头像图片 `ai-avatar.svg` 和底座图片 `base.svg`。语音交互、SDK、接口、模型资源和配置均使用当前分支；页面从语音服务加载 `ChaobaoAssistant`。

## 现场服务

2026-10-21 已更新现场服务器，当前 SDK、数字人页、AI 问答页与 LiveKit 均已部署，并完成经正式 HTTPS 入口的合成语音往返验证。真人麦克风、声学环境与 Windows 实机仍需验收。

| 项目             | 地址 / 路径                                                                  |
| ---------------- | ---------------------------------------------------------------------------- |
| 业务服务器       | `192.168.112.23`                                                             |
| 模型服务器       | `192.168.112.22`                                                             |
| 语音服务部署目录 | `/opt/jiashidun/sigc-exhibition/voice-agent`                                 |
| 语音服务接口     | `http://192.168.112.23:30002`                                                |
| 数字人页面       | `https://192.168.112.23/ai-avatar/`                                          |
| 文字 AI 问答页   | `https://192.168.112.23/ai-qa/`                                              |
| ASR              | `http://192.168.112.22:50001/transcribe`                                     |
| TTS              | `http://192.168.112.22:50002/inference_zero_shot`                            |
| LLM 后端         | `http://192.168.112.23:5050`（agent/runs） |
| 陕投助手         | `agent-45f8f3bdbcf8` |
| 陕投知识库       | `kb_ex97vqvk9y` |

2026-10-21 登录现场系统确认，“陕投助手” `agent-45f8f3bdbcf8` 已关联用户指定的“陕投”知识库 `kb_ex97vqvk9y`。当前部署配置使用现场 Yuxi 的 agent runs 接口：`YUXI_CHAT_URL` 留空，填写 `YUXI_BASE_URL` 与 `YUXI_AGENT_SLUG`；本地已填写现场有效的 `YUXI_API_KEY`，并实测收到知识库流式回答。部署到服务器时也需填写现场密钥。此前的 `192.168.110.109` OpenAPI `/chat` 与其密钥不再用于这份配置。知识库网页 URL 不能直接作为 LLM 调用地址。密钥仅由语音服务后端读取。

ASR 使用当前端侧 VAD 分段，将 16kHz、单声道、16bit WAV 上传到 HTTP 接口，按返回的 `text` 继续当前唤醒和对话流程。现场实测已确认 `/transcribe` 接受 `file` 表单字段并返回 `text`；当前分支的 HTTP ASR 适配器也已实际调用通过。

## 纯文字 AI 问答页

`ai-qa/` 为独立的“陕投集团智能问答助手”页面，支持流式文字回答、连续追问、停止生成、复制回答和新建对话，适配桌面与手机。对话仅保留在当前页面；新建对话或刷新页面后清空，连续追问携带最近的对话上下文。

页面只调用当前服务的 `POST /api/qa`，由后端读取现有 LLM 配置并代理 SSE；不加载数字人 SDK，不创建语音会话，不请求麦克风，也不调用 ASR、TTS 或 LiveKit。即使语音服务尚未配置齐全，也可在 LLM 可用时单独使用文字问答。`PROVIDER=demo` 时返回本地演示文字，现场使用本目录环境文件中的正式 LLM 配置。

- 同机后端直接访问：`http://localhost:30002/shantou/ai-qa/`（端口以实际运行配置为准）。
- 现场 HTTPS 入口：`https://192.168.112.23/ai-qa/`。
- 独立静态托管时指定服务地址：`/ai-qa/?baseUrl=https://语音服务地址`。

LLM 密钥只放在服务端环境文件；网页没有密钥输入框，也不会把密钥发给浏览器。请求携带用户 / 助手的文字上下文，单个问题最多 2000 字。停止生成、新建对话或关闭页面会取消对应的后端 LLM 请求。

## TTS 音色

- `/inference_zero_shot` 为参考音频克隆接口，需要 `LOCAL_TTS_PROMPT_WAV` 和 `LOCAL_TTS_PROMPT_TEXT`。音频路径必须在语音服务运行的服务器或容器内可读；文本和 CosyVoice3 的标记要求以现场配置为准。
- 已从 `main` 恢复本目录 `storage_ai.wav`，并配置 `LOCAL_TTS_PROMPT_WAV=devtools/shantou/storage_ai.wav`（相对项目根目录）。它与 `main` 的默认 TTS 参考音频 `server/config/prompt_wav.wav` 内容完全相同：16kHz、16bit、单声道，约 13 秒。当前只保留这一份参考音频。
- 如果希望使用预置音色，现场确认支持 `/inference_sft` 后，修改 `LOCAL_TTS_URL`，并填写服务实际支持的 `LOCAL_TTS_VOICE`。此模式不需要参考音频。

参考音频已通过现场 ASR 还原文字，并补入本地忽略的 `.env` 及 `.env.example`；包含 CosyVoice3 所需的 `You are a helpful assistant.<|endofprompt|>` 前缀。实际零样本合成成功，生成音频再次识别得到“你好我是小能现场语音连接测试成功”。参考文字来自语音识别，并非恢复了旧服务器未入库的 `local.json`。现场预置音色列表尚未确认。

两种模式都要求 TTS 输出 24kHz、单声道、16bit little-endian 裸 PCM，与当前 LiveKit 音频通道一致；这与参考音频本身的 16kHz 采样率是两回事。

## 配置与启动

项目根目录需要当前分支的源码、生产构建、依赖以及当前 SDK 配套的模型和 vendor 资源。依赖和资源准备方式见[项目 README](../../README.md)。

本目录 `.env.example` 已填写现场地址。复制成 `devtools/shantou/.env` 后，补齐接口密钥、LiveKit 配置及上述 TTS 音色配置。这个文件被 Git 忽略，不要放进公开的静态网页目录。

在项目根目录构建：

```sh
npm ci
npm run build
```

按现场部署管理方式启动服务；直接运行 Node 时可使用：

```sh
node --env-file=devtools/shantou/.env dist/server/index.js
```

环境文件使用 Node 的 `--env-file` 显式加载，避免误用本机根目录 `.env` 中的百炼配置。启动前清理进程环境中同名的旧配置，因为进程环境优先于 `--env-file`。配置里的空白必填项需要补齐后才能使用语音。

现场现有系统使用 Docker Compose；接入现有 Compose 时，将这些环境变量传给语音服务容器，保留当前 SDK、端侧模型和整个 `devtools/shantou` 目录（包含 `ai-avatar`、`ai-qa` 和参考音频）。参考音频如需使用，也必须挂载到容器内配置的路径。现场主 Compose 已更新，当前实际部署的语音服务片段、Nginx 配置与离线 Dockerfile 保存在 [deploy/](deploy/compose-services.yml)。Compose 片段依赖现场已有业务网络，不能作为独立文件直接启动。

## HTTPS 与 LiveKit

`ai-avatar/nginx.conf` 是需要合并到现有 HTTPS `server` 块的反代片段，使用现场证书，页面分别为 `/ai-avatar/` 和 `/ai-qa/`，后端接口转发到 `30002`。不要占用现场 BI 已使用的 `3001`。

当前语音框架使用 LiveKit。除了语音服务，还需部署 LiveKit 并配置匹配的 `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET`：

- 浏览器：`LIVEKIT_URL=wss://192.168.112.23/livekit`，通过 HTTPS Nginx 代理信令。
- 语音后端：`LIVEKIT_INTERNAL_URL=ws://127.0.0.1:7880`；跨容器时改成容器能访问的地址。
- 媒体通道：按实际 LiveKit 配置开放 RTC TCP / UDP 端口，并设置浏览器可达的节点地址。仅代理 WSS 不足以传输媒体。
- 项目根目录 `docker-compose.yml` 中的 LiveKit 是本机开发配置，绑定 localhost，不能原样用于现场远程浏览器。

页面默认连接同源服务，打开后自动启动监听并加载当前配置的唤醒词；首次使用仍需通过浏览器麦克风授权。头像下方不显示状态文字，唤醒与播报状态继续通过底座光效反馈。调试其他服务地址时，可以使用 `/ai-avatar/?baseUrl=https://语音服务地址`。SDK 更新后在服务端重新构建并刷新页面，无需向头像目录复制 SDK。

## Windows 桌宠客户端

`ai-avatar` 另有透明悬浮、可拖动、托盘常驻的 Windows 桌面壳，工程与打包说明见 [Windows 桌宠](../../desktop/shantou-pet/README.md)。安装包连接同一套服务器语音服务，不携带模型或接口密钥，服务器部署流程保持本文件说明。客户端默认关闭麦克风，首次开启时请求授权。

## 验证范围

本地模拟测试覆盖 HTTP ASR 的分段、WAV 格式、取消和唤醒等待，以及 TTS 的两种参数格式、Yuxi 流式正文和打断。

2026-10-21 现场验证：

| 检查项 | 结果 |
| --- | --- |
| ASR `/transcribe` | 参考 WAV 上传成功，返回识别文字；当前适配器调用成功 |
| TTS `/inference_zero_shot` | 参考音频与文本合成成功，返回 `audio/L16` 裸 PCM；当前适配器调用成功 |
| TTS → ASR | 3.2 秒合成音频重采样后识别成功 |
| 旧语音服务 LLM | 旧 `/api/chat_stream` 实际返回“连接成功”；不等同于新版已配置完成 |
| 新版 SDK / 配置 | 正式 HTTPS 入口与 `30002` 均已切换当前服务，SDK / 配置 / 端侧资源返回 200 |
| LiveKit | 已部署 1.13.10；HTTPS `/livekit` 代理信令，7881/TCP 与 7882/UDP 传输媒体；实际局域网往返通过 |
| HTTPS | 已用原现场 CA 签发包含 `192.168.112.23` 的新服务证书；通过指定该 CA 的严格 TLS 验证，未关闭证书校验 |
| 现场新 LLM 配置 | 当前适配器实际流式调用成功，首个正文约 8.2 秒；返回知识库回答 |
| 纯文字问答页 | 本机网页与正式 `https://192.168.112.23/api/qa` 均实际收到现场智能体流式回答 |

本机语音链路实测：通过 rtc-node 发布合成提问“陕投集团的全称是什么？请简短回答”，由当前后端调用现场 ASR → 陕投助手 → TTS，收到 WebRTC 下行回答“陕投集团的全称是陕西投资集团有限公司。”，有效音频峰值约 0.344。此测试手动发送唤醒按钮与 VAD 事件，不代表浏览器本地 KWS / VAD、真实麦克风或 Windows 实机验收完成。

本机调试服务 `127.0.0.1:3111` 临时连接本机 LiveKit `127.0.0.1:7880`；这些开发环境覆盖值未写入现场环境文件，服务器部署仍应使用上文的现场 LiveKit 地址和正式密钥。

现场正式入口测试：客户端经 `https://192.168.112.23` 创建语音会话和控制连接，经 `wss://192.168.112.23/livekit` 传输信令，识别提问“陕投集团的全称是什么请简短回答”，返回并播放“陕投集团的全称是陕西投资集团有限公司。”；下行峰值约 0.370。验证客户端显式信任通过 SSH 取得的原现场 CA。

真实麦克风、浏览器本地唤醒、声纹、打断和 Windows 桌宠完整对话尚未完成现场验收。


## 2026-10-21 实际部署与回退

- Docker 镜像：语音 / 网页服务为 `jiashidun/sigc-voice-agent:20261021-autolisten`，LiveKit 沿用 `jiashidun/sigc-voice-agent:20261021-sdk`；Linux x64、Node.js 24，包含当前构建、端侧模型、Linux 原生 RTC 依赖及 LiveKit 1.13.10。镜像不含接口密钥。
- 发布目录：`/opt/jiashidun/sigc-exhibition/voice-agent/releases/20261021-151110/app`。`release.json` 记录基础提交与关键文件 SHA256；本次包含尚未提交的工作区修改。
- 运行配置：`voice-agent/shared/voice-agent.env`、`voice-agent/shared/livekit.yaml`，仅保存在服务器，权限 600；使用随机生成的正式 LiveKit 密钥。
- 容器：`sigc-voice-agent`、`sigc-livekit`，由现场主 Compose 管理，设置 `restart: unless-stopped`。Nginx 沿用 `sigc-nginx`，已重载当前代理配置。
- LiveKit 的 7880 信令端口只映射服务器 localhost；局域网媒体使用 `192.168.112.23:7881/TCP` 与 `7882/UDP`。宿主防火墙已持久放行这两个媒体端口。
- 证书：`nginx-ssl/certs/server.crt` 为新服务证书链，`ca.crt` 为原现场签发证书。客户端首次使用应信任现场 CA；公开下载路径为 `/shantou-ca.crt`，指纹 `E6:36:7C:54:C9:B5:D9:A9:82:59:4A:2D:5D:FC:83:26:BC:2F:85:81:07:D7:57:DC:3C:76:BC:08:A7:35:FE:08`。不要分发 `server.key`。
- 备份：`/opt/jiashidun/sigc-exhibition/backup/voice-agent-20261021-151110`，保留旧 Compose、Nginx / TLS、旧源码归档与容器信息；旧镜像仍在。

更新后日常启动与查看状态：

```sh
cd /opt/jiashidun/sigc-exhibition
docker compose up -d --no-build livekit voice-agent
docker compose ps livekit voice-agent
docker compose logs --tail 100 voice-agent livekit
```

需要恢复旧版时，在服务器执行以下已生成的回退脚本。它会恢复旧后端镜像、Nginx 与原证书，停用本次 LiveKit，并移除本次新增的两个媒体端口规则：

```sh
/opt/jiashidun/sigc-exhibition/backup/voice-agent-20261021-151110/rollback.sh
```

回退后，旧版没有新版 SDK 和纯文字问答接口，当前桌宠无法再连接这套旧接口。

页面自动监听更新的备份位于 `/opt/jiashidun/sigc-exhibition/backup/avatar-autolisten-20261021-153326`，保留更新前 Compose 和两个页面文件。此更新仅切换 voice-agent 容器，LiveKit 与现场模型配置保持原部署值。
