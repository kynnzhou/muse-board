// Run with swift tests/muse-approval.swift from the project root on macOS.
import AppKit
import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let script = try String(contentsOfFile: "src-tauri/src/session_manager/muse_web_approval.js", encoding: .utf8).replacingOccurrences(of: "__MUSE_DEFAULT_KEYWORDS__", with: try String(contentsOfFile: "src/muse-approval-keywords.json", encoding: .utf8))
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let page = WKWebView(frame: NSRect(x: 0, y: 0, width: 960, height: 720), configuration: config)
let html = """
<!doctype html><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<aside><section aria-label="需要审核"><h3>需要审核</h3>
<div data-request-id="protected"><div>为示例使用你已登录的浏览器？</div><div>确认支付</div>
<div><button>使用浏览器</button><button>不使用</button></div></div>
<div id="first" aria-label="你已登录的浏览器的批准请求">
<div>为&#x2068;示例&#x2069;使用你已登录的浏览器？</div>
<button aria-expanded="true">Demo wants to start a signed-in browser task. 此任务来自 Muse 后台工作。隐藏详情</button>
<dl><dt>联系信息</dt><dd>示例</dd></dl><div>任务</div><div>只读核公众号发表记录：是否已发表/审核中，永久链接，首评，阅读/分享/在看，警告原文，防重复不重发。停手清单：出现扫码登录、验证码、实名、提现、付款、改资料、登录过期、违规通知、账号名不符、陌生后台页面，立即停手并原样报告卡点与页面原文，不要反复重试，不要声称已登录。Starting URL: https://mp.weixin.qq.com</div>
<div><button>使用浏览器</button><button>不使用</button></div></div>
<button id="second" aria-expanded="false">为&#x2068;示例&#x2069;使用你已登录的浏览器？ Demo wants to open a signed-in browser task in your logged-in browser. 此任务来自旁聊。</button>
</section>
<div><div>允许助手使用 Browser 上传这个文件？</div><div><button>允许</button><button>拒绝</button></div></div>
<h3>批准记录</h3><div>为周可使用你已登录的浏览器？<button>使用浏览器</button><button>不使用</button></div>
</aside>
"""
final class Delegate: NSObject, WKNavigationDelegate {
  func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
    let js = """
    window.approved = [];
    window.__maamIsDangerText = text => /确认支付|确认付款|转账/.test(text);
    document.addEventListener('click', e => window.approved.push(e.target.id || e.target.textContent), true);
    const second = document.getElementById('second');
    second.onclick = () => {
      const card = document.getElementById('first').cloneNode(true);
      card.id = 'expanded';
      second.replaceWith(card);
    };
    (\(script))({simple:true,browser:true,web:true,receive:true,mode:"full"},1);
    location.origin;
    """
    view.evaluateJavaScript(js) { value, error in
      guard error == nil else { print(error!); exit(1) }
      print("Local HTML origin", value ?? "nil")
      DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) {
        view.evaluateJavaScript("window.approved") { clicks, error in
          guard let result = clicks as? [String], result == ["使用浏览器", "使用浏览器", "second", "使用浏览器"] else {
            print("FAIL", clicks ?? "nil", error as Any); exit(1)
          }
          print("PASS local WKWebView full mode, disclosure, history exclusion and deduplication", result); exit(0)
        }
      }
    }
  }
}
let delegate = Delegate()
page.navigationDelegate = delegate
// The base URL gives locally generated markup its expected origin. No navigation to Muse.
page.loadHTMLString(html, baseURL: URL(string: "https://muse.ai/"))
DispatchQueue.main.asyncAfter(deadline: .now() + 12) { print("FAIL timeout"); exit(1) }
app.run()
