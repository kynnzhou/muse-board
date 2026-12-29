import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Copy, Globe, Power } from "lucide-react";
import { getLanguage } from "../i18n";
import { Button } from "./Button";
import "./agent-access.css";
import "./agent-remote.css";

const modes = {
  lan: ["局域网", "LAN"],
  domain: ["自有域名", "Custom domain"],
  quick: ["临时隧道", "Quick tunnel"],
  named: ["具名隧道", "Named tunnel"],
};
type Mode = keyof typeof modes;
type Status = {
  enabled: boolean;
  mode: Mode | null;
  origin: string | null;
  port: number | null;
  issue: string | null;
};
const messages: Record<string, [string, string]> = {
  remote_disabled: ["请先在设置中启用本地 MCP，并确认它正在运行。", "Enable local MCP in Settings and check that it is running."],
  remote_origin: ["请输入 HTTPS 域名，局域网也可用私有 IPv4。请去掉路径、账号和参数。", "Use an HTTPS hostname or a private IPv4 address for LAN. Remove paths, credentials and parameters."],
  remote_named: ["请检查隧道 UUID、目录绝对路径和域名。具名隧道使用 HTTPS 默认端口。", "Check the tunnel UUID, absolute directory path and hostname. Named tunnels use the default HTTPS port."],
  remote_port: ["请为工作台单独选择 1024 到 65535 之间的空闲端口。", "Choose an unused workspace port from 1024 to 65535."],
  remote_connector: ["无法启动 cloudflared。请自行安装并加入 PATH，再重启应用。", "Could not start cloudflared. Install it, add it to PATH and restart the app."],
  remote_tunnel: ["隧道已退出或连接超时，监听已关闭。请检查网络和隧道配置。", "The tunnel exited or timed out. The listener closed. Check the network and tunnel settings."],
  remote_listener: ["工作台监听已停止，请检查端口后重试。", "The workspace listener stopped. Check the port and try again."],
  remote_busy: ["请先关闭当前接入。", "Stop the current session first."],
  remote_unsupported: ["仅桌面端支持远程接入。", "Remote access requires the desktop app."],
  remote_invalid: ["请检查接入设置。", "Check the remote access settings."],
  remote_confirm: ["请先确认接入范围。", "Confirm who can reach this workspace first."],
  unavailable: ["暂时无法读取接入状态，正在重试。", "Cannot read the session status. Retrying…"],
  failed: ["操作失败，请重新检查接入状态。", "Request failed. Check the remote access status again."],
};

export function AgentRemote() {
  const lang = getLanguage() === "en" ? 1 : 0;
  const tr = (zh: string, en: string) => (lang ? en : zh);
  const [status, setStatus] = useState<Status>();
  const [mode, select] = useState<Mode>("lan");
  const [origin, setOrigin] = useState("");
  const [port, setPort] = useState("18762");
  const [tunnel, setTunnel] = useState("");
  const [directory, setDirectory] = useState("");
  const [confirmed, confirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [copy, setCopy] = useState<"ok" | "manual">();
  const request = useRef(0);
  const proxy = mode === "lan" || mode === "domain";
  const active = status?.mode;
  const issue = error || (status && !status.enabled ? "remote_disabled" : status?.issue);

  useEffect(() => {
    if (busy) return;
    // A slow status response must not overwrite a later start or stop.
    const id = ++request.current;
    let timer: number;
    async function refresh() {
      try {
        const data = await invoke<Status>("board_workspace", { action: "remote_status", args: {} });
        if (request.current !== id) return;
        setStatus(data);
        fail((old) => old === "unavailable" || (data.mode && old === "remote_busy") ||
          (data.enabled && old === "remote_disabled") ? "" : old);
      } catch (err) {
        if (request.current === id) fail(err === "remote_unsupported" ? err : "unavailable");
      } finally {
        if (request.current === id) timer = window.setTimeout(refresh, 2500);
      }
    }
    void refresh();
    return () => {
      request.current++;
      window.clearTimeout(timer);
    };
  }, [busy]);

  async function change(start: boolean) {
    if (busy || (start && (!confirmed || !status?.enabled))) return;
    request.current++;
    setBusy(true);
    setCopy(undefined);
    fail("");
    const config = proxy ? { origin: origin.trim(), port: Number(port) }
      : mode === "named" ? { origin: origin.trim(), tunnel: tunnel.trim().toLowerCase(), directory: directory.trim() } : {};
    try {
      setStatus(await invoke<Status>("board_workspace", {
        action: start ? "remote_start" : "remote_stop",
        args: start ? { mode, confirmed, ...config } : {},
      }));
      confirm(false);
    } catch (err) {
      const code = String(err);
      fail(Object.hasOwn(messages, code) ? code : "failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="aa-guide aa-remote" aria-label={tr("远程接入", "Remote access")}>
      <div className="aa-row">
        <Globe />
        <b>{tr("远程接入", "Remote access")}</b>
        <small role="status">
          {!status ? tr("检查中…", "Checking…") : !active ? tr("已关闭", "Off") :
            modes[active][lang] + " · " + (!status.origin ? tr("连接中…", "Connecting…") :
              active === "lan" || active === "domain" ? tr("本机监听中", "Listening locally") : tr("隧道已连接", "Tunnel connected"))}
        </small>
        {active && (
          <Button disabled={busy} onClick={() => change(false)}>
            <Power />{tr("关闭接入", "Stop access")}
          </Button>
        )}
      </div>
      {issue && <small role="alert">{(messages[issue] ?? messages.failed)[lang]}</small>}
      {active ? (
        <>
          {status.origin && (
            <div className="aa-row">
              <code>{status.origin}</code>
              <Button onClick={async () => {
                try {
                  await navigator.clipboard.writeText(status.origin!);
                  setCopy("ok");
                } catch { setCopy("manual"); }
              }}>
                <Copy />{tr("复制入口", "Copy origin")}
              </Button>
              {copy && <small role="status">{copy === "ok" ? tr("已复制", "Copied") : tr("请选择地址手动复制", "Select the address to copy it manually")}</small>}
            </div>
          )}
          {(active === "lan" || active === "domain") && (
            <small>{tr("将同机 HTTPS 代理指向 ", "Point the HTTPS proxy on this computer to ")}
              <code>http://127.0.0.1:{status.port}</code>
              {tr("，保留原始 Host。请自行验证外部连通性，关闭后移除代理规则。", ". Preserve the original Host. Verify connectivity separately and remove the rule after stopping.")}
            </small>
          )}
          <small>{tr("仅开放工作台 API 和 OAuth。离开此页后仍运行，退出应用或停用本地 MCP 时关闭。", "Only workspace APIs and OAuth are exposed. Access stays on when you leave this page and stops when you quit or disable local MCP.")}</small>
        </>
      ) : status?.enabled && (
        <details>
          <summary>{tr("配置远程接入", "Configure remote access")}</summary>
          <fieldset disabled={busy} onChange={() => { confirm(false); fail(""); }}>
            <label>{tr("接入方式", "Access method")}
              <select value={mode} onChange={(e) => { select(e.target.value as Mode); setOrigin(""); }}>
                {Object.entries(modes).map(([key, label]) => <option key={key} value={key}>{label[lang]}</option>)}
              </select>
            </label>
            {mode !== "quick" && (
              <label>{tr("客户端使用的 HTTPS 地址", "HTTPS origin for clients")}
                <input autoComplete="off" placeholder={mode === "lan" ? "https://board.home.arpa" : "https://board.example.com"}
                  value={origin} onChange={(e) => setOrigin(e.target.value)} />
              </label>
            )}
            {proxy ? (
              <>
                <label>{tr("工作台独立端口", "Dedicated workspace port")}
                  <input type="number" min={1024} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
                </label>
                <small>{tr("同机 HTTPS 代理须保留 Host，只转发到 ", "Preserve Host in your local HTTPS proxy and forward only to ")}
                  <code>http://127.0.0.1:{port}</code>
                  {tr("。禁止转发桌面 MCP 端口。", ". Never forward the desktop MCP port.")}
                  {mode === "lan" && tr(" 将代理和防火墙限制在可信局域网。", " Restrict the proxy and firewall to your trusted LAN.")}
                </small>
              </>
            ) : (
              <>
                {mode === "named" && (
                  <>
                    <label>{tr("本地管理的隧道 UUID", "Locally managed tunnel UUID")}
                      <input autoComplete="off" value={tunnel} onChange={(e) => setTunnel(e.target.value)} />
                    </label>
                    <label>{tr("存放 <UUID>.json 的目录绝对路径", "Absolute path to the directory containing <UUID>.json")}
                      <input autoComplete="off" value={directory} onChange={(e) => setDirectory(e.target.value)} />
                    </label>
                    <small>{tr("请预先配置域名路由。只有 cloudflared 读取专用凭据文件，请勿粘贴密钥。", "Set up DNS routing first. Only cloudflared reads the dedicated credentials file. Never paste keys here.")}</small>
                  </>
                )}
                <small>{tr("需自行安装 cloudflared 并加入 PATH。流量经 Cloudflare 转发。", "Install cloudflared on PATH. Cloudflare handles the traffic.")}
                  {mode === "quick" && tr(" 临时网址每次启动都会变化。", " The temporary URL changes on each start.")}
                </small>
              </>
            )}
          </fieldset>
          <div className="aa-row">
            <label>
              <input type="checkbox" checked={confirmed} disabled={busy} onChange={(e) => confirm(e.target.checked)} />
              {mode === "lan" ? tr("允许可信局域网访问工作台", "Allow access from the trusted LAN") :
                tr("我了解工作台入口将对公网开放", "I understand the workspace endpoint will be public")}
            </label>
            <Button variant="primary" disabled={!confirmed || busy || (mode !== "quick" && !origin.trim()) ||
              (proxy && !port) || (mode === "named" && (!directory.trim() || !tunnel.trim()))} onClick={() => change(true)}>
              {tr("开启本次接入", "Start session")}
            </Button>
          </div>
        </details>
      )}
    </section>
  );
}
