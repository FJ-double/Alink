# Alink

[English](README.md)

Alink 是轻量的本地 MCP 工具与 Agent 执行平台，源于 TaskQuay 和 DevSpace。目前是开发测试候选版，不是正式稳定版本。

## 支持范围

- Windows x64：提供内置 Node.js 和生产依赖的离线安装候选包。
- macOS Apple Silicon：提供需要本机 Node.js 和 pnpm 的安装包，支持可选 LaunchAgent 登录启动。
- Agent：复用本机 Codex、Claude Code、Pi、OpenCode CLI。真实推理已覆盖 macOS 上的 Codex、Pi、OpenCode，以及 Windows 上的 Claude Code。Claude Code 2.1.302 已通过跨 Job Object 会话续接和活动回合取消验收。

## 安装与使用

Windows 解压离线包后在 64 位 PowerShell 执行：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\alink-install-windows.ps1 -AutoStart -Start
```

从安装目录执行 `alink.ps1 owner-token` 获取本地管理凭据；`alink-uninstall-windows.ps1` 安全卸载并保留数据。

macOS 需要 Node.js 22.19 至 26 和 pnpm 11.25.0。解压对应包后执行：

```sh
node install-macos.mjs install
cd "$HOME/Library/Application Support/Alink/app"
node install-macos.mjs enable-autostart
node install-macos.mjs owner-token
```

卸载：`node install-macos.mjs uninstall`。默认安装到当前用户目录，数据位于 `~/.alink`；卸载不会删除数据。

浏览器打开 http://127.0.0.1:7687，使用本地 owner token 登录，授权需要的目录、操作权限、工具及 Agent，保存后安全重启。为远程 MCP 客户端创建独立、最小权限的 Token，默认 MCP 入口为 http://127.0.0.1:7686/mcp。不要公开管理端口或 owner token。

Shell 和 Agent 授权控制工具入口，命令以本地用户权限运行。仅向可信客户端授权。Windows 使用 Job Object。macOS 的正常前台回执覆盖 Shell 和原进程组，后代仍可能脱离该组。查询、输入和取消需同时提供 `session_id` 和 `execution_id`。取消、信号退出、残留进程或管道以及无法核验的结算会保留资源锁。`recover_tasks` 可在派发前回收，或凭同一设备的不同内核启动代次回收。已经派发且终止证据不足的命令在本次启动期间继续隔离。

运行 `node bin/alink.js check-update` 查询当前平台的新版。加上 `--prerelease` 可查询预发布版。

从单独解包的候选运行时，可加上 `--destination ABSOLUTE_PATH` 查询指定安装的更新。若该安装使用自定义数据目录，请将 `ALINK_HOME` 指向该目录。

## 从独立源码构建

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build:alink
```

仅在 Windows x64 或 macOS arm64 构建。Windows 离线打包还需要本机 Node.js 24.20.0 及已缓存的生产依赖，运行 `pnpm package:alink:windows`。

MIT 许可证，保留原始版权及第三方声明。参见 LICENSE、NOTICE、THIRD_PARTY_NOTICES.md 和 licenses/。
