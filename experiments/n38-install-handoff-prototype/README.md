# Alink N38 首次设置走查（仅本机演示）

这是独立验收页，不是已接入安装器或生产服务的 WebUI。买隧道、设备绑定、隧道状态和此页的 MCP 探测都使用模拟数据，不创建公网域名、隧道或订单。现有 Alink 安装不会被修改。

## 将三个验收点串起来

1. **真实安装和启动。** N37 `0af1ed8` 的 Windows 和 Mac 打包与安装冒烟记录见 [CI #47097843315](https://github.com/FJ-double/Alink/actions/runs/47097843315)。Windows 已执行安装程序和启动检查；N37 这次 Mac 检查是包内测试，不等同于实际点开 Finder。应以整合版本的实际安装器成功启动同一向导作为交付门槛。
2. **购买隧道的首次设置（本目录模拟）。** 运行以下命令并打开它打印的本机链接。默认选中「使用购买的隧道」。输入 `ALINK-DEMO-7K2Q`，确认立即只显示「设备已绑定」。确认只读「工作资料」，模拟隧道上线，然后模拟 MCP 检查。在线但未验证，以及检查失败时，都不提供地址。只有显式测试通过才展示使用保留 `.invalid` 域名的不可访问示例地址，不可把它复制给客户端。撤销授权或隧道掉线会立即隐藏地址，并恢复「未验证」。
3. **真实操作（另一个隔离验收点）。** 在代码树中运行 `node --test experiments/n37-broker-loopback/transport.test.mjs`，独立核对真正的本机 MCP SDK 读取、目录范围外拒绝和撤销后拒绝。该测试的真实地址只走环回，与上面模拟售卖状态及 `.invalid` 文字无关。

```sh
node experiments/n38-install-handoff-prototype/serve.mjs 0
```

「我自己配置」明确为另一条路：这里只接受演示主机名 `my-link.invalid` 和演示凭据 `DEMO-OWN-TUNNEL`。真实凭据不应填入。此页没有任何提交接口、外联、持久存储或真实文件选择器，管理服务只绑定 `127.0.0.1`，拒绝其他 Host，CSP 禁止网络请求和表单提交。

可选浏览器检查：安装 Python Playwright 并设置 `N38_CHROMIUM` 到本机 Chromium 可执行文件，执行 `python experiments/n38-install-handoff-prototype/browser_test.py`。将 `N38_SCREENSHOTS` 指向已存在的可写目录可输出演示截图。测试不会访问保留地址或任何外部网页。
