// Local hidden WKWebView fixture. No accounts, real requests or network.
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
<button aria-pressed="true" aria-label="动态"></button><button aria-pressed="false" aria-label="批准"></button>
<button aria-pressed="false" aria-label="身份"></button></nav><h3>批准记录</h3></aside><main role="log"></main></div>
"""
final class Fixture: NSObject, WKNavigationDelegate {
  var loaded = false
  func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if loaded { print("FAIL unsolicited navigation"); exit(1) }
    decisionHandler(.allow)
  }
  func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
    loaded = true
    view.isHidden = true
    let js = """
    (() => {
      let now = Date.now(); Date.now = () => now;
      window.setTimeout = window.setInterval = () => 0;
      let moves=0, wakes=0, clicks=0;
      document.getElementById('root').addEventListener('pointermove', () => moves++);
      window.addEventListener('focus', () => wakes++);
      document.addEventListener('click', () => clicks++);
      (\(source))({simple:true,demandActive:false},1);
      const s = window.__museBoardReview;
      for (let i=0;i<180;i++) {
        now+=4000;
        s.pulse(true,false,false,false,'',true,true,false,false);
        if (s.status!=='standbyLoaded' || s.recover(1,now+2000)) return 'inactive failed';
      }
      const sample=s.sleepSample();
      if (!sample.safe || sample.running || sample.quietMs<180000) return 'hidden sample failed '+JSON.stringify(sample);
      if (moves || wakes || clicks) return 'unsolicited action';
      document.querySelector('main').innerHTML='<textarea>保留草稿</textarea>';
      if (s.sleepSample().safe) return 'draft protection failed';
      document.querySelector('main').innerHTML='';
      document.querySelector('[aria-label="动态"]').setAttribute('aria-pressed','false');
      document.querySelector('[aria-label="批准"]').setAttribute('aria-pressed','true');
      for (let i=0;i<32;i++) { now+=4000;s.pulse(true,false,false,false,'',true,true,true,true); }
      if (s.status!=='idleStalled') return 'idle reproduction failed '+s.status;
      const before=[moves,wakes,clicks].join('/');
      for (let i=0;i<180;i++) {
        now+=4000;s.pulse(true,false,false,false,'',true,true,true,false);
        if (s.displayStatus!=='retained') return 'retained state failed '+s.displayStatus;
      }
      if ([moves,wakes,clicks].join('/')!==before) return 'retained page produced actions';
      document.getElementById('root').innerHTML='<button id="opener" aria-controls="hidden-panel">状态</button><div id="hidden-panel" hidden><aside><header>示例 已连接</header><nav><button aria-label="动态" aria-pressed="false"></button><button aria-label="批准" aria-pressed="true"></button><button aria-label="身份" aria-pressed="false"></button></nav><h3>需要审核</h3><section data-request-id="new">为示例使用你已登录的浏览器？<button>使用浏览器</button><button>不使用</button></section><h3>批准记录</h3></aside></div>';
      document.getElementById('opener').onclick=()=>{document.getElementById('hidden-panel').hidden=false;};
      const previousClicks=clicks;
      for (let i=0;i<2;i++) { now+=4000;s.pulse(true,false,false,false,'',true,true,true,true,2,true); }
      if (clicks!==previousClicks+2 || s.clicks!==1) return 'hidden sidebar approval failed '+clicks+'/'+s.clicks+'/'+s.status;
      return 'PASS hidden WKWebView dormant observation, draft protection, recovery stop and background sidebar approval';
    })()
    """
    view.evaluateJavaScript(js) { value, error in
      guard let result=value as? String, result.hasPrefix("PASS") else { print("FAIL",value as Any,error as Any); exit(1) }
      print(result); exit(0)
    }
  }
}
let fixture = Fixture()
page.navigationDelegate=fixture
page.loadHTMLString(html, baseURL: URL(string:"https://muse.ai/"))
DispatchQueue.main.asyncAfter(deadline:.now()+25) { print("FAIL timeout"); exit(1) }
app.run()
