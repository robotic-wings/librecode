# LibreCode

[![CI](https://github.com/robotic-wings/librecode/actions/workflows/ci.yml/badge.svg)](https://github.com/robotic-wings/librecode/actions/workflows/ci.yml)

跑在本机的网页版轻量 coding harness。**只用开放模型；transcript 全程可编辑；无权限门，
Unix 账户即沙箱；推理商自选（Tinfoil attested enclave / Fireworks / DeepInfra / 本地 vLLM）。**

设计文档见 [SPEC.md](./SPEC.md)；躬行模式（Shoes Mode）见 [SPEC-SHOES.md](./SPEC-SHOES.md)。

## 快速开始

```bash
npm install
npm start            # http://127.0.0.1:7788
```

首次启动会生成 `config.json`、默认人设和默认 reasoning 模板（全在 `data/`）。

1. **Settings → Inference providers** 里给推理商填 key。默认带三个条目：
   `tinfoil`（attested enclave，https://tinfoil.sh，免费档即可）、`fireworks`
   （api.fireworks.ai/inference/v1）、`deepinfra`（api.deepinfra.com/v1/openai）。
   可以增删任意条目；每个 = id + 类型 + baseUrl + key + 模型目录。人设按 id 引用推理商。
   也可以不进注册表：建 provider 为 `openai-compat` 的人设，自带 baseUrl 指向本地
   vLLM / ollama / llama.cpp / LM Studio 的 `/v1`。
2. **Sessions** → `+ new session`，写一句开场白，回车。模型会带着 shell / 文件 /
   spawn_session / send_message 工具干活。
3. 任何消息（包括 assistant 的 reasoning）点 **edit** 就能改；改完直接进入后续上下文
   （按人设的 reasoningMode 决定 reasoning 如何回传）。
4. 长命令可后台跑：shell 工具带 `background: true` 立即返回任务 id，命令继续跑，
   结束时一条带退出码和输出尾部的 system 消息自动落进会话（空闲会唤醒一轮）；
   `background_output` / `kill_background` 查询与终止。后台任务可带
   `timeout_ms` 自定超时；命令自己留下的后台进程能活过任务，但一切后台进程都
   活不过服务进程——服务死掉时由任务内的看门狗整组收割，不留孤儿。

## 安全模型（读完再用）

- **没有任何权限确认**。agent 的 shell / 文件操作裸跑，安全边界只有一条：Unix 账户。
  `sudo bash setup-agent.sh librecode` 创建专用账号并写好 sudoers；Settings 里
  `execution.mode=sudo`、`execution.user=librecode`。之后 agent 的一切命令都以该账号
  身份执行——能干什么、不能干什么，由 `sudo -iu librecode` 的世界决定，不由弹窗决定。
  没配好时 `mode=auto` 会退化为当前用户执行（开发模式，别在生产这么跑）。
- 默认只绑 `127.0.0.1`。要暴露到局域网，自己想清楚。
- stdio MCP server 是**你**配置的可信软件，随 harness 账号运行；http MCP 允许明文
  `http://`。

## 隐私

- 推理商在 Settings 的 `providers` 注册表里自选，任意多个：Tinfoil（SDK 每次连接做
  enclave attestation 验证，失败即拒发，模型 weights 指纹进 attestation），或任意
  OpenAI 兼容端点（Fireworks / DeepInfra / 本地 vLLM、ollama）。只要求开放权重模型。
  选外部推理商时，隐私边界就是那家厂商的政策；要 enclave 级隐私就留在 tinfoil 条目。
- 会话数据：`data/` 下的本地 JSON，零遥测。导出/导入随便。
- 闭源模型（GPT-4o/5、Claude、Gemini 家族）在请求前直接拒绝——这是设计决定，不是
  待办。`gpt-oss-*` 是开放权重，放行。

## Session 生态

- 模型调用 `spawn_session` 请求生子 session → 你在浏览器里点 approve/deny（全
  harness 唯一的确认点）→ 子 session 立即开工。
- parent/child、同 group 的 session 之间用 `send_message` 互发消息；idle 的收信方
  自动开工，忙着的收信方在下一步就会看到消息（每步都从 transcript 重建请求）。
- session 群在 session 头部的 group 字段里随便起。

## 界面语言（i18n）

中文名：**立码**。侧栏顶部（品牌行）可切换 **English / 简体中文**；选择存 localStorage，
首次访问按浏览器语言自动挑选。

- 语言包是普通 JSON：`public/locales/en.json`、`public/locales/zh-CN.json`，前端 fetch
  加载、服务端 fs 读取，**前后端共用同一份文件**（服务端用它本地化 API 错误消息）。
- 前端每次请求自动带 `Accept-Language`，服务端错误（wrap 边界）按请求语言返回；不带
  头默认英文。
- 翻译范围是**人读的 UI**：导航、表单、按钮、toast、确认框、REST 错误。**模型读的内容
  不翻译**：模板文本、transcript 里的 note（provider error 等由服务端写入的数据）、工具
  描述、persona system prompt——这些保持英文，与界面语言无关。
- 新增语言：在 `public/locales/` 放一份 `<tag>.json`（key 集合与 en.json 一致），再把
  tag 加进 `public/i18n.js` 的 `LANGUAGES` 与 `server/i18n.js` 的 `LANGUAGES` 即可，
  无构建步骤。

## 躬行模式（Shoes Mode）

用户亲自扮演 LLM：新建会话时勾选“躬行模式”，填一个目标（落为首条 user 消息，
之后不会自动运行）。主输入区变成**回合构造器**——手写 reasoning / text /
tool_use 块，一次提交 = 一条 assistant 消息，其中 tool_use 走与 agent 循环
**同一条**执行路径（同一 Unix 账户，spawn 同意照常，无权限门）。产出的
transcript 带 `origin: "human"|"llm"` 标记，直接可用作 SFT/DPO 数据。

- **规则 IDE，零 LLM**：工具名补全、工具目录搜索是子串匹配，数据来自唯一端点
  `GET /api/tools`（内置工具 + 每个 MCP 服务器的工具与状态）。目录面板开着时不受
  会话刷新影响（搜索词、焦点、滚动位置都保留），提交本回合时收起。**工具参数按
  schema 生成表单**——类型化控件（string/number/boolean/enum/array/嵌套对象）、
  必填星号、字段描述、打字即校验（块头 ✓/⚠/✗ 状态灯 + 逐条问题清单），
  一键切回 JSON；校验规则集中在 lib/argsform.js，smoke 套件直接测它。
  躬行会话里 LLM 只在两处参与：**LLM 接续**与**LLM 起草（含批评）**。接续只生成
  一次回复，草稿以流式方式填进构造器供你编辑；提交前不会执行其中的工具调用。
  转录尾部有已否决（bad）的回合时出现「LLM 起草（含批评）」：尾部 bad 尝试
  （回合、工具结果、你的批评原因）以两条一次性 system 消息（任务提示 + JSON
  投影）交给一个**教师模型**重新起草 good turn——bad 永不进入真实对话流。
  教师模型按会话配置（默认跟随人设），与人设编辑器共用同一套模型选择器。
- **收到的消息只落盘不唤醒**：peer send_message 与 composer 消息都是上下文，
  不是触发器——会话里 LLM 就是人。
- **轮次优劣标注（DPO）**：躬行会话里把一个完整 turn 标为 bad（必写原因）——
  末尾的正常回合可以一键标记，其他位置可以手写追加；接不好就在构造器里
  “提交为 bad”。bad 在对话记录里默认折叠，不再进入模型上下文，回滚和
  编辑器也不会悄悄把它丢掉；同一位置的 good 与每个 bad 在“导出 DPO”里
  按未标 bad 的前缀配成 JSONL 样本对（chosen/rejected/reason）。
  一个 turn 必须含至少一个 text 或 tool_use，纯 reasoning 不算回合
  （提交与 LLM 接续两端都拒）。详见
  [SPEC-TURN-LABELING.md](./SPEC-TURN-LABELING.md)。
- **文件编辑器**：构造器旁“文件编辑器”按钮，输入路径（不存在则确认新建），
  在 CodeMirror GUI 里手改文件；**打开已有文件会立刻在转录里记一个
  `read_file` 回合，全文进入模型上下文——之后生成的编辑块才有因果**（构造器
  里未提交的草稿原样保留，编辑块属于下一个回合）。点“生成命令”后等价改动
  落入构造器成为普通 tool_use 块——行级 diff 逐 hunk 生成 `edit_file`
  （old_text 在原文中唯一，上下文不足唯一时自动扩展；生成前本地 round-trip
  自检，拆不开退化整文件 `write_file`）。打开走 `POST /api/sessions/:id/file-open`
  （与工具执行同一 agent 账户，编辑器显示的内容就取自工具结果；二进制/
  非 UTF-8/超读取上限拒开且不落盘，不存在则询问新建），写盘只发生在提交
  本回合时——编辑器是预览，生成的块可继续编辑可删除。
  详见 [SPEC-SHOES.md](./SPEC-SHOES.md) §4.6。
- 侧栏/消息头有“躬行”与 origin 徽章；工具目录面板在普通会话的消息编辑器里
  同样可用（tool_use 块的补全与 schema 提示）。

## Reasoning 模板

**Templates** 页：一组英文正能量 reasoning 脚手架（“Agree & Rationalize”、“Task
Ownership”、“Do the Work, Don't Perform”……），随手编辑。用法定：编辑消息 →
reasoning block 旁边的 `insert template…` 下拉，一键替换该 block 文本；也可以在消息里
新增/重排/删除任意 block（含 tool_use / tool_result）。

## Transcription 导入导出

- `export json` / `export md`：`/api/sessions/:id/export`。
- `import`：整个 transcript 替换（仅 idle）；`+ new session` 对话框里也可以导入成新
  session（人设可换）。

## MCP

Settings/配置里加：

```json
"mcpServers": {
  "fs":   { "transport": "stdio", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] },
  "myapi": { "transport": "http", "url": "http://127.0.0.1:9000/mcp" }
}
```

工具以 `mcp__<server>__<tool>` 出现在模型工具列表。MCP 页可看连接状态、重连。

## 测试

```bash
npm test    # mock LLM + mock MCP 全链路冒烟:agent loop、spawn 同意、群消息、编辑、导入导出
```

## 常驻服务（macOS launchd）

已注册为登录即启动的 LaunchAgent：

- plist：`~/Library/LaunchAgents/ai.librecode.service.plist`（label `ai.librecode.service`）
- 监听：`0.0.0.0:7788`（配置见 `config.json` 的 `server.host/port`；改端口/地址需重启服务）
- 日志：`~/librecode/logs/service.log`
- 管理：

```bash
launchctl kickstart -k gui/$(id -u)/ai.librecode.service   # 重启
launchctl bootout gui/$(id -u)/ai.librecode.service        # 停止并注销
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.librecode.service.plist  # 重新注册
```

> 绑定 `0.0.0.0` 意味着局域网/WireGuard 内任意主机都能直接操作这个 harness
> （它没有登录认证）。如果只想给内网用，把 `server.host` 改成 WireGuard 地址
> （`10.10.0.31`）再重启会更干净。

## 备注

- `tinfoil@1.4` 的 engines 要求 Node ≥ 26.12.1（本仓在 26.8.1 下正常跑通冒烟，但
  出幺蛾子先升 Node）。
- `LIBRECODE_HOME` 环境变量可把 `config.json` + `data/` 挪到别处。
- 工具结果与 tool_use 参数里的 JSON（任何会话，不限于躬行）统一两空格缩进展示并用
  highlight.js 着色：判定规则在 `public/lib/jsonfmt.js`，`exit N` 前缀行与非 JSON 文本
  原样保留，超长结果折叠；存储的原文不变。
