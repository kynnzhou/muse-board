// Local HTML only. Run with swift tests/muse-web-open.swift on macOS.
import AppKit
import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let script = try String(contentsOfFile: "src-tauri/src/session_manager/muse_web_approval.js", encoding: .utf8).replacingOccurrences(of: "__MUSE_DEFAULT_KEYWORDS__", with: try String(contentsOfFile: "src/muse-approval-keywords.json", encoding: .utf8))
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let page = WKWebView(frame: NSRect(x: 0, y: 0, width: 960, height: 720), configuration: config)
let title = "允许003⁨使用 Browser 打开这个网站⁩？"
let task = "只读核查文章标题与声明，不登录、不评论。"
let stopTask = "只读核查文章标题与声明，不登录、不评论。停手清单：遇到扫码登录、实名认证、提现、付款、验证码、违规通知，立即停在该步，截图/抄原文报告，不要继续操作该平台，其他平台可继续只读。"
func card(_ text: String, collapsed: Bool = false, menu: String = "更多允许选项", heading: String = title) -> String {
  return """
  <section aria-label="浏览器的批准请求"><div><div>\(heading)</div>
  <button id="details" aria-expanded="\(!collapsed)">\(text) \(collapsed ? "查看详情" : "隐藏详情")</button>
  <div><button id="allow">允许</button><button aria-haspopup="menu" aria-label="\(menu)"><span>\(menu)</span></button><button id="deny">拒绝</button></div></div></section>
  """
}
struct Fixture {
  let html: String
  let policy: String
  let clicks: [String]
}
var fixtures = [Fixture]()
for policy in ["{web:true}", "{simple:true}", "{simple:true,browser:true,web:true,receive:true}"] {
  for collapsed in [false, true] {
    fixtures.append(Fixture(html: card(task, collapsed: collapsed), policy: policy,
      clicks: collapsed ? ["details", "allow"] : ["allow"]))
  }
  fixtures.append(Fixture(html: card(stopTask), policy: policy, clicks: []))
  let fullPolicy = String(policy.dropLast()) + ",mode:'full'}"
  fixtures.append(Fixture(html: card(stopTask), policy: fullPolicy, clicks: ["allow"]))
  for html in [card("确认支付"), card("转账后核查"), card(task, menu: "始终允许"),
    card(task, menu: "额外授权"), card(task, heading: title + title),
    card(task, heading: "允许003使用 Browser 提交订单？"), "<div hidden>" + card(task) + "</div>",
    "<section aria-label='批准记录'>" + card(task) + "</section>"] {
    fixtures.append(Fixture(html: html, policy: policy, clicks: []))
  }
}
fixtures.append(Fixture(html: card(task), policy: "{browser:true}", clicks: []))
final class Delegate: NSObject, WKNavigationDelegate {
  var index = 0
  func next() {
    if index == fixtures.count {
      print("PASS local WKWebView website cards, stop conditions, menus, danger and policy guards", index)
      exit(0)
    }
    page.loadHTMLString("""
    <!doctype html><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'">
    <aside><section aria-label="需要审核"><h3>需要审核</h3>\(fixtures[index].html)</section><h3>批准记录</h3></aside>
    """, baseURL: URL(string: "https://muse.ai/"))
  }
  func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
    let fixture = fixtures[index]
    view.evaluateJavaScript("""
    window.now = 1700000000000;
    Date.now = () => window.now;
    window.setTimeout = window.setInterval = () => 0;
    window.clicked = [];
    window.__maamIsDangerText = text => /确认支付|确认付款|转账/.test(text);
    document.addEventListener('click', e => {
      window.clicked.push(e.target.id || e.target.getAttribute('aria-label'));
      if (e.target.matches('[aria-expanded="false"]')) {
        e.target.setAttribute('aria-expanded', 'true');
        e.target.textContent = e.target.textContent.replace('查看详情', '隐藏详情');
      }
    }, true);
    (\(script))(\(fixture.policy),1);
    for (let i = 0; i < 4; i++) {
      window.now += 4000;
      window.__museBoardReview.pulse(true,false,true,false,'',true,true,true,true,1,true);
    }
    window.clicked;
    """) { value, error in
      guard error == nil, let result = value as? [String], result == fixture.clicks else {
        print("FAIL fixture", self.index, value ?? "nil", error as Any)
        exit(1)
      }
      self.index += 1
      self.next()
    }
  }
}
let delegate = Delegate()
page.navigationDelegate = delegate
delegate.next()
DispatchQueue.main.asyncAfter(deadline: .now() + 30) { print("FAIL timeout"); exit(1) }
app.run()
