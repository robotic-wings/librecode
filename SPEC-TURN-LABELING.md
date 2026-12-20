# LibreCode 轮次优劣标注 — Turn Labeling SPEC (v1)

一句话：躬行会话里，把同一位置的 assistant 回合标成 good 或 bad（bad 必写原因），
bad 是**不再进入上下文的分支**，既是人工判断的记录，也是 DPO 配对的 rejected
样本。普通聊天模式零改动。

设计哲学（操作者裁决，2026-12-19）：**一切都可以改，但是不能账对不上**——像
会计表，随便调整，但必须配得平。转录是账本，是唯一事实；模型上下文和 DPO
前缀都是随取随算的视图，任何改动后立刻重算，账自动配平。所以没有锁：没有
不许改的内容、不许动的位置、不许越的回滚线；唯一硬约束是 bad 必须带原因
（一条没有理由的否决就是一笔对不上的账）。

配套：`SPEC-SHOES.md`（躬行模式本身）。本 spec 是它的 §6 出口的具体化与一次
裁决升级——v1“不做 DPO 导出”已被操作者裁决推翻（2026-12-16）。

## 0. 定位与边界

- **只在躬行会话。** 服务端对普通会话一律拒绝（`err.shoes.notShoes`）：
  普通聊天是消费模型，不是产数据。UI 上普通会话看不到任何标注入口。
- **标注对象是一个完整 turn（含全部 parts），不是 turn 里的一个 part。**
  回合 = 一条 assistant 消息（blocks 任意组合）+ 当其含 tool_use 时紧随其后的
  tool 结果消息。review 单元是位置性的，不需要额外存储实体。
- **一个 turn 是一个整体，LLM 接续也以完整回合为单位。** LLM 接续（SPEC-SHOES §4.4）
  生成的是一整个回合草稿；一个回合至少要有一个 substantive part（非空 text 或
  tool_use）——纯 reasoning 是思考，不是一个回合。服务端两处守卫：
  `shoes-turn` 拒绝纯 reasoning 提交（`err.shoes.reasoningOnly`）；`shoes-draft`
  收到只生成 reasoning 或内容为空的回复时，走
  `shoes-draft.error`（code 同上）而不是 `.ready`——宁可不给草稿，不把残缺
  回合当成品。普通模式的 agent 循环零改动。
- **不做“重新生成”按钮。** 接不好就再点一次接续，或自己手写（操作者裁决）。

## 1. 数据模型（增量）

assistant 消息上三个字段，仅 assistant 保留（normalize 白名单）：

- `bad?: true` —— 标记本回合不合格；
- `badReason: string` —— 必填的原因（人工判断本身，随时可改）；
- `badAt: number` —— 标记时间（审计用）。

- bad 只可能出现在躬行会话（服务端唯一写入口都先查 shoes）。
- 手写追加的 bad 标 `origin: "human"`（它就是人写的）；模型草稿确认后标 bad 的
  带 `origin: "llm"`——微调筛选时可分辨 rejected 样本是“模型的失败尝试”还是
  “人构造的反例”。
- 导入/编辑往返保真：normalize 像 origin 一样保留这三个字段；孤儿 bad 字段
  （非 assistant 消息上的）剥掉。

## 2. 生命周期（一切可改，账随时重算）

bad 单元没有锁。四个显式动作加上既有的转录编辑器，改动后模型上下文与
DPO 导出都从当前转录重算，无需任何补账动作：

1. **标记。** 任何 live assistant 回合、任何位置都能标 bad（含中途位置）；
   必填原因。标完该回合即刻从上下文里消失（见 §3）。
2. **改原因。** 原因是评审判断，专用端点随时可改（PUT bad）；转录编辑器
   的整体 PUT 改到 badReason 同样生效（normalize 保真这三个字段）。
3. **删除（销毁出口）。** 删除把整个单元（assistant + 其 tool 结果）移出
   转录，需确认。转录编辑器里删 bad 的消息与删 live 消息走同一条路。
4. **撤销。** 任何位置、任何时候都能撤——撤完该回合即刻回到上下文。

- **转录编辑器对 bad 与 live 一视同仁**：PUT 可以改内容、改原因、移动、
  拆散、丢弃 bad 单元；rollback 越过 bad 照常，bad 随其余消息一起摘进
  回滚历史，restore 原样带回（bad 标志保真）。
- **手写追加 bad**：`POST turn-bad { before, blocks, reason }`，before =
  任何 assistant 消息 id（live 或已标 bad 均可，bad 落在它之前、同一位置）
  或 null（开放阵地）。必填原因；blocks 走与 shoes-turn 相同的校验（含
  whole-turn 规则），但 tool_use **不会执行**：bad 记录的是被否决的候选，
  不是动作。
- 位置上 bad 可有多个（反复接续反复否决再手写追加都行），good 只有一个
  （结构使然：第二个 live 回合的前缀必含第一个，位置自然不同）。
- 改历史不补历史：中途标 bad 后，其后回合的前缀立刻变为不含它——所有
  下游样本按新账重算。要不要这么改是操作者的判断，系统只保证改完账是平的。

## 3. 上下文语义：不再进入上下文的分支

`buildApiMessages` 跳过 bad 的 assistant 消息（一行 `if (m.bad) continue`）。
由此自动得到：

- bad 的 tool_use 不会进入 pendingTools，其 tool 结果消息的 tool_result 成为
  orphan，按既有规则丢弃——**不需要**对 tool 消息做任何专门处理；
- 没有结果的 tool_use（回合中断、tool 消息被删或被改）在链条断开处补一条合成
  结果（`(no result: …)`），排在它后面的 user/system 消息随即放行、保持原位。
  不在整份列表末尾补：那样之后所有用户消息都会被挤到模型最新一步的后面，模型
  每走一步都读成「用户又说了一遍」。接续入口只执行位于转录末尾的孤儿调用，
  后面跟了别的消息的孤儿调用不执行；
- bad 之后写入的正常回合才是前缀的延续者：对话树上 bad 是走不通的分支，
  good 是主干；
- 用户消息照常可落在 bad 之后（composer/peer 只落盘不唤醒）——那时旧 bad 的
  live 前缀与新回合不同，导出时按前缀配对自然分开（见 §4）。

## 4. DPO 导出

`GET /api/sessions/:id/export-dpo`（仅躬行会话）→ JSONL 附件，每行一对样本：

```json
{ "prompt": <live 前缀的 API messages>, "chosen": <good 回合>, "rejected": <bad 回合>,
  "rejected_reason": "…", "meta": { "sessionId", "sessionName", "goodId", "badId", "badOrigin", "badAt" } }
```

- **配对 = live 前缀相等**：一个回合的 live 前缀 = 它之前全部 live 消息经
  buildApiMessages 产出的 API messages（bad 不会进入前缀）。同一位置（前缀
  相同）的 good 与每个 bad 各配一行；reason 是评审当时写的判断，随样本走。
- bad 的完成样本 = 该 assistant 消息的 API 形态（含其 tool_calls；tool 结果
  不属于完成样本——那是环境的回应）。good 同构。
- **前缀没有 good 的 bad 跳过**（如：位置后来来了新 user 消息使旧 bad 的前缀
  不再被任何 good 使用；或阵地尚未写出 good）。跳过是语义正确的静默行为，
  meta 不补空行。
- 导出是只读快照，不要求会话 idle；与 origin/persona 过滤留给外部脚本
  （meta 里带了 badOrigin）。

## 5. API（增量）

```
POST   /api/sessions/:id/turns/:mid/bad    { reason }     # 标记（任何位置）
PUT    /api/sessions/:id/turns/:mid/bad    { reason }     # 改原因
DELETE /api/sessions/:id/turns/:mid/bad                   # 撤销（任何位置）
DELETE /api/sessions/:id/turns/:mid                       # 删除整个 bad 单元
POST   /api/sessions/:id/turn-bad          { before, blocks, reason }  # 手写追加
GET    /api/sessions/:id/export-dpo                      # DPO JSONL 附件
```

全部：仅躬行会话、仅 idle（`err.shoes.busy`）、严格校验请求体（缺原因
`err.turn.reasonRequired`；目标非 assistant `err.turn.notTurn`；消息不存在
`err.session.msgNotFound`）。错误走既有 i18n 机制（en / zh-CN 两包同步）。

## 6. UI（躬行会话内）

- live assistant 回合的悬停动作行多两个按钮：**标 bad**（任何位置的 live
  回合都出现）与 **+ bad**（任何 live 回合，在其位置手写追加）；
- 回合构造器多一个次要按钮 **提交为 bad**：把构造器当前内容连同原因直接
  以 bad 落盘（接不好就标 bad 的一步流），tool_use 不执行；
- bad 单元渲染为**一条默认折叠的条带**（虚线红框 + BAD 徽章 + 原因常显，
  展开才见 blocks）；动作行：展开/收起、改原因、撤销、删除（确认）；
- 会话头 **导出 DPO** 按钮（仅躬行会话）。

## 7. 测试（smoke 增量）

标注全生命周期（标记/改原因/撤销/删除/追加）× 守卫矩阵（非 shoes、忙、
缺原因、非 assistant、已标、纯 reasoning、未知工具、tool_result 块）；
`leak-probe`：mock 把收到的 messages 原样回显，断言 bad 回合与其 tool 结果
**都不在**模型上下文里（CANARY 不泄漏），并验证中途标 bad 立刻出上下文、
撤销立刻回上下文（账随改动重算）；纯 reasoning 稿 → `shoes-draft.error`；
导出配对计数（多 bad × 单 good、前缀漂移的坏样本跳过）；PUT 编辑/丢弃 bad
后导出按新账重算（改内容进 rejected、丢弃后重新配对）；rollback 越过 bad
摘进历史、restore 带回且标志保真；锚在 bad 上的手写追加落在其前。

## 8. 已知限制（v1 接受）

- **位置都可达**：手写追加的 before 可锚任何 assistant（live 或 bad，落在
  其前）；转录里还没有任何 assistant 消息时 before=null 即落开放阵地。唯一
  够不到的位置是「某条 user 消息之前且其后还没有 assistant」——那种位置用
  转录编辑器插入（bad 与 live 同权）。
- **中途 good 的修订**走 transcript 编辑器（bad 与 live 同权可编辑）——修订
  会改变其后所有回合的前缀语义，等价于换了一棵树，导出按新前缀重新配对。
  这是设计哲学的自然结果：改完账自动平，但改不改是人的判断。
- **最后手段**：直接改转录 JSON 文件总是可行（转录完全可编辑是硬约束）。
- 末尾 bad 区判定（LLM 起草的触发条件）在 UI 与服务端各有一份镜像实现
  （hasTrailingBadRun / trailingBadRun），以服务端为准。
