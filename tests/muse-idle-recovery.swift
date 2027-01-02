// Local offscreen WKWebView with no account data or network navigation.
import AppKit
import WebKit
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let source = try String(contentsOfFile: "src-tauri/src/session_manager/muse_web_approval.js", encoding: .utf8).replacingOccurrences(of: "__MUSE_DEFAULT_KEYWORDS__", with: try String(contentsOfFile: "src/muse-approval-keywords.json", encoding: .utf8))
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
if #available(macOS 14.0, *) { config.preferences.inactiveSchedulingPolicy = .none }
let page = WKWebView(frame: NSRect(x: 4200, y: 0, width: 1280, height: 900), configuration: config)
let html = """
<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<div id="root"><aside><header>示例 空闲中</header><nav>
<button aria-pressed="false" aria-label="动态"></button>
<button aria-pressed="true" aria-label="批准"></button>
<button aria-pressed="false" aria-label="身份"></button></nav>
<div id="content"><h3>批准记录</h3><p>已允许 · 刚刚</p></div></aside><main></main></div>
"""
final class Fixture: NSObject, WKNavigationDelegate {
  var initial = true
  var requested = false
  var checked = false
  func finish() {
    if requested && checked { print("PASS offscreen WKWebView mounted-idle reload, root pointer wake, restored Approval and queued consent"); exit(0) }
  }
  func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if initial { initial = false; decisionHandler(.allow); return }
    decisionHandler(.cancel)
    guard action.navigationType == .reload, !requested else { print("FAIL unexpected navigation"); exit(1) }
    requested = true
    finish()
  }
  func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
    let js = """
    (() => {
      let now = Date.now(); Date.now = () => now;
      window.setTimeout = window.setInterval = () => 0;
      const install = (\(source));
      let moves=0, clicks=0, steps=[];
      document.getElementById('root').addEventListener('pointermove', () => moves++);
      for(const b of document.querySelectorAll('nav button')) b.onclick=()=>{
        steps.push(b.getAttribute('aria-label'));
        for(const t of document.querySelectorAll('nav button')) t.setAttribute('aria-pressed',String(t===b));
      };
      install({simple:true},1);
      const s=window.__museBoardReview;
      const tick=dt=>{now+=dt;s.pulse(true,false,false);return s.status;};
      if(tick(0)!=='waiting' || tick(8000)!=='waiting' || moves!==1) throw Error('root movement');
      document.querySelector('p').innerText='已允许 · 1分钟前';
      if(tick(52000)!=='idleCheck') throw Error('mounted history bypassed recovery');
      tick(4000);tick(4000);
      if(steps.join('/')!=='动态/批准' || tick(32000)!=='idleStalled') throw Error('remount or recovery grace');
      if(!s.recover(1,now+2000)) throw Error('missing guarded reload');
      // Cancelled reload remains local. Model its reconnection and Activity reset.
      document.querySelector('header').innerText='示例 空闲中';
      for(const t of document.querySelectorAll('nav button')) t.setAttribute('aria-pressed',String(t.getAttribute('aria-label')==='动态'));
      document.getElementById('root').addEventListener('pointermove',()=>{
        document.querySelector('header').innerText='示例 已连接';
        document.getElementById('content').innerHTML='<h3>需要审核</h3><section data-request-id="queued">允许助手访问网页来完成这项任务？<button>允许一次</button><button>拒绝</button></section><h3>批准记录</h3>';
        document.querySelector('section button').onclick=()=>clicks++;
      },{once:true});
      install({simple:true},2);
      const next=window.__museBoardReview;
      for(const dt of [4000,4000,8000,4000]) { now+=dt;next.pulse(true,false,false); }
      if(clicks!==1 || next.clicks!==1 || !next.connected || next.recover(2,now+2000)) throw Error('queued task or connected guard');
      return true;
    })()
    """
    view.evaluateJavaScript(js) { result, error in
      guard error == nil, result as? Bool == true else { print("FAIL", result as Any, error as Any); exit(1) }
      self.checked = true
      self.finish()
    }
  }
}
let fixture = Fixture()
page.navigationDelegate = fixture
page.loadHTMLString(html, baseURL: URL(string: "https://muse.ai/"))
DispatchQueue.main.asyncAfter(deadline: .now()+15) { print("FAIL timeout"); exit(1) }
app.run()
