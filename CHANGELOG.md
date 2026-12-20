# Changelog

本文件记录 LibreCode 的显著变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.1.0] - 2026-12-20

首个公开版本：本机网页版轻量 coding harness，只用开放模型，transcript 全程可编辑，无权限门，Unix 账户即沙箱。

### 新增

- **核心 harness**：Express + ws 的本地 Web 服务（默认 `127.0.0.1:7788`），模型携带
  shell / 文件 / `spawn_session` / `send_message` 工具干活。
- **推理商注册表**：Settings 里自选推理商（Tinfoil attested enclave / Fireworks /
  DeepInfra / 本地 vLLM / ollama 等任意 OpenAI 兼容端点），仅放行开放权重模型，
  闭源家族在请求前直接拒绝。
- **完全可编辑的 transcript**：任何消息（含 assistant reasoning）可 inline 编辑，
  改完直接进入后续上下文；reasoning 回传方式按人设的 reasoningMode 决定。
- **后台任务**：shell 工具 `background: true` 立即返回任务 id，支持自定义
  `timeout_ms`；任务结束自动落一条带退出码和输出尾部的 system 消息；
  `background_output` / `kill_background` 查询与终止；看门狗保证服务进程
  退出时不留孤儿后台进程。
- **Session 生态**：`spawn_session` 生子 session（浏览器里 approve/deny，全 harness
  唯一确认点）；parent/child 与同 group session 间 `send_message` 互发消息，
  空闲收信方自动开工；每步从 transcript 重建请求。
- **Unix 账户沙箱**：`setup-agent.sh` 创建专用账号 + sudoers；`execution.mode=sudo`
  时一切命令以专用账号执行，未配好时退化为当前用户（开发模式）。
- **人设与 reasoning 模板**：`data/` 下本地 JSON，首次启动自动播种。
- **MCP 支持**：stdio（随 harness 账户运行的可信软件）与 http 传输。
- **躬行模式（Shoes Mode）**：用户亲自扮演 LLM，从模型视角体验 harness。
- **i18n**：English / 简体中文双语界面，语言包前后端共用一份 JSON，无构建步骤。
- **Transcript 导入导出**。
- **测试**：mock LLM / mock MCP 的冒烟与契约测试（`npm test`）。
- **常驻服务**：macOS launchd 配置说明。
