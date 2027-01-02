// Run from the project root on macOS. Pass a watcher path to measure an older revision.
// Local HTML only. No stored accounts, network traffic, real approvals or app launch.
import AppKit
import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let activity = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "Local WebView benchmark")
let count = 4
let scriptPath = CommandLine.arguments.dropFirst().first ?? "src-tauri/src/session_manager/muse_web_approval.js"
let source = try String(contentsOfFile: scriptPath, encoding: .utf8).replacingOccurrences(of: "__MUSE_DEFAULT_KEYWORDS__", with: try String(contentsOfFile: "src/muse-approval-keywords.json", encoding: .utf8))
let watcher = source.replacingOccurrences(of: "function scan() {", with: "function scan() { window.scans++;")
precondition(watcher != source)
let html = """
<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<aside><header>示例 空闲中</header><nav>
<button aria-pressed="false" aria-label="动态">动态</button>
<button aria-pressed="true" aria-label="批准">批准</button>
<button aria-pressed="false" aria-label="身份">身份</button></nav>
<h3>需要审核</h3><h3>批准记录</h3></aside><main role="log">
\(String(repeating: "<article>虚构消息<button>复制</button><button>重试</button><button>展开内容</button></article>", count: 300))
<span id="stream">测试</span></main>
"""

struct Sample { let cpuSeconds: Double; let rssKiB: Int }
func sample() -> [Int: Sample] {
  let task = Process(), pipe = Pipe()
  task.executableURL = URL(fileURLWithPath: "/bin/ps")
  task.arguments = ["-axo", "pid=,time=,rss=,comm="]
  task.standardOutput = pipe
  try! task.run()
  let data = pipe.fileHandleForReading.readDataToEndOfFile()
  task.waitUntilExit()
  precondition(task.terminationStatus == 0)
  var samples: [Int: Sample] = [:]
  for line in String(decoding: data, as: UTF8.self).split(separator: "\n") where line.hasSuffix("/com.apple.WebKit.WebContent") {
    let fields = line.split(separator: " ")
    guard fields.count >= 4, let pid = Int(fields[0]), let rss = Int(fields[2]) else { continue }
    let time = fields[1].split(separator: ":").compactMap { Double($0) }.reduce(0) { $0 * 60 + $1 }
    samples[pid] = Sample(cpuSeconds: time, rssKiB: rss)
  }
  return samples
}
let existing = Set(sample().keys)
var views: [WKWebView] = []
var ready = 0
func runAll(_ code: String, then completion: @escaping ([[Int]]) -> Void) {
  var results: [[Int]] = []
  for view in views {
    view.evaluateJavaScript(code) { value, error in
      guard let result = value as? [Int] else { print("FAIL", error as Any); exit(1) }
      results.append(result)
      if results.count == count { completion(results) }
    }
  }
}
let pulse = "window.__museBoardReview.pulse(true,false,false,false,'',true)"
func measure(streaming: Bool) {
  let before = sample().filter { !existing.contains($0.key) }
  guard before.count == count else { print("Inconclusive WebContent process count", before.count); exit(2) }
  let start = ProcessInfo.processInfo.systemUptime
  runAll("window.scans=0; window.changes=0; []") { _ in
    // Deliver the same number of updates from the host even if WebKit
    // coalesces JavaScript timers in a detached view.
    if streaming {
      for tick in 1...150 {
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(tick * 80)) {
          for view in views {
            view.evaluateJavaScript("document.getElementById('stream').textContent = '文本 ' + (++window.changes)")
          }
        }
      }
    }
    for i in 1...3 {
      DispatchQueue.main.asyncAfter(deadline: .now() + Double(i * 4)) {
        for view in views { view.evaluateJavaScript(pulse) }
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 12.6) {
      runAll("[window.scans,window.changes,window.__museBoardReview.clicks]") { rows in
        let after = sample()
        let elapsed = ProcessInfo.processInfo.systemUptime - start
        guard before.keys.allSatisfy({ after[$0] != nil }), rows.allSatisfy({ $0[0] > 0 && $0[2] == 0 && ($0[1] == (streaming ? 150 : 0)) }) else {
          print("Inconclusive sample", rows); exit(2)
        }
        let cpu = before.reduce(0.0) { $0 + after[$1.key]!.cpuSeconds - $1.value.cpuSeconds }
        let rss = before.keys.reduce(0) { $0 + after[$1]!.rssKiB }
        print(streaming ? "streaming" : "idle", "scans", rows.map { $0[0] }, "changes", rows.map { $0[1] },
              String(format: "elapsed=%.2fs cpu=%.2fs oneCore=%.2f%% rss=%.1fMiB", elapsed, cpu, 100 * cpu / elapsed, Double(rss) / 1024))
        if streaming { exit(0) }
        measure(streaming: true)
      }
    }
  }
}
final class Fixture: NSObject, WKNavigationDelegate {
  func webView(_ page: WKWebView, didFinish navigation: WKNavigation!) {
    ready += 1
    if ready == count {
      runAll("window.scans=0; (\(watcher))({simple:true},1); \(pulse); []") { _ in
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { measure(streaming: false) }
      }
    }
  }
}
let fixture = Fixture()
for _ in 0..<count {
  let config = WKWebViewConfiguration()
  config.websiteDataStore = .nonPersistent()
  if #available(macOS 14.0, *) { config.preferences.inactiveSchedulingPolicy = .none }
  let view = WKWebView(frame: NSRect(x: 4200, y: 0, width: 1280, height: 900), configuration: config)
  views.append(view)
  view.navigationDelegate = fixture
  view.loadHTMLString(html, baseURL: URL(string: "https://muse.ai/"))
}
DispatchQueue.main.asyncAfter(deadline: .now()+45) { print("FAIL timeout"); exit(1) }
app.run()
