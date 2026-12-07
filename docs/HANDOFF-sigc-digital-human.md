# 陕投展厅数字人 · 交接文档（可直接丢给新对话）

> 用途：换对话/换人继续这个任务时，把本文件整段贴给模型即可，不必再翻历史。
> 更新：2026-12-03 15:32　当前线上镜像 `jiashidun/sigc-voice-agent:20261203-interrupt-hold`（在同事 12-03 的 `20261203-invest-ack-delay` 之上叠加）；桌宠 1.0.39 已在下载页上架（展位尚未安装）
> 密钥一律不写在本文件里，只写「在哪读」，见第 11 节。

---

## 1. 给新对话的开场提示词（复制这一段）

```
你是「陕投展厅数字人」项目的运维/开发助手。环境是一台 Linux 服务器，你用终端在
/opt/jiashidun/sigc-exhibition 目录下作业。请先读我贴的《交接文档》再动手。

硬性要求：
1) 不要凭空假设表名、字段名、镜像名、路径；先读文件/查库确认再改。
2) 任何写操作前先备份（文件复制成 *.bak-日期，数据库用事务），并做成幂等，避免重复创建。
3) 不要在任何输出里回显密钥（voice-agent.env、EXHIBIT_SWITCH_TOKEN、数据库口令等）；
   需要用到时通过容器内环境变量间接传递，不要把值打印到终端。
4) 改 dist 产物（voice-agent/releases/*/image/index.js）必须先用
   backup/20261127-reapply/verify-release.py 自检 5 项，缺项不能发版。
5) 改完必须验证：容器内真实语音链路跑一遍（脚本见第 7 节），贴出日志证据再下结论。
6) 结论要区分「已验证」和「未验证」；没做到的直说。

当前第一优先级：保证展厅现场“说某个展项 → 立刻念该点位预设讲解词”，
不要出现“屏切了但念的是模型自由发挥”“等模型思考 6~9 秒”这类回归。
```

---

## 2. 环境与连接方式

| 项 | 值 |
|---|---|
| 服务器 | `192.168.112.23`（另有 `172.16.3.86`），SSH 用你们平时的账号登录，root 作业 |
| 项目目录 | `/opt/jiashidun/sigc-exhibition`（compose 工程根） |
| 语音服务 | 容器 `sigc-voice-agent`，镜像 `jiashidun/sigc-voice-agent:20261127-instant-reply` |
| 对外端口 | `192.168.112.23:8765/udp`（数字人控制）、`0.0.0.0:30002/tcp`（网页/接口） |
| 智能体平台 | yuxi：容器 `sxzk-api` / `sxzk-worker`，入口 `http://192.168.112.23:8080/yuxi/...`，基址 `:5050` |
| yuxi 数据库 | 容器 `smartcore-postgres`，`psql -U postgres -p 15432 -d yuxi` |
| 知识库 | `kb_qqs5hfottg`（名称「陕投展厅讲解」），绑定 agent id=1360 |
| ASR / TTS | `192.168.112.22:50001`（ASR）、`192.168.112.22:50013`（TTS，compose 内覆盖） |
| 现场大屏 | UDP `:9999`，报文 `{point}`。序章 `192.168.112.2`、投资建设 `.150`、人力 `.11`、党建 `.12`、未来 `.13`、经营管控 `.8/.9/.10` |

常用命令：

```bash
cd /opt/jiashidun/sigc-exhibition
docker compose ps
docker logs --since 10m sigc-voice-agent | tail -50
docker compose build voice-agent && docker compose up -d voice-agent     # 发版
docker restart sigc-voice-agent                                          # 只重载挂载的 JSON 话术
```

> 注意：`/opt/smartcore` 那套 compose 必须带 `--project-directory /opt/smartcore`，否则相对挂载解析错，`sxzk-sandbox-provisioner` 会重建失败。

---

## 3. 系统链路（一问一答怎么走）

```
现场麦克风 → livekit(sigc-livekit) → voice-agent 做 ASR/VAD/唤醒
   ├─ 关键词命中展屏规则 → 直接发 UDP 切屏 + 念该点位预设讲解词（不调模型，最快）
   └─ 没命中 → 调 yuxi 智能体（agent 1360）
         ├─ 知识库预检索注入 prompt（kb_qqs5hfottg）
         ├─ 需要换屏 → 调工具 http.switch_exhibit_screen → POST /api/exhibit-screen/switch
         │     ├─ 成功 → voice-agent 立即插播该点位讲解词并打断模型
         │     └─ page_not_in_booth（页面不属于本展位、没发包）→ 不插播，模型回答和图表照常下发
         └─ 需要图表 → 正文末尾输出 ```echarts JSON → VoiceAgent 提取 → done.chart（不朗读 JSON）
```

关键日志关键字（判断走了哪条路）：

| 日志 | 含义 |
|---|---|
| `[voice-point] UDP 已发送 { title, point, host, port }` | 关键词路径发了一包（每轮最多一次） |
| `[exhibit-switch] UDP 已发送 …` / `立即播报点位讲解词（不等模型）` | 工具路径切屏成功并立即插播 |
| `[exhibit-switch] 未切屏 page_not_in_booth / unknown_page / negated / duplicate` | 被规则拦下，没发包（20261202 起不插播别处讲解词，交模型作答；`negated`/`duplicate` 同） |
| `[exhibit-switch] 展位无此页面，不插播讲解词（保留模型回答）` | 20261202-keep-model-answer 的新行为（旧版这行是「改播该页面讲解词」） |
| `[exhibit-switch] 点位话术已载入 92` | 启动时成功加载话术表（若是「加载失败」= JSON 坏了） |

---

## 4. 当前线上状态（2026-12-03）

- **当前线上（2026-12-03 15:31）**：compose `build.context = ./voice-agent/releases/20261203-interrupt-hold/image`，`image = …:20261203-interrupt-hold`（容器内 `index.js` md5 `b6f02744af36cd5c3e7849f6d71d6c3b`，237537B；镜像 sha256 `2d5c3071bad9…`）
  - 需求（15:29）：「进入思考之后 点击打断 也进入等待唤醒状态 不要再继续听了」。
  - 改动：`interrupt(reason, heard, manual)` 里 `manual && reason === "stop" && state === "THINKING"` 分支，原来 `setState("LISTENING")` + `listen("query", 0)`，改为 `followupUntil = 0` + `setState("IDLE")` 并 return——不再开麦。
  - 验证（ws 打断探针 `probe-interrupt.mjs`）：10ms `IDLE/wake-required` → 21ms `THINKING` → 772ms 发 interrupt → `INTERRUPT` → 774ms `IDLE/wake-required`（`followupUntil=0`），之后 6s 无 `LISTENING`、无新转录；营收题回归 16.3s 正常回答 + bar 图，DONE 后 `wake-required`。
  - 备份 `backup/20261203-interrupt-hold/{docker-compose.yml.before,index-fix7.js,patch-interrupt-hold.py,deploy-interrupt.sh,README.md}`；回滚 `cp backup/20261203-interrupt-hold/docker-compose.yml.before docker-compose.yml && docker compose up -d --build voice-agent`。
  - 注意：只有“手动打断且当时在思考”走新分支；播报中打断、语音说“停止/下一个”仍回 IDLE；`ANSWER_HOLD` 管“答完”的行为，二者独立。

- 上一版（20261203-answer-hold-v2，12-03 15:22）：compose `build.context = ./voice-agent/releases/20261203-answer-hold-v2/image`，`image = …:20261203-answer-hold-v2`（容器内 `index.js` md5 `ba5abb77be875f50419d96f19707659f`，237442B；镜像 sha256 `bd035bcf938a…`）
  - 基底是同事 12-03 并行改的 `20261203-invest-ack-delay`（交互状态 getStatus/getStatusEvents、静默点位、唤醒回声等），本会话只在其上叠了两处：播报过滤 + 回答结束即待命。
  - 需求（12-03 15:13）：「不要数据来源了 并且 数字人回答完成之后不要听声音了 直接进入 等待唤醒状态」。
  - 过滤：新增 `answerSourceCut()`（在 `answerMetaTail()` 之前调用）：删掉括号内的来源/时效（如「（数据截至2026年11月19日）」）；「数据来源/数据来自/数据时效/采集时间/数据更新于/数据截至…」整条子句丢弃；子句前面还有正文（≥6 字）时只切掉后面那截；整句只剩元信息就不念。`respond` 收尾的空输出兜底也会先过这个函数。
  - 续问：`ANSWER_HOLD: "true"`（compose environment）→ `respond` 结束 `followupUntil=0`，`setState("IDLE")` 发出的 state 里 `interaction` 立刻是 `wake-required`，也不再排 10s 续问定时器；不设该变量时行为与旧版一致。
  - 单测：`backup/20261203-answer-hold-v2/test-sourcecut.cjs`（12 例）+ `test-metatail.cjs`。关键用例：「…966.9 万吨。数据更新于 2026 年 11 月 19 日。」→ 只留「…966.9 万吨。」；「数据来自PLC时序库，最新采集时间为…」→ 整句不念；「截至2026年11月19日，销量58.52万吨。」保留（无「数据」限定）；「数据表明，…」保留。
  - 线上实测（文本会话，15:22 部署后）：营收题 16.6s →「陕投集团2023年营业收入为194.53亿元，…」+ bar 图；DONE 后 STATE 立即 `IDLE / wake-required / followupUntil=0`，6s 内不出现 followup。冯家塔销量题两次分别返回「暂未查询到…数据」「暂时没有查到相关内容。」（Yuxi 取数这题不稳，与本补丁无关）。
  - 备份 `backup/20261203-answer-hold-v2/{docker-compose.yml.before,index-fix6.js,patch-answer-hold-nosource.py,test-sourcecut.cjs,test-metatail.cjs,README.md}`；v1（15:19 上线、15:22 被 v2 替换，补「数据更新于」漏网）在 `backup/20261203-answer-hold/`。
  - 回滚：`cp backup/20261203-answer-hold-v2/docker-compose.yml.before docker-compose.yml && docker compose up -d --build voice-agent`。
  - 注意：过滤只在 voice-agent 侧；Yuxi 控制台（智能体自己的对话记录）仍显示「数据来源…」原文。

- 历史（20261202-meta-tail，12-02 18:36 上线）：compose = `./voice-agent/releases/20261202-meta-tail/image`，`image = …:20261202-meta-tail`（容器内 `index.js` md5 `5ab7448648725c3e76c15dc1e1a2b636`）
- 该产物 = `FROM 20261202-answer-rescue` + **播报过滤「字段尾巴」补丁**（脚本 `backup/20261202-meta-tail/patch-meta-tail.py`，2 处唯一锚点）
  - 现象（18:31 实测）：「冯家塔煤矿上月销量」回答尾部把工具字段念了出来——「…859.22万吨。数据来源：plc / coal_mpr_cs_01数据时效：2026-11-19」；原 `/数据源/` 规则匹配不到「数据来源」。
  - 修法：新增 `answerMetaTail()`——句中出现 `数据来源|数据时效|数据表|数据字段|物理表|字段名|字段列表|表名|更新时间|更新日期|采集时间|统计口径|计量单位` + 冒号时，前半段有正文（≥6 字）就只切掉标签及之后；整句都是字段就丢；「数据来自PLC时序库，最新采集时间为…」这类无冒号句子不动。
  - 单测（`backup/20261202-meta-tail/test-metatail.cjs`）：`…859.22万吨（数据截至2026年11月19日）。数据来源：plc / coal_mpr_cs_01数据时效：2026-11-19` → `…859.22万吨（数据截至2026年11月19日）。`；`数据时效：2026-11-19` → 丢；`根据查询结果，…58.52万吨。` 仍救援。
  - 端到端：冯家塔销量 27.3s →「冯家塔煤矿上个月（2026年11月）的煤炭销量为859.22万吨。」（尾巴消失，1 个 delta）；营收题文本 + bar 图无回归。
- 上一版（20261202-answer-rescue）= `FROM 20261202-keep-model-answer` + **播报过滤「数据句救援」补丁**（脚本 `backup/20261202-answer-rescue/patch-answer-rescue.py`，2 处唯一锚点）
  - 事故（18:1x）：问「冯家塔煤矿上个月煤炭销量」，模型答「根据查询结果，冯家塔煤矿上个月（2026年10月）的煤炭销量为58.52万吨。数据来自PLC时序库，最新采集时间为2026年11月19日。」，数字人**只念了后半句**、前半句没念也没显示。
  - 根因：`ANSWER_HARD_DROP_RES` 里 `/​(搜索|检索|查询)(结果|一下)/iu`（去过程句用）把整句判成独白丢弃，数字一起没了；过滤器输出同时喂 `emit delta` 与 TTS，所以「没读也没显示」。
  - 修法：新增 `answerRescueData()`——命中独白但句子里有明确数据（`ANSWER_DATA_RE`，如 `58.52万吨`）时，剥掉「根据查询结果，」「查询结果显示」这类引导从句后重判，剩下的结论句照常播报；纯过程句仍丢。
  - 单测（线上 bundle 抽函数跑）：`根据查询结果，冯家塔…58.52万吨。` → `冯家塔煤矿上个月（2026年10月）的煤炭销量为58.52万吨。`；`2024年，公司营收231.56亿元。` 不动（不剥年份）；`让我看看，…58.52万吨。` 仍丢。
- 上上版：`20261202-keep-model-answer` = `FROM 20261202-current-turn`（静默切屏改为「手动唤醒才恢复」）+ 保留模型回答补丁（见 `backup/20261202-keep-model-answer/`）
- 环境变量：`EXHIBIT_SILENT_POINTS="PLAY_VIDEO,OPEN_DOCUMENT"`（`EXHIBIT_SILENT_SECONDS` 自 current-turn 起不再使用）
- 静默点位行为：UDP 照发 → 不念讲解词、打断当前播报、暂停收音，**持续暂停直到手动唤醒**（按钮/「你好小能」）
- 20261202-keep-model-answer 修的 3 件事（脚本 `backup/20261202-keep-model-answer/patch-keep-model-answer.py`，4 处唯一锚点）：
  1. **展位无此页时不再用别处讲解词顶掉模型回答**。原逻辑在 `page_not_in_booth` 时调 `exhibitInject(altText)` → `exhibitTakeover=true` + `llmAbort.abort()` + 跳过 `chartStream.finish()`，模型正在生成的结论和图表一起丢。线上事故（16:2x）：问「陕投集团近三年营业收入」，模型调 `http_switch_exhibit_screen` 切「营业收入」，该页属于 192.168.112.8、用户当前展位 192.168.112.9 → `page_not_in_booth` → 只播了 JG_L_01 的「这里展示公司近年营业收入及同比变化趋势。」（无数字、无图表）。
  2. `[cite source="…" type="file"]` 方括号引用标记不进朗读/显示（原来只过滤 `<cite>`）。
  3. 播报过滤的独白判定补 `用户询问|提问`；“用户询问…”这类旁白不再被当正文念。
  4. `CHART_PROMPT` 从「若用户明确要求图表才出图」改成「多数值的对比/趋势/构成默认出图，只有一个数值或没有可靠数值不出图」。
- 沙箱对照实测（容器内另起 30999 基线 / 30998 补丁，mock LLM，假展位 `192.168.112.8/9:18765`）：
  | 场景 | 基线 30999 | 补丁 30998 |
  |---|---|---|
  | 切「营业收入」（不在本展位） | delta 只有「这里展示公司近年营业收入及同比变化趋势。」，chart 无 | delta「…2025年229.58亿元，2024年231.56亿元，2023年194.53亿元。」，chart=bar |
  | 切「核心财务指标」（本展位，sent） | 播「这里展示公司核心财务指标。」并打断模型 | 同左（按现场要求保留） |
  | 不切屏 | — | 数字句 + bar 图 |
- 线上实测（部署后，真 Yuxi）：「陕投集团近三年的营业收入是多少」16.5s → 文本「2023年194.53亿元，2024年231.56亿元，2025年229.58亿元。」+ bar 图；「陕投集团2025年的营业收入是多少」单值 → 不出图；「陕西能源主要做什么业务」叙述题 → 26.4s 正文、不出图。
- **字幕（对话面板）隐藏靠客户端**：展位大屏实际跑的是本地安装的桌宠（Electron，1.0.37），服务端 `/shantou/ai-avatar/avatar.js` 补丁只影响浏览器页面。桌宠 1.0.39 已加 `silent-switch` 处理：静默期间隐藏对话面板与气泡、不改字幕偏好、恢复后不把旧回答盖回视频，下一次真实提问再显示
- 客户端下载页 `https://192.168.112.23/windows-download/` 已更新到 1.0.39：麒麟 deb 101001196B（sha256 `ee7b88f5ad3b1d09d79ff0825f7d2628e2c51a1d865756182ce63ff36466afa7`）、Windows 便携 zip 171313014B（sha256 `628839d53d1ad19322de37b33212719f8e920568528fa6931532065923262607`）；发布方法见 §7 H
- 运维坑（2026-12-02 18:2x 实际发生）：Yuxi 智能体死循环（`query_dataset` 连调 63 次）会把 .22 llama.cpp 的 slot 占满（单 slot 上下文 65536，`--ctx-size 131072 --parallel 2`），现场表现是数字人长时间不回答（Yuxi `AgentModelStreamTimeout` 240s 空闲超时）或 `Yuxi chat 回答失败`。处理：`ssh 192.168.112.22 'docker restart jiashidun-qwen'`（约 35s 可服务），再确认 `curl http://192.168.112.22:8000/v1/models` 与一次 16 token 的 chat 请求在 1s 内返回。
- 自检：`verify-release.py` 5 项全 OK（切屏接口 / EXHIBIT_REPLY_FILE / createAnswerFilter / exhibitInject / VOICE_POINT_TEXT_TRIGGER）
- 容器内 md5：`index.js 974c75fa167d1ff25615f21910ab4737`、`avatar.js` 沿用 current-turn 产物（54994331cc3fce8bd189b20bc076683c）
- 静默链路沙箱实测（2026-12-02，容器内另起 30999 实例，假展位 193.168.1.99，不碰现场大屏）：发「测试播放主题宣传片」后控制通道事件时序为 `voice-point sent 7ms → interrupted 8ms → input-gate true 8ms → silent-switch true 8ms → 4009ms silent-switch false → 4010ms input-gate false`，全程无 delta/ack/utterance（不说话），4 秒后自动恢复。
- 实测（2026-11-27 基线，讲解链路逻辑未变）：
  | 说法 | 首句耗时 | 结果 |
  |---|---|---|
  | 公司简介 | 22ms | 念 gsjj 预设词（与 JSON 逐字一致） |
  | 介绍一下企业文化 | 12ms | 念 qywh 预设词 |
  | 介绍一下企业文话（同音错字） | 15ms | 模糊命中，同上 |
  | 不要切换企业文化 | 9.4s | negated，不发 UDP，模型作答 |
  | 用柱状图展示第一组10项，第二组20项 | — | done.chart 正确，JSON 不朗读 |
  | 2021年发生了什么 | 9.1s | 不切屏，知识库作答 |

---

## 5. 数据与配置在哪

| 要改什么 | 文件/表 | 生效方式 |
|---|---|---|
| **某点位念什么**（最常用） | `voice-agent/shared/exhibit-replies.json`（只读挂载到容器 `/app/exhibit-replies.json`） | `docker restart sigc-voice-agent`（**必须重启**，只在启动读一次） |
| 哪些点位切屏后不说话 | compose env `EXHIBIT_SILENT_POINTS`（默认 `PLAY_VIDEO,OPEN_DOCUMENT`，可写 `host:point`） | `docker compose up -d voice-agent` |
| 静默多久后恢复 | compose env `EXHIBIT_SILENT_SECONDS`（默认 6，夹在 1–30） | 同上 |
| 什么话算“要切这个页面” | `voice-agent/releases/*/image/devtools/shantou/voice-points.onsite.json` 的 `keywords`（随镜像） | 重建镜像 |
| 切屏目标 IP/端口 | 同上文件的 `target.{host,port}` | 重建镜像 |
| 智能体提示词 / 工具绑定 | yuxi DB：`agents` id=1360 的 `config_json->context->{system_prompt,tools}` | `docker restart sxzk-api sxzk-worker` |
| 切屏工具定义 | yuxi DB：`custom_tools` where `slug='http.switch_exhibit_screen'`（id=1） | 同上 |
| 知识库内容 | yuxi 知识库页面「陕投展厅讲解」，或脚本 `backup/20261125-kb/build-docs.py` | 上传即生效 |

`exhibit-replies.json` 结构：

```json
{
  "default": "",
  "points": {
    "gsjj": "…（序章·公司简介讲解词）",
    "192.168.112.2:gsjj": "…（同点位不同展位可分开配）",
    "JG_L_02": "…（公司股票动态）"
  }
}
```

查表顺序：`宿主:点位` → `点位` → `default`。当前 92 个键（45 个纯点位）。

---

## 6. 两条切屏链路的实现要点（改代码前必读）

1. **关键词路径**（语音为主）：`deliverQuestion()` 先跑 `onVoiceQuestion` 匹配规则；命中且单目标、非否定 → 发 UDP，然后用该点位固定词开轮，**本轮完全不调用大模型**（`respond(text, exhibitFixed)`）。
   - 去重：规则匹配是逐字的，命中后本轮不再进模型，因此不可能二次发包。
2. **工具路径**（关键词没命中）：模型调 `http.switch_exhibit_tool` → `/api/exhibit-screen/switch`：
   - 展位只认语音会话的 `screenIp`（`X-Real-IP` + `X-Avatar-Proxy-Key` 绑定），调用方不能指定展位；
   - 页面必须属于该展位，否则 `page_not_in_booth`；
   - 去重键：会话 id + 轮次 id；同点位 20s 窗口不重发；
   - 返回 `sent` 时调用 `engine.exhibitInject(fixedText)` 立即插播并 `abort` 大模型流；
   - `ack` 恒为 `none`：**没有大屏回执**，只能表述“切换指令已发送”。
3. 兜底：整轮没有任何文本时补一句「暂时没有查到相关内容。」，避免静音。
4. **静默点位**（2026-12-02，`EXHIBIT_SILENT_POINTS`）：命中后两条链路都先拦掉兜底句，不做播报。
   - 关键词路径：`deliverQuestion` 命中单目标后先判 `exhibitSilentPoint()`，命中则 `clearTimeout(voiceFallback)` + `silentSwitch()`，**不开轮**（否则 300ms 后会进模型，必念兜底句）；
   - 工具路径：`/api/exhibit-screen/switch` UDP 成功回调里静默点位改调 `silentSwitch()`，不调 `exhibitInject()`；
   - `silentSwitch()`：`cancel()` → 发 `interrupted` → 置 `silentGate` → 发 `input-gate true`（页面 SDK 把麦克风增益归零）+ `silent-switch true`（页面临时隐藏字幕）→ `EXHIBIT_SILENT_SECONDS` 后 `releaseSilentSwitch()` 恢复；
   - **坑**：`cancel()` 里的 `releaseInput()` 会异步发 `input-gate false`，已在 `releaseInput` 内改成 `active: !!this.silentGate` 兜住；后续改这块别退回去，否则静默期间会把收音重新打开。

---

## 7. 日常维护 SOP

```bash
cd /opt/jiashidun/sigc-exhibition

# A. 只改讲解词
python3 backup/20261125-exhibit-switch/fix-replies-json.py --check     # 先校验（防裸换行）
docker restart sigc-voice-agent
docker logs --since 1m sigc-voice-agent | grep 点位话术已载入           # 应显示 92

# B. 验证一条语音链路（在容器内跑，自带展位密钥，不外泄）
docker cp backup/20261127-reapply/e2e-timing.js sigc-voice-agent:/tmp/
docker exec sigc-voice-agent sh -c 'NODE_PATH=/app/node_modules \
  E2E_PROXY_KEY="$AVATAR_PROXY_KEY" E2E_SCREEN_IP=192.168.112.2 \
  E2E_BASE=http://127.0.0.1:30002 E2E_TIMEOUT=100000 \
  node /tmp/e2e-timing.js "公司简介"'

# C. 发版前自检（团队新产物必须先过这一关）
python3 backup/20261127-reapply/verify-release.py <产物目录名>

# D. 团队新产物缺功能时，把展厅定制重新叠上去
#    改 backup/20261127-reapply/patch-full-on-ttsbatch.py 里的 BASE，然后：
python3 backup/20261127-reapply/patch-full-on-ttsbatch.py
#    再改 compose 的 build.context / image 指向新产物，build + up -d

# E. 回滚到上一个稳定产物
#    compose 里 image / build.context 改成 20261201-thinking-interrupt（保留思考打断，丢静默切屏）
#    或 20261127-tts-batch（定制全丢）
docker compose up -d voice-agent

# F. 验证静默切屏（会真的切大屏、数字人静音 6 秒，先和现场确认）
docker logs -f sigc-voice-agent | grep exhibit-silent
#    现场说「播放主题宣传片」/「打开十五五规划」，应出现：
#    [exhibit-silent] 静默切屏 PLAY_VIDEO 已打断播报并暂停收音 6 秒
#    6 秒后出现 [exhibit-silent] 恢复收音；期间页面字幕消失，之后恢复

# G. 升级桌宠（麒麟展位，字幕隐藏必须靠这一侧）
scp desktop/shantou-pet/release/Shantou-Pet-1.0.39-kylin-amd64.deb suma@<展位IP>:/tmp/
ssh suma@<展位IP> 'sudo dpkg -i /tmp/Shantou-Pet-1.0.39-kylin-amd64.deb'
#    装完杀掉旧进程（桌宠 1 秒内自动重开，或手动双击桌面图标）：
ssh suma@<展位IP> 'pkill -f "/opt/陕投数字人/shantou-pet"; dpkg -l shantou-desktop-pet | tail -1'
#    验证：现场说「播放主题宣传片」→ 蓝色对话面板立即消失，播放期间不再出现；
#    恢复收音后也不会把上一轮回答盖回视频；下一句真实提问时面板重新出现；
#    字幕开关偏好不变（原本关着就还是关着）。
#    回滚：sudo dpkg -i Shantou-Pet-1.0.37-kylin-amd64.deb（release/ 里都有）
#    改代码发版：改 devtools/shantou/ai-avatar/avatar.js 与 app/chat-dialogue.js，
#    再 node scripts/prepare.mjs（会把 avatar.js 覆盖到桌宠 assets，别只改桌面副本），
#    npm version x.y.z --no-git-tag-version && npm run build:kylin

# H. 发布/更新客户端下载页（https://192.168.112.23/windows-download/）
#    页面文件 = 宿主 /opt/jiashidun/sigc-exhibition/voice-agent/devtools/shantou/ai-avatar/windows-download/index.html
#    安装包放同一目录（该目录挂进 sigc-nginx 容器的 /usr/share/nginx/html/ai-avatar）
#    443 server 里每个文件一条精确匹配，新增文件必须同步加，否则 404：
#      location = /windows-download/<文件名> { alias …/<文件名>; default_type …;
#        add_header Content-Disposition 'attachment; filename="<文件名>"'; }
#    步骤：scp 文件与 index.html → 改 /opt/jiashidun/sigc-exhibition/nginx-ssl/voice-agent-https.conf
#      docker exec sigc-nginx nginx -t && docker exec sigc-nginx nginx -s reload
#    验证：curl -skI https://127.0.0.1/windows-download/<文件名>  → 200 + Content-Length + Content-Disposition
#          curl -sk  https://127.0.0.1/windows-download/ | grep 1\.0\.39
#    已上架（2026-12-02）：麒麟 deb 101001196B / sha256 ee7b88f5…；Windows 便携 zip 171313014B / sha256 628839d5…
#    Windows 没有 Setup.exe 的原因：本机是 arm64 且装不了 Rosetta/wine，服务器无 node 也不通外网，
#    NSIS 打包链必须要 wine。故 Windows 走便携版：解压后运行 ShantouPet.exe（原 exe 改名，避免 zip 内中文名乱码）
```

---

## 8. 历史事故与坑（都踩过，别再踩）

1. **2026-11-27 dist 被整体覆盖**：团队发 `20261127-tts-batch`（另一条源码基线），`COPY index.js /app/dist/server/index.js` 把切屏接口、播报过滤、点位讲解词、立即插播全冲掉 → 现场表现为“屏切了、念错、还很慢”。已用 `patch-full-on-ttsbatch.py` 从已验证产物按块抽取重新植入。
   **根治办法：让团队把这 5 块并进源码仓库**，否则每次 dist 发版都会重演。
2. **手改 JSON 塞了裸换行**：`JSON.parse` 直接失败，启动日志 `点位话术加载失败`，所有点位退化成 `default`（一句都不念）。用 `fix-replies-json.py` 修（只处理字符串内控制符，正文不动）。
3. **`docker compose up -d` 不会重载挂载文件**：改 `exhibit-replies.json` 后必须 `docker restart`。
4. **e2e 探针不带展位密钥时 `screenIp` 为空**，关键词规则会被 host 过滤掉，看起来像“没触发”——必须在容器内用 `$AVATAR_PROXY_KEY` 跑。
5. **多语音会话并发时接口会拒绝切屏**（`ambiguous_session`），这是安全设计，不是 bug。
6. **否定句目前交模型作答**，实测偶发“如果您想了解其他内容或需要切换，随时告诉我”这种偏空回答。
7. 图表面板偶发不返回 `done.chart`：模型有时不输出 `echarts` 块，非代码问题（复测 2/2 正常）。

---

## 9. 已知待办

1. 否定句口径：改为“不切屏但念该页面讲解词”，还是只说一句“好的”？待业务确认。
2. `gsjj`（211 字）、`zzjg`（约 230 字）偏长，与「1~2 句 60 字」口径冲突，需压缩。
3. 非关键词问法（如“股市行情怎么样”）仍需等模型 6~9s 才调工具，只能靠补 `keywords` 提速。
4. `20261127-tts-batch` 基线模型耗时比之前高（6s → 9s 量级），待观察。
5. 建议把 5 块定制并进源码仓库（见 8.1）。
6. 静默切屏服务端链路已沙箱验证；现场 2026-12-02 15:01 在 192.168.112.13 真实触发过 OPEN_DOCUMENT（日志正常），但当时该机还是桌宠 1.0.37，字幕没关。
7. **桌宠 1.0.39 尚未安装到展位**：`.13` 已放 `/tmp/Shantou-Pet-1.0.39-kylin-amd64.deb`（md5 `f79d5094725215223fe0e69a49fc8d50`），卡在 `suma` 的 sudo 密码（SSH 能登，但 `sudo -n true` 报「需要密码」，密码不是 `Admin@9000`）。装完需重启桌宠并复测字幕。其余麒麟展位（.8/.9/.10/.11/.150）22 端口不可达，只能从下载页由现场手动装。
8. **Windows `192.168.112.2` 也要更新**（此前「老界面没面板、不受影响」的判断是错的）：1.0.36/1.0.37 的 asar 里都有 `app/chat-dialogue.js` 与 `app/pet.js` 的 `mountChatDialogue`，即同样有这块对话面板。1.0.39 在 Windows 只提供**便携 zip**（无 Setup.exe，原因见 §7 H），现场操作：托盘退出旧版 → 解压 → 运行 `ShantouPet.exe` → 在设置里重开开机自启 → 删旧快捷方式。
9. 6 秒对长视频可能偏短，若宣传片播放期间数字人又开口，调大 `EXHIBIT_SILENT_SECONDS`。

---

## 10. 文件与脚本清单

| 路径 | 作用 |
|---|---|
| `docker-compose.yml` | voice-agent 服务定义；`VOICE_POINT_RULES_FILE` / `EXHIBIT_REPLY_FILE` / `EXHIBIT_REPLY_TEXT` / `VOICE_POINT_TEXT_TRIGGER` |
| `voice-agent/shared/voice-agent.env` | 模型/ASR/TTS/LiveKit/`EXHIBIT_SWITCH_TOKEN` 等环境变量 |
| `voice-agent/shared/exhibit-replies.json` | **点位讲解词主文件**（只读挂载） |
| `voice-agent/releases/20261203-interrupt-hold/image/` | 当前线上产物（Dockerfile + index.js，FROM 20261203-answer-hold-v2） |
| `backup/20261203-interrupt-hold/` | 12-03 思考中打断后不再续听：before compose、index-fix7.js、补丁脚本、打断探针、README |
| `voice-agent/releases/20261203-answer-hold-v2/image/` | 上一版产物（Dockerfile + index.js，FROM 20261203-answer-hold） |
| `backup/20261203-answer-hold-v2/` | 12-03 回答不带来源/播完即待命：before compose、用到的 index-fix6.js、补丁脚本、单测、README |
| `voice-agent/releases/20261202-keep-model-answer/image/` | 历史产物（Dockerfile + index.js，FROM 20261202-current-turn） |
| `backup/20261202-keep-model-answer/` | 过期产物 + 补丁脚本 + 沙箱复现脚本 + 改前 compose；回滚：把 compose 的 context/image 改回 `20261202-current-turn` 再 `docker compose up -d voice-agent` |
| `voice-agent/releases/20261202-silent-switch/image/`、`backup/20261202-silent-switch/` | 上一版（静默 6 秒自动恢复）产物与变更说明，留档 |
| `desktop/shantou-pet/release/Shantou-Pet-1.0.39-kylin-amd64.deb` | 桌宠 1.0.39（静默切屏隐藏对话面板），md5 `f79d5094725215223fe0e69a49fc8d50` |
| `.runtime/out/Shantou-Pet-1.0.39-win-x64-portable.zip` | Windows 1.0.39 便携包（`ShantouPet.exe` + `README.txt`），sha256 `628839d5…`，已上传下载页 |
| 宿主 `…/devtools/shantou/ai-avatar/windows-download/index.html` | 客户端下载页（容器内对应 `/usr/share/nginx/html/ai-avatar/windows-download/`），文件也放同目录 |
| `desktop/shantou-pet/scripts/check-silent-switch.mjs` | 静默切屏回归（面板隐藏/偏好不变/恢复不重放/新提问重现），`node` 直接跑 |
| `.runtime/probe-silent.mjs` | 本机 Electron 探针（复现现场，需删 `ELECTRON_RUN_AS_NODE`、加 `--no-sandbox`） |
| `backup/20261127-reapply/patch-full-on-ttsbatch.py` | 把 5 块定制叠到团队新产物上（8 处严格锚点） |
| `backup/20261127-reapply/verify-release.py` | 发版前自检 5 项 |
| `backup/20261127-reapply/e2e-timing.js` | 带时间戳的语音链路探针（首句耗时/关键词状态） |
| `backup/20261125-exhibit-switch/e2e.js` | 老探针（会打印 `done.chart`，验图表用） |
| `backup/20261125-exhibit-switch/fix-replies-json.py` | 修话术 JSON 的裸换行 |
| `backup/20261125-exhibit-switch/patch-index.py` | 切屏接口 `/api/exhibit-screen/*` + 去重台账（历史脚本） |
| `backup/20261125-exhibit-switch/patch-answerfilter.py` | 播报过滤（过程句/切屏说明/cite/markdown） |
| `backup/20261125-exhibit-switch/patch-point-reply.py` | 点位讲解词表 `EXHIBIT_REPLY_FILE` |
| `backup/20261126-instant-reply/patch-instant-reply.py` | 切屏成功立即插播 + 打断模型 |
| `backup/20261125-kb/README-知识库.md` | 知识库 + 播报口径 + 历次变更与验证记录 |
| `backup/20261125-kb/build-docs.py` / `kb_ingest.py` / `bind-kb.py` | 知识库重建与绑定（幂等） |
| `backup/20261125-exhibit-switch/README-变更与回滚.md` | 切屏工具首次落地的变更与回滚 SQL |

---

## 11. 密钥与敏感信息（只记位置，不记值）

| 名称 | 在哪读 |
|---|---|
| `EXHIBIT_SWITCH_TOKEN`（工具调用语音服务的共享密钥） | `voice-agent/shared/voice-agent.env`（compose 已注入容器） |
| `AVATAR_PROXY_KEY` / `AVATAR_UDP_KEY` | 同上 |
| `YUXI_API_KEY` / LiveKit key/secret | 同上 |
| yuxi 数据库口令 | 容器 `sxzk-api` 的环境变量 `POSTGRES_URL`（`docker inspect sxzk-api` 里 grep） |
| 知识库重建用 `POSTGRES_URL` / `REDIS_URL` | 同上 |

需要用时通过容器内环境变量间接传递，例如：

```bash
docker exec sigc-voice-agent sh -c 'curl -s -H "X-Exhibit-Token: $EXHIBIT_SWITCH_TOKEN" \
  -H "Content-Type: application/json" -d "{\"page\":\"公司简介\"}" \
  http://127.0.0.1:30002/api/exhibit-screen/switch'
```

---

## 12. 常问速查

- “问公司简介不说话/念错？” → 先 `grep 点位话术已载入` 日志；再看 `verify-release.py` 是否缺项；再确认 `exhibit-replies.json` 里 `gsjj` 是否有值。
- “切屏发了但屏没动？” → 看 `[voice-point]/[exhibit-switch] UDP 已发送 host:port` 是否等于现场大屏 IP:9999；UDP 发出去≠大屏执行，没有回执机制。
- “太慢？” → 关键词命中是毫秒级；慢说明走的是模型路径，去补 `voice-points.onsite.json` 的 `keywords`。
- “一句话发了两包？” → 关键词命中后本轮不进模型，正常不会；工具路径有会话+轮次去重，`duplicate` 日志可见。
