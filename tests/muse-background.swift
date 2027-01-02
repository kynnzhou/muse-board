// Five isolated, local WKWebViews. No login, no remote navigation or system clicks.
import AppKit
import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let watcher = try String(contentsOfFile: "src-tauri/src/session_manager/muse_web_approval.js", encoding: .utf8).replacingOccurrences(of: "__MUSE_DEFAULT_KEYWORDS__", with: try String(contentsOfFile: "src/muse-approval-keywords.json", encoding: .utf8))
let stage = NSView(frame: NSRect(x: 0, y: 0, width: 1280, height: 900))
let pending = """
<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<main><textarea>主力号草稿</textarea></main><div id="notice"></div>
"""
let names = ["", "允许", "允许一次", "使用浏览器", "接受"]
let titles = ["", "允许助手使用 Browser 上传这个文件？", "允许助手访问网页来完成这项任务？", "为周可使用你已登录的浏览器？", "接受来自周可的 2 个文件？"]
var views: [WKWebView] = []
var ready = 0
var complete = 0
func runRequests() {
  for (idx, view) in views.enumerated() {
    let js = """
    const box = document.getElementById('notice');
    box.innerHTML = '<header>已休眠</header><div><button aria-pressed="true" aria-label="动态"></button><button aria-pressed="false" aria-label="批准"></button><button aria-pressed="false" aria-label="身份"></button></div>';
    window.addEventListener('focus', () => box.querySelector('header').innerText = '空闲中', {once:true});
    box.querySelector('[aria-label="批准"]').onclick = e => {
      if (box.querySelector('header').innerText !== '空闲中') throw Error('not awake');
      box.querySelector('button').setAttribute('aria-pressed','false');
      e.currentTarget.setAttribute('aria-pressed','true');
      document.body.insertAdjacentHTML('beforeend', '<aside><h3>需要审核</h3><button aria-expanded="false">展开详情</button><h3>批准记录</h3><button>允许</button></aside>');
      const inner = document.querySelector('aside button');
      inner.onclick = () => {
        inner.outerHTML = '<article data-approval-id="one">\(titles[idx])<button>\(names[idx])</button><button>拒绝</button></article>';
        const first = document.querySelector('article button');
        first.onclick = () => first.closest('article').outerHTML = '<article data-approval-id="two">其他权限<button>允许</button><button>允许一次</button><button>拒绝</button></article>';
      };
    };
    true;
    """
    view.evaluateJavaScript(js) { _, error in if let error { print(error); exit(1) } }
  }
  for tick in 1...3 {
    DispatchQueue.main.asyncAfter(deadline: .now() + Double(tick) * 1.7) {
      for view in views { view.evaluateJavaScript("window.__museBoardReview?.pulse?.(true)") }
    }
  }
  DispatchQueue.main.asyncAfter(deadline: .now() + 6.5) {
    for (idx, view) in views.enumerated() {
      view.evaluateJavaScript("[...log, String(window.__museBoardReview.clicks), document.querySelector('textarea').value]") { result, error in
        let expected = idx == 0 ? ["0", "主力号草稿"] : ["批准", "展开详情", names[idx], "允许一次", "2", "主力号草稿"]
        guard let actual = result as? [String], actual == expected else {
          print("FAIL WKWebView", idx, result ?? "nil", error as Any); exit(1)
        }
        complete += 1
        if complete == views.count { print("PASS WKWebView: 1 main and 4 offscreen pages waking on Activity without banners, 8 consent clicks, preserved main draft"); exit(0) }
      }
    }
  }
}
final class Delegate: NSObject, WKNavigationDelegate {
  func webView(_ page: WKWebView, didFinish navigation: WKNavigation!) {
    let enabled = page !== views[0]
    let js = """
    window.log = [];
    document.addEventListener('click', e => log.push(e.target.getAttribute('aria-label') || e.target.textContent), true);
    (\(watcher))({simple:\(enabled)},1);
    true;
    """
    page.evaluateJavaScript(js) { _, error in
      if let error { print(error); exit(1) }
      ready += 1
      if ready == views.count { runRequests() }
    }
  }
}
let delegate = Delegate()
for i in 0..<5 {
  let config = WKWebViewConfiguration()
  config.websiteDataStore = .nonPersistent()
  let view = WKWebView(frame: NSRect(x: i == 0 ? 0 : 4200, y: 0, width: 1280, height: 900), configuration: config)
  stage.addSubview(view)
  views.append(view)
  view.navigationDelegate = delegate
  view.loadHTMLString(pending, baseURL: URL(string: "https://muse.ai/"))
}
DispatchQueue.main.asyncAfter(deadline: .now() + 18) { print("FAIL WKWebView timed out"); exit(1) }
app.run()
