# 工作台远程接入 / Workspace remote access

默认关闭。每次只开一个入口，需本地 MCP 正在运行并由用户明确确认。离开页面或最小化到托盘不会停止接入。点击「关闭接入」、停用本地 MCP 或退出应用可结束会话。重新启动后不会自动开放。关闭入口不会撤销客户端授权，请在连接管理中另行撤销。

Off by default. Start local MCP, then confirm one session at a time. Leaving the page or minimizing to the tray keeps it running. Use **Stop access**, disable local MCP or quit the app to end the session. It will stay off on restart. Revoke existing client grants separately in connection management.

## 接入方式 / Access methods

- **局域网 / LAN** — 仅让可信网段访问同机 HTTPS 代理。客户端需信任证书。可用带点的主机名或私有 IPv4。Restrict the same-machine HTTPS proxy and firewall to trusted subnets. Use a DNS name or private IPv4 address with a certificate trusted by clients.
- **自有域名 / Custom domain** — 将 DNS 指向自己的 HTTPS 代理，填写如 `https://board.example.com` 的地址，不含路径。Point DNS to your HTTPS proxy. Enter the HTTPS origin without a path. For non-default HTTPS ports include the port in the origin and Host header.
- **临时隧道 / Quick tunnel** — 使用临时的公开地址，每次启动都会变化。Each start obtains a new public trycloudflare.com address.
- **具名隧道 / Named tunnel** — 使用本地管理的专用 Cloudflare 隧道。先配置 DNS 路由，再输入 HTTPS 域名、隧道 UUID 和存放 `<UUID>.json` 的本机目录绝对路径。Use a dedicated locally managed Cloudflare tunnel with DNS routing already configured. Supply the HTTPS hostname, tunnel UUID and absolute local directory containing `<UUID>.json`. Use the default HTTPS port. Only cloudflared reads that file. Do not paste tokens or file contents.

两种隧道都需要用户自行将可信的 cloudflared 加入 PATH。流量经过 Cloudflare。工作台生成独立的临时配置，禁用自动更新，不读取现有隧道配置。45 秒内未收到连接注册信息或子进程退出时关闭监听。仅清理本次启动的进程。

Both tunnels require a trusted cloudflared installation on PATH. Traffic passes through Cloudflare. Board uses a separate temporary configuration, disables automatic updates and ignores existing tunnel settings. Failure to detect registration within 45 seconds or exit of the owned child closes the listener. Other connectors are left alone.

## 反向代理 / Reverse proxy

局域网与自有域名使用独立端口。以下为同机 Caddy 示例，需自行配置 DNS、证书和防火墙。保留原始 Host，禁止指向桌面 MCP 端口。关停时移除代理规则，避免将来转发到复用该端口的其他程序。

For LAN and custom domains reserve a dedicated port. This example assumes Caddy on the same computer. Configure DNS, TLS and firewall rules separately. Preserve the original Host. Never forward to desktop MCP. Remove the rule when stopping to prevent forwarding to a future user of the port.

```caddyfile
board.example.com {
    reverse_proxy 127.0.0.1:18762
}
```

监听或隧道注册成功不代表外部可达。HTTP MCP 客户端使用公开地址加 `/mcp`，只用工作台授权。不要将密钥放在 URL 中。

Listener or connector status does not verify external reachability. For HTTP MCP append `/mcp` to the public origin. Use workspace authorization only. Keep keys out of URLs.

## 集成与验收 / Integration and checks

- 管理页 / Manager UI — `<AgentRemote />`. Manager-only `board_workspace` actions are `remote_status`, `remote_start` and `remote_stop`. Start requires `confirmed: true` and one mode. Status exposes only `enabled` (local MCP readiness), `mode`, `origin`, `port` and `issue`. A null mode means off. A mode without an origin means connecting.
- 生命周期 / Lifecycle — 在应用退出或停止本地 MCP 时调用同步、可重复的 `crate::agent_remote::stop()`。Call this synchronous, idempotent hook on quit and when stopping local MCP. Each session has its own loopback socket and export links. The bridge validates Host before workspace or OAuth dispatch.
- 离线 / Offline — Rust tests live under `agent_remote::desktop::tests`. Run `node --test tests/agent-remote.test.mjs` with `CHROME_PATH` set to a Chromium browser. The component test uses mocked IPC and an offline page.
- 待人工联调 / Live checks pending — 仅在获准的隔离环境中验证四种入口的 TLS、Host、授权、撤销、断开和退出清理。In an authorized isolated environment check TLS, wrong-Host rejection, workspace authorization and revocation, desktop service isolation, connector exit, and cleanup on stop and quit for each mode.
