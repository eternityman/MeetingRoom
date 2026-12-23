# MeetingRoom

独立的多 AI 联合研讨室桌面客户端（Electron）。

## 核心特性

- **独立桌面客户端**：无需打开浏览器、无黑框控制台窗口；支持单实例聚焦、关闭窗口自动清理内部服务。
- **原生文件夹选择**：直接通过系统文件夹弹窗绑定目标工作区目录（或留空进行纯方案讨论）。
- **多 AI 角色对撞**：支持 Antigravity、Kimi Code、Claude Code、Codex、WorkBuddy、Anthropic / OpenAI 兼容 API、Ollama；CLI 引擎自动以房间绑定的本地目录为只读工作区。
- **结构化共识单（Spec）与交接**：勾选共识 → 提炼标准 Markdown 执行规格 → 一键落盘到 `<workspace>/docs/specs/`、在资源管理器中定位文件、一键复制交接 Prompt。
- **诚实状态与 Git 核验**：内置 `讨论中 → 共识已定稿 → 实施中 → 已验收` 状态流转与目标目录 Git 变更实时检测。

## 启动方式

- 双击 `MeetingRoom.vbs` 或 `启动.bat`：直接启动独立桌面客户端。
- 双击 `启动-演示模式.bat`：以 Mock 演示模式启动桌面客户端（零额度消耗）。
- 命令行：
  ```bash
  npm start        # 启动桌面客户端
  npm run mock     # 演示模式启动桌面客户端
  npm test         # 运行自动化测试
  ```
