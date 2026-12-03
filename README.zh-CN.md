# Alink

[English](README.md)

Alink 是轻量的本地 MCP 工具与 Agent 执行平台，源于 TaskQuay 和 DevSpace。目前是开发测试候选版，不是正式稳定版本。

## 支持范围

- Windows x64：提供内置 Node.js 和生产依赖的离线安装候选包。
- macOS Apple Silicon：提供需要本机 Node.js 和 pnpm 的安装包，支持可选 LaunchAgent 登录启动。
- Agent：复用本机 Codex、Claude Code、Pi、OpenCode CLI。真实推理已覆盖 macOS 上的 Codex、Pi、OpenCode，以及 Windows 上的 Claude Code。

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

macOS Agent 锁记录对应执行和内核启动代次。Agent 中断且结果无法确认时，锁在本次启动期间继续保留。可在原授权 Agent 工作区用 `recover_tasks` 查看。同一设备的新启动代次可释放工作区，原任务仍需核对结果。

macOS 命令响应丢失时，可用原客户端、目录和 `request_key` 调用 `terminal_sessions` 的 `status`。返回的 `recovery` 字段会标明关联工作区锁是否仍在运行中或已隔离。

macOS Agent 守护进程使用系统独占租约。守护进程崩溃后，Alink 可以重新启动 MCP 监听并提供恢复查询，尚未核实的任务继续持有工作区锁。

重启时，Alink 会取消队列和执行账本能证明从未派发的 Agent 请求，并保留取消回执和未发起推理的记录。

macOS 已通过 OpenCode 1.19.5 和 Pi 1.5.0 的真实云端推理、会话续接及活动回合取消验收。OpenCode 会在派发前检查供应商是否连接以及模型是否列在 OpenCode 的模型目录中。使用自定义供应商时，如果网关已列出模型而 OpenCode 目录未收录，请在 OpenCode 配置中添加该模型，再选择对应的 `provider/model`。

Windows x64 上的 Claude Code 2.1.302 已使用现有云端供应商配置通过真实推理、跨 Job Object 会话续接和活动回合取消验收。

运行 `node bin/alink.js check-update` 查询当前平台的新版。加上 `--prerelease` 可查询预发布版。

从单独解包的候选运行时，可加上 `--destination ABSOLUTE_PATH` 查询指定安装的更新。若该安装使用自定义数据目录，请将 `ALINK_HOME` 指向该目录。

安装可用更新时，将带 `--destination` 的查询结果保存为 JSON 并核对所选版本。关停当前 Alink，再从单独解包的副本运行：

```sh
node bin/alink.js apply-update --destination "原安装的绝对路径" --confirm confirmed-update.json
```

更新预发布版时，查询和安装都可带上 `--prerelease`。在 Windows 完整离线包的解包目录中，使用 `.\runtime\node.exe .\app\bin\alink.js` 作为命令前缀。Alink 会复核所选发行资产，在解包前验证下载内容的 SHA-256，并在空闲时切换安装。结果会报告保留的上一版安装和用于迁移回退的 SQLite 备份。

关停 Alink 后，在当前安装目录运行 `node bin/alink.js prepare-update --build-info PATH`，传入所选候选包的 `build-info.json`。命令会检查迁移计划、在专用数据目录保存 SQLite 备份，并提示回退到当前程序是否需要恢复该备份。

如果 Alink 提示安装切换被中断，请另行解包一份可信的 Alink 并准备生产依赖。使用自定义数据目录时，将 `ALINK_HOME` 指向该目录。在这份单独解包的副本中运行 `node bin/alink.js recover-installation --destination "原安装的绝对路径"`。在 Windows 完整离线包的解包目录中，将 `node bin/alink.js` 换成 `.\runtime\node.exe .\app\bin\alink.js`。恢复命令会核对切换记录。如果该次更新涉及数据库迁移，恢复时会先还原这次更新的 SQLite 备份，再恢复上一版应用目录。该命令适用于仍处于待结算状态、尚未开始接收新任务的更新。

## 从独立源码构建

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build:alink
```

仅在 Windows x64 或 macOS arm64 构建。Windows 离线打包还需要本机 Node.js 24.20.0 及已缓存的生产依赖，运行 `pnpm package:alink:windows`。

从 Alink 源码归档解包后构建时，请先将 `ALINK_BUILD_SOURCE_ARCHIVE` 设为原始 `.tar.gz` 的绝对路径。构建会把归档记录的提交写入 `build-info.json`。

MIT 许可证，保留原始版权及第三方声明。参见 LICENSE、NOTICE、THIRD_PARTY_NOTICES.md 和 licenses/。

## 持续集成

GitHub Actions 工作流位于 `.github/workflows/alink-ci.yml`，使用只读仓库权限，在推送、拉取请求或手动触发时验证 Windows x64 和 macOS ARM64。

手动候选构建需填写 `package.json` 的版本。模板将实际解包的候选与工作流提交核对，按包内冻结锁文件安装生产依赖，再验证解包后的运行时。两平台均单独运行管理页面的浏览器测试。本地复验时，将 `ALINK_TEST_CHROMIUM` 指向本机 Chromium 可执行文件，运行 `node --import tsx --test src/alink-admin-browser.test.ts`。
