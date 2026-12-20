# LibreCode Shoes Mode — 躬行模式 SPEC (v0.1)

一句话：用户亲自扮演 LLM 完成 agentic 目标，LibreCode 退化为一个**基于规则与算法的
IDE**（工具目录与搜索、补全、参数提示、真实执行），产出人工撰写的 transcript，
作为微调数据与专注工作环境。

## 0. 动机

- **手搓微调数据**。特定领域需要与主流货架 LLM 截然不同的性格和工作模式（例：赚钱要
  承担风险，主流 LLM 是防御性免责者）。用户逐回合手写 reasoning / text / tool 调用，
  得到的 transcript 就是该领域行为的直接示范，可用于 SFT/DPO。
- **专注环境**。没有自动 agent 循环在跑，进度完全由人推动；每回合只有三种动作，
  天然防分心。

## 1. 硬约束（方法论级别，不可协商）

1. **IDE 侧禁止 LLM。** 工具名补全、参数提示、schema 校验、工具搜索全部由规则与
   JSON Schema 驱动（搜索 = 子串匹配，不做语义检索）。用户练的就是自己的判断，
   机器不能替他写。LLM 在本模式只参与两处：`LLM 接续` 与 `LLM 起草（含批评）`
   （§4.4），产出始终是待确认的草稿。
2. **执行是真执行。** 提交的 tool_use 走与 agent 模式**同一条** executeTool 路径：
   同一 Unix 账户、同一会话工作区、无权限门。spawn_session 的用户确认照常生效
   （唯一确认点不因模式而变）。不做模拟、不做干跑。
3. **LLM 不会自主连续生成回合。** 躬行会话里，用户消息不触发 agent 循环；`LLM 接续`
   最多生成**一个**回合草稿，经用户确认（可先编辑）后才落盘。确认 = 用户点提交，
   不存在任何自动接受。**一个回合不等于跑完整个任务**：模型只被要求完成一次
   生成，它返回什么（reasoning / text / 工具调用）就拼成什么草稿；其中的 tool_use
   不执行、不循环、不重试，“本回合该不该收尾”也留给用户判断。
4. **transcript 兼容不变。** 躬行会话的存储、编辑、导入导出与普通会话同构：仍是
   `消息 + blocks`。现有编辑器可以修任何回合（包括执行结果——改了就是改了）。
5. **溯源诚实。** 每条人工提交的 assistant 消息标记 `origin: "human"`；经 LLM 草稿
   确认的标记 `origin: "llm"`。微调筛选时可以只取 human 或只取 llm，不混。

## 2. 概念

- **躬行会话（shoes session）**：`session.shoes = true` 的会话。绑定一个 persona
  （模型 + 采样 + 系统提示），用途有二：① 用户对照 persona 说明书手工扮演它，产出
  对齐该 persona 的数据；② `LLM 接续` 用它调用真实模型。
- **目标（goal）**：会话创建时写下，落为首条 user 消息。此后追加 user 消息的
  途径有三：composer 发送（只落盘不唤醒）、peer send_message（同）、insert
  message 编辑器（剧本需要对话压力时）。
- **回合（turn）**：一次提交 = 一条 assistant 消息（blocks 任意组合：reasoning /
  text / tool_use，可多块）+ 服务端真实执行 tool_use 产生的 tool 结果消息。
  提交是原子的：消息先落盘，再逐个执行工具、结果落盘（与 agent 循环的顺序一致，
  保证 transcript 结构合法）。一个回合是**不可再分的整体**且必须含至少一个
  substantive part（非空 text 或 tool_use）——纯 reasoning 是思考，不是一个回合
  （提交与接续两端都守这条，见 §4.4 与 SPEC-TURN-LABELING.md §0）。

## 3. 数据模型（增量）

- `session.shoes?: true`
- assistant 消息增加 `origin?: "human" | "llm"`（缺省视为普通会话产物，不参与
  躬行数据筛选）
- 其余不变。无新存储实体。

## 4. 交互

### 4.1 创建

新建会话对话框里勾选“躬行模式（你就是 LLM）”：目标（必填，落为首条 user
消息）、persona（默认 LibreCode Default）、名字（可选）。创建后会话 idle，
不触发任何自动运行。

### 4.2 回合构造器（替代 composer）

躬行会话的主输入区，自上而下若干 block 行，可增删排序：

- `reasoning` 行：纯文本；可插入既有 reasoning 模板（模板系统原样复用）。
- `text` 行：纯文本。
- `tool_use` 行：**规则 IDE 的主场**——
  - 工具名输入框带下拉补全：来源 = 工具目录（§4.3）同一份 GET /api/tools，
    子串匹配（调用名 / 原始名 / description / 服务器名），每项显示调用名 +
    所属服务器（内置 / MCP 服务器名）+ 描述首行；
  - 选中后 args 区域默认进入**表单模式**：按该工具的参数 JSON Schema 逐字段
    生成控件（string → 自动增高的文本框，number/integer → 数字输入，boolean
    → 勾选框，enum → 下拉，array → 可增删的列表，嵌套 object → 缩进分组）。
    字段名旁标注类型与必填星号，字段下方附 schema 里的 description；schema
    默认值在选中时预填。schema 结构复杂（oneOf/$ref/自由格式）或当前值与
    控件类型不符的字段退回小 JSON 框；顶层额外字段单独列出、可核对可删除；
  - **打字即校验**：块头状态灯（✓ 符合 / ⚠ 警示 / ✗ 错误）与 args 下方的
    逐条问题清单随输入实时更新（缺少必填字段、类型不符、取值不在 enum 内、
    JSON 语法错误）。schema 未声明的额外字段仅警示不阻断，除非 schema 声明
    `additionalProperties: false`。校验规则集中在 lib/argsform.js（无 DOM
    无 locale），smoke 套件直接测这份文件；对 schema 未声明的结构一律不
    判错（宽松by设计：只有 schema 说出来的才算数）；
  - 可随时切回 **JSON 文本模式**（附完整 schema 表格与“格式化”按钮）；
    表单 ⇄ JSON 双向同步，JSON 语法错误时拒绝切入表单并报出语法细节；
  - 提交闸门：客户端按 schema 拦截必填缺失 / 类型不符 / enum 越界（toast
    指名第一个问题的字段），服务端仍做结构性校验（工具在目录中、args 为
    JSON 对象）。校验消息指向具体字段，不猜测修复。

底部三个动作：**提交本回合**、**LLM 接续**（§4.4）与**文件编辑器**（§4.6）。
提交本回合：

- 服务端同步校验（工具在目录中、args 为 JSON 对象），非法提交 400、
  transcript 不动；
- 合法提交返回 `{started: true}`，执行异步进行：assistant 消息先落盘
  （`origin: "human"` 或 `"llm"`），再逐个执行 tool_use（callId 缺则合成，与
  continue 同规则）→ tool 结果消息落盘、经 WS `session.doc` 实时推流——与
  message/continue 的观看方式完全一致；
- busy 语义与 agent 循环一致：执行中状态为 running，停止按钮可中断；中断保留
  已落盘的消息与结果。执行失败（exit ≠ 0、工具报错）照常落盘 `ok: false`——
  那是执行的一部分，不是 IDE 的错误。

### 4.3 工具目录

构造器旁常驻一个 **工具目录** 入口（可开合面板）。人要能随时回答：有哪些 MCP
服务器、每个服务器给了哪些工具、某个工具的参数是什么——不靠记忆。

- **服务器层**：列出全部 MCP 服务器（名称、连接状态、错误信息、工具数），
  外加一组内置工具（shell / read_file / …）。断连的服务器照常列出并标出
  错误——它的工具此刻不在目录里，这本身就是提示。
- **工具层**：点开一个服务器（或内置组）列出它的全部工具：调用名（MCP 工具
  是 `mcp__<服务器>__<工具>` 的清洗形态——目录同时显示原始名）、完整
  description、参数 JSON Schema（required、类型、字段级 description）。
- **搜索**：一个输入框，子串匹配（大小写不敏感）扫工具名、description、
  服务器名，跨全部服务器；结果按服务器分组，点击定位到该工具详情。
- **状态保持**：开合、搜索词、焦点与滚动位置属于会话的视图状态——会话文档广播、
  重连触发的整页重渲染都不会收起正在使用的目录；提交本回合或发起 LLM 接续时关闭。
- **联动**：目录里每个工具有“插入”按钮——在构造器里新建一个 tool_use 行，
  预填调用名，args 骨架为 `{}`（required 字段名在 schema 提示里；骨架不代填，
  校验缺什么会指名道姓）。
- **同源保证**：目录、构造器补全、服务端执行校验共用同一份 buildToolDefs()
  输出。目录里选得到的，提交时就叫这个名字、走这条执行路径——三者不漂移。

### 4.4 LLM 接续

构造器旁一个按钮 **LLM 接续**：向当前 persona 的 provider 发**一次**生成请求
（入参 = buildApiMessages 的现行结果；不是 agent 循环，没有 step 循环，也没有
maxSteps）。它返回的**单个回合**（有什么 reasoning / text / tool_calls 就拼什么）
会以草稿形式填入回合构造器：

- 生成过程流式：deltas 经 WS `shoes-draft.delta` 实时显示在构造器的草稿区
  （只读），完成时 `shoes-draft.ready` 把整份 blocks 填入构造器作为**可编辑
  预填**（`origin: "llm"`）；provider 报错走 `shoes-draft.error`，transcript
  始终不动。**只生成 reasoning 或内容为空的回复也按错误处理**：这种结果不算一个
  回合（回合至少要包含一个实质性部分），
  报 `err.shoes.reasoningOnly` 而不是给一份残缺草稿——重试接续或自己写；
- 草稿里的 tool_use **不执行**；执行只发生在用户提交本回合时；
- 用户可任意编辑草稿，包括删掉它的工具调用、改参数、改收尾方式；
- 接续期间会话占 busy（running + 可停止），防止并发回合。

一次接续 = 一个回合。想让它继续，就再点一次接续（或自己写）。草稿经确认提交的
回合标 `origin: "llm"`；用户改没改都算 llm（改过算人审版，溯源不细化到编辑粒度）。

**LLM 起草（含批评）** 是接续的第二种口径，按钮只在转录尾部有已否决（bad）回合
时出现（与「取消 bad」同一个尾部判定，`err.shoes.noTrailingBad` 拒绝其余状态）：

- 请求里的工具目录（普通接续的 tools 数组、含批评口径的目录 schema 消息、shoes-turn
  校验）都按会话人设的 `mcpServers` 裁剪：目录描述的是「被模拟的那个模型」能看到什么，
  跟教师模型无关（SPEC.md persona 一节）。

- 请求消息 = buildApiMessages 的 live 前缀（bad 照旧排除——口径不变）+ **三条**
  一次性 system 消息：① 任务提示词（下一回合已被否决 N 次，要求按普通回合口径
  写出修正版）；② 会话真实工具目录的 **JSON schema 全文**（tools 数组只装被
  强制的 `submit_turn`，真实工具以文本随行——对话里没用过的工具也有参数名
  可依，不必从历史示例里猜）；③ 尾部全部被否决尝试的 **JSON 投影**（每个
  尝试 = 回合的全部块、它的工具结果、批评原因；去掉 id/时间戳等存储噪音）。
  bad 以**数据**而非对话的
  形式到达教师模型——这三条消息只在这一次请求里构造，发完即焚，**永远不落
  转录**：真实对话流零污染。回复走**结构化输出协议**：这次请求的 tools
  只有一个函数 `submit_turn({ reasoning, text, tool_calls[{name, args}] })`
  并以 `tool_choice` 强制调用——**函数参数就是回合本身**。任务提示词只陈述
  事实与续写指令（下一回合已被否决 N 次、工具目录与各次原因在随后的 system
  消息里），不引入模型无法定位的角色；工具名单**不拼进提示词、不写进
  `submit_turn` 的函数定义**——全请求只有一个地方出现工具名单，就是 ② 的
  schema 消息。`reasoning` 用第一人称、围绕任务写出；教师自身
  reasoning 通道里对批评的斟酌
  是 meta 思考，不得出现在任何参数里。服务端只从 `submit_turn` 的参数组装
  草稿块（通道 reasoning 与随带的正文一律不进草稿）；教师没有调用该函数时
  报 `err.shoes.noTurnCall` 而不是给出一份 reasoning 装着斟酌的草稿。与发给
  教师的 bad turns JSON（块结构）恰好对称。打开文件的读回合已在
  live 前缀里（§4.6），所以教师模型对"这份文件是什么"与"哪里错了"同样知情；
- 生成用**教师模型**：会话字段 `teacher`（`{ provider, model, baseUrl? }`，仅
  躬行会话可设，保存时校验 provider 可路由、compat 必须带 baseUrl），空 =
  跟随人设。sampling、系统提示、reasoning 处理始终取人设——教师只换"哪颗
  脑子"跑这一次生成。唯一例外是 max_tokens：教师请求抬高到至少 32768——
  zhipu/litellm 的口径里 max_tokens 计入整个回复（含 reasoning 通道），教学
  性起草合理地要思考数万 token 才发出强制调用，人设为普通回合调的上限
  （如 8192）会把流在思考中途截断（finish_reason `length`，无调用无正文，
  草稿永不落地——2026-12-19 线上实测）。会话头部「教师模型」处配置，与人设编辑器共用同一套
  provider+模型选择器（含封闭模型提示）。`LLM 接续` 不受 teacher 影响，始终
  用人设自己的模型；
- 产出与接续**同一条管线**：流式草稿进构造器（`origin: "llm"`）、完全可编辑、
  纯 reasoning 拒收、提交本回合才真实执行、busy 守卫照常。journal 里
  [bad 尝试 + 批评] 与 [good 接续] 的先后正是 DPO 样本对的结构——教师修复
  的回合就是人设该学的回合。

### 4.5 被禁用 / 受限的东西

躬行会话中：continue 与自动 run 被拒（`err.shoes.noAgentLoop`）。发送消息
（composer 或 peer `send_message`）**不禁用但只收不发**：消息照常落入
transcript 作为上下文，不会唤醒任何 agent 循环——躬行会话里 LLM 就是人，
收到的消息是给人的输入。闹钟到点同理：system 消息照常落入 transcript（含
批评与接续的上下文都看得到它），但永不唤醒躬行会话。编辑 transcript、
rollback/restore、导入导出照常。

### 4.6 文件编辑器

构造器旁的**文件编辑器**入口：不想用命令拼字符串改动时，在 GUI 里手改文件，
系统把等价的编辑操作生成为真实 tool_use 块。

- 点开先输入文件路径（相对会话工作目录，语义同 read_file）。存在则**立刻落
  一个只含 `read_file` 的回合**（真实执行：assistant 消息带 tool_use，紧随的
  tool 消息带全文），随后打开编辑 GUI（CodeMirror 5 经典脚本版，按扩展名选
  语言 mode）——打开文件的人就是读这份文件的“模型”，journal 里必须先有这次
  读、后面的编辑才有因果；否则导出的训练数据里，模型没读过文件却写出了精确
  的 `old_text`。构造器里未提交的草稿原样保留，编辑器生成的块属于之后的
  回合。不存在则询问后进入新建流程（产物是一条 write_file，**不记读**——
  没有读发生）；
- 打开走 `POST /api/sessions/:id/file-open`：**先校验、后落盘**，与工具执行
  **同一 runner 账户、同一路径语义**。校验（一次只读探测）不通过——二进制
  （含 NUL）、非 UTF-8、超出读取上限（执行器输出字符上限；超限即读不完整）
  ——整体拒绝（4xx 报 i18n code），转录一个字都不写（与 shoes-turn 的同步
  校验同一保证）：宁可不开，不冒文本往返损坏文件的风险，也不留伪迹。校验
  通过后经 runShoesTurn 真实执行，**编辑器显示的内容就取自工具结果**——
  journal 与 GUI 对“读到了什么”永不分歧。**不存在是正常答案**（200
  `{exists:false}`，前端据此询问创建），不是 404——把主流程的正常分支建成
  404，浏览器会在 console 里记一条假错误。会话忙（上回合工具还在执行）时
  打开被拒（`err.shoes.busy`）。底层 readFile 以随机哨兵帧夹住 cat 的输出：
  登录 shell 在命令前打印的 profile 噪声落在帧外、被丢弃——没有这层，一个
  爱说话的 profile 会被折进文件内容，再经 edit_file 读改写回，悄悄污染磁盘
  上的文件；
- 点“生成命令”：jsdiff 行级 diff → hunk → 每个改动生成一条 `edit_file`
  （`old_text` / `new_text`）。`old_text` 必须在**原文**中恰好出现一次——
  周围上下文行不足以唯一时自动扩展，直到唯一或退化为整文件 `write_file`；
  纯插入的 hunk 以锚行（含上下文）作 `old_text`，`new_text` = 锚 + 插入行；
- 生成完先在本地**round-trip 自检**：按服务端 edit_file 的语义（唯一才改、
  逐条顺序应用）重放全部 edits，重建结果必须逐字节等于编辑后全文，否则
  整体退化为一条 `write_file`。生成器逻辑集中在 `public/lib/filediff.js`
  （无 DOM 无 locale，diffLines 由调用方注入），smoke 套件用真实 jsdiff
  直接测这份文件，并做一次端到端对齐（生成器产出的 edits 作为 shoes-turn
  提交，服务端执行后的文件必须等于 GUI 承诺的内容）；
- 生成的块是普通 tool_use 块（预填 args，可继续编辑、可删除）：与手写的
  块没有任何特权差别。一个改动拆出的多条 `edit_file` 在同一回合内**顺序
  执行**，每条独立做唯一性检查——文件在编辑过程中被外部改动，会被下一条
  抓住（`old_text not found` / `occurs N times`）而不是被悄悄改错；
- **写盘只发生在提交本回合时**：编辑器 GUI 是纯预览；关闭/取消丢弃改动
  （有未保存改动的关闭需确认）。

## 5. API（增量）

```
POST /api/sessions                  { shoes: true, goal, personaId, name? }
POST /api/sessions/:id/shoes-turn   { blocks, origin? }   # 提交（执行）一回合
POST /api/sessions/:id/shoes-draft  { critics? }          # 生成下一回合草稿（不落盘）
PUT  /api/sessions/:id              { teacher? }          # 教师模型（null=跟随人设）
GET  /api/tools                     { }                   # 工具目录（只读，全局）
POST /api/sessions/:id/file-open    { path }              # 文件编辑器打开（记一次读）
```

- `shoes-turn`：同步校验 + 异步执行。400 若非躬行会话 / 会话忙（上回合工具或
  草稿还在跑）/ 块类型非法 / 工具名未知 / args 非对象（此时 transcript 不动）。
  合法即返回 `{ started: true }`；消息与工具结果经 WS `session.doc` 落盘推流。
- `shoes-draft`：返回 `{ started: true }`；草稿经 WS 流式推送
  （`shoes-draft.delta` / `.ready` / `.error`），transcript 零写入。会话在
  草稿期间占 busy，停止按钮可中断。body `{ critics: true }` 切到「LLM 起草
  （含批评）」（§4.4）：live 前缀 + 三条一次性 system 消息（任务提示词、
  真实工具目录 schema 全文、尾部 bad 尝试的 JSON 投影），tools 只有被强制的
  `submit_turn`，
  经会话教师模型生成，草稿块从该函数调用的参数组装；无尾部 bad 时 400
  `err.shoes.noTrailingBad`（转录不动）；教师未调用 `submit_turn` 时经 WS
  `shoes-draft.error` 报 `err.shoes.noTurnCall`（转录不动）。
- `PUT /api/sessions/:id` 增量字段 `teacher`：`null`（清除，跟随人设）或
  `{ provider, model, baseUrl? }`（仅躬行会话；provider 必须可路由，openai-compat
  必须带 baseUrl，否则 400 `err.teacher.*`）。教师只影响批评起草，不影响
  `LLM 接续`；随会话文档导入导出。
- `GET /api/tools`：内置工具全量 + 每个 MCP 服务器的工具（清洗调用名、原始名、
  description、参数 schema）与连接状态（断连服务器照常列出、零工具）。目录、
  构造器补全、服务端 shoes-turn 校验三者共用此端点；搜索过滤在客户端做，不加
  服务端查询参数。全局只读端点，不限于躬行会话。
- `POST /api/sessions/:id/file-open`：文件编辑器（§4.6）的打开。同步返回
  `{ path, exists, content }`；`content` 取自该次真实执行的 read_file 工具
  结果（journal 与 GUI 同源）。不存在是正常答案 `{ exists: false }`（前端
  据此询问创建，不落盘）；二进制 / 非 UTF-8 422、超出执行器输出上限 413、
  非躬行会话或会话忙 400——**所有拒绝都不写转录**。错误 JSON 带 `code`
  （i18n key）。写文件永远不走此端点——只经 shoes-turn 的 edit_file /
  write_file 真实执行。

## 6. 微调数据出口

v1 起有专用标注与导出：**SPEC-TURN-LABELING.md**（轮次优劣标注，good/bad +
原因 → 不再进入上下文的分支 → DPO JSONL）。现有 JSON 导出仍全量可用（blocks 与 origin
俱全），外部脚本切 SFT 依旧。（`~/dpo/tutordesk` 的既有管线可参照。）

## 7. 明确不做（v1）

- 不做数据集自动切分、SFT 格式化导出（DPO 导出见 SPEC-TURN-LABELING.md）。
- 不做多 persona 对演、回合评分、自动回放对比。
- 不做执行结果的“撤销”（编辑 transcript 是既有能力，够用）。
- 不做目录内试执行工具（对“写”的执行只发生在提交本回合时；文件编辑器打开
  已有文件会真实执行一次 `read_file`——那是 journal 因果需要的“读”——GUI
  编辑本身仍是预览，命令生成后可编辑，写盘只在提交）。
- 不做语义/向量搜索（子串匹配够用，也守硬约束 #1）。

## 8. 未决

- ~~躬行会话是否允许被 spawn 为子会话 / 加入 group 被 send_message 打扰？~~
  已定（操作者裁决）：**receive-only**。躬行会话可被 spawn、可入 group；来自
  peer 或 composer 的消息照常落入 transcript 作为上下文，不会唤醒任何循环
  （§4.5）。躬行会话自己经 tool_use 发出的 send_message 也只是普通投递。
- `origin` 是否也要落到 block 级（一回合内混写 human + llm 片段）？v1 消息级，
  混写场景出现再细化。
