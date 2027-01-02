// Nonpersistent local WKWebView, with every reload intercepted.
import AppKit
import WebKit
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let source = try String(contentsOfFile: "src-tauri/src/session_manager/muse_web_approval.js", encoding: .utf8).replacingOccurrences(of: "__MUSE_DEFAULT_KEYWORDS__", with: try String(contentsOfFile: "src/muse-approval-keywords.json", encoding: .utf8))
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let page = WKWebView(frame: NSRect(x: 4200, y: 0, width: 1200, height: 800), configuration: config)
let html = """
<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<div id="root"><aside><header>示例 正在连接…</header><nav>
<button aria-label="动态" aria-pressed="false"></button><button aria-label="批准" aria-pressed="true"></button>
<button aria-label="身份" aria-pressed="false"></button></nav>
<div aria-label="正在加载状态详情" aria-busy="true"></div></aside><main></main></div>
"""
final class Fixture: NSObject, WKNavigationDelegate {
  var loaded = false
  var reloads = 0
  func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if loaded { reloads += 1; decisionHandler(.cancel) } else { decisionHandler(.allow) }
  }
  func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
    loaded = true
    view.isHidden = true
    let js = """
    (() => {
      let now=1700000000000; Date.now=()=>now;
      window.setTimeout=window.setInterval=()=>0;
      let clicks=0,moves=0,wakes=0;
      document.addEventListener('click',()=>clicks++);
      document.addEventListener('pointermove',()=>moves++);
      window.addEventListener('focus',()=>wakes++);
      (\(source))({simple:true,demandActive:false},1);
      const s=window.__museBoardReview;
      for(let i=0;i<180;i++) {
        now+=4000;s.pulse(true,false,true,false,'',true,true,false,false,1);
        if(s.sleepSample().running || s.status!=='standbyLoaded') return 'false dormant task '+s.status;
      }
      if(clicks || moves || wakes) return 'unsolicited dormant action';
      s.pulse(false,false,true,false,'',true,true,true,true,1);
      now+=8000;s.pulse(false,false,true,false,'',true,true,true,true,1);
      now+=24000;s.pulse(false,false,true,false,'',true,true,true,true,1);
      if(s.status!=='stalled' || s.sleepSample().running || s.sleepSample().safe) return 'connection classification '+s.status;
      document.querySelector('main').innerHTML='<textarea>保留草稿</textarea>';
      if(s.recover(1,now+2000,true,true)) return 'draft protection failed';
      document.querySelector('main').innerHTML='';
      if(clicks || !s.recover(1,now+2000,true,true)) return 'guarded recovery failed';
      return 'PASS WKWebView connecting classification, passive dormancy, draft protection and click-free recovery';
    })()
    """
    view.evaluateJavaScript(js) { value,error in
      guard let result=value as? String, result.hasPrefix("PASS"), error == nil else { print("FAIL",value as Any,error as Any);exit(1) }
      DispatchQueue.main.asyncAfter(deadline:.now()+0.5) {
        guard self.reloads == 1 else { print("FAIL reload count",self.reloads);exit(1) }
        print(result);exit(0)
      }
    }
  }
}
let fixture=Fixture()
page.navigationDelegate=fixture
page.loadHTMLString(html,baseURL:URL(string:"https://muse.ai/"))
DispatchQueue.main.asyncAfter(deadline:.now()+25) { print("FAIL timeout");exit(1) }
app.run()
