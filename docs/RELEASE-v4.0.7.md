# EasyAG v4.0.7 Lite

本次同时提供**应用内热更新**（老用户免重装）与**三端重新构建的完整便携包**（方便近期新增的 Gemini / Antigravity 新用户开箱即用）。

## 核心更新

- **恢复 Antigravity `2.34.0+` 上下文圆环、速度与 TTFT**（[#23](https://github.com/DSDS-CMHL/EasyAntigravity/issues/23) / [PR #26](https://github.com/DSDS-CMHL/EasyAntigravity/pull/26)，感谢 [ddsy2001](https://github.com/ddsy2001)）：
  - 兼容新版隐藏 `--csrf_token` 命令行参数的安全隔离，增加 60 秒发现冷却退避；
  - 优先只读本地对话 SQLite 数据库恢复精确上下文占比、生成速度与首 token 等待（TTFT），不可用时回退 `transcript.jsonl` 尾部估算；
  - 修复上下文详情弹窗左侧标签挤压换行的问题。
- **Antigravity `2.36.0` 设置与快捷键词典更新**：补充 89 条新界面设置项、输入区提示及快捷键词条，总计 3484 条。
- **修复自定义路径误填文件夹卡死与无法修改的问题**（[#24](https://github.com/DSDS-CMHL/EasyAntigravity/issues/24)，感谢 [cirnoice9](https://github.com/cirnoice9)）：
  - 校验自定义路径必须为有效可执行文件（Windows 下拒绝目录与非 `.exe` 文件）；
  - 启动目标栏新增常驻 **`路径`** 按钮，支持随时编辑、浏览或恢复默认检测；历史无效路径重开即提示重配。
- **修复 CDP 端口 `9333` 被占用导致汉化静默失效**（[#25](https://github.com/DSDS-CMHL/EasyAntigravity/issues/25)，感谢 [cirnoice9](https://github.com/cirnoice9)）：
  - 启动前自动探测并回退至 `9333–9342` 空闲端口（支持 `EASYAG_CDP_PORT` 环境变量覆盖基准端口）；
  - 轮询期识别非 Antigravity 浏览器占用，并在运行日志与顶部状态胶囊显示红色 **`增强异常`** 告警。
- **包含 v4.0.6 性能优化与 macOS 菜单栏 Template 单色图标**（[#20](https://github.com/DSDS-CMHL/EasyAntigravity/issues/20) / [#21](https://github.com/DSDS-CMHL/EasyAntigravity/issues/21)）。

## 如何升级 / 下载

- **老 Windows / macOS Lite 用户（推荐热更新）**：点击顶部版本胶囊 **“检查更新”**，完成后从托盘 / 菜单栏**彻底退出并重启** EasyAntigravity 即可直接升级至 `v4.0.7`，无需重新下载覆盖 EXE。
- **新用户（完整便携包，开箱即用）**：请从下方资产下载对应平台压缩包解压运行：
  - **Windows x64**：`EasyAntigravity-4.0.7-lite-windows-x64.zip`（解压后运行 `EasyAntigravity.exe`，保留同目录 `easyag-node.exe` 与 `backend` 文件夹）
  - **macOS Apple Silicon**：`EasyAntigravity-4.0.7-lite-macos-arm64-beta.zip`
  - **macOS Intel**：`EasyAntigravity-4.0.7-lite-macos-x64-beta.zip`
  - macOS 安装包仍为 Beta（ad-hoc 签名，未经过 Apple 公证）；所有安装包均提供 `.sha256` 校验文件。
