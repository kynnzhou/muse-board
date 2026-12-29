// Local WKWebView startup fixture. Cancel all subsequent navigation, including
// the reload, before it can leave the local page.
import AppKit
import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let watcher = try String(contentsOfFile: "src-tauri/src/session_manager/muse_web_approval.js", encoding: .utf8)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let view = WKWebView(frame: NSRect(x: 4200, y: 0, width: 1280, height: 900), configuration: config)
let html = """
<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'">
<main><textarea>草稿</textarea>
<div aria-label="聊天消息"><button><span role="progressbar" aria-label="正在加载"></span>示例 MD</button>
<button disabled aria-label="打开生成的图片示例.jpg" aria-busy="true"></button></div></main>
<aside><header>空闲中</header><div>
<button aria-pressed="false" aria-label="动态"></button>
<button aria-pressed="true" aria-label="批准"></button>
<button aria-pressed="false" aria-label="身份"></button>
</div><div aria-label="正在加载状态详情" aria-busy="true"><div role="progressbar"></div></div></aside>
"""
final class StartupDelegate: NSObject, WKNavigationDelegate {
  var initial = true
  var requested = false
  var checked = false
  func verify() {
    if requested && checked { print("PASS WKWebView idle shield: remounted loading and idle panels, retained draft, requested one local reload after clearing it"); exit(0) }
  }
  func webView(_ page: WKWebView, decidePolicyFor action: WKNavigationAction,
               decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    if initial { initial = false; decisionHandler(.allow); return }
    decisionHandler(.cancel)
    guard !requested, action.navigationType == .reload else { print("Unexpected navigation",action.navigationType.rawValue); exit(1) }
    requested = true
    verify()
  }
  func webView(_ page: WKWebView, didFinish navigation: WKNavigation!) {
    let js = """
    (() => {
      let now = Date.now(); Date.now = () => now;
      const install = (\(watcher));
      install({simple:true}, 1);
      const initial = document.querySelector('aside').innerHTML;
      let moves = 0;
      document.addEventListener('mousemove', e => { if (!e.isTrusted && e.target === document) moves++; });
      let steps = 0;
      for (const tab of document.querySelectorAll('[aria-pressed]')) tab.onclick = () => {
        steps++;
        for (const el of document.querySelectorAll('[aria-pressed]')) el.setAttribute('aria-pressed',String(el === tab));
        if (tab.getAttribute('aria-label') === '批准' && document.querySelector('aside [aria-busy]')) {
          document.querySelector('aside [aria-busy]').outerHTML = '<div>暂无批准记录</div>';
        }
      };
      for (const delta of [0,12000,4000,4000]) {
        now += delta;
        window.__museBoardReview.pulse(true,false,true);
      }
      if (moves !== 1 || steps !== 2 || window.__museBoardReview.displayStatus !== 'idleWatching')
        throw Error('expected a single loading nudge followed by idle monitoring');
      now += 8000;
      window.__museBoardReview.pulse(true,false,true);
      if (moves !== 2 || steps !== 2) throw Error('mounted panel did not receive one nudge');
      now += 52000;
      window.__museBoardReview.pulse(true,false,true);
      if (moves !== 2 || steps !== 2 || window.__museBoardReview.status !== 'holdDraft' ||
          document.querySelector('textarea').value !== '草稿') throw Error('remount failed');
      const parked = window.__museBoardReview;
      const pulse = (dt, cooling = false) => { now += dt; parked.pulse(true,false,false,cooling); return parked.status; };
      if (pulse(32000) !== 'holdDraft' || parked.recover(1, now+2000)) throw Error('draft lost');
      document.querySelector('textarea').value = '';
      if (pulse(4000,true) !== 'cooldown' || parked.recover(1,now+2000)) throw Error('cooldown missed');
      if (pulse(4000) !== 'idleStalled') throw Error('idle recovery missing');
      document.querySelector('header').innerText = '努力工作中';
      if (parked.recover(1,now+2000)) throw Error('task started during recovery');
      document.querySelector('textarea').value = '草稿';
      document.querySelector('header').innerText = '示例 已连接';
      pulse(4000);
      if (!parked.connected) throw Error('missing connection indicator');
      document.querySelector('header').innerText = '示例 空闲中';
      document.querySelector('aside').insertAdjacentHTML('beforeend','<p id="age">已允许这项任务 · 1分钟前</p>');
      pulse(4000);
      document.getElementById('age').innerText = '已允许这项任务 · 2分钟前';
      if (pulse(60000) !== 'holdDraft' || steps !== 3 || parked.connected) throw Error('idle shield remount');
      pulse(4000);
      if (pulse(32000) !== 'holdDraft' || steps !== 4 || parked.recover(1,now+2000) ||
          document.querySelector('textarea').value !== '草稿') throw Error('idle draft protection');
      document.querySelector('aside').innerHTML = initial;
      install({simple:true}, 2);
      const s = window.__museBoardReview;
      if (!Number.isSafeInteger(s.documentStart) || s.documentStart !== parked.documentStart) throw Error('document marker');
      const sample = delta => { now += delta; s.pulse(true,false,true); return s.status; };
      const result = [sample(0), sample(21000), String(s.recover(2,now+2000,true,false))];
      document.querySelector('textarea').value = '';
      result.push(sample(4000));
      const selected = (dt, allowed) => { now += dt; s.pulse(false,false,false,false,'',false,allowed); return s.status; };
      if (selected(8000,true) !== 'viewStalled' || s.recover(2,now+2000,true,false)) throw Error('selection guard');
      if (selected(4000,false) === 'viewStalled' || s.recover(2,now+2000,true,true)) throw Error('repeat reload');
      result.push(selected(4000,true),String(s.recover(2,now+2000,true,true)));
      return result;
    })()
    """
    page.evaluateJavaScript(js) { result, error in
      guard let states = result as? [String], states == ["loadingPanel", "holdDraft", "false", "stalled", "viewStalled", "true"] else {
        print("FAIL",result ?? "nil",error as Any); exit(1)
      }
      self.checked = true
      self.verify()
    }
  }
}
let delegate = StartupDelegate()
view.navigationDelegate = delegate
view.loadHTMLString(html, baseURL: URL(string:"https://muse.ai/"))
DispatchQueue.main.asyncAfter(deadline: .now()+10) { print("FAIL timeout",delegate.checked,delegate.requested); exit(1) }
app.run()
