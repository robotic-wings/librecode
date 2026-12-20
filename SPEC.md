# LibreCode — SPEC (v0.1)

一句话：跑在本机的网页版轻量 coding harness。只接开放权重模型，transcript 全程可编辑，
无权限门，以 Unix 账户为安全边界。

## 设计原则（按重要性排序）

1. **Transcript 是一等公民。** 每条消息、每个 block（含 assistant 消息、reasoning chain）
   都可以编辑、删除、插入、重排；整个 transcript 可导入导出（JSON，无损）。
2. **人设（persona）可自由创建和修改。** 一个人设 = 模型选择 + 采样参数 + system prompt
   + 可选初始 transcript。session 出生时把人设快照进去，之后可换人设。
3. **隐私。** 推理商自选且可并存：Settings 的 providers 注册表里登记任意多个（Tinfoil
   attested TLS proxy，SDK 内验证 evidence；或 Fireworks/DeepInfra/本地 vLLM 等
   OpenAI 兼容端点），人设按 id 引用。会话数据只落本地盘，零遥测。
   **明确不支持闭源模型**（GPT/Claude/Gemini 等直接拒绝）。
4. **无权限门，毫不动摇。** 模型的一切执行（shell / 文件）都在专用 Unix 账户下裸跑，
   OS 即沙箱。唯一的确认点是：诞生新 session 需要用户点头。
5. **Session 生态。** 一个 session 可经用户同意 spawn 子 session；parent/child 与同
   group 的 session 可互发消息；消息送达会驱动 idle 的目标 session 开工。这是模型
   被明确鼓励使用的工具（spawn_session / send_message）。
6. **Reasoning 全程可见、可编辑。** 附带一组英文“正能量” reasoning 模板，可插入 /
   替换 reasoning block，模板内容用户自行编辑。

## 架构

```
浏览器 (vanilla JS, 零构建)
   │  REST + WebSocket
Node.js 单进程
   ├─ SessionManager   会话、transcript、agent 主循环
   ├─ PersonaManager   人设 CRUD
   ├─ Provider         providers 注册表派发(tinfoil SDK / 任意 OpenAI 兼容端点)
   ├─ McpManager       MCP 客户端(stdio / http,不强制 https)
   ├─ Runner           Unix 账户执行(sudo -iu <agent-user> bash)
   └─ ConsentManager   唯一确认点:spawn session
磁盘:data/(sessions/personas/templates)+ config.json,全 JSON 文件
```

## 数据模型

- **消息**：`{ id, role: user|assistant|tool, blocks[], createdAt, updatedAt?, streaming? }`
- **block**：
  - `{ type: "reasoning", text }` — 思维链，用户可编辑
  - `{ type: "text", text }`
  - `{ type: "tool_use", callId, name, args }`
  - `{ type: "tool_result", toolUseId, ok, text }`
- **persona**：`{ id, name, provider: "tinfoil"|"openai-compat", model, baseUrl?, sampling: { temperature, topP, maxTokens, seed?, stop?, reasoningMode: inline|field|drop, reasoningField?, extra? }, systemPrompt, initialTranscript?, maxSteps?, parseThink?, mcpServers? }`
  - `reasoningMode` 决定（编辑后的）reasoning 如何回传给模型：inline（默认，以 `<thinking>` 并入 content）/
    field（作为 reasoning_content 字段）/ drop（不回传，仅展示，可选）。
    transcript 是模型的记忆，编辑后的 reasoning 默认进入后续上下文——这是产品原则，不是可选项。
  - `systemPrompt` 里的字面量 `${TIME}` 是时间占位符：出现与否、出现在哪，都由用户决定。每次构建
    请求时替换为该会话的当前时间（见 `simTime`），人设里保存的始终是占位符本身，转录永不落展开值。
  - `mcpServers` 是人设级的 MCP 服务器开关表 `{服务器名: boolean}`，只认显式 `false`（关）；键缺失或
    整个字段缺失都是开。它只裁剪发给模型的东西：agent 循环的 tools 数组、教师流的工具目录消息、
    shoes-turn 校验；`GET /api/tools` 仍是全量目录（人设编辑器的勾选列表来自它），已落在 transcript
    里的工具调用重放照常执行。
- **session**：`{ id, name, personaId, group?, parentId?, childIds[], status: idle|running, cwd, autoRun, transcript[], alarms[], simTime?, createdAt, updatedAt }`（alarms 是该会话的闹钟记录，随会话存取与删除；simTime 是该会话的模拟时间，见「闹钟」一节）
- **模板**：`{ id, name, text }`

## Agent 工具（给模型的）

`shell`（专用 Unix 账户下裸跑，无任何确认；带 `background: true` 时转为后台任务，
可再带 `timeout_ms` 每任务超时，见「后台任务」一节）、`read_file`、`write_file`、`edit_file`
（原文中恰好出现一次的 old_text 换成 new_text；不唯一或缺失时不写盘）、`list_dir`、
`list_sessions`、`send_message`（限 parent/children/同 group）、`spawn_session`（需用户
同意）、`alarm`（会话自己的闹钟：一条消息加一个计划时间，cron 表达式或一次性 ISO 时间；
到点注入 system 消息，空闲唤醒，运行中照常到达，不当新请求排队）、
`background_output` / `kill_background`（查询与终止本会话的后台 shell 任务，见
「后台任务」一节）、`mcp__<server>__<tool>`（MCP 动态注册）。

## 隐私与安全模型

- 推理：providers 注册表（config.json `providers`），按条目派发；tinfoil 条目走 SDK，
  DirectEvidenceVerifier 验证 attestation（可配置关闭但默认开）；其余条目为 OpenAI
  兼容 HTTP。旧版单一 `tinfoil` 配置自动迁移。
- 存储：全部本地 JSON；无遥测、无上报。
- 执行：session 的 shell/文件操作经 `sudo -n -iu <agent-user> bash` 运行；agent 账号由
  `setup-agent.sh` 创建。stdio MCP server 是用户自配的可信软件，随 harness 账号运行
  （spec 如实记录这一点；http MCP 目标由用户自选，允许明文 http）。
- 网络面：默认只绑 127.0.0.1。暴露到网络上 = 你自己决定了边界。
- 闭源模型：请求前按模型名硬拒（gpt/claude/gemini 等家族）。

## WS 事件（server → client）

`hello`（全量状态）、`session.doc`（整个 session）、`session.delta`（流式增量）、
`session.status`、`consent.request` / `consent.resolved`、`mcp.status`、`config.updated`、
`alarms.updated`（闹钟列表整体）。

## REST（要点）

```
GET  /api/state
GET/PUT /api/config                      (PUT 深合并,触发 MCP 重连)
CRUD /api/personas, /api/templates
GET/POST /api/sessions                   (POST 可带 transcript 导入 / 带消息即开跑)
PUT  /api/sessions/:id                   (name/group/personaId/cwd/autoRun/simTime)
PUT  /api/sessions/:id/transcript        (整体替换,仅 idle)
PUT  /api/sessions/:id/import            (替换 transcript,仅 idle)
POST /api/sessions/:id/message           (发送并驱动一轮)
POST /api/sessions/:id/stop
POST /api/sessions/:id/rollback          (回滚到某条消息:其后的消息挂起,保留最近 10 次)
POST /api/sessions/:id/restore           (恢复最近一次回滚挂起的消息)
POST /api/sessions/:id/tool              (调试:不经模型直接执行一个工具)
GET  /api/sessions/:id/export(.md)       (导出 JSON / Markdown)
POST /api/consent/:id                    {approve: bool}
POST /api/mcp/reconnect
GET/POST/DELETE /api/alarms              (POST {sessionId, schedule, message}; schedule 收
                                          cron 表达式或一次性 ISO 时间,服务器分流)
GET  /api/sessions/:id/background        (后台任务只读列表,见「后台任务」一节)
```

躬行会话另有专用端点（shoes-turn / shoes-draft / 转录读写 / 标注 / DPO 导出），
见 [SPEC-SHOES.md](./SPEC-SHOES.md) 与 [SPEC-TURN-LABELING.md](./SPEC-TURN-LABELING.md)。

编辑约束：session 运行中（idle 之外）禁改 transcript；运行中新来的 user 消息会排进
transcript，模型下一步就能看到（loop 每步从 transcript 重建请求）。

## 闹钟

会话级闹钟，语义就是手机闹钟：一条消息加一个计划时间。计划是**一个字段**，两种语法
服务器自动分流（按空格分段数：五或六段是 cron，否则按 ISO 8601 时间解析）：

- cron 表达式（五个字段，六个则第一个是秒；服务器本地时区）——常驻，反复响，直到取消。
- 一次性 ISO 8601 时间（须在未来）——响过即删。

到点时 harness 往该会话 transcript 注入一条 **system 消息**（正文带闹钟 id、表达式或
时间、触发时刻，以及当时设定的消息）。它不是用户请求：会话在运行中时照常落地、不排队、
不触发第二轮；空闲且非躬行会话时唤醒一轮；躬行会话只落消息。闹钟记录存在 session 文档
里，随会话存取与删除；croner 任务在进程内。停机期间过期的一次性闹钟在重启后立即补送
（迟到，但送达）；cron 从下一个匹配点继续。会话通过 `alarm` 工具管理自己的闹钟（set /
list / cancel，cancel 只能取消自己的），操作者通过 MCP 标签页下方的闹钟页管理全部。

会话可设**模拟时间**（`simTime`，聊天头部控件，可解析的时间字符串；清除即回到系统时钟）。
它是凝固值，不会自己走动，用来调试会话：`${TIME}` 占位符用它填充；「未来」按它判定，
所以真实时钟已过、模拟时钟未到的时刻照样可设。闹钟完全跑在会话的时钟上：设了模拟时间
后未来的闹钟**停泊**（不挂真实定时器），操作者把时间调到应响时刻或之后才响——一次性
补响即删，cron 响一次后游标前移，回拨再前调会再响。触发时刻的落款也用会话时钟。模拟
时间与真实时间走同一个格式化函数，呈现完全相同：模型无从分辨哪个时钟填充的。

## 后台任务

shell 工具带 `background: true` 时变成后台任务：命令仍在同一个 Runner 下启动
（`bash -l`、脚本走 stdin、会话 cwd、进程组击杀语义、输出上限与超时都同同步路径），
但工具调用立刻返回任务 id（`bg_` + 8 位十六进制）。配套两个工具，均只作用于**本会话**
的任务：`background_output {id}` 查询，`kill_background {id}` 终止。

**每任务超时 `timeout_ms`**（shell 的可选整数参数，毫秒，1 到 86400000（24 小时））。
只与 `background: true` 搭配：同步调用带上它直接拒绝（ok:false，点名 `timeout_ms`，
命令不执行）；非整数、非正数、超上限同样拒绝且不启动任务。它**覆盖**
`execution.timeoutMs`，两个方向都成立（可以比全局短，也可以比全局长）。到点杀整棵
进程树：状态 `timeout`，`exit 124`，输出里有 Runner 的超时标记（含实际毫秒数）。
不传它时用任务启动时生效的全局超时。上限 86400000 刻意远离 Node 定时器
2147483647 的极限，任何后台任务的定时器都不会越过那个安全值。

**查询**（`background_output`）已知 id 返回 ok，首行：

```
background <id> <status>[, exit <code>][ (output truncated)]
```

之后是到目前为止的输出。状态词四个：`running`（还在跑，只有部分输出，无退出码）、
`done`（自然退出，`, exit <code>` 是真实退出码）、`killed`（被 kill_background 终止）、
`timeout`（熬过超时被杀，`timeout_ms` 或全局，`, exit 124`，沿用 Runner 的超时约定）。
输出超过 `execution.maxOutputChars`（缺省 200000）时截断并标记，与同步 shell 相同。
未知 id 或别的会话的 id：ok:false，提示 `no background task`。

**终止**（`kill_background`）对整个进程组发 SIGKILL（同 Runner 超时路径，子进程不
残留），之后查询状态为 `killed`。对已结束的任务调用它：ok:true，答复
`background <id> already ended (<status>); nothing to kill`，不碰任何进程——包括命令
自然结束时留下的进程。

**三种结束各自的进程树命运**。

- **自然结束（done）**：进程组**不动**。命令刻意留下的、已脱离任务输出管道的后台
  进程（如 `nohup … >/dev/null 2>&1 &`）按自己的寿命继续活着；任务在主管道的输出
  关闭时立刻变 done，不被留下的进程拖住。留下的进程若不同时重定向标准输出和标准
  错误，就占着任务管道，任务诚实地停在 running 直到它退出——done 与否只取决于主命
  令的管道是否关闭。
- **超时**（`timeout_ms` 或全局）：杀整棵树，零幸存。
- **kill_background**：同上，杀整棵树，零幸存。

**结束通知**。任务结束（done/killed/timeout）时恰好一条 system 消息落入所属会话转录，
格式是查询首行加方括号，然后输出尾部（同样受输出上限约束）：

```
[background <id> <status>[, exit <code>]]
<输出尾部>
```

唤醒规则与闹钟完全一致：空闲且非躬行 → 唤醒一轮，模型下一次请求看得到；躬行会话只
落消息不唤醒；会话运行中照常落地、绝不排队（不是用户新请求）。消息盖
`background: { id }` 溯源戳（同闹钟的 `alarm: { id }`），编辑/导入后保留。

**上限与生命周期**。

- 并发上限：每会话同时运行的后台任务数，缺省 8，可配
  `execution.maxBackgroundTasks`（正整数，校验同 `execution.timeoutMs`）。超限拒绝
  启动，回复里点名 limit；任务以任何方式结束即释放名额。
- 超时：该任务的 `timeout_ms`，否则任务启动时生效的 `execution.timeoutMs`
  （缺省 180000）。
- 重启：任务记录只在内存。服务重启后所有旧 id 都答 `no background task`。进程不管
  处于哪种状态都不会活过服务进程——每个后台任务的脚本里带一个看门狗子 shell，它
  阻塞读服务进程持有的一个本地 socket；服务进程无论怎么死（含 SIGKILL），socket
  关闭、看门狗就把该任务的整个进程组 SIGKILL。自然结束后看门狗不退出：只要命令
  留下的进程还在，它继续守着（留下的进程活过任务、但活不过服务）；组里只剩看门狗
  自己时它自行退出，不留残余。组内成员数由服务端清点（清点进程不在任务组内，
  计数才可信）。
- 删除会话：终止该会话的后台任务（杀整棵树），记录随会话消失；已删除会话的通知
  静默丢弃。
- 停止按钮：不打断后台任务。后台任务不接会话的 AbortSignal——后台就是后台。

**操作者只读接口**：`GET /api/sessions/:id/background` 返回 JSON 数组，元素
`{ id, status, command, exitCode }`（运行中 exitCode 为 null）；会话不存在答 404
`err.session.noSuch`。当前无前端界面，通知以 system 消息形式出现在转录里。

## i18n

`public/locales/*.json` 一份包，前后端共用（前端 fetch，服务端 fs 读）。UI 文案（导航、
表单、toast、REST 错误）按语言渲染：前端 t（key），服务端 wrap 边界按请求
`Accept-Language` 翻译 ApiError（key+params），默认与回退都是英文。模型可见文本（模板、
transcript note、工具描述、system prompt）不参与本地化。新增语言 = 一份新 JSON + 两处
LANGUAGES 数组，无构建步骤。

## 明确不做

权限确认系统、闭源模型、多人协作、云端同步、构建工具链。保持小。
