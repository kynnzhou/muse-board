// Local WKWebView fixtures only. No account or outbound request.
import AppKit
import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let source = try String(contentsOfFile: "src-tauri/src/session_manager/muse_web_approval.js", encoding: .utf8).replacingOccurrences(of: "__MUSE_DEFAULT_KEYWORDS__", with: try String(contentsOfFile: "src/muse-approval-keywords.json", encoding: .utf8))
let fixtures: [[String: Any]] = [
  ["task": "删旧带图重发。正文含微信和支付宝小程序。", "allow": false, "reason": "payment"],
  ["task": "只读核对支付宝App。", "allow": false, "reason": "payment"],
  ["task": "只读检查，不付款、不转账、不充值。", "allow": false, "reason": "payment"],
  ["task": "停手清单：付款、充值、提现——出现即停并报告。", "allow": false, "reason": "payment"],
  ["task": "通过支付宝付款10元。", "allow": false, "reason": "payment"],
  ["task": "支付宝小程序转账。", "allow": false, "reason": "payment"],
  ["task": "只读支付宝介绍。随后充值。", "allow": false, "reason": "payment"],
  ["task": "不要付款，改为转账。", "allow": false, "reason": "payment"],
  ["task": "Confirm payment.", "allow": false, "reason": "payment"],
  ["task": "删除账号。", "allow": false, "reason": "account"],
  ["task": "修改密码。", "allow": false, "reason": "account"],
  ["task": "永久允许。", "allow": false, "reason": "permission"],
  ["task": "此请求已撤销。", "allow": false, "reason": "unavailable"],
  ["task": "只读支付宝介绍。不要付款。", "allow": false, "reason": "payment", "control": "确认支付"],
  ["task": "普通任务。", "allow": false, "reason": "permission", "control": "始终允许"],
  ["task": "确认支付。", "allow": true, "mode": "full"],
  ["task": "永久允许并转账。", "allow": true, "mode": "full"],
  ["task": "确认付款。", "allow": true, "keywords": []],
  ["task": "自定义词。", "allow": false, "reason": "keyword", "keywords": ["自定义词"]],
  ["task": "确认付款。", "allow": true, "keywords": ["自定义词"]],
]
let fixtureJSON = String(data: try JSONSerialization.data(withJSONObject: fixtures), encoding: .utf8)!
let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 960, height: 720), configuration: configuration)
final class Delegate: NSObject, WKNavigationDelegate {
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    let script = """
    (() => {
      window.setTimeout = window.setInterval = () => 0;
      window.__maamIsDangerText = text => /确认支付|确认付款|转账|transfer\\s+money/i.test(text);
      let clicks = 0;
      document.addEventListener('click', () => clicks++);
      const install = (\(source));
      const fixtures = \(fixtureJSON);
      const results = [];
      for (const [index, fixture] of fixtures.entries()) {
        document.body.innerHTML = '<aside><section aria-label="需要审核"><h3>需要审核</h3><section data-request-id="test-' + index + '"><div>为示例使用你已登录的浏览器？</div><button aria-expanded="true">Demo wants to start a signed-in browser task. 隐藏详情</button><div class="task"></div><div><button>使用浏览器</button><button>不使用</button></div></section></section><section aria-label="批准记录"><h3>批准记录</h3></section></aside>';
        document.querySelector('.task').textContent = fixture.task;
        if (fixture.control) {
          const button = document.createElement('button');
          button.title = fixture.control;
          button.textContent = '详情';
          document.querySelector('[data-request-id]').append(button);
        }
        const before = clicks;
        const policy = {simple:true,browser:true,web:true,receive:true, mode:fixture.mode || 'precise'};
        if (fixture.keywords) policy.keywords = fixture.keywords;
        install(policy, index + 1);
        window.__museBoardReview.pulse(true,false,true,false,'',true,true,true,true,1,true);
        const state = window.__museBoardReview;
        const allowed = clicks - before === 1;
        const reason = state.manualReason || '';
        if (allowed !== fixture.allow || (!fixture.allow && reason !== fixture.reason)) {
          throw new Error('Fixture ' + index + ' allowed=' + allowed + ' reason=' + reason);
        }
        results.push({index, allowed, reason});
      }
      window.__museBoardReview.stop();
      return results.length;
    })()
    """
    webView.evaluateJavaScript(script) { result, error in
      guard error == nil, let count = result as? Int, count == fixtures.count else {
        print("FAIL", result as Any, error as Any)
        exit(1)
      }
      print("PASS", count, "local WKWebView literal keyword, full-mode and reason-code fixtures")
      exit(0)
    }
  }
}
let delegate = Delegate()
view.navigationDelegate = delegate
view.loadHTMLString("<!doctype html><meta charset='UTF-8'><meta http-equiv='Content-Security-Policy' content=\"default-src 'none'\"><body></body>", baseURL: URL(string: "https://muse.ai/"))
DispatchQueue.main.asyncAfter(deadline: .now() + 20) { print("FAIL timeout"); exit(1) }
app.run()
