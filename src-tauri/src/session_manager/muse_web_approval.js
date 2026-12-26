(policy, revision) => {
  // A watcher belongs to one loaded account page. Never inherit the global protocol setting.
  if (window !== window.top || !['https://muse.ai', 'https://www.muse.ai'].includes(location.origin)) return;
  const previous = window.__museBoardReview;
  if (previous && previous.revision >= revision) return;
  previous?.stop();
  let timer, interval, observer;
  const handled = previous?.handled || new WeakMap();
  const handledCards = previous?.handledCards || new WeakMap();
  const ids = previous?.ids || new Set();
  const expanded = previous?.expanded || new WeakSet();
  const state = window.__museBoardReview = {
    revision, handled, handledCards, ids, expanded, status: 'off', clicks: previous?.clicks || 0,
    stop() {
      clearTimeout(timer);
      clearInterval(interval);
      observer?.disconnect();
    },
  };
  const simple = policy.simple === true;
  if (!simple && !policy.browser && !policy.web && !policy.receive) return;

  state.status = 'starting';
  const controls = 'button,[role="button"]';
  const inline = '[data-testid="hatch-inline-approval-card"]';
  const boundary = inline + ',[data-approval-id],[data-request-id]';
  const excluded = 'nav,[role="listbox"],[role="menuitem"],[role="option"],summary,form,dialog,[role="dialog"],[role="menu"],[role="log"],[role="feed"],pre,code,blockquote,a[href],[contenteditable="true"],[data-testid*="history" i],[data-testid*="message" i]';
  const history = /批准记录|审批记录|历史记录|已处理|已完成的请求/;
  const forbidden = /永久|始终|总是允许|一直允许|批量|全部允许|全部接受|接受全部|不再询问|记住此选择|always|forever|permanent|allowall|acceptall|已过期|已拒绝|已批准|已允许|已接受|审批失败|请求失败|已撤销|超时|支付|付款|转账|删除账号|退出登录|注销账号|修改密码/i;
  const compact = s => (s || '').normalize('NFKC').replace(/[\s\u200b\ufeff\u2066-\u2069\u200e\u200f\ufe00-\ufe0f]/g, '');
  const visible = el => el.isConnected && !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
    el.getClientRects().length && getComputedStyle(el).visibility === 'visible' &&
    (!el.checkVisibility || el.checkVisibility({ opacityProperty: true, checkOpacity: true }));
  const label = el => compact(el.innerText) || compact(el.getAttribute('aria-label'));
  const reviewTitle = /^需要审核(?:\(?\d+\)?)?$/;
  const pending = card => {
    if (card.closest('[aria-label="批准记录"],[aria-label="审批记录"],[aria-label="历史记录"]')) return false;
    for (let node = card; node && !node.matches('body,main,[role="main"],#root,#app'); node = node.parentElement) {
      for (let prev = node.previousSibling; prev; prev = prev.previousSibling) {
        const text = compact(prev.nodeType === 3 ? prev.textContent :
          prev.nodeType === 1 && visible(prev) ? prev.innerText : '');
        if (history.test(text)) return false;
        if (reviewTitle.test(text) && !prev.matches?.(excluded + ',' + controls)) return true;
      }
      if (reviewTitle.test(compact(node.getAttribute('aria-label')))) return true;
      if (node.matches('aside,[role="complementary"]')) break;
    }
    return Boolean(card.closest(inline));
  };
  const names = new Set(['允许', '允许一次', '使用浏览器', '接受']);
  const desired = name => {
    if (simple && names.has(name)) return 'simple';
    if (name === '使用浏览器' && policy.browser === true) return 'browser';
    if ((name === '允许一次' || name === '允许') && policy.web === true) return 'web';
    if (name === '接受' && policy.receive === true) return 'receive';
  };
  const matchesTitle = (text, kind) => {
    const titles = text.match(/使用[你您]的?已登录的?浏览器\?|访问网页来完成这项任务\?|接[受收]来自[^?]{1,60}?的\d+个文件\?/g);
    if (titles?.length !== 1) return false;
    if (kind === 'browser') return /^(?:为|允许|让)[^?]{1,60}使用[你您]的?已登录的?浏览器\?/.test(text);
    if (kind === 'web' && /使用Browser上传|想将.+上传到/i.test(text)) return false;
    if (kind === 'web') return /^允许[^?]{1,60}访问网页来完成这项任务\?/.test(text);
    return /^接[受收]来自[^?]{1,60}的1个文件\?/.test(text) &&
      (text.match(/(?:[·•⋅・∙]|\.[a-z]{1,10})\d+(?:\.\d+)?(?:[KMGT]i?)?B/gi) || []).length === 1;
  };
  // Muse nests the entire request summary inside a disclosure button. It is
  // distinct from the allow/deny pair and must never be treated as consent.
  const signedSummary = /wantsto(?:start|open|use).{0,48}signed[-‐‑–]?inbrowser/i;
  function detailsOnly(el, kind) {
    const text = label(el);
    if (['', '详情', '展开', '收起', '更多', '显示详情', '隐藏详情'].includes(text)) return true;
    return kind === 'browser' && el.hasAttribute('aria-expanded') &&
      signedSummary.test(text) && !/同意|允许|拒绝|授权|批准一次|使用浏览器|不使用/.test(text);
  }
  const unavailable = excluded + ',[aria-disabled="true"],[aria-busy="true"],:disabled,[disabled]';
  const usable = el => visible(el) && !el.closest(unavailable) && getComputedStyle(el).pointerEvents !== 'none';
  const restricted = (text, card) => text.length > 32000 || forbidden.test(text) || /[\u202a-\u202e]/.test(text) ||
    window.__maamIsDangerText?.(card.innerText) || window.__maamIsDangerText?.(text);
  const side = 'aside,[role="complementary"],[data-testid*="sidebar" i]';
  const section = '[aria-label="需要审核"],'+side;
  function reviewArea(el) {
    if (!pending(el)) return false;
    if (el.closest(section + ',' + inline)) return true;
    for (let node = el.parentElement; node && !node.matches('body,main,[role="main"],#root,#app'); node = node.parentElement) {
      if (/批准记录|审批记录/.test(node.innerText)) return true;
    }
    return false;
  }
  function canExpand(el) {
    if (expanded.has(el) || !usable(el) || el.matches('[aria-haspopup]:not([aria-haspopup="false"]),[aria-pressed]') ||
        el.querySelector(controls) || !reviewArea(el)) return false;
    const text = label(el);
    const all = text + compact(el.title) + compact(el.getAttribute('aria-label'));
    if (history.test(all) || restricted(all, el) || names.has(text) || /^(拒绝|批准|同意|确认|不使用|取消)$/.test(text)) return false;
    if (simple) return /显示详情|展开|批准详情|审批详情|^详情$/.test(text) || signedSummary.test(text) ||
      (/^(为|允许|让|接[受收]|是否)/.test(text) && text.includes('?'));
    return (policy.browser && matchesTitle(text, 'browser') && signedSummary.test(text)) ||
      (policy.web && matchesTitle(text, 'web')) || (policy.receive && /^接[受收]来自[^?]{1,60}的1个文件\?/.test(text));
  }
  // Locate the native review entry only next to a non-zero pending count. A
  // chat message or an arbitrary button named 批准 must never open a panel.
  const count = /[1-9]\d*项任务需要(?:你[的]?批准|审核)/;
  function reviewEntry(button) {
    if (!usable(button) || button.closest(boundary) || button.matches('[aria-expanded="true"],[aria-pressed="true"],[aria-haspopup="menu"]')) return false;
    const name = label(button);
    const toggle = button.matches('[aria-pressed="false"],[aria-expanded="false"]');
    if (name !== '审核' && !(toggle && name === '批准')) return false;
    for (let box = button.parentElement, depth = 0; box && depth < 3; box = box.parentElement, depth++) {
      if (box.matches('body,main,#app,#root,[role="main"],'+boundary)) break;
      const text = compact(box.innerText) + compact(box.getAttribute('aria-label'));
      if (text.length > 220 || history.test(text) || box.querySelector(excluded + ',' + boundary)) break;
      if (count.test(text) && !forbidden.test(text) && !/使用浏览器|允许|不使用|拒绝|接受/.test(text)) return true;
    }
    return false;
  }
  function simpleCard(button, name) {
    if (!reviewArea(button)) return;
    const limit = button.closest(section) || document.body;
    const owner = button.closest(boundary);
    let card = button.parentElement;
    for (let node = card; node && node !== limit; node = node.parentElement) {
      if (node.matches('main,#root,#app,[role="main"]') || node.querySelector(boundary) || history.test(node.innerText) ||
          node.querySelector('h1,h2,h3,h4,[role="heading"]')?.innerText.trim() === '需要审核') break;
      const choices = [...node.querySelectorAll(controls)].filter(el => names.has(label(el)) && visible(el));
      const pair = choices.length === 2 && new Set(choices.map(label)).size === 2 &&
        choices.every(el => ['允许','允许一次'].includes(label(el)));
      if (choices.length > 1 && !pair) break;
      card = node;
      if (node.matches(boundary + ',article,li,section,[role="listitem"]')) break;
    }
    if (owner && !owner.querySelector(boundary)) card = owner;
    if (!card || card === limit || card.querySelector(boundary) || history.test(card.innerText)) return;
    const buttons = [...card.querySelectorAll(controls)].filter(visible);
    const text = compact(card.innerText);
    if (restricted(text, card) || buttons.some(b => forbidden.test(compact(b.title) + compact(b.getAttribute('aria-label')))) ||
        card.querySelector('input,select,textarea,[aria-checked="true"],[aria-selected="true"][role="option"],[contenteditable="true"],[role="switch"]')) {
      state.status = 'manual';
      return;
    }
    const choices = buttons.filter(b => names.has(label(b)));
    if (choices.length !== 1 && !(choices.length === 2 && choices.some(b => label(b) === '允许') &&
        choices.some(b => label(b) === '允许一次'))) return;
    // Never fall back to broader consent if the one-time choice is disabled.
    if (name === '允许' && choices.some(b => label(b) === '允许一次')) return;
    return card;
  }
  function inspect(button, name, kind) {
    if (!usable(button) || button.querySelector('input,select,textarea,a[href]') ||
        button.matches('[aria-haspopup]:not([aria-haspopup="false"]),[aria-expanded],[aria-pressed],[aria-controls]') ||
        [button.title, button.getAttribute('aria-label')].some(s => s && compact(s) !== name)) return;
    if (kind === 'simple') return simpleCard(button, name);
    for (let card = button.parentElement; card && !card.matches('body,main,aside,[role="main"],[role="complementary"],#root,#app'); card = card.parentElement) {
      const text = compact(card.innerText);
      if (history.test(text) || card.querySelector(boundary)) return;
      if (restricted(text, card)) {
        state.status = 'manual';
        return;
      }
      if (matchesTitle(text, kind)) {
        if (!pending(card)) return;
        state.status = 'choices';
        if (card.querySelector('input,textarea,select,[contenteditable="true"],[role="checkbox"],[role="switch"]')) return;
        const buttons = [...card.querySelectorAll(controls)].filter(visible);
        const negative = kind === 'browser' ? '不使用' : '拒绝';
        const others = buttons.filter(b => b !== button && label(b) !== negative);
        if (others.some(b => !detailsOnly(b, kind)) ||
            buttons.some(b => forbidden.test(compact(b.title) + compact(b.getAttribute('aria-label'))))) return;
        const paired = buttons.filter(b => label(b) === negative).length;
        // Some Muse versions render 不使用 as plain text.
        if (paired !== 1 && !(kind === 'browser' && paired === 0 && text.endsWith('使用浏览器不使用'))) return;
        return card;
      }
      if (card.matches(boundary)) return;
    }
  }
  let lastOpen = 0;
  let lastScan = 0;
  function scan() {
    clearTimeout(timer);
    lastScan = Date.now();
    timer = undefined;
    if (state !== window.__museBoardReview) return;
    state.status = 'paused';
    if (navigator.onLine === false ||
        /\/(login|auth|signin|sign-in|oauth|verify|sso|checkpoint|2fa)\b/i.test(location.pathname)) return;
    state.status = 'waiting';
    let disclosure, entry;
    let panelOpen = false;
    for (const button of document.querySelectorAll(controls)) {
      if (button.matches('[aria-pressed="true"],[aria-expanded="true"]') && label(button) === '批准' && visible(button)) panelOpen = true;
      const quick = compact(button.textContent) || compact(button.getAttribute('aria-label'));
      if (!entry && /^(审核|批准)$/.test(quick) && reviewEntry(button)) entry = button;
      if (!disclosure && button.getAttribute('aria-expanded') === 'false' && canExpand(button)) {
        disclosure = button;
        continue;
      }
      if (!desired(quick)) continue;
      const owner = button.closest('[data-approval-id],[data-request-id]');
      const id = owner?.dataset.approvalId || owner?.dataset.requestId || '';
      if (handled.get(button) === id || (id && ids.has(id))) {
        if (visible(button) && state.status === 'waiting') state.status = 'submitted';
        continue;
      }
      const name = label(button);
      const kind = desired(name);
      if (!kind) continue;
      if (state.status === 'waiting' && visible(button) && !button.closest(excluded) && pending(button)) state.status = 'unmatched';
      const card = inspect(button, name, kind);
      if (!card || handledCards.get(card) === id) continue;
      handledCards.set(card, id);
      if (id) {
        ids.add(id);
        if (ids.size > 512) ids.delete(ids.values().next().value);
      }
      handled.set(button, id);
      state.status = 'submitted';
      button.click();
      state.clicks++;
      // Re-read the live DOM after the page processes this request.
      schedule();
      return;
    }
    // Opening a summary only reveals the card. A fresh scan must validate the
    // full title, request details and both actions before approving anything.
    if (disclosure) {
      expanded.add(disclosure);
      state.status = 'expanding';
      disclosure.click();
      schedule();
    } else if (entry && !panelOpen && Date.now() - lastOpen >= 12000) {
      if ([...document.querySelectorAll('h1,h2,h3,h4,[role="heading"],[aria-label="需要审核"]')]
          .some(el => !el.closest(excluded) && visible(el) && reviewTitle.test(compact(el.getAttribute('aria-label') || el.innerText)))) return;
      lastOpen = Date.now();
      state.status = 'opening';
      entry.click();
      schedule();
    }
  }
  function schedule() {
    if (timer === undefined) timer = setTimeout(() => {
      try { scan(); } catch (_) { state.status = 'error'; }
    }, 300);
  }
  // The desktop host can drive a scan even if a hidden page throttles timers.
  state.pulse = () => {
    if (Date.now() - lastScan >= 1500) {
      try { scan(); } catch (_) { state.status = 'error'; }
    }
    return true;
  };
  observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['aria-hidden', 'aria-expanded', 'aria-pressed', 'aria-label', 'aria-busy', 'aria-disabled', 'disabled', 'class', 'hidden', 'inert', 'data-approval-id', 'data-request-id'],
  });
  interval = setInterval(schedule, 4000);
  schedule();
}
