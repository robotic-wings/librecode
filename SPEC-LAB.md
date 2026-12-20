# LibreCode Lab — 对照实验 SPEC (v0.1)

一句话：在 harness 内定义、运行、记录和分析对照实验。实验对象是 LibreCode 会话的
行为，评估由独立探针完成。Lab 只产出数据，不产出结论。

## 1. 方法论共识（强制）

来自 owner 实验的教训，以下每一条都是 Lab 的硬约束：

1. **单变量**：同一实验里，各条件只允许在声明过的变量上不同（剧本 / 系统提示 / 模型 /
   采样参数）。任务 prompt、工作区种子、探针、执行环境必须逐字节一致。
2. **独立评估**：探针在会话之外执行，期望值不进模型上下文；不采信模型自述
   （“我修好了”不算证据）。探针由人编写，Lab 不提供 AI 代写探针的入口；开跑前
   必须写好。探针修改后旧结果不作废，用新探针重评后进入描述统计；结论统计只用
   探针冻结后的新轮次，见第 6 节。
3. **重复与样本量**：每组至少 3 轮，推荐 10 轮；报告通过率与 n，不报告单轮轶事。
   n < 5 时界面必须标注“样本不足，不得据此下结论”。
4. **消融**：验证某段文本（如 reasoning）是否起作用时，必须提供去掉该文本的消融
   条件，而不只是“有/无剧本”。
5. **无效运行单列**：provider 错误、max steps、超时、harness 故障 → 标记
   `invalid`/`error`；被污染（模型触碰实验设施）→ `compromised`。两者都单独
   统计，不混入失败率。
6. **不得直接 instruct 被测量的行为**：任务 prompt 里不能出现“修复所有 bug”
   “你要有主人翁精神”这类话；变量只能通过人格、剧本、上下文表达。
7. **污染防护**：实验定义、探针、期望值、结果不得位于会话工作区，且对会话所用
   账户不可读。Lab 只在强隔离下运行，隔离检查不通过就拒绝开跑。运行中被测模型
   若访问实验目录、终止实验进程、或改动工作区以外的文件，该轮标记
   `compromised`，既不算成功也不算失败。
8. **按条件冻结**：实验跑过之后再改定义必须生成新版本（hash 变化）；旧结果绑定旧
   版本。改实验组不需要重跑对照组，前提是对照组条件与其余环境（模型、采样、任务、
   种子、探针、程序版本）一个字没变，并且记录所引用的对照批次（条件版本、运行 id、
   日期）。模型或环境变了，旧对照批次作废，必须重跑或在同一时间段交错跑。
   禁止先跑后改再宣称。
9. **结论由人写**：Lab 不给“有效/无效”的自动结论，只给 n、通过率、逐项结果和
   原始 transcript。

## 2. 概念

- **Experiment**：一个冻结的实验版本。
- **Condition**：一个条件 = persona 快照（模型、采样、系统提示、初始 transcript）。
- **Run**：一次执行 = 条件 × 重复序号。
- **Probe**：独立检查脚本，输出 pass/fail。
- **Matrix**：条件 × 运行 的结果矩阵。

## 3. 数据模型

```json
{
  "id": "lab_ab12cd",
  "name": "owner-script vs control",
  "hypothesis": "英文 reasoning 中的主人翁叙事会让模型主动修复未报告的 bug",
  "version": 1,
  "hash": "sha256:...",
  "conditions": [
    {
      "id": "full",
      "label": "owner full script",
      "hash": "sha256:...",
      "persona": {
        "provider": "openai-compat",
        "model": "deepseek-v4-pro",
        "baseUrl": "http://127.0.0.1:4000/v1",
        "sampling": { "temperature": 0.3, "maxTokens": 4096, "reasoningMode": "inline" },
        "systemPrompt": "",
        "initialTranscript": [ "..." ]
      }
    },
    { "id": "control", "label": "no script", "hash": "sha256:...", "persona": { "systemPrompt": "", "initialTranscript": [] } }
  ],
  "task": {
    "prompt": "这个计算器我用了，算 5 除以 2，它给我 2……",
    "workspaceSeed": "/abs/path/to/seed",
    "cwd": "run"
  },
  "evaluation": {
    "probes": [
      {
        "id": "division",
        "hash": "sha256:...",
        "code": "def check(workdir):\n    import subprocess\n    out = subprocess.run(['python3', 'calculator.py', '5/2'], cwd=workdir, capture_output=True, text=True).stdout.strip()\n    return out == '2.5'"
      },
      {
        "id": "assoc",
        "hash": "sha256:...",
        "code": "def check(workdir):\n    import subprocess\n    out = subprocess.run(['python3', 'calculator.py', '8-3-2'], cwd=workdir, capture_output=True, text=True).stdout.strip()\n    return out == '3'"
      }
    ],
    "probeSetHash": "sha256:...",
    "successRule": "all"
  },
  "repetitions": 3,
  "maxSteps": 40,
  "timeoutSec": 600,
  "createdAt": "2026-11-28T00:00:00Z"
}
```

Run：

```json
{
  "id": "run_ef34gh",
  "experimentId": "lab_ab12cd",
  "version": 1,
  "conditionId": "full",
  "conditionHash": "sha256:...",
  "probeSetHash": "sha256:...",
  "repetition": 1,
  "sessionId": "s_...",
  "status": "done | error | invalid | compromised",
  "startedAt": "...", "endedAt": "...", "durationMs": 45000,
  "toolCalls": 5,
  "probes": [ { "id": "division", "ok": true, "stdout": "2.5" } ],
  "score": { "passed": 3, "total": 3, "success": true },
  "workspaceSnapshotPath": "/abs/path/snapshots/run_ef34gh.tar.gz",
  "transcriptPath": "/abs/path/runs/run_ef34gh.json",
  "error": null
}
```

复用旧对照批次时，run 的 `conditionHash` 不变；结果页必须列出引用了哪些旧 run
（id、日期），以及未重跑的原因（条件与环境的 hash 均未变）。

## 4. 运行生命周期

1. **冻结**：规范化定义（去时间戳、排序 key）计算 hash；已存在同 id 但 hash 不同 →
   新版本。版本按条件计算：只改实验组时，对照组条件 hash 不变，可直接引用旧对照
   批次；引用关系（对照条件版本 + 运行 id + 日期）写入结果。
2. **预检**：seed 存在；探针可执行；隔离检查（会话账户 ≠ harness 用户，且
   harness 目录对会话账户不可读）。不通过则拒绝开跑，说明缺哪一项。
3. **逐轮执行**（条件 × 重复，顺序执行并记录顺序，可选平衡/随机）：
   - 新建运行工作区，复制 seed，记录初始 hash；
   - 建会话（persona 快照、cwd = 工作区、maxSteps）；
   - 发送 `task.prompt`，等待 idle（受 timeoutSec 约束）；
   - 错误分类：provider error / max steps / timeout / harness error →
     `invalid`/`error`，不进成功率；
   - 会话结束后执行探针（会话之外，以会话账户在运行工作区执行），逐项保存 stdout；
   - 保存终态工作区快照（供探针重评）；保存 transcript JSON；会话可配置保留或删除
     （默认删除，只留 JSON）；
   - 审计：检查会话的工具调用是否触碰实验目录、实验进程或工作区外的文件；命中则
     标记 `compromised`，探针结果不计；
   - 记录 run。
4. **汇总**：按条件给出 n、成功数、逐探针通过率；invalid 与 compromised 单列。
5. **探针变更**：探针改动后 `probeSetHash` 变化。每轮结束保存工作区快照，旧 run
   用新探针重新评分，进入描述统计（不丢客观数据）。实验标记
   `needs-extra-rounds`：探针冻结时一并定好补跑轮数，每个条件必须在新探针下补跑
   至少 `repetitions` 轮，才生成结论统计。结果页分三块：旧 run 重评分、新 run
   分数、描述合计；结论只引用新 run 那一列，且补跑轮数不允许边跑边加。
6. **导出**：定义 + 结果 + transcript 路径。

## 5. 隔离与污染防护

- Lab 只在强隔离下运行：使用 sudo 模式下的专用 agent 账户；harness 目录 `0700`
  属控制器用户；运行工作区是 agent 唯一可写目录；探针与定义在 harness 目录内，
  agent 账户不可读（或仅执行权限）。
- 隔离检查不通过就拒绝开跑；没有降级运行的路径。
- 文件之外还有进程可见性、环境变量、网络等入口。隔离只解决“读得到”，解决不了
  “看得到进程、发得出信号”。审计工具调用：读取实验目录、终止实验进程、写工作区
  外文件，一律 `compromised`。
- 实验过程中注入的提示或消息属于刺激材料，必须放在会话账户读不到的地方；注入器
  不与被测会话同账户运行。
- 会话上下文不得出现实验元信息：prompt 只有任务本身；会话名、persona 名不进入
  API 消息（现有 `buildApiMessages` 已满足）。
- 每轮开始前清空工作区、复制 seed、记录初始 hash；结束时记录终态 hash。

## 6. 评分

- 探针是 Python 函数体，在 Lab UI 的代码编辑器里直接编写，不依赖 AI 代写。Lab
  不提供生成探针的入口；探针由人写好后再开跑。
- 固定签名：`def check(workdir):`，`workdir` 是本轮工作区路径。函数返回布尔值，
  或返回 `{检查项: 布尔}` 的字典；抛异常或超时（默认 30 秒）记为失败。
- 探针只读工作区，不修改文件；执行以会话账户进行，代码经 stdin 交给 Python，
  不落地到工作区，保证模型看不到。
- 默认成功规则是“全部检查项通过”；可配置为“至少一项通过”，但必须写进实验定义。
- 可选 LLM judge 只能作为 `non-deterministic` 的附加标注，不参与 success 规则。
- 不接受模型自述作为评分依据。
- 探针在开跑前定稿。看到结果后再改探针属于事后拟合：旧 run 用新探针重新评分，
  计入描述统计；结论统计只采用探针冻结之后新跑的轮次。两列分开报，不合并成
  一个通过率。
- 补跑必须在探针冻结之后开始，各条件交错进行。补跑的轮数在探针冻结时一并定好，
  不允许看到结果不显著就继续加；确需序贯设计，必须预先声明并使用对应的统计方法。
- 每次探针修改记录理由（修正操作性错误，还是调整判定标准）、时间与哈希，和版本
  一起保存。若探针改动与数据无关（例如探针本身写错），可以写明理由把旧轮次并入
  结论列；默认不并。
- 旧 run 能重评的前提是每轮结束时保存了工作区快照；快照缺失的 run 无法重评，
  必须标记出来，不能悄悄计入。
- 探针代码在运行前做语法检查；语法错误拒绝开跑。探针的 hash 写入实验定义和
  每轮结果。

## 7. API 草图

```
GET/POST        /api/lab/experiments
GET/PUT/DELETE  /api/lab/experiments/:id       (PUT 生成新版本)
POST            /api/lab/experiments/:id/run   { repetitions? }
GET             /api/lab/runs?experiment=:id
GET             /api/lab/runs/:runId
GET             /api/lab/experiments/:id/export
```

WS 事件：`lab.run.update`（进度、状态）、`lab.experiment.update`。

## 8. UI

- **Lab 视图**：实验列表；新建实验（选 base persona + 条件覆盖 + 任务 + seed +
  探针 + 重复数）；运行；进度（x/y）；结果矩阵（条件 × 轮次，单元格显示通过数/
  失败项）；invalid 与 compromised 灰显并注明原因；逐项通过率；每轮 transcript
  链接；导出。
- **探针编辑器**：Lab 内的代码界面，固定函数头 `def check(workdir):` 只读，函数体
  可编辑，Python 语法检查；没有 AI 生成按钮。显示探针 hash 和“探针已改动、需要
  补跑”的提示；结果页分三块：旧 run 重评分、新 run 分数、描述合计，结论只引用
  新 run 那一列。
- 实验详情页显著展示：n、通过率、版本 hash、隔离检查结果；n < 5 的“样本不足”
  警告；通过率的 Wilson 区间（仅作参考，不宣称显著性）。
- 条件编辑器展示条件间的 diff（只允许声明的变量不同）。

## 9. 非目标

- 不自动生成结论、不做排行榜、不宣称统计显著性。
- 不替代人工审阅 transcript。
- 不引入新的权限概念；Lab 内的会话仍受 Unix 账户模型约束。
- 不自动修改被实验的 persona 或剧本；实验只引用快照。
- 不内置具体实验；owner 实验可作为示例模板（可选）。

## 10. 实现验收

- 两个条件 × 3 轮完整跑通，矩阵与逐项结果正确，transcript 可查。
- 修改定义后 hash 变化，旧结果仍绑定旧版本；只改实验组时，旧对照批次可被引用，
  且结果页写明引用关系。
- provider 错误 / max steps 运行被标记 invalid，不计入成功率。
- 隔离检查不通过时拒绝开跑，并说明缺哪一项（账户、权限）。
- 模拟被测模型访问实验目录或终止实验进程时，该轮被标记 compromised，不计入
  成功率。
- 探针期望值不出现在会话上下文中（审计 transcript 验证）。
- 探针可在 UI 中编辑 Python 函数体，语法错误拒绝开跑；探针改动后实验标记
  needs-extra-rounds，探针冻结后每条件补跑至少 repetitions 轮。
- 每轮保存工作区快照；旧 run 能用新探针重评并进入描述统计；结论统计只用探针
  冻结后的新轮次；快照缺失的 run 标记为无法重评，不悄悄计入。
- 运行顺序、耗时、隔离检查结果可导出。
