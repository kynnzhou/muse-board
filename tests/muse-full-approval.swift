// Synthetic local HTML. No account data or outbound request.
import AppKit
import WebKit
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let source = try String(contentsOfFile: "src-tauri/src/session_manager/muse_web_approval.js", encoding: .utf8).replacingOccurrences(of: "__MUSE_DEFAULT_KEYWORDS__", with: try String(contentsOfFile: "src/muse-approval-keywords.json", encoding: .utf8))
let fixtures = try String(contentsOfFile: "tests/muse-full-approval-fixtures.js", encoding: .utf8)
let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 960, height: 720), configuration: configuration)
final class Delegate: NSObject, WKNavigationDelegate {
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    webView.evaluateJavaScript(fixtures + "\nwindow.runMuseFullApprovalFixtures((" + source + "))") { result, error in
      guard error == nil, let count = result as? Int, count == 27 else {
        print("FAIL", result as Any, error as Any)
        exit(1)
      }
      print("PASS", count, "native WKWebView full-mode request fixtures")
      exit(0)
    }
  }
}
let delegate = Delegate()
view.navigationDelegate = delegate
view.loadHTMLString("<!doctype html><meta charset='UTF-8'><body></body>", baseURL: URL(string: "https://muse.ai/"))
DispatchQueue.main.asyncAfter(deadline: .now() + 20) { print("FAIL timeout"); exit(1) }
app.run()
